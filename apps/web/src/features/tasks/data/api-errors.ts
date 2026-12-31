/**
 * Transport failure → the screen's error state.
 *
 * `normalizeApiError` needs two inputs to name a failure: the body the backend sent and the HTTP
 * status. `TaskApiRequestError` preserves both, and this module is where they are put back
 * together.
 *
 * The order matters. A backend that named a code owns the answer, so the envelope is read first. A
 * body that named nothing leaves the status as the only statement about the failure, and reading it
 * is what lets a denial render as a denial instead of as a generic fault — "forbidden is not empty"
 * is only enforceable if the denial survives the transport.
 */

import { UNKNOWN_ERROR_CODE, errorMessageKey, type AppError } from '@sara/contracts/src/api-error'

import { hasErrorMessage } from '@/i18n/error-codes'
import { normalizeApiError } from '@/lib/api-error'
import { TaskApiRequestError } from '@/lib/api/tasks'

/**
 * Codes that mean the reader may not see this, rather than that something went wrong.
 *
 * Closed on purpose: why a task list cannot be read is the backend's statement, and a surface that
 * guessed "this looks like a permission problem" from a message would be inferring from content.
 * `HTTP_403` is what `normalizeApiError` produces from a bare 403.
 */
export const FORBIDDEN_ERROR_CODES: readonly string[] = [
  'HTTP_403',
  'FORBIDDEN',
  'ACCESS_DENIED',
  'TASK_FORBIDDEN',
  'TASK_ACCESS_DENIED',
]

/** What is said when the backend named a code nobody wrote a sentence for. */
export const FALLBACK_ERROR_MESSAGE_KEY = 'errors.UNKNOWN'

/**
 * A code's message key, or the generic one when the catalogue has no sentence for it.
 *
 * `normalizeApiError` derives `HTTP_<status>` from a bare status, and the backend is free to name a
 * code of its own — `FST_ERR_CTP_EMPTY_JSON_BODY` is one Fastify really sends. Neither is
 * guaranteed to be in the catalogue, and next-intl renders a key it cannot resolve as the key: a
 * reader whose delete failed was shown the literal `errors.HTTP_502`. A missing sentence is a gap
 * in the catalogue, not something to put on screen, so the reader gets the generic one and the
 * backend's own wording stays in `diagnosticMessage` where the logs can have it.
 */
export function taskErrorMessageKey(code: string): string {
  return hasErrorMessage(code) ? errorMessageKey(code) : FALLBACK_ERROR_MESSAGE_KEY
}

/** Normalises anything the tasks transport can throw into one `AppError`. */
export function toTaskAppError(error: unknown): AppError {
  if (error instanceof TypeError) {
    const code = 'TASK_REQUEST_FAILED'
    return {
      code,
      messageKey: taskErrorMessageKey(code),
      params: {},
      retryable: true,
      diagnosticMessage: error.message || 'The task request did not reach the server.',
    }
  }
  if (!(error instanceof TaskApiRequestError))
    return withRenderableMessageKey(normalizeApiError(error))

  const fromEnvelope = normalizeApiError(error.payload, error.status)
  if (fromEnvelope.code !== UNKNOWN_ERROR_CODE) return withRenderableMessageKey(fromEnvelope)

  /* The body named no code — a plain `{message}` or nothing at all — so the status is the only
     thing that said anything, and `normalizeApiError` reads it when there is no body to read. */
  return withRenderableMessageKey(normalizeApiError(null, error.status))
}

/** The same error, with a key the catalogue can answer. The code itself is left alone. */
function withRenderableMessageKey(error: AppError): AppError {
  return { ...error, messageKey: taskErrorMessageKey(error.code) }
}

/** True when the failure is a permission denial. A denial never renders as an empty screen. */
export function isForbiddenError(error: AppError | null): boolean {
  return Boolean(error && FORBIDDEN_ERROR_CODES.indexOf(error.code) >= 0)
}
