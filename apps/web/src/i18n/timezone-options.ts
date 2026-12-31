import { DEFAULT_TIME_ZONE, isValidTimeZone } from './config'

/**
 * Sentinel value for the "use device timezone" choice. It is not an IANA identifier, so it can
 * never collide with a real zone, and it is what the picker reports when the account override is
 * cleared.
 */
export const DEVICE_TIME_ZONE_VALUE = 'device'

/**
 * A conservative fallback for runtimes without `Intl.supportedValuesOf`. The picker is only ever
 * this small when the platform cannot enumerate zones; every entry is still validated.
 */
const FALLBACK_TIME_ZONES = [
  'Africa/Cairo',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/New_York',
  'America/Sao_Paulo',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Shanghai',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Europe/Berlin',
  'Europe/London',
  'Europe/Madrid',
  'Europe/Paris',
  'Europe/Vienna',
  'Europe/Zurich',
  'UTC',
] as const

interface IntlWithSupportedValues {
  supportedValuesOf?: (key: 'timeZone') => string[]
}

/**
 * Every IANA zone this runtime can format, sorted by identifier so regions group naturally
 * (`Africa/…`, `America/…`, `Asia/…`, `Europe/…`). Invalid entries are dropped rather than trusted.
 */
export function listSupportedTimeZones(): string[] {
  const intl = globalThis.Intl as unknown as IntlWithSupportedValues
  let candidates: readonly string[]

  try {
    candidates = intl.supportedValuesOf?.('timeZone') ?? FALLBACK_TIME_ZONES
  } catch {
    candidates = FALLBACK_TIME_ZONES
  }

  const unique = new Set(candidates.filter((zone) => isValidTimeZone(zone)))
  if (unique.size === 0) return [DEFAULT_TIME_ZONE]
  unique.add(DEFAULT_TIME_ZONE)
  return [...unique].sort((left, right) => left.localeCompare(right, 'en'))
}

/**
 * Minutes this zone is offset from UTC at `at`. Derived by formatting the instant in the zone and
 * reading the wall-clock parts back, so it needs no `timeZoneName` support and stays correct across
 * daylight-saving transitions.
 */
export function timeZoneOffsetMinutes(timeZone: string, at: Date = new Date()): number {
  if (!isValidTimeZone(timeZone)) return 0

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at)

  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const value = parts.find((part) => part.type === type)?.value
    return value ? Number(value) : 0
  }

  const wallClock = Date.UTC(
    read('year'),
    read('month') - 1,
    read('day'),
    read('hour'),
    read('minute'),
    read('second')
  )

  return Math.round((wallClock - Math.floor(at.getTime() / 1000) * 1000) / 60_000)
}

/** The zone's current offset as a stable `UTC+02:00` label, safe to show in any locale. */
export function formatTimeZoneOffset(timeZone: string, at: Date = new Date()): string {
  const minutes = timeZoneOffsetMinutes(timeZone, at)
  const sign = minutes < 0 ? '-' : '+'
  const absolute = Math.abs(minutes)
  const hours = String(Math.floor(absolute / 60)).padStart(2, '0')
  const remainder = String(absolute % 60).padStart(2, '0')
  return `UTC${sign}${hours}:${remainder}`
}

/** The region segment of an IANA identifier, used as search text and as a group label. */
export function timeZoneRegion(timeZone: string): string {
  const [region] = timeZone.split('/')
  return region || timeZone
}

/** The city segment, with underscores spelled out so search matches what people type. */
export function timeZoneCity(timeZone: string): string {
  const segments = timeZone.split('/')
  const city = segments[segments.length - 1] ?? timeZone
  return city.replace(/_/gu, ' ')
}

export interface TimeZoneChoice {
  city: string
  offset: string
  region: string
  searchText: string
  value: string
}

/** The full picker model: identifier, current offset, and the text the combobox filters on. */
export function buildTimeZoneChoices(at: Date = new Date()): TimeZoneChoice[] {
  return listSupportedTimeZones().map((value) => {
    const offset = formatTimeZoneOffset(value, at)
    const region = timeZoneRegion(value)
    const city = timeZoneCity(value)
    return {
      city,
      offset,
      region,
      searchText: `${value} ${region} ${city} ${offset}`,
      value,
    }
  })
}
