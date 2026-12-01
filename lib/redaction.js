/**
 * M5 — credential / secret redaction for tool arguments and results.
 *
 * Two jobs:
 *   1. detect high-risk argument content (inline DB passwords, secret env vars)
 *      and feed a monotonic ToolGuard so the call is DENIED before dispatch;
 *   2. scrub any result text that still echoes a credential pattern.
 *
 * Detection is deliberately conservative: it targets the concrete patterns that
 * showed up in the source chain (inline --password=..., -p<secret> on mysql/ssh
 * commands, and assignments to *_PASSWORD / *_TOKEN / *_SECRET env vars).
 */

const SECRET_ASSIGN = /(?:^|[\s;&|])(?:export\s+)?([A-Z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY|ACCESS_KEY)[A-Z0-9_]*)\s*=\s*["']?([^\s"'`;&|]+)/gi
const CLI_PASSWORD = /(?:^|\s)(?:-p|--password(?:=|\s+)|--pwd(?:=|\s+))([^\s"'`;&|]+)/gi
const URI_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/[^\s:/@"'<>]+):([^\s/@"'<>]+)@/gi

// Only command-execution tools can act on an inline credential. Guarding reads
// as well would wrongly deny opening a source file that merely contains the
// word PASSWORD=... (a common case in config files).
const DEFAULT_COMMAND_TOOLS = ['bash', 'shell', 'exec', 'execute', 'run', 'run_script', 'terminal', 'cmd', 'powershell']

function isCommandTool(name, config) {
  const tools = config.credentialGuardTools ?? DEFAULT_COMMAND_TOOLS
  const lower = String(name ?? '').toLowerCase()
  return tools.some((tool) => {
    const t = String(tool).toLowerCase()
    return lower === t || lower.startsWith(t + ':') || lower.endsWith('/' + t)
  })
}

/** -p 8080 is a port, not a password; skip short purely numeric values. */
function looksLikePassword(value) {
  const text = String(value ?? '')
  return !(text.length <= 5 && /^\d+$/.test(text))
}

/** Build the strings we will inspect from an unknown arguments object. */
function argumentStrings(args) {
  const out = []
  const seen = new WeakSet()
  const walk = (value, depth) => {
    if (depth > 6 || value == null) return
    if (typeof value === 'string') {
      out.push(value)
      return
    }
    if (typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1)
      return
    }
    for (const [key, item] of Object.entries(value)) {
      out.push(String(key))
      walk(item, depth + 1)
    }
  }
  walk(args, 0)
  return out
}

/** Result of inspecting one execution's arguments. */
export function inspectArguments(args) {
  const findings = []
  const strings = argumentStrings(args)
  for (const text of strings) {
    for (const match of text.matchAll(SECRET_ASSIGN)) {
      findings.push({ kind: 'secret-env-assignment', name: match[1], value: match[2] })
    }
    for (const match of text.matchAll(CLI_PASSWORD)) {
      if (looksLikePassword(match[1])) {
        findings.push({ kind: 'cli-password-flag', value: match[1] })
      }
    }
    for (const match of text.matchAll(URI_CREDENTIALS)) {
      findings.push({ kind: 'uri-credentials', value: match[2] })
    }
  }
  return findings
}

/**
 * Monotonic ToolGuard — denies the whole call when a credential-looking payload
 * is about to be dispatched. Returns undefined to allow, or a denial object.
 */
export function credentialGuard(config) {
  return (execution) => {
    if (!config.blockInlineCredentials) return undefined
    if (!isCommandTool(execution.name, config)) return undefined
    const findings = inspectArguments(execution.arguments)
    if (findings.length === 0) return undefined
    // Keep the refusal specific to the CATEGORY without ever echoing the secret
    // value — the denial reason is rendered into the model context and logs.
    const kinds = [...new Set(findings.map((finding) => finding.kind))]
    const labels = findings
      .slice(0, 3)
      .map((finding) => (finding.kind === 'secret-env-assignment' ? finding.name : finding.kind))
    return {
      reason:
        `agent-optimizer blocked a tool call containing credential-looking content (${kinds.join(', ')}). ` +
        `Use a secret store / environment variable reference instead of inline credentials. ` +
        `Detected: ${labels.join(', ')} (value withheld).`,
      info: { source: 'agent-optimizer/credential-guard' },
    }
  }
}

/** Scrub credential-looking content from a tool result's text blocks. */
export function redactContent(content, config) {
  if (!config.redactResultCredentials || !Array.isArray(content)) return content
  return content.map((block) => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return block
    let text = block.text
    text = text.replace(SECRET_ASSIGN, (_all, name, _value) => `${name}=[REDACTED]`)
    text = text.replace(CLI_PASSWORD, (_all, _value) => ` [REDACTED]`)
    text = text.replace(URI_CREDENTIALS, (_all, scheme, user, _password) => `${scheme}://${user}:[REDACTED]@`)
    return text === block.text ? block : { ...block, text }
  })
}
