import { describe, expect, it } from 'vitest'
import { parseScheduleDraft, scheduleDraft } from './TodayEditorialSettings'

describe('System C schedule draft', () => {
  it('cadence is OFF unless the stored schedule says enabled: true', () => {
    expect(scheduleDraft(undefined).enabled).toBe(false)
    expect(scheduleDraft({ schedule: { enabled: false } }).enabled).toBe(false)
    expect(scheduleDraft({ schedule: { enabled: true } }).enabled).toBe(true)
  })
  it('reads stored limits and applies Core defaults', () => {
    expect(scheduleDraft({ schedule: { max_runs_per_day: 6, daily_limit_usd: 5, min_interval_minutes: 10, max_tokens_per_day: 1200000 } })).toEqual({
      enabled: false, maxRuns: '6', maxTokens: '1200000', intervalMinutes: '10', limitUsd: '5',
    })
  })
  it('accepts exactly what Core accepts', () => {
    const ok = { enabled: false, maxRuns: '16', maxTokens: '1200000', intervalMinutes: '10', limitUsd: '5,5' }
    expect(parseScheduleDraft(ok)).toEqual({ enabled: false, max_runs_per_day: 16, max_tokens_per_day: 1200000, min_interval_minutes: 10, daily_limit_usd: 5.5 })
    expect(parseScheduleDraft({ ...ok, maxRuns: '17' })).toBeNull()
    expect(parseScheduleDraft({ ...ok, maxRuns: '0' })).toBeNull()
    expect(parseScheduleDraft({ ...ok, intervalMinutes: '9' })).toBeNull()
    expect(parseScheduleDraft({ ...ok, limitUsd: '0' })).toBeNull()
    expect(parseScheduleDraft({ ...ok, limitUsd: 'abc' })).toBeNull()
  })
})
