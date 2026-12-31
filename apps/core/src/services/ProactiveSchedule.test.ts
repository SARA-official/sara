import { describe, expect, it } from 'vitest'
import { nextProactiveWake, proactiveScheduleAllowsNow, type ProactiveScheduleProfile, type ProactiveScheduleSettings } from './ProactiveSchedule'

const zone = 'Europe/Vienna'
const profile: ProactiveScheduleProfile = { timezone: zone, language: 'de',
  holidays: { regions: ['AT'] }, working_hours: { days: [1, 2, 3, 4, 5], from: '07:00', to: '19:00' } }
const work: ProactiveScheduleSettings = { interval_minutes: 30, schedule: {
  mode: 'interval', interval_minutes: 30, working_hours_only: true, morning_pass_at: '05:30',
} }
const next = (settings: ProactiveScheduleSettings, after: string, selectedProfile = profile, timeZone = zone) =>
  nextProactiveWake(settings, new Date(after), selectedProfile, timeZone)?.toISOString() ?? null
function collect(settings: ProactiveScheduleSettings, after: string, until: string, selectedProfile = profile): Date[] {
  const end = Date.parse(until), result: Date[] = []
  let previous = new Date(after)
  for (;;) {
    const value = nextProactiveWake(settings, previous, selectedProfile, selectedProfile.timezone || zone)
    if (!value || value.getTime() >= end) return result
    if (value.getTime() <= previous.getTime()) throw new Error('Schedule did not advance')
    result.push(value); previous = value
  }
}

