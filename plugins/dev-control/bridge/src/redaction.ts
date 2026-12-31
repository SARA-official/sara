const SECRET_KEY = /(?:authorization|cookie|credential|password|private[_-]?key|secret|token)/iu
const SECRET_PATTERNS = [
  /\b(?:Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/giu,
  /\bCookie\s*:\s*[^\r\n]+/giu,
  /\b(?:[A-Z][A-Z0-9_]*(?:API_KEY|AUTH|CREDENTIAL|PASSWORD|PRIVATE_KEY|SECRET|TOKEN)|api[_-]?key|password|secret|token)\s*[=:]\s*[^\s,;]+/giu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu,
] as const
const MARKER = '\n[TRUNCATED]'
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

const stripAnsiAndControls = (value: string): string => {
  let clean = ''
  for (let index = 0; index < value.length; ) {
    const code = value.charCodeAt(index)
    if (code === 0x1b) {
      const introducer = value[index + 1]
      index += 2
      if (introducer === '[') {
        while (index < value.length) {
          const current = value.charCodeAt(index++)
          if (current >= 0x40 && current <= 0x7e) break
        }
      } else if (introducer === ']') {
        while (index < value.length) {
          const current = value.charCodeAt(index++)
          if (current === 0x07) break
          if (current === 0x1b && value[index] === '\\') {
            index += 1
            break
          }
        }
      }
      continue
    }
    if (code <= 0x1f || code === 0x7f) {
      index += 1
      continue
    }
    clean += value[index++]
  }
  return clean
}

export class OutputRedactor {
  private readonly knownSecretPatterns: readonly RegExp[]
  constructor(knownSecrets: readonly string[] = []) {
    this.knownSecretPatterns = [...new Set(knownSecrets)]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length || a.localeCompare(b, 'en'))
      .map((value) => new RegExp(escapeRegExp(value), 'gu'))
  }

  text(value: string, maximumBytes = 64 * 1024): string {
    const markerBytes = Buffer.byteLength(MARKER)
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < markerBytes)
      return maximumBytes > 0 ? '[REDACTED]'.slice(0, maximumBytes) : ''
    let redacted = stripAnsiAndControls(value)
    for (const pattern of SECRET_PATTERNS) redacted = redacted.replace(pattern, '[REDACTED]')
    for (const pattern of this.knownSecretPatterns)
      redacted = redacted.replace(pattern, '[REDACTED]')
    const bytes = Buffer.from(redacted, 'utf8')
    if (bytes.length <= maximumBytes) return redacted
    let end = maximumBytes - markerBytes
    const decoder = new TextDecoder('utf-8', { fatal: true })
    while (end > 0) {
      try {
        return `${decoder.decode(bytes.subarray(0, end))}${MARKER}`
      } catch {
        end -= 1
      }
    }
    return MARKER
  }

  value(input: unknown): unknown {
    const seen = new WeakSet<object>()
    const visit = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        if (seen.has(value)) return '[REDACTION_FAILED]'
        seen.add(value)
        const result = value.map(visit)
        seen.delete(value)
        return result
      }
      if (value !== null && typeof value === 'object') {
        if (seen.has(value)) return '[REDACTION_FAILED]'
        seen.add(value)
        const result = Object.fromEntries(
          Object.entries(value).map(([key, child]) => [
            key,
            SECRET_KEY.test(key) ? '[REDACTED]' : visit(child),
          ])
        )
        seen.delete(value)
        return result
      }
      return typeof value === 'string' ? this.text(value) : value
    }
    try {
      return visit(input)
    } catch {
      return '[REDACTION_FAILED]'
    }
  }
}
