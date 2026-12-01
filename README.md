# pi-extensions

Personal extensions for [Pi](https://github.com/earendil-works/pi) — small, dependency-free
TypeScript files that hook the agent loop, the footer, and the provider registry.

| Extension | What it does |
| --- | --- |
| [`omp-notify.ts`](omp-notify.ts) | Desktop notifications when a run settles or Pi is waiting for input. |
| [`opencode-go-live.ts`](opencode-go-live.ts) | Registers an `opencode-go` provider that pulls its live model catalog. |
| [`tokps.ts`](tokps.ts) | Tokens/second counter, ported from OpenCode: live rate in the working row plus one line per task in the transcript. |

## Install

Drop a file into your Pi extensions directory (or symlink it) and restart Pi:

```sh
ln -s "$PWD/tokps.ts" ~/.pi/agent/extensions/tokps.ts
```

Each file is self-contained and has no runtime dependencies beyond Pi's own packages
(`Node >= 22`).

## omp-notify

Completion / input-waiting toasts for one specific setup: `foot` + `tmux`
(`allow-passthrough off`, `monitor-bell on`) on Linux with `notify-send` and a D-Bus
session bus. Delivery per toast is BEL on stdout plus a detached `notify-send`; nothing
else, because every other in-band escape sequence is dead code under those settings.

- `agent_settled` (falls back to `agent_end` on older hosts) → "Complete" toast.
- `agent_settled` after a failed run → "Stopped with error" toast.
- `ui_prompt_start` or an ask-like `tool_call` → "Waiting for input" toast.
- Aborted runs stay silent, and child sessions in a pi-subagents runner
  (`PI_SUBAGENT_CHILD=1`) never toast.

Behaviour toggles are constants at the top of the file: edit and reload.

## opencode-go-live

Registers the `opencode-go` provider and refreshes its model list from
`https://opencode.ai/inference/go/v1/models` — names, endpoints, modalities, reasoning
support, price tiers, and context/output limits. It maps each OpenCode API flavor onto
the matching Pi adapter (`openai-completions`, `openai-responses`,
`anthropic-messages`, Google `generate-content`) and preserves Pi's hand-tuned transport
metadata across upstream model renames. Without network access or a credential it falls
back to the stored or built-in catalog.

## tokps

Reproduces OpenCode's tokens/second arithmetic on the marks Pi exposes. A step is
measured from its first streamed output token to the end of the response body, so
time-to-first-token never dilutes the rate; a turn sums tokens and decode windows before
dividing, weighting each step by its own provider-active time.

- **Spinner row:** a live speedometer, e.g. `Working · 83.4 tok/s`: tokens over the last
  three seconds of streaming, repainted with the working spinner's 80 ms cadence. Before
  the first token it counts from the prompt, or from the end of the previous turn for a
  tool step, so request latency is included (`Working · first token in 2.1s`). It swings
  with the stream and decays to `0.0 tok/s` when output stalls, instead of holding a
  cumulative average; the default message returns when the step ends. In-flight tokens
  come from the provider's own accounting when it reports usage mid-stream, otherwise
  from streamed characters and a ratio calibrated against the last 20 completed steps
  (falling back to 3 chars/token), so the meter's scale is an estimate and need not match
  the exact transcript number.
- **Transcript:** one dim line when the task concludes, e.g.
  `Hy4 flash · 23.6s · 191.4 tok/s`. The time is wall clock from the task's first input
  to the terminal step's completion, so it includes TTFT and tool time, and is formatted
  like OpenCode's `Locale.duration`; the model is its catalog display name, falling back
  to `provider/id`. OpenCode draws its assistant footer only on a terminal step, so the
  line lands once per task, after every tool step, retry, and queued follow-up. It is
  stored as a custom session entry, so it never reaches the model and still renders after
  `/resume`.

As in OpenCode, a response that arrives in a single stream event has a decode window of
only a few milliseconds, so its rate is a meaningless large number.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
