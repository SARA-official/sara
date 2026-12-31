import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { RuntimeInstanceHeartbeatService } from './RuntimeInstanceHeartbeatService'

function setup(runtimeRole: 'core_worker' | 'core_api' = 'core_worker') {
  const execute = vi.fn().mockResolvedValue([])
  const query = { values: vi.fn().mockReturnThis(), onConflict: vi.fn().mockReturnThis(), execute }
  const db = { insertInto: vi.fn().mockReturnValue(query) } as unknown as Kysely<Database>
  const histogram = { enable: vi.fn(), disable: vi.fn(), reset: vi.fn(), max: 17_000_000,
    percentile: vi.fn((percentile: number) => percentile === 50 ? 2_500_000 : 11_000_000) }
  const createEventLoopDelayMonitor = vi.fn(() => histogram)
  const service = new RuntimeInstanceHeartbeatService({ runtimeRole, processName: 'test-runtime', refreshIntervalMs: 15_000 },
    { db, now: () => new Date(), createEventLoopDelayMonitor })
  return { service, execute, histogram, createEventLoopDelayMonitor, query }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('worker event-loop heartbeat metric', () => {
  it('uses the existing timer, logs nanoseconds as milliseconds at most once a minute, and stops monitoring', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-23T09:00:00Z'))
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const { service, histogram, createEventLoopDelayMonitor, query } = setup()
    try {
      await service.start()
      await service.start()
      expect(createEventLoopDelayMonitor).toHaveBeenCalledTimes(1)
      expect(histogram.enable).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(59_999)
      expect(log).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await service.refresh()
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('[runtime-heartbeat] event-loop lag', {
        instance_id: service.getRuntimeInstanceId(), process_name: 'test-runtime',
        event_loop_delay_ms: { p50: 2.5, p99: 11, max: 17 },
      })
      expect(histogram.reset).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(log).toHaveBeenCalledTimes(2)
      expect(histogram.reset).toHaveBeenCalledTimes(2)
      expect(query.values.mock.calls.every(([row]) => !('event_loop_delay_ms' in row.config))).toBe(true)
    } finally { await service.stop() }
    expect(histogram.disable).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    await service.refresh()
    expect(log).toHaveBeenCalledTimes(2)
  })

  it('does not allocate a monitor for Core API', async () => {
    vi.useFakeTimers()
    const { service, createEventLoopDelayMonitor } = setup('core_api')
    try {
      await service.start()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(createEventLoopDelayMonitor).not.toHaveBeenCalled()
    } finally { await service.stop() }
  })

  it('keeps the heartbeat running if optional monitor initialization fails', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { service, histogram } = setup()
    histogram.enable.mockImplementationOnce(() => { throw new Error('monitor start failed') })
    await service.start()
    expect(histogram.disable).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
    await service.refresh()
    expect(histogram.percentile).not.toHaveBeenCalled()
    await service.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['sample', 'log'])('still writes the heartbeat if metric %s fails', async failure => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const { service, histogram, execute } = setup()
    try {
      await service.start()
      if (failure === 'sample') histogram.percentile.mockImplementationOnce(() => { throw new Error('sample failed') })
      else log.mockImplementationOnce(() => { throw new Error('log failed') })
      vi.setSystemTime(new Date(Date.now() + 60_000))
      await service.refresh()
      expect(execute).toHaveBeenCalledTimes(3)
    } finally { await service.stop() }
  })

  it('retains genuine heartbeat database startup failures without allocating a monitor', async () => {
    vi.useFakeTimers()
    const { service, execute, createEventLoopDelayMonitor } = setup()
    execute.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(service.start()).rejects.toThrow('database unavailable')
    expect(createEventLoopDelayMonitor).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retains genuine database shutdown failures even if optional monitor cleanup fails', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { service, execute, histogram } = setup()
    await service.start()
    histogram.disable.mockImplementationOnce(() => { throw new Error('monitor cleanup failed') })
    execute.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(service.stop()).rejects.toThrow('database unavailable')
    expect(histogram.disable).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
