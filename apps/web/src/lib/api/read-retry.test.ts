import { describe, expect, it, vi } from 'vitest'
import {
  READ_RETRY_BUDGET_MS,
  defaultQueryRetry,
  isReadRetryPending,
  isRetryableReadMethod,
  isTransientReadError,
  isTransientReadStatus,
  nextReadRetryDelay,
  readRetryDelay,
  retryHungRead,
  withReadRetry,
  type ReadRetryEnvironment,
} from './read-retry'

/** A clock that only moves when the policy waits, so the sequence is exact. */
function fakeEnvironment(overrides: Partial<ReadRetryEnvironment> = {}) {
  let clock = 0
  const waits: number[] = []
  const environment: ReadRetryEnvironment = {
    now: () => clock,
    wait: async (ms, signal) => {
      if (signal?.aborted) throw new DOMException('The request was cancelled.', 'AbortError')
      waits.push(ms)
      clock += ms
    },
    whenUsable: async () => {},
    isApiRead: (_input, init) => isRetryableReadMethod(init?.method),
    ...overrides,
  }
  return { environment, waits }
}

const answer = (status: number) => new Response(null, { status })

describe('shared read retry policy', () => {
  it('treats only 502, 503, 504 and a network failure as transient', () => {
    for (const status of [502, 503, 504]) expect(isTransientReadStatus(status)).toBe(true)
    for (const status of [200, 204, 400, 401, 403, 404, 409, 422, 429, 500]) {
      expect(isTransientReadStatus(status)).toBe(false)
    }
    expect(isTransientReadError(new TypeError('Failed to fetch'))).toBe(true)
    expect(isTransientReadError(new DOMException('cancelled', 'AbortError'))).toBe(false)
    expect(isTransientReadError(new Error('nope'))).toBe(false)
  })

  it('retries reads only', () => {
    expect(isRetryableReadMethod(undefined)).toBe(true)
    expect(isRetryableReadMethod('get')).toBe(true)
    expect(isRetryableReadMethod('HEAD')).toBe(true)
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(isRetryableReadMethod(method)).toBe(false)
    }
  })

  it('waits 1 s, 2 s, 4 s, 8 s and then every 8 s', () => {
    expect([0, 1, 2, 3, 4, 9].map(readRetryDelay)).toEqual([
      1_000, 2_000, 4_000, 8_000, 8_000, 8_000,
    ])
  })

  it('stops when the next attempt could not start inside the budget', () => {
    expect(nextReadRetryDelay(0, 0)).toBe(1_000)
    expect(nextReadRetryDelay(12, 79_000)).toBe(8_000)
    expect(nextReadRetryDelay(13, 87_000)).toBeNull()
    expect(nextReadRetryDelay(0, READ_RETRY_BUDGET_MS)).toBeNull()
  })

  it('asks a hung read once more and nothing else', () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'RequestTimeoutError' })
    expect(retryHungRead(0, timeout)).toBe(true)
    expect(retryHungRead(1, timeout)).toBe(false)
    expect(retryHungRead(0, new TypeError('Failed to fetch'))).toBe(false)
  })

  it('keeps one query retry for unknown failures and none for a known 4xx', () => {
    expect(defaultQueryRetry(0, new Error('unknown'))).toBe(true)
    expect(defaultQueryRetry(1, new Error('unknown'))).toBe(false)
    for (const status of [401, 403, 404, 409, 422, 429]) {
      expect(defaultQueryRetry(0, Object.assign(new Error('refused'), { status }))).toBe(false)
    }
  })
})

describe('withReadRetry', () => {
  it('asks again through a restart and returns the first real answer', async () => {
    const { environment, waits } = fakeEnvironment()
    const base = vi
      .fn()
      .mockResolvedValueOnce(answer(502))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(answer(503))
      .mockResolvedValueOnce(answer(200))
    const response = await withReadRetry(base, environment)('/api/companies')
    expect(response.status).toBe(200)
    expect(base).toHaveBeenCalledTimes(4)
    expect(waits).toEqual([1_000, 2_000, 4_000])
  })

  it('surfaces the failure once the budget is spent: 14 attempts over 87 s', async () => {
    const { environment, waits } = fakeEnvironment()
    const base = vi.fn().mockImplementation(async () => answer(502))
    const response = await withReadRetry(base, environment)('/api/companies')
    expect(response.status).toBe(502)
    expect(base).toHaveBeenCalledTimes(14)
    expect(waits).toEqual([1_000, 2_000, 4_000, ...Array.from({ length: 10 }, () => 8_000)])
    // The transport already spent the budget; the query must not start a second cycle.
    expect(defaultQueryRetry(0, new Error('Failed to load companies'))).toBe(false)
  })

  it('never repeats a 4xx or a 500', async () => {
    for (const status of [401, 403, 404, 409, 422, 429, 500]) {
      const { environment } = fakeEnvironment()
      const base = vi.fn().mockResolvedValue(answer(status))
      const response = await withReadRetry(base, environment)('/api/companies')
      expect(response.status).toBe(status)
      expect(base).toHaveBeenCalledTimes(1)
    }
  })

  it('never repeats a write', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const { environment } = fakeEnvironment()
      const base = vi.fn().mockResolvedValue(answer(502))
      const response = await withReadRetry(base, environment)('/api/companies', { method })
      expect(response.status).toBe(502)
      expect(base).toHaveBeenCalledTimes(1)
    }
  })

  it('stops at once when the caller cancels, and marks the signal only while waiting', async () => {
    const controller = new AbortController()
    const seen: boolean[] = []
    const { environment } = fakeEnvironment({
      wait: async (_ms, signal) => {
        seen.push(isReadRetryPending(controller.signal))
        controller.abort()
        if (signal?.aborted) throw new DOMException('The request was cancelled.', 'AbortError')
      },
    })
    const base = vi.fn().mockResolvedValue(answer(503))
    await expect(
      withReadRetry(base, environment)('/api/companies', { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(base).toHaveBeenCalledTimes(1)
    expect(seen).toEqual([true])
    expect(isReadRetryPending(controller.signal)).toBe(false)
  })
})
