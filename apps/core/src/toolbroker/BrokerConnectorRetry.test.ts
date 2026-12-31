import { describe, expect, it } from 'vitest'
import {
  abortAwareDelay,
  brokerRetryDelayMs,
  brokerRetryReason,
  isAutomaticallyRetryableConnectorError,
  BROKER_MAX_AUTOMATIC_RETRIES,
  BROKER_RETRY_BASE_DELAY_MS,
  BROKER_RETRY_MAX_DELAY_MS,
} from './BrokerConnectorRetry'

function connectorError(fields: Record<string, unknown>): Error {
  return Object.assign(new Error('Provider read failed.'), fields)
}

describe('isAutomaticallyRetryableConnectorError', () => {
  it('retries every 5xx, because the first attempt produced no answer', () => {
    for (const status of [500, 502, 503, 504, 599]) {
      expect(isAutomaticallyRetryableConnectorError(connectorError({ status }))).toBe(true)
    }
  })

  it('retries a rate limit by status and by upstream code', () => {
    expect(isAutomaticallyRetryableConnectorError(connectorError({ status: 429 }))).toBe(true)
    expect(
      isAutomaticallyRetryableConnectorError(connectorError({ code: 'PROVIDER_RATE_LIMITED' }))
    ).toBe(true)
  })

  it('refuses every other 4xx, which is a statement about the request', () => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
      expect(isAutomaticallyRetryableConnectorError(connectorError({ status }))).toBe(false)
    }
  })

  it('refuses credential and permission facts even when they arrive with a retryable status', () => {
    expect(
      isAutomaticallyRetryableConnectorError(
        connectorError({ code: 'PROVIDER_AUTH_REJECTED', status: 503 })
      )
    ).toBe(false)
    expect(
      isAutomaticallyRetryableConnectorError(
        connectorError({ code: 'PROVIDER_PERMISSION_DENIED', status: 503 })
      )
    ).toBe(false)
  })

  it('never overrides a cancellation', () => {
    expect(isAutomaticallyRetryableConnectorError(connectorError({ code: 'CANCELLED' }))).toBe(
      false
    )
    expect(
      isAutomaticallyRetryableConnectorError(connectorError({ name: 'AbortError', status: 503 }))
    ).toBe(false)
    expect(isAutomaticallyRetryableConnectorError(connectorError({ code: 'ABORT_ERR' }))).toBe(
      false
    )
  })

  it('refuses a failure that carries no transport verdict at all', () => {
    expect(isAutomaticallyRetryableConnectorError(new Error('socket hang up'))).toBe(false)
    expect(isAutomaticallyRetryableConnectorError(connectorError({ code: '57014' }))).toBe(false)
    expect(isAutomaticallyRetryableConnectorError(null)).toBe(false)
  })

  it('names the reason it recorded on the run', () => {
    expect(brokerRetryReason(connectorError({ status: 503 }))).toBe('provider_5xx')
    expect(brokerRetryReason(connectorError({ status: 429 }))).toBe('provider_rate_limited')
    expect(brokerRetryReason(connectorError({ status: 404 }))).toBeNull()
  })
})

describe('brokerRetryDelayMs', () => {
  it('stays inside the jitter band around the base delay', () => {
    for (const roll of [0, 0.5, 1]) {
      const delay = brokerRetryDelayMs(1, connectorError({ status: 503 }), () => roll)
      expect(delay).toBeGreaterThanOrEqual(BROKER_RETRY_BASE_DELAY_MS * 0.8 - 1)
      expect(delay).toBeLessThanOrEqual(BROKER_RETRY_BASE_DELAY_MS * 1.2 + 1)
    }
  })

  it('never exceeds the ceiling however many attempts are configured', () => {
    const delay = brokerRetryDelayMs(9, connectorError({ status: 503 }), () => 1)
    expect(delay).toBeLessThanOrEqual(BROKER_RETRY_MAX_DELAY_MS * 1.2 + 1)
  })

  it('honours a Retry-After the caller can actually afford', () => {
    expect(brokerRetryDelayMs(1, connectorError({ retry_after_ms: 1_200 }), () => 0.5)).toBe(1_200)
    expect(brokerRetryDelayMs(1, connectorError({ retry_after: 2 }), () => 0.5)).toBe(2_000)
    expect(
      brokerRetryDelayMs(1, connectorError({ headers: { 'retry-after': '1' } }), () => 0.5)
    ).toBe(1_000)
  })

  it('ignores a Retry-After longer than a turn can wait and falls back to the backoff', () => {
    const delay = brokerRetryDelayMs(1, connectorError({ retry_after: 120 }), () => 0.5)
    expect(delay).toBe(BROKER_RETRY_BASE_DELAY_MS)
  })
})

describe('abortAwareDelay', () => {
  it('rejects immediately when the run was already cancelled', async () => {
    const controller = new AbortController()
    controller.abort(new Error('User stopped the run.'))
    await expect(abortAwareDelay(5_000, controller.signal)).rejects.toThrow('User stopped the run.')
  })

  it('rejects mid-sleep instead of holding a cancelled run for the full backoff', async () => {
    const controller = new AbortController()
    const startedAt = Date.now()
    const pending = abortAwareDelay(5_000, controller.signal)
    setTimeout(() => controller.abort(new Error('User stopped the run.')), 10)
    await expect(pending).rejects.toThrow('User stopped the run.')
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })

  it('resolves normally when nothing cancels it', async () => {
    await expect(abortAwareDelay(1)).resolves.toBeUndefined()
  })
})

describe('BROKER_MAX_AUTOMATIC_RETRIES', () => {
  it('is one, so a failing read costs the human twice the wall clock and never three times', () => {
    expect(BROKER_MAX_AUTOMATIC_RETRIES).toBe(1)
  })
})
