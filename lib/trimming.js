/**
 * M3 — bounded tool output for model context.
 *
 * policy keeps the lossless session log intact and only rewrites the
 * model-facing content of a tool result (via tools/post-execute). It keeps the
 * head and tail of long text and states exactly how much was omitted.
 */

export function trimContent(content, config) {
  if (!config.trimResultOutput || !Array.isArray(content)) return content
  const cap = Math.max(config.outputCapChars, 200)
  return content.map((block) => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return block
    if (block.text.length <= cap) return block
    const keepHead = Math.floor(cap * 0.6)
    const keepTail = cap - keepHead
    const omitted = block.text.length - cap
    const text =
      block.text.slice(0, keepHead) +
      `\n… [agent-optimizer: ${omitted} chars omitted from a ${block.text.length}-char result; ` +
      `use grep or a narrower read to see the omitted region] …\n` +
      block.text.slice(block.text.length - keepTail)
    return { ...block, text }
  })
}
