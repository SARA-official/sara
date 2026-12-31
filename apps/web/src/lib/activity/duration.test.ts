import { describe, expect, it } from 'vitest'
import { ActivityDurationTracker } from './duration'

describe('ActivityDurationTracker', () => {
  it('splits a long gap at the idle threshold', () => {
    const tracker = new ActivityDurationTracker(0, 90_000)
    expect(tracker.snapshot(120_000)).toEqual({
      durationMs: 120_000,
      activeDurationMs: 90_000,
      idleDurationMs: 30_000,
      wallDurationMs: 120_000,
    })
  })

  it('excludes hidden time while preserving wall duration', () => {
    const tracker = new ActivityDurationTracker(0, 90_000)
    tracker.hide(10_000)
    tracker.show(50_000)
    expect(tracker.snapshot(60_000)).toEqual({
      durationMs: 20_000,
      activeDurationMs: 20_000,
      idleDurationMs: 0,
      wallDurationMs: 60_000,
    })
  })
})
