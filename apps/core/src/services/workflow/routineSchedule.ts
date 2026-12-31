import { firstWorkdayOfMonth, type HolidayProfile } from './workdayCalendar'

export type RoutineCadence =
  | { kind: 'hourly'; time?: string }
  | { kind: 'daily'; time: string }
  | { kind: 'weekly'; time: string; weekdays: number[] }
  | { kind: 'monthly_day'; time: string; day: number }
  | { kind: 'monthly_first_workday'; time: string }

interface LocalTime {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

function localTime(date: Date, timeZone: string): LocalTime {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map((part) => [part.type, Number(part.value)]))
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour,
    minute: values.minute,
  }
}

function asUtc(local: LocalTime): number {
  return Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute)
}

/**
 * Keep the routine's wall clock through DST. A repeated clock time uses its first occurrence;
 * a missing clock time advances by the transition gap (02:30 → 03:30 in Vienna).
 */
export function routineLocalTimeToDate(date: string, time: string, timeZone: string): Date {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  const target = Date.UTC(year, month - 1, day, hour, minute)
  const offsets = new Set<number>()
  // Both sides of even a date-line transition, without assuming whole-hour offsets.
  for (let hours = -36; hours <= 36; hours += 6) {
    const probe = target + hours * 3_600_000
    offsets.add(asUtc(localTime(new Date(probe), timeZone)) - probe)
  }
  const candidates = [...offsets].map((offset) => new Date(target - offset))
  const exact = candidates.filter((candidate) => asUtc(localTime(candidate, timeZone)) === target)
  if (exact.length) return new Date(Math.min(...exact.map((candidate) => candidate.getTime())))
  const after = candidates
    .filter((candidate) => asUtc(localTime(candidate, timeZone)) > target)
    .sort((left, right) => asUtc(localTime(left, timeZone)) - asUtc(localTime(right, timeZone)))
  if (!after.length) throw new Error('Für diese Uhrzeit konnte kein Lauf berechnet werden.')
  return after[0]
}

export function parseRoutineCadence(raw: unknown): RoutineCadence {
  if (!raw || typeof raw !== 'object') throw new Error('Bitte wähle einen Rhythmus.')
  const value = raw as Record<string, unknown>
  if (value.kind === 'hourly') return { kind: 'hourly' }
  if (typeof value.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/u.test(value.time)) {
    throw new Error('Bitte wähle eine gültige Uhrzeit.')
  }
  if (value.kind === 'daily' || value.kind === 'monthly_first_workday')
    return { kind: value.kind, time: value.time }
  if (
    value.kind === 'weekly' &&
    Array.isArray(value.weekdays) &&
    value.weekdays.length > 0 &&
    value.weekdays.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)
  ) {
    return { kind: 'weekly', time: value.time, weekdays: [...new Set(value.weekdays as number[])] }
  }
  if (
    value.kind === 'monthly_day' &&
    typeof value.day === 'number' &&
    Number.isInteger(value.day) &&
    value.day >= 1 &&
    value.day <= 31
  ) {
    return { kind: 'monthly_day', time: value.time, day: value.day }
  }
  throw new Error(
    'Diesen Rhythmus kann ich noch nicht ausführen. Bitte wähle einen der angebotenen Rhythmen.'
  )
}

