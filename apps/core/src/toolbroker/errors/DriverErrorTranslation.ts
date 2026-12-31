import type { ToolBrokerErrorCode } from './ToolBrokerError'

/**
 * Turns a raw database driver failure into a sentence a colleague would say.
 *
 * The classification already exists at the boundary — a pg error carries its SQLSTATE on `code`,
 * and `normalizeToolBrokerError` was already copying it into `error_class`. What was missing is the
 * step that uses it: the model was handed `canceling statement due to statement timeout` and left to
 * infer a recovery strategy. Each sentence below names the failure and applicable recovery limits
 * without promising that a changed request will succeed or exposing the driver's vocabulary.
 *
 * The SQLSTATE itself is not thrown away; it travels in `safe_details.sqlstate` and the raw text in
 * `raw_message`, both of which the operator reads off `tool_broker_run.error_json` and neither of
 * which is projected into the model-facing tool result.
 */
export interface TranslatedDriverError {
  /** Existing Broker taxonomy, unchanged. */
  code: ToolBrokerErrorCode
  /** The read-failure class; the SQLSTATE goes to `safe_details`. */
  error_class: string
  /** Model-facing, actionable, no driver vocabulary. */
  message: string
  /** Runtime retryability: whether an identical immediate retry could succeed. */
  retryable: boolean
}

/**
 * The shared statement-timeout probe.
 *
 * This is the single definition. `emailTools.ts` and the retired research each carried a
 * byte-identical private copy; both now import this one, so a change to what counts as a timeout
 * cannot land in one path and miss the other two.
 */
export function isStatementTimeoutError(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown }
  return (
    candidate?.code === '57014' ||
    (typeof candidate?.message === 'string' &&
      candidate.message.toLowerCase().includes('statement timeout'))
  )
}

const READ_TIME_BUDGET_EXCEEDED: TranslatedDriverError = {
  code: 'PROVIDER_REQUEST_FAILED',
  error_class: 'READ_TIME_BUDGET_EXCEEDED',
  message:
    'The read exceeded its time budget before results were ready. This does not establish an empty result. Preserve the requested scope and ordering intent; a smaller result count may still require ranking the full population. Narrow only with a user-supplied selector or after clarifying the intended scope, and disclose any scope change. A narrower read is not guaranteed to succeed.',
  // Keep the existing immediate-retry policy. A narrower request still needs to preserve the
  // intended scope or disclose a scope change; it is not a guaranteed timeout repair.
  retryable: false,
}

const READ_QUERY_MALFORMED: TranslatedDriverError = {
  // `INVALID_ARGUMENT` rather than `PROVIDER_REQUEST_FAILED`: the request, not the store, is what
  // has to change, and this code is the one that carries `correct_the_request_and_retry`.
  code: 'INVALID_ARGUMENT',
  error_class: 'READ_QUERY_MALFORMED',
  message:
    'The search terms could not be turned into a valid query. Try the same request with plain words and no punctuation or wildcards.',
  retryable: false,
}

const READ_CONTENTION: TranslatedDriverError = {
  code: 'PROVIDER_REQUEST_FAILED',
  error_class: 'READ_CONTENTION',
  message:
    'The read collided with concurrent writes and was rolled back. The same request should succeed on a second attempt.',
  retryable: true,
}

const READ_CAPACITY_EXHAUSTED: TranslatedDriverError = {
  code: 'PROVIDER_REQUEST_FAILED',
  error_class: 'READ_CAPACITY_EXHAUSTED',
  message:
    'The data store was temporarily out of capacity for this read. The same request should succeed shortly.',
  retryable: true,
}

const READ_CONNECTION_LOST: TranslatedDriverError = {
  code: 'PROVIDER_REQUEST_FAILED',
  error_class: 'READ_CONNECTION_LOST',
  message:
    'The connection to the data store dropped mid-read. The same request should succeed on a second attempt.',
  retryable: true,
}

const READ_NOT_PERMITTED: TranslatedDriverError = {
  // Deliberately NOT `PROVIDER_AUTH_REJECTED`. That code's recovery strategy is
  // `refresh_connection_credential`, which for an internal read backed by row-level security would
  // send SARA to tell the human to reconnect a connector that is not involved. The honest advice is
  // the one this code carries: use a capability you actually hold, or say what is missing.
  code: 'PROVIDER_REQUEST_FAILED',
  error_class: 'READ_NOT_PERMITTED',
  message:
    'This read is not permitted for the current identity. Use a capability you hold, or tell the human what is missing.',
  retryable: false,
}

const READ_INTERNAL_DEFECT: TranslatedDriverError = {
  code: 'PROVIDER_REQUEST_FAILED',
  error_class: 'READ_INTERNAL_DEFECT',
  message:
    'This read hit an internal defect and cannot be repaired by rephrasing. Report it to the human rather than retrying.',
  // Never retryable, at any layer. A missing column or function is a code defect: a second attempt
  // reproduces it exactly, and a rephrased attempt hides it behind a different-looking failure.
  retryable: false,
}

/**
 * SQLSTATE → read-failure class. Matched exactly, never by class prefix: `42501` (a permission
 * grant) and `42703` (a missing column) share the `42` class and mean opposite things to a caller.
 */
const SQLSTATE_TRANSLATIONS: ReadonlyMap<string, TranslatedDriverError> = new Map([
  ['57014', READ_TIME_BUDGET_EXCEEDED],
  ['22025', READ_QUERY_MALFORMED],
  ['2201B', READ_QUERY_MALFORMED],
  ['22P02', READ_QUERY_MALFORMED],
  ['40001', READ_CONTENTION],
  ['40P01', READ_CONTENTION],
  ['53300', READ_CAPACITY_EXHAUSTED],
  ['53200', READ_CAPACITY_EXHAUSTED],
  ['53100', READ_CAPACITY_EXHAUSTED],
  ['08006', READ_CONNECTION_LOST],
  ['08003', READ_CONNECTION_LOST],
  ['57P01', READ_CONNECTION_LOST],
  ['42501', READ_NOT_PERMITTED],
  ['42703', READ_INTERNAL_DEFECT],
  ['42883', READ_INTERNAL_DEFECT],
  ['42P01', READ_INTERNAL_DEFECT],
])

/** The SQLSTATE carried by the failure, for `safe_details`. Null when the error carries none. */
export function driverErrorSqlstate(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code !== 'string') return null
  const normalized = code.trim().toUpperCase()
  return SQLSTATE_TRANSLATIONS.has(normalized) ? normalized : null
}

/**
 * Returns the translation, or `null` when the error is not a recognised driver failure — in which
 * case `normalizeToolBrokerError` keeps its own tail and the raw text stays out of the model's view
 * by a different route.
 */
export function translateDriverError(error: unknown): TranslatedDriverError | null {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string') {
    const translated = SQLSTATE_TRANSLATIONS.get(code.trim().toUpperCase())
    if (translated) return translated
  }
  // Text fallback for drivers and wrappers that lose the SQLSTATE on the way up. Timeouts are the
  // only class where the message is reliable enough to classify on.
  if (isStatementTimeoutError(error)) return READ_TIME_BUDGET_EXCEEDED
  return null
}
