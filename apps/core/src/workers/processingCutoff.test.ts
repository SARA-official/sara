import { describe, expect, it, vi } from 'vitest'
import {
  assertDemoProcessingCutoff,
  isAfterBackgroundProcessingCutoff,
  isCalendarEventAfterBackgroundProcessingCutoff,
  runAfterBackgroundProcessingCutoff,
} from './processingCutoff'

const cutoff = '2026-09-29T08:20:00Z'
const cutoffMs = Date.parse(cutoff)

describe('background processing cutoff', () => {
  it('keeps the Demo source-time cutoff root-managed when worker_runtime settings load', () => {
    expect(
      assertDemoProcessingCutoff({
        runtimeEnvironment: 'demo',
        renderedCutoff: cutoff,
        effectiveCutoff: cutoff,
      })
    ).toBeUndefined()
    expect(() =>
      assertDemoProcessingCutoff({
        runtimeEnvironment: 'demo',
        renderedCutoff: cutoff,
        effectiveCutoff: '2026-09-01T00:00:00Z',
      })
    ).toThrow(/worker_runtime cutoff override differs/)
    expect(() =>
      assertDemoProcessingCutoff({ runtimeEnvironment: 'demo', renderedCutoff: undefined })
    ).toThrow(/requires a root-managed background processing cutoff/)
    expect(
      assertDemoProcessingCutoff({
        runtimeEnvironment: 'dev',
        renderedCutoff: undefined,
        effectiveCutoff: '2026-09-01T00:00:00Z',
      })
    ).toBeUndefined()
  })

  it('keeps existing behavior when the cutoff is unset', async () => {
    expect(isAfterBackgroundProcessingCutoff(cutoffMs - 1)).toBe(true)
    expect(isAfterBackgroundProcessingCutoff(undefined)).toBe(true)

    const process = vi.fn(async () => 'processed')
    const result = await runAfterBackgroundProcessingCutoff(
      { timestamp: cutoffMs - 1, log: vi.fn() },
      undefined,
      process
    )

    expect(result).toBe('processed')
    expect(process).toHaveBeenCalledOnce()
  })

  it('rejects queue jobs before and exactly at the fixed cutoff', async () => {
    for (const timestamp of [cutoffMs - 1, cutoffMs]) {
      const log = vi.fn()
      const process = vi.fn(async () => 'processed')
      const result = await runAfterBackgroundProcessingCutoff({ timestamp, log }, cutoff, process)

      expect(result).toEqual({
        skipped: true,
        reason: 'before_processing_cutoff',
        cutoff,
      })
      expect(process).not.toHaveBeenCalled()
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`timestamp=${timestamp}`))
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`cutoff=${cutoff}`))
    }
  })

  it('allows a queue job strictly after the cutoff', async () => {
    const process = vi.fn(async () => 'processed')
    await expect(
      runAfterBackgroundProcessingCutoff({ timestamp: cutoffMs + 1, log: vi.fn() }, cutoff, process)
    ).resolves.toBe('processed')
    expect(process).toHaveBeenCalledOnce()
  })

  it('fails closed when the cutoff is set but the immutable arrival time is unavailable', async () => {
    const log = vi.fn()
    const process = vi.fn(async () => 'processed')
    await expect(runAfterBackgroundProcessingCutoff({ log }, cutoff, process)).resolves.toEqual({
      skipped: true,
      reason: 'source_timestamp_unavailable',
      cutoff,
    })
    expect(process).not.toHaveBeenCalled()
  })

  it('compares immutable source timestamps and rejects malformed cutoff configuration', () => {
    expect(isAfterBackgroundProcessingCutoff(new Date(cutoffMs + 1), cutoff)).toBe(true)
    expect(isAfterBackgroundProcessingCutoff(cutoff, cutoff)).toBe(false)
    expect(isAfterBackgroundProcessingCutoff('not-a-date', cutoff)).toBe(false)
    expect(() => isAfterBackgroundProcessingCutoff(cutoffMs, '2026-09-29T10:20:00+02:00')).toThrow(
      /UTC ISO timestamp/
    )
  })
})

describe('calendar event processing cutoff', () => {
  const before = '2026-09-20T10:00:00Z'
  const after = '2026-09-30T10:00:00Z'

  it('keeps existing behavior when the cutoff is unset', () => {
    expect(isCalendarEventAfterBackgroundProcessingCutoff({ createdAt: before })).toBe(true)
  })

  it('passes events that were created, changed, or still occur after the cutoff', () => {
    expect(isCalendarEventAfterBackgroundProcessingCutoff({ createdAt: after }, cutoff)).toBe(true)
    expect(
      isCalendarEventAfterBackgroundProcessingCutoff(
        { createdAt: before, lastModifiedAt: after },
        cutoff
      )
    ).toBe(true)
    expect(
      isCalendarEventAfterBackgroundProcessingCutoff(
        { createdAt: before, lastModifiedAt: before, occursAt: '2026-10-01T10:00:00.0000000' },
        cutoff
      )
    ).toBe(true)
    expect(
      isCalendarEventAfterBackgroundProcessingCutoff(
        { createdAt: before, occursAt: before, openRecurrence: true },
        cutoff
      )
    ).toBe(true)
  })

  it('skips past events created and last changed before the cutoff, and unknown timestamps', () => {
    expect(
      isCalendarEventAfterBackgroundProcessingCutoff(
        { createdAt: before, lastModifiedAt: before, occursAt: before },
        cutoff
      )
    ).toBe(false)
    expect(isCalendarEventAfterBackgroundProcessingCutoff({}, cutoff)).toBe(false)
  })
})
