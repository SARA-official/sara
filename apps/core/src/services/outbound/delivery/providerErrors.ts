import type { OutboundDeliveryErrorCode } from '@sara/contracts'

/**
 * Classifies what a provider (Gmail API, Microsoft Graph) answered to one send attempt.
 *
 * The one rule that decides everything below: only an answer in which the provider says it did
 * NOT take the message may be retried automatically. Anything that may have been accepted — no
 * answer, a timeout, a 5xx — becomes `delivery_unknown` and waits for a human, because a blind
 * retry could deliver the message twice. There is no exactly-once promise across the provider
 * boundary.
 */
export type ProviderOutcomeKind =
  | 'rate_limited'
  | 'reauth_required'
  | 'invalid_recipient'
  | 'sender_not_permitted'
  | 'rejected'
  | 'server_error'
  | 'no_response'

export interface ProviderOutcome {
  kind: ProviderOutcomeKind
  code: OutboundDeliveryErrorCode
  /** The provider's own Retry-After, when it sent one. */
  retryAfterSeconds: number | null
  httpStatus: number | null
  /** The provider may hold the message: never retried without a human. */
  mayHaveBeenAccepted: boolean
  /** Retrying the same frozen message can succeed later (after a wait or a reconnect). */
  retryable: boolean
}

const MAX_RETRY_AFTER_SECONDS = 24 * 60 * 60

function headerValue(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== 'object') return null
  const getter = (headers as { get?: unknown }).get
  if (typeof getter === 'function') {
    const value = getter.call(headers, name)
    return typeof value === 'string' ? value : null
  }
  const record = headers as Record<string, unknown>
  const direct = record[name] ?? record[name.toLowerCase()]
  if (typeof direct === 'string') return direct
  if (Array.isArray(direct) && typeof direct[0] === 'string') return direct[0]
  return null
}

/** Retry-After is either delay-seconds or an HTTP date (RFC 9110 §10.2.3). */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) {
    return Math.min(MAX_RETRY_AFTER_SECONDS, Number(trimmed))
  }
  const at = Date.parse(trimmed)
  if (Number.isNaN(at)) return null
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(0, Math.ceil((at - now) / 1000)))
}

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' ? (value as Record<string, any>) : null
}

interface ProviderErrorFacts {
  status: number | null
  code: string | null
  reasons: string[]
  message: string
  retryAfter: string | null
}

function googleFacts(error: unknown): ProviderErrorFacts {
  const record = asRecord(error) ?? {}
  const response = asRecord(record.response)
  const data = asRecord(response?.data)
  const apiError = asRecord(data?.error)
  const status =
    typeof response?.status === 'number'
      ? response.status
      : typeof record.status === 'number'
        ? record.status
        : typeof record.code === 'number'
          ? record.code
          : null
  const reasons = [
    ...(Array.isArray(apiError?.errors) ? apiError.errors : []),
    ...(Array.isArray(record.errors) ? record.errors : []),
  ]
    .map((item) => String(asRecord(item)?.reason ?? ''))
    .filter(Boolean)
  return {
    status,
    code: typeof record.code === 'string' ? record.code : null,
    reasons,
    message: String(apiError?.message ?? record.message ?? ''),
    retryAfter: headerValue(response?.headers, 'retry-after'),
  }
}

function microsoftFacts(error: unknown): ProviderErrorFacts {
  const record = asRecord(error) ?? {}
  const status =
    typeof record.statusCode === 'number' && record.statusCode > 0 ? record.statusCode : null
  const body = asRecord(record.body)
  const innerCode = asRecord(body?.error)?.code
  return {
    status,
    code:
      typeof record.code === 'string'
        ? record.code
        : typeof innerCode === 'string'
          ? innerCode
          : null,
    reasons: [],
    message: String(record.message ?? ''),
    retryAfter: headerValue(record.headers, 'retry-after'),
  }
}

