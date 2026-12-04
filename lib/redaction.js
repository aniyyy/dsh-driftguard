/**
 * M5 - credential / secret detection with TYPE CLASSIFICATION.
 *
 * v2 fix (reproduced on the plugin's own source): the v1 SECRET_ASSIGN pattern
 * ran with the `i` flag over `KEY=value` with no shape check on the VALUE, so
 * ordinary code such as `const token = stripQuotes(x)` and even
 * `const SECRET_ASSIGN = /.../ ` matched and the tool result was rewritten to
 * `[REDACTED]`. Reading a source file through a tool therefore silently
 * destroyed the text the model needed. A detector that mangles code is worse
 * than no detector, so value shape is now part of the match.
 *
 * Correctness principle: distinguish a literal secret (hard-deny) from a
 * variable reference (no false positive) from a variable-expanded CLI flag
 * (-p"$DB_PASSWORD" - argv exposure risk, deny by policy). Detection is
 * scoped to command-execution tools so reading a source file that merely
 * mentions PASSWORD= is not denied.
 *
 * M5 is call-time interception + model-visible redaction ONLY. It cannot clean
 * shell history, process argv, or logs written by other tools/plugins.
 */

// KEY=value / KEY: value for env-style, properties-style and YAML-style keys.
// The key may be dotted (spring.datasource.password) or bare (password:).
const SECRET_KEY = 'password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization'
const SECRET_ASSIGN = new RegExp(
  '(?:^|[\\s;&|,{])' +
  '(?:export\\s+)?(?:const\\s+|let\\s+|var\\s+)?' +
  '([A-Za-z0-9_.\\-]*(?:' + SECRET_KEY + ')[A-Za-z0-9_.\\-]*)' +
  '\\s*[:=]\\s*' +
  '(?:\"([^\"]*)\"|\'([^\']*)\'|([^\\s\"\'`;&|,]+))',
  'gi',
)

