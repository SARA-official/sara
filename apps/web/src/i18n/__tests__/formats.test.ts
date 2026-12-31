import { describe, expect, it } from 'vitest'
import {
  createCalendarDateFormatters,
  formatCurrency,
  formatCompactNumber,
  formatDisplayDate,
  formatDisplayTime,
  formatList,
  formatNumber,
  formatPercentage,
  formatRelative,
} from '../formats'

const VALUE = new Date('2026-08-06T13:05:00.000Z')
const CALENDAR_DATE = new Date(2026, 7, 6, 12)

describe('civil calendar date formats', () => {
  it('keeps the English and Austrian German calendar labels', () => {
    const english = createCalendarDateFormatters('en')
    expect(english.monthYear(CALENDAR_DATE)).toBe('August 2026')
    expect(english.weekdayShort(CALENDAR_DATE)).toBe('Thu')
    expect(english.dayNumber(CALENDAR_DATE)).toBe('6')
    expect(english.fullDate(CALENDAR_DATE)).toBe('Thursday, August 6, 2026')

    const german = createCalendarDateFormatters('de-AT')
    expect(german.monthYear(CALENDAR_DATE)).toBe('August 2026')
    expect(german.weekdayShort(CALENDAR_DATE)).toBe('Do')
    expect(german.dayNumber(CALENDAR_DATE)).toBe('6')
    expect(german.fullDate(CALENDAR_DATE)).toBe('Donnerstag, 6. August 2026')
  })

  it('uses host-local timezone by default and honors an explicit zone', () => {
    const value = new Date('2026-08-06T23:30:00.000Z')
    const local = createCalendarDateFormatters('en')
    expect(local.dayNumber(value)).toBe(
      new Intl.DateTimeFormat('en', { day: 'numeric' }).format(value)
    )
    expect(createCalendarDateFormatters('en', 'UTC').dayNumber(value)).toBe('6')
  })
})

describe('centralized display formats', () => {
  it('formats German dates, time, and numbers using de-AT', () => {
    expect(formatDisplayDate('de', VALUE, 'dense', 'UTC')).toBe('06.08.2026')
    expect(formatDisplayDate('de', VALUE, 'long', 'UTC')).toBe('6. August 2026')
    expect(formatDisplayTime('de', VALUE, 'UTC')).toMatch(/^13:05(?: Uhr)?$/)
    expect(formatNumber('de', 1234.56)).toBe('1.234,56')
  })

  it('formats English equivalents using en-GB', () => {
    expect(formatDisplayDate('en', VALUE, 'dense', 'UTC')).toBe('06/08/2026')
    expect(formatDisplayDate('en', VALUE, 'long', 'UTC')).toBe('6 August 2026')
    expect(formatDisplayTime('en', VALUE, 'UTC')).toBe('13:05')
    expect(formatNumber('en', 1234.56)).toBe('1,234.56')
  })

  it('formats relative time, percentages, currency, and lists', () => {
    expect(formatRelative('de', -1, 'day')).toBe('gestern')
    expect(formatPercentage('de', 0.125)).toBe('12,5 %')
    expect(formatCurrency('de', 12.5, 'EUR')).toContain('12,50')
    expect(formatList('en', ['A', 'B'])).toBe('A and B')
  })

  it('formats a day without its year, a short stamp, and a large number in words', () => {
    expect(formatDisplayDate('de', VALUE, 'dayMonth', 'UTC')).toBe('06.08.')
    expect(formatDisplayDate('en', VALUE, 'dayMonth', 'UTC')).toBe('06/08')
    expect(formatDisplayDate('de', VALUE, 'stamp', 'UTC')).toBe('06.08.26, 13:05')
    expect(formatCompactNumber('de', 1_000_000).replace(/\s/gu, ' ')).toBe('1 Mio.')
    expect(formatCompactNumber('en', 1_000_000)).toMatch(/^1m$/iu)
  })

  it('falls back safely for invalid time zones and currency codes', () => {
    expect(formatDisplayDate('en', VALUE, 'dense', 'not/a-zone')).toBe('06/08/2026')
    expect(formatCurrency('de', 12.5, 'not-a-currency')).toBe('12,5 not-a-currency')
  })
})
