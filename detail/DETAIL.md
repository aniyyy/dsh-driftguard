# DriftGuard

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
- **Drift limits (M7).** `lib/limits.js` derives level-1/2/3 anomalies from
  the projection only: generation minutes (per-step, wall idle excluded),
  consecutive self-reversals in visible text (e.g. "the 10-minute value
  overturns my earlier conclusion"), reasoning block size, consecutive
  silent steps, per-file touch count, full re-reads, repository escapes,
  uncollected background jobs, unresolved ambiguity, and cross-turn topic
  regression (repeated touches of the previous question's endpoint tokens
  while the current question's endpoints go untouched). Only NEW
  escalations are injected; the same reminder is never re-sent verbatim.
- **Converge gate.** At level 3 the pre-execute hook refuses tools outside
  `CONVERGE_ALLOW` (`ask_user_question`, `write`, `edit`, `todo_write`,
  `present`, `job_output`, `job_kill`, `job_list`) so the only way forward
  is to write the conclusion or ask the user. It never fires before step 8.

## Design boundaries

- Hard control and soft guidance are separate: the credential guard vetoes a
  call, and the level-3 converge gate vetoes non-converging tools. Everything
  else is prompt text and injected notices.
- Measurement is mechanical, never semantic: file identity comes from paths
  and line ranges, ambiguity from re-quoted request shingles plus hedge words
  with no visible output, reversal loops from repeated self-correction words
  in visible text, cross-turn topic regression from mechanically extracted
  endpoint tokens (explicit reference words suppress false positives), and
  time from per-step generation time (wall idle is not model work).
- No generic compaction hook exists in this DSH version; recovery is a compact
  re-injected snapshot, not a compaction interceptor.
- No hand-rolled SQLite: per-session state lives in a projection derived from
  the session log.
- The guard applies only to command tools (configurable), so reading a source
  file that mentions `PASSWORD=...` is not wrongly denied.

## Configuration

All tunables live in the plugin Config: output cap (`outputCapChars` 8000),
generation-time limits (`genSoftMinutes` / `genHardMinutes` 10/20),
reversal-loop limits (`reversalSoft` / `reversalHard` 2/3), cross-turn sticky toggle (`enableCrossTurnSticky` true, `crossTurnStickySoft` / `crossTurnStickyHard` 2/4), reasoning
limits (`reasoningSoftChars` / `reasoningHardChars` 12000/20000),
`reasoningHardStreak`, `silentStepsHard`, `touchSoft` / `touchHard` /
`fullReadLimit`, `workspaceRoots` / `rootSwitchLimit` /
`rootEscapeLimit` (3), `pendingJobWarn`, `selfQuestionLimit`,
`enableClarifyGate`, `convergeGateArmed`, the credential-guard tool list,
and toggles for each layer. Secrets are never stored in config.
