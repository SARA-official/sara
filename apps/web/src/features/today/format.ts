import { eventMeta, strongestStatus } from './event-source'
import type { CalendarEvent } from '@/lib/api/calendar'
import type { TodayBriefNextDay } from './contract/brief'
import type { UiLocale } from '@sara/contracts/src/locale'
import { formatDisplayDate, formatDisplayTime } from '@/i18n/formats'

/** Keep a saved day's weekday and civil date readable in the reader's locale. */
export function nextDayHeading(value: string | undefined, locale: string): { weekday: string; date: string } | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const date = new Date(`${value}T12:00:00Z`)
  if (Number.isNaN(date.getTime())) return null
  return {
    weekday: new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(date).replace(/\.$/, ''),
    date: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(date),
  }
}

/** "Morgen · Mittwoch, 11. November" for the next day, "Donnerstag, 12. November" after that: one line, spelled out. */
export function nextDayLongHeading(value: string | undefined, todayIso: string, locale: string): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const date = new Date(`${value}T12:00:00Z`)
  if (Number.isNaN(date.getTime())) return null
  const long = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(date)
  const today = new Date(`${todayIso}T12:00:00Z`)
  if (Number.isNaN(today.getTime()) || Math.round((date.getTime() - today.getTime()) / 86_400_000) !== 1) return long
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(1, 'day')
  return `${relative.charAt(0).toLocaleUpperCase(locale)}${relative.slice(1)} · ${long}`
}

export function calendarEventId(ref: string): string | null {
  return /^calendar_event:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(ref)?.[1] ?? null
}

/** Include the date when an interval crosses the displayed day's boundary. */
export function nextDayEventTime(start: string, end: string, day: string | undefined, locale: string, timeZone: string): string | null {
  const dates = [new Date(start), new Date(end)]
  if (dates.some(date => Number.isNaN(date.getTime()))) return null
  const clock = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone })
  const civil = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone })
  return dates.map(date => {
    const parts = civil.formatToParts(date)
    const value = `${parts.find(p => p.type === 'year')!.value}-${parts.find(p => p.type === 'month')!.value}-${parts.find(p => p.type === 'day')!.value}`
    return `${day && value !== day ? `${formatDayHeader(value, locale)} ` : ''}${clock.format(date)}`
  }).join('–')
}

/** The working day, extended by today's events, never by the current clock. */
export function workingDayAxis(
  events: readonly { start: number; end: number }[],
  workingHours?: unknown
): { from: number; to: number } {
  const hours = workingHours && typeof workingHours === 'object'
    ? workingHours as { from?: unknown; to?: unknown } : {}
  const minute = (value: unknown): number | null => {
    if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return null
    const [hour, minutes] = value.split(':').map(Number)
    return hour! * 60 + minutes!
  }
  const start = minute(hours.from)
  const end = minute(hours.to)
  const configured = start !== null && end !== null && end > start
  let from = configured ? start : 8 * 60
  let to = configured ? end : 18 * 60
  for (const event of events) {
    if (Number.isFinite(event.start)) from = Math.min(from, Math.floor(event.start / 60) * 60)
    if (Number.isFinite(event.end)) to = Math.max(to, Math.ceil(event.end / 60) * 60)
  }
  return { from, to }
}

/** Format the stored civil date without converting it through the browser's time zone. */
export function formatDayHeader(value: string, locale: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  const date = new Date(`${value}T12:00:00Z`)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(locale, {
    weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
  }).formatToParts(date).map((part) =>
    part.type === 'weekday' && locale.startsWith('de') ? part.value.replace(/\.$/, '') : part.value
  ).join('')
}

/** Formats minutes since midnight as a 24-hour clock label in the given locale. */
export function formatMinutes(minutes: number, locale: string): string {
  const date = new Date(Date.UTC(2000, 0, 1, Math.floor(minutes / 60), minutes % 60))
  return new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'UTC',
  }).format(date)
}

/** A stored ISO moment as "Mo 09.11. 14:32" (default zone, no "now" involved, so server and client agree).
 * Anything that is not an ISO moment is returned as it came. */
export function formatStamp(value: string, locale: UiLocale): string {
  if (!value || Number.isNaN(Date.parse(value)) || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return value
  return `${formatDisplayDate(locale, value, 'weekday')} ${formatDisplayTime(locale, value)}`
}

/** Civil-day bounds: week_start_day has the same 0..6 convention as Calendar. */
export function nextDaysWindow(today: string, weekStartDay: number): { currentEnd: string; followingEnd: string; days: string[] } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today) || !Number.isInteger(weekStartDay) || weekStartDay < 0 || weekStartDay > 6) return null
  const anchor = new Date(`${today}T12:00:00Z`)
  if (Number.isNaN(anchor.getTime())) return null
  const remaining = 6 - (anchor.getUTCDay() - weekStartDay + 7) % 7
  const dayAt = (offset: number) => new Date(anchor.getTime() + offset * 86_400_000).toISOString().slice(0, 10)
  return { currentEnd: dayAt(remaining), followingEnd: dayAt(remaining + 7), days: Array.from({ length: remaining + 7 }, (_, i) => dayAt(i + 1)) }
}

