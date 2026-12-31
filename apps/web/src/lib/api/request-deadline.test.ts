import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  RequestTimeoutError,
  runWithRequestDeadline,
} from './request-deadline'

const never = () => new Promise<never>(() => {})

describe('runWithRequestDeadline', () => {
  it('returns the result when the work settles in time', async () => {
    const result = await runWithRequestDeadline({ timeoutMessage: 'too slow' }, async () => 'ok')
    expect(result).toBe('ok')
  })

  it('ends a request that never settles, instead of holding it open forever', async () => {
    // The whole point: a promise with no upper bound leaves TanStack Query pending forever, and a
    // permanent spinner has no retry, no error and no way out.
    vi.useFakeTimers()
    try {
      const pending = runWithRequestDeadline(
        { timeoutMessage: 'Loading contacts timed out.', timeoutMs: 5_000 },
        async ({ signal }) =>
          new Promise<string>((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
      )
      const assertion = expect(pending).rejects.toBeInstanceOf(RequestTimeoutError)
      await vi.advanceTimersByTimeAsync(5_000)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds an await that happens before the request, not only the request', async () => {
    // A token refresh that never returns pins the promise exactly as a hung socket does, and it
    // sits outside `fetch` where a fetch-bound signal cannot reach it.
    vi.useFakeTimers()
    try {
      const pending = runWithRequestDeadline(
        { timeoutMessage: 'timed out', timeoutMs: 1_000 },
        async ({ guard }) => {
          await guard(never())
          return 'unreachable'
        }
      )
      const assertion = expect(pending).rejects.toBeInstanceOf(RequestTimeoutError)
      await vi.advanceTimersByTimeAsync(1_000)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  it('carries the caller-facing message on the timeout', async () => {
    vi.useFakeTimers()
    try {
      const pending = runWithRequestDeadline(
        {
          timeoutMessage: 'Loading contacts timed out. Check your connection and try again.',
          timeoutMs: 10,
        },
        async ({ guard }) => guard(never())
      )
      const assertion = expect(pending).rejects.toThrow(/Loading contacts timed out/)
      await vi.advanceTimersByTimeAsync(10)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a cancellation as a cancellation, not as a timeout', async () => {
    // Navigating away is not a failure and must not be reported to the user as one.
    const controller = new AbortController()
    const pending = runWithRequestDeadline(
      { timeoutMessage: 'timed out', signal: controller.signal },
      async ({ guard }) => guard(never())
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('never starts work the caller has already cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    const work = vi.fn(async () => 'ok')

    await expect(
      runWithRequestDeadline({ timeoutMessage: 'timed out', signal: controller.signal }, work)
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(work).not.toHaveBeenCalled()
  })

  it('clears its timer once the work is done, on success and on failure', async () => {
    // A leaked timer keeps the process awake and fires an abort at a request that already ended.
    vi.useFakeTimers()
    const clear = vi.spyOn(globalThis, 'clearTimeout')
    try {
      await runWithRequestDeadline({ timeoutMessage: 'x' }, async () => 'ok')
      expect(clear).toHaveBeenCalled()

      clear.mockClear()
      await expect(
        runWithRequestDeadline({ timeoutMessage: 'x' }, async () => {
          throw new Error('boom')
        })
      ).rejects.toThrow('boom')
      expect(clear).toHaveBeenCalled()
    } finally {
      clear.mockRestore()
      vi.useRealTimers()
    }
  })

  it('stops listening to the caller signal once it is finished', async () => {
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, 'removeEventListener')

    await runWithRequestDeadline(
      { timeoutMessage: 'x', signal: controller.signal },
      async () => 'ok'
    )

    expect(remove).toHaveBeenCalled()
  })

  it('has a default bound, so a caller that names none is still bounded', () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBeGreaterThan(0)
    expect(Number.isFinite(DEFAULT_REQUEST_TIMEOUT_MS)).toBe(true)
  })
})
