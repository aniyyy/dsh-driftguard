/**
 * DSH DriftGuard - targeted fixes for long, drifting agent runs.
 *
 * v2 modules (all thresholds derived from two replayed session logs):
 *   M0  evidence projection  - pure fold of committed Session events (state v4)
 *   M1  decision ledger      - DECISION: lines folded into a per-task list
 *   M2  task manager         - todo snapshots + call/result-correlated writes
 *   M3  context optimizer    - whole-result token budget on model-facing content
 *   M4  scope guard          - OFF by default; operation-level soft hints
 *   M5  credential guard     - classified ToolGuard; variable refs not flagged
 *   M6  delivery guard       - obligations from explicit requests only
 *   M7  activity limits      - active time / reasoning / touch / root / jobs /
 *                              self-question anomalies with escalating levels
 *
 * Hard controls (guard, pre-execute) and soft guidance (prompt, inject) stay
 * separate. The ONLY new veto is the level-3 converge gate, and it can only
 * fire after the model itself announced a wrap-up it did not produce, or kept
 * re-asking one question it never put to the user.
 */

import { configSchema } from './lib/schema.js'
import { credentialGuard, redactContent } from './lib/redaction.js'
import { trimContent } from './lib/trimming.js'
import {
  makeProjectionDefinition, guidanceText,
  scopeWarning, deliveryChecklist,
} from './lib/monitor.js'
import {
  detectAnomalies, freshAnomalies, anomalyText, maxLevel, CONVERGE_ALLOW,
} from './lib/limits.js'
import { classifyOperation, scopeSignalsForOperation } from './lib/taskmodel.js'

