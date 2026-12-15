// Replay a recorded session through the plugin's own projection, one turn at
// a time, and report what the v2 detector would have raised and when.
import { readFileSync } from 'node:fs'
import { makeProjectionDefinition } from '../lib/monitor.js'
import { detectAnomalies, freshAnomalies } from '../lib/limits.js'

const file = process.argv[2]
const roots = process.argv[3] ? process.argv[3].split(',') : []
const cfg = {
  idleGapSeconds: 20, reasoningSoftChars: 12000, reasoningHardChars: 20000,
  genSoftMinutes: 10, genHardMinutes: 20, reversalSoft: 2, reversalHard: 3, wallCapMinutes: 30,
  reasoningHardStreak: 2, silentStepsHard: 8, touchSoft: 5, touchHard: 8,
  fullReadLimit: 2, workspaceRoots: roots, rootSwitchLimit: 30, rootEscapeLimit: 3,
  pendingJobWarn: 2, selfQuestionLimit: 3,
  enableCrossTurnSticky: true, crossTurnStickySoft: 2, crossTurnStickyHard: 4,
  enablePriorQuestionEcho: true, priorQuestionEchoSoft: 2,
  priorQuestionEchoHard: 4, priorQuestionEchoStepsSoft: 2,
}
const events = []
for (const line of readFileSync(file, 'utf8').split('\n')) {
  if (!line.trim()) continue
  try { events.push(JSON.parse(line)) } catch {}
}
events.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))

const def = makeProjectionDefinition(cfg)
let state = def.init({ id: 'replay' }, 0)
let sent = []
let turn = 0
const turns = []
let fired = []
let startTime = 0

const snapshot = () => ({
  turn,
  steps: state.step,
  toolCalls: state.toolCalls,
  genMin: +((state.genMs ?? 0) / 60000).toFixed(2),
  waitMin: +(state.waitMs / 60000).toFixed(2),
  wallMin: +((state.turnWallMs ?? 0) / 60000).toFixed(2),
  reasoningTotal: state.reasoningTotalChars,
  reasoningPeak: state.reasoningPeakChars,
  visibleChars: state.visibleTextChars,
  silentSteps: state.silentSteps,
  reversalPeak: state.reversalPeakStreak,
  reversalSteps: state.reversalSteps,
  hedgeStreak: state.hedgeStreak,
  requestEchoSteps: state.requestEchoSteps,
  requestFragments: (state.requestFragments || []).length,
  rootSwitches: state.rootSwitches,
  selfQuestions: (state.selfQuestions || []).slice(0, 5),
  worstFiles: (state.fileTouches || []).slice().sort((a, b) => b.count - a.count).slice(0, 5)
    .map((f) => ({ path: f.path, count: f.count, full: f.fullReads, repeat: f.repeatCount })),
  pendingJobs: (state.pendingJobs || []).length,
  stickyHits: state.stickyHits,
  currentTopicHits: state.currentTopicHits,
  crossTurnSuppressed: state.crossTurnSuppressed,
  priorEchoMax: state.priorEchoMax,
  priorEchoSteps: state.priorEchoSteps,
  currentEchoSteps: state.currentEchoSteps,
  questionLedger: (state.questionLedger || []).length,
  prevTopicEndpoints: state.prevTopicEndpoints,
  currentTopicEndpoints: state.currentTopicEndpoints,
  fired: fired,
})

for (const event of events) {
  if (event.type === 'turn/start') {
    if (turn > 0) turns.push(snapshot())
    turn = event.data?.turn ?? turn + 1
    fired = []
    sent = []
    startTime = event.time ?? 0
  }
  state = def.apply(state, event)
  if (event.type === 'tool/call' || event.type === 'step/start') {
    const fresh = freshAnomalies(detectAnomalies(state, cfg), sent)
    for (const a of fresh) {
      sent.push({ kind: a.kind, level: a.level })
      fired.push({
        step: state.step,
        min: +(((event.time ?? 0) - startTime) / 60000).toFixed(2),
        genMin: +((state.genMs ?? 0) / 60000).toFixed(2),
        level: a.level, kind: a.kind,
        text: a.nudge.slice(0, 90),
      })
    }
  }
}
if (turn > 0) turns.push(snapshot())
console.log(JSON.stringify({ file, turns }, null, 1))
