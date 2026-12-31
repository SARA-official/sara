import { describe, expect, it } from 'vitest'
import { resolveMicrosoftIsAllDay, withInheritedAllDay } from './calendarAllDayInheritance'

// The measured row shape on Demo (2026-10-01): a Graph delta occurrence of an all-day series.
const occurrence = {
  is_all_day: false,
  series_master_is_all_day: true,
  start_time: new Date('2026-10-03T00:00:00.000Z'),
  end_time: new Date('2026-10-04T00:00:00.000Z'),
  start_date: null,
  end_date: null,
  raw: {
    type: 'occurrence',
    start: { dateTime: '2026-10-03T00:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-10-04T00:00:00.0000000', timeZone: 'UTC' },
  },
}

describe('resolveMicrosoftIsAllDay', () => {
  it('uses the event flag when Graph sent it', () => {
    expect(resolveMicrosoftIsAllDay(false, { is_all_day: true })).toBe(false)
    expect(resolveMicrosoftIsAllDay(true, null)).toBe(true)
  })

  it('inherits the series master flag when Graph omitted it', () => {
    expect(resolveMicrosoftIsAllDay(undefined, { is_all_day: true })).toBe(true)
    expect(resolveMicrosoftIsAllDay(undefined, { is_all_day: false })).toBe(false)
    expect(resolveMicrosoftIsAllDay(undefined, null)).toBe(false)
  })
})

describe('withInheritedAllDay', () => {
  it('reads a single-day all-day occurrence as one date, end inclusive', () => {
    const row = withInheritedAllDay(occurrence)
    expect(row.is_all_day).toBe(true)
    expect(row.start_date).toBe('2026-10-03')
    expect(row.end_date).toBe('2026-10-03')
    expect(row.start_time).toBeNull()
    expect(row.end_time).toBeNull()
  })

  it('keeps a three-day all-day occurrence across a month boundary', () => {
    const row = withInheritedAllDay({
      ...occurrence,
      start_time: '2026-10-31T00:00:00.000Z',
      end_time: '2026-11-03T00:00:00.000Z',
    })
    expect(row.start_date).toBe('2026-10-31')
    expect(row.end_date).toBe('2026-11-02')
  })

  it('leaves rows alone that are not inherited all-day occurrences', () => {
    expect(withInheritedAllDay({ ...occurrence, series_master_is_all_day: false })).toEqual({
      ...occurrence,
      series_master_is_all_day: false,
    })
    expect(withInheritedAllDay({ ...occurrence, series_master_is_all_day: null }).is_all_day).toBe(
      false
    )
    // Graph said explicitly it is timed: trust it.
    const explicit = { ...occurrence, raw: { ...occurrence.raw, isAllDay: false } }
    expect(withInheritedAllDay(explicit)).toBe(explicit)
    // A timed occurrence of an all-day series (not midnight-aligned) stays timed.
    const timed = { ...occurrence, start_time: '2026-10-03T08:00:00.000Z' }
    expect(withInheritedAllDay(timed)).toBe(timed)
    // Already all-day rows pass through.
    const allDay = { ...occurrence, is_all_day: true }
    expect(withInheritedAllDay(allDay)).toBe(allDay)
  })
})