export const Config = configSchema({
  systemPromptOrder: { type: 'number', default: 10150 },
  blockInlineCredentials: { type: 'boolean', default: true },
  redactResultCredentials: { type: 'boolean', default: true },
  trimResultOutput: { type: 'boolean', default: true },
  outputCapChars: { type: 'number', default: 8000 },
  enableNudges: { type: 'boolean', default: true },
  // --- M7 activity limits (see lib/limits.js for the measurements) --------
  // Generation minutes, not wall clock: wall clock includes tool execution and
  // user latency. Corpus: 158 turns, generation time up to 40 min.
  genSoftMinutes: { type: 'number', default: 10 },
  genHardMinutes: { type: 'number', default: 20 },
  // Consecutive VISIBLE steps that overturn an earlier conclusion. Corpus: 131
  // turns, only one ever exceeded 1 (peak 12).
  reversalSoft: { type: 'number', default: 2 },
  reversalHard: { type: 'number', default: 3 },
  wallCapMinutes: { type: 'number', default: 30 },
  idleGapSeconds: { type: 'number', default: 20 },
  reasoningSoftChars: { type: 'number', default: 12000 },
  reasoningHardChars: { type: 'number', default: 20000 },
  reasoningHardStreak: { type: 'number', default: 2 },
  silentStepsHard: { type: 'number', default: 8 },
  touchSoft: { type: 'number', default: 5 },
  touchHard: { type: 'number', default: 8 },
  fullReadLimit: { type: 'number', default: 2 },
  workspaceRoots: { type: 'array', default: [] },
  // Advisory only. Two or three repositories in one investigation is normal;
  // leaving the configured roots entirely is the real failure mode.
  rootSwitchLimit: { type: 'number', default: 30 },
  rootEscapeLimit: { type: 'number', default: 3 },
  pendingJobWarn: { type: 'number', default: 2 },
  selfQuestionLimit: { type: 'number', default: 3 },
  enableClarifyGate: { type: 'boolean', default: true },
  convergeGateArmed: { type: 'boolean', default: true },
  enableCrossTurnSticky: { type: 'boolean', default: true },
  crossTurnStickySoft: { type: 'number', default: 2 },
  crossTurnStickyHard: { type: 'number', default: 4 },
  // Semantic "串问题" guard: reasoning that re-quotes an earlier turn's
  // question instead of the current one (missed by all length/silence rules).
  enablePriorQuestionEcho: { type: 'boolean', default: true },
  priorQuestionEchoSoft: { type: 'number', default: 2 },
  priorQuestionEchoHard: { type: 'number', default: 4 },
  priorQuestionEchoStepsSoft: { type: 'number', default: 2 },
  // M4 - scope guard: OFF by default (text-keyword heuristics were too noisy).
  enableScopeGuard: { type: 'boolean', default: false },
  // M6 - delivery guard: task-scoped obligations from explicit requests only.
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

function positive(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return number
}

export async function apply(ctx, config) {
  const raw = config ?? {}
  const cfg = {
    systemPromptOrder: Number(raw.systemPromptOrder ?? 10150),
    blockInlineCredentials: raw.blockInlineCredentials ?? true,
    redactResultCredentials: raw.redactResultCredentials ?? true,
    trimResultOutput: raw.trimResultOutput ?? true,
    outputCapChars: Math.max(Number(raw.outputCapChars ?? 8000), 200),
    enableNudges: raw.enableNudges ?? true,
    genSoftMinutes: positive(raw.genSoftMinutes, 10),
    genHardMinutes: positive(raw.genHardMinutes, 20),
    reversalSoft: positive(raw.reversalSoft, 2),
    reversalHard: positive(raw.reversalHard, 3),
    wallCapMinutes: positive(raw.wallCapMinutes, 30),
    idleGapSeconds: positive(raw.idleGapSeconds, 20),
    reasoningSoftChars: positive(raw.reasoningSoftChars, 12000),
    reasoningHardChars: positive(raw.reasoningHardChars, 20000),
    reasoningHardStreak: positive(raw.reasoningHardStreak, 2),
    silentStepsHard: positive(raw.silentStepsHard, 8),
    touchSoft: positive(raw.touchSoft, 5),
    touchHard: positive(raw.touchHard, 8),
    fullReadLimit: positive(raw.fullReadLimit, 2),
    workspaceRoots: Array.isArray(raw.workspaceRoots) ? raw.workspaceRoots.filter((r) => typeof r === 'string') : [],
    rootSwitchLimit: positive(raw.rootSwitchLimit, 30),
    rootEscapeLimit: positive(raw.rootEscapeLimit, 3),
    pendingJobWarn: positive(raw.pendingJobWarn, 2),
    selfQuestionLimit: positive(raw.selfQuestionLimit, 3),
    enableClarifyGate: raw.enableClarifyGate ?? true,
    convergeGateArmed: raw.convergeGateArmed ?? true,
    enableCrossTurnSticky: raw.enableCrossTurnSticky ?? true,
    crossTurnStickySoft: positive(raw.crossTurnStickySoft, 2),
    crossTurnStickyHard: positive(raw.crossTurnStickyHard, 4),
    enableScopeGuard: raw.enableScopeGuard ?? false,
    enableDeliveryGuard: raw.enableDeliveryGuard ?? true,
    credentialGuardTools: raw.credentialGuardTools,
  }

  // M0 - per-session evidence projection over the committed session log.
  // register() is effect-owned; do not manually dispose its handle.
  const projection = await ctx.sessionProjections.register(makeProjectionDefinition(cfg))

  const stateFor = (agent) => {
    const session = agent?.session
    return session ? projection.stateOf(session) : undefined
  }

  // M1 + M2 + M6 + M7 - compact current guidance in the system prompt.
  ctx.systemPrompt.section({
    name: 'DRIFTGUARD',
    order: cfg.systemPromptOrder,
    interpolate: false,
    text: (context) => {
      const state = stateFor(context.agent)
      return guidanceText(cfg, state, detectAnomalies(state, cfg))
    },
  })

  // M5 - HARD denial: monotonic ToolGuard, cannot be undone by later listeners.
  if (cfg.blockInlineCredentials) {
    ctx.effect(() => ctx.tools.guard(credentialGuard(cfg)), 'driftguard/credential-guard')
  }

  // M3 + M5 - rewrite only the model-facing content of a tool result.
  // Session log stays lossless; we never touch the stored tool/result event.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept') return decision
    if (Object.hasOwn(decision, 'value')) return decision
    const source = decision.content ?? result?.content
    if (!Array.isArray(source)) return decision
    let content = redactContent(source, cfg)
    content = trimContent(content, cfg)
    if (content === source && decision.content === undefined) return decision
    return { ...decision, content }
  })

  // Per-session bookkeeping that must not be persisted into projection state.
  const sentAnomalies = new WeakMap()
  const gateArmedAt = new WeakMap()
  const scopeNudged = new WeakMap()
  const deliveryNudged = new WeakMap()

  const sentFor = (session) => {
    let list = sentAnomalies.get(session)
    if (!list) { list = []; sentAnomalies.set(session, list) }
    return list
  }

  // M4 - operation-level soft scope hints (OPT-IN). Delegate first; never veto.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (!exec.agent) return decision

    // M7 - level-3 converge gate. Refuse non-essential tools ONLY while an
    // announced wrap-up is still missing, or a self-question has been re-asked
    // past the limit without ever being put to the user. The gate is released
    // as soon as the model writes text or calls ask_user_question/write/edit.
    if (cfg.convergeGateArmed && decision.kind === 'allow') {
      const state = stateFor(exec.agent)
      const name = String(exec.name ?? '')
      // A three-step turn must never be gated: the turn counters are still
      // warming up and the model has had no chance to write anything.
      const ready = (state?.step ?? 0) >= 8
      if (state && ready && maxLevel(detectAnomalies(state, cfg)) >= 3 && !CONVERGE_ALLOW.includes(name)) {
        const armed = gateArmedAt.get(exec.agent.session) ?? false
        if (armed) {
          return {
            kind: 'deny',
            reason: 'DriftGuard level-3 converge gate: ' +
              'you have reached the convergence limit for this turn (see the DRIFTGUARD status note). ' +
              'Write the conclusion you already have, or ask the user the open question with ' +
              'ask_user_question, before running another search or shell command.',
          }
        }
        gateArmedAt.set(exec.agent.session, true)
      } else if (state && maxLevel(detectAnomalies(state, cfg)) < 3) {
        gateArmedAt.set(exec.agent.session, false)
      }
    }

    if (!cfg.enableScopeGuard || decision.kind !== 'allow') return decision
    const op = classifyOperation(exec.name, exec.arguments)
    const signals = scopeSignalsForOperation(op)
    if (!signals.length) return decision
    const state = stateFor(exec.agent)
    const taskId = state?.currentTaskId ?? '?'
    const seen = scopeNudged.get(exec.agent.session) ?? new Set()
    let changed = false
    for (const sig of signals) {
      const key = taskId + ':' + sig.kind + ':' + (sig.target ?? '')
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

  // M7 - anomaly nudge. Fires only for a NEW kind:level pair, so escalation
  // still reaches the model while the same reminder is never re-sent verbatim.
  ctx.on('agent/pre-step', ({ agent }, next) => {
    if (agent && cfg.enableNudges) {
      const state = stateFor(agent)
      if (state) {
        const sent = sentFor(agent.session)
        const fresh = freshAnomalies(detectAnomalies(state, cfg), sent)
        if (fresh.length) {
          for (const anomaly of fresh) sent.push({ kind: anomaly.kind, level: anomaly.level })
          agent.inject(notice(anomalyText(fresh, state, cfg), 'driftguard status nudge'))
        }
      }
    }
    return next()
  })

  // M6 - task-scoped delivery guard on turn-stopping. Only fires when the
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