describe('9.8 explicit cadence mechanism without activated defaults', () => {
  it.each([15, 30, 60, 120, 240, 1440, null] as const)('preserves the exact legacy interval %s even across DST/weekends/holidays', interval_minutes => {
    for (const after of ['2026-11-07T20:00:00Z', '2026-12-08T12:00:00Z', '2026-03-29T00:45:00Z']) {
      expect(next({ interval_minutes }, after, { timezone: 'invalid/timezone', working_hours: { days: [] } }))
        .toBe(interval_minutes === null ? null : new Date(Date.parse(after) + interval_minutes * 60_000).toISOString())
    }
  })

  it('keeps explicit round-the-clock intervals unrestricted without loading fallback working hours', () => {
    const settings: ProactiveScheduleSettings = { interval_minutes: 5, schedule: {
      mode: 'interval', interval_minutes: 30, working_hours_only: false,
    } }
    expect(next(settings, '2026-12-08T20:00:00Z', { ...profile, working_hours: { days: [], from: 'bad', to: 'bad' } }))
      .toBe('2026-12-08T20:30:00.000Z')
  })

  it('does not schedule Saturday, the Austrian 8 December holiday or outside working hours', () => {
    expect(next(work, '2026-11-06T19:00:00Z')).toBe('2026-11-09T04:30:00.000Z')
    expect(next(work, '2026-11-07T00:00:00Z')).toBe('2026-11-09T04:30:00.000Z')
    expect(next(work, '2026-12-08T00:00:00Z')).toBe('2026-12-09T04:30:00.000Z')
    expect(next(work, '2026-12-07T19:00:00Z')).toBe('2026-12-09T04:30:00.000Z')
  })

  it('gives exactly 24 half-hour working slots plus one selected morning pass on a weekday', () => {
    const wakes = collect(work, '2026-11-04T00:00:00+01:00', '2026-11-05T00:00:00+01:00')
    expect(wakes).toHaveLength(25)
    expect(wakes[0]!.toISOString()).toBe('2026-11-04T04:30:00.000Z')
    expect(wakes[1]!.toISOString()).toBe('2026-11-04T06:00:00.000Z')
    expect(wakes[24]!.toISOString()).toBe('2026-11-04T17:30:00.000Z')
    expect(new Set(wakes.map(value => value.getTime())).size).toBe(25)
  })

  it('uses 07–19 only when working-hours scheduling was explicitly selected and profile hours are absent', () => {
    const withoutHours: ProactiveScheduleProfile = { timezone: zone, holidays: { regions: ['AT'] } }
    const explicit = { ...work, schedule: { ...work.schedule!, morning_pass_at: undefined } }
    expect(next(explicit, '2026-11-04T05:59:00Z', withoutHours)).toBe('2026-11-04T06:00:00.000Z')
    expect(next({ interval_minutes: 30 }, '2026-11-04T05:59:00Z', withoutHours)).toBe('2026-11-04T06:29:00.000Z')
    expect(collect(explicit, '2026-11-04T00:00:00+01:00', '2026-11-05T00:00:00+01:00', withoutHours)).toHaveLength(24)
  })

  it('honors custom profile times/days and an explicitly empty set of working days', () => {
    const selected = { ...work, schedule: { ...work.schedule!, interval_minutes: 15 as const, morning_pass_at: undefined } }
    const custom = { ...profile, working_hours: { days: [3], from: '08:15', to: '09:00' } }
    expect(collect(selected, '2026-11-04T00:00:00+01:00', '2026-11-05T00:00:00+01:00', custom)
      .map(value => value.toISOString())).toEqual(['2026-11-04T07:15:00.000Z', '2026-11-04T07:30:00.000Z', '2026-11-04T07:45:00.000Z'])
    expect(next(selected, '2026-11-05T06:00:00Z', custom)).toBe('2026-11-11T07:15:00.000Z')
    expect(next(work, '2026-11-04T06:00:00Z', { ...profile, working_hours: { days: [] } })).toBeNull()
  })

  it('supports an explicit daily clock independently from a null legacy interval', () => {
    const daily: ProactiveScheduleSettings = { interval_minutes: null, schedule: { mode: 'daily',
      daily_at: '08:00', working_hours_only: true } }
    expect(next(daily, '2026-12-08T00:00:00Z')).toBe('2026-12-09T07:00:00.000Z')
    expect(next(daily, '2026-12-09T07:00:00Z')).toBe('2026-12-10T07:00:00.000Z')
    expect(next({ ...daily, schedule: { ...daily.schedule!, working_hours_only: false } }, '2026-12-08T00:00:00Z'))
      .toBe('2026-12-08T07:00:00.000Z')
  })

  it('keeps daily wall time through the existing DST gap/repeated-hour semantics', () => {
    const daily: ProactiveScheduleSettings = { interval_minutes: null, schedule: { mode: 'daily', interval_minutes: 30,
      daily_at: '02:30', working_hours_only: false } }
    expect(next(daily, '2026-03-29T00:00:00Z')).toBe('2026-03-29T01:30:00.000Z')
    expect(next(daily, '2026-10-25T00:00:00Z')).toBe('2026-10-25T00:30:00.000Z')
    expect(next(daily, '2026-10-25T00:30:00Z')).toBe('2026-10-26T01:30:00.000Z')
  })

  it('deduplicates a daily/morning clock and honors the selected timezone including fractional offsets', () => {
    const settings: ProactiveScheduleSettings = { interval_minutes: null, schedule: { mode: 'daily', interval_minutes: 30,
      daily_at: '08:00', morning_pass_at: '08:00', working_hours_only: false } }
    const kathmandu = { timezone: 'Asia/Kathmandu', holidays: { regions: [] }, working_hours: { days: [1, 2, 3, 4, 5] } }
    expect(next(settings, '2026-11-04T00:00:00Z', kathmandu, kathmandu.timezone)).toBe('2026-11-04T02:15:00.000Z')
    expect(collect(settings, '2026-11-04T00:00:00+05:45', '2026-11-05T00:00:00+05:45', kathmandu)).toHaveLength(1)
  })

  it('does not miss a selected morning pass just after midnight before the next elapsed interval', () => {
    const settings: ProactiveScheduleSettings = { interval_minutes: 30, schedule: { mode: 'interval', interval_minutes: 30,
      working_hours_only: false, morning_pass_at: '00:15' } }
    expect(next(settings, '2026-11-03T22:55:00Z')).toBe('2026-11-03T23:15:00.000Z')
    expect(next(settings, '2026-11-03T23:15:00Z')).toBe('2026-11-03T23:45:00.000Z')
  })

  it('reports invalid or contradictory explicit clocks instead of searching forever or changing defaults', () => {
    expect(() => next({ ...work, schedule: { ...work.schedule!, mode: 'daily', daily_at: '20:00' } }, '2026-11-04T00:00:00Z'))
      .toThrow('PROACTIVE_SCHEDULE_DAILY_TIME_OUTSIDE_WORKING_HOURS')
    expect(() => next(work, '2026-11-04T00:00:00Z', { ...profile, working_hours: { from: '19:00', to: '07:00' } }))
      .toThrow('PROACTIVE_SCHEDULE_WORKING_HOURS_INVALID')
    expect(() => next({ ...work, schedule: { ...work.schedule!, morning_pass_at: 'not-a-clock' } }, '2026-11-04T00:00:00Z'))
      .toThrow('PROACTIVE_SCHEDULE_CLOCK_INVALID')
  })

  it('does not turn an old Friday due timestamp into a Saturday/holiday/night wake', () => {
    for (const now of ['2026-11-07T10:00:00Z', '2026-12-08T10:00:00Z', '2026-11-04T19:00:00Z'])
      expect(proactiveScheduleAllowsNow(work, new Date(now), profile)).toBe(false)
    expect(proactiveScheduleAllowsNow(work, new Date('2026-11-04T06:00:00Z'), profile)).toBe(true)
    expect(proactiveScheduleAllowsNow(work, new Date('2026-11-04T17:59:59Z'), profile)).toBe(true)
    expect(proactiveScheduleAllowsNow(work, new Date('2026-11-04T18:00:00Z'), profile)).toBe(false)
    expect(proactiveScheduleAllowsNow({ interval_minutes: 30 }, new Date('2026-11-07T20:00:00Z'), profile)).toBe(true)
  })

  it('admits only the explicitly selected morning minute as a workday exception, and ordinary inside-hours mornings', () => {
    expect(proactiveScheduleAllowsNow(work, new Date('2026-11-04T04:29:59Z'), profile)).toBe(false)
    expect(proactiveScheduleAllowsNow(work, new Date('2026-11-04T04:30:00Z'), profile)).toBe(true)
    expect(proactiveScheduleAllowsNow(work, new Date('2026-11-04T04:30:59.999Z'), profile)).toBe(true)
    expect(proactiveScheduleAllowsNow(work, new Date('2026-11-04T04:31:00Z'), profile)).toBe(false)
    expect(proactiveScheduleAllowsNow(work, new Date('2026-11-07T04:30:00Z'), profile)).toBe(false)
    expect(proactiveScheduleAllowsNow(work, new Date('2026-12-08T04:30:00Z'), profile)).toBe(false)
    const inside = { ...work, schedule: { ...work.schedule!, morning_pass_at: '08:00' } }
    expect(proactiveScheduleAllowsNow(inside, new Date('2026-11-04T07:00:00Z'), profile)).toBe(true)
    expect(proactiveScheduleAllowsNow(inside, new Date('2026-11-04T07:01:00Z'), profile)).toBe(true)
  })

  it('keeps the selected morning exception on the same DST occurrence as its scheduled wake', () => {
    const sunday = { ...profile, holidays: { regions: [] }, working_hours: { days: [0], from: '07:00', to: '19:00' } }
    const settings = { ...work, schedule: { ...work.schedule!, morning_pass_at: '02:30' } }
    expect(proactiveScheduleAllowsNow(settings, new Date('2026-03-29T01:30:00Z'), sunday)).toBe(true)
    expect(proactiveScheduleAllowsNow(settings, new Date('2026-03-29T01:31:00Z'), sunday)).toBe(false)
    expect(proactiveScheduleAllowsNow(settings, new Date('2026-10-25T00:30:00Z'), sunday)).toBe(true)
    expect(proactiveScheduleAllowsNow(settings, new Date('2026-10-25T01:30:00Z'), sunday)).toBe(false)
  })

})
