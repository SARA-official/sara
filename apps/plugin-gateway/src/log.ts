export type LogLevel = 'info' | 'warn' | 'error'

export type LogFields = Readonly<Record<string, string | number | boolean | null>>

export interface GatewayLogger {
  log(level: LogLevel, event: string, fields?: LogFields): void
}

const BEARER = /\bbearer\s+[^\s"',;]+/giu
const TOKEN_ASSIGNMENT = /\b(session_token|token|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;&]+/giu

/**
 * Redact anything shaped like a credential. The gateway never passes a header value or a request
 * body to the logger in the first place; this is the second line, not the first.
 */
export const redact = (value: string): string =>
  value.replace(BEARER, 'Bearer [redacted]').replace(TOKEN_ASSIGNMENT, '$1$2[redacted]')

/** Structured JSON-lines logger. Only primitive fields are accepted, so no object can smuggle a header map in. */
export const createJsonLogger = (write: (line: string) => void): GatewayLogger => ({
  log(level, event, fields = {}) {
    const record: Record<string, string | number | boolean | null> = {
      ts: new Date().toISOString(),
      level,
      service: 'plugin-gateway',
      event: redact(event),
    }
    for (const [key, value] of Object.entries(fields)) {
      record[key] = typeof value === 'string' ? redact(value) : value
    }
    write(`${JSON.stringify(record)}\n`)
  },
})
