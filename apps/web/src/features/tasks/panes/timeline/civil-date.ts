/**
 * Civil-day arithmetic shared by the Timeline and the Calendar.
 *
 * A day is an integer: whole days since 1970-01-01, read as a calendar date in the product time
 * zone. Working in day numbers keeps "which column / which cell" free of DST and of the viewer's
 * own time zone, and nothing here invents a date: a task without `dueDate` has no day.
 */

import type { TaskWorkflowStatusKey } from '@sara/contracts'

import { DEFAULT_TIME_ZONE } from '@/i18n/config'

const DAY_MS = 86_400_000

const dayParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: DEFAULT_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** The civil day of an instant in the product time zone. */
export function civilDayOf(value: Date | string | number): number {
  const parts = dayParts.formatToParts(new Date(value))
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value)
  return Math.round(Date.UTC(part('year'), part('month') - 1, part('day')) / DAY_MS)
}

/** The day of a task's due date, or null when it has none or Core sent something unreadable. */
export function dueDayOf(dueDate: string | null): number | null {
  if (!dueDate) return null
  const time = new Date(dueDate).getTime()
  return Number.isNaN(time) ? null : civilDayOf(time)
}

/** A day as a Date at UTC midnight; format it with `timeZone: 'UTC'` only. */
export function dateOfDay(day: number): Date {
  return new Date(day * DAY_MS)
}

/** Monday = 0 … Sunday = 6 (1970-01-01 was a Thursday). */
export function mondayIndex(day: number): number {
  return (((day + 3) % 7) + 7) % 7
}

export function startOfWeek(day: number): number {
  return day - mondayIndex(day)
}

export function firstOfMonth(day: number): number {
  const date = dateOfDay(day)
  return Math.round(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / DAY_MS)
}

/** First day of the month `delta` months away from the month containing `day`. */
export function addMonths(day: number, delta: number): number {
  const date = dateOfDay(day)
  return Math.round(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + delta, 1) / DAY_MS)
}

export function daysInMonth(monthStart: number): number {
  return addMonths(monthStart, 1) - monthStart
}

/** The catalogue key (root namespace) of a workflow status; the label is `status.<key>`. */
export function taskStatusMessageKey(status: TaskWorkflowStatusKey): string {
  return status === 'in_progress' ? 'status.inProgress' : `status.${status}`
}

/**
 * The v7 short day label ("Tue 13 Oct" / "Di 13. Okt"), formatted at UTC because a day is a UTC
 * midnight here. Today, tomorrow and yesterday are words and belong to the caller's catalogue.
 */
export function shortDayLabel(locale: 'de' | 'en', day: number): string {
  const parts = new Intl.DateTimeFormat(locale === 'de' ? 'de-AT' : 'en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).formatToParts(dateOfDay(day))
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    (parts.find((p) => p.type === type)?.value ?? '').replace(/\.$/, '')
  return locale === 'de'
    ? `${part('weekday')} ${part('day')}. ${part('month')}`
    : `${part('weekday')} ${part('day')} ${part('month')}`
}

/** The v7 week tick ("28 Sep" / "28. Sep"). */
export function weekTickLabel(locale: 'de' | 'en', day: number): string {
  const parts = new Intl.DateTimeFormat(locale === 'de' ? 'de-AT' : 'en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).formatToParts(dateOfDay(day))
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    (parts.find((p) => p.type === type)?.value ?? '').replace(/\.$/, '')
  return locale === 'de' ? `${part('day')}. ${part('month')}` : `${part('day')} ${part('month')}`
}

export function isClosedStatus(status: TaskWorkflowStatusKey): boolean {
  return status === 'done' || status === 'cancelled'
}
