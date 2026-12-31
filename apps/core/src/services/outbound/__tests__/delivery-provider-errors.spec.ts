import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../../lib/auth', () => ({ getSupabaseServiceClient: vi.fn() }))
vi.mock('../../IntegrationAccountService', () => ({ integrationAccountService: {} }))

import {
  classifyProviderError,
  DeliveryPreflightError,
  parseRetryAfter,
  ProviderDispatchError,
} from '../delivery/providerErrors'
import {
  decideDeliveryFailure,
  DeliveryUnknownError,
  resolveOutboundRetryPolicy,
} from '../../OutboundSendService'

const NOW = Date.parse('2026-09-19T12:00:00Z')

function gaxiosError(status: number, extra: Record<string, unknown> = {}) {
  const headers = new Headers(
    (extra.headers as Record<string, string> | undefined) ?? { 'content-type': 'application/json' }
  )
  return Object.assign(new Error((extra.message as string) ?? `status ${status}`), {
    status,
    response: {
      status,
      headers,
      data: {
        error: { message: extra.message ?? '', errors: extra.errors ?? [] },
      },
    },
  })
}

function graphError(statusCode: number, code: string | null, retryAfter?: string) {
  return Object.assign(new Error(code ?? 'graph'), {
    statusCode,
    code,
    headers: new Headers(retryAfter ? { 'retry-after': retryAfter } : {}),
  })
}

describe('provider answer classification', () => {
  it('reads Retry-After as seconds or as an HTTP date, bounded to one day', () => {
    expect(parseRetryAfter('120', NOW)).toBe(120)
    expect(parseRetryAfter('Sat, 19 Sep 2026 12:05:00 GMT', NOW)).toBe(300)
    expect(parseRetryAfter('9999999', NOW)).toBe(86_400)
    expect(parseRetryAfter('soon', NOW)).toBeNull()
    expect(parseRetryAfter(null, NOW)).toBeNull()
  })

  it('treats a Gmail 429 and a quota 403 as a rate limit the provider did not accept', () => {
    const limited = classifyProviderError(
      'google',
      gaxiosError(429, { headers: { 'retry-after': '90' } }),
      NOW
    )
    expect(limited).toMatchObject({
      kind: 'rate_limited',
      code: 'PROVIDER_RATE_LIMITED',
      retryAfterSeconds: 90,
      mayHaveBeenAccepted: false,
      retryable: true,
    })
    const quota = classifyProviderError(
      'google',
      gaxiosError(403, { errors: [{ reason: 'userRateLimitExceeded' }] }),
      NOW
    )
    expect(quota.kind).toBe('rate_limited')
  })

  it('separates reauth, invalid recipient, sender and generic rejection', () => {
    expect(classifyProviderError('google', gaxiosError(401), NOW).code).toBe(
      'SENDER_REAUTH_REQUIRED'
    )
    expect(
      classifyProviderError(
        'google',
        gaxiosError(403, { errors: [{ reason: 'insufficientPermissions' }] }),
        NOW
      ).code
    ).toBe('SENDER_REAUTH_REQUIRED')
    expect(
      classifyProviderError('google', gaxiosError(400, { message: 'Invalid To header' }), NOW).code
    ).toBe('PROVIDER_INVALID_RECIPIENT')
    expect(classifyProviderError('google', gaxiosError(400), NOW).code).toBe('PROVIDER_REJECTED')
    expect(
      classifyProviderError('microsoft', graphError(400, 'ErrorInvalidRecipients'), NOW).code
    ).toBe('PROVIDER_INVALID_RECIPIENT')
    expect(classifyProviderError('microsoft', graphError(403, 'ErrorSendAsDenied'), NOW).code).toBe(
      'SENDER_NOT_PERMITTED'
    )
    expect(
      classifyProviderError('microsoft', graphError(401, 'InvalidAuthenticationToken'), NOW).code
    ).toBe('SENDER_REAUTH_REQUIRED')
    const throttled = classifyProviderError(
      'microsoft',
      graphError(429, 'ApplicationThrottled', '30'),
      NOW
    )
    expect(throttled).toMatchObject({ code: 'PROVIDER_RATE_LIMITED', retryAfterSeconds: 30 })
  })

  it('never treats a 5xx or a missing answer as not accepted', () => {
    for (const outcome of [
      classifyProviderError('google', gaxiosError(500), NOW),
      classifyProviderError('google', gaxiosError(503), NOW),
      classifyProviderError('microsoft', graphError(504, 'GatewayTimeout'), NOW),
    ]) {
      expect(outcome).toMatchObject({
        kind: 'server_error',
        code: 'PROVIDER_SERVER_ERROR',
        mayHaveBeenAccepted: true,
        retryable: false,
      })
    }
    const socket = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    expect(classifyProviderError('google', socket, NOW)).toMatchObject({
      kind: 'no_response',
      code: 'PROVIDER_OUTCOME_UNKNOWN',
      mayHaveBeenAccepted: true,
    })
    expect(classifyProviderError('microsoft', graphError(-1, null), NOW).kind).toBe('no_response')
  })
})

