/**
 * M7a - file access accounting, workspace-root boundary, hedging detection.
 *
 * Three v1 defects are fixed here, all reproduced on the recorded sessions:
 *   1. `--include=*.java` was parsed as a file path (and, worse, a bare token
 *      `java` passed the extension test), so a fake target collected 31
 *      touches and raised two false nudges at 1.81 and 2.48 min while the real
 *      file was undercounted. A path must now contain '/' or '.' and must not
 *      be a flag, glob or 'k=v' token.
 *   2. Counting openings cannot separate coverage from waste: five reads of
 *      ranges 6944-7080 / 4840-4960 / 690-730 / 2090-2125 / 6180-6380 never
 *      overlap. Only an overlapping or whole-file re-read counts as a repeat.
 *   3. Keys are full normalized paths, not basenames: fukeman-api and
 *      fukeman-manage both hold similarly named order services, and merging
 *      them by basename inflates the count and misattributes the nudge.
 */

const CODE_EXT = /(?:java|php|js|mjs|cjs|jsx|ts|tsx|json|ya?ml|xml|md|py|go|rb|sql|properties|conf|cfg|ini|sh|txt|html|css|vue|kt|scala|gradle|toml)$/i

/** Normalize a path token: strip quotes, collapse separators, drop './'. */
export function normalizePath(path) {
  let text = String(path ?? '').trim().replace(/^["']+|["']+$/g, '')
  if (!text) return ''
  text = text.replace(/^file:\/\//, '').replace(/\\/g, '/')
  while (text.startsWith('./')) text = text.slice(2)
  text = text.replace(/\/{2,}/g, '/')
  return text
}

/**
 * Is this token a plausible file path? Requires an extension AND either a
 * separator or a dot, so a bare word like `java` no longer qualifies.
 */
export function looksLikePath(token) {
  const text = normalizePath(token)
  if (!text) return false
  if (text.startsWith('-')) return false
  if (/[*?$=<>|`]/.test(text)) return false
  if (text.length > 260) return false
  if (!CODE_EXT.test(text)) return false
  return text.includes('/') || text.includes('.')
}

/**
 * Whether a token can name a file OR a directory on disk.
 *
 * `looksLikePath` demands a code extension, which is right for counting file
 * reads but wrong for repository detection: `cd /path/to/fukeman-api` has no
 * extension, so filtering with it made the switch counter read 0 for every
 * session. Noise that must not count as a repository: device files, bare
 * separators, globs and flag values.
 */
export function looksLikeRootPath(token) {
  const text = normalizePath(token)
  if (!text || text.length > 260) return false
  if (text.startsWith('-')) return false
  if (/[*?$=<>|`()\[\]{},;]/.test(text)) return false
  if (/^\/+$/.test(text)) return false
  // A token that still ends in a separator is a fragment of a longer
  // argument (`-Dmaven.repo.local=.../target/`), not a location on disk.
  if (text.endsWith('/')) return false
  if (text.startsWith('/dev/') || text === '/dev') return false
  return text.includes('/') || text.includes('.')
}

function toRange(start, end) {
  const a = Number(start)
  const b = Number(end)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  return a <= b ? { start: a, end: b } : { start: b, end: a }
}

/** Line windows addressed by a shell command (sed/head/tail/awk). */
export function parseRanges(command) {
  const text = String(command ?? '')
  const ranges = []
  if (!text) return ranges
  for (const match of text.matchAll(/sed\s+-n\s+['"]?(\d+)\s*,\s*(\d+)\s*p?['"]?/gi)) {
    const range = toRange(match[1], match[2])
    if (range) ranges.push(range)
  }
  for (const match of text.matchAll(/\bhead\s+(?:-n\s*)?(\d+)/gi)) {
    const range = toRange(1, match[1])
    if (range) ranges.push(range)
  }
  for (const match of text.matchAll(/\btail\s+(?:-n\s*)?(\d+)/gi)) {
    ranges.push({ start: -Number(match[1]), end: -1 })
  }
  for (const match of text.matchAll(/NR\s*>=?\s*(\d+)\s*&&\s*NR\s*<=?\s*(\d+)/gi)) {
    const range = toRange(match[1], match[2])
    if (range) ranges.push(range)
  }
  return ranges
}

function isWholeFileCommand(command) {
  return /\b(?:cat|less|more|bat)\s/i.test(String(command ?? ''))
}

/** Every path-looking token in a shell command, in order. */
function pathTokens(command) {
  return String(command ?? '')
    .split(/[\s;|&()<>]+/)
    .map((token) => token.replace(/^["']+|["']+$/g, ''))
    .filter((token) => token && looksLikePath(token))
}

/**
 * Extract [{ path, ranges, full }] for one tool call.
 * `full` = the whole file was read; such an access is redundant on a second
 * occurrence. An empty `ranges` means the call did not address a specific
 * window (grep) - it counts as a touch but never as a repeat by itself.
 */
export function extractFileAccess(name, args) {
  const out = []
  let value = args
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return out }
  }
  if (!value || typeof value !== 'object') return out
  const tool = String(name ?? '').toLowerCase()

  // Only actual reads count. `edit` and `write` also carry file_path, and
  // treating them as full reads made an edited file look re-read 7 times in
  // the coding turn of session f53659b8 - a pure artefact.
  const isReadTool = tool === 'read' || tool === 'read_file' || tool === 'read_files'
    || tool === 'ops_inspect_local_file' || tool === 'ops_read_files'
  const direct = value.file_path ?? value.path ?? value.filePath ?? ''
  if (isReadTool && typeof direct === 'string' && direct) {
    const offset = Number(value.offset)
    const limit = Number(value.limit)
    const bounded = Number.isFinite(offset) && Number.isFinite(limit) && offset > 0 && limit > 0
    out.push({
      path: normalizePath(direct),
      ranges: bounded ? [{ start: offset, end: offset + limit - 1 }] : [],
      full: !bounded,
    })
    return out
  }

  const command = typeof value.command === 'string' ? value.command
    : typeof value.cmd === 'string' ? value.cmd : ''
  if (!command) return out
  const ranges = parseRanges(command)
  const full = ranges.length === 0 && isWholeFileCommand(command)
  for (const token of pathTokens(command)) {
    out.push({ path: normalizePath(token), ranges, full })
  }
  return out
}

/** Same file when paths are equal or one is a path-suffix of the other. */
export function sameFile(a, b) {
  const left = normalizePath(a)
  const right = normalizePath(b)
  if (!left || !right) return false
  if (left === right) return true
  return left.endsWith('/' + right) || right.endsWith('/' + left)
}

export function overlaps(a, b) {
  if (!a || !b) return false
  return Math.min(a.end, b.end) >= Math.max(a.start, b.start)
}

/**
 * Fold one access into the per-turn touch table (bounded to 24 entries).
 * `count` is every access; `repeatCount` only overlapping or whole-file
 * re-reads, which is what a nudge should act on.
 */
export function recordTouch(touches, access, step) {
  const list = Array.isArray(touches) ? touches : []
  const path = normalizePath(access?.path)
  if (!path) return list
  const index = list.findIndex((entry) => sameFile(entry.path, path))
  if (index < 0) {
    return [...list, {
      path,
      count: 1,
      fullReads: access.full ? 1 : 0,
      repeatCount: 0,
      ranges: (access.ranges ?? []).slice(-8),
      lastStep: step ?? 0,
    }].slice(-24)
  }
  const entry = list[index]
  const incoming = access.ranges ?? []
  let repeatCount = entry.repeatCount ?? 0
  let fullReads = entry.fullReads ?? 0
  if (access.full) {
    if (fullReads > 0) repeatCount += 1
    fullReads += 1
  }
  if (incoming.some((range) => (entry.ranges ?? []).some((seen) => overlaps(seen, range)))) repeatCount += 1
  const next = [...list]
  next[index] = {
    ...entry,
    count: entry.count + 1,
    fullReads,
    repeatCount,
    ranges: incoming.length ? [...(entry.ranges ?? []), ...incoming].slice(-8) : (entry.ranges ?? []),
    lastStep: step ?? entry.lastStep ?? 0,
  }
  return next
}

/**
 * Which configured workspace root owns this path, or 'other'.
 *
 * A relative path is resolved against the session cwd first: without that,
 * `fukeman-common/src/...` matched no root at all and the switch counter
 * became meaningless (25 "switches" inside a single repository).
 */
export function rootOf(path, roots, cwd) {
  let text = normalizePath(path)
  const base = normalizePath(cwd)
  if (text && base && !text.startsWith('/') && !text.startsWith('~')) text = base + '/' + text
  const list = (Array.isArray(roots) ? roots : []).map(normalizePath).filter(Boolean)
  if (!text || list.length === 0) return ''
  // The DIRECTORY HOLDING the roots is not an escape: `ls ~/IdeaProjects` is
  // how the model finds which repositories exist, and counting it as drift
  // fired on a legitimate first step. Anything above that level (the home
  // directory, `/`) still counts as leaving the workspace.
  for (const root of list) {
    const parent = root.slice(0, root.lastIndexOf('/'))
    if (parent && text === parent) return 'parent'
  }
  let best = ''
  for (const root of list) {
    if (text === root || text.startsWith(root + '/') || text.includes('/' + root + '/')) {
      if (root.length > best.length) best = root
    }
  }
  return best || 'other'
}

/* -------------------------------------------------------------------------
 * Hedging / open-question detection.
 *
 * Measured on session 26d7d56f: the model weighed the same two readings of one
 * word ("弹窗" = message notification vs front-end countdown) in six separate
 * reasoning blocks across eight minutes (steps 38/39/41/44/52/53) and never
 * asked the user, although ask_user_question was in its tool list. The
 * mechanical signal that separates that from ordinary reasoning is not a
 * keyword - it is a block that weighs alternatives (>= 2 alternative markers)
 * while producing no user-visible text. Three such blocks in a row is the
 * pattern that should have ended in a question.
 * ----------------------------------------------------------------------- */

const ALTERNATIVE_RE = /\b(?:or|either|could be|might be|maybe|alternatively|on the other hand)\b|\u6216\u8005|\u8FD8\u662F|\u4E5F\u53EF\u80FD|\u8981\u4E48|\u4E24\u79CD|\u4E8C\u4E49/gi
const QUOTED_RE = /[\u300C\u300E"'`]([^\u300D\u300F"'`]{2,40})[\u300D\u300F"'`]/g

/** Count alternative-weighing markers in a reasoning block. */
export function hedgeScore(text) {
  const source = String(text ?? '')
  if (!source) return 0
  const matches = source.match(ALTERNATIVE_RE)
  return matches ? matches.length : 0
}

/**
 * Candidate open-question keys: the quoted term the alternatives are about.
 * Mechanical only - it reports which noun was being weighed, not whether the
 * thinking was good.
 */
export function extractSelfQuestions(text) {
  const source = String(text ?? '')
  if (!source || hedgeScore(source) < 2) return []
  const keys = new Set()
  for (const match of source.matchAll(QUOTED_RE)) {
    const key = match[1].trim()
    if (key.length >= 2 && key.length <= 40) keys.add(key)
  }
  return [...keys].slice(0, 6)
}

/** Aggregate self-question keys across steps (bounded to 12 entries). */
export function recordSelfQuestions(questions, keys, step) {
  const list = Array.isArray(questions) ? questions : []
  const next = list.map((q) => ({ ...q }))
  for (const key of keys ?? []) {
    const index = next.findIndex((q) => q.key === key)
    if (index < 0) {
      next.push({ key, count: 1, firstStep: step ?? 0, lastStep: step ?? 0 })
      continue
    }
    next[index] = { ...next[index], count: (next[index].count ?? 0) + 1, lastStep: step ?? 0 }
  }
  return next.slice(-12)
}

const WRAPUP_RE = /(?:let me (?:just )?(?:confirm|check|verify) one more|one more (?:check|grep|look|verification)|then (?:i'?ll )?(?:write|give) (?:it |the answer )?up|now i(?:'|\u2019)?ll write|i have enough to (?:write|answer|conclude)|\u518D\u786E\u8BA4\u4E00\u6B21|\u6700\u540E\u518D\u786E\u8BA4|\u8BA9\u6211\u5148\u518D\u786E\u8BA4|\u9A6C\u4E0A\u5199\u7ED3\u8BBA|\u7ACB\u5373\u6536\u53E3|\u5C31\u53EF\u4EE5\u6536\u53E3|\u73B0\u5728\u53EF\u4EE5\u603B\u7ED3)/gi

/** Count announced wrap-ups ("one more check, then I'll write it up"). */
export function countWrapups(text) {
  const matches = String(text ?? '').match(WRAPUP_RE)
  return matches ? matches.length : 0
}
