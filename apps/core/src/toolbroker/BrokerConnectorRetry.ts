/**
 * The Tool Broker's own automatic retry policy for connector READS.
 *
 * This is the transport-level twin of `ProviderClientDispatcher`'s model-call retry
 * (`PROVIDER_MAX_AUTOMATIC_RETRIES`), deliberately kept as a separate module because the two layers
 * answer to different owners: that one retries a completion, this one retries an HTTP GET against a
 * customer's connected system.
 *
 * Why a broker READ is safe to retry at all — the question a write path could not answer:
 * `ToolBrokerService.read()` only ever issues `executeReadOperation`, and that method refuses any
 * non-GET method outright ("Only GET operations can be executed through chat read actions",
 * `UniversalConnectorService.executeReadOperation`). A GET has no server-side effect to duplicate,
 * so a second attempt cannot create a second record, send a second message or double-charge
 * anything. The retry is further confined to the failure classes where the first attempt provably
 * produced no answer (5xx / 429), which is exactly the case where re-asking is a different roll
 * rather than a repeat of a decision the provider already made. Governed WRITE proposals do not run
 * through this path and must never be given one.
 */

export const BROKER_MAX_AUTOMATIC_RETRIES = 1
export const BROKER_RETRY_BASE_DELAY_MS = 750
export const BROKER_RETRY_MAX_DELAY_MS = 3_000

/** Proportional jitter applied to the computed backoff, in both directions. */
const BROKER_RETRY_JITTER_RATIO = 0.2

export type BrokerRetryReason = 'provider_5xx' | 'provider_rate_limited'

/**
 * One element of `tool_broker_run.retries_json`.
 *
 * This row is the bookkeeping that marks the second physical provider call as a retry rather than
 * as an independent read: `attempt` numbers it, `at` timestamps it, `outcome` says whether the extra
 * call earned its wall clock, and `metrics.provider_retry_count` on the same run equals this array's
 * length. A run with an empty array made exactly one provider call.
 */
export interface BrokerRetryAttempt {
  /** 1 for the first retry. The original attempt is not an element. */
  attempt: number
  at: string
  reason: BrokerRetryReason
  http_status: number | null
  error_class: string
  delay_ms: number
  outcome: 'succeeded' | 'failed'
}

function errorRecord(error: unknown): Record<string, unknown> | null {
  return error && typeof error === 'object' ? (error as Record<string, unknown>) : null
}

/** The HTTP status `UniversalConnectorService` attaches to a non-ok provider read. */
export function connectorErrorStatus(error: unknown): number | null {
  const record = errorRecord(error)
  if (!record) return null
  const status = record.status ?? record.httpStatus
  return typeof status === 'number' && Number.isFinite(status) ? status : null
}

/** The upstream code (`PROVIDER_RATE_LIMITED`, …) or a `ToolBrokerError.code`. */
export function connectorErrorCode(error: unknown): string {
  const record = errorRecord(error)
  const code = record?.code
  return typeof code === 'string' ? code.trim() : ''
}

export function isAbortError(error: unknown): boolean {
  const record = errorRecord(error)
  if (!record) return false
  return record.name === 'AbortError' || record.code === 'ABORT_ERR' || record.code === 'ABORT'
}

/**
 * Which connector failures earn the one automatic retry.
 *
 * 5xx and 429 only. Everything else is excluded by name because it is a statement rather than an
 * accident:
 *
 * - any other 4xx is the provider's judgement about the request; re-sending it unchanged buys a
 *   second identical refusal at the cost of the caller's wall clock;
 * - `PROVIDER_AUTH_REJECTED` / `PROVIDER_PERMISSION_DENIED` are credential facts, not weather;
 * - `CANCELLED` and every `AbortError` were somebody's decision, and retrying overrides it.
 */
export function isAutomaticallyRetryableConnectorError(error: unknown): boolean {
  if (isAbortError(error)) return false
  const code = connectorErrorCode(error)
  if (
    code === 'CANCELLED' ||
    code === 'PROVIDER_AUTH_REJECTED' ||
    code === 'PROVIDER_PERMISSION_DENIED'
  ) {
    return false
  }
  if (code === 'PROVIDER_RATE_LIMITED') return true
  const status = connectorErrorStatus(error)
  if (status === null) return false
  if (status === 429) return true
  return status >= 500 && status <= 599
}

export function brokerRetryReason(error: unknown): BrokerRetryReason | null {
  if (!isAutomaticallyRetryableConnectorError(error)) return null
  const status = connectorErrorStatus(error)
  if (status === 429 || connectorErrorCode(error) === 'PROVIDER_RATE_LIMITED') {
    return 'provider_rate_limited'
  }
  return 'provider_5xx'
}

function positiveNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return null
}

/**
 * The provider's own `Retry-After`, in milliseconds, when it sent one.
 *
 * Preserve an over-budget hint so the Broker can refuse an early retry rather than silently
 * replace the provider's requested wait. Seconds, HTTP dates and parsed milliseconds are accepted.
 */
export function retryAfterDelayMs(error: unknown, now: number = Date.now()): number | null {
  const record = errorRecord(error)
  if (!record) return null
  const explicitMs = positiveNumber(record.retry_after_ms ?? record.retryAfterMs)
  if (explicitMs !== null) return explicitMs

  const headers = errorRecord(record.headers)
  const hint = record.retry_after ?? record.retryAfter ?? headers?.['retry-after'] ?? headers?.['Retry-After']
  // Raw HTTP delta-seconds are decimal digits only, not JS numeric literals or fractions.
  const deltaSeconds = typeof hint === 'string' && /^[0-9]+$/.test(hint.trim())
  if (deltaSeconds && !Number.isFinite(Number(hint))) return Number.MAX_VALUE
  const seconds = typeof hint === 'string' ? deltaSeconds ? positiveNumber(hint) : null : positiveNumber(hint)
  if (seconds !== null) {
    const milliseconds = seconds * 1_000
    return Number.isFinite(milliseconds) ? milliseconds : Number.MAX_VALUE
  }
  if (typeof hint !== 'string' ||
    !/^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:,| )|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),)/.test(hint.trim())) return null
  const date = Date.parse(hint)
  return Number.isFinite(date) ? Math.max(0, date - now) : null
}

/**
 * Exponential backoff with proportional jitter, capped, with `Retry-After` taking precedence.
 *
 * `random` is injected so the delay is assertable in a unit test without freezing `Math.random`.
 */
export function brokerRetryDelayMs(
  attempt: number,
  error: unknown,
  random: () => number = Math.random,
  provider?: string
): number {
  const honoured = retryAfterDelayMs(error)
  if (honoured !== null) return Math.ceil(honoured)
  // Pipedrive documents a rolling two-second burst window. Keep other providers' existing
  // fallback unchanged; their windows are not established by this measured failure.
  if (provider === 'pipedrive' && brokerRetryReason(error) === 'provider_rate_limited') return 2_000
  const exponential = BROKER_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1)
  const capped = Math.min(exponential, BROKER_RETRY_MAX_DELAY_MS)
  const jitter = capped * BROKER_RETRY_JITTER_RATIO * (random() * 2 - 1)
  return Math.min(BROKER_RETRY_MAX_DELAY_MS, Math.max(0, Math.round(capped + jitter)))
}

/**
 * A sleep that a cancellation can end.
 *
 * A bare `setTimeout` would hold a cancelled run hostage for the full backoff and only notice the
 * abort afterwards, which is precisely the silent stall this retry is supposed to be honest about.
 */
export function abortAwareDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted.'))
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Aborted.'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
