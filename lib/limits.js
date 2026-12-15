/**
 * M7 - activity-based limits (v2).
 *
 * Why this module exists (measured on two recorded sessions, not assumed):
 *   - Wall-clock time is NOT activity time. Session 26d7d56f spanned 20.02 min
 *     but 13.20 min of that was waiting on tools (20 gaps > 20s, max 123s);
 *     the model was only active for 6.82 min. A wall-clock budget would have
 *     fired a converge nudge after 6.8 min of real work.
 *   - Repeated reads are NOT automatically waste. StoreOrderServiceImpl.java
 *     was touched 5 times at ranges 6944-7080 / 4840-4960 / 690-730 /
 *     2090-2125 / 6180-6380 - zero overlap in 10 pairs. That is incremental
 *     coverage of a large file, so only an OVERLAPPING or full-file re-read
 *     counts as a repeat.
 *   - A single nudge level does not change behaviour: v1 injected 7 times
 *     across two sessions with 0% behaviour change. Levels must escalate and
 *     the top level must be enforced at the tool layer (index.js), not injected.
 *
 * Everything here is a PURE function of projection state + config so it can be
 * replayed against a recorded session log without a DSH runtime.
 */

const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)

/**
 * Minutes of MODEL generation time (step/start -> assistant/message), summed
 * over the turn.
 *
 * This replaces the v2 "active" counter, which subtracted gaps longer than
 * idleGapSeconds. That counter is unreliable in both directions: it counts
 * tool execution as model work when the tool is fast, and it goes NEGATIVE
 * when a queued user message opens a long gap (session 26d7d56f turn 3:
 * -1.51 min measured against 12.48 min of real generation time).
 */
export function genMinutes(state) {
  return Math.max(0, state?.genMs ?? 0) / 60000
}

/** Wall-clock minutes since the current turn started. */
export function wallMinutes(state) {
  return Math.max(0, state?.turnWallMs ?? 0) / 60000
}

export function fmtMinutes(ms) {
  return (Math.max(0, ms) / 60000).toFixed(1)
}

/** Heaviest file touch: { path, count, fullReads, ranges } . */
function worstFile(state) {
  const files = Array.isArray(state?.fileTouches) ? state.fileTouches : []
  let worst = null
  for (const file of files) {
    if (!worst || (file?.count ?? 0) > (worst?.count ?? 0)) worst = file
  }
  return worst
}

/**
 * Detect current anomalies. Each entry is { level, kind, nudge }:
 *   level 1 - status note (informational)
 *   level 2 - corrective (demand a written interim conclusion)
 *   level 3 - converge (caller may refuse non-essential tools)
 *
 * Every nudge carries the STATE DELTA (concrete numbers), never a fixed
 * slogan: re-sending the same three principles is exactly what failed in v1.
 */
