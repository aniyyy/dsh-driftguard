/**
 * DSH Agent Optimizer — targeted fixes for long, drifting agent runs.
 *
 * Phase 1 (this bundle):
 *   M0  evidence projection  — pure fold of committed Session events
 *   M1  decision discipline  — compact system-prompt guidance from that state
 *   M5  credential guard     — monotonic ToolGuard denies inline secrets; results scrubbed
 *   M3  context optimizer    — bounded model-facing tool output (lossless log untouched)
 *   nudge                    — agent.inject() a short status note on long/repetitive runs
 *
 * Hard controls (guard) and soft guidance (prompt/inject) are kept separate:
 * only the credential guard can veto a call; everything else delegates first.
 */

import { configSchema } from './lib/schema.js'
import { credentialGuard, redactContent } from './lib/redaction.js'
import { trimContent } from './lib/trimming.js'
import {
  makeProjectionDefinition, guidanceText, scopeWarning,
  deliveryChecklist, scopeSignalInText,
} from './lib/monitor.js'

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
  // M4 — scope guard (soft): inject a confirmation nudge on scope-creep signals.
  enableScopeGuard: { type: 'boolean', default: true },
  // M6 — delivery guard: inject a checklist on turn-stopping when obligations are unmet.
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
      kind: 'agent-optimizer',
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
    enableScopeGuard: config.enableScopeGuard ?? true,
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

  // M1 — compact, current guidance in the system prompt (soft, never vetoes).
  ctx.systemPrompt.section({
    name: 'AGENT_OPTIMIZER',
    order: cfg.systemPromptOrder,
    interpolate: false,
    text: (context) => guidanceText(cfg, stateFor(context.agent)),
  })

  // M5 — HARD denial: monotonic ToolGuard, cannot be undone by later listeners.
  if (cfg.blockInlineCredentials) {
    ctx.effect(() => ctx.tools.guard(credentialGuard(cfg)), 'agent-optimizer/credential-guard')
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
  const scopeNudged = new WeakSet()
  const deliveryNudged = new WeakMap()

  // Nudge — queue (do not wake) a short status note when a run gets long or
  // starts re-reading the same target.
  ctx.on('agent/pre-step', ({ agent, messages }, next) => {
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
          agent.inject(notice(guidanceText(cfg, state), 'agent-optimizer status nudge'))
        }

        // M4 — scope guard (soft): one confirmation nudge when reasoning shows
        // a scope-creep signal. We read messages directly (pre-step carries the
        // current reasoning) rather than waiting for the projection to fold.
        if (cfg.enableScopeGuard && !scopeNudged.has(agent.session)) {
          const reasoning = (messages ?? [])
            .map((m) => (m?.content ?? []).map((b) => (b && b.text) || '').join(' '))
            .join(' ')
          if (scopeSignalInText(reasoning)) {
            scopeNudged.add(agent.session)
            agent.inject(notice(
              scopeWarning(cfg, { scopeSignals: 1 }),
              'agent-optimizer scope check',
            ))
          }
        }
      }
    }
    return next()
  })

  // M6 — delivery guard: on turn-stopping, if the user asked for a deliverable
  // (schedule/deploy/commit) that has no artifact, queue a checklist so it is
  // reflected in the final reply. Serial event (no next); must not block stop.
  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    if (!cfg.enableDeliveryGuard || !agent) return
    const state = stateFor(agent)
    if (!state || (state.todos.length === 0 && state.deliveryVerbs.length === 0)) return
    const checklist = deliveryChecklist(state)
    if (checklist && deliveryNudged.get(agent.session) !== turn) {
      deliveryNudged.set(agent.session, turn)
      agent.inject(notice(checklist, 'agent-optimizer delivery checklist'))
    }
  })
}
