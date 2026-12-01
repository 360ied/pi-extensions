/**
 * tokps — OpenCode's tokens/second counter, ported to Pi.
 *
 * OpenCode measures a step's decode rate from the first streamed output token to the
 * end of the response body (so time-to-first-token never dilutes the rate), then
 * aggregates a turn by summing tokens and decode windows before dividing, so each step
 * is weighted by its own provider-active time. This extension reproduces that
 * arithmetic with the marks Pi exposes:
 *
 *   OpenCode                                Pi
 *   session.step.started   (time.created) ~ message_start
 *   session.step.first-token              ~ text_start | thinking_start | toolcall_start | *_delta
 *   session.step.streamed                 ~ message_end (provider body finished, tools not awaited)
 *   tokens.output + tokens.reasoning      ~ usage.output (already includes reasoning)
 *
 * Display:
 * - Spinner row: while a response streams, the working message becomes
 *   `Working · 83.4 tok/s`, so no extra footer line appears. In-flight tokens are
 *   estimated from streamed characters (calibrated by recent completed steps) unless
 *   the provider reports partial usage mid-stream; the number is corrected against exact
 *   usage when the stream ends, and the default message returns when the run settles.
 * - Transcript: one dim `Hy4 flash · 23.6s · 191.4 tok/s` line when the task concludes,
 *   matching OpenCode, which only draws its assistant footer on a terminal step. The
 *   time is wall clock from the task's first input to the terminal step's completion,
 *   formatted like OpenCode's Locale.duration; the model is its display name, or
 *   `provider/id` when the catalog does not know it. The line is a custom session entry,
 *   so it never reaches the model and still renders after /resume.
 *
 * As in OpenCode, a response that arrives in a single stream event has a decode window
 * of only a few milliseconds, so its rate is a meaningless large number.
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

/** Footer refresh cadence while streaming. OpenCode has no live value; this only smooths the display. */
const LIVE_INTERVAL_MS = 250;

/** Characters per output token until a completed step calibrates the ratio. */
const FALLBACK_CHARS_PER_TOKEN = 4;

/** Completed steps kept for calibrating live estimates, across runs, so a session learns its own ratio. */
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
	/** Streamed characters, used to estimate tokens before usage exists. */
	chars: number;
	/** Provider-reported partial output tokens, when the provider sends usage mid-stream. */
	live?: number;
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