/** Strictly after `after`; never derive a calendar recurrence by adding 24 hours. */
export function nextRoutineRun(
  rawCadence: RoutineCadence,
  after: Date,
  timeZone = 'Europe/Vienna',
  profile: HolidayProfile = {}
): Date {
  const cadence = parseRoutineCadence(rawCadence)
  if (!Number.isFinite(after.getTime())) throw new Error('Der Ausgangszeitpunkt ist ungültig.')
  const local = localTime(after, timeZone) // validates the timezone, including hourly routines
  if (cadence.kind === 'hourly') {
    // Minute iteration also covers zones offset by 30/45 minutes and both autumn hours.
    let candidate = new Date(Math.floor(after.getTime() / 60_000) * 60_000 + 60_000)
    while (localTime(candidate, timeZone).minute !== 0)
      candidate = new Date(candidate.getTime() + 60_000)
    return candidate
  }
  if (
    cadence.kind === 'monthly_first_workday' &&
    profile.working_hours?.days &&
    !profile.working_hours.days.some((day) => Number.isInteger(day) && day >= 0 && day <= 6)
  ) {
    throw new Error(
      'Bitte wähle im Profil mindestens einen Arbeitstag, damit ich den ersten Werktag berechnen kann.'
    )
  }
  if (cadence.kind === 'monthly_first_workday' || cadence.kind === 'monthly_day') {
    let year = local.year
    let month = local.month
    for (;;) {
      const date =
        cadence.kind === 'monthly_first_workday'
          ? firstWorkdayOfMonth(year, month, { ...profile, timezone: profile.timezone || timeZone })
          : cadence.day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
            ? `${year}-${String(month).padStart(2, '0')}-${String(cadence.day).padStart(2, '0')}`
            : null
      if (date) {
        const candidate = routineLocalTimeToDate(date, cadence.time, timeZone)
        if (candidate.getTime() > after.getTime()) return candidate
      }
      month += 1
      if (month === 13) {
        month = 1
        year += 1
      }
    }
  }
  let cursor = new Date(Date.UTC(local.year, local.month - 1, local.day, 12))
  for (;;) {
    const year = cursor.getUTCFullYear()
    const month = cursor.getUTCMonth() + 1
    const day = cursor.getUTCDate()
    const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    const matches =
      cadence.kind === 'daily' ||
      (cadence.kind === 'weekly' && cadence.weekdays.includes(cursor.getUTCDay()))

    if (matches) {
      const candidate = routineLocalTimeToDate(date, cadence.time, timeZone)
      if (candidate.getTime() > after.getTime()) return candidate
    }
    cursor = new Date(Date.UTC(year, month - 1, day + 1, 12))
  }
}

export function nextRoutineRuns(
  cadence: RoutineCadence,
  after: Date,
  timeZone = 'Europe/Vienna',
  profile: HolidayProfile = {},
  count = 3
): Date[] {
  if (!Number.isInteger(count) || count < 0)
    throw new Error('Die Anzahl der nächsten Läufe ist ungültig.')
  const result: Date[] = []
  let cursor = after
  while (result.length < count) {
    cursor = nextRoutineRun(cadence, cursor, timeZone, profile)
    result.push(cursor)
  }
  return result
}

export type RoutinePreparation =
  | { kind: 'previous_evening'; time: string }
  | { kind: 'minutes'; minutes: number }
  | { kind: 'off' }

/** The preceding evening is a civil-time rule; elapsed hours change at DST boundaries. */
export function routinePreparationAt(
  planned: Date,
  preparation: RoutinePreparation,
  timeZone: string
): Date | null {
  if (preparation.kind === 'off') return null
  if (preparation.kind === 'minutes') {
    if (!Number.isSafeInteger(preparation.minutes) || preparation.minutes < 0) {
      throw new Error('Der Vorbereitungsabstand ist ungültig.')
    }
    return new Date(planned.getTime() - preparation.minutes * 60_000)
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/u.test(preparation.time)) {
    throw new Error('Die Uhrzeit für die Vorbereitung ist ungültig.')
  }
  const civil = localTime(planned, timeZone)
  const previous = new Date(Date.UTC(civil.year, civil.month - 1, civil.day - 1))
  return routineLocalTimeToDate(previous.toISOString().slice(0, 10), preparation.time, timeZone)
}

export function parseRoutinePreparation(
  raw: unknown,
  legacyMinutes: number | null
): RoutinePreparation {
  if (raw == null)
    return legacyMinutes == null ? { kind: 'off' } : { kind: 'minutes', minutes: legacyMinutes }
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Die Vorbereitung dieser Routine ist ungültig.')
  const value = raw as Record<string, unknown>
  if (value.kind === 'off') return { kind: 'off' }
  if (
    value.kind === 'previous_evening' &&
    typeof value.time === 'string' &&
    /^([01]\d|2[0-3]):[0-5]\d$/u.test(value.time)
  )
    return { kind: 'previous_evening', time: value.time }
  if (
    value.kind === 'minutes' &&
    typeof value.minutes === 'number' &&
    Number.isSafeInteger(value.minutes) &&
    value.minutes >= 0
  )
    return { kind: 'minutes', minutes: value.minutes }
  throw new Error('Die Vorbereitung dieser Routine ist ungültig.')
}
