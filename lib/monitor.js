/**
 * M0/M1/M2/M4/M6/M7 - per-session evidence projection and prompt discipline.
 *
 * Correctness principle: the session log is the ONLY source of truth. This
 * module registers a pure fold over committed Session events to maintain a
 * bounded, task-scoped evidence model:
 *   - user requests create task-level delivery obligations (explicit only);
 *   - tool/call + tool/result are correlated by callId so a write is only
 *     WRITE_SUCCEEDED when the matching result reports success;
 *   - written DECISION: lines form a decision ledger, not reasoning keywords;
 *   - operation-level scope signals come from tool arguments, not self-talk.
 *
 * v2 (stateVersion 4) adds ACTIVITY measurement rather than wall-clock:
 *   activeMs / waitMs / turnWallMs, reasoning block sizes, visible-output
 *   silence, ranged file touches, workspace-root switches, pending background
 *   jobs and unresolved self-questions. Thresholds live in lib/limits.js.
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
import {
  extractFileAccess, recordTouch, rootOf, hedgeScore, looksLikeRootPath,
  extractSelfQuestions, recordSelfQuestions, countWrapups,
} from './access.js'

export const KEY = 'driftguardMonitor'

const isTodo = check.objectOf((t) =>
  check.string(t.content) &&
  (t.status === 'pending' || t.status === 'in_progress' || t.status === 'completed'))

const isFileTouch = check.objectOf((f) =>
  check.string(f.path) && check.nonnegative(f.count) &&
  check.nonnegative(f.fullReads) && check.nonnegative(f.repeatCount) &&
  Array.isArray(f.ranges))

const isSelfQuestion = check.objectOf((q) =>
  check.string(q.key) && check.nonnegative(q.count))

function deliveryTypesFromCommand(command) {
  return parseDeliveryRequest(command || '')
}

// --- v4 cross-turn sticky context ---------------------------------------
// A follow-up question often reuses the same endpoint path family. We record
// the previous question's endpoint tokens and the current question's, then
// count how often the model's tools/answers touch the PREVIOUS topic. When the
// previous topic dominates, the answer is about to "串问题" (cross-talk).
const GENERIC_TOPIC_SEGMENTS = new Set([
  'sys', 'api', 'admin', 'stage', 'common', 'java', 'service', 'controller',
  'impl', 'list', 'get', 'post', 'save', 'delete', 'update', 'add', 'query',
  'export', 'import',
])
const EXPLICIT_REFERENCE_RE = /对齐|之前|上一个|上一个问题|对比|顺带|同样|also|previous|as before|同样地/i

export function extractTopicTokens(text) {
  const endpoints = []
  if (typeof text === 'string') {
    for (const match of text.matchAll(/(?:sys|api)\/[A-Za-z0-9_.\/-]+/gi)) {
      const token = match[0].toLowerCase().replace(/[.\/]+$/, '')
      if (token.length >= 4 && !endpoints.includes(token)) endpoints.push(token)
    }
  }
  const stems = []
  for (const endpoint of endpoints) {
    const segments = endpoint.split('/').filter(Boolean)
    for (const segment of segments.slice(-2)) {
      for (const part of segment.split('_')) {
        if (part.length < 3 || GENERIC_TOPIC_SEGMENTS.has(part)) continue
        if (!stems.includes(part)) stems.push(part)
      }
    }
  }
  return { endpoints, stems }
}

function stringsFrom(value, out) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) { for (const item of value) stringsFrom(item, out) }
  else if (value && typeof value === 'object') { for (const item of Object.values(value)) stringsFrom(item, out) }
  return out
}

export function argumentText(args) {
  let value = args
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { /* keep raw */ }
  }
  return stringsFrom(value, []).join('\n')
}

function countTokenHits(text, tokens) {
  if (typeof text !== 'string' || !text.trim() || !tokens.length) return 0
  const lower = text.toLowerCase()
  let hits = 0
  for (const token of tokens) { if (lower.includes(token)) hits++ }
  return hits
}

