const REDACTED = '[redacted]'

const SENSITIVE_KEY_PATTERN =
  /^(access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?token|api[_-]?key|x[_-]?api[_-]?key|dolapikey|client[_-]?secret|secret|password|bot[_-]?token|webhook[_-]?secret|authorization|cookie|set-cookie)$/i

const SENSITIVE_TEXT_PATTERNS: Array<[RegExp, string]> = [
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, `$1${REDACTED}`],
  [
    /\b(access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?token|api[_-]?key|x[_-]?api[_-]?key|dolapikey|client[_-]?secret|bot[_-]?token|webhook[_-]?secret)\b(["'\s:=]+)([^"',\s}&)]{8,})/gi,
    `$1$2${REDACTED}`,
  ],
  [
    /("?(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?token|api[_-]?key|x[_-]?api[_-]?key|dolapikey|client[_-]?secret|bot[_-]?token|webhook[_-]?secret)"?\s*:\s*")([^"]+)(")/gi,
    `$1${REDACTED}$3`,
  ],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTED],
]

export function redactSensitiveText(value: string): string {
  return SENSITIVE_TEXT_PATTERNS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    value
  )
}

export function redactSensitiveErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return redactSensitiveText(message)
}

/**
 * Redact the persisted JSON wire value without applying diagnostic log depth limits.
 * JSON owns optional-field, array, toJSON and ancestor-cycle semantics; the existing
 * key/text policy still owns every redaction. BigInts retain their decimal encoding.
 */
export function redactSensitiveForPersistence(value: unknown): unknown {
  const errors = new WeakMap<Error, Record<string, unknown>>()
  try {
    const serialized = JSON.stringify(value, (key, nested: unknown) => {
      if (SENSITIVE_KEY_PATTERN.test(key)) return REDACTED
      if (typeof nested === 'string') return redactSensitiveText(nested)
      if (typeof nested === 'bigint') return nested.toString()
      if (nested instanceof Error) {
        let record = errors.get(nested)
        if (!record) {
          record = {
            name: nested.name,
            message: nested.message,
            ...(nested.stack ? { stack: nested.stack } : {}),
            ...Object.fromEntries(Object.entries(nested)),
          }
          errors.set(nested, record)
        }
        return record
      }
      return nested
    })
    return serialized === undefined ? null : JSON.parse(serialized)
  } catch {
    // Native serialization errors can include property names or caller-controlled
    // exception text. Fail explicitly without putting either into diagnostics.
    throw new TypeError('Sensitive persistence payload cannot be represented as JSON.')
  }
}

export function redactSensitiveForLog(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[max-depth]'
  if (value === null || value === undefined) return value

  if (typeof value === 'string') {
    return redactSensitiveText(value)
  }

  if (typeof value !== 'object') {
    return value
  }

  if (value instanceof Error) {
    const errorRecord: Record<string, unknown> = {
      name: value.name,
      message: redactSensitiveText(value.message),
    }

    if (value.stack) {
      errorRecord.stack = redactSensitiveText(value.stack)
    }

    for (const key of Object.keys(value as unknown as Record<string, unknown>)) {
      const nested = (value as unknown as Record<string, unknown>)[key]
      errorRecord[key] = SENSITIVE_KEY_PATTERN.test(key)
        ? REDACTED
        : redactSensitiveForLog(nested, depth + 1)
    }

    return errorRecord
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveForLog(item, depth + 1))
  }

  const output: Record<string, unknown> = {}
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    output[key] = SENSITIVE_KEY_PATTERN.test(key)
      ? REDACTED
      : redactSensitiveForLog(nested, depth + 1)
  }
  return output
}
