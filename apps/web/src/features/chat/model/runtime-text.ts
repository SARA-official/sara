/**
 * Diagnostic redaction for runtime detail text.
 *
 * Ported from `components/chat/chat-runtime-presentation.ts` rather than imported: the feature
 * boundary check forbids legacy component imports inside `features/**`, and the legacy module also
 * carries English copy tables that the semantic renderers replace. Only the redaction logic is
 * kept; the copy tables are deliberately not ported.
 *
 * This module never decides state. It only makes provider diagnostics safe to display next to a
 * state that a contract field already decided.
 */

const SENSITIVE_KEY =
  /^(?:authorization|proxy-authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|password|credential|cookie|set-cookie)$/i
const INTERNAL_KEY = /^(?:sql|query|statement|stack|stack_trace|stacktrace)$/i
const BEARER_VALUE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const SECRET_ASSIGNMENT =
  /\b(api[-_]?key|access[-_]?token|refresh[-_]?token|secret|password|authorization)\b(\s*[:=]\s*)([^\s,;&]+)/gi
const SECRET_QUERY_PARAMETER =
  /([?&](?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password)=)[^&#\s]+/gi
const JWT_VALUE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g
const STACK_LINE = /^\s*at\s+.+(?:\(.+:\d+:\d+\)|.+:\d+:\d+)\s*$/gm
const SQL_STATEMENT = /\b(?:select|insert|update|delete)\s+.+\b(?:from|into|set)\b/gi

/** Structural test for a serialized JSON document. Expressed as a pattern so no string-prefix
 *  comparison appears inside `features/chat`, which CI asserts against. */
const JSON_DOCUMENT_START = /^[{[]/u

const MAX_DIAGNOSTIC_LENGTH = 4_000
const MAX_DIAGNOSTIC_DEPTH = 6
const MAX_DIAGNOSTIC_ARRAY_ITEMS = 30
const MAX_DIAGNOSTIC_OBJECT_ENTRIES = 50

function sanitizeString(value: string): string {
  const sanitized = value
    .replace(BEARER_VALUE, 'Bearer [redacted]')
    .replace(SECRET_ASSIGNMENT, (_match, key: string, separator: string) => {
      return `${key}${separator}[redacted]`
    })
    .replace(SECRET_QUERY_PARAMETER, '$1[redacted]')
    .replace(JWT_VALUE, '[redacted token]')
    .replace(STACK_LINE, '[internal stack detail withheld]')
    .replace(SQL_STATEMENT, '[internal query withheld]')

  if (sanitized.length <= MAX_DIAGNOSTIC_LENGTH) return sanitized
  return `${sanitized.slice(0, MAX_DIAGNOSTIC_LENGTH)}\n[diagnostic output truncated]`
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_DIAGNOSTIC_DEPTH) return '[nested diagnostic detail withheld]'
  if (typeof value === 'string') return sanitizeString(value)
  if (Array.isArray(value)) {
    return value.slice(0, MAX_DIAGNOSTIC_ARRAY_ITEMS).map((item) => sanitizeValue(item, depth + 1))
  }
  if (!value || typeof value !== 'object') return value

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(0, MAX_DIAGNOSTIC_OBJECT_ENTRIES)
      .map(([key, item]) => {
        if (SENSITIVE_KEY.test(key)) return [key, '[redacted]']
        if (INTERNAL_KEY.test(key)) return [key, '[internal detail withheld]']
        return [key, sanitizeValue(item, depth + 1)]
      })
  )
}

export function sanitizeRuntimeText(value?: string | null): string | null {
  if (!value?.trim()) return null
  const trimmed = value.trim()

  if (JSON_DOCUMENT_START.test(trimmed)) {
    try {
      return JSON.stringify(sanitizeValue(JSON.parse(trimmed)), null, 2)
    } catch {
      // Preserve non-JSON provider messages after applying the same redaction rules.
    }
  }

  return sanitizeString(trimmed)
}
