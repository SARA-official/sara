import { afterEach, describe, expect, it, vi } from 'vitest'
import { authLock } from './auth-lock'

afterEach(() => vi.useRealTimers())

describe('browser auth lock', () => {
  it('clears acquisition timers after successful initial/session calls, even while work continues', async () => {
    vi.useFakeTimers()
    let finish!: () => void
    const holder = authLock('session', 10_000, () => new Promise<void>(resolve => { finish = resolve }))
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
    const order: number[] = []
    const queued = authLock('session', 10_000, async () => { order.push(1) })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(order).toEqual([])
    finish()
    await Promise.all([holder, queued])
    expect(order).toEqual([1])
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(10_001)
  })

  it('times out a blocked caller without running it or allowing a later caller past the holder', async () => {
    vi.useFakeTimers()
    let finish!: () => void
    const holder = authLock('blocked', -1, () => new Promise<void>(resolve => { finish = resolve }))
    await vi.advanceTimersByTimeAsync(0)
    const skipped = vi.fn()
    const timedOut = authLock('blocked', 10_000, skipped)
    const denial = expect(timedOut).rejects.toMatchObject({ isAcquireTimeout: true })
    await vi.advanceTimersByTimeAsync(10_000)
    await denial
    const next = vi.fn()
    const waiter = authLock('blocked', -1, next)
    await vi.advanceTimersByTimeAsync(0)
    expect(next).not.toHaveBeenCalled()
    finish()
    await Promise.all([holder, waiter])
    expect(skipped).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledOnce()
  })

  it('releases a failed operation and allows independent storage keys to proceed', async () => {
    let fail!: (error: Error) => void
    const holder = authLock('failed', -1, () => new Promise<never>((_, reject) => { fail = reject }))
    const rejection = expect(holder).rejects.toThrow('auth failed')
    await expect(authLock('other', 0, async () => 'other')).resolves.toBe('other')
    const next = authLock('failed', -1, async () => 'next')
    fail(new Error('auth failed'))
    await rejection
    await expect(next).resolves.toBe('next')
  })
})
