import { afterEach, describe, expect, it, vi } from 'vitest'
import { startProcessOverviewRefresh } from './processOverviewRefresh'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('saved process overview background refresh', () => {
  it.each([[false, true], [true, false], [false, false]])(
    'never starts for heartbeat=%s / heartbeat queue ownership=%s',
    async (heartbeatEnabled, ownsHeartbeatQueue) => {
      vi.useFakeTimers()
      const refresh = vi.fn(async () => undefined)
      const loop = startProcessOverviewRefresh({ heartbeatEnabled, ownsHeartbeatQueue, intervalMs: 240_000, refresh })
      await vi.advanceTimersByTimeAsync(600_000)
      expect(refresh).not.toHaveBeenCalled()
      await loop.stop()
    }
  )

  it('warms immediately, refreshes on its own cadence and stops cleanly', async () => {
    vi.useFakeTimers()
    const refresh = vi.fn(async () => undefined)
    const loop = startProcessOverviewRefresh({ heartbeatEnabled: true, ownsHeartbeatQueue: true, intervalMs: 240_000, refresh })
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(239_999)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(refresh).toHaveBeenCalledTimes(2)
    await loop.stop()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('never overlaps a slow build and drains the in-flight build on shutdown', async () => {
    vi.useFakeTimers()
    let finish!: () => void
    const refresh = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    const loop = startProcessOverviewRefresh({ heartbeatEnabled: true, ownsHeartbeatQueue: true, intervalMs: 240_000, refresh })
    await vi.advanceTimersByTimeAsync(239_999)
    expect(refresh).toHaveBeenCalledTimes(1)
    let stopped = false
    const stop = loop.stop().then(() => { stopped = true })
    await Promise.resolve()
    expect(stopped).toBe(false)
    finish()
    await stop
    await vi.advanceTimersByTimeAsync(600_000)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('waits a full cadence after a completed overrun', async () => {
    vi.useFakeTimers()
    let finish!: () => void
    const refresh = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    const loop = startProcessOverviewRefresh({ heartbeatEnabled: true, ownsHeartbeatQueue: true, intervalMs: 240_000, refresh })
    vi.setSystemTime(Date.now() + 300_000)
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(239_999)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(refresh).toHaveBeenCalledTimes(2)
    const stop = loop.stop()
    finish()
    await stop
  })

  it('aborts a stalled build at the deadline, warns once and immediately schedules the next build', async () => {
    vi.useFakeTimers()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let fail!: (error: Error) => void
    const refresh = vi.fn(async (_signal: AbortSignal) => undefined)
      .mockImplementationOnce(() => new Promise<undefined>((_resolve, reject) => { fail = reject }))
    const loop = startProcessOverviewRefresh({ heartbeatEnabled: true, ownsHeartbeatQueue: true, intervalMs: 240_000, refresh })
    const firstSignal = refresh.mock.calls[0][0]
    await vi.advanceTimersByTimeAsync(239_999)
    expect(firstSignal.aborted).toBe(false)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(firstSignal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(refresh.mock.calls[1][0].aborted).toBe(false)
    fail(new Error('late build failure'))
    await loop.stop()
    expect(warning).toHaveBeenCalledTimes(1)
    expect(warning).toHaveBeenCalledWith(
      '[process-overview] Background refresh exceeded the interval; abandoned, keeping the saved version.'
    )
  })

  it('keeps running after a build failure without logging source data', async () => {
    vi.useFakeTimers()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const refresh = vi.fn().mockRejectedValueOnce(new Error('private source / SQL')).mockResolvedValue(undefined)
    const loop = startProcessOverviewRefresh({ heartbeatEnabled: true, ownsHeartbeatQueue: true, intervalMs: 240_000, refresh })
    await vi.advanceTimersByTimeAsync(0)
    expect(warning).toHaveBeenCalledWith('[process-overview] Background refresh failed; keeping the saved version.')
    await vi.advanceTimersByTimeAsync(240_000)
    expect(refresh).toHaveBeenCalledTimes(2)
    await loop.stop()
  })
})