export function detectAnomalies(state, config) {
  const out = []
  if (!state) return out
  const cfg = config ?? {}
  const genSoft = num(cfg.genSoftMinutes, 10)
  const genHard = num(cfg.genHardMinutes, 20)
  const reversalSoft = num(cfg.reversalSoft, 2)
  const reversalHard = num(cfg.reversalHard, 3)
  const wallCap = num(cfg.wallCapMinutes, 30)
  const reasoningSoft = num(cfg.reasoningSoftChars, 12000)
  const reasoningHard = num(cfg.reasoningHardChars, 20000)
  const reasoningStreak = num(cfg.reasoningHardStreak, 2)
  const silentHard = num(cfg.silentStepsHard, 8)
  const touchSoft = num(cfg.touchSoft, 5)
  const touchHard = num(cfg.touchHard, 8)
  const fullReadLimit = num(cfg.fullReadLimit, 2)
  const escapeLimit = num(cfg.rootEscapeLimit, 3)
  const jobWarn = num(cfg.pendingJobWarn, 2)
  const selfQ = num(cfg.selfQuestionLimit, 3)
  const stickyEnabled = cfg.enableCrossTurnSticky !== false
  const stickySoft = num(cfg.crossTurnStickySoft, 2)
  const stickyHard = num(cfg.crossTurnStickyHard, 4)
  const pqEnabled = cfg.enablePriorQuestionEcho !== false
  const pqSoft = num(cfg.priorQuestionEchoSoft, 2)
  const pqHard = num(cfg.priorQuestionEchoHard, 4)
  const pqStepsSoft = num(cfg.priorQuestionEchoStepsSoft, 2)

  const active = genMinutes(state)
  const wall = wallMinutes(state)
  const visible = state.visibleTextChars ?? 0
  const act = fmtMinutes(state.genMs)

  // --- time -------------------------------------------------------------
  if (active >= genHard) {
    out.push({
      level: 2,
      kind: 'gen-time',
      nudge: 'This turn has spent ' + act + ' min of model generation time (wall ' + wall.toFixed(1) +
        ' min). Write the interim conclusion now: confirmed facts, rejected hypotheses, what is still' +
        ' missing. Do not open another search round before that is written.',
    })
  } else if (active >= genSoft) {
    out.push({
      level: 1,
      kind: 'gen-time',
      nudge: 'This turn has spent ' + act + ' min of model generation time. State in one short' +
        ' paragraph what is already established and what single question is still open.',
    })
  }
  if (wall >= wallCap) {
    out.push({
      level: 3,
      kind: 'wall-cap',
      nudge: 'This turn has been open ' + wall.toFixed(1) + ' min of wall-clock time (cap ' + wallCap +
        '). Stop expanding and deliver the current conclusion with its evidence.',
    })
  }

  // --- reversal loop -----------------------------------------------------
  // The measured signature of "I keep re-deciding the same thing": consecutive
  // VISIBLE steps in which the model overturns its own earlier conclusion.
  // Corpus: 131 turns, only 26d7d56f turn 3 ever exceeded 1 (peak 12) - the
  // turn where the user had to interrupt with "auto_close_order_timer is 10
  // minutes". Threshold 2 is precise on this corpus, so it is safe to escalate.
  const revPeak = state.reversalPeakStreak ?? 0
  if ((state.step ?? 0) >= 3 && revPeak >= reversalHard) {
    out.push({
      level: 3,
      kind: 'reversal-loop',
      nudge: revPeak + ' consecutive replies have overturned your own earlier conclusion (' +
        (state.reversalSteps ?? 0) + ' such steps in this turn, ' + visible + ' chars delivered).' +
        ' Re-deriving the same point again cannot settle it: either the premise is wrong - ask the' +
        ' user the one question that decides it with ask_user_question - or the answer is already' +
        ' written. Do not run another search.',
    })
  } else if ((state.step ?? 0) >= 3 && revPeak >= reversalSoft) {
    out.push({
      level: 2,
      kind: 'reversal-loop',
      nudge: 'Two consecutive replies have overturned an earlier conclusion. Before revising it a' +
        ' third time, write down: the premise that changed, the evidence that changed it, and what' +
        ' the new conclusion is. If the changing premise came from the user, re-read their message' +
        ' instead of re-deriving it.',
    })
  }

  // --- reasoning --------------------------------------------------------
  // A single long reasoning block in a two-step turn is not drift; require a
  // few steps before the reasoning limits can fire at all.
  const peak = state.reasoningPeakChars ?? 0
  const streak = (state.step ?? 0) >= 4 ? state.reasoningHardStreakCount ?? 0 : 0
  if (streak >= reasoningStreak) {
    out.push({
      level: 3,
      kind: 'reasoning-streak',
      nudge: streak + ' consecutive reasoning blocks exceeded ' + reasoningHard + ' chars (peak ' + peak +
        '). Those blocks introduced no new evidence. Convert what you already have into the answer;' +
        ' if a fact is genuinely missing, ask the user for it instead of re-deriving it.',
    })
  } else if ((state.step ?? 0) >= 4 && (state.lastReasoningChars ?? 0) > reasoningSoft) {
    out.push({
      level: 2,
      kind: 'reasoning-step',
      nudge: 'The last reasoning block was ' + state.lastReasoningChars + ' chars (soft limit ' +
        reasoningSoft + '). Compress it into a short written conclusion before continuing.',
    })
  }

  // --- silence ----------------------------------------------------------
  const silent = state.silentSteps ?? 0
  if (silent >= silentHard && visible === 0) {
    out.push({
      level: 3,
      kind: 'silent-steps',
      nudge: silent + ' consecutive steps produced no visible output (0 chars written to the user so far' +
        ' this turn). The user cannot see any of this work. Write the current findings out before the' +
        ' next tool call.',
    })
  }

  // --- file touches -----------------------------------------------------
  const worst = worstFile(state)
  if (worst && (worst.count ?? 0) >= touchHard) {
    out.push({
      level: 2,
      kind: 'file-touch',
      nudge: worst.path + ' has now been touched ' + worst.count + ' times (' + (worst.fullReads ?? 0) +
        ' full re-reads, ' + (worst.ranges ?? []).length + ' distinct ranges). Write down the methods and' +
        ' branches you already confirmed in this file, then name the exact question the next access' +
        ' answers. Do not open it again without a named question.',
    })
  } else if (worst && (worst.count ?? 0) >= touchSoft) {
    out.push({
      level: 1,
      kind: 'file-touch',
      nudge: worst.path + ' has been touched ' + worst.count + ' times. Prefer reading only the specific' +
        ' line range still in question.',
    })
  }
  const reread = (Array.isArray(state.fileTouches) ? state.fileTouches : [])
    .find((f) => (f?.fullReads ?? 0) >= fullReadLimit)
  if (reread) {
    out.push({
      level: 2,
      kind: 'full-reread',
      nudge: reread.path + ' was read in full ' + reread.fullReads + ' times. A full re-read is almost' +
        ' always avoidable: read the range you still need.',
    })
  }

  // --- repository / root boundary --------------------------------------
  // Reading two or three configured repositories in turn is normal work: a
  // PHP-to-Java parity question legitimately opens both, and session
  // f53659b8 alternated 36 times while making steady progress. What is NOT
  // normal is leaving the configured roots altogether - `ls ~/IdeaProjects`
  // and `cd ~ && grep -rl` in session 26d7d56f burned the last 10 minutes
  // and answered nothing. That is what the escape counter watches.
  const escapes = state.outsideRootTouches ?? 0
  if (escapes >= escapeLimit) {
    out.push({
      level: 2,
      kind: 'root-escape',
      nudge: escapes + ' paths were read outside every configured workspace root. The answer is not' +
        ' somewhere else on this machine: name the repository that owns the code and search only' +
        ' inside it, or ask the user which repository to use.',
    })
  }

  // Switch count alone is NOT drift and is deliberately not reported:
  // session f53659b8 alternated 36 times between three repositories while
  // converging normally, and session 26d7d56f alternated 28 times while its
  // real failure was leaving the workspace entirely. Only the escape counter
  // discriminates, so only it is surfaced.

  // --- background jobs --------------------------------------------------
  const jobs = Array.isArray(state.pendingJobs) ? state.pendingJobs : []
  if (jobs.length > 0 && (state.jobsUncollectedSteps ?? 0) >= jobWarn) {
    out.push({
      level: 2,
      kind: 'pending-jobs',
      nudge: jobs.length + ' background job(s) started and never collected (' + jobs.slice(0, 3).join(', ') +
        '), ' + state.jobsUncollectedSteps + ' steps ago. Collect them with job_output or kill them with' +
        ' job_kill before starting anything else - their result may change the conclusion.',
    })
  }

  // --- unresolved ambiguity (the clarify gate) ---------------------------
  // Signal: N consecutive reasoning blocks that weigh alternatives while
  // writing nothing to the user. Measured on session 26d7d56f: the model did
  // exactly this about one ambiguous word across 8 minutes and never used
  // ask_user_question, which was available. Keying on that mechanical pattern
  // avoids keyword-guessing intent.
  const echo = state.requestEchoSteps ?? 0
  if (echo >= selfQ) {
    out.push({
      level: 3,
      kind: 'ambiguity',
      nudge: echo + ' steps have re-quoted the user\'s own sentence while weighing alternatives, and the user' +
        ' still has no answer. Searching cannot settle a question only the user can settle. Ask it now with' +
        ' ask_user_question: name the two readings in one line each, and what you will do under each.',
    })
  } else if (echo === selfQ - 1 && echo > 0) {
    out.push({
      level: 2,
      kind: 'ambiguity',
      nudge: 'You have re-quoted the user\'s request twice while trying to decide between two readings.' +
        ' If the code cannot decide it, put the question to the user with ask_user_question before' +
        ' opening another repository.',
    })
  }

  // --- announced wrap-up that never happened ----------------------------
  const wrapups = state.wrapupAnnouncements ?? 0
  if (wrapups >= 3 && visible === 0) {
    out.push({
      level: 2,
      kind: 'fake-wrapup',
      nudge: 'You have announced "let me just confirm one more thing" ' + wrapups + ' times without' +
        ' producing any visible output. Stop the loop and write the conclusion with what you have.',
    })
  }

  // --- cross-turn sticky context ---------------------------------------
  // A follow-up question may reuse an endpoint family (e.g. sys/ai/knowledge
  // vs the earlier sys/diy/link/form). If the model keeps touching the PREVIOUS
  // question's tokens while ignoring the new one's, the answer drifts back to
  // the old topic ("串问题"). Require three conditions at once to avoid false
  // positives on ordinary follow-ups: a new topic exists, no token overlap
  // between old and new, and the old topic dominates the new one's hits.
  if (stickyEnabled && (state.step ?? 0) >= 3) {
    const sticky = state.stickyHits ?? 0
    const own = state.currentTopicHits ?? 0
    const hasCurrent = (state.currentTopicEndpoints ?? []).length > 0 ||
      (state.currentTopicStems ?? []).length > 0
    const prev = [...(state.prevTopicEndpoints ?? []), ...(state.prevTopicStems ?? [])]
    const cur = [...(state.currentTopicEndpoints ?? []), ...(state.currentTopicStems ?? [])]
    const overlaps = prev.some((token) => cur.includes(token))
    if (hasCurrent && !overlaps && sticky >= stickySoft && sticky > own) {
      const level = sticky >= stickyHard ? 3 : 2
      out.push({
        level,
        kind: 'cross-turn-sticky',
        nudge: 'This turn keeps returning to the PREVIOUS question (' + sticky +
          ' touches) while the current question (' + own + ' touches) is being ignored.' +
          ' Write the answer to the CURRENT question now, or use ask_user_question if the two' +
          ' are genuinely ambiguous. Do not continue searching the old topic.',
      })
    }
  }

  // --- resurrected prior question (semantic cross-talk / 串问题) ---------
  // Surface heuristics cannot see the model reasoning "the current question
  // is <OLD QUESTION>" while the real current question goes unanswered. We
  // detect verbatim re-quotation of an earlier turn's question in reasoning,
  // and require it to dominate echoes of the current question before firing.
  if (pqEnabled && (state.step ?? 0) >= 3) {
    const maxHits = state.priorEchoMax ?? 0
    const steps = state.priorEchoSteps ?? 0
    const currentSteps = state.currentEchoSteps ?? 0
    if (maxHits >= pqSoft && steps >= 1 && steps > currentSteps) {
      const level = (maxHits >= pqHard || steps >= pqStepsSoft) ? 3 : 2
      out.push({
        level,
        kind: 'prior-question-echo',
        nudge: 'Your reasoning keeps re-quoting an EARLIER user question (' + maxHits +
          ' exact phrase matches across ' + steps + ' steps) while the CURRENT question is' +
          ' being ignored. Answer the CURRENT question now; do not continue with the old one.',
      })
    }
  }

  return out
}

