/**
 * Pure geometry for the calendar grids: snapping, drag/resize arithmetic, overlap lanes, the
 * current-time position and time formatting. No DOM, no React — the components only feed pixels
 * in and read minutes out, so every rule here is provable in a unit test.
 */
import { addDays, addMinutes, differenceInMinutes, startOfDay } from 'date-fns'
import type { CalendarDefinition, CalendarEvent, CalendarTimeFormat } from '@/lib/api/calendar'
import { getEventSegmentForDay } from './presentation'

export const SNAP_MINUTES = 15
export const DEFAULT_EVENT_MINUTES = 60
const DAY_MINUTES = 24 * 60

export function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value))
}

/** Round to the nearest snap step; `floor` is used where a press must land in the slot it hit. */
export function snap(minutes: number, mode: 'round' | 'floor' = 'round', step = SNAP_MINUTES) {
  const fn = mode === 'floor' ? Math.floor : Math.round
  return fn(minutes / step) * step
}

export function pixelsToMinutes(pixels: number, hourHeight: number) {
  return (pixels / hourHeight) * 60
}

export function minutesOfDay(date: Date) {
  return date.getHours() * 60 + date.getMinutes()
}

export function normalizeHourWindow(startHour?: number, endHour?: number) {
  const start = Number.isFinite(startHour) ? clamp(Math.round(startHour as number), 0, 23) : 8
  const end = Number.isFinite(endHour) ? clamp(Math.round(endHour as number), 1, 24) : 24
  return { startHour: start, endHour: Math.max(end, start + 1) }
}

/** An event can be moved or resized only where SARA owns it and the change is unambiguous. */
export function isEventEditable(
  event: CalendarEvent,
  calendarsById: Map<string, CalendarDefinition>
) {
  if (event.all_day || event.status === 'cancelled' || event.recurrence_rule) return false
  const start = Date.parse(event.start_time)
  const end = Date.parse(event.end_time)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return false
  const calendar = calendarsById.get(event.calendar_id || '')
  return Boolean(calendar && calendar.provider === 'sara' && calendar.writable)
}

export interface TimeRange {
  start: Date
  end: Date
}

/** Move keeps the duration; minutes snap, days shift whole. */
export function moveRange(range: TimeRange, deltaMinutes: number, deltaDays: number): TimeRange {
  const duration = differenceInMinutes(range.end, range.start)
  const start = addMinutes(addDays(range.start, deltaDays), snap(deltaMinutes))
  return { start, end: addMinutes(start, duration) }
}

/** Resize moves only the end, snapped, never shorter than one snap step. */
export function resizeRange(range: TimeRange, deltaMinutes: number): TimeRange {
  const end = addMinutes(range.end, snap(deltaMinutes))
  const minEnd = addMinutes(range.start, SNAP_MINUTES)
  return { start: range.start, end: end < minEnd ? minEnd : end }
}

/** A press at `pressMinutes` on `day` creates from the slot it hit; a drag extends to `dragMinutes`. */
export function createRange(day: Date, pressMinutes: number, dragMinutes?: number): TimeRange {
  const anchor = clamp(snap(pressMinutes, 'floor'), 0, DAY_MINUTES - SNAP_MINUTES)
  const base = startOfDay(day)
  if (dragMinutes === undefined || Math.abs(dragMinutes - pressMinutes) < SNAP_MINUTES / 2) {
    return {
      start: addMinutes(base, anchor),
      end: addMinutes(base, anchor + DEFAULT_EVENT_MINUTES),
    }
  }
  const other = clamp(snap(dragMinutes), 0, DAY_MINUTES)
  const from = Math.min(anchor, other)
  const to = Math.max(Math.max(anchor, other), from + SNAP_MINUTES)
  return { start: addMinutes(base, from), end: addMinutes(base, to) }
}

/** Vertical placement of a range inside one day column, in minutes from midnight. */
export function placeInDay(range: TimeRange, day: Date, endHour = 24) {
  const dayStart = startOfDay(day)
  const limit = endHour * 60
  const top = clamp(differenceInMinutes(range.start, dayStart), 0, limit - SNAP_MINUTES)
  const bottom = clamp(differenceInMinutes(range.end, dayStart), top + SNAP_MINUTES, limit)
  return { top, height: bottom - top }
}

/** Where the now line sits in a column, or null when now is outside the rendered hours. */
export function currentTimeOffset(now: Date, endHour: number, hourHeight: number) {
  const minutes = minutesOfDay(now)
  if (minutes > endHour * 60) return null
  return (minutes / 60) * hourHeight
}

