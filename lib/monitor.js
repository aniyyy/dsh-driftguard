/**
 * M0/M1/M2/M4/M6 — per-session evidence projection and prompt discipline.
 *
 * Correctness principle: the session log is the ONLY source of truth. This
 * module registers a pure fold over committed Session events to maintain a
 * bounded, task-scoped evidence model:
 *   - user requests create task-level delivery obligations (explicit only);
 *   - tool/call + tool/result are correlated by callId so a write is only
 *     WRITE_SUCCEEDED when the matching result reports success;
 *   - written "DECISION:" lines form a decision ledger, not reasoning keywords;
 *   - operation-level scope signals come from tool arguments, not self-talk.
 *
 * No generic compaction hook exists in this DSH version; recovery works by
 * re-injecting a compact snapshot rather than intercepting compaction.
 */

import { objectSchema, check } from './schema.js'
import {
  isTask, isArtifact, isCallRecord, isDecision, isScopeSignal,
  parseDeliveryRequest, createTask, addObligations, applyEvidence,
  evidenceForCommand, taskDrift, deliveryGaps, applyDecisionLine,
  decisionReminder, classifyOperation, scopeSignalsForOperation,
  scopeWarning, deliveryChecklist, markDeliveryFailure,
} from './taskmodel.js'

export const KEY = 'driftguardMonitor'

const isTodo = check.objectOf((t) =>
  check.string(t.content) &&
  (t.status === 'pending' || t.status === 'in_progress' || t.status === 'completed'))

/**
 * Map a delivery command string to the obligation types it affects. Reuses
 * the same request classifier as user messages so command text (`git commit`,
 * `git push`, `deploy`, ...) resolves to the same obligation vocabulary.
 */
function deliveryTypesFromCommand(command) {
  return parseDeliveryRequest(command || '')
}

export const stateSchema = objectSchema({
  // M0 — bounded run counters
  turn: check.nonnegative,
  step: check.nonnegative,
  toolCalls: check.nonnegative,
  maxOutputChars: check.nonnegative,
  lastOutputChars: check.nonnegative,
  byTool: check.arrayOf(check.objectOf((entry) =>
    check.string(entry.name) && check.nonnegative(entry.count) && check.nonnegative(entry.lastSize))),
  repeatedReadStreak: check.nonnegative,
  lastReadTarget: check.string,
  lastNudgeAtCall: check.nonnegative,
  // M2 — whole-list todo snapshots (last-write-wins, never auto-completed)
  todos: check.arrayOf(isTodo),
  todoWriteCount: check.nonnegative,
  // M6 — task-scoped obligations
  tasks: check.arrayOf(isTask),
  currentTaskId: check.string,
  taskSeq: check.nonnegative,
  // M2 — artifacts with real call/result correlation
  artifacts: check.arrayOf(isArtifact),
  calls: check.arrayOf(isCallRecord),
  // M1 — written decision ledger
  decisions: check.arrayOf(isDecision),
  // M4 — operation-level scope signals
  scopeSignals: check.arrayOf(isScopeSignal),
  lastTurnStopTurn: check.nonnegative,
}).strict()

function initialState() {
  return {
    turn: 0,
    step: 0,
    toolCalls: 0,
    maxOutputChars: 0,
    lastOutputChars: 0,
    byTool: [],
    repeatedReadStreak: 0,
    lastReadTarget: '',
    lastNudgeAtCall: 0,
    todos: [],
    todoWriteCount: 0,
    tasks: [],
    currentTaskId: '',
    taskSeq: 0,
    artifacts: [],
    calls: [],
    decisions: [],
    scopeSignals: [],
    lastTurnStopTurn: 0,
  }
}

/** Flatten the textual content of a UserMessage / AssistantMessage / tool result. */
export function messageText(message) {
  if (!message) return ''
  const content = message.content
  if (Array.isArray(content)) {
    return content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
  }
  return typeof content === 'string' ? content : ''
}

