/**
 * tokps — OpenCode's tokens/second counter, ported to Pi.
 *
 * The transcript line reproduces OpenCode's arithmetic exactly: a step decodes from its
 * first streamed output token to the end of the response body (so time-to-first-token
 * never dilutes the rate), and a task sums output tokens and decode windows before
 * dividing, so each step is weighted by its own provider-active time. Pi exposes the
 * marks OpenCode stores:
 *
 *   OpenCode                                Pi
 *   session.step.started   (time.created) ~ message_start
 *   session.step.first-token              ~ text_start | thinking_start | toolcall_start | *_delta
 *   session.step.streamed                 ~ message_end (provider body finished, tools not awaited)
 *   tokens.output + tokens.reasoning      ~ usage.output (already includes reasoning)
 *
 * The spinner meter is a different metric on purpose: a live speedometer over a trailing
 * window of streamed output, repainted on a timer. It swings with the stream and falls to
 * zero when the stream stalls, instead of freezing at its last value or slowly decaying
 * from a cumulative average. It is not expected to equal the final number.
 *
 * Display:
 * - Spinner row: `Working · 83.4 tok/s` while a response streams, computed over the last
 *   three seconds of output and repainted with the working spinner's frame cadence
 *   (80 ms). Before the first token it counts from the prompt, or from the end of the
 *   previous turn for a tool step, so request latency is included (`Working · first
 *   token in 2.1s`). In-flight tokens come from the
 *   provider's own accounting when it reports usage mid-stream, otherwise from streamed
 *   characters converted with a ratio learned from recent completed steps, falling back
 *   to three characters per token. A stalled stream decays to `0.0 tok/s` within one
 *   window; the default message returns when the step ends.
 * - Transcript: one dim `Hy4 flash · 23.6s · 191.4 tok/s` line when the task concludes,
 *   matching OpenCode, which only draws its assistant footer on a terminal step. The time
 *   is wall clock from the task's first input to the terminal step's completion, formatted
 *   like OpenCode's Locale.duration; the model is its display name, or `provider/id` when
 *   the catalog does not know it. The line is a custom session entry, so it never reaches
 *   the model and still renders after /resume.
 *
 * As in OpenCode, a response that arrives in a single stream event has a decode window of
 * only a few milliseconds, so its rate is a meaningless large number.
 *
 * OpenCode sources:
 *   packages/util/src/session-turn.ts                 tokensPerSecond(), duration()
 *   packages/util/src/duration.ts                     Locale.duration()
 *   packages/core/src/session/runner/publish-llm-event.ts   first-token/streamed marks
 *   packages/tui/src/routes/session/rows.ts           terminal-step footer
 */

import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const ENTRY_TYPE = "tokps";

/** Trailing window behind the live meter, in milliseconds. */
const LIVE_WINDOW_MS = 3_000;

/** Repaint cadence: Pi's working spinner animates every 80 ms (Loader.DEFAULT_INTERVAL_MS),
 * so the meter's text changes on the same frames the spinner draws. */
const LIVE_TICK_MS = 80;

/** Youngest stream age the meter displays, so its first burst cannot print a bogus rate.
 * While younger, the row keeps showing the frozen first-token time. */
const LIVE_MIN_SPAN_MS = 250;

/** Characters per output token until a completed step calibrates the ratio. Agentic output
 * (tool-call JSON, hidden reasoning) sits well below prose's ~4. */
const FALLBACK_CHARS_PER_TOKEN = 3;

/** Completed steps kept for calibrating the live meter's character/token ratio. */
const CALIBRATION_STEPS = 20;

/** One provider request, the unit OpenCode calls a step. All times are epoch milliseconds. */
export type Step = {
	/** Request start; OpenCode stores this as `time.created`. */
	created: number;
	/** First streamed output token; absent while the provider has not started generating. */
	firstToken?: number;
	/** End of the provider stream body; absent while the response is still streaming. */
	streamed?: number;
	/** Exact output tokens once the stream ended (`usage.output` already includes reasoning). */
	output: number;
	/** Streamed characters, used to calibrate the live meter's token estimate. */
	chars: number;
};

export type Measurement = {
	tps: number;
	output: number;
	decodeMs: number;
	steps: number;
};

type EntryData = Measurement & {
	/** Wall-clock milliseconds from the task's first input to the terminal step's completion. */
	durationMs?: number;
	/** Display name of the terminal step's model, resolved when the task concluded. */
	model?: string;
};

/** One live-meter sample: estimated output tokens that arrived at `at`. */
export type Sample = { at: number; tokens: number };

/** The text a `delta` event carries, or undefined for every other stream event. */
const delta = (update: AssistantMessageEvent) =>
	update.type === "text_delta" || update.type === "thinking_delta" || update.type === "toolcall_delta"
		? update.delta
		: undefined;

/** Events that begin a text, reasoning, or tool-argument block, matching OpenCode's `beginsOutput`. */
const startsOutput = (update: AssistantMessageEvent) =>
	update.type === "text_start" || update.type === "thinking_start" || update.type === "toolcall_start";

