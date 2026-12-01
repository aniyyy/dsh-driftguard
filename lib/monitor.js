/**
 * M0/M1/M2 — per-session evidence projection and prompt discipline.
 *
 * The session log is the source of truth. This module registers a pure fold over
 * committed Session events to maintain bounded counters (tool calls per name,
 * repeated-read streaks, output sizes). The folded state feeds:
 *   - a system-prompt section with compact, current guidance (M1/M2 soft layer);
 *   - a periodic agent.inject() nudge when a run goes long or re-reads a file.
 *
 * No generic compaction hook exists in this DSH version; recovery works by
 * re-injecting a compact snapshot rather than intercepting compaction.
 */

import { objectSchema, check } from './schema.js'

export const KEY = 'agentOptimizerMonitor'

const isTodo = check.objectOf((t) =>
  check.string(t.content) &&
  (t.status === 'pending' || t.status === 'in_progress' || t.status === 'completed'))
const isWrite = check.objectOf((w) =>
  check.string(w.tool) && check.string(w.target) && check.nonnegative(w.step))

export const stateSchema = objectSchema({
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
  // M2 — task management
  todos: check.arrayOf(isTodo),
  writes: check.arrayOf(isWrite),
  todoWriteCount: check.nonnegative,
  // M4 — scope guard
  scopeSignals: check.nonnegative,
  lastScopeSignalAtStep: check.nonnegative,
  // M6 — delivery guard
  deliveryVerbs: check.arrayOf(check.string),
  jobRegistered: (v) => v === true || v === false,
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
    // M2
    todos: [],
    writes: [],
    todoWriteCount: 0,
    // M4
    scopeSignals: 0,
    lastScopeSignalAtStep: 0,
    // M6
    deliveryVerbs: [],
    jobRegistered: false,
    lastTurnStopTurn: 0,
  }
}

// M6 — delivery-intent verbs from the user request (zh + en).
const DELIVERY_VERB_RE = /deploy|commit|push|ship|release|publish|每天执行|定时|部署|提交|上线|发布|注册(?:成|为)?(?:定时|任务|job)|cron|schedule(?:d)?\s+(?:a\s+)?job|runs?\s+daily|daily\s+(?:job|task)|quartz\s+job|every\s+day/gi
// M4 — scope-creep self-talk in reasoning.
const SCOPE_CREEP_RE = /user didn'?t ask|user did not ask|not asked|out of scope|scope creep|over[- ]?engineer|nice to have but|前景更好但偏离|用户没(?:有)?要求|超出需求|画蛇添足/gi

/** Collect delivery-intent verbs found in arbitrary text. */
export function deliveryVerbsInText(text) {
  return collectMatches(text, DELIVERY_VERB_RE)
}

/** True when reasoning text contains a scope-creep signal. */
export function scopeSignalInText(text) {
  return hasMatch(text, SCOPE_CREEP_RE)
}

function hasMatch(text, re) {
  if (typeof text !== 'string') return false
  re.lastIndex = 0
  return re.test(text)
}

function collectMatches(text, re) {
  const out = []
  if (typeof text !== 'string') return out
  re.lastIndex = 0
  for (const match of text.matchAll(re)) {
    const value = match[0].toLowerCase()
    if (!out.includes(value)) out.push(value)
  }
  return out
}

/** Flatten the textual content of a UserMessage / AssistantMessage. */
export function messageText(message) {
  if (!message) return ''
  const content = message.content
  if (Array.isArray(content)) {
    return content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
  }
  return typeof content === 'string' ? content : ''
}

/** Extract total text size from a content-block array or a string. */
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

/** Parse tool arguments that arrive as a JSON string on the session log. */
function parsedArgs(args) {
  let value = args
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return null }
  }
  return value && typeof value === 'object' ? value : null
}

/** Coarse read-target key from tool arguments (for repeated-read detection). */
function readTarget(name, args) {
  if (name !== 'read' && name !== 'ops_inspect_local_file' && name !== 'read_file') return ''
  const value = parsedArgs(args)
  if (!value) return ''
  const path = value.file_path ?? value.path ?? value.filePath ?? value.target ?? ''
  return typeof path === 'string' ? path : ''
}

