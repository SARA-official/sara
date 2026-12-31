/**
 * Transport failure → the screen's error state.
 *
 * `normalizeApiError` needs two inputs to name a failure: the body the backend sent and the HTTP
 * status. The chat transport now preserves both on `ChatApiRequestError`, and this module is where
 * they are put back together.
 *
 * The order matters. A backend that named a code owns the answer, so the envelope is read first. A
 * body that named nothing leaves the status as the only statement about the failure, and reading it
 * is what lets a denial render as a denial instead of as a generic fault — "forbidden is not empty"
 * is only enforceable if the denial survives the transport.
 */

import { UNKNOWN_ERROR_CODE, type AppError } from '@sara/contracts'

import { normalizeApiError } from '@/lib/api-error'
import { isRequestTimeout, isTransientReadError } from '@/lib/api/read-retry'
import { ChatApiRequestError } from '@/lib/chat-queries'

/**
 * Codes that mean the reader may not see this, rather than that something went wrong.
 *
 * Closed on purpose: the reason a thread cannot be read is the backend's statement, and a surface
 * that guessed "this looks like a permission problem" from a message would be inferring from
 * content. `HTTP_403` is what `normalizeApiError` produces from a bare 403.
 */
export const FORBIDDEN_ERROR_CODES: readonly string[] = [
  'HTTP_403',
  'FORBIDDEN',
  'ACCESS_DENIED',
  'CHAT_THREAD_ACCESS_DENIED',
  'CHAT_THREAD_FORBIDDEN',
]

/** Normalises anything the chat transport can throw into one `AppError`. */
export function toChatAppError(error: unknown): AppError {
  if (!(error instanceof ChatApiRequestError)) return normalizeApiError(error)

  const fromEnvelope = normalizeApiError(error.payload, error.status)
  if (fromEnvelope.code !== UNKNOWN_ERROR_CODE) return fromEnvelope

  /* The body named no code — a plain `{message}` or nothing at all — so the status is the only
     thing that said anything, and `normalizeApiError` reads it when there is no body to read. */
  return normalizeApiError(null, error.status)
}

/** True when the failure is a permission denial. A denial never renders as an empty screen. */
export function isForbiddenError(error: AppError | null): boolean {
  return Boolean(error && FORBIDDEN_ERROR_CODES.indexOf(error.code) >= 0)
}

const NO_ACCESS_STATUSES: readonly number[] = [401, 403, 404]

/**
 * True when a read got no answer, or a fault, and nothing was said about what the reader may see: what is
 * on screen stays (decided 2026-12-29). Signed out, denied, gone and anything that cannot be told apart
 * from them is false.
 */
export function isUnansweredRead(error: unknown): boolean {
  if (isTransientReadError(error) || isRequestTimeout(error)) return true
  const { status, cause } = (error ?? {}) as { status?: unknown; cause?: unknown }
  if (typeof status === 'number') {
    return NO_ACCESS_STATUSES.indexOf(status) < 0 && !isForbiddenError(toChatAppError(error))
  }
  return cause !== undefined && cause !== null && isUnansweredRead(cause)
}