function crossTurnHit(state, text) {
  const prev = [...(state.prevTopicEndpoints||[]), ...(state.prevTopicStems||[])]
  const current = [...(state.currentTopicEndpoints||[]), ...(state.currentTopicStems||[])]
  const prevOnly = prev.filter((token) => !current.includes(token))
  if (!prevOnly.length) return null
  const sticky = countTokenHits(text, prevOnly)
  // v4: own counts only full current endpoints, not generic stems (edit/knowledge/sku
  // are high-frequency and would drown out the sticky signal).
  const own = countTokenHits(text, state.currentTopicEndpoints || [])
  if (!sticky && !own) return null
  return { sticky, own }
}

export const stateSchema = objectSchema({
  turn: check.nonnegative,
  step: check.nonnegative,
  cwd: check.string,
  toolCalls: check.nonnegative,
  maxOutputChars: check.nonnegative,
  lastOutputChars: check.nonnegative,
  byTool: check.arrayOf(check.objectOf((entry) =>
    check.string(entry.name) && check.nonnegative(entry.count) && check.nonnegative(entry.lastSize))),
  repeatedReadStreak: check.nonnegative,
  lastReadTarget: check.string,
  lastNudgeAtCall: check.nonnegative,
  turnStartMs: check.nonnegative,
  lastStepMs: check.nonnegative,
  activeMs: check.nonnegative,
  genMs: check.nonnegative,
  waitMs: check.nonnegative,
  turnWallMs: check.nonnegative,
  lastReasoningChars: check.nonnegative,
  reasoningPeakChars: check.nonnegative,
  reasoningTotalChars: check.nonnegative,
  reasoningHardStreakCount: check.nonnegative,
  visibleTextChars: check.nonnegative,
  silentSteps: check.nonnegative,
  reversalStreak: check.nonnegative,
  reversalPeakStreak: check.nonnegative,
  reversalSteps: check.nonnegative,
  genCountedStep: check.nonnegative,
  fileTouches: check.arrayOf(isFileTouch),
  rootSwitches: check.nonnegative,
  distinctRoots: check.arrayOf(check.string),
  outsideRootTouches: check.nonnegative,
  lastRoot: check.string,
  pendingJobs: check.arrayOf(check.string),
  jobsUncollectedSteps: check.nonnegative,
  selfQuestions: check.arrayOf(isSelfQuestion),
  hedgeStreak: check.nonnegative,
  requestFragments: check.arrayOf(check.string),
  requestEchoSteps: check.nonnegative,
  wrapupAnnouncements: check.nonnegative,
  todos: check.arrayOf(isTodo),
  todoWriteCount: check.nonnegative,
  tasks: check.arrayOf(isTask),
  currentTaskId: check.string,
  taskSeq: check.nonnegative,
  artifacts: check.arrayOf(isArtifact),
  calls: check.arrayOf(isCallRecord),
  decisions: check.arrayOf(isDecision),
  scopeSignals: check.arrayOf(isScopeSignal),
  prevTopicEndpoints: check.arrayOf(check.string),
  prevTopicStems: check.arrayOf(check.string),
  currentTopicEndpoints: check.arrayOf(check.string),
  currentTopicStems: check.arrayOf(check.string),
  questionLedger: check.arrayOf(check.objectOf((q) =>
    check.nonnegative(q.turn) && Array.isArray(q.shingles) &&
    q.shingles.every((s) => check.string(s)))),
  currentQuestionShingles: check.arrayOf(check.string),
  priorEchoMax: check.nonnegative,
  priorEchoSteps: check.nonnegative,
  currentEchoSteps: check.nonnegative,
  stickyHits: check.nonnegative,
  currentTopicHits: check.nonnegative,
  crossTurnSuppressed: check.nonnegative,
  lastTurnStopTurn: check.nonnegative,
}).strict()

