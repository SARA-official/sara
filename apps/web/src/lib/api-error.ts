import {
  UNKNOWN_ERROR_CODE,
  errorMessageKey,
  isApiErrorEnvelope,
  type ApiErrorParam,
  type AppError,
} from '@sara/contracts/src/api-error'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeParams(value: unknown): Record<string, ApiErrorParam> {
  if (!isRecord(value)) return {}

  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, ApiErrorParam] =>
        entry[1] === null ||
        typeof entry[1] === 'string' ||
        typeof entry[1] === 'number' ||
        typeof entry[1] === 'boolean'
    )
  )
}

function toAppError(input: {
  code: string
  diagnosticMessage: string
  field?: unknown
  params?: unknown
  retryable: boolean
  traceId?: unknown
}): AppError {
  return {
    code: input.code,
    messageKey: errorMessageKey(input.code),
    params: normalizeParams(input.params),
    ...(typeof input.field === 'string' ? { field: input.field } : {}),
    retryable: input.retryable,
    ...(typeof input.traceId === 'string' ? { traceId: input.traceId } : {}),
    diagnosticMessage: input.diagnosticMessage,
  }
}

export function normalizeApiError(payload: unknown, httpStatus?: number): AppError {
  if (isApiErrorEnvelope(payload)) {
    return toAppError({
      code: payload.error.code,
      diagnosticMessage: payload.error.message,
      field: payload.error.field,
      params: payload.error.params,
      retryable: payload.error.retryable,
      traceId: payload.trace_id,
    })
  }

  if (isRecord(payload) && isRecord(payload.error) && typeof payload.error.message === 'string') {
    const code = typeof payload.error.code === 'string' ? payload.error.code : UNKNOWN_ERROR_CODE
    return toAppError({
      code,
      diagnosticMessage: payload.error.message,
      retryable: false,
      traceId: payload.trace_id,
    })
  }

  if (isRecord(payload) && typeof payload.error === 'string') {
    const code = typeof payload.code === 'string' ? payload.code : UNKNOWN_ERROR_CODE
    return toAppError({
      code,
      diagnosticMessage: payload.error,
      retryable: false,
      traceId: payload.trace_id,
    })
  }

  if (isRecord(payload) && typeof payload.message === 'string') {
    return toAppError({
      code: UNKNOWN_ERROR_CODE,
      diagnosticMessage: payload.message,
      retryable: false,
      traceId: payload.trace_id,
    })
  }

  const hasHttpStatus =
    typeof httpStatus === 'number' &&
    Number.isInteger(httpStatus) &&
    httpStatus >= 100 &&
    httpStatus <= 599
  const code = hasHttpStatus ? `HTTP_${httpStatus}` : UNKNOWN_ERROR_CODE
  return toAppError({
    code,
    diagnosticMessage: hasHttpStatus
      ? `HTTP request failed with status ${httpStatus}.`
      : 'The request failed.',
    retryable: typeof httpStatus === 'number' && httpStatus >= 500,
  })
}

/** Compatibility export for existing callers that still throw display-oriented `Error` objects. */
export function extractApiErrorMessage(
  payload: unknown,
  fallback: string = 'The request failed.'
): string {
  if (!isRecord(payload)) return fallback
  if (typeof payload.message === 'string' && payload.message.trim()) return payload.message
  if (typeof payload.error === 'string' && payload.error.trim()) return payload.error
  if (
    isRecord(payload.error) &&
    typeof payload.error.message === 'string' &&
    payload.error.message.trim()
  ) {
    return payload.error.message
  }
  return fallback
}