function contentChars(blocks) {
  let chars = 0
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (block && typeof block.text === 'string') chars += block.text.length
      else if (typeof block === 'string') chars += block.length
    }
  } else if (typeof blocks === 'string') {
    chars = blocks.length
  }
  return chars
}

/** tool/call.arguments arrives as a JSON string on the session log. */
function parsedArgs(args) {
  let value = args
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return null }
  }
  return value && typeof value === 'object' ? value : null
}

/**
 * Read-target key for repeated-read detection.
 *
 * A repeated read is a repeated read whether it arrives as `read`, as
 * `ops_inspect_local_file`, or as `bash: cat/sed/head/tail`. The review's
 * complaint was that the old version only counted the first two, so the
 * commonest case in real sessions was invisible. classifyOperation already
 * labels shell reads as FILE_READ with a path, so reuse it instead of keeping a
 * second, narrower list here.
 */
function readTarget(name, args) {
  const direct = name === 'read' || name === 'ops_inspect_local_file' || name === 'read_file'
  if (direct) {
    const value = parsedArgs(args)
    if (!value) return ''
    const path = value.file_path ?? value.path ?? value.filePath ?? value.target ?? ''
    return typeof path === 'string' ? path : ''
  }
  const op = classifyOperation(name, args)
  // A shell read only counts when we could identify the file; `cat *.log` or
  // `sed -n p file` without a path would otherwise collapse every invocation
  // onto the same empty key and inflate the streak.
  return op.kind === 'FILE_READ' && op.target ? op.target : ''
}

