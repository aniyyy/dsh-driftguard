/**
 * M3 — bounded tool output for model context.
 *
 * The lossless session log is never touched; only the model-facing content of
 * a tool result is rewritten (via tools/post-execute). The budget is the TOTAL
 * across every text block in the result — not a per-block cap — and the
 * omission marker counts toward that budget. Important failure lines (ERROR,
 * BUILD FAILURE, exceptions, exit codes) are preserved first.
 */

const IMPORTANT_RE = /\b(?:ERROR|FATAL|BUILD FAILURE|BUILD SUCCESSFUL?|Exception|Caused by|FAIL(?:ED|URE)?|PASS(?:ED)?|panic|segmentation fault)\b|\bexited with code\b|\d+\s+errors?\b|\bstderr\b/i

/** Lines worth preserving regardless of their position in a block. */
export function importantLines(text) {
  if (typeof text !== 'string') return []
  return text.split('\n').filter((line) => IMPORTANT_RE.test(line))
}

function markerFor(omitted, originalLength) {
  return `\n… [driftguard: ${omitted} chars omitted from a ${originalLength}-char result; ` +
    'use grep or a narrower read to see the omitted region] …\n'
}

/** Trim one text block to `budget` chars TOTAL (content + marker). */
function trimBlock(text, budget, originalLength) {
  if (budget >= text.length) return { text, len: text.length }

  // Reserve room for the omission marker so the marker counts toward the budget.
  const probeMarker = markerFor(Math.max(0, originalLength - budget), originalLength)
  const contentBudget = Math.max(1, budget - probeMarker.length)
  const kept = []
  let used = 0

  // P0: important failure lines first (up to 60% of the content budget).
  const imp = importantLines(text)
  if (imp.length > 0) {
    const impBudget = Math.min(Math.floor(contentBudget * 0.6), contentBudget)
    for (const line of imp) {
      const cost = line.length + 1
      if (used + cost > impBudget) break
      kept.push(line)
      used += cost
    }
  }

  // Fill the rest with the head and tail of the block.
  const remain = Math.max(0, contentBudget - used)
  const headBudget = Math.floor(remain * 0.6)
  const tailBudget = remain - headBudget
  if (headBudget > 0) kept.push(text.slice(0, headBudget))
  if (tailBudget > 0) kept.push(text.slice(text.length - tailBudget))

  const content = kept.join('\n').slice(0, contentBudget)
  const omitted = Math.max(0, originalLength - content.length)
  let finalText = content + markerFor(omitted, originalLength)
  // Hard guarantee: never exceed the block budget, even if marker length grew.
  if (finalText.length > budget) finalText = finalText.slice(0, budget)
  return { text: finalText, len: finalText.length }
}

/**
 * Trim a tool result's content so the SUM of all text blocks (markers included)
 * is at most outputCapChars. Non-text blocks are returned untouched.
 */
export function trimContent(content, config) {
  // Trimming is ON by default; only an explicit false disables it. This keeps
  // the utility safe when callers pass a minimal config (e.g. just outputCapChars).
  if (config.trimResultOutput === false || !Array.isArray(content)) return content
  const cap = Math.max(config.outputCapChars ?? 12000, 200)

  const textBlocks = []
  let total = 0
  for (let i = 0; i < content.length; i++) {
    const block = content[i]
    if (block && block.type === 'text' && typeof block.text === 'string') {
      textBlocks.push({ index: i, text: block.text })
      total += block.text.length
    }
  }
  // Under budget (or no text) — return the original reference, no needless copy.
  if (textBlocks.length === 0 || total <= cap) return content

  // Allocate the budget proportionally to block size, boosted for blocks that
  // contain important lines so errors are not squeezed out by verbose logs.
  const weight = textBlocks.map(({ text }) => {
    const impLen = importantLines(text).join('\n').length
    return text.length + impLen * 4
  })
  const weightSum = weight.reduce((a, b) => a + b, 0) || 1
  let budgets = textBlocks.map((_, i) => Math.max(1, Math.floor(cap * weight[i] / weightSum)))

  // Scale allocations until the real total (content + markers) fits the cap.
  let assembled = []
  let assembledTotal = Infinity
  for (let attempt = 0; attempt < 5; attempt++) {
    assembled = []
    assembledTotal = 0
    textBlocks.forEach((tb, idx) => {
      const trimmed = trimBlock(tb.text, budgets[idx], tb.text.length)
      assembled.push({ index: tb.index, text: trimmed.text })
      assembledTotal += trimmed.len
    })
    if (assembledTotal <= cap) break
    const scale = cap / assembledTotal
    budgets = budgets.map((b) => Math.max(1, Math.floor(b * scale)))
  }

  const result = [...content]
  for (const piece of assembled) {
    result[piece.index] = { ...result[piece.index], text: piece.text }
  }
  return result
}