/** Write/edit target key (for M2 claim-vs-artifact checks). */
function writeTargetOf(name, args) {
  const lower = String(name ?? '').toLowerCase()
  if (!/write|edit|create|patch|save|apply/.test(lower)) return ''
  const value = parsedArgs(args)
  if (!value) return ''
  const path = value.file_path ?? value.path ?? value.filePath ?? value.file ?? value.target ?? ''
  return typeof path === 'string' ? path : ''
}

export function makeProjectionDefinition(config) {
  return {
    key: KEY,
    stateVersion: 2,
    stateSchema,
    init: () => initialState(),
    apply: (state, event) => {
      if (!event || typeof event !== 'object') return state
      const type = event.type
      let next = state

      if (type === 'tool/call') {
        const data = event.data ?? {}
        const name = typeof data.name === 'string' ? data.name : 'unknown'
        const target = readTarget(name, data.arguments)
        const streak = target && target === state.lastReadTarget
          ? state.repeatedReadStreak + 1
          : target ? 1 : 0
        next = {
          ...next,
          toolCalls: state.toolCalls + 1,
          turn: typeof data.turn === 'number' ? data.turn : state.turn,
          step: typeof data.step === 'number' ? data.step : state.step,
          repeatedReadStreak: streak,
          lastReadTarget: target || state.lastReadTarget,
          byTool: updateCount(state.byTool, name),
        }
        // M2 — remember successful-capable write/edit targets (bounded to last 40)
        const writeTarget = writeTargetOf(name, data.arguments)
        if (writeTarget) {
          next = {
            ...next,
            writes: [...state.writes, { tool: name, target: writeTarget, step: next.step }].slice(-40),
          }
        }
        return next
      }

      if (type === 'tool/result') {
        const chars = contentChars(event.data?.message?.content ?? event.data?.content)
        next = {
          ...next,
          lastOutputChars: chars,
          maxOutputChars: Math.max(state.maxOutputChars, chars),
        }
        // M6 — a job/registered event may also surface as a tool result marker.
        if (event.data?.meta && /job/i.test(JSON.stringify(event.data.meta)) && /regist/i.test(JSON.stringify(event.data.meta))) {
          next = { ...next, jobRegistered: true }
        }
        return next
      }

      // M2 — whole-list todo snapshot, last-write-wins.
      if (type === 'todo/write') {
        const todos = Array.isArray(event.data?.todos) ? event.data.todos.filter(isTodo) : []
        return {
          ...next,
          todos: todos.map((t) => ({ content: t.content, status: t.status })),
          todoWriteCount: state.todoWriteCount + 1,
        }
      }

      // M6 — capture delivery verbs from user messages and job registration.
      if (type === 'user/message') {
        const verbs = deliveryVerbsInText(messageText(event.data))
        if (verbs.length === 0) return state
        return {
          ...next,
          deliveryVerbs: [...new Set([...state.deliveryVerbs, ...verbs])],
        }
      }
      if (type === 'job/registered') {
        return { ...next, jobRegistered: true }
      }

      // assistant/message carries the final assistant text; reasoning blocks
      // also show up in step/end events in some runs. Count both for the
      // oversized-output signal seen in the source chain.
      if (type === 'assistant/message' || type === 'step/end') {
        const chars = contentChars(event.data?.message?.content ?? event.data?.content ?? event.data?.text)
        if (chars > 0) {
          next = { ...next, maxOutputChars: Math.max(state.maxOutputChars, chars) }
        }
        // M4 — fold scope-creep self-talk seen in reasoning.
        const text = messageText(event.data?.message) +
          (typeof event.data?.text === 'string' ? event.data.text : '') +
          (typeof event.data?.content === 'string' ? event.data.content : '')
        if (scopeSignalInText(text)) {
          const atStep = typeof event.data?.step === 'number' ? event.data.step : state.step
          next = {
            ...next,
            scopeSignals: state.scopeSignals + 1,
            lastScopeSignalAtStep: atStep,
          }
        }
        return next === state ? state : next
      }

      // M6 — remember the last turn we were asked to stop on (delivery check).
      if (type === 'turn/start') {
        return { ...next, turn: typeof event.data?.turn === 'number' ? event.data.turn : state.turn }
      }
      if (type === 'turn/end') {
        return { ...next, lastTurnStopTurn: typeof event.data?.turn === 'number' ? event.data.turn : state.turn }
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
    'Agent Optimizer (soft guidance): keep a short written plan and update it as facts change; ' +
    'commit to a storage/design decision once evidence supports it, then build on that decision instead of re-litigating it.',
    'Before a large multi-file task, state the objective, constraints, decision, next concrete action, and what would count as done. ' +
    'Finish every run with a short status + what remains; never end silently.',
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
  // M2 — surface todo drift: a task still in_progress/pending with no writes.
  const drift = taskDrift(state)
  if (drift.length > 0) {
    parts.push(
      `Open tasks with no matching write yet: ${drift.join('; ')}. ` +
      'Either do the work, or update the task — do not claim done without an artifact.',
    )
  }
  // M4 — scope discipline (soft).
  parts.push(
    'Do only what the user asked. If a change looks like "user didn\'t ask" or over-engineering, ' +
    'record it as a suggestion instead of changing the framework (registrars, global config, extra docs).',
  )
  // M6 — pending delivery obligations.
  const pending = deliveryGaps(state)
  if (pending.length > 0) {
    parts.push(
      `Delivery obligation not yet evidenced: ${pending.join(', ')}. ` +
      'Complete it or explicitly state in the final reply why it is not done.',
    )
  }
  return parts.join('\n')
}

/** M2 — open tasks that have no write/edit artifact on record. */
export function taskDrift(state) {
  if (!state || !Array.isArray(state.todos)) return []
  const open = state.todos.filter((t) => t.status !== 'completed')
  if (open.length === 0) return []
  const writes = Array.isArray(state.writes) ? state.writes.map((w) => w.target) : []
  const drift = []
  for (const task of open) {
    // A task counts as evidenced if any write target shares a meaningful token
    // (path segment or class/file name) with the task text.
    const tokens = task.content.split(/[^A-Za-z0-9_\u4e00-\u9fff]+/).filter((t) => t.length >= 4)
    const evidenced = writes.some((w) => tokens.some((tok) => w.toLowerCase().includes(tok.toLowerCase())))
    if (!evidenced && tokens.length > 0) drift.push(task.content)
  }
  return drift
}

/** M6 — delivery verbs requested but not evidenced by a job registration. */
export function deliveryGaps(state) {
  if (!state || !Array.isArray(state.deliveryVerbs)) return []
  const verbs = state.deliveryVerbs.map((v) => v.toLowerCase())
  const wantsSchedule = verbs.some((v) => /每天|定时|cron|schedule|注册|daily|quartz|every day/.test(v))
  const wantsShip = verbs.some((v) => /deploy|commit|push|ship|release|发布|部署|提交|上线/.test(v))
  const gaps = []
  if (wantsSchedule && !state.jobRegistered) gaps.push('scheduled job registration')
  if (wantsShip) gaps.push('commit / deploy')
  return gaps
}

/** M4 — one-shot scope warning when reasoning showed scope-creep signals. */
export function scopeWarning(config, state) {
  if (!state || !config.enableScopeGuard) return ''
  if (state.scopeSignals <= 0) return ''
  return (
    `Scope signal detected ${state.scopeSignals} time(s) in reasoning. ` +
    'Confirm the user actually wants this framework-level change before expanding scope.'
  )
}

/** M6 — build a delivery checklist to inject on turn-stopping. */
export function deliveryChecklist(state) {
  if (!state) return ''
  const lines = ['DELIVERY CHECK (agent-optimizer):']
  lines.push(`- Tasks: ${(state.todos || []).map((t) => `${t.status}:${t.content}`).join(' | ') || 'none recorded'}`)
  lines.push(`- Writes/edits: ${(state.writes || []).map((w) => w.target).join(', ') || 'none recorded'}`)
  const drift = taskDrift(state)
  lines.push(`- Unmet tasks: ${drift.length ? drift.join('; ') : 'none detected'}`)
  const gaps = deliveryGaps(state)
  lines.push(`- Delivery gaps: ${gaps.length ? gaps.join(', ') : 'none detected'}`)
  if (gaps.length || drift.length) {
    lines.push('Address these or state explicitly in the final reply why they remain.')
  }
  return lines.join('\n')
}