export function makeProjectionDefinition(config) {
  return {
    key: KEY,
    stateVersion: 3,
    stateSchema,
    init: () => initialState(),
    apply: (state, event) => {
      if (!event || typeof event !== 'object') return state
      const type = event.type
      const data = event.data ?? {}
      const step = typeof data.step === 'number' ? data.step : state.step

      // --- tool/call: record call, possible write artifact, scope signals ----
      if (type === 'tool/call') {
        const name = typeof data.name === 'string' ? data.name : 'unknown'
        const callId = typeof data.callId === 'string' ? data.callId : ''
        const target = readTarget(name, data.arguments)
        const streak = target && target === state.lastReadTarget
          ? state.repeatedReadStreak + 1
          : target ? 1 : 0
        const op = classifyOperation(name, data.arguments)
        let next = {
          ...state,
          toolCalls: state.toolCalls + 1,
          turn: typeof data.turn === 'number' ? data.turn : state.turn,
          step,
          repeatedReadStreak: streak,
          lastReadTarget: target || state.lastReadTarget,
          byTool: updateCount(state.byTool, name),
          // Keep the command on the call record: tool/result carries only a
          // callId, so delivery evidence (e.g. `git commit`) must be classified
          // from the arguments captured here, not from the result event.
          calls: callId
            ? [...state.calls, { callId, name, taskId: state.currentTaskId, step, command: op.command }].slice(-60)
            : state.calls,
        }

        if (op.kind === 'FILE_WRITE' && op.target && callId) {
          next = {
            ...next,
            artifacts: [...state.artifacts, {
              path: op.target, status: 'WRITE_ATTEMPTED', callId, taskId: state.currentTaskId,
            }].slice(-60),
          }
        }
        const signals = scopeSignalsForOperation(op)
        if (signals.length) {
          next = {
            ...next,
            scopeSignals: [...state.scopeSignals, ...signals.map((s) => ({ ...s, step }))].slice(-40),
          }
        }
        return next
      }

      // --- tool/result: correlate by callId before accepting a write --------
      if (type === 'tool/result') {
        const chars = contentChars(data.message?.content ?? data.content)
        const callId = typeof data.message?.source?.callId === 'string'
          ? data.message.source.callId
          : (typeof data.callId === 'string' ? data.callId : '')
        const isError = data.message?.isError === true || data.error !== undefined || data.isError === true
        const text = messageText(data.message)
        let next = {
          ...state,
          lastOutputChars: chars,
          maxOutputChars: Math.max(state.maxOutputChars, chars),
        }

        if (callId) {
          const matched = state.calls.find((c) => c.callId === callId)
          // A refusal is not a failed write: the operation never ran. DSH
          // reports denials through a tool result carrying the error, so the
          // distinction has to be read from the error payload rather than
          // inferred from `isError` alone.
          const errorText = `${JSON.stringify(data.error ?? {})} ${isError ? text.slice(0, 200) : ''}`
          const refused = /den(?:ied)?\b|reject|cancel|not\s+permitted|READ_ONLY|拒绝|取消/i.test(errorText)
          const status = refused ? 'WRITE_REJECTED' : isError ? 'WRITE_FAILED' : 'WRITE_SUCCEEDED'
          const artifacts = state.artifacts.map((a) =>
            a.callId === callId && a.status !== status ? { ...a, status } : a)
          next = { ...next, artifacts }
          if (matched) {
            // Classify from the command captured at call time. The result event
            // carries only a callId, so re-running classification on the bare
            // tool name would lose `git commit`/`git push` and never emit
            // delivery evidence.
            const cmd = matched.command || ''
            const op = classifyOperation(matched.name, cmd)
            const deliveryCmd = op.kind === 'DELIVERY_COMMAND' ||
              /\b(?:git\s+commit|git\s+push|deploy|部署)\b/i.test(cmd)
            if (deliveryCmd) {
              if (isError) {
                // A delivery command that RAN and reported an error is direct
                // in-session evidence of failure. Mark FAILED. Silence (no
                // matching call at all) never reaches here, so an obligation
                // is never reported unmet just because this session did not
                // observe the delivery — it may have happened elsewhere.
                next = {
                  ...next,
                  tasks: markDeliveryFailure(next.tasks, matched.taskId,
                    deliveryTypesFromCommand(cmd), `${cmd} -> tool error`),
                }
              } else {
                const evidence = evidenceForCommand(`${matched.name} ${cmd}`, text, true)
                if (evidence.length) {
                  // Tag evidence with the step that produced it so an obligation
                  // created later cannot be discharged by this write.
                  next = {
                    ...next,
                    tasks: applyEvidence(next.tasks, matched.taskId,
                      evidence.map((e) => ({ ...e, step }))),
                  }
                }
              }
            }
          }
        }

        const metaStr = data.meta ? JSON.stringify(data.meta) : ''
        if (/job/i.test(metaStr) && /regist/i.test(metaStr)) {
          next = {
            ...next,
            tasks: applyEvidence(next.tasks, state.currentTaskId, [{ type: 'scheduled_job', detail: 'job registered' }]),
          }
        }
        return next
      }

      // --- todo/write: whole-list snapshot, never auto-mark completed -------
      if (type === 'todo/write') {
        const todos = Array.isArray(data.todos) ? data.todos.filter(isTodo) : []
        return {
          ...state,
          todos: todos.map((t) => ({ content: t.content, status: t.status })),
          todoWriteCount: state.todoWriteCount + 1,
        }
      }

      // --- user/message: explicit obligations + written decisions -----------
      if (type === 'user/message') {
        const text = messageText(data)
        let next = state
        const types = parseDeliveryRequest(text)
        if (types.length) {
          const created = createTask(state.tasks, state.taskSeq + 1, state.turn, text.slice(0, 200))
          next = {
            ...next,
            // Stamp the creating step: an obligation made now cannot be
            // discharged by evidence produced before this point.
            tasks: addObligations(created.tasks, created.currentTaskId, types, step),
            currentTaskId: created.currentTaskId,
            taskSeq: state.taskSeq + 1,
          }
        }
        if (/DECISION:/i.test(text)) {
          next = { ...next, decisions: applyDecisionLine(next.decisions, text) }
        }
        return next === state ? state : next
      }

      if (type === 'job/registered') {
        return {
          ...state,
          tasks: applyEvidence(state.tasks, state.currentTaskId, [{ type: 'scheduled_job', detail: 'job registered' }]),
        }
      }

      // --- assistant/message + step/end: output size + written decisions ----
      if (type === 'assistant/message' || type === 'step/end') {
        const chars = contentChars(data.message?.content ?? data.content ?? data.text)
        let next = state
        if (chars > 0) next = { ...next, maxOutputChars: Math.max(state.maxOutputChars, chars) }
        const text = messageText(data.message)
          + (typeof data.text === 'string' ? data.text : '')
          + (typeof data.content === 'string' ? data.content : '')
        if (/DECISION:/i.test(text)) {
          next = { ...next, decisions: applyDecisionLine(next.decisions, text) }
        }
        return next === state ? state : next
      }

      if (type === 'turn/start') {
        return { ...state, turn: typeof data.turn === 'number' ? data.turn : state.turn }
      }
      if (type === 'turn/end') {
        return { ...state, lastTurnStopTurn: typeof data.turn === 'number' ? data.turn : state.turn }
      }

      return state
    },
  }
}

