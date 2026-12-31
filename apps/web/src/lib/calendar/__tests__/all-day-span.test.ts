import { afterAll, describe, expect, it } from 'vitest'
import type { CalendarEvent } from '@/lib/api/calendar'
import { segmentsForDay } from '@/lib/calendar/grid-math'
import { getEventDayKeys } from '@/lib/calendar'

/**
 * An all-day event covers exactly its `start_date`..`end_date` (end INCLUSIVE — the sync stores
 * provider exclusive ends minus one day) in every viewer time zone. Measured 2026-10-01: Microsoft
 * all-day occurrences reached the grid as TIMED UTC-midnight ranges and painted two cells in
 * Europe/Vienna; Core now serves them as all-day with dates, which is the shape pinned here.
 */

const originalTz = process.env.TZ
afterAll(() => {
  process.env.TZ = originalTz
})

function allDay(start: string, end: string): CalendarEvent {
  return {
    id: `${start}-${end}`,
    title: 'Tag der Deutschen Einheit',
    // What Core serves for an all-day row: UTC fallbacks plus the authoritative dates.
    start_time: `${start}T00:00:00.000Z`,
    end_time: `${end}T23:59:59.999Z`,
    start_date: start,
    end_date: end,
    all_day: true,
    status: 'confirmed',
  } as CalendarEvent
}

/** The month-grid days on which the event shows a chip. */
function cellsFor(event: CalendarEvent, from: string, days: number) {
  const hits: string[] = []
  const [y, m, d] = from.split('-').map(Number)
  for (let i = 0; i < days; i += 1) {
    const day = new Date(y, m - 1, d + i)
    const { allDay: chips, timed } = segmentsForDay([event], day)
    if (chips.length + timed.length > 0) {
      hits.push(
        `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
      )
    }
  }
  return hits
}

for (const tz of ['Europe/Vienna', 'America/New_York']) {
  describe(`all-day span in ${tz}`, () => {
    it('a single-day all-day event fills exactly one cell', () => {
      process.env.TZ = tz
      expect(cellsFor(allDay('2026-10-03', '2026-10-03'), '2026-09-28', 14)).toEqual(['2026-10-03'])
      expect(getEventDayKeys(allDay('2026-10-03', '2026-10-03'))).toEqual(['2026-10-03'])
    })

    it('a three-day all-day event fills exactly three cells', () => {
      process.env.TZ = tz
      expect(cellsFor(allDay('2026-10-06', '2026-10-08'), '2026-09-28', 21)).toEqual([
        '2026-10-06',
        '2026-10-07',
        '2026-10-08',
      ])
    })

    it('spans a month boundary without gaining a day', () => {
      process.env.TZ = tz
      expect(cellsFor(allDay('2026-10-31', '2026-10-31'), '2026-10-26', 14)).toEqual(['2026-10-31'])
      expect(cellsFor(allDay('2026-10-31', '2026-11-02'), '2026-10-26', 14)).toEqual([
        '2026-10-31',
        '2026-11-01',
        '2026-11-02',
      ])
    })

    it('ignores the UTC instants and trusts the dates', () => {
      process.env.TZ = tz
      // Across the DST switch (Vienna 25 Oct, New York 1 Nov) the date still owns the cell.
      expect(cellsFor(allDay('2026-10-25', '2026-10-25'), '2026-10-19', 14)).toEqual(['2026-10-25'])
      expect(cellsFor(allDay('2026-11-01', '2026-11-01'), '2026-10-26', 14)).toEqual(['2026-11-01'])
    })
  })
}

describe('the defect shape this guards against', () => {
  it('a timed UTC-midnight range paints two Vienna cells, so Core must serve it as all-day', () => {
    process.env.TZ = 'Europe/Vienna'
    const timed = {
      ...allDay('2026-10-03', '2026-10-03'),
      all_day: false,
      start_date: null,
      end_date: null,
      start_time: '2026-10-03T00:00:00.000Z',
      end_time: '2026-10-04T00:00:00.000Z',
    } as CalendarEvent
    expect(cellsFor(timed, '2026-09-28', 14)).toEqual(['2026-10-03', '2026-10-04'])
  })
})
