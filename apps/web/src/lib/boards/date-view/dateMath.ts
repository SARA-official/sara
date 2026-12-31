/** Civil dates never pass through the browser's local timezone. */
const DAY_MS = 86_400_000

export function isCivilDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value
}

function civilEpoch(value: string): number {
  if (!isCivilDate(value)) throw new RangeError(`Invalid civil date: ${value}`)
  return Date.parse(`${value}T00:00:00.000Z`)
}

export function addCivilDays(value: string, days: number): string {
  if (!Number.isInteger(days)) throw new RangeError('Day movement must be an integer.')
  return new Date(civilEpoch(value) + days * DAY_MS).toISOString().slice(0, 10)
}

export function monthWindow(value: string): { start: string; endExclusive: string } {
  civilEpoch(value)
  const [year, month] = value.split('-').map(Number)
  const start = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`
  const end = new Date(civilEpoch(start))
  end.setUTCMonth(end.getUTCMonth() + 1)
  const endExclusive = end.toISOString().slice(0, 10)
  return { start, endExclusive }
}

export function addCivilMonths(value: string, months: number): string {
  civilEpoch(value)
  if (!Number.isInteger(months)) throw new RangeError('Month movement must be an integer.')
  const [year, month, day] = value.split('-').map(Number)
  const target = new Date(
    civilEpoch(`${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`)
  )
  target.setUTCMonth(target.getUTCMonth() + months)
  const targetMonth = target.toISOString().slice(0, 7)
  const lastDayDate = new Date(target)
  lastDayDate.setUTCMonth(lastDayDate.getUTCMonth() + 1)
  lastDayDate.setUTCDate(0)
  const lastDay = lastDayDate.getUTCDate()
  return `${targetMonth}-${String(Math.min(day, lastDay)).padStart(2, '0')}`
}

export function visibleWindow(
  mode: 'calendar' | 'timeline',
  anchor: string,
  calendarMode: 'month' | 'week' | 'agenda' = 'month'
): { start: string; endExclusive: string } {
  if (mode === 'timeline') return { start: anchor, endExclusive: addCivilDays(anchor, 14) }
  if (calendarMode === 'month') return monthWindow(anchor)
  if (calendarMode === 'week') {
    const weekday = (new Date(`${anchor}T00:00:00.000Z`).getUTCDay() + 6) % 7
    const start = addCivilDays(anchor, -weekday)
    return { start, endExclusive: addCivilDays(start, 7) }
  }
  return { start: anchor, endExclusive: addCivilDays(anchor, 30) }
}

export function windowDays(
  window: { start: string; endExclusive: string },
  maxDays = 62
): string[] {
  const start = civilEpoch(window.start)
  const end = civilEpoch(window.endExclusive)
  if (end <= start || end - start > maxDays * DAY_MS) throw new RangeError('Invalid date window.')
  return Array.from({ length: (end - start) / DAY_MS }, (_, index) =>
    addCivilDays(window.start, index)
  )
}

function zonedFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
}

function zonedCivilDate(instant: Date, formatter: Intl.DateTimeFormat): string {
  const parts = Object.fromEntries(
    formatter.formatToParts(instant).map((part) => [part.type, part.value])
  )
  return `${parts.year}-${parts.month}-${parts.day}`
}

export function isTimeZone(value: string): boolean {
  try {
    zonedFormatter(value)
    return true
  } catch {
    return false
  }
}

/** The first instant in a civil day. The search handles 23/25-hour DST days and skipped days. */
export function zonedDayStartUtc(day: string, timeZone: string): string {
  const midnightUtc = civilEpoch(day)
  const formatter = zonedFormatter(timeZone)
  let low = midnightUtc - 2 * DAY_MS
  let high = midnightUtc + 2 * DAY_MS
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2)
    if (zonedCivilDate(new Date(middle), formatter) < day) low = middle + 1
    else high = middle
  }
  return new Date(low).toISOString()
}

export function instantCivilDate(instant: string, timeZone: string): string {
  const parsed = new Date(instant)
  if (Number.isNaN(parsed.valueOf())) throw new RangeError('Invalid instant.')
  return zonedCivilDate(parsed, zonedFormatter(timeZone))
}

/** Move an instant to another civil day while preserving its wall-clock time where possible. */
export function moveInstantToCivilDay(instant: string, day: string, timeZone: string): string {
  if (!isCivilDate(day)) throw new RangeError('The target date must be a valid civil date.')
  if (!isTimeZone(timeZone)) throw new RangeError('Date view timezone is invalid.')
  const source = new Date(instant)
  if (Number.isNaN(source.valueOf())) throw new RangeError('Invalid date-view instant.')
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const parts = Object.fromEntries(
    formatter.formatToParts(source).map((part) => [part.type, part.value])
  )
  const wallClock = `${parts.hour}:${parts.minute}:${parts.second}`
  const milliseconds = String(source.getUTCMilliseconds()).padStart(3, '0')
  const desiredAsUtc = Date.parse(`${day}T${wallClock}.${milliseconds}Z`)
  let candidate = desiredAsUtc
  const observed = new Set<number>()
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (observed.has(candidate)) break
    observed.add(candidate)
    const actual = Object.fromEntries(
      formatter.formatToParts(new Date(candidate)).map((part) => [part.type, part.value])
    )
    const actualAsUtc = Date.parse(
      `${actual.year}-${actual.month}-${actual.day}T${actual.hour}:${actual.minute}:${actual.second}.${String(new Date(candidate).getUTCMilliseconds()).padStart(3, '0')}Z`
    )
    const correction = desiredAsUtc - actualAsUtc
    if (correction === 0) return new Date(candidate).toISOString()
    candidate += correction
  }
  // A wall time can disappear during spring-forward. Use the first representable minute after it.
  // The probe starts from the wall clock read as UTC, so the window must span every zone offset
  // (UTC-12 to UTC+14), not just the gap: America/New_York's answer lies 4.5 h after the probe.
  for (let offset = -15 * 60; offset <= 15 * 60; offset += 1) {
    const probe = desiredAsUtc + offset * 60_000
    const actual = Object.fromEntries(
      formatter.formatToParts(new Date(probe)).map((part) => [part.type, part.value])
    )
    const actualWall = `${actual.year}-${actual.month}-${actual.day}T${actual.hour}:${actual.minute}:${actual.second}`
    if (actualWall.slice(0, 10) === day && actualWall >= `${day}T${wallClock}`) {
      return new Date(probe).toISOString()
    }
  }
  return zonedDayStartUtc(day, timeZone)
}

export function formatCivilDate(
  day: string,
  locale: string,
  options: Intl.DateTimeFormatOptions
): string {
  return new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' }).format(
    new Date(civilEpoch(day))
  )
}
