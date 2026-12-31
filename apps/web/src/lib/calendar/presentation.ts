import { addDays, endOfDay, format, startOfDay } from 'date-fns'
import type { CalendarDefinition, CalendarEvent } from '@/lib/api/calendar'

type CalendarDateSpan = Pick<
  CalendarEvent,
  'all_day' | 'start_date' | 'end_date' | 'start_time' | 'end_time'
>

function normalizeHex(color: string | null | undefined, fallback: string) {
  if (!color) return fallback
  const trimmed = color.trim()
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : fallback
}

function hexToRgb(hex: string) {
  const normalized = hex.replace('#', '')
  return {
    r: parseInt(normalized.slice(0, 2), 16),
    g: parseInt(normalized.slice(2, 4), 16),
    b: parseInt(normalized.slice(4, 6), 16),
  }
}

function getContrastingTextColor(hex: string) {
  const { r, g, b } = hexToRgb(hex)
  const brightness = (r * 299 + g * 587 + b * 114) / 1000
  return brightness > 155 ? '#0f172a' : '#ffffff'
}

export function parseLocalDateValue(value: string | null, fallback = new Date()): Date {
  if (!value) return fallback
  const parsed = new Date(`${value}T12:00:00`)
  return Number.isNaN(parsed.getTime()) ? fallback : parsed
}

export function formatDateInputValue(date: Date): string {
  return format(date, 'yyyy-MM-dd')
}

export function getCalendarAccent(calendar?: CalendarDefinition | null): string {
  return normalizeHex(calendar?.color || null, '#0f766e')
}

export function getCalendarForeground(calendar?: CalendarDefinition | null): string {
  const accent = getCalendarAccent(calendar)
  return normalizeHex(calendar?.foreground_color || null, getContrastingTextColor(accent))
}

export function toDayKey(date: Date) {
  return format(date, 'yyyy-MM-dd')
}

function dateOnlyFromEventValue(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim()
  return /^\d{4}-\d{2}-\d{2}/.test(trimmed) ? trimmed.slice(0, 10) : null
}

export function getEventStartDate(event: CalendarDateSpan): Date {
  if (event.all_day) {
    return parseLocalDateValue(
      event.start_date || dateOnlyFromEventValue(event.start_time),
      new Date(event.start_time)
    )
  }
  return new Date(event.start_time)
}

export function getEventEndDate(event: CalendarDateSpan): Date {
  if (event.all_day) {
    return parseLocalDateValue(
      event.end_date || event.start_date || dateOnlyFromEventValue(event.end_time),
      getEventStartDate(event)
    )
  }
  return new Date(event.end_time)
}

export function getEventDayKeys(event: CalendarEvent): string[] {
  const start = startOfDay(getEventStartDate(event))
  const end = startOfDay(getEventEndDate(event))

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return []

  const keys: string[] = []
  for (let cursor = start; cursor <= end; cursor = addDays(cursor, 1)) {
    keys.push(toDayKey(cursor))
  }
  return keys
}

export function getEventSegmentForDay(event: CalendarEvent, day: Date) {
  const start = getEventStartDate(event)
  const end = getEventEndDate(event)
  const dayStart = startOfDay(day)
  const dayEnd = endOfDay(day)

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null
  if (end < dayStart || start > dayEnd) return null

  if (event.all_day) {
    return {
      kind: 'all-day' as const,
      start,
      end,
      continuesBefore: start < dayStart,
      continuesAfter: end > dayEnd,
    }
  }

  return {
    kind: 'timed' as const,
    start: start < dayStart ? dayStart : start,
    end: end > dayEnd ? dayEnd : end,
    continuesBefore: start < dayStart,
    continuesAfter: end > dayEnd,
  }
}

export function getCalendarMap(calendars: CalendarDefinition[]) {
  return new Map(calendars.map((calendar) => [calendar.id, calendar] as const))
}
