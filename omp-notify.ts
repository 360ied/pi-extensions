/**
 * omp-notify (minimal) — completion / input-waiting notifications as an upstream-pi extension.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Cut down for ONE setup only:
 *   foot (outer terminal) + tmux inside it (`allow-passthrough off`,
 *   `monitor-bell on`) on Linux with `notify-send` + a D-Bus session bus.
 *
 * Why this is all that's needed here:
 * - foot understands neither OSC 9 nor OSC 99 toasts, and with tmux
 *   `allow-passthrough off` no DCS-wrapped OSC would reach it anyway, so every
 *   in-band sequence except BEL is dead code on this setup.
 * - BEL is enough for tmux: `monitor-bell on` flags the pane.
 * - `notify-send` delivers the real desktop toast (DBus session bus present).
 *
 * Delivery per toast: BEL on stdout + detached `notify-send`. Nothing else.
 * Fire-and-forget throughout: notification failures never touch the agent.
 *
 * Behaviour:
 * - `agent_settled` (falls back to `agent_end` on old hosts) → "Complete" toast.
 * - `agent_settled` after a failed run → "Stopped with error" toast.
 * - `ui_prompt_start` or an ask-like `tool_call` → "Waiting for input" toast.
 * - Aborted runs stay silent, as do settles with zero evidence (no
 *   preceding `agent_end` and no `messages` payload).
 * - Child sessions in a pi-subagents runner (`PI_SUBAGENT_CHILD=1`) stay
 *   fully silent: the extension registers no handlers there, so subagent
 *   finishes never toast. (Foreground children never load ambient
 *   extensions, so they need no handling here.)
 *
 * Runtime: plain Node.js, zero dependencies (Node >= 22).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { spawn } from "node:child_process";

// ============================================================================
// Hardcoded toggles — edit and reload the extension to change behaviour.
// ============================================================================

const NOTIFY_COMPLETION = true;
const NOTIFY_ERROR = true;
const NOTIFY_ASK = true;

const APP_NAME = "pi";

// ============================================================================
// Outcome tracking: what did the settled run actually do?
// ============================================================================

function lastAssistantStopReason(messages: unknown): string | undefined {
	if (!Array.isArray(messages)) return undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as { role?: unknown; stopReason?: unknown } | undefined;
		if (m?.role === "assistant") {
			return typeof m.stopReason === "string" ? m.stopReason : undefined;
		}
	}
	return undefined;
}

function sessionTitle(ctx: unknown): string {
	try {
		const raw = (
			ctx as { sessionManager?: { getSessionName?: () => unknown } } | undefined
		)?.sessionManager?.getSessionName?.();
		if (typeof raw === "string") {
			// Session names feed notify-send argv: strip control chars that
			// would spoof multi-line toasts, then cap length.
			const clean = raw.replace(/[\r\n\x00-\x1F\x7F]+/g, " ").trim().slice(0, 120);
			if (clean) return clean;
		}
	} catch {
		// Best effort only.
	}
	return APP_NAME;
}

// ============================================================================
// Delivery: BEL (tmux monitor-bell) + notify-send (desktop toast)
// ============================================================================

/** Fire-and-forget detached spawn: never throws, never keeps the loop alive. */
function spawnDetached(file: string, args: string[]): void {
	try {
		const child = spawn(file, args, { detached: true, stdio: "ignore" });
		child.on("error", () => {});
		child.unref();
	} catch {
		// Best-effort: notification delivery must not fail the agent.
	}
}

function notify(title: string, body: string, urgency: "normal" | "critical" = "normal"): void {
	// BEL on a pty lets tmux `monitor-bell` flag the pane. Skip it when
	// stdout isn't a TTY so piped output doesn't collect 0x07 bytes.
	try {
		if (process.stdout.isTTY) process.stdout.write("\x07");
	} catch {
		// A closed stdout must not fail the caller.
	}
	// Linux-only desktop half. Anything else stays BEL-only by design; the
	// platform + session-bus checks just avoid spawning a doomed process.
	if (process.platform !== "linux") return;
	if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.DBUS_SESSION_BUS_ADDRESS)
		return;
	spawnDetached("notify-send", [
		"--app-name",
		APP_NAME,
		`--urgency=${urgency}`,
		"--expire-time=5000",
		title,
		body,
	]);
}

// ============================================================================
// Extension wiring
// ============================================================================

/** Tool names treated as "waiting for user input" (hyphen-normalized). */
const ASK_TOOL_NAMES = new Set([
	"ask",
	"ask-user-question",
	"question",
	"questionnaire",
	"prompt-user",
	"request-input",
]);

