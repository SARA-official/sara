import { describe, expect, it } from 'vitest'

import { formats, formatDisplayStamp, STAMP } from '../formats'

const VIENNA = 'Europe/Vienna'
// 2027-01-15 12:00 in Vienna
const now = new Date('2027-01-15T11:00:00Z')
const stamp = (value: string, at: Date = now, locale = 'de') =>
  formatDisplayStamp(locale, value, VIENNA, { now: at })

describe('formatDisplayStamp', () => {
  it('shows the time only for today', () => {
    expect(stamp('2027-01-15T08:05:00Z')).toBe('09:05')
  })

  it('adds day and month for another day of this year', () => {
    expect(stamp('2027-01-14T13:05:00Z')).toBe('14.01., 14:05')
    expect(stamp('2027-03-02T13:05:00Z')).toBe('02.03., 14:05')
  })

  it('adds the year for another year', () => {
    expect(stamp('2026-12-31T13:05:00Z')).toBe('31.12.2026, 14:05')
  })

  it('judges the day in the user time zone, not in UTC', () => {
    // 23:30 UTC on the 14th is already the 15th in Vienna.
    expect(stamp('2027-01-14T23:30:00Z')).toBe('00:30')
    expect(stamp('2027-01-14T22:30:00Z')).toBe('14.01., 23:30')
  })

  it('judges the year in the user time zone', () => {
    const newYear = new Date('2026-12-31T23:30:00Z') // 2027-01-01 00:30 in Vienna
    expect(stamp('2026-12-31T23:10:00Z', newYear)).toBe('00:10')
    expect(stamp('2026-12-31T22:10:00Z', newYear)).toBe('31.12.2026, 23:10')
  })

  it('follows the UI language and keeps a broken value visible', () => {
    expect(stamp('2026-12-31T13:05:00Z', now, 'en')).toContain('2026')
    expect(stamp('not a date')).toBe('not a date')
  })

  it('keeps the look a place had and only leaves the year out', () => {
    const styled = (value: string, style: Intl.DateTimeFormatOptions, separator?: string) =>
      formatDisplayStamp('de', value, VIENNA, { now, style, separator })
    expect(styled('2027-01-02T15:00:00Z', formats.dateTime.long, ' · ')).toBe('2. Jänner · 16:00')
    expect(styled('2026-01-02T15:00:00Z', formats.dateTime.long, ' · ')).toBe('2. Jänner 2026 · 16:00')
    expect(styled('2027-01-15T08:05:00Z', formats.dateTime.long, ' · ')).toBe('09:05')
    expect(styled('2027-03-02T13:05:00Z', STAMP.medium)).toBe('02.03., 14:05')
    expect(styled('2026-03-02T13:05:00Z', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })).toContain('2026')
    expect(styled('2027-03-02T13:05:00Z', STAMP.clockShort)).toBe('02.03., 14:05')
    expect(styled('2027-03-02T13:05:00Z', formats.dateTime.weekday, ' ')).toBe('Di 02.03. 14:05')
    expect(
      formatDisplayStamp('en', '2027-03-02T13:05:00Z', VIENNA, { now, style: STAMP.medium, plain: true })
    ).toMatch(/^Mar 2, 2:05\sPM$/)
  })
})
