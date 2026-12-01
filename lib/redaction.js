/**
 * M5 — credential / secret detection with TYPE CLASSIFICATION.
 *
 * Correctness principle: distinguish a literal secret (hard-deny) from a
 * variable reference (no false positive) from a variable-expanded CLI flag
 * (-p"$DB_PASSWORD" — argv exposure risk, deny by policy). Detection is
 * deliberately scoped to command-execution tools so reading a source file that
 * merely contains "PASSWORD=" is not denied.
 *
 * M5 is call-time interception + model-visible redaction ONLY. It cannot clean
 * shell history, process argv, or logs written by other tools/plugins.
 */

// env assignment / PowerShell env assignment — the value capture is classified below
const SECRET_ASSIGN = /(?:^|[\s;&|])(?:export\s+)?([A-Z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY|ACCESS_KEY)[A-Z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`;&|]+))/gi
const PS_ENV_ASSIGN = /\$env:([A-Z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY|ACCESS_KEY)[A-Z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`;&|]+))/gi
// standalone CLI password flags: -pVALUE, -p VALUE, --password=VALUE, --password VALUE, -p"$VAR"
const CLI_PASSWORD = /(?:^|\s)(?:-p|--password|--pwd)(?:=|\s+)?(?:"([^"]*)"|'([^']*)'|([^\s"'`;&|\-][^\s"'`;&|]*))/gi
// URI credentials
const URI_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/[^\s:/@"'<>]+):([^\s/@"'<>]+)@/gi

const VARIABLE_REF = /^\$[\w{}]+$/

const DEFAULT_COMMAND_TOOLS = ['bash', 'shell', 'exec', 'execute', 'run', 'run_script', 'terminal', 'cmd', 'powershell']

function isCommandTool(name, config) {
  const tools = config.credentialGuardTools ?? DEFAULT_COMMAND_TOOLS
  const lower = String(name ?? '').toLowerCase()
  return tools.some((tool) => {
    const t = String(tool).toLowerCase()
    return lower === t || lower.startsWith(t + ':') || lower.endsWith('/' + t)
  })
}

function looksLikePassword(value) {
  const text = String(value ?? '')
  return text.length > 0 && !(text.length <= 5 && /^\d+$/.test(text))
}

function argumentStrings(args) {
  const out = []
  const seen = new WeakSet()
  const walk = (value, depth) => {
    if (depth > 6 || value == null) return
    if (typeof value === 'string') { out.push(value); return }
    if (typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return }
    for (const [key, item] of Object.entries(value)) { out.push(String(key)); walk(item, depth + 1) }
  }
  walk(args, 0)
  return out
}

/** Classify a captured value: literal secret / variable reference / empty. */
function classifyValue(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return 'none'
  if (VARIABLE_REF.test(value) || /\$\{?[\w]+\}?/.test(value)) return 'variable'
  return 'literal'
}

/**
 * Inspect arguments. Findings carry kind + a `risk` classification:
 *   literal-secret, variable-expanded-cli, uri-credentials (hard deny)
 *   variable-ref (informational only — NEVER a literal finding)
 */
export function inspectArguments(args) {
  const findings = []
  const strings = argumentStrings(args)
  for (const text of strings) {
    for (const match of text.matchAll(SECRET_ASSIGN)) {
      const name = match[1]
      const raw = match[2] ?? match[3] ?? match[4] ?? ''
      const cls = classifyValue(raw)
      if (cls === 'literal') findings.push({ kind: 'secret-env-assignment', risk: 'literal-secret', name })
      else if (cls === 'variable') findings.push({ kind: 'secret-env-assignment', risk: 'variable-ref', name })
    }
    for (const match of text.matchAll(PS_ENV_ASSIGN)) {
      const name = match[1]
      const raw = match[2] ?? match[3] ?? match[4] ?? ''
      const cls = classifyValue(raw)
      if (cls === 'literal') findings.push({ kind: 'powershell-env-assignment', risk: 'literal-secret', name })
      else if (cls === 'variable') findings.push({ kind: 'powershell-env-assignment', risk: 'variable-ref', name })
    }
    for (const match of text.matchAll(CLI_PASSWORD)) {
      const raw = match[1] ?? match[2] ?? match[3] ?? ''
      const cls = classifyValue(raw)
      if (cls === 'variable') {
        findings.push({ kind: 'cli-password-flag', risk: 'variable-expanded-cli' })
      } else if (cls === 'literal' && looksLikePassword(raw)) {
        findings.push({ kind: 'cli-password-flag', risk: 'literal-secret' })
      }
    }
    for (const match of text.matchAll(URI_CREDENTIALS)) {
      findings.push({ kind: 'uri-credentials', risk: 'uri-credentials', name: match[1] })
    }
  }
  return findings
}

/** Hard-deny findings only; variable refs never reach this list. */
function blockingFindings(findings) {
  return findings.filter((f) => f.risk !== 'variable-ref')
}

/** Monotonic ToolGuard — denies the whole call before dispatch. */
export function credentialGuard(config) {
  return (execution) => {
    if (!config.blockInlineCredentials) return undefined
    if (!isCommandTool(execution.name, config)) return undefined
    const findings = blockingFindings(inspectArguments(execution.arguments))
    if (findings.length === 0) return undefined
    const kinds = [...new Set(findings.map((f) => f.kind))]
    const risks = [...new Set(findings.map((f) => f.risk))]
    const labels = [...new Set(findings.slice(0, 3).map((f) => f.name || f.kind))]
    const hasExpanded = risks.includes('variable-expanded-cli')
    const advice = hasExpanded
      ? 'Variable-expanded CLI flags expose the secret in process argv; use a client credential file, login config, SSH agent, or a secret store instead.'
      : 'Use a client credential file, login config, SSH agent, or a secret store instead of inline credentials.'
    return {
      reason:
        `driftguard blocked a tool call containing credential-looking content (${kinds.join(', ')}). ` +
        `${advice} Detected: ${labels.join(', ')} (value withheld).`,
      info: { source: 'driftguard/credential-guard' },
    }
  }
}

/** Scrub credential-looking content from a tool result's text blocks. */
export function redactContent(content, config) {
  if (!config.redactResultCredentials || !Array.isArray(content)) return content
  return content.map((block) => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return block
    let text = block.text
    text = text.replace(SECRET_ASSIGN, (_all, name) => `${name}=[REDACTED]`)
    text = text.replace(PS_ENV_ASSIGN, (_all, name) => `$env:${name}=[REDACTED]`)
    text = text.replace(CLI_PASSWORD, (_all, a, b, c) => ` [REDACTED${a || b || c ? '' : ''}]`)
    text = text.replace(URI_CREDENTIALS, (_all, scheme, user) => `${scheme}://${user}:[REDACTED]@`)
    return text === block.text ? block : { ...block, text }
  })
}
