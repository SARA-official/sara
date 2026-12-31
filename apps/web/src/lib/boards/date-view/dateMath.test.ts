import { describe, expect, it } from 'vitest'
import {
  addCivilDays,
  addCivilMonths,
  instantCivilDate,
  isCivilDate,
  monthWindow,
  moveInstantToCivilDay,
  visibleWindow,
  windowDays,
  zonedDayStartUtc,
} from './dateMath'

describe('Board date view civil time', () => {
  it('keeps date-only values on their named day and moves through leap days', () => {
    expect(isCivilDate('2024-02-29')).toBe(true)
    expect(isCivilDate('2025-02-29')).toBe(false)
    expect(addCivilDays('2024-02-28', 1)).toBe('2024-02-29')
    expect(addCivilDays('2024-02-29', 1)).toBe('2024-03-01')
    expect(addCivilMonths('2024-01-31', 1)).toBe('2024-02-29')
    expect(monthWindow('2024-12-31')).toEqual({
      start: '2024-12-01',
      endExclusive: '2025-01-01',
    })
    expect(windowDays(visibleWindow('timeline', '2024-02-28'))).toHaveLength(14)
  })

  it('uses half-open instant boundaries across spring and autumn DST', () => {
    expect(zonedDayStartUtc('2026-03-08', 'America/New_York')).toBe('2026-03-08T05:00:00.000Z')
    expect(zonedDayStartUtc('2026-03-09', 'America/New_York')).toBe('2026-03-09T04:00:00.000Z')
    expect(zonedDayStartUtc('2026-11-01', 'America/New_York')).toBe('2026-11-01T04:00:00.000Z')
    expect(zonedDayStartUtc('2026-11-02', 'America/New_York')).toBe('2026-11-02T05:00:00.000Z')
    expect(instantCivilDate('2026-03-09T03:59:59.999Z', 'America/New_York')).toBe('2026-03-08')
    expect(instantCivilDate('2026-03-09T04:00:00.000Z', 'America/New_York')).toBe('2026-03-09')
  })

  it('builds Monday weeks and agenda windows in civil days, including DST date changes', () => {
    expect(visibleWindow('calendar', '2026-03-11', 'week')).toEqual({
      start: '2026-03-09',
      endExclusive: '2026-03-16',
    })
    expect(visibleWindow('calendar', '2026-03-08', 'agenda')).toEqual({
      start: '2026-03-08',
      endExclusive: '2026-04-07',
    })
    expect(windowDays(visibleWindow('calendar', '2026-03-08', 'month'))).toHaveLength(31)
  })

  it('preserves a datetime wall clock across DST and handles a missing spring-forward time', () => {
    expect(
      moveInstantToCivilDay('2026-03-07T07:30:00.000Z', '2026-03-09', 'America/New_York')
    ).toBe('2026-03-09T06:30:00.000Z')
    expect(
      moveInstantToCivilDay('2026-03-07T07:30:00.000Z', '2026-03-08', 'America/New_York')
    ).toBe('2026-03-08T07:00:00.000Z')
  })
})
