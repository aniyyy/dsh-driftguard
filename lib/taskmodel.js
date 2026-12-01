/**
 * M1/M2/M4/M6 — task-scoped evidence model (pure functions only).
 *
 * Correctness principle: never infer task state from a keyword, a tool call, or
 * a file path alone. Obligations come from explicit user requests with
 * negation/conditional/discussion filtering; artifacts become SUCCEEDED only
 * when a matching tool/result (matched by callId) reports success; decisions
 * come from an explicit written "DECISION:" line, not from reasoning keywords.
 */

import { check } from './schema.js'

export const OBLIGATION_TYPES = ['git_commit', 'git_push', 'deployment', 'scheduled_job', 'build']
// FAILED is deliberately distinct from PENDING/IN_PROGRESS: only a delivery
// attempt that was directly OBSERVED to fail in this session may set it.
// PENDING means "no in-session evidence either way", which must never be
// reported as an unmet delivery (the commit may have happened in another
// session or been run manually).
const OBLIGATION_STATUSES = ['NOT_REQUESTED', 'PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'BLOCKED', 'NOT_AUTHORIZED']
const ARTIFACT_STATUSES = ['WRITE_ATTEMPTED', 'WRITE_SUCCEEDED', 'WRITE_FAILED', 'WRITE_REJECTED', 'UNKNOWN']

export const isObligation = check.objectOf((o) =>
  check.string(o.id) && OBLIGATION_TYPES.includes(o.type) &&
  OBLIGATION_STATUSES.includes(o.status) &&
  (o.authorized === true || o.authorized === false) &&
  check.arrayOf(check.string)(o.evidence))

export const isTask = check.objectOf((t) =>
  check.string(t.id) && check.nonnegative(t.turn) && check.string(t.description) &&
  ['IN_PROGRESS', 'COMPLETED', 'BLOCKED'].includes(t.status) &&
  check.arrayOf(isObligation)(t.obligations))

export const isArtifact = check.objectOf((a) =>
  check.string(a.path) && ARTIFACT_STATUSES.includes(a.status) &&
  check.string(a.callId) && check.string(a.taskId))

export const isCallRecord = check.objectOf((c) =>
  check.string(c.callId) && check.string(c.name) && check.string(c.taskId) &&
  check.nonnegative(c.step))

export const isDecision = check.objectOf((d) =>
  check.string(d.id) && check.string(d.topic) && check.string(d.decision) &&
  check.string(d.reason) && ['PROPOSED', 'CONFIRMED', 'REVISED', 'SUPERSEDED'].includes(d.status) &&
  check.nonnegative(d.revision))

export const isScopeSignal = check.objectOf((s) =>
  check.string(s.kind) && check.string(s.target) && check.nonnegative(s.step))

// --- M6: explicit-request parsing ------------------------------------------------

const NEGATION_RE = /(?:不要|别|不用|不需要|无需|不能|禁止)\s*(?:帮我\s*)?(?:提交|推送|部署|发布|上线|commit|push|deploy|release|publish)|(?:do\s+)?not\s+(?:commit|push|deploy|release|publish)|don'?t\s+(?:commit|push|deploy|release|publish)|never\s+(?:commit|push|deploy)/i
const DISCUSSION_RE = /(?:分析|解释|说明|介绍|如何|怎么|怎样|为什么|方案|作用|含义|区别|作用是什么|means?|explain|analyze|analyse|discuss|how\s+to|why|what\s+is|difference)/i
const CONDITIONAL_RE = /(?:如果|假如|若是|一旦|除非|成功后|完成后再|以后再|若\b|if\b|when\b|once\b|unless\b|条件)/i

/**
 * Return obligation types for an EXPLICIT execution request.
 * Negations, discussion and conditional statements create NO obligation.
 */
export function parseDeliveryRequest(text) {
  if (typeof text !== 'string') return []
  const s = text.trim()
  if (!s || s.length > 4000) return []
  if (NEGATION_RE.test(s) || DISCUSSION_RE.test(s) || CONDITIONAL_RE.test(s)) return []
  const types = []
  if (/\b(?:git\s+)?commit\b|(?:帮我|请|麻烦)?\s*提交(?:代码|更改|改动|commit)?/.test(s)) types.push('git_commit')
  if (/\b(?:git\s+)?push\b(?!\s+(?:notification|通知|消息|message))|推送(?!通知|消息)/i.test(s)) types.push('git_push')
  if (/\b(?:deploy|release|publish)\b|部署(?:到|至)?|上线|发布(?:到|至)?/i.test(s)) types.push('deployment')
  if (/定时任务|定时|cron|schedule(?:d)?|每天|daily|quartz|(?:注册|创建).{0,8}(?:job|任务)/i.test(s)) types.push('scheduled_job')
  if (/\b(?:build|compile|package)\b|构建|编译|打包/i.test(s)) types.push('build')
  return [...new Set(types)]
}

export function createTask(tasks, seq, turn, description) {
  const task = {
    id: `t${seq}`,
    turn,
    description: String(description || '').slice(0, 300),
    status: 'IN_PROGRESS',
    obligations: [],
  }
  return { tasks: [...tasks, task].slice(-12), currentTaskId: task.id }
}

export function addObligations(tasks, taskId, types, step) {
  if (!types || types.length === 0) return tasks
  return tasks.map((task) => {
    if (task.id !== taskId) return task
    const existing = new Set(task.obligations.map((o) => o.type))
    const added = types.filter((type) => !existing.has(type)).map((type, i) => ({
      id: `${task.id}-o${task.obligations.length + i + 1}`,
      type,
      status: 'PENDING',
      authorized: true,
      createdStep: typeof step === 'number' ? step : 0,
      evidence: [],
    }))
    if (added.length === 0) return task
    return { ...task, obligations: [...task.obligations, ...added] }
  })
}

export function currentTask(state) {
  if (!state || !Array.isArray(state.tasks)) return null
  return state.tasks.find((t) => t.id === state.currentTaskId) ?? null
}

/**
 * Apply delivery evidence to a task.
 *
 * `taskId` may be `'*'` to reach every open task: a `git commit` executed two
 * steps before the user's "please push" message is still the commit that
 * satisfies that later obligation. Evidence carries the step at which it was
 * observed (`e.step`, optional); an obligation is only satisfied by evidence at
 * or after the step the obligation was created on, unless the caller passes
 * `backfill: true` (used for the small pre-task window described below).
 */
export function applyEvidence(tasks, taskId, evidence, options = {}) {
  if (!Array.isArray(evidence) || evidence.length === 0) return tasks
  if (!Array.isArray(tasks) || tasks.length === 0) return tasks
  const backfill = options.backfill === true
  const target = taskId === '*' ? null : taskId
  return tasks.map((task) => {
    if (target && task.id !== target) return task
    const obligations = task.obligations.map((o) => {
      const matches = evidence.filter((e) => e.type === o.type)
      if (matches.length === 0) return o
      // An obligation created at step N cannot be discharged by evidence that
      // happened before step N — that is the false-positive this model exists
      // to prevent. The only exception is the explicit backfill window, which
      // covers a delivery command issued immediately before the user spelled
      // the request out.
      const usable = backfill
        ? matches
        : matches.filter((e) => typeof e.step !== 'number' || typeof o.createdStep !== 'number' ||
            e.step >= o.createdStep)
      if (usable.length === 0) return o
      const details = usable.map((e) => e.detail)
      return {
        ...o,
        status: 'COMPLETED',
        evidence: [...o.evidence, ...details].slice(-6),
      }
    })
    return { ...task, obligations }
  })
}

export function evidenceForCommand(command, text, succeeded) {
  if (!succeeded || typeof command !== 'string') return []
  const out = []
  if (/\bgit\s+commit\b/i.test(command)) {
    const hash = text.match(/\b[0-9a-f]{7,40}\b/i)
    out.push({ type: 'git_commit', detail: hash ? `commit ${hash[0]}` : 'git commit succeeded' })
  }
  if (/\bgit\s+push\b/i.test(command)) out.push({ type: 'git_push', detail: 'git push succeeded' })
  if (/\b(mvn|gradle|npm\s+run\s+build|pnpm\s+build|pytest|go\s+test)\b/i.test(command) &&
      /BUILD SUCCESS|BUILD SUCCESSFUL|exited with code 0|tests? passed|\bPASS\b/i.test(text)) {
    out.push({ type: 'build', detail: 'build succeeded' })
  }
  if (/\bdeploy\b|部署/i.test(command) && /success|成功|deployed|完成/i.test(text)) {
    out.push({ type: 'deployment', detail: 'deployment succeeded' })
  }
  return out
}

/**
 * Mark an obligation FAILED from a DIRECTLY OBSERVED failed delivery attempt
 * in this session (e.g. a `git commit` tool call whose result reported an
 * error). This is the ONLY way an obligation ever becomes FAILED. Silence —
 * no matching tool call at all — never calls this function, because the
 * delivery may have happened in another session or been run manually.
 */
export function markDeliveryFailure(tasks, taskId, types, detail = 'delivery attempt failed') {
  if (!Array.isArray(types) || types.length === 0) return tasks
  if (!Array.isArray(tasks) || tasks.length === 0) return tasks
  const typeSet = new Set(types)
  const target = taskId === '*' ? null : taskId
  return tasks.map((task) => {
    if (target && task.id !== target) return task
    const obligations = task.obligations.map((o) => {
      if (!typeSet.has(o.type)) return o
      if (o.status !== 'PENDING' && o.status !== 'IN_PROGRESS') return o
      return {
        ...o,
        status: 'FAILED',
        evidence: [...o.evidence, detail].slice(-6),
      }
    })
    if (obligations === task.obligations) return task
    return { ...task, obligations }
  })
}

/**
 * Delivery gaps = obligations we have DIRECT evidence FAILED to deliver.
 * PENDING/IN_PROGRESS mean "no in-session evidence either way" and are NOT
 * gaps: the projection is per-session and cannot observe another session's
 * commit or a manual commit. Reporting those as unmet was the false positive
 * this function now avoids.
 */
export function deliveryGaps(state) {
  const task = currentTask(state)
  if (!task) return []
  return task.obligations
    .filter((o) => o.status === 'FAILED')
    .map((o) => o.type)
}

export function deliveryChecklist(state) {
  const task = currentTask(state)
  if (!task) return ''
  const failed = task.obligations.filter((o) => o.status === 'FAILED')
  if (failed.length === 0) return ''
  const lines = ['DELIVERY CHECK (driftguard):', `- Task: ${task.description}`]
  lines.push(`- Failed delivery attempts: ${failed.map((o) => `${o.type}${o.evidence.length ? ` (${o.evidence[o.evidence.length - 1]})` : ''}`).join(' | ')}`)
  lines.push('These delivery attempts failed in this session. Retry or report the failure — do not claim success.')
  return lines.join('\n')
}

// --- M2: artifact and task drift --------------------------------------------------

export function taskDrift(state) {
  const todos = Array.isArray(state?.todos) ? state.todos.filter((t) => t.status !== 'completed') : []
  if (todos.length === 0) return []
  // Only WRITE_SUCCEEDED artifacts count, and only as a POSSIBLE match.
  const targets = (Array.isArray(state?.artifacts) ? state.artifacts : [])
    .filter((a) => a.status === 'WRITE_SUCCEEDED')
    .map((a) => a.path.toLowerCase())
  const drift = []
  for (const todo of todos) {
    const tokens = String(todo.content).toLowerCase().split(/[^a-z0-9\u4e00-\u9fa5]+/).filter((t) => t.length >= 4)
    const matched = targets.some((path) => tokens.some((tok) => path.includes(tok)))
    if (!matched && tokens.length > 0) drift.push(todo.content)
  }
  return drift
}

// --- M1: written decision ledger --------------------------------------------------

const DECISION_LINE_RE = /^\s*(?:[-*]\s*)?(PROPOSED|DECISION|CONFIRM|CONFIRMED):/i

/**
 * Parse an explicit written plan line.
 *
 * Accepted prefixes: `DECISION:` / `CONFIRM:` (a committed decision),
 * `PROPOSED:` (a candidate that is not yet committed). A later line on the same
 * topic supersedes the earlier one instead of silently replacing it, so the
 * ledger keeps a record of the reversal — that record is what the review asked
 * for when it said a confirmed decision must not be overturned silently.
 */
export function applyDecisionLine(decisions, text) {
  const lines = String(text || '').split('\n').filter((line) => DECISION_LINE_RE.test(line))
  let out = Array.isArray(decisions) ? [...decisions] : []
  for (const line of lines) {
    const prefix = (line.match(DECISION_LINE_RE)?.[1] || 'DECISION').toUpperCase()
    const body = line.replace(/^\s*(?:[-*]\s*)?(?:PROPOSED|DECISION|CONFIRM|CONFIRMED):\s*/i, '')
    const parsed = body.match(/^(.{1,80}?)\s*(?:=>|->|：|:)\s*(.{1,160}?)(?:\s*[（(](.{1,160})[）)])?$/)
    if (!parsed) continue
    const topic = parsed[1].trim()
    const decision = parsed[2].trim()
    const reason = (parsed[3] || 'recorded in written plan').trim()
    const status = prefix === 'PROPOSED' ? 'PROPOSED' : 'CONFIRMED'
    const index = out.findIndex((d) => d.topic.toLowerCase() === topic.toLowerCase() && d.status !== 'SUPERSEDED')
    if (index < 0) {
      out.push({ id: `D${out.length + 1}`, topic, decision, reason, status, revision: 1 })
      continue
    }
    const previous = out[index]
    if (previous.decision.toLowerCase() === decision.toLowerCase()) {
      if (status === 'CONFIRMED' && previous.status === 'PROPOSED') {
        out[index] = { ...previous, status: 'CONFIRMED', reason }
      }
      continue
    }
    // A different answer on the same topic: retire the old entry explicitly.
    out[index] = { ...previous, status: status === 'CONFIRMED' ? 'SUPERSEDED' : previous.status }
    out.push({
      id: `D${out.length + 1}`,
      topic,
      decision,
      reason,
      status,
      revision: previous.revision + 1,
    })
  }
  return out.slice(-12)
}

export function decisionReminder(decisions) {
  const list = Array.isArray(decisions) ? decisions : []
  const revised = list.filter((d) => d.status === 'REVISED')
  const superseded = list.filter((d) => d.status === 'SUPERSEDED')
  const proposed = list.filter((d) => d.status === 'PROPOSED')
  if (revised.length === 0 && superseded.length === 0 && proposed.length === 0) return ''
  const parts = []
  if (superseded.length) {
    parts.push(`${superseded.length} decision(s) superseded (${superseded.map((d) => d.topic).join(', ')})`)
  }
  if (revised.length) parts.push(`${revised.length} decision(s) revised (${revised.map((d) => d.topic).join(', ')})`)
  if (proposed.length) parts.push(`${proposed.length} proposal(s) not yet confirmed (${proposed.map((d) => d.topic).join(', ')})`)
  return `Decision ledger: ${parts.join('; ')}. ` +
    'Confirm any reversal is backed by new evidence; otherwise continue the confirmed plan.'
}

// --- M4: operation-level scope signals -------------------------------------------

const FRAMEWORK_PATH_RE = /(?:^|\/)(?:registrars?|cordis\.patch|global\.config|pnpm-workspace|\.dsh\/)/i

export function classifyOperation(name, args) {
  const lower = String(name ?? '').toLowerCase()
  let value = args
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { value = null }
  }
  if (!value || typeof value !== 'object') value = {}
  const command = typeof (value.command ?? value.code ?? value.input ?? value.cmd) === 'string'
    ? String(value.command ?? value.code ?? value.input ?? value.cmd) : ''
  const directTarget = value.file_path ?? value.path ?? value.filePath ?? value.file ?? value.target ?? ''
  const target = typeof directTarget === 'string' ? directTarget : ''

  if (/write|edit|create|patch|save|apply/.test(lower)) return { kind: 'FILE_WRITE', target, command }
  if (/read|ops_inspect_local_file|read_file|preview|inspect/.test(lower)) return { kind: 'FILE_READ', target, command }
  if (command) {
    if (/\bgit\s+status\b/i.test(command)) return { kind: 'GIT_STATUS', target: 'git-status', command }
    if (/\bgit\s+diff\b/i.test(command)) return { kind: 'GIT_DIFF', target: 'git-diff', command }
    if (/\b(pnpm|npm|yarn)\s+(add|install)\b/i.test(command)) return { kind: 'DEPENDENCY_CHANGE', target: 'package.json', command }
    if (/\b(git\s+commit|git\s+push|deploy|部署)\b/i.test(command)) return { kind: 'DELIVERY_COMMAND', target: 'delivery command', command }
    if (/\b(cat|sed|head|tail|less|more)\b/i.test(command)) return { kind: 'FILE_READ', target: pathFromCommand(command), command }
    if (/\b(grep|rg|find)\b/i.test(command)) return { kind: 'FILE_SEARCH', target: pathFromCommand(command) || 'search', command }
    if (/\b(mvn|gradle|npm\s+run|pnpm|pytest|go\s+test)\b/i.test(command)) return { kind: 'BUILD_CHECK', target: 'build', command }
    if (/\b(write|edit|patch)\b/i.test(command)) return { kind: 'FILE_WRITE', target: pathFromCommand(command), command }
  }
  return { kind: 'OTHER', target, command }
}

