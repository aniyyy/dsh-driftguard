/**
 * DSH DriftGuard — targeted fixes for long, drifting agent runs.
 *
 * Correctness-first modules (this bundle):
 *   M0  evidence projection  — pure fold of committed Session events (state v3)
 *   M1  decision ledger      — DECISION: lines folded into a per-task decision list
 *   M2  task manager         — todo snapshots + call/result-correlated write status
 *   M3  context optimizer    — whole-result token budget on model-facing content
 *   M4  scope guard          — OFF by default; operation-level soft hints
 *   M5  credential guard     — classified ToolGuard; variable refs not false-flagged
 *   M6  delivery guard       — task-scoped obligations from explicit requests only
 *   nudge                    — agent.inject() short status note on long/repetitive runs
 *
 * Hard controls (guard) and soft guidance (prompt/inject) are kept separate:
 * only the credential guard can veto a call; everything else delegates first.
 * All key judgements derive from committed session events via the projection —
 * never from keyword guesses in reasoning.
 */

import { configSchema } from './lib/schema.js'
import { credentialGuard, redactContent } from './lib/redaction.js'
import { trimContent } from './lib/trimming.js'
import {
  makeProjectionDefinition, guidanceText,
  scopeWarning, deliveryChecklist,
} from './lib/monitor.js'
import { classifyOperation, scopeSignalsForOperation } from './lib/taskmodel.js'

export const Config = configSchema({
  systemPromptOrder: { type: 'number', default: 10150 },
  blockInlineCredentials: { type: 'boolean', default: true },
  redactResultCredentials: { type: 'boolean', default: true },
  trimResultOutput: { type: 'boolean', default: true },
  outputCapChars: { type: 'number', default: 12000 },
  nudgeAfterCalls: { type: 'number', default: 30 },
  nudgeEveryCalls: { type: 'number', default: 25 },
  repeatedReadThreshold: { type: 'number', default: 3 },
  enableNudges: { type: 'boolean', default: true },
  // M4 — scope guard: OFF by default (text-keyword heuristics were too noisy).
  enableScopeGuard: { type: 'boolean', default: false },
  // M6 — delivery guard: task-scoped obligations from explicit user requests only.
  enableDeliveryGuard: { type: 'boolean', default: true },
  credentialGuardTools: {
    type: 'array',
    default: ['bash', 'shell', 'exec', 'execute', 'run', 'run_script', 'terminal', 'cmd', 'powershell'],
  },
})

export const inject = ['systemPrompt', 'sessionProjections', 'tools']

/** Build a notice-shaped UserMessage without importing dsh-llm. */
function notice(text, summary) {
  return Object.freeze({
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({
      kind: 'driftguard',
      form: 'notice',
      summary: String(summary).slice(0, 120),
    }),
  })
}