/** Existing calendar range results, assigned to civil days in the saved Today zone. */
export function nextDaysFromEvents(days: readonly string[], events: readonly CalendarEvent[], locale: string, timeZone: string): TodayBriefNextDay[] {
  const civil = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone })
  const dateOf = (value: string) => {
    const parts = civil.formatToParts(new Date(value))
    return ['year', 'month', 'day'].map(type => parts.find(p => p.type === type)!.value).join('-')
  }
  return days.map(day => {
    const refs = [...new Set(events.filter(event => {
      if (event.is_test || event.status === 'cancelled') return false
      if (event.all_day) return (event.start_date ?? event.start_time.slice(0, 10)) <= day && (event.end_date ?? event.end_time.slice(0, 10)) >= day
      const start = Date.parse(event.start_time), end = Date.parse(event.end_time)
      return Number.isFinite(start) && Number.isFinite(end) && dateOf(event.start_time) <= day && dateOf(new Date(Math.max(start, end - 1)).toISOString()) >= day
    }).map(event => `calendar_event:${event.id}`))]
    const heading = nextDayHeading(day, locale)!
    return { date_iso: day, ...heading, title: '', empty: refs.length === 0, event_refs: refs }
  })
}

/** Same appointment mirrored in calendars; only exact interval and normalized title decide. */
export function dedupeCalendarEvents(events: readonly CalendarEvent[]): { event: CalendarEvent; calendarCount: number }[] {
  const groups = new Map<string, { event: CalendarEvent; calendars: Set<string> }>()
  const instant = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : value
  for (const event of events) {
    if (event.is_test || event.status === 'cancelled') continue
    const key = event.occurrences ? event.id : JSON.stringify([
      instant(event.start_time ?? event.start_date ?? ''),
      instant(event.end_time ?? event.end_date ?? ''),
      event.title.trim().replace(/\s+/gu, ' ').toLowerCase(),
    ])
    let group = groups.get(key)
    if (!group) {
      group = { event, calendars: new Set<string>() }
      groups.set(key, group)
    }
    if (event.calendar_id) group.calendars.add(event.calendar_id)
    // Copies of one event in several calendars: the strongest own answer (and its source) is the one shown.
    const own = eventMeta(group.event).own_response_status
    const next = eventMeta(event)
    if (strongestStatus(own, next.own_response_status) !== own) group.event = { ...group.event, own_response_status: next.own_response_status, source: next.source } as CalendarEvent
  }
  return [...groups.values()].map(({ event, calendars }) => ({ event, calendarCount: calendars.size }))
    .sort((a, b) => Date.parse(a.event.start_time) - Date.parse(b.event.start_time))
}

/**
 * The next working day's start as an ISO datetime with offset, in `timeZone`, from the owner's own
 * working-hours start ("HH:MM"). Feedback deferral needs an explicit owner-set time:
 * without one the caller disables "Später"; the day axis default is not a deferral preference.
 */
export function nextWorkdayStartIso(workingFrom: unknown, timeZone: string, now: Date = new Date()): string | null {
  if (typeof workingFrom !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(workingFrom)) return null
  const from = workingFrom
  try {
    const civil = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    const parts = (date: Date) => Object.fromEntries(civil.formatToParts(date).map((p) => [p.type, p.value])) as Record<string, string>
    const today = parts(now)
    const tomorrowUtc = new Date(Date.UTC(Number(today.year), Number(today.month) - 1, Number(today.day) + 1, 12))
    const t = parts(tomorrowUtc)
    const day = `${t.year}-${t.month}-${t.day}`
    // The zone's offset at that wall-clock time: wall time read as UTC minus the real instant.
    const guess = new Date(`${day}T${from}:00Z`)
    const zoned = new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(guess)
    const get = (type: string) => Number(zoned.find((p) => p.type === type)?.value)
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'))
    const offsetMin = Math.round((asUtc - guess.getTime()) / 60000)
    const instant = new Date(guess.getTime() - offsetMin * 60000)
    const wall = new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(instant)
    if (wall !== from) return null
    const sign = offsetMin >= 0 ? '+' : '-'
    const abs = Math.abs(offsetMin)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${day}T${from}:00${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  } catch {
    return null
  }
}