/** Characters per token learned from completed steps, clamped so a bad sample cannot distort estimates. */
function charsPerToken(steps: readonly Step[]) {
	let chars = 0;
	let output = 0;
	for (const step of steps) {
		if (step.chars <= 0 || step.output <= 0) continue;
		chars += step.chars;
		output += step.output;
	}
	if (output === 0) return FALLBACK_CHARS_PER_TOKEN;
	return Math.min(8, Math.max(1, chars / output));
}

/**
 * Output tokens per decode second for a finished task, or undefined until every step has
 * streamed. This is OpenCode's number: exact `usage.output` over exact decode windows,
 * never an estimate, so the live meter cannot influence it.
 */
export function measure(steps: readonly Step[]): Measurement | undefined {
	let output = 0;
	let decode = 0;
	let counted = 0;
	for (const step of steps) {
		// OpenCode only measures a turn once every step of it has finished streaming.
		if (step.streamed === undefined) return undefined;
		output += step.output;
		decode += Math.max(0, step.streamed - (step.firstToken ?? step.created));
		counted++;
	}
	if (counted === 0 || output <= 0 || decode <= 0) return undefined;
	// Aggregate before dividing, so each step is weighted by its provider-active duration.
	return { tps: output / (decode / 1_000), output, decodeMs: decode, steps: counted };
}

/**
 * Tokens per second over the trailing window, like a download meter: only what arrived
 * recently counts, and an empty window reads as zero instead of holding a stale value.
 * Undefined while the stream has not produced its first token or is younger than a tick.
 */
export function liveRate(
	samples: readonly Sample[],
	firstTokenAt: number | undefined,
	now: number,
): number | undefined {
	if (firstTokenAt === undefined) return undefined;
	const age = now - firstTokenAt;
	if (age < LIVE_MIN_SPAN_MS) return undefined;
	const cutoff = now - LIVE_WINDOW_MS;
	let tokens = 0;
	for (const sample of samples) if (sample.at > cutoff) tokens += sample.tokens;
	return tokens / (Math.min(LIVE_WINDOW_MS, age) / 1_000);
}