const GOOGLE_RATE_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'dailyLimitExceeded',
  'quotaExceeded',
])
const GOOGLE_REAUTH_REASONS = new Set([
  'authError',
  'insufficientPermissions',
  'invalidCredentials',
  'unauthorized',
])
const MICROSOFT_REAUTH_CODES = new Set([
  'InvalidAuthenticationToken',
  'AuthenticationError',
  'ErrorAccessDenied',
  'Authorization_RequestDenied',
  'TokenExpired',
])
const MICROSOFT_RATE_CODES = new Set([
  'TooManyRequests',
  'ApplicationThrottled',
  'ErrorTooManyObjectsOpened',
  'MailboxConcurrency',
])
const MICROSOFT_RECIPIENT_CODES = new Set(['ErrorInvalidRecipients', 'InvalidRecipients'])
const MICROSOFT_SENDER_CODES = new Set(['ErrorSendAsDenied', 'SendAsDenied'])
const INVALID_RECIPIENT_TEXT = /invalid (to|cc|bcc) header|recipient address|invalid recipient/i

function outcome(
  kind: ProviderOutcomeKind,
  facts: ProviderErrorFacts,
  now: number
): ProviderOutcome {
  const codes: Record<ProviderOutcomeKind, OutboundDeliveryErrorCode> = {
    rate_limited: 'PROVIDER_RATE_LIMITED',
    reauth_required: 'SENDER_REAUTH_REQUIRED',
    invalid_recipient: 'PROVIDER_INVALID_RECIPIENT',
    sender_not_permitted: 'SENDER_NOT_PERMITTED',
    rejected: 'PROVIDER_REJECTED',
    server_error: 'PROVIDER_SERVER_ERROR',
    no_response: 'PROVIDER_OUTCOME_UNKNOWN',
  }
  return {
    kind,
    code: codes[kind],
    retryAfterSeconds: kind === 'rate_limited' ? parseRetryAfter(facts.retryAfter, now) : null,
    httpStatus: facts.status,
    mayHaveBeenAccepted: kind === 'server_error' || kind === 'no_response',
    retryable: kind === 'rate_limited',
  }
}

export function classifyProviderError(
  provider: 'google' | 'microsoft',
  error: unknown,
  now: number = Date.now()
): ProviderOutcome {
  const facts = provider === 'google' ? googleFacts(error) : microsoftFacts(error)
  const status = facts.status
  const code = facts.code ?? ''
  if (status === null) return outcome('no_response', facts, now)
  if (status >= 500) return outcome('server_error', facts, now)
  if (
    status === 429 ||
    MICROSOFT_RATE_CODES.has(code) ||
    facts.reasons.some((reason) => GOOGLE_RATE_REASONS.has(reason))
  ) {
    return outcome('rate_limited', facts, now)
  }
  if (
    status === 401 ||
    MICROSOFT_REAUTH_CODES.has(code) ||
    facts.reasons.some((reason) => GOOGLE_REAUTH_REASONS.has(reason))
  ) {
    return outcome('reauth_required', facts, now)
  }
  if (MICROSOFT_SENDER_CODES.has(code)) return outcome('sender_not_permitted', facts, now)
  if (MICROSOFT_RECIPIENT_CODES.has(code) || INVALID_RECIPIENT_TEXT.test(facts.message)) {
    return outcome('invalid_recipient', facts, now)
  }
  if (status >= 400) return outcome('rejected', facts, now)
  // A 1xx-3xx surfaced as an error is not a documented provider answer; treat it as unknown.
  return outcome('no_response', facts, now)
}

/** A provider answer, classified. `DeliveryUnknownError` stays the type for "may be accepted". */
export class ProviderDispatchError extends Error {
  constructor(
    readonly outcome: ProviderOutcome,
    cause?: unknown
  ) {
    super(`Provider did not accept the message (${outcome.code})`, { cause })
    this.name = 'ProviderDispatchError'
  }
}

/** Failure before any provider contact: nothing can have been delivered. */
export class DeliveryPreflightError extends Error {
  constructor(
    readonly code: OutboundDeliveryErrorCode,
    message: string,
    /** The same frozen message can succeed on a later attempt without a human change. */
    readonly retryable: boolean,
    cause?: unknown
  ) {
    super(message, { cause })
    this.name = 'DeliveryPreflightError'
  }
}
