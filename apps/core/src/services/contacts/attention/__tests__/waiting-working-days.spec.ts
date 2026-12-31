import { describe, expect, it } from 'vitest'
import {
  isWorkingDay,
  localDate,
  overdueAtInstant,
  safeTimeZone,
  workingDaysBetween,
} from '../rules/workingDays'

const BERLIN = 'Europe/Berlin'

describe('D3 working-day arithmetic', () => {
  it('reads the local calendar date in the tenant time zone, not in UTC', () => {
    // 23:30 UTC on a Sunday is already Monday in Berlin (UTC+1), and still Sunday in New York.
    expect(localDate('2026-03-01T23:30:00.000Z', BERLIN)).toBe('2026-03-02')
    expect(localDate('2026-03-01T23:30:00.000Z', 'America/New_York')).toBe('2026-03-01')
    expect(localDate('2026-03-01T23:30:00.000Z', 'UTC')).toBe('2026-03-01')
  })

  it('counts Monday to Friday only', () => {
    expect(isWorkingDay('2026-03-02')).toBe(true) // Monday
    expect(isWorkingDay('2026-03-06')).toBe(true) // Friday
    expect(isWorkingDay('2026-03-07')).toBe(false) // Saturday
    expect(isWorkingDay('2026-03-08')).toBe(false) // Sunday
  })

  it('counts the working dates after the message up to and including today', () => {
    const monday = '2026-03-02T09:00:00.000Z'
    expect(workingDaysBetween(monday, '2026-03-02T22:00:00.000Z', BERLIN)).toBe(0)
    expect(workingDaysBetween(monday, '2026-03-03T08:00:00.000Z', BERLIN)).toBe(1)
    expect(workingDaysBetween(monday, '2026-03-05T08:00:00.000Z', BERLIN)).toBe(3)
  })

  it('skips the weekend: a Friday message is 1 working day old on Monday', () => {
    const friday = '2026-03-06T15:00:00.000Z'
    expect(workingDaysBetween(friday, '2026-03-07T15:00:00.000Z', BERLIN)).toBe(0)
    expect(workingDaysBetween(friday, '2026-03-08T15:00:00.000Z', BERLIN)).toBe(0)
    expect(workingDaysBetween(friday, '2026-03-09T08:00:00.000Z', BERLIN)).toBe(1)
    expect(workingDaysBetween(friday, '2026-03-11T08:00:00.000Z', BERLIN)).toBe(3)
  })

  it('never goes negative and treats a later instant on the same day as 0', () => {
    expect(workingDaysBetween('2026-03-05T10:00:00.000Z', '2026-03-01T10:00:00.000Z', BERLIN)).toBe(
      0
    )
    expect(workingDaysBetween('2026-03-05T06:00:00.000Z', '2026-03-05T22:00:00.000Z', BERLIN)).toBe(
      0
    )
  })

  it('crosses a DST change without losing or inventing a day', () => {
    // Europe/Berlin moves to summer time in the night of 2026-03-29.
    expect(workingDaysBetween('2026-03-26T09:00:00.000Z', '2026-03-31T09:00:00.000Z', BERLIN)).toBe(
      3
    )
  })

  it('reports the instant at which the grace window is exceeded', () => {
    // A Friday message with a 2-working-day grace becomes overdue at the start of Wednesday.
    const due = overdueAtInstant('2026-03-06T15:00:00.000Z', 2, BERLIN)
    expect(localDate(due, BERLIN)).toBe('2026-03-11')
    expect(workingDaysBetween('2026-03-06T15:00:00.000Z', due, BERLIN)).toBe(3)
    const before = new Date(Date.parse(due) - 1000).toISOString()
    expect(workingDaysBetween('2026-03-06T15:00:00.000Z', before, BERLIN)).toBe(2)
  })

  it('falls back to UTC for a zone Core cannot format with', () => {
    expect(safeTimeZone('Europe/Berlin')).toBe('Europe/Berlin')
    expect(safeTimeZone('Nowhere/Imaginary')).toBe('UTC')
    expect(safeTimeZone(null)).toBe('UTC')
    expect(safeTimeZone('   ')).toBe('UTC')
  })
})