/** Highest level among the anomalies, or 0. */
export function maxLevel(anomalies) {
  let level = 0
  for (const a of anomalies ?? []) level = Math.max(level, a.level ?? 0)
  return level
}

/**
 * Escalation-only filtering. `sent` holds { kind, level } pairs already shown
 * this turn; an anomaly is returned only when its level is HIGHER than any
 * level already shown for that kind.
 *
 * Two v1 failures are fixed here at once: the same three principles were
 * re-sent verbatim on every nudge (0% behaviour change over 7 injections), and
 * a persistent condition re-fired a level-1 note on every single step.
 */
export function freshAnomalies(anomalies, sent, limit = 40) {
  const highest = new Map()
  for (const entry of Array.isArray(sent) ? sent : []) {
    const kind = typeof entry === 'string' ? entry.split(':')[0] : entry?.kind
    const level = typeof entry === 'string' ? Number(entry.split(':')[1]) || 0 : entry?.level ?? 0
    if (!kind) continue
    highest.set(kind, Math.max(highest.get(kind) ?? 0, level))
  }
  return (anomalies ?? [])
    .filter((a) => (a?.level ?? 0) > (highest.get(a.kind) ?? 0))
    .slice(0, limit)
}

/** Build the injected body: only the deltas, never a fixed preamble. */
export function anomalyText(anomalies, state, config) {
  const list = Array.isArray(anomalies) ? anomalies : []
  if (list.length === 0) return ''
  const head = 'DriftGuard status (gen ' + fmtMinutes(state?.genMs) + ' min, ' +
    (state?.toolCalls ?? 0) + ' tool calls, ' + (state?.visibleTextChars ?? 0) +
    ' chars written to the user):'
  const body = list.map((a) => '- [L' + a.level + '] ' + a.nudge).join('\n')
  const tail = maxLevel(list) >= 3
    ? '\nLevel 3: non-essential tool calls will be refused until you deliver a written conclusion or ask the user.'
    : ''
  return head + '\n' + body + tail
}

/** Tools still allowed while a level-3 converge gate is active. */
export const CONVERGE_ALLOW = [
  'ask_user_question', 'write', 'edit', 'todo_write', 'present',
  'job_output', 'job_kill', 'job_list',
]
