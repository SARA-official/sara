import { ZodError } from 'zod'

/** Raised by the data owner only after identifying one canonical source row. */
export class SemanticSourceDataError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'SemanticSourceDataError' }
}

export class SemanticSourceInfrastructureError extends Error {
  readonly code = 'SOURCE_INFRASTRUCTURE_UNAVAILABLE'
  constructor() { super('SOURCE_INFRASTRUCTURE_UNAVAILABLE'); this.name = 'SemanticSourceInfrastructureError' }
}

/** Structured PostgreSQL/transport causes only; never classify prose or provider messages. */
export function semanticSourceInfrastructureCode(error: unknown): string | null {
  if (error instanceof SemanticSourceInfrastructureError) return error.code
  const seen = new Set<unknown>()
  for (let value = error; value && typeof value === 'object' && !seen.has(value);) {
    seen.add(value)
    const item = value as { code?: unknown; cause?: unknown; originalError?: unknown }
    const code = item.code
    if (typeof code === 'string' && (
      /^(08|53|58)[0-9A-Z]{3}$/.test(code) ||
      ['40001', '40P01', '55P03', '57014', '57P01', '57P02', '57P03',
        'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE'].includes(code)
    )) return code
    value = item.cause ?? item.originalError
  }
  return null
}

export function semanticSourceDataCode(error: unknown): string | null {
  if (semanticSourceInfrastructureCode(error)) return null
  if (error instanceof SemanticSourceDataError) return error.code
  if (error instanceof ZodError) return 'SOURCE_CANONICAL_VALUE_INVALID'
  return null
}