/** Compact elapsed time, matching OpenCode's Locale.duration: 850ms, 12.4s, 3m 5s, 2h 10m, 1d 4h. */
export function formatDuration(input: number) {
	const ms = Math.max(0, Math.round(input));
	if (ms < 1_000) return `${ms}ms`;
	if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
	if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1_000)}s`;
	if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
	return `${Math.floor(ms / 86_400_000)}d ${Math.floor((ms % 86_400_000) / 3_600_000)}h`;
}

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

/** Decode window: first streamed token to end of stream, falling back to the request window. */
function decodeMs(step: Step, now: number) {
	return Math.max(0, (step.streamed ?? now) - (step.firstToken ?? step.created));
}

function stepTokens(step: Step, ratio: number) {
	if (step.streamed !== undefined) return step.output;
	if (step.live !== undefined) return step.live;
	return Math.round(step.chars / ratio);
}

/**
 * Output tokens per decode second, or undefined until there is something to divide.
 *
 * Every recorded step must have a stream boundary, matching OpenCode, which hides the
 * number entirely until each step of the turn has finished streaming. `streaming` is the
 * in-flight step; it is only counted once it produced its first token, because the wait
 * for that token is not part of the decode window. `calibration` supplies the
 * characters-per-token ratio for estimates and may include earlier turns.
 */
export function measure(
	steps: readonly Step[],
	streaming: Step | undefined,
	now: number,
	calibration: readonly Step[] = steps,
): Measurement | undefined {
	const ratio = charsPerToken(calibration);
	let output = 0;
	let decode = 0;
	let counted = 0;
	for (const step of steps) {
		if (step.streamed === undefined) return undefined;
		output += step.output;
		decode += decodeMs(step, now);
		counted++;
	}
	if (streaming?.firstToken !== undefined) {
		output += stepTokens(streaming, ratio);
		decode += decodeMs(streaming, now);
		counted++;
	}
	if (counted === 0 || output <= 0 || decode <= 0) return undefined;
	// Aggregate before dividing, so each step is weighted by its provider-active duration.
	return { tps: output / (decode / 1_000), output, decodeMs: decode, steps: counted };
}

export default function (pi: ExtensionAPI) {
	let steps: Step[] = [];
	let calibration: Step[] = [];
	let streaming: Step | undefined;
	let workingText: string | undefined;
	let lastLiveAt = 0;
	/** Created time of the task's first input; OpenCode's duration anchor. */
	let promptAt: number | undefined;
	/** Completion of the latest assistant step; the terminal one ends the task. */
	let completedAt: number | undefined;
	/** Model of the latest assistant step, resolved to a label when the task concludes. */
	let terminal: { provider: string; model: string } | undefined;

	const reset = () => {
		steps = [];
		streaming = undefined;
		lastLiveAt = 0;
		promptAt = undefined;
		completedAt = undefined;
		terminal = undefined;
	};

	const resetCalibration = () => {
		calibration = [];
	};

	const showLive = (ctx: ExtensionContext, now: number) => {
		if (!ctx.hasUI) return;
		const value = measure(steps, streaming, now, calibration);
		const text = value ? `Working · ${value.tps.toFixed(1)} tok/s` : undefined;
		if (text === workingText) return;
		workingText = text;
		ctx.ui.setWorkingMessage(text);
	};

	const restoreWorking = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		workingText = undefined;
		ctx.ui.setWorkingMessage();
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

	pi.on("model_select", () => resetCalibration());

	pi.on("agent_settled", (_event, ctx) => {
		// OpenCode draws its footer only on a terminal step, so the line lands once per task,
		// after retries, compaction, and queued follow-ups have finished. Resetting here
		// rather than on agent_start matters: agent.continue() re-emits agent_start for a
		// retry or compaction, which must not restart the task measurement.
		const value = measure(steps, undefined, Date.now());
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

	pi.on("message_start", (event) => {
		const message = event.message;
		if (message.role === "user" || message.role === "custom") {
			// A task is anchored to its first input; a steer mid-run does not restart the clock.
			if (promptAt === undefined) promptAt = message.timestamp;
			return;
		}
		if (message.role !== "assistant") return;
		// One assistant message is one provider request: a fresh step with a fresh request window.
		streaming = { created: Date.now(), output: 0, chars: 0 };
	});

	pi.on("message_update", (event, ctx) => {
		if (event.message.role !== "assistant" || !streaming) return;
		const update = event.assistantMessageEvent;
		const now = Date.now();
		const streamed = delta(update);
		if (streaming.firstToken === undefined && (startsOutput(update) || streamed !== undefined))
			streaming.firstToken = now;
		if (streamed !== undefined) streaming.chars += streamed.length;
		// Providers that report usage mid-stream (Gemini) beat any character estimate.
		const output = event.message.usage?.output;
		if (typeof output === "number" && output > 0) streaming.live = output;
		if (now - lastLiveAt < LIVE_INTERVAL_MS) return;
		lastLiveAt = now;
		showLive(ctx, now);
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant" || !streaming) return;
		const now = Date.now();
		streaming.streamed = now;
		streaming.output = Math.max(0, event.message.usage?.output ?? 0);
		streaming.live = undefined;
		steps.push(streaming);
		calibration.push(streaming);
		if (calibration.length > CALIBRATION_STEPS) calibration.splice(0, calibration.length - CALIBRATION_STEPS);
		completedAt = now;
		terminal = { provider: event.message.provider, model: event.message.model };
		streaming = undefined;
		showLive(ctx, now);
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
