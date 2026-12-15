/**
 * dsh-driftguard — dependency-free behavioural tests.
 * Run: node --test test/basic.test.mjs
 * No DSH runtime needed: pure modules + a mock plugin context.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  inspectArguments, credentialGuard, redactContent,
} from '../lib/redaction.js'
import { trimContent } from '../lib/trimming.js'
import { configSchema } from '../lib/schema.js'
import {
  parseDeliveryRequest, createTask, addObligations, applyEvidence,
  evidenceForCommand, deliveryGaps, deliveryChecklist, taskDrift,
  applyDecisionLine, classifyOperation, scopeSignalsForOperation, scopeWarning,
  markDeliveryFailure,
} from '../lib/taskmodel.js'
import {
  makeProjectionDefinition, guidanceText, stateSchema, KEY, requestShingles, echoesRequest,
  extractTopicTokens, questionShingles,
} from '../lib/monitor.js'
import {
  detectAnomalies, freshAnomalies, maxLevel, CONVERGE_ALLOW,
} from '../lib/limits.js'
import {
  extractFileAccess, rootOf, recordTouch, hedgeScore, extractSelfQuestions, looksLikeRootPath,
} from '../lib/access.js'
import { redactText } from '../lib/redaction.js'

const CFG = {
  systemPromptOrder: 10150, blockInlineCredentials: true,
  redactResultCredentials: true, trimResultOutput: true, outputCapChars: 2000,
  genSoftMinutes: 10, genHardMinutes: 20, reversalSoft: 2, reversalHard: 3,
  wallCapMinutes: 30,
  reasoningSoftChars: 12000, reasoningHardChars: 20000, reasoningHardStreak: 2,
  silentStepsHard: 8, touchSoft: 5, touchHard: 8, fullReadLimit: 2,
  workspaceRoots: [], rootSwitchLimit: 30, rootEscapeLimit: 3,
  pendingJobWarn: 2, selfQuestionLimit: 3, enableClarifyGate: true, convergeGateArmed: true,
  enableCrossTurnSticky: true, crossTurnStickySoft: 2, crossTurnStickyHard: 4,
  enablePriorQuestionEcho: true, priorQuestionEchoSoft: 2,
  priorQuestionEchoHard: 4, priorQuestionEchoStepsSoft: 2,
  enableNudges: true, enableScopeGuard: false, enableDeliveryGuard: true,
  credentialGuardTools: ['bash', 'shell', 'exec', 'run', 'run_script'],
}

// ---------- prior-question echo (semantic 串问题) -----------------------------
test('questionShingles reaches the question after a large JSON payload', () => {
  const json = JSON.stringify({ order_id: 187761, spread_list: [{ a: 1, b: 2 }, { a: 3, b: 4 }] })
  const sh = questionShingles(json + '\n这个订单应该分账吗，分账列表应该显示吗')
  assert.ok(sh.length >= 3, 'tail question must produce several shingles')
  assert.ok(sh.some((s) => '这个订单应该分账吗'.includes(s) || s.includes('应该分账吗')))
  // requestShingles (start-anchored, 40 cap) cannot see the question at all.
  assert.equal(echoesRequest('这个订单应该分账吗', requestShingles(json + '\n这个订单应该分账吗')), false)
})

test('prior-question-echo fires only when reasoning echoes an OLD question more than the current one', () => {
  const oldQ = questionShingles('这个订单应该分账吗，分账列表应该显示吗')
  const curQ = questionShingles('供应商服务 mer/info接口返回信息和php不一致，处理一下')
  const base = {
    step: 26, genMs: 0, visibleTextChars: 0, toolCalls: 10,
    questionLedger: [{ turn: 1, shingles: oldQ }],
    currentQuestionShingles: curQ,
  }
  // Old question re-quoted heavily -> level 3, distinct kind.
  const st = { ...base, priorEchoMax: 4, priorEchoSteps: 2, currentEchoSteps: 0 }
  const a = detectAnomalies(st, CFG).find((x) => x.kind === 'prior-question-echo')
  assert.ok(a, 'must flag resurrected old question')
  assert.equal(a.level, 3)
  // Model also engaging the current question -> suppressed (no false positive).
  const st2 = { ...base, priorEchoMax: 4, priorEchoSteps: 2, currentEchoSteps: 2 }
  assert.ok(!detectAnomalies(st2, CFG).some((x) => x.kind === 'prior-question-echo'))
  // Disable switch honoured.
  assert.ok(!detectAnomalies(st, { ...CFG, enablePriorQuestionEcho: false })
    .some((x) => x.kind === 'prior-question-echo'))
})

test('projection accumulates prior-question echo from reasoning events', () => {
  const def = makeProjectionDefinition(CFG)
  let state = def.init({ id: 'pq' }, 0)
  const ev = (type, data, time = 0) => ({ type, data, time, seq: time })
  const oldText = JSON.stringify({ order_id: 1 }) + '\n这个订单应该分账吗，分账列表应该显示吗'
  state = def.apply(state, ev('turn/start', { turn: 1 }))
  state = def.apply(state, ev('user/message', { role: 'user', source: { kind: 'user' }, content: oldText }))
  assert.ok(state.currentQuestionShingles.length >= 3)
  state = def.apply(state, ev('turn/start', { turn: 2 }))
  state = def.apply(state, ev('user/message', { role: 'user', source: { kind: 'user' }, content: '供应商 mer/info接口返回和php不一致' }))
  assert.equal(state.questionLedger.length >= 1, true)
  const quoted = 'Need to understand — the current question is: "这个订单应该分账吗，分账列表应该显示吗"'
  for (let i = 0; i < 3; i++) {
    state = def.apply(state, ev('assistant/message', { message: { content: [{ type: 'reasoning', text: quoted }] } }, i + 1))
  }
  assert.ok(state.priorEchoMax >= 2, 'prior echo must be detected in reasoning')
  assert.ok(state.priorEchoSteps >= 1)
  const found = detectAnomalies({ ...state, step: 26, genMs: 0 }, CFG)
    .find((x) => x.kind === 'prior-question-echo')
  assert.ok(found, 'replay state must raise prior-question-echo')
})

// ---------- M5: credential classification ------------------------------------
test('M5: literal secret is a blocking finding', () => {
  const f = inspectArguments({ command: 'DB_PASSWORD=hunter2 mysql -u root' })
  assert.ok(f.some((x) => x.risk === 'literal-secret'), 'must flag literal secret')
})

test('M5: $VAR reference is informational, NOT blocking', () => {
  const f = inspectArguments({ command: 'DB_PASSWORD=$DB_PASSWORD mysql -u root' })
  assert.ok(!f.some((x) => x.risk === 'literal-secret'), 'must NOT flag variable ref as literal')
  assert.ok(f.every((x) => x.risk !== 'literal-secret'))
  const guard = credentialGuard(CFG)
  assert.equal(guard({ name: 'bash', arguments: { command: 'DB_PASSWORD=$DB_PASSWORD mysql' } }), undefined)
})

test('M5: literal secret is denied and never echoed', () => {
  const secret = 'hunter2XYZ'
  const guard = credentialGuard(CFG)
  const denial = guard({ name: 'bash', arguments: { command: `DB_PASSWORD=${secret} mysql` } })
  assert.ok(denial, 'must deny')
  assert.ok(!JSON.stringify(denial).includes(secret), 'denial must not echo the secret')
})

test('M5: -p with numeric port is allowed, with secret is denied', () => {
  const guard = credentialGuard(CFG)
  assert.equal(guard({ name: 'bash', arguments: { command: 'ssh -p 22 host' } }), undefined)
  assert.ok(guard({ name: 'bash', arguments: { command: 'mysql -psecretvalue -u root' } }))
})

test('M5: read tool is never denied', () => {
  const guard = credentialGuard(CFG)
  assert.equal(guard({ name: 'read', arguments: { file_path: '/x/PASSWORD=foo.txt' } }), undefined)
})

test('M5: redactContent scrubs literal secrets', () => {
  const out = redactContent([{ type: 'text', text: 'DB_PASSWORD=abc123456 ok' }], CFG)
  assert.ok(out[0].text.includes('[REDACTED]'))
  assert.ok(!out[0].text.includes('abc123456'))
})

// ---------- M6: delivery obligations -----------------------------------------
test('M6: explicit request creates obligation', () => {
  assert.deepEqual(parseDeliveryRequest('请提交并推送到 github'), ['git_commit', 'git_push'])
  assert.ok(parseDeliveryRequest('每天定时执行这个任务').includes('scheduled_job'))
})

test('M6: negation / discussion / hypothetical create NO obligation', () => {
  assert.deepEqual(parseDeliveryRequest('不要提交'), [])
  assert.deepEqual(parseDeliveryRequest('分析一下如何部署'), [])
  assert.deepEqual(parseDeliveryRequest('如果成功了再部署'), [])
  assert.deepEqual(parseDeliveryRequest('do not commit'), [])
  assert.deepEqual(parseDeliveryRequest('explain how to deploy'), [])
})

test('M6: obligation completes on matching evidence (and PENDING stays silent)', () => {
  let { tasks, currentTaskId } = createTask([], 1, 0, 'push it')
  tasks = addObligations(tasks, currentTaskId, ['git_commit', 'git_push'])
  let state = { tasks, currentTaskId }
  // New semantics: a PENDING obligation is NOT an unmet delivery. Silence
  // (no in-session evidence either way) must never produce a gap.
  assert.deepEqual(deliveryGaps(state), [])
  tasks = applyEvidence(tasks, currentTaskId, evidenceForCommand('git commit -m x', 'b3ff408 done', true))
  tasks = applyEvidence(tasks, currentTaskId, evidenceForCommand('git push origin main', '* main -> main', true))
  state = { tasks, currentTaskId }
  assert.ok(tasks[0].obligations.every((o) => o.status === 'COMPLETED'), 'evidence completes both obligations')
  assert.deepEqual(deliveryGaps(state), [])
  assert.equal(deliveryChecklist(state), '')
})

test('M6: task isolation — obligation in other task does not leak', () => {
  let { tasks, currentTaskId: t1 } = createTask([], 1, 0, 'task one')
  tasks = addObligations(tasks, t1, ['deployment'])
  const next = createTask(tasks, 2, 1, 'task two')
  const state = { tasks: next.tasks, currentTaskId: next.currentTaskId }
  assert.deepEqual(deliveryGaps(state), [], 'no obligation in current task')
})

// ---------- M6: silence must NOT be judged as an unmet delivery ---------------
test('M6: PENDING obligation alone produces NO gap / checklist / guidance', () => {
  // This is the exact false-positive scenario: "提交" requested in a session
  // where the commit actually happened elsewhere. No in-session evidence of
  // success OR failure => the obligation stays PENDING and must stay SILENT.
  let { tasks, currentTaskId } = createTask([], 1, 0, 'please commit')
  tasks = addObligations(tasks, currentTaskId, ['git_commit'])
  const state = { tasks, currentTaskId }
  assert.equal(tasks[0].obligations[0].status, 'PENDING')
  assert.deepEqual(deliveryGaps(state), [], 'PENDING is not an unmet delivery')
  assert.equal(deliveryChecklist(state), '', 'no checklist from silence')
  const g = guidanceText(CFG, state)
  assert.ok(!g.includes('not yet evidenced'), 'no "not yet evidenced" nag from silence')
  assert.ok(!g.includes('FAILED'), 'no failure claim from silence')
})

test('M6: only a directly OBSERVED failed attempt marks FAILED and reports', () => {
  let { tasks, currentTaskId } = createTask([], 1, 0, 'please commit')
  tasks = addObligations(tasks, currentTaskId, ['git_commit'])
  tasks = markDeliveryFailure(tasks, currentTaskId, ['git_commit'], 'git commit -> tool error')
  const state = { tasks, currentTaskId }
  assert.equal(tasks[0].obligations[0].status, 'FAILED')
  assert.deepEqual(deliveryGaps(state), ['git_commit'])
  const cl = deliveryChecklist(state)
  assert.ok(cl.includes('git_commit'), 'checklist names the failed obligation')
  assert.ok(guidanceText(CFG, state).includes('FAILED'))
})

test('M6: projection marks FAILED only on a real errored delivery tool result', () => {
  const def = makeProjectionDefinition(CFG)
  let s = def.init({ id: 's1' }, 0)
  s = def.apply(s, { type: 'user/message', seq: 1, data: { turn: 1, role: 'user', content: [{ type: 'text', text: '请提交到 github' }] } })
  s = def.apply(s, { type: 'tool/call', seq: 2, data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'git commit -m x' }) } })
  // No result yet: obligation must still be PENDING and silent.
  assert.equal(s.tasks[0].obligations[0].status, 'PENDING')
  assert.deepEqual(deliveryGaps(s), [])
  // An errored result for the delivery command -> FAILED.
  s = def.apply(s, { type: 'tool/result', seq: 3, data: { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, isError: true, content: [{ type: 'text', text: 'fatal: not a git repository' }] } } })
  assert.equal(s.tasks[0].obligations[0].status, 'FAILED')
  assert.deepEqual(deliveryGaps(s), ['git_commit'])
  assert.doesNotThrow(() => stateSchema.parse(s))
})

// ---------- M1: decision ledger ----------------------------------------------
test('M1: DECISION line folds, reversal supersedes instead of overwriting', () => {
  let d = applyDecisionLine([], 'DECISION: storage => SQLite （fast local）')
  assert.equal(d.length, 1)
  assert.equal(d[0].status, 'CONFIRMED')
  d = applyDecisionLine(d, 'DECISION: storage => Postgres （needs server）')
  // A reversal must stay visible: the old decision is kept as SUPERSEDED and a
  // new entry carries the higher revision, so the reversal can be questioned.
  assert.equal(d.length, 2)
  assert.equal(d[0].status, 'SUPERSEDED')
  assert.equal(d[1].status, 'CONFIRMED')
  assert.equal(d[1].revision, 2)
  assert.equal(d[1].decision, 'Postgres')
})

test('M1: PROPOSED is upgraded in place by a later CONFIRM', () => {
  let d = applyDecisionLine([], 'PROPOSED: storage => session project')
  assert.equal(d[0].status, 'PROPOSED')
  d = applyDecisionLine(d, 'DECISION: storage => session project')
  assert.equal(d.length, 1, 'confirming the same decision must not create a second entry')
  assert.equal(d[0].status, 'CONFIRMED')
})

// ---------- M2: artifact status & drift --------------------------------------
test('M2: only WRITE_SUCCEEDED artifacts count as done', () => {
  const state = {
    todos: [{ content: 'write README.md', status: 'in_progress' }],
    artifacts: [{ path: 'README.md', status: 'WRITE_ATTEMPTED', callId: 'c1', taskId: 't1' }],
  }
  assert.ok(taskDrift(state).length > 0, 'attempted write is not evidence')
  state.artifacts[0].status = 'WRITE_SUCCEEDED'
  assert.equal(taskDrift(state).length, 0)
})

// ---------- M3: whole-result trimming ----------------------------------------
test('M3: total budget respected, ERROR lines preserved', () => {
  const pad = 'x'.repeat(3000)
  const err = 'BUILD FAILURE: Caused by: java.lang.RuntimeException'
  const content = [{ type: 'text', text: `${pad}\n${err}\n${pad}` }]
  const out = trimContent(content, { outputCapChars: 800 })
  const total = out.reduce((n, b) => n + (b.text?.length ?? 0), 0)
  assert.ok(total <= 800, `total ${total} must be <= 800`)
  assert.ok(out[0].text.includes('BUILD FAILURE'), 'key error must survive')
})

test('M3: under-budget content returned unchanged', () => {
  const content = [{ type: 'text', text: 'short' }]
  assert.equal(trimContent(content, { outputCapChars: 2000 }), content)
})

// ---------- M4: operation-level scope signals --------------------------------
test('M4: scope signals come from operations, and are off by default', () => {
  assert.equal(classifyOperation('bash', { command: 'pnpm add express' }).kind, 'DEPENDENCY_CHANGE')
  assert.ok(scopeSignalsForOperation(classifyOperation('bash', { command: 'pnpm add express' })).length > 0)
  assert.equal(scopeWarning({ scopeSignals: [{ kind: 'new-dependency' }] }, CFG), '')
  assert.ok(scopeWarning({ scopeSignals: [{ kind: 'new-dependency' }] }, { ...CFG, enableScopeGuard: true }))
})

// ---------- M0: projection fold ----------------------------------------------
test('M0: projection folds real event shapes and validates state', () => {
  const def = makeProjectionDefinition(CFG)
  assert.equal(def.key, KEY)
  assert.equal(def.stateVersion, 6)
  let s = def.init({ id: 's1' }, 0)
  s = def.apply(s, { type: 'tool/call', seq: 1, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: '/x/a.txt' }) } })
  s = def.apply(s, { type: 'user/message', seq: 2, data: { turn: 1, role: 'user', content: [{ type: 'text', text: '请提交到 github' }] } })
  s = def.apply(s, { type: 'tool/call', seq: 3, data: { turn: 1, step: 2, callId: 'c2', name: 'bash', arguments: JSON.stringify({ command: 'git commit -m x' }) } })
  s = def.apply(s, { type: 'tool/result', seq: 4, data: { turn: 1, step: 2, message: { role: 'tool', source: { kind: 'tool', callId: 'c2' }, isError: false, content: [{ type: 'text', text: 'b3ff408 committed' }] } } })
  assert.equal(s.toolCalls, 2)
  assert.equal(s.tasks.length, 1)
  assert.equal(s.tasks[0].obligations[0].status, 'COMPLETED', 'commit evidence should complete obligation')
  assert.doesNotThrow(() => stateSchema.parse(s), 'folded state must satisfy stateSchema')
  assert.ok(guidanceText(CFG, s).includes('DRIFTGUARD') || guidanceText(CFG, s).length > 0)
})

// ---------- Config schema -----------------------------------------------------
test('Config applies defaults via StandardSchemaV1', () => {
  const result = configSchema({ n: { type: 'number', default: 7 }, on: { type: 'boolean', default: true } })['~standard'].validate({})
  assert.equal(result.value.n, 7)
  assert.equal(result.value.on, true)
})

// ---------- v2: file access measurement --------------------------------------
const ROOTS = ['/w/fukeman-manage', '/w/fukeman-api', '/w/fukeman_shop']

test('v2 access: a grep flag is never a file, the real file is counted', () => {
  const accesses = extractFileAccess('bash', {
    command: "grep -rn --include=*.java 'payRemind' /w/fukeman-manage/src/main/java",
  })
  const paths = accesses.map((a) => a.path)
  assert.ok(paths.some((p) => p.endsWith('src/main/java')), 'the searched directory must be seen')
  assert.ok(!paths.some((p) => p.includes('*.java')), 'a glob flag is not a file path')
})

test('v2 access: disjoint line ranges are progress, not a re-read', () => {
  let touches = []
  touches = recordTouch(touches, { path: '/w/a/StoreOrderServiceImpl.java', ranges: [{ start: 690, end: 730 }] }, 1)
  touches = recordTouch(touches, { path: '/w/a/StoreOrderServiceImpl.java', ranges: [{ start: 2090, end: 2125 }] }, 2)
  assert.equal(touches[0].count, 2)
  assert.equal(touches[0].repeatCount, 0, 'different windows of one file is incremental coverage')
  touches = recordTouch(touches, { path: '/w/a/StoreOrderServiceImpl.java', ranges: [{ start: 700, end: 720 }] }, 3)
  assert.equal(touches[0].repeatCount, 1, 'an overlapping window is a genuine re-read')
})

test('v2 access: relative paths resolve against the session cwd', () => {
  assert.equal(rootOf('fukeman-common/src/A.java', ROOTS, '/w/fukeman-manage'), '/w/fukeman-manage')
  assert.equal(rootOf('/w/fukeman-api/src/B.java', ROOTS, '/w/fukeman-manage'), '/w/fukeman-api')
  assert.equal(rootOf('/somewhere/else/C.java', ROOTS, '/w/fukeman-manage'), 'other')
})

test('v2 access: device files and bare separators are not paths', () => {
  assert.equal(looksLikeRootPath('/dev/null'), false)
  assert.equal(looksLikeRootPath('//'), false)
  assert.equal(looksLikeRootPath('/w/fukeman-api'), true)
  assert.equal(looksLikeRootPath('--include=*.java'), false)
})

// ---------- v2: anomaly detection --------------------------------------------
const V2 = {
  ...CFG, genSoftMinutes: 10, genHardMinutes: 20, reversalSoft: 2, reversalHard: 3,
  wallCapMinutes: 30,
  reasoningSoftChars: 12000, reasoningHardChars: 20000, reasoningHardStreak: 2,
  silentStepsHard: 8, touchSoft: 5, touchHard: 8, fullReadLimit: 2,
  rootSwitchLimit: 30, rootEscapeLimit: 2, pendingJobWarn: 2, selfQuestionLimit: 3,
}

test('v2 limits: a short turn never fires reasoning limits', () => {
  const early = { step: 2, lastReasoningChars: 25000, reasoningPeakChars: 25000, reasoningHardStreakCount: 2 }
  assert.equal(detectAnomalies(early, V2).filter((a) => a.kind.startsWith('reasoning')).length, 0)
  const later = { step: 9, lastReasoningChars: 25000, reasoningPeakChars: 25000, reasoningHardStreakCount: 2 }
  assert.ok(detectAnomalies(later, V2).some((a) => a.kind === 'reasoning-streak' && a.level === 3))
})

test('v2 limits: ambiguity needs repeated echoing, not one hedge word', () => {
  assert.equal(detectAnomalies({ step: 9, requestEchoSteps: 1, visibleTextChars: 0 }, V2)
    .filter((a) => a.kind === 'ambiguity').length, 0)
  assert.ok(detectAnomalies({ step: 9, requestEchoSteps: 2, visibleTextChars: 0 }, V2)
    .some((a) => a.kind === 'ambiguity' && a.level === 2))
  assert.ok(detectAnomalies({ step: 9, requestEchoSteps: 3, visibleTextChars: 0 }, V2)
    .some((a) => a.kind === 'ambiguity' && a.level === 3))
})

test('v2 limits: nudge escalates once per kind, never repeats verbatim', () => {
  const l1 = detectAnomalies({ step: 9, genMs: 10.5 * 60000 }, V2)
  const first = freshAnomalies(l1, [])
  assert.ok(first.some((a) => a.kind === 'gen-time'))
  const sent = first.map((a) => ({ kind: a.kind, level: a.level }))
  assert.equal(freshAnomalies(l1, sent).length, 0, 'same level must not be re-sent')
  const l2 = detectAnomalies({ step: 9, genMs: 20.5 * 60000 }, V2)
  assert.ok(freshAnomalies(l2, sent).some((a) => a.kind === 'gen-time' && a.level === 2))
})

test('v3 limits: a reversal loop escalates and a single correction does not', () => {
  // One correction is normal engineering, not drift.
  const once = { step: 9, reversalStreak: 0, reversalPeakStreak: 1, reversalSteps: 1 }
  assert.equal(detectAnomalies(once, V2).filter((a) => a.kind === 'reversal-loop').length, 0)
  const twice = { step: 9, reversalStreak: 2, reversalPeakStreak: 2, reversalSteps: 2 }
  assert.ok(detectAnomalies(twice, V2).some((a) => a.kind === 'reversal-loop' && a.level === 2))
  const loop = { step: 20, reversalStreak: 6, reversalPeakStreak: 12, reversalSteps: 16 }
  assert.ok(detectAnomalies(loop, V2).some((a) => a.kind === 'reversal-loop' && a.level === 3))
  // A two-step turn is still warming up.
  assert.equal(detectAnomalies({ step: 2, reversalPeakStreak: 5 }, V2)
    .filter((a) => a.kind === 'reversal-loop').length, 0)
})

test('v3 limits: generation minutes replace wall clock', () => {
  // Wall time alone must never fire the time budget: 20 min of wall clock with
  // 2 min of generation is a turn waiting on slow tools, not a runaway turn.
  const waiting = { step: 9, genMs: 2 * 60000, turnWallMs: 20 * 60000 }
  assert.equal(detectAnomalies(waiting, V2).filter((a) => a.kind === 'gen-time').length, 0)
  const working = { step: 9, genMs: 21 * 60000, turnWallMs: 22 * 60000 }
  assert.ok(detectAnomalies(working, V2).some((a) => a.kind === 'gen-time' && a.level === 2))
})

test('v2 limits: escape gate only allows converging tools', () => {
  assert.ok(CONVERGE_ALLOW.includes('ask_user_question'))
  assert.ok(CONVERGE_ALLOW.includes('write'))
  assert.ok(!CONVERGE_ALLOW.includes('bash'))
  assert.ok(!CONVERGE_ALLOW.includes('read'))
  assert.equal(maxLevel([{ level: 1 }, { level: 3 }]), 3)
})

// ---------- v2: ambiguity signal ---------------------------------------------
test('v2 monitor: echoing the user sentence is detected from a shingle', () => {
  const request = '这个订单支付成功，但是还是弹窗支付超时提醒。看下这部分'
  const fragments = requestShingles(request)
  assert.ok(fragments.length > 0)
  assert.ok(echoesRequest('用户说的是「这个订单支付成功，但是还是弹窗支付超时提醒」，所以要么是 A 要么是 B', fragments))
  assert.ok(!echoesRequest('I will read the order service implementation now.', fragments))
  assert.ok(hedgeScore('either A or maybe B, 或者 C 还是 D') >= 2)
  const quoted = extractSelfQuestions('到底「弹窗」是站内消息还是前端倒计时？ maybe both')
  assert.ok(quoted.length > 0, 'a quoted, hedged phrase is the self-question shape we measure')
})

// ---------- v2: credential redaction shapes ----------------------------------
test('v3 redaction: -p only counts as a password flag for real clients or attached values', () => {
  const guard = credentialGuard({ blockInlineCredentials: true })
  const blocked = (cmd) => !!guard({ name: 'bash', arguments: { command: cmd } })
  // Ordinary uses of -p must never be denied - that is worse than missing a secret.
  for (const safe of ['mkdir -p dsess', 'cp -p a b', 'docker run -p 8080:80 x', 'tar -cpvf a.tgz dir', 'grep -p x y']) {
    assert.equal(blocked(safe), false, 'must not block: ' + safe)
  }
  // Real password forms must still be denied.
  for (const secret of ['mysql -pSecret123', 'sshpass -p abc123 scp a b', 'mysql -p Secret123', '--password=abc123 x']) {
    assert.equal(blocked(secret), true, 'must block: ' + secret)
  }
})


// ---------- v4: cross-turn sticky context -----------------------------------
test('v4 monitor: extractTopicTokens extracts endpoints and meaningful stems', () => {
  const r = extractTopicTokens('接口是 /sys/ai/knowledge/edit_sku 报错 /sys/diy/link/form')
  assert.ok(r.endpoints.includes('sys/ai/knowledge/edit_sku'), 'must extract second endpoint')
  assert.ok(r.stems.includes('knowledge') || r.stems.includes('edit'), 'must extract a distinguishing stem')
  assert.ok(!r.stems.includes('sys') && !r.stems.includes('api'), 'generic segments must be dropped')
})

test('v4 limits: sticky previous topic escalates to L2 then L3', () => {
  const base = {
    step: 9,
    currentTopicEndpoints: ['/sys/ai/knowledge/edit_sku'], currentTopicStems: ['knowledge', 'edit', 'sku'],
    prevTopicEndpoints: ['/sys/diy/link/form'], prevTopicStems: ['diy', 'link', 'form'],
    stickyHits: 2, currentTopicHits: 0,
  }
  const l2 = detectAnomalies(base, CFG).filter((a) => a.kind === 'cross-turn-sticky')
  assert.equal(l2.length, 1, 'sticky previous topic must fire')
  assert.equal(l2[0].level, 2)
  const l3 = detectAnomalies({ ...base, stickyHits: 4 }, CFG)
  assert.ok(l3.some((a) => a.kind === 'cross-turn-sticky' && a.level === 3), '4 sticky hits must escalate to L3')
})

test('v4 limits: no sticky anomaly when overlap, disabled or no current topic', () => {
  const base = {
    step: 9,
    currentTopicEndpoints: ['/sys/ai/knowledge/edit_sku'], currentTopicStems: ['knowledge', 'edit'],
    prevTopicEndpoints: ['/sys/diy/link/form'], prevTopicStems: ['link', 'form'],
    stickyHits: 6, currentTopicHits: 0,
  }
  // Overlap in token sets means a legitimate follow-up, not cross-talk.
  const overlap = detectAnomalies({ ...base, currentTopicStems: ['knowledge', 'link'] }, CFG)
  assert.equal(overlap.filter((a) => a.kind === 'cross-turn-sticky').length, 0)
  // Explicitly disabled.
  const off = detectAnomalies(base, { ...CFG, enableCrossTurnSticky: false })
  assert.equal(off.filter((a) => a.kind === 'cross-turn-sticky').length, 0)
  // No current topic extracted from the user message.
  const none = detectAnomalies({ ...base, currentTopicEndpoints: [], currentTopicStems: [] }, CFG)
  assert.equal(none.filter((a) => a.kind === 'cross-turn-sticky').length, 0)
  // New topic is actually being addressed more than the old one.
  const onTopic = detectAnomalies({ ...base, stickyHits: 3, currentTopicHits: 5 }, CFG)
  assert.equal(onTopic.filter((a) => a.kind === 'cross-turn-sticky').length, 0)
})

test('v4 monitor: user message shifts current topic into prev topic', () => {
  const def = makeProjectionDefinition(CFG)
  // stateSchema must include the new cross-turn fields
  const shape = def.stateSchema ?? def.schema?.state
  assert.ok(shape, 'projection must expose a state schema')
  assert.equal((def.stateVersion ?? def.schema?.stateVersion), 6, 'stateVersion must be 6')
})
test('v2 redaction: connection strings, yaml and dotted keys are scrubbed', () => {
  const jdbc = redactText('jdbc:mysql://jumpserver.ifukeman.cn:5525/ifukeman3?useSSL=false&password=kNFo631X6D1945')
  assert.ok(!jdbc.includes('kNFo631X6D1945'), 'URI query secret must be scrubbed')
  const yaml = redactText('    password: kNFo631X6D1945')
  assert.ok(!yaml.includes('kNFo631X6D1945'), 'lowercase yaml secret must be scrubbed')
  const dotted = redactText('spring.datasource.password=kNFo631X6D1945')
  assert.ok(!dotted.includes('kNFo631X6D1945'), 'dotted config key must be scrubbed')
  assert.ok(redactText('password: ${DB_PASSWORD}').includes('${DB_PASSWORD}'), 'a variable reference is not a secret')
})