function initialState() {
  return {
    turn: 0, step: 0, cwd: '', toolCalls: 0, maxOutputChars: 0, lastOutputChars: 0,
    byTool: [], repeatedReadStreak: 0, lastReadTarget: '', lastNudgeAtCall: 0,
    turnStartMs: 0, lastStepMs: 0, activeMs: 0, genMs: 0, waitMs: 0, turnWallMs: 0,
    lastReasoningChars: 0, reasoningPeakChars: 0, reasoningTotalChars: 0,
    reasoningHardStreakCount: 0, visibleTextChars: 0, silentSteps: 0,
    reversalStreak: 0, reversalPeakStreak: 0, reversalSteps: 0, genCountedStep: 0,
    fileTouches: [], rootSwitches: 0, distinctRoots: [], outsideRootTouches: 0, lastRoot: '',
    pendingJobs: [], jobsUncollectedSteps: 0,
    selfQuestions: [], hedgeStreak: 0, requestFragments: [], requestEchoSteps: 0,
    wrapupAnnouncements: 0,
    todos: [], todoWriteCount: 0,
    tasks: [], currentTaskId: '', taskSeq: 0,
    artifacts: [], calls: [], decisions: [], scopeSignals: [],
    prevTopicEndpoints: [], prevTopicStems: [], currentTopicEndpoints: [], currentTopicStems: [],
    questionLedger: [], currentQuestionShingles: [],
    priorEchoMax: 0, priorEchoSteps: 0, currentEchoSteps: 0,
    stickyHits: 0, currentTopicHits: 0, crossTurnSuppressed: 0,
    lastTurnStopTurn: 0,
  }
}

/** Per-turn counters reset when a new turn starts. */
function resetTurnCounters(state, turn, nowMs) {
  return {
    ...state,
    turn,
    step: 0,
    activeMs: 0,
    genMs: 0,
    waitMs: 0,
    turnWallMs: 0,
    turnStartMs: nowMs,
    lastStepMs: nowMs,
    reasoningHardStreakCount: 0,
    lastReasoningChars: 0,
    visibleTextChars: 0,
    silentSteps: 0,
    reversalStreak: 0,
    reversalPeakStreak: 0,
    reversalSteps: 0,
    genCountedStep: 0,
    fileTouches: [],
    rootSwitches: 0,
    distinctRoots: [],
    outsideRootTouches: 0,
    selfQuestions: [],
    hedgeStreak: 0,
    requestEchoSteps: 0,
    wrapupAnnouncements: 0,
    jobsUncollectedSteps: 0,
    priorEchoMax: 0,
    priorEchoSteps: 0,
    currentEchoSteps: 0,
    stickyHits: 0,
    currentTopicHits: 0,
    crossTurnSuppressed: 0,
  }
}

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

/** Split an assistant message into reasoning vs user-visible text sizes. */
function splitReasoning(blocks) {
  let reasoning = 0
  let visible = 0
  let reasoningText = ''
  let visibleText = ''
  if (!Array.isArray(blocks)) return { reasoning, visible, reasoningText, visibleText }
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    const text = typeof block.text === 'string' ? block.text : ''
    if (block.type === 'reasoning') {
      reasoning += text.length
      if (reasoningText.length < 20000) reasoningText += text + '\n'
    } else if (block.type === 'text') {
      visible += text.length
      if (visibleText.length < 4000) visibleText += text + '\n'
    }
  }
  return { reasoning, visible, reasoningText, visibleText }
}

/**
 * Self-contradiction markers, counted on text the USER can see.
 *
 * Corpus calibration (131 turns across 28 recorded sessions): this regex
 * matches at most one visible step in every turn except 26d7d56f turn 3,
 * where 16 of 20 visible steps carried one (peak consecutive streak 12).
 * That turn is the "auto_close_order_timer is 10 minutes" correction loop.
 */
const REVERSAL_RE = /推翻|不成立|更正|纠正|说错|看错|我错了|contradict|overturn|refut/gi

export function countReversals(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  const hits = text.match(REVERSAL_RE)
  return hits ? hits.length : 0
}

function parsedArgs(args) {
  let value = args
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return null }
  }
  return value && typeof value === 'object' ? value : null
}