function updateCount(byTool, name) {
  const index = byTool.findIndex((entry) => entry.name === name)
  if (index < 0) {
    if (byTool.length >= 30) return byTool
    return [...byTool, { name, count: 1, lastSize: 0 }]
  }
  const next = [...byTool]
  next[index] = { ...next[index], count: next[index].count + 1 }
  return next
}

/** Build the concise prompt-body text from current projection state. */
export function guidanceText(config, state) {
  const parts = [
    'DriftGuard (soft guidance): keep a short written plan and update it as facts change; ' +
    'commit to a storage/design decision once evidence supports it, then build on that decision instead of re-litigating it.',
    'Before a large multi-file task, state the objective, constraints, decision, next concrete action, and what would count as done. ' +
    'Finish every run with a short status + what remains; never end silently.',
    'Delivery obligations are created only by explicit user requests; negations, discussion and hypotheticals create none.',
  ]
  if (state && state.toolCalls >= config.nudgeAfterCalls) {
    parts.push(
      `This session has ${state.toolCalls} tool calls and peak output ${state.maxOutputChars} chars. ` +
      'Prefer grep to locate then read only the target range; avoid re-reading the same file more than three times; ' +
      'summarize decisions in writing rather than repeating reasoning.',
    )
  }
  if (state && state.repeatedReadStreak >= config.repeatedReadThreshold) {
    parts.push(
      `Repeated-read streak detected on the same target (${state.repeatedReadStreak}). ` +
      'Do not re-read it — commit what you already know to notes and move to the next action.',
    )
  }
  const drift = taskDrift(state)
  if (drift.length > 0) {
    parts.push(
      `Open tasks with no matching write yet: ${drift.join('; ')}. ` +
      'Either do the work, or update the task — do not claim done without an artifact.',
    )
  }
  const scope = scopeWarning(state, config)
  if (scope) parts.push(scope)
  // Only obligations with DIRECT in-session evidence of a failed delivery
  // attempt are reported. PENDING/IN_PROGRESS are deliberately silent: the
  // projection is per-session and cannot see a commit made in another session
  // or on the command line, so absence of evidence is not evidence of absence.
  const failed = deliveryGaps(state)
  if (failed.length > 0) {
    parts.push(
      `Delivery attempts that FAILED in this session: ${failed.join(', ')}. ` +
      'Retry them or report the failure — do not claim success.',
    )
  }
  const reminder = decisionReminder(state?.decisions)
  if (reminder) parts.push(reminder)
  return parts.join('\n')
}

// Re-export the task-scoped helpers so consumers can import them from one place.
export { taskDrift, deliveryGaps, scopeWarning, deliveryChecklist }