export async function apply(ctx, config) {
  const cfg = {
    systemPromptOrder: config.systemPromptOrder ?? 10150,
    blockInlineCredentials: config.blockInlineCredentials ?? true,
    redactResultCredentials: config.redactResultCredentials ?? true,
    trimResultOutput: config.trimResultOutput ?? true,
    outputCapChars: Math.max(config.outputCapChars ?? 12000, 200),
    nudgeAfterCalls: Math.max(config.nudgeAfterCalls ?? 30, 1),
    nudgeEveryCalls: Math.max(config.nudgeEveryCalls ?? 25, 1),
    repeatedReadThreshold: Math.max(config.repeatedReadThreshold ?? 3, 1),
    enableNudges: config.enableNudges ?? true,
    enableScopeGuard: config.enableScopeGuard ?? false,
    enableDeliveryGuard: config.enableDeliveryGuard ?? true,
    credentialGuardTools: config.credentialGuardTools,
  }

  // M0 — per-session evidence projection over the committed session log.
  // register() is effect-owned; do not manually dispose its handle.
  const projection = await ctx.sessionProjections.register(makeProjectionDefinition(cfg))

  const stateFor = (agent) => {
    const session = agent?.session
    return session ? projection.stateOf(session) : undefined
  }

  // M1 + M2 + M6 — compact, current guidance in the system prompt (soft, never vetoes).
  ctx.systemPrompt.section({
    name: 'DRIFTGUARD',
    order: cfg.systemPromptOrder,
    interpolate: false,
    text: (context) => guidanceText(cfg, stateFor(context.agent)),
  })

  // M5 — HARD denial: monotonic ToolGuard, cannot be undone by later listeners.
  if (cfg.blockInlineCredentials) {
    ctx.effect(() => ctx.tools.guard(credentialGuard(cfg)), 'driftguard/credential-guard')
  }

  // M3 + M5 — rewrite only the model-facing content of a tool result.
  // Session log stays lossless; we never touch the stored tool/result event.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept') return decision
    // Structured-value results carry no text blocks to scrub/trim.
    if (Object.hasOwn(decision, 'value')) return decision
    const source = decision.content ?? result?.content
    if (!Array.isArray(source)) return decision
    let content = redactContent(source, cfg)
    content = trimContent(content, cfg)
    if (content === source && decision.content === undefined) return decision
    return { ...decision, content }
  })

  // Per-session, non-persisted bookkeeping for one-shot nudges.
  const nudged = new WeakMap()
  // scopeNudged: session -> Set<"taskId:kind:target"> so a hint fires once per
  // (task, signal kind, target), not once per whole session.
  const scopeNudged = new WeakMap()
  const deliveryNudged = new WeakMap()

  // M4 — operation-level soft scope hints (OPT-IN). Delegate first; never veto.
  // Signals come from classifying the actual tool operation, not from reasoning text.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (!cfg.enableScopeGuard || !exec.agent || decision.kind !== 'allow') return decision
    const op = classifyOperation(exec.name, exec.arguments)
    const signals = scopeSignalsForOperation(op)
    if (!signals.length) return decision
    const state = stateFor(exec.agent)
    const taskId = state?.currentTaskId ?? '?'
    const seen = scopeNudged.get(exec.agent.session) ?? new Set()
    let changed = false
    for (const sig of signals) {
      const key = `${taskId}:${sig.kind}:${sig.target ?? ''}`
      if (!seen.has(key)) { seen.add(key); changed = true }
    }
    if (changed) {
      scopeNudged.set(exec.agent.session, seen)
      exec.agent.inject(notice(
        scopeWarning({ scopeSignals: signals }, cfg),
        'driftguard scope check',
      ))
    }
    return decision
  })

  // Nudge — queue (do not wake) a short status note when a run gets long or
  // starts re-reading the same target. No reasoning-keyword scope guessing here.
  ctx.on('agent/pre-step', ({ agent }, next) => {
    if (agent) {
      const state = stateFor(agent)
      if (state) {
        const calls = state.toolCalls
        const last = nudged.get(agent.session) ?? 0
        const longRun = cfg.enableNudges &&
          calls >= cfg.nudgeAfterCalls && calls - last >= cfg.nudgeEveryCalls
        const reRead = cfg.enableNudges &&
          state.repeatedReadStreak >= cfg.repeatedReadThreshold && calls - last >= 2
        if (longRun || reRead) {
          nudged.set(agent.session, calls)
          agent.inject(notice(guidanceText(cfg, state), 'driftguard status nudge'))
        }
      }
    }
    return next()
  })

  // M6 — task-scoped delivery guard on turn-stopping. Only fires when the
  // CURRENT task has an obligation that was DIRECTLY OBSERVED to fail in THIS
  // session (status FAILED). PENDING/IN_PROGRESS stay silent: this projection
  // is per-session and cannot see a commit made in another session or on the
  // command line, so absence of in-session evidence is NOT evidence of an
  // unmet delivery. Serial event (no next); must not block stop.
  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    if (!cfg.enableDeliveryGuard || !agent) return
    const state = stateFor(agent)
    if (!state) return
    const task = (state.tasks ?? []).find((t) => t.id === state.currentTaskId)
    const failed = (task?.obligations ?? []).some((o) => o.status === 'FAILED')
    if (!failed) return
    const checklist = deliveryChecklist(state)
    if (checklist && deliveryNudged.get(agent.session) !== turn) {
      deliveryNudged.set(agent.session, turn)
      agent.inject(notice(checklist, 'driftguard delivery checklist'))
    }
  })
}
