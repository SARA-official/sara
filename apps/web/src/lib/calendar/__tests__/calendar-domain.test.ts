import { describe, expect, it } from 'vitest'
import {
  addDays,
  addMonths,
  getMonthMatrix,
  getEventDayKeys,
  getRangeForView,
  getWeekDays,
  isSameDay,
  moveAnchorDate,
  startOfWeek,
} from '@/lib/calendar'

describe('calendar domain helpers', () => {
  it('builds a stable 6x7 month matrix', () => {
    const matrix = getMonthMatrix(new Date('2026-02-15T12:00:00.000Z'))

    expect(matrix).toHaveLength(6)
    expect(matrix.every((week) => week.length === 7)).toBe(true)
  })

  it('moves anchor date according to selected view', () => {
    const anchor = new Date('2026-02-10T00:00:00.000Z')

    expect(moveAnchorDate('day', anchor, 1).toISOString()).toBe(addDays(anchor, 1).toISOString())
    expect(moveAnchorDate('week', anchor, -1).toISOString()).toBe(addDays(anchor, -7).toISOString())
    expect(moveAnchorDate('month', anchor, 1).toISOString()).toBe(
      addMonths(anchor, 1).toISOString()
    )
  })

  it('clamps month navigation to the target month end', () => {
    const anchor = new Date('2026-01-31T12:00:00.000Z')

    expect(addMonths(anchor, 1).toISOString()).toBe('2026-02-28T12:00:00.000Z')
    expect(moveAnchorDate('month', anchor, 1).toISOString()).toBe('2026-02-28T12:00:00.000Z')
  })

  it('returns correct range boundaries for month/week/day views', () => {
    const anchor = new Date('2026-02-10T12:00:00.000Z')

    const monthRange = getRangeForView('month', anchor)
    const weekRange = getRangeForView('week', anchor)
    const dayRange = getRangeForView('day', anchor)

    expect(monthRange.start.getDate()).toBe(1)
    expect(monthRange.end.getMonth()).toBe(anchor.getMonth())

    const weekStart = startOfWeek(anchor)
    expect(isSameDay(weekRange.start, weekStart)).toBe(true)
    expect(getWeekDays(anchor).some((d) => isSameDay(d, weekRange.end))).toBe(true)

    expect(isSameDay(dayRange.start, anchor)).toBe(true)
    expect(isSameDay(dayRange.end, anchor)).toBe(true)
  })

  it('uses date-only fields for all-day event day expansion', () => {
    const keys = getEventDayKeys({
      id: 'holiday',
      tenant_id: 'tenant',
      user_id: 'user',
      provider_id: 'google',
      provider_event_id: 'provider-event',
      title: 'Nationalfeiertag',
      start_time: '2025-10-26T00:00:00.000Z',
      end_time: '2025-10-26T23:59:59.999Z',
      start_date: '2025-10-26',
      end_date: '2025-10-26',
      all_day: true,
      status: 'confirmed',
      created_at: '2025-10-01T00:00:00.000Z',
      updated_at: '2025-10-01T00:00:00.000Z',
    })

    expect(keys).toEqual(['2025-10-26'])
  })
})