function pathFromCommand(command) {
  const quoted = command.match(/["']([^"']+\.(?:ya?ml|java|json|js|jsx|ts|tsx|md|py|sh|xml|properties|conf|toml|yml))["']/i)
  if (quoted) return quoted[1]
  const bare = command.match(/(?:^|\s)([^\s;"'|]+\.(?:ya?ml|java|json|js|jsx|ts|tsx|md|py|sh|xml|properties|conf|toml|yml))/i)
  return bare ? bare[1] : ''
}

export function scopeSignalsForOperation(op) {
  const signals = []
  if (op.kind === 'DEPENDENCY_CHANGE') signals.push({ kind: 'new-dependency', target: 'package.json' })
  if (op.kind === 'FILE_WRITE' && op.target && FRAMEWORK_PATH_RE.test(op.target)) {
    signals.push({ kind: 'framework-file-change', target: op.target.slice(0, 160) })
  }
  if (op.kind === 'DELIVERY_COMMAND') signals.push({ kind: 'delivery-command', target: 'delivery command' })
  return signals
}

export function scopeWarning(state, config) {
  if (!config.enableScopeGuard || !state) return ''
  const signals = Array.isArray(state.scopeSignals) ? state.scopeSignals : []
  if (signals.length === 0) return ''
  const kinds = [...new Set(signals.map((s) => s.kind))]
  return `Scope check (operation-level): ${kinds.join(', ')} observed. ` +
    'Confirm the user asked for this framework/config/dependency change before expanding scope.'
}
