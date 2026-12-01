# Agent Optimizer

A targeted fix for the failure patterns seen in long agent runs: decision
oscillation, repeated file reads, unbounded tool output, scope creep, and
inline credential exposure.

## What it does

- **Evidence projection (M0).** A pure fold over committed Session events keeps
  per-session counters: tool calls, output sizes, repeat-read streaks, the current
  todo list, write/edit targets, scope signals, and delivery obligations. The
  session log remains the single source of truth.
- **Decision discipline (M1).** A compact system-prompt section, built from the
  projection, reminds the agent to commit to a decision once evidence supports
  it, keep a written plan, and end with an explicit status.
- **Task manager (M2).** Folds `todo/write` snapshots and write/edit targets to
  detect *open tasks with no matching artifact* (todo drift). Guidance surfaces
  the drift; the plugin never auto-marks a task completed.
- **Context optimizer (M3).** Model-facing text blocks longer than
  `outputCapChars` are trimmed to a head + tail with an explicit omitted-count
  marker. The lossless session log is untouched.
- **Scope guard (M4).** Reasoning that shows "user didn't ask" / over-engineering
  signals triggers a one-shot confirmation notice via `agent.inject()`. Soft only —
  it never vetoes a call.
- **Credential guard (M5).** A monotonic `ToolGuard` denies command-execution
  calls that carry inline passwords, secret env assignments, or URI credentials.
  The refusal never echoes the secret. Tool results are scrubbed with
  `[REDACTED]` as a second layer.
- **Delivery guard (M6).** On `agent/turn-stopping`, when the user asked for a
  scheduled job / deploy / commit that has no artifact, a structured delivery
  checklist is injected so it appears in the final reply instead of ending silently.
- **Nudge.** On a long or repetitive run, a short status note is queued with
  `agent.inject()` (it does not wake the agent).

## Design boundaries

- Hard control and soft guidance are separate: only the credential guard can
  veto a call. Guidance is prompt text and injected notices only.
- No generic compaction hook exists in this DSH version; recovery is a compact
  re-injected snapshot, not a compaction interceptor.
- No hand-rolled SQLite: per-session state lives in a projection derived from
  the session log.
- The guard applies only to command tools (configurable), so reading a source
  file that mentions `PASSWORD=...` is not wrongly denied.

## Configuration

All tunables live in the plugin Config: output cap, nudge thresholds,
repeat-read threshold, credential-guard tool list, and toggles for each layer.
Secrets are never stored in config.