export interface LaneItem<T> {
  item: T
  top: number
  height: number
  lane: number
  lanes: number
  span: number
}

/**
 * Overlap lanes. Items that overlap transitively form a cluster; each takes the first lane that is
 * free at its start, the cluster is as wide as its busiest moment, and an item widens to the right
 * across lanes that stay free for its whole range. Longer items win ties so they sit leftmost.
 */
export function layoutLanes<T>(items: Array<{ item: T; top: number; height: number }>) {
  const sorted = [...items].sort((a, b) => a.top - b.top || b.height - a.height)
  const result: LaneItem<T>[] = []
  let cluster: LaneItem<T>[] = []
  let laneEnds: number[] = []
  let clusterEnd = -Infinity

  const flush = () => {
    const lanes = laneEnds.length
    for (const entry of cluster) {
      entry.lanes = lanes
      let span = 1
      for (let lane = entry.lane + 1; lane < lanes; lane += 1) {
        const blocked = cluster.some(
          (other) =>
            other.lane === lane &&
            other.top < entry.top + entry.height &&
            entry.top < other.top + other.height
        )
        if (blocked) break
        span += 1
      }
      entry.span = span
    }
    result.push(...cluster)
    cluster = []
    laneEnds = []
  }

  for (const { item, top, height } of sorted) {
    if (top >= clusterEnd && cluster.length > 0) flush()
    let lane = laneEnds.findIndex((end) => end <= top)
    if (lane === -1) lane = laneEnds.length
    laneEnds[lane] = top + height
    clusterEnd = cluster.length === 0 ? top + height : Math.max(clusterEnd, top + height)
    cluster.push({ item, top, height, lane, lanes: 1, span: 1 })
  }
  flush()
  return result
}

export interface DaySegments {
  allDay: CalendarEvent[]
  timed: Array<{ event: CalendarEvent; range: TimeRange }>
}

const byStart = (a: CalendarEvent, b: CalendarEvent) =>
  Date.parse(a.start_time) - Date.parse(b.start_time)

/** Split events touching `day` into all-day chips and clipped timed ranges. */
export function segmentsForDay(events: CalendarEvent[], day: Date): DaySegments {
  const allDay: CalendarEvent[] = []
  const timed: DaySegments['timed'] = []
  for (const event of [...events].sort(byStart)) {
    const segment = getEventSegmentForDay(event, day)
    if (!segment) continue
    if (segment.kind === 'all-day') allDay.push(event)
    else if (
      segment.end > segment.start ||
      Date.parse(event.end_time) <= Date.parse(event.start_time)
    )
      timed.push({ event, range: { start: segment.start, end: segment.end } })
  }
  return { allDay, timed }
}

type RangeFormatter = Intl.DateTimeFormat & { formatRange?: (start: Date, end: Date) => string }

/** `formatRange` is in every supported browser but not in this TypeScript lib. */
export function formatRange(format: Intl.DateTimeFormat, start: Date, end: Date) {
  const ranged = format as RangeFormatter
  return ranged.formatRange
    ? ranged.formatRange(start, end)
    : `${format.format(start)} – ${format.format(end)}`
}

/** Intl options for the owner's 12h/24h/auto setting. */
export function timeFormatOptions(timeFormat: CalendarTimeFormat): Intl.DateTimeFormatOptions {
  if (timeFormat === '24h') return { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
  if (timeFormat === '12h') return { hour: 'numeric', minute: '2-digit', hourCycle: 'h12' }
  return { hour: 'numeric', minute: '2-digit' }
}

export function createTimeFormatter(locale: string, timeFormat: CalendarTimeFormat) {
  const time = new Intl.DateTimeFormat(locale, timeFormatOptions(timeFormat))
  const hour = new Intl.DateTimeFormat(locale, {
    hour: timeFormat === '24h' ? '2-digit' : 'numeric',
    ...(timeFormat === 'auto' ? {} : { hourCycle: timeFormat === '24h' ? 'h23' : 'h12' }),
  })
  return {
    time: (date: Date) => time.format(date),
    hour: (h: number) => hour.format(new Date(2026, 0, 1, h)),
    range: (start: Date, end: Date) => formatRange(time, start, end),
  }
}

export function timeZoneLabel(locale: string, date = new Date()) {
  const part = new Intl.DateTimeFormat(locale, { timeZoneName: 'short' })
    .formatToParts(date)
    .find((p) => p.type === 'timeZoneName')
  return part?.value ?? ''
}