function firstPathArg(args) {
  const value = parsedArgs(args)
  if (!value) return ''
  const path = value.file_path ?? value.path ?? value.filePath ?? value.target ?? ''
  if (typeof path === 'string' && path) return path
  const command = typeof value.command === 'string' ? value.command : ''
  const match = command.match(/(?:^|\s)(\/[^\s;|&'"]+|[A-Za-z0-9_.\/-]+\.[A-Za-z0-9]+)/)
  return match ? match[1] : ''
}

function readTarget(name, args) {
  const direct = name === 'read' || name === 'ops_inspect_local_file' || name === 'read_file'
  if (direct) {
    const value = parsedArgs(args)
    if (!value) return ''
    const path = value.file_path ?? value.path ?? value.filePath ?? value.target ?? ''
    return typeof path === 'string' ? path : ''
  }
  const op = classifyOperation(name, args)
  return op.kind === 'FILE_READ' && op.target ? op.target : ''
}

export function makeProjectionDefinition(config) {
  const idleGapMs = Math.max(1, config?.idleGapSeconds ?? 20) * 1000
  const reasoningHard = Math.max(1, config?.reasoningHardChars ?? 20000)
  const roots = Array.isArray(config?.workspaceRoots) ? config.workspaceRoots : []
  return {
    key: KEY,
    stateVersion: 6,
    stateSchema,
    init: () => initialState(),
    apply: (state, event) => {
      if (!event || typeof event !== 'object') return state
      const type = event.type
      const data = event.data ?? {}
      const nowMs = typeof event.time === 'number' ? event.time : 0
      const step = typeof data.step === 'number' ? data.step : state.step
      const eventTurn = typeof data.turn === 'number' ? data.turn : state.turn

      // --- step/start: activity accounting -------------------------------
      // A gap longer than idleGapMs is tool/user waiting, not model work.
      // Measured: session 26d7d56f spanned 20.02 min but only 6.82 min was
      // active work, so a wall-clock budget mis-fires by roughly 3x.
      if (type === 'step/start') {
        let next = state
        if (eventTurn !== state.turn) next = resetTurnCounters(state, eventTurn, nowMs)
        const last = next.lastStepMs || nowMs
        const gap = nowMs > last ? nowMs - last : 0
        const idle = gap > idleGapMs
        const activeMs = next.activeMs + (idle ? 0 : gap)
        const waitMs = next.waitMs + (idle ? gap : 0)
        const turnStart = next.turnStartMs || nowMs
        return {
          ...next,
          step,
          turn: eventTurn,
          lastStepMs: nowMs,
          activeMs,
          waitMs,
          turnWallMs: nowMs > turnStart ? nowMs - turnStart : next.turnWallMs,
          jobsUncollectedSteps: (next.pendingJobs ?? []).length > 0
            ? next.jobsUncollectedSteps + 1
            : next.jobsUncollectedSteps,
        }
      }

      // --- tool/call -------------------------------------------------------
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
          turn: eventTurn,
          step,
          repeatedReadStreak: streak,
          lastReadTarget: target || state.lastReadTarget,
          byTool: updateCount(state.byTool, name),
          calls: callId
            ? [...state.calls, { callId, name, taskId: state.currentTaskId, step, command: op.command }].slice(-60)
            : state.calls,
        }

        for (const access of extractFileAccess(name, data.arguments)) {
          next = { ...next, fileTouches: recordTouch(next.fileTouches, access, step) }
        }

        if (!next.crossTurnSuppressed) {
          const hit = crossTurnHit(next, argumentText(data.arguments))
          if (hit) {
            next = {
              ...next,
              stickyHits: next.stickyHits + (hit.sticky ? 1 : 0),
              currentTopicHits: next.currentTopicHits + (hit.own ? 1 : 0),
            }
          }
        }

        if (roots.length) {
          // Every absolute path the call mentions counts, not just the first:
          // a `cd ~ && grep -rl` escape carries the home directory in one
          // argument and the real target in another.
          const candidates = [firstPathArg(data.arguments)]
          for (const access of extractFileAccess(name, data.arguments)) candidates.push(access.path)
          // One switch per call, not per path: a single `cd repo && grep file`
          // mentions two paths and must not be counted twice.
          let callRoot = ''
          for (const candidate of candidates) {
            // Only real paths count. Raw token scraping otherwise counted
            // `/dev/null`, `//`, `/target/` and `/cancel/` as escapes, which
            // made the escape counter fire on ordinary shell redirection.
            if (typeof candidate !== 'string' || !looksLikeRootPath(candidate)) continue
            const root = rootOf(candidate, roots, state.cwd)
            const absolute = candidate.startsWith('/') || candidate.startsWith('~')
            if (root && root !== 'other') {
              if (!callRoot) callRoot = root
              if (!next.distinctRoots.includes(root)) {
                next = { ...next, distinctRoots: [...next.distinctRoots, root] }
              }
            } else if (absolute && root !== 'parent') {
              next = { ...next, outsideRootTouches: next.outsideRootTouches + 1 }
            }
          }
          if (callRoot) {
            if (next.lastRoot && callRoot !== next.lastRoot) {
              next = { ...next, rootSwitches: next.rootSwitches + 1 }
            }
            next = { ...next, lastRoot: callRoot }
          }
        }

        // A question actually put to the user ends the ambiguity streak.
        if (name === 'ask_user_question') {
          next = { ...next, hedgeStreak: 0, requestEchoSteps: 0 }
        }

        if (name === 'job_output' || name === 'job_kill' || name === 'job_list') {
          const jobId = parsedArgs(data.arguments)?.job_id
          if (typeof jobId === 'string' && jobId) {
            const pending = next.pendingJobs.filter((id) => id !== jobId)
            next = {
              ...next,
              pendingJobs: pending,
              jobsUncollectedSteps: pending.length ? next.jobsUncollectedSteps : 0,
            }
          }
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
          const errorText = JSON.stringify(data.error ?? {}) + ' ' + (isError ? text.slice(0, 200) : '')
          const refused = /den(?:ied)?\b|reject|cancel|not\s+permitted|READ_ONLY|\u62D2\u7EDD|\u53D6\u6D88/i.test(errorText)
          const status = refused ? 'WRITE_REJECTED' : isError ? 'WRITE_FAILED' : 'WRITE_SUCCEEDED'
          const artifacts = state.artifacts.map((a) =>
            a.callId === callId && a.status !== status ? { ...a, status } : a)
          next = { ...next, artifacts }
          if (matched) {
            const cmd = matched.command || ''
            const op = classifyOperation(matched.name, cmd)
            const deliveryCmd = op.kind === 'DELIVERY_COMMAND' ||
              /\b(?:git\s+commit|git\s+push|deploy|\u90e8\u7f72)\b/i.test(cmd)
            if (deliveryCmd) {
              if (isError) {
                next = {
                  ...next,
                  tasks: markDeliveryFailure(next.tasks, matched.taskId,
                    deliveryTypesFromCommand(cmd), cmd + ' -> tool error'),
                }
              } else {
                const evidence = evidenceForCommand(matched.name + ' ' + cmd, text, true)
                if (evidence.length) {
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

      // --- job lifecycle: pending-job tracking -----------------------------
      if (type === 'job/registered') {
        const jobId = typeof data.jobId === 'string' ? data.jobId : ''
        return {
          ...state,
          pendingJobs: jobId ? [...state.pendingJobs, jobId].slice(-10) : state.pendingJobs,
          tasks: applyEvidence(state.tasks, state.currentTaskId, [{ type: 'scheduled_job', detail: 'job registered' }]),
        }
      }
      if (type === 'job/settled') {
        const jobId = typeof data.jobId === 'string' ? data.jobId : ''
        const pending = state.pendingJobs.filter((id) => id !== jobId)
        return {
          ...state,
          pendingJobs: pending,
          jobsUncollectedSteps: pending.length ? state.jobsUncollectedSteps : 0,
        }
      }

      if (type === 'todo/write') {
        const todos = Array.isArray(data.todos) ? data.todos.filter(isTodo) : []
        return {
          ...state,
          todos: todos.map((t) => ({ content: t.content, status: t.status })),
          todoWriteCount: state.todoWriteCount + 1,
        }
      }

      if (type === 'user/message') {
        const text = messageText(data)
        let next = state
        if (data?.source?.kind !== 'driftguard' && text.trim()) {
          // Only a real user turn shifts the topic. System-injected user/message
          // events (runtime-context, time-context, mnemon, driftguard notices)
          // must never clear currentTopic or it silently destroys cross-turn state.
          const isRealUser = data?.source?.kind === 'user'
            || (data?.source?.kind === undefined && data?.role === 'user')
          const topics = extractTopicTokens(text)
          if (isRealUser && topics.endpoints.length) {
            next = {
              ...next,
              requestFragments: requestShingles(text),
              prevTopicEndpoints: next.currentTopicEndpoints,
              prevTopicStems: next.currentTopicStems,
              currentTopicEndpoints: topics.endpoints,
              currentTopicStems: topics.stems,
              stickyHits: 0,
              currentTopicHits: 0,
              crossTurnSuppressed: EXPLICIT_REFERENCE_RE.test(text) ? 1 : 0,
            }
          } else if (isRealUser) {
            // A real user message without endpoints still resets per-turn sticky
            // counters and the explicit-reference suppression, but keeps the
            // current topic intact (e.g. "是不同文档..." after an endpoint topic).
            next = {
              ...next,
              requestFragments: requestShingles(text),
              stickyHits: 0,
              currentTopicHits: 0,
              crossTurnSuppressed: EXPLICIT_REFERENCE_RE.test(text) ? 1 : 0,
            }
          } else {
            next = { ...next, requestFragments: requestShingles(text) }
          }
          // Semantic question ledger: remember the real question text (JSON
          // stripped) so reasoning that resurrects an OLD question instead of
          // answering the current one ("串问题") becomes measurable. Only a
          // genuine user turn rolls the ledger; system/driftguard notices never do.
          const isReal = data?.source?.kind === 'user'
            || (data?.source?.kind === undefined && data?.role === 'user')
          if (isReal) {
            const q = questionShingles(text)
            const rolled = (q.length && next.currentQuestionShingles.length)
              ? [...next.questionLedger, { turn: next.turn, shingles: next.currentQuestionShingles }].slice(-8)
              : next.questionLedger
            next = {
              ...next,
              questionLedger: rolled,
              currentQuestionShingles: q.length ? q : next.currentQuestionShingles,
            }
          }
        }
        const types = parseDeliveryRequest(text)
        if (types.length) {
          const created = createTask(state.tasks, state.taskSeq + 1, state.turn, text.slice(0, 200))
          next = {
            ...next,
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

      // --- assistant/message + step/end ------------------------------------
      if (type === 'assistant/message' || type === 'step/end') {
        const blocks = data.message?.content ?? data.content
        const split = splitReasoning(blocks)
        const chars = contentChars(blocks)
        let next = state
        if (chars > 0) next = { ...next, maxOutputChars: Math.max(state.maxOutputChars, chars) }

        // Generation time = step/start -> this message. It is the only timing
        // signal that measures MODEL work: wall clock includes tool execution
        // and user latency, and a gap-based "active" counter even goes
        // negative when a queued user message creates a huge gap (session
        // 26d7d56f turn 3 measured -1.51 min against 12.48 min of real
        // generation). Counted once per step.
        if (nowMs > 0 && next.lastStepMs > 0 && step !== next.genCountedStep) {
          next = {
            ...next,
            genMs: next.genMs + Math.max(0, nowMs - next.lastStepMs),
            genCountedStep: step,
          }
        }

        if (split.reasoning > 0) {
          const hard = split.reasoning > reasoningHard
          next = {
            ...next,
            lastReasoningChars: split.reasoning,
            reasoningPeakChars: Math.max(next.reasoningPeakChars, split.reasoning),
            reasoningTotalChars: next.reasoningTotalChars + split.reasoning,
            reasoningHardStreakCount: hard ? next.reasoningHardStreakCount + 1 : 0,
          }
          const hedge = hedgeScore(split.reasoningText)
          if (hedge >= 2) {
            const keys = extractSelfQuestions(split.reasoningText)
            next = {
              ...next,
              selfQuestions: keys.length
                ? recordSelfQuestions(next.selfQuestions, keys, step)
                : next.selfQuestions,
            }
          }
          const wrapups = countWrapups(split.reasoningText)
          if (wrapups > 0) {
            next = { ...next, wrapupAnnouncements: next.wrapupAnnouncements + wrapups }
          }
        }

        if (split.visible > 0) {
          // Reversal streak: consecutive VISIBLE steps in which the model
          // contradicts its own earlier conclusion. Measured over 131 recorded
          // turns: exactly one turn (26d7d56f turn 3) ever exceeded a streak of
          // 1 (peak 12), so a threshold of 2 is 100% precise on this corpus.
          // Silent steps leave the streak untouched - the loop keeps running
          // through them, which is exactly the failure mode being measured.
          const reversed = countReversals(split.visibleText) > 0
          const streak = reversed ? next.reversalStreak + 1 : 0
          next = {
            ...next,
            visibleTextChars: next.visibleTextChars + split.visible,
            silentSteps: 0,
            hedgeStreak: 0,
            requestEchoSteps: 0,
            wrapupAnnouncements: 0,
            reversalStreak: streak,
            reversalPeakStreak: Math.max(next.reversalPeakStreak, streak),
            reversalSteps: reversed ? next.reversalSteps + 1 : next.reversalSteps,
          }
          if (!next.crossTurnSuppressed) {
            const hit = crossTurnHit(next, split.visibleText)
            if (hit) {
              next = {
                ...next,
                stickyHits: next.stickyHits + (hit.sticky ? 1 : 0),
                currentTopicHits: next.currentTopicHits + (hit.own ? 1 : 0),
              }
            }
          }
        } else if (type === 'assistant/message') {
          // Re-quoting the user's own sentence while weighing alternatives,
          // with nothing written back to the user, is the measured shape of
          // "I cannot tell which reading they meant, so I will keep looking".
          const hedge = hedgeScore(split.reasoningText)
          const echoed = echoesRequest(split.reasoningText, next.requestFragments)
          // Resurrected-question detection: reasoning that quotes a PRIOR turn's
          // question more than the current one is the exact shape of "串问题"
          // that every surface-level heuristic (length, silence, file touches)
          // missed in session a25b turn 6.
          let priorMax = 0
          for (const entry of next.questionLedger) {
            const hits = countShingleEchoes(split.reasoningText, entry.shingles)
            if (hits > priorMax) priorMax = hits
          }
          const currentEcho = countShingleEchoes(split.reasoningText, next.currentQuestionShingles)
          next = {
            ...next,
            silentSteps: next.silentSteps + 1,
            hedgeStreak: hedge >= 2 ? next.hedgeStreak + 1 : 0,
            requestEchoSteps: echoed && hedge >= 2 ? next.requestEchoSteps + 1 : next.requestEchoSteps,
            priorEchoMax: Math.max(next.priorEchoMax, priorMax),
            priorEchoSteps: next.priorEchoSteps + (priorMax >= 2 && priorMax > currentEcho ? 1 : 0),
            currentEchoSteps: next.currentEchoSteps + (currentEcho > 0 ? 1 : 0),
          }
        }

        const text = messageText(data.message)
          + (typeof data.text === 'string' ? data.text : '')
          + (typeof data.content === 'string' ? data.content : '')
        if (/DECISION:/i.test(text)) {
          next = { ...next, decisions: applyDecisionLine(next.decisions, text) }
        }
        return next === state ? state : next
      }

      // The session event carries the working directory that relative paths
      // in tool arguments are resolved against.
      if (type === 'session') {
        const cwd = typeof event.cwd === 'string' ? event.cwd : (data?.cwd ?? '')
        return cwd ? { ...state, cwd } : state
      }
      if (type === 'turn/start') {
        const turn = typeof data.turn === 'number' ? data.turn : state.turn
        return resetTurnCounters({ ...state, turn }, turn, nowMs)
      }
      if (type === 'turn/end') {
        return { ...state, lastTurnStopTurn: typeof data.turn === 'number' ? data.turn : state.turn }
      }

      return state
    },
  }
}

/**
 * Fixed-width shingles of the user's request, used to detect the model
 * re-quoting that sentence instead of asking about it.
 *
 * Whole-sentence matching failed on the real log: the model quoted only the
 * clause "这个订单支付成功，但是还是弹窗支付超时提醒" out of a longer request that
 * also carried a JSON payload, so `includes(fullRequest)` never matched.
 * Shingles survive partial quoting and stay purely mechanical.
 */
export function requestShingles(text) {
  const source = String(text ?? '').replace(/\s+/g, '')
  if (source.length < 12) return []
  const size = 12
  const out = []
  for (let i = 0; i + size <= source.length && out.length < 40; i += 3) {
    out.push(source.slice(i, i + size))
  }
  return out
}

/** Did this reasoning block re-quote any 12-char window of the request? */
export function echoesRequest(text, shingles) {
  const source = String(text ?? '').replace(/\s+/g, '')
  if (!source || !Array.isArray(shingles)) return false
  return shingles.some((shingle) => shingle && source.includes(shingle))
}

/**
 * Tail-weighted shingles of the USER'S ACTUAL QUESTION, with JSON/code blobs
 * stripped. `requestShingles` above caps at 40 shingles scanning from the
 * START, so on a message that is a big JSON followed by a short Chinese
 * question it never reaches the question at all (measured: 0 of its 40
 * shingles covered "这个订单应该分账吗，分账列表应该显示吗"). This function
 * generates shingles from the END so the final ask is always covered.
 */
export function questionShingles(text, size = 8, step = 3, limit = 16) {
  if (typeof text !== 'string' || !text.trim()) return []
  let cleaned = text.replace(/```[\s\S]*?```/g, ' ')
  // Strip nested JSON object/array spans from the inside out.
  for (let i = 0; i < 6; i++) {
    const next = cleaned.replace(/\{[^{}]*\}|\[[^\[\]]*\]/g, ' ')
    if (next === cleaned) break
    cleaned = next
  }
  const natural = cleaned.split(/[\n\r]+/).filter((line) => !/"\s*:/.test(line)).join(' ')
  const flat = natural.replace(/\s+/g, '')
  if (flat.length < size) return []
  const out = []
  const seen = new Set()
  for (let end = flat.length; end >= size && out.length < limit; end -= step) {
    const shingle = flat.slice(end - size, end)
    if (!/[\u4e00-\u9fff]/.test(shingle) || seen.has(shingle)) continue
    seen.add(shingle)
    out.push(shingle)
  }
  return out.reverse()
}

/** How many shingles of a question appear verbatim in this text? */
function countShingleEchoes(text, shingles) {
  if (typeof text !== 'string' || !text.trim() || !Array.isArray(shingles)) return 0
  const source = text.replace(/\s+/g, '')
  let count = 0
  for (const shingle of shingles) {
    if (shingle && source.includes(shingle)) count++
  }
  return count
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

/**
 * Build the prompt-body text from current projection state.
 *
 * v2 change: the three fixed principles are stated ONCE as a short standing
 * rule (they used to be re-sent verbatim in every nudge, which produced a 0%
 * behaviour change across 7 injections in two recorded sessions). Everything
 * time/count-sensitive now comes from the anomaly list, which carries numbers.
 */
export function guidanceText(config, state, anomalies) {
  const parts = [
    'DriftGuard (soft guidance): keep a short written plan and update it as facts change; ' +
    'commit to a storage/design decision once evidence supports it, then build on that decision instead of re-litigating it.',
    'Before a large multi-file task, state the objective, constraints, decision, next concrete action, and what would count as done. ' +
    'Finish every run with a short status + what remains; never end silently.',
    'Delivery obligations are created only by explicit user requests; negations, discussion and hypotheticals create none.',
    'When one word or request has two plausible readings that lead to different code paths, ask the user with ' +
    'ask_user_question instead of verifying one reading yourself. More searching cannot settle an ambiguity only the user can settle.',
  ]
  if (Array.isArray(anomalies) && anomalies.length > 0) {
    parts.push(anomalies.map((a) => '- [L' + a.level + '] ' + a.nudge).join('\n'))
  }
  const drift = taskDrift(state)
  if (drift.length > 0) {
    parts.push(
      'Open tasks with no matching write yet: ' + drift.join('; ') + '. ' +
      'Either do the work, or update the task - do not claim done without an artifact.',
    )
  }
  const scope = scopeWarning(state, config)
  if (scope) parts.push(scope)
  const failed = deliveryGaps(state)
  if (failed.length > 0) {
    parts.push(
      'Delivery attempts that FAILED in this session: ' + failed.join(', ') + '. ' +
      'Retry them or report the failure - do not claim success.',
    )
  }
  const reminder = decisionReminder(state?.decisions)
  if (reminder) parts.push(reminder)
  return parts.join('\n')
}

export { taskDrift, deliveryGaps, scopeWarning, deliveryChecklist }
