export type ApiErrorParam = string | number | boolean | null

/**
 * Stable, language-neutral error identifier using the `DOMAIN_REASON` convention. Domain owners
 * add codes to their documented registries without changing or translating existing values.
 */
export type ErrorCode = string

export const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9]*(?:_[A-Z][A-Z0-9]*)+$/u

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && ERROR_CODE_PATTERN.test(value)
}

export interface ApiErrorEnvelope {
  error: {
    code: ErrorCode
    message: string
    field?: string
    params?: Record<string, ApiErrorParam>
    retryable: boolean
  }
  trace_id?: string
}

export interface AppError {
  code: ErrorCode
  messageKey: string
  params: Record<string, ApiErrorParam>
  field?: string
  retryable: boolean
  traceId?: string
  /** English backend detail for logs and support tooling; never render as primary UI copy. */
  diagnosticMessage: string
}

export const UNKNOWN_ERROR_CODE: ErrorCode = 'UNKNOWN_ERROR'

export function errorMessageKey(code: ErrorCode): string {
  return `errors.${code}`
}

export function isApiErrorEnvelope(value: unknown): value is ApiErrorEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false

  const error = (value as Record<string, unknown>).error
  if (!error || typeof error !== 'object' || Array.isArray(error)) return false

  const record = error as Record<string, unknown>
  return (
    typeof record.code === 'string' &&
    typeof record.message === 'string' &&
    typeof record.retryable === 'boolean'
  )
}

/** 403: the step belongs to the user himself. The session is a guest without the right for it, or nobody is present. */
export const OWN_STEP_REFUSED = 'OWN_STEP_REFUSED'
/** 401: the session of a guest is over, or his access was switched off. */
export const GUEST_SESSION_OVER = 'GUEST_SESSION_OVER'