/** Matches `ask_user_question` as well as `ask-user-question`, case-insensitively. */
function isAskTool(name: string): boolean {
	return ASK_TOOL_NAMES.has(name.toLowerCase().replace(/_/g, "-"));
}

type ToastKind = "completion" | "error" | "ask";

/** Per-kind toast dedupe so `tool_call` + `ui_prompt_start` for one question don't double-notify. */
const DEDUPE_MS = 3000;

export default function ompNotify(pi: ExtensionAPI): (() => void) | void {
	// Background subagents run in a detached pi-subagents runner process
	// (PI_SUBAGENT_CHILD=1) that loads ambient extensions into each child
	// session. Toasting there would notify per subagent finish while the
	// parent keeps working, so stay inert — same as pi-subagents itself.
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	if (!pi || typeof (pi as { on?: unknown }).on !== "function") {
		throw new TypeError("omp-notify: ExtensionAPI.on is missing");
	}
	const on = pi.on as unknown as (
		event: string,
		handler: (ev: unknown, ctx: unknown) => void,
	) => (() => void) | void;
	const offs: Array<() => void> = [];
	function safeOn(event: string, handler: (ev: unknown, ctx: unknown) => void): void {
		const off = on(event, handler);
		if (typeof off === "function") offs.push(off);
	}

	const lastSentAt: Record<ToastKind, number> = { completion: 0, error: 0, ask: 0 };
	function sendOnce(kind: ToastKind, title: string, body: string): void {
		const now = Date.now();
		if (now - lastSentAt[kind] < DEDUPE_MS) return;
		lastSentAt[kind] = now;
		notify(title, body, kind === "error" ? "critical" : "normal");
	}

	// `agent_end` fires per attempt (retries included); stash the outcome, but
	// only toast on `agent_settled`, which fires once the run truly settles
	// (no retry/compaction/queued continuation will follow).
	let lastStopReason: string | undefined;
	let sawEnd = false;

	function stopReasonFromEv(ev: unknown): string | undefined {
		try {
			return lastAssistantStopReason((ev as { messages?: unknown } | undefined)?.messages);
		} catch {
			return undefined;
		}
	}

	safeOn("agent_end", ev => {
		lastStopReason = stopReasonFromEv(ev);
		sawEnd = true;
	});

	const handleSettled = (ev: unknown, ctx: unknown) => {
		// Prefer the settling event's own payload; fall back to the stashed
		// `agent_end` outcome. Consume the stash so a settle without a
		// preceding end can't reuse the previous run's outcome.
		const settledReason = stopReasonFromEv(ev);
		const hadEnd = sawEnd;
		const reason = settledReason ?? (hadEnd ? lastStopReason : undefined);
		const evHadMessages = Array.isArray((ev as { messages?: unknown } | undefined)?.messages);
		lastStopReason = undefined;
		sawEnd = false;
		if (reason === undefined && !hadEnd && !evHadMessages) return; // zero evidence: stay silent
		const title = sessionTitle(ctx);
		if (reason === "error") {
			if (!NOTIFY_ERROR) return;
			sendOnce("error", title, "Stopped with error");
			return;
		}
		if (reason === "aborted") return;
		// Only "error" and "aborted" are special-cased by design;
		// unknown/absent reasons toast as Complete.
		if (!NOTIFY_COMPLETION) return;
		sendOnce("completion", title, "Complete");
	};

	// `agent_settled` exists on current upstream hosts. Older hosts without
	// it throw on unknown events — fall back to notifying directly on
	// `agent_end`. (If a host silently ignores unknown events instead of
	// throwing, the fallback never engages and old hosts stay quiet: a
	// known limitation, see README.)
	try {
		safeOn("agent_settled", handleSettled);
	} catch {
		safeOn("agent_end", (ev, ctx) => handleSettled(ev, ctx));
	}

	const handleAsk = () => {
		if (!NOTIFY_ASK) return;
		sendOnce("ask", APP_NAME, "Waiting for input");
	};

	try {
		safeOn("ui_prompt_start", handleAsk);
	} catch {
		// Host predates `ui_prompt_*` events; `tool_call` below still covers ask tools.
	}

	try {
		safeOn("tool_call", ev => {
			const name = (ev as { toolName?: unknown } | undefined)?.toolName;
			if (typeof name === "string" && isAskTool(name)) handleAsk();
		});
	} catch {
		// Host without `tool_call` events; nothing to do.
	}

	return () => {
		for (const off of offs) {
			try {
				off();
			} catch {
				// Unsubscribe is best-effort.
			}
		}
	};
}
