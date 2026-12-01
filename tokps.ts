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
 * - Footer status line: the live rate while a response streams, cleared when the run
 *   settles. In-flight tokens are estimated from streamed characters (calibrated by
 *   recent completed steps) unless the provider reports partial usage mid-stream; the
 *   number is corrected against exact usage when the stream ends.
 * - Transcript: a dim `· 60.0 tok/s` line after each step, mirroring OpenCode's
 *   assistant footer. It is a custom session entry, so it never reaches the model and
 *   the stored value still renders after /resume.
 *
 * As in OpenCode, a response that arrives in a single stream event has a decode window
 * of only a few milliseconds, so its rate is a meaningless large number.
 *
 * OpenCode sources:
 *   packages/util/src/session-turn.ts             tokensPerSecond()
 *   packages/core/src/session/runner/publish-llm-event.ts   first-token/streamed marks
 */

import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const ENTRY_TYPE = "tokps";
const STATUS_KEY = "tokps";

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
	let status: string | undefined;
	let lastLiveAt = 0;

	const reset = () => {
		steps = [];
		streaming = undefined;
		lastLiveAt = 0;
	};

	const resetCalibration = () => {
		calibration = [];
	};

	const paint = (ctx: ExtensionContext, text: string | undefined) => {
		if (!ctx.hasUI || text === status) return;
		status = text;
		ctx.ui.setStatus(STATUS_KEY, text);
	};

	const paintMeasurement = (ctx: ExtensionContext, now: number) => {
		if (!ctx.hasUI) return;
		const value = measure(steps, streaming, now, calibration);
		paint(ctx, value ? ctx.ui.theme.fg("dim", `· ${value.tps.toFixed(1)} tok/s`) : undefined);
	};

	pi.on("session_start", (_event, ctx) => {
		reset();
		resetCalibration();
		// The host may have dropped extension statuses; force the next paint through.
		status = undefined;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	pi.on("model_select", () => resetCalibration());

	pi.on("agent_start", (_event, ctx) => {
		reset();
		paint(ctx, undefined);
	});

	pi.on("agent_settled", (_event, ctx) => {
		reset();
		paint(ctx, undefined);
	});

	pi.on("message_start", (event) => {
		if (event.message.role !== "assistant") return;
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
		paintMeasurement(ctx, now);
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
		streaming = undefined;
		paintMeasurement(ctx, now);
	});

	pi.on("turn_end", (event) => {
		// The step's tool results are persisted by now, so the line lands under the whole step.
		const value = measure(steps, undefined, Date.now());
		if (!value) return;
		return { entries: event.entries.concat({ type: "custom", customType: ENTRY_TYPE, data: value }) };
	});

	pi.registerEntryRenderer<Measurement>(ENTRY_TYPE, (entry, _options, theme) => {
		const tps = entry.data?.tps;
		if (typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0) return undefined;
		return new Text(theme.fg("dim", `· ${tps.toFixed(1)} tok/s`), 1, 0);
	});
}