// PowerShell environment assignment.
const PS_ENV_ASSIGN = /\$env:([A-Za-z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY|ACCESS_KEY)[A-Za-z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`;&|]+))/gi

// Standalone CLI password flags: -p X / -pX / --password X / --password=X / --pwd X
// Standalone CLI password flags.
//
// The short `-p` flag is the single most over-matched token in a shell:
// `mkdir -p dir`, `cp -p a b`, `docker run -p 8080:80` and `tar -cpvf` all
// carry it and none of them is a credential. Treating them as one made the
// guard DENY ordinary commands, which is worse than missing a secret.
//
// Rules, matching how the real clients behave:
//   - `-p` is a password flag only when the value is ATTACHED (`mysql -pSecret`),
//     which is also the only form mysql documents.
//   - `-p value` with a space is a password flag only for clients that
//     actually take one (mysql/psql/sshpass/redis-cli/...).
//   - `--password` / `--pwd` are unambiguous in either form.
const CLI_PASSWORD_ATTACHED = /(?:^|\s)-p(?:"([^"]*)"|'([^']*)'|([^\s"'`;&|=][^\s"'`;&|]*))/gi
const CLI_PASSWORD_LONG = /(?:^|\s)(?:--password|--pwd)(?:=|\s+)?(?:"([^"]*)"|'([^']*)'|([^\s"'`;&|\-][^\s"'`;&|]*))/gi
const CLI_PASSWORD_SPACED = /(?:^|\s)-p\s+(?:"([^"]*)"|'([^']*)'|([^\s"'`;&|\-][^\s"'`;&|]*))/gi
const CREDENTIAL_CLIENT = /(?:^|[\s/])(?:mysql|mysqldump|mysqladmin|mariadb|psql|pg_dump|sqlplus|sqlcmd|mongosh|mongo|redis-cli|sshpass|smbclient|ldapsearch)(?:\s|$)/i

/** Every CLI password match in `text`, honouring the rules above. */
function* cliPasswordMatches(text) {
  for (const m of text.matchAll(CLI_PASSWORD_LONG)) yield m
  for (const m of text.matchAll(CLI_PASSWORD_ATTACHED)) yield m
  if (CREDENTIAL_CLIENT.test(text)) {
    for (const m of text.matchAll(CLI_PASSWORD_SPACED)) yield m
  }
}

// URI userinfo: scheme://user:pass@host
const URI_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/[^\s:/@"'<>]+):([^\s/@"'<>]+)@/gi

// JDBC / connection-string query parameters: ?user=root&password=secret
const URI_QUERY_SECRET = new RegExp(
  '([?&](?:' + SECRET_KEY + ')=)([^&\\s\"\']+)',
  'gi',
)

const VARIABLE_REF = /^\$[\w{}]+$/

const DEFAULT_COMMAND_TOOLS = ['bash', 'shell', 'exec', 'execute', 'run', 'run_script', 'terminal', 'cmd', 'powershell']

export function isCommandTool(name, config) {
  const tools = config?.credentialGuardTools ?? DEFAULT_COMMAND_TOOLS
  const lower = String(name ?? '').toLowerCase()
  return tools.some((tool) => {
    const t = String(tool).toLowerCase()
    return lower === t || lower.startsWith(t + ':') || lower.endsWith('/' + t)
  })
}

export function looksLikePassword(value) {
  const text = String(value ?? '')
  return text.length > 0 && !(text.length <= 5 && /^\d+$/.test(text))
}

/**
 * A value only counts as a literal secret when it has the shape of one.
 * Rejects regex literals, expressions, member access, template syntax and
 * anything that looks like source code - that is exactly what the v1 pattern
 * ate when it rewrote `const token = stripQuotes(search[1])`.
 */
export function looksLikeLiteralSecret(value) {
  const text = String(value ?? '').trim()
  if (text.length < 4 || text.length > 200) return false
  if (/[(\[\]{}$<>`]/.test(text)) return false
  if (/^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\(/.test(text)) return false
  if (/^\/[^/]*\/[gimsuy]*$/.test(text)) return false
  if (/^(?:true|false|null|undefined|nil)$/i.test(text)) return false
  return true
}

export function argumentStrings(args) {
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
export function classifyValue(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return 'none'
  if (VARIABLE_REF.test(value) || /^\$\{?[\w:.-]+\}?$/.test(value)) return 'variable'
  if (!looksLikeLiteralSecret(value)) return 'none'
  return 'literal'
}

/**
 * Inspect arguments. Findings carry kind + a `risk` classification:
 *   literal-secret, variable-expanded-cli, uri-credentials (hard deny)
 *   variable-ref (informational only - NEVER a literal finding)
 */
export function inspectArguments(args) {
  const findings = []
  const strings = argumentStrings(args)
  for (const text of strings) {
    for (const match of text.matchAll(SECRET_ASSIGN)) {
      const name = match[1]
      const raw = match[2] ?? match[3] ?? match[4] ?? ''
      const cls = classifyValue(raw)
      if (cls === 'literal') findings.push({ kind: 'secret-assignment', risk: 'literal-secret', name })
      else if (cls === 'variable') findings.push({ kind: 'secret-assignment', risk: 'variable-ref', name })
    }
    for (const match of text.matchAll(PS_ENV_ASSIGN)) {
      const name = match[1]
      const raw = match[2] ?? match[3] ?? match[4] ?? ''
      const cls = classifyValue(raw)
      if (cls === 'literal') findings.push({ kind: 'powershell-env-assignment', risk: 'literal-secret', name })
      else if (cls === 'variable') findings.push({ kind: 'powershell-env-assignment', risk: 'variable-ref', name })
    }
    for (const match of cliPasswordMatches(text)) {
      const raw = match[1] ?? match[2] ?? match[3] ?? ''
      const cls = classifyValue(raw)
      if (cls === 'variable') {
        findings.push({ kind: 'cli-password-flag', risk: 'variable-expanded-cli' })
      } else if (cls === 'literal' && looksLikePassword(raw)) {
        findings.push({ kind: 'cli-password-flag', risk: 'literal-secret' })
      }
    }
    for (const match of text.matchAll(URI_CREDENTIALS)) {
      if (!looksLikeLiteralSecret(match[2])) continue
      findings.push({ kind: 'uri-credentials', risk: 'uri-credentials', name: match[1] })
    }
    for (const match of text.matchAll(URI_QUERY_SECRET)) {
      if (!looksLikeLiteralSecret(match[2])) continue
      findings.push({ kind: 'uri-query-credentials', risk: 'literal-secret', name: match[1] })
    }
  }
  return findings
}

/** Hard-deny findings only; variable refs never reach this list. */
export function blockingFindings(findings) {
  return findings.filter((f) => f.risk !== 'variable-ref')
}

/** Monotonic ToolGuard - denies the whole call before dispatch. */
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
        'driftguard blocked a tool call containing credential-looking content (' + kinds.join(', ') + '). ' +
        advice + ' Detected: ' + labels.join(', ') + ' (value withheld).',
      info: { source: 'driftguard/credential-guard' },
    }
  }
}

/** Replace secret VALUES in one string, leaving the key readable. */
export function redactText(text) {
  const source = String(text ?? '')
  if (!source) return source
  let out = source
  out = out.replace(SECRET_ASSIGN, (full, key, dq, sq, bare) => {
    const value = dq ?? sq ?? bare ?? ''
    if (classifyValue(value) !== 'literal') return full
    const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : ''
    return full.replace(value, '[REDACTED]')
  })
  out = out.replace(PS_ENV_ASSIGN, (full, key, dq, sq, bare) => {
    const value = dq ?? sq ?? bare ?? ''
    if (classifyValue(value) !== 'literal') return full
    return full.replace(value, '[REDACTED]')
  })
  for (const pattern of [CLI_PASSWORD_LONG, CLI_PASSWORD_ATTACHED]) {
    out = out.replace(pattern, (full, dq, sq, bare) => {
      const value = dq ?? sq ?? bare ?? ''
      if (!looksLikeLiteralSecret(value) || !looksLikePassword(value)) return full
      return full.replace(value, '[REDACTED]')
    })
  }
  if (CREDENTIAL_CLIENT.test(out)) {
    out = out.replace(CLI_PASSWORD_SPACED, (full, dq, sq, bare) => {
      const value = dq ?? sq ?? bare ?? ''
      if (!looksLikeLiteralSecret(value) || !looksLikePassword(value)) return full
      return full.replace(value, '[REDACTED]')
    })
  }
  out = out.replace(URI_CREDENTIALS, (full, user, pass) => {
    if (!looksLikeLiteralSecret(pass)) return full
    return full.replace(':' + pass + '@', ':[REDACTED]@')
  })
  out = out.replace(URI_QUERY_SECRET, (full, prefix, value) => {
    if (!looksLikeLiteralSecret(value)) return full
    return prefix + '[REDACTED]'
  })
  return out
}

/** Scrub credential-looking content from a tool result's text blocks. */
export function redactContent(content, config) {
  if (!config?.redactResultCredentials || !Array.isArray(content)) return content
  return content.map((block) => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return block
    const text = redactText(block.text)
    if (text === block.text) return block
    return { ...block, text }
  })
}
