import { describe, expect, it } from 'vitest'
import type { CalendarDefinition, CalendarEvent } from '@/lib/api/calendar'
import {
  createRange,
  createTimeFormatter,
  currentTimeOffset,
  isEventEditable,
  layoutLanes,
  moveRange,
  normalizeHourWindow,
  placeInDay,
  resizeRange,
  segmentsForDay,
  snap,
} from '../grid-math'

const at = (day: number, hour: number, minute = 0) => new Date(2026, 8, day, hour, minute)
const range = (start: Date, end: Date) => ({ start, end })

const calendar = (overrides: Partial<CalendarDefinition>): CalendarDefinition => ({
  id: 'sara',
  provider: 'sara',
  provider_calendar_id: 'sara',
  name: 'SARA',
  account_label: null,
  account_email: null,
  color: null,
  foreground_color: null,
  is_default: true,
  is_primary: true,
  writable: true,
  visible_by_default: true,
  ...overrides,
})

const event = (overrides: Partial<CalendarEvent>): CalendarEvent => ({
  id: 'e',
  tenant_id: 't',
  user_id: 'u',
  provider_id: 'p',
  provider_event_id: 'e',
  title: 'Event',
  start_time: at(23, 9).toISOString(),
  end_time: at(23, 10).toISOString(),
  all_day: false,
  status: 'confirmed',
  calendar_id: 'sara',
  created_at: '',
  updated_at: '',
  ...overrides,
})

describe('snapping', () => {
  it('rounds to 15 minutes, or floors to the slot a press hit', () => {
    expect(snap(7)).toBe(0)
    expect(snap(8)).toBe(15)
    expect(snap(-8)).toBe(-15)
    expect(snap(29, 'floor')).toBe(15)
  })
})

describe('move and resize', () => {
  it('moves by snapped minutes and whole days, keeping the duration', () => {
    const moved = moveRange(range(at(23, 9), at(23, 10, 30)), 37, 1)
    expect(moved.start).toEqual(at(24, 9, 30))
    expect(moved.end).toEqual(at(24, 11))
  })

  it('resizes only the end and never below one snap step', () => {
    expect(resizeRange(range(at(23, 9), at(23, 10)), 22).end).toEqual(at(23, 10, 15))
    expect(resizeRange(range(at(23, 9), at(23, 10)), -180)).toEqual(range(at(23, 9), at(23, 9, 15)))
  })

  it('creates an hour from the pressed slot, or the dragged span in either direction', () => {
    expect(createRange(at(23, 0), 9 * 60 + 20)).toEqual(range(at(23, 9, 15), at(23, 10, 15)))
    expect(createRange(at(23, 0), 9 * 60, 11 * 60 + 5)).toEqual(range(at(23, 9), at(23, 11)))
    expect(createRange(at(23, 0), 11 * 60, 9 * 60 + 50)).toEqual(range(at(23, 9, 45), at(23, 11)))
  })
})

describe('placement', () => {
  it('clips a range to the day and the rendered hours', () => {
    expect(placeInDay(range(at(22, 22), at(23, 2)), at(23, 0))).toEqual({ top: 0, height: 120 })
    expect(placeInDay(range(at(23, 17), at(23, 21)), at(23, 0), 18)).toEqual({
      top: 17 * 60,
      height: 60,
    })
  })

  it('puts the now line at minutes-from-midnight and hides it past the last hour', () => {
    expect(currentTimeOffset(at(23, 13, 30), 24, 48)).toBe(13.5 * 48)
    expect(currentTimeOffset(at(23, 23), 22, 48)).toBeNull()
  })

  it('normalizes the hour window from settings', () => {
    expect(normalizeHourWindow(undefined, undefined)).toEqual({ startHour: 8, endHour: 24 })
    expect(normalizeHourWindow(20, 18)).toEqual({ startHour: 20, endHour: 21 })
  })
})

describe('overlap lanes', () => {
  const lay = (items: Array<[string, number, number]>) =>
    Object.fromEntries(
      layoutLanes(items.map(([item, top, height]) => ({ item, top, height }))).map((entry) => [
        entry.item,
        [entry.lane, entry.lanes, entry.span],
      ])
    )

  it('gives disjoint events the full width', () => {
    expect(
      lay([
        ['a', 0, 60],
        ['b', 60, 60],
      ])
    ).toEqual({ a: [0, 1, 1], b: [0, 1, 1] })
  })

  it('splits overlapping events and widens one into a lane that stays free', () => {
    // a 9-12, b 9-10, c 10-11: b and c share lane 1, a keeps lane 0.
    expect(
      lay([
        ['a', 540, 180],
        ['b', 540, 60],
        ['c', 600, 60],
      ])
    ).toEqual({ a: [0, 2, 1], b: [1, 2, 1], c: [1, 2, 1] })
    // Three start at 9:00; 'after' reuses lane 1 once 'short' ends and widens over the free lane 2.
    expect(
      lay([
        ['long', 540, 120],
        ['short', 540, 30],
        ['third', 540, 30],
        ['after', 580, 40],
      ])
    ).toEqual({ long: [0, 3, 1], short: [1, 3, 1], third: [2, 3, 1], after: [1, 3, 2] })
  })
})

describe('editability', () => {
  const calendars = new Map([
    ['sara', calendar({})],
    ['google', calendar({ id: 'google', provider: 'google' })],
    ['readonly', calendar({ id: 'readonly', writable: false })],
  ])

  it('lets only timed, single, confirmed SARA events on a writable calendar move', () => {
    expect(isEventEditable(event({}), calendars)).toBe(true)
    expect(isEventEditable(event({ all_day: true }), calendars)).toBe(false)
    expect(isEventEditable(event({ recurrence_rule: 'FREQ=WEEKLY' }), calendars)).toBe(false)
    expect(isEventEditable(event({ status: 'cancelled' }), calendars)).toBe(false)
    expect(isEventEditable(event({ calendar_id: 'google' }), calendars)).toBe(false)
    expect(isEventEditable(event({ calendar_id: 'readonly' }), calendars)).toBe(false)
  })
})

describe('segments', () => {
  it('splits all-day from timed and clips a multi-day event per day', () => {
    const events = [
      event({
        id: 'night',
        start_time: at(22, 22).toISOString(),
        end_time: at(23, 2).toISOString(),
      }),
      event({ id: 'offsite', all_day: true, start_date: '2026-09-22', end_date: '2026-09-24' }),
      event({
        id: 'ends-at-midnight',
        start_time: at(22, 20).toISOString(),
        end_time: at(23, 0).toISOString(),
      }),
    ]
    const monday = segmentsForDay(events, at(23, 12))
    expect(monday.allDay.map((e) => e.id)).toEqual(['offsite'])
    expect(monday.timed.map((entry) => entry.event.id)).toEqual(['night'])
    expect(monday.timed[0].range).toEqual(range(at(23, 0), at(23, 2)))
  })
})

describe('locale formatting', () => {
  it('follows the locale by default and the owner setting when forced', () => {
    const noon = at(23, 13, 5)
    expect(createTimeFormatter('de-AT', 'auto').time(noon)).toBe('13:05')
    expect(createTimeFormatter('en-GB', '12h').time(noon)).toMatch(/^1:05\s?pm$/i)
    expect(createTimeFormatter('en-GB', '24h').hour(9)).toBe('09')
  })
})