/** Compact elapsed time, matching OpenCode's Locale.duration: 850ms, 12.4s, 3m 5s, 2h 10m, 1d 4h. */
export function formatDuration(input: number) {
	const ms = Math.max(0, Math.round(input));
	if (ms < 1_000) return `${ms}ms`;
	if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
	if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1_000)}s`;
	if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
	return `${Math.floor(ms / 86_400_000)}d ${Math.floor((ms % 86_400_000) / 3_600_000)}h`;
}

export default function (pi: ExtensionAPI) {
	let steps: Step[] = [];
	let calibration: Step[] = [];
	let streaming: Step | undefined;
	let samples: Sample[] = [];
	let ticker: ReturnType<typeof setInterval> | undefined;
	let workingText: string | undefined;
	/** Characters per token used for the live estimate, fixed for the current step. */
	let ratio = FALLBACK_CHARS_PER_TOKEN;
	/** Cumulative output tokens the provider last reported mid-stream. */
	let reported = 0;
	/** Tokens estimated from characters since that report, so they are not counted twice. */
	let estimated = 0;
	/** Created time of the task's first input; OpenCode's duration anchor. */
	let promptAt: number | undefined;
	/** Completion of the latest assistant step; the terminal one ends the task. */
	let completedAt: number | undefined;
	/** Model of the latest assistant step, resolved to a label when the task concludes. */
	let terminal: { provider: string; model: string } | undefined;
	/** When the current request began waiting for its first token: the prompt, or the end of
	 * the previous turn. Unlike the step's request window, this includes request latency. */
	let waitingSince: number | undefined;
	/** First-token latency of the current step, frozen when the token arrives. */
	let ttftMs: number | undefined;

	const restoreWorking = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		workingText = undefined;
		ctx.ui.setWorkingMessage();
	};

	const stopTicker = () => {
		if (ticker === undefined) return;
		clearInterval(ticker);
		ticker = undefined;
	};

	const paintLive = (ctx: ExtensionContext, now: number) => {
		if (!ctx.hasUI) return;
		let text: string;
		if (streaming?.firstToken === undefined) {
			// Still waiting for output: count from the prompt or the end of the previous turn,
			// so request latency and prefill are visible instead of only the stream's age.
			const since = waitingSince ?? streaming?.created;
			if (since === undefined) return;
			text = `Working · first token in ${formatDuration(now - since)}`;
		} else {
			const cutoff = now - LIVE_WINDOW_MS;
			while (samples.length > 0 && samples[0].at <= cutoff) samples.shift();
			const rate = liveRate(samples, streaming.firstToken, now);
			text =
				rate !== undefined
					? `Working · ${rate.toFixed(1)} tok/s`
					: `Working · first token in ${formatDuration(ttftMs ?? 0)}`;
		}
		if (text === workingText) return;
		workingText = text;
		ctx.ui.setWorkingMessage(text);
	};

	const startTicker = (ctx: ExtensionContext) => {
		if (!ctx.hasUI || ticker !== undefined) return;
		const timer = setInterval(() => paintLive(ctx, Date.now()), LIVE_TICK_MS);
		(timer as { unref?: () => void }).unref?.();
		ticker = timer;
	};

	const clearSamples = () => {
		samples = [];
		reported = 0;
		estimated = 0;
	};

	const resetStream = () => {
		stopTicker();
		clearSamples();
	};

	const reset = () => {
		steps = [];
		streaming = undefined;
		promptAt = undefined;
		completedAt = undefined;
		terminal = undefined;
		waitingSince = undefined;
		ttftMs = undefined;
		resetStream();
	};

	const resetCalibration = () => {
		calibration = [];
	};

	/** OpenCode shows the model's display name and falls back to `provider/id`. */
	const modelLabel = (ctx: ExtensionContext, ref: { provider: string; model: string }) => {
		if (!ref.model) return ref.provider || undefined;
		return ctx.modelRegistry.find(ref.provider, ref.model)?.name ?? `${ref.provider}/${ref.model}`;
	};

	pi.on("session_start", (_event, ctx) => {
		reset();
		resetCalibration();
		restoreWorking(ctx);
	});

	pi.on("session_shutdown", () => stopTicker());

	pi.on("model_select", () => resetCalibration());

	pi.on("turn_start", (event, ctx) => {
		// A request is about to be sent: from the prompt for the first turn, or right after the
		// previous turn's tool results for a later one. The first-token counter starts here.
		waitingSince = event.timestamp;
		ttftMs = undefined;
		startTicker(ctx);
	});

	pi.on("agent_settled", (_event, ctx) => {
		// OpenCode draws its footer only on a terminal step, so the line lands once per task,
		// after retries, compaction, and queued follow-ups have finished. Resetting here
		// rather than on agent_start matters: agent.continue() re-emits agent_start for a
		// retry or compaction, which must not restart the task measurement.
		const value = measure(steps);
		if (value) {
			const durationMs =
				promptAt !== undefined && completedAt !== undefined ? Math.max(0, completedAt - promptAt) : undefined;
			const model = terminal ? modelLabel(ctx, terminal) : undefined;
			const data: EntryData = { ...value };
			if (durationMs !== undefined) data.durationMs = durationMs;
			if (model !== undefined) data.model = model;
			pi.appendEntry(ENTRY_TYPE, data);
		}
		reset();
		restoreWorking(ctx);
	});

	pi.on("message_start", (event, ctx) => {
		const message = event.message;
		if (message.role === "user" || message.role === "custom") {
			// A task is anchored to its first input; a steer mid-run does not restart the clock.
			if (promptAt === undefined) promptAt = message.timestamp;
			// The reply's wait starts when this input was created, including queued time.
			waitingSince = message.timestamp;
			return;
		}
		if (message.role !== "assistant") return;
		clearSamples();
		// One assistant message is one provider request: a fresh step with a fresh request window.
		streaming = { created: Date.now(), output: 0, chars: 0 };
		ratio = charsPerToken(calibration);
		startTicker(ctx);
	});

	// Samples are collected on every delta; the spinner-cadence ticker does the painting,
	// so the text changes exactly on the frames the working spinner draws.
	pi.on("message_update", (event) => {
		if (event.message.role !== "assistant" || !streaming) return;
		const update = event.assistantMessageEvent;
		const now = Date.now();
		const text = delta(update);
		if (streaming.firstToken === undefined && (startsOutput(update) || text !== undefined)) {
			streaming.firstToken = now;
			ttftMs = now - (waitingSince ?? streaming.created);
		}
		if (text !== undefined) streaming.chars += text.length;

		// Prefer the provider's own accounting when it reports usage mid-stream: its delta
		// covers everything streamed so far, so drop the characters already estimated.
		const output = event.message.usage?.output;
		if (typeof output === "number" && output > reported) {
			const gained = output - reported - estimated;
			reported = output;
			estimated = 0;
			if (gained > 0) samples.push({ at: now, tokens: gained });
		} else if (text !== undefined) {
			const gained = text.length / ratio;
			estimated += gained;
			if (gained > 0) samples.push({ at: now, tokens: gained });
		}
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant" || !streaming) return;
		const now = Date.now();
		streaming.streamed = now;
		streaming.output = Math.max(0, event.message.usage?.output ?? 0);
		steps.push(streaming);
		calibration.push(streaming);
		if (calibration.length > CALIBRATION_STEPS) calibration.splice(0, calibration.length - CALIBRATION_STEPS);
		completedAt = now;
		terminal = { provider: event.message.provider, model: event.message.model };
		streaming = undefined;
		resetStream();
		restoreWorking(ctx);
	});

	pi.registerEntryRenderer<EntryData>(ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data;
		const tps = data?.tps;
		if (!data || typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0) return undefined;
		const parts = [
			data.model,
			typeof data.durationMs === "number" ? formatDuration(data.durationMs) : undefined,
			`${tps.toFixed(1)} tok/s`,
		].filter((part): part is string => !!part);
		// Entries written before model and time existed keep their leading separator.
		return new Text(theme.fg("dim", parts.length > 1 ? parts.join(" · ") : `· ${parts[0]}`), 1, 0);
	});
}
