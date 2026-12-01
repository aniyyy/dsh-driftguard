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
  makeProjectionDefinition, guidanceText, stateSchema, KEY,
} from '../lib/monitor.js'

const CFG = {
  systemPromptOrder: 10150, blockInlineCredentials: true,
  redactResultCredentials: true, trimResultOutput: true, outputCapChars: 2000,
  nudgeAfterCalls: 30, nudgeEveryCalls: 25, repeatedReadThreshold: 3,
  enableNudges: true, enableScopeGuard: false, enableDeliveryGuard: true,
  credentialGuardTools: ['bash', 'shell', 'exec', 'run', 'run_script'],
}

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
  assert.equal(def.stateVersion, 3)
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