describe('persisted state for a failed attempt', () => {
  const policy = resolveOutboundRetryPolicy()

  it('schedules a rate-limited send no earlier than the provider asked', () => {
    const outcome = classifyProviderError(
      'google',
      gaxiosError(429, { headers: { 'retry-after': '3600' } }),
      NOW
    )
    const decision = decideDeliveryFailure(
      new ProviderDispatchError(outcome),
      { retry_count: 1 },
      policy,
      NOW
    )
    expect(decision).toMatchObject({
      status: 'failed',
      retryEligible: true,
      attemptOutcome: 'not_accepted',
      stopActor: 'rate_limited',
      lastError: { code: 'PROVIDER_RATE_LIMITED', retry_after_seconds: 3600, retryable: true },
    })
    // Policy says 5 minutes; the provider's hour wins.
    expect(decision.nextRetryAt?.getTime()).toBe(NOW + 3_600_000)
  })

  it('keeps the policy delay when the provider asks for less', () => {
    const outcome = classifyProviderError(
      'google',
      gaxiosError(429, { headers: { 'retry-after': '1' } }),
      NOW
    )
    const decision = decideDeliveryFailure(
      new ProviderDispatchError(outcome),
      { retry_count: 1 },
      policy,
      NOW
    )
    expect(decision.nextRetryAt?.getTime()).toBe(NOW + 5 * 60_000)
  })

  it('parks every possibly accepted outcome as delivery_unknown without a retry', () => {
    const decision = decideDeliveryFailure(
      new DeliveryUnknownError(new Error('504'), 'PROVIDER_SERVER_ERROR', 504),
      { retry_count: 1 },
      policy,
      NOW
    )
    expect(decision).toMatchObject({
      status: 'delivery_unknown',
      retryEligible: false,
      nextRetryAt: null,
      attemptOutcome: 'delivery_unknown',
      lastError: { code: 'PROVIDER_SERVER_ERROR', http_status: 504, retryable: false },
    })
  })

  it('fails terminally on an invalid recipient and on a dead credential', () => {
    const invalid = decideDeliveryFailure(
      new ProviderDispatchError(
        classifyProviderError('microsoft', graphError(400, 'ErrorInvalidRecipients'), NOW)
      ),
      { retry_count: 1 },
      policy,
      NOW
    )
    expect(invalid).toMatchObject({
      status: 'failed',
      retryEligible: false,
      nextRetryAt: null,
      stopActor: null,
      lastError: { code: 'PROVIDER_INVALID_RECIPIENT', retryable: false },
    })
    const reauth = decideDeliveryFailure(
      new DeliveryPreflightError('SENDER_REAUTH_REQUIRED', 'token revoked', false),
      { retry_count: 1 },
      policy,
      NOW
    )
    expect(reauth).toMatchObject({
      status: 'failed',
      retryEligible: false,
      stopActor: 'reauth_required',
      lastError: { code: 'SENDER_REAUTH_REQUIRED' },
    })
  })

  it('retries an unclassified pre-dispatch failure only within the policy', () => {
    expect(
      decideDeliveryFailure(new Error('storage down'), { retry_count: 1 }, policy, NOW)
    ).toMatchObject({
      status: 'failed',
      retryEligible: true,
      lastError: { code: 'PREFLIGHT_FAILED' },
    })
    expect(
      decideDeliveryFailure(new Error('storage down'), { retry_count: 3 }, policy, NOW)
    ).toMatchObject({ status: 'failed', retryEligible: false, nextRetryAt: null })
  })
})
