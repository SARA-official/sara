/**
 * Working-day arithmetic for the waiting rules (decision D3), in the tenant/user time zone.
 *
 * A working day is Mon-Fri in that zone. Public holidays are deliberately not modelled: SARA
 * does not know the contact's calendar, and guessing one would move an obligation to a wrong day.
 * The grace windows are therefore a lower bound on elapsed working time, which is the safe
 * direction — it delays an assertion, it never invents one.
 */

/** Local calendar date (`YYYY-MM-DD`) of an instant in `timeZone`. */
export function localDate(instant: string | Date, timeZone: string): string {
  const date = instant instanceof Date ? instant : new Date(instant)
  if (!Number.isFinite(date.getTime())) throw new RangeError('Invalid instant')
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${value.year}-${value.month}-${value.day}`
}

/** `true` when the calendar date `YYYY-MM-DD` falls on Monday to Friday. */
export function isWorkingDay(date: string): boolean {
  const day = new Date(`${date}T00:00:00.000Z`).getUTCDay()
  return day >= 1 && day <= 5
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10)
}

/**
 * Working days elapsed between two instants: the number of Mon-Fri calendar dates strictly after
 * the `from` date and up to and including the `to` date, both read in `timeZone`.
 *
 * A message sent on Monday is 1 working day old on Tuesday and 3 on Thursday; one sent on Friday
 * is 1 working day old on Monday, because Saturday and Sunday are not counted. `0` when `to` is
 * on or before `from`'s date.
 */
export function workingDaysBetween(
  from: string | Date,
  to: string | Date,
  timeZone: string
): number {
  const start = localDate(from, timeZone)
  const end = localDate(to, timeZone)
  if (end <= start) return 0
  let count = 0
  // Bounded: a thread older than ~27 years cannot make the grace window more true than it is.
  for (let cursor = addDays(start, 1), guard = 0; cursor <= end && guard < 10_000; guard++) {
    if (isWorkingDay(cursor)) count++
    cursor = addDays(cursor, 1)
  }
  return count
}

/** Convert a local calendar-day boundary into its UTC instant, DST transitions included. */
export function dayStartInstant(date: string, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const target = Date.parse(`${date}T00:00:00.000Z`)
  let instant = target
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = Object.fromEntries(
      formatter
        .formatToParts(instant)
        .filter((part) => part.type !== 'literal')
        .map((part) => [part.type, Number(part.value)])
    )
    const local = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second
    )
    const difference = target - local
    if (difference === 0) return new Date(instant).toISOString()
    instant += difference
  }
  throw new RangeError('Local date has no midnight in this time zone')
}

/**
 * The instant at which `workingDaysBetween(from, instant) > workingDays` first holds: local
 * midnight of the (`workingDays` + 1)-th working day after the message's local date. This is what
 * the UI shows as "answer is expected by"; for an already overdue row it lies in the past.
 */
export function overdueAtInstant(
  from: string | Date,
  workingDays: number,
  timeZone: string
): string {
  let cursor = localDate(from, timeZone)
  for (let remaining = workingDays + 1, guard = 0; remaining > 0 && guard < 10_000; guard++) {
    cursor = addDays(cursor, 1)
    if (isWorkingDay(cursor)) remaining--
  }
  return dayStartInstant(cursor, timeZone)
}

/** An IANA zone Core can actually format with; anything else falls back to UTC. */
export function safeTimeZone(value: string | null | undefined): string {
  if (!value || !value.trim()) return 'UTC'
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value.trim() }).format(new Date())
    return value.trim()
  } catch {
    return 'UTC'
  }
}
