import type { WorkCaptureChatRoutineDraft } from '@sara/contracts'
import type { useFormatter } from 'next-intl'

import { readLocaleCookie, resolveClientTimezone } from '@/lib/locale-cookie'

import {
  DEFAULT_TIME_ZONE,
  DEFAULT_UI_LOCALE,
  FORMAT_LOCALE_BY_UI_LOCALE,
  isUiLocale,
  isValidTimeZone,
  type UiLocale,
} from './config'

export const formats = {
  dateTime: {
    dense: { day: '2-digit', month: '2-digit', year: 'numeric' },
    dayMonth: { day: '2-digit', month: '2-digit' },
    /** A date and its time in one short line, for a stamp above a note. */
    stamp: { dateStyle: 'short', timeStyle: 'short' },
    long: { day: 'numeric', month: 'long', year: 'numeric' },
    weekday: { weekday: 'short', day: '2-digit', month: '2-digit' },
    time: { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
  },
  number: {
    decimal: { maximumFractionDigits: 2 },
    percent: { style: 'percent', maximumFractionDigits: 1 },
  },
} as const

type ListFormatType = 'conjunction' | 'disjunction' | 'unit'

interface IntlWithListFormat {
  ListFormat: new (
    locale: string,
    options: { type: ListFormatType }
  ) => { format(values: readonly string[]): string }
}

function formattingLocale(locale: UiLocale): string {
  return FORMAT_LOCALE_BY_UI_LOCALE[locale]
}

function safeTimeZone(timeZone: string | null | undefined): string {
  return isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE
}

export function formatDisplayDate(
  locale: UiLocale,
  value: Date | number | string,
  style: 'dense' | 'dayMonth' | 'stamp' | 'long' | 'weekday' = 'dense',
  timeZone?: string | null
): string {
  const options = formats.dateTime[style]
  const formatter = new Intl.DateTimeFormat(formattingLocale(locale), {
    ...options,
    timeZone: safeTimeZone(timeZone),
  })
  const date = new Date(value)
  if (style === 'weekday' && locale === 'de') {
    const parts = formatter.formatToParts(date)
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? ''
    return `${part('weekday').replace(/\.$/, '')} ${part('day')}.${part('month')}.`
  }
  return formatter.format(date)
}

export function formatDisplayTime(
  locale: UiLocale,
  value: Date | number | string,
  timeZone?: string | null
): string {
  return new Intl.DateTimeFormat(formattingLocale(locale), {
    ...formats.dateTime.time,
    timeZone: safeTimeZone(timeZone),
  }).format(new Date(value))
}

/** The UI language as the page renders it, for callers that have no locale in scope. */
function activeUiLocale(): UiLocale {
  const lang = typeof document === 'undefined' ? null : document.documentElement.lang.slice(0, 2)
  return isUiLocale(lang) ? lang : readLocaleCookie() ?? DEFAULT_UI_LOCALE
}

/** The looks a stamp can keep. A place passes the one it had; the date rule is applied on top. */
export const STAMP = {
  medium: { dateStyle: 'medium', timeStyle: 'short' },
  mediumSeconds: { dateStyle: 'medium', timeStyle: 'medium' },
  short: { dateStyle: 'short', timeStyle: 'short' },
  long: { dateStyle: 'long', timeStyle: 'short' },
  /** What `Date#toLocaleString()` writes. */
  full: { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' },
  clock: { hour: '2-digit', minute: '2-digit' },
  clockShort: { timeStyle: 'short' },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>

export interface StampOptions {
  now?: Date | number
  /** The look for another day; its time fields are what today shows. Default: numeric, 24h. */
  style?: Intl.DateTimeFormatOptions
  /** Joins date and time with this text instead of the locale's own separator. */
  separator?: string
  /** Format with the locale as given, not with its regional mapping (de-AT, en-GB). */
  plain?: boolean
}

const TIME_FIELDS = new Set<string>([
  'hour', 'minute', 'second', 'fractionalSecondDigits', 'hourCycle', 'hour12', 'timeZoneName', 'timeStyle',
])

/** Takes the year out of a formatted date, together with the separator that only served the year. */
function withoutYear(formatter: Intl.DateTimeFormat, date: Date): string {
  const parts = formatter.formatToParts(date)
  const year = parts.findIndex((part) => part.type === 'year')
  if (year > 0) {
    // "02.01." keeps its closing dot; "/", ", " and " " belonged to the year.
    const before = parts[year - 1]!
    const drop = before.type === 'literal' && before.value !== '.'
    parts.splice(drop ? year - 1 : year, drop ? 2 : 1)
  } else if (year === 0) parts.splice(0, 2)
  return parts.map((part) => part.value).join('')
}

/**
 * The one way to show a moment in time (decided 2027-01-01): today shows the time only, another day
 * of the current year leaves the year out, another year shows it. "Today" and "this year" are
 * judged in the user's time zone.
 */
export function formatDisplayStampParts(
  locale: string | null | undefined,
  value: Date | number | string,
  timeZone?: string | null,
  options: StampOptions = {}
): { today: boolean; date: string; time: string; stamp: string } {
  const date = new Date(value)
  // A broken value stays visible as it arrived instead of crashing the surface.
  if (Number.isNaN(date.getTime())) {
    const raw = String(value)
    return { today: false, date: raw, time: '', stamp: raw }
  }

  const language = locale?.slice(0, 2)
  const uiLocale = isUiLocale(language) ? language : activeUiLocale()
  const intlLocale = options.plain ? locale || uiLocale : formattingLocale(uiLocale)
  const zone = safeTimeZone(
    timeZone ?? (typeof document === 'undefined' ? null : resolveClientTimezone())
  )
  const format = (fields: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(intlLocale, { ...fields, timeZone: zone })

  const style: Intl.DateTimeFormatOptions = options.style ?? { ...formats.dateTime.dense, ...formats.dateTime.time }
  const entries = Object.entries(style)
  const ownTime = Object.fromEntries(entries.filter(([key]) => TIME_FIELDS.has(key)))
  // A date-only look ("long", "weekday") gets the 24h clock.
  const dateOnly = Object.keys(ownTime).length === 0
  const timeFields: Intl.DateTimeFormatOptions = dateOnly ? formats.dateTime.time : ownTime
  const ownDate = Object.fromEntries(entries.filter(([key]) => !TIME_FIELDS.has(key)))
  // A place that only ever showed the time gets the numeric date for other days.
  const timeOnly = Object.keys(ownDate).length === 0
  const ownFields: Intl.DateTimeFormatOptions = timeOnly ? formats.dateTime.dense : ownDate
  const separator = options.separator ?? (timeOnly || dateOnly ? ', ' : undefined)

  const calendarDay = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric', month: '2-digit', day: '2-digit', timeZone: zone,
  })
  const day = calendarDay.format(date)
  const today = calendarDay.format(new Date(options.now ?? Date.now()))
  const thisYear = day.slice(0, 4) === today.slice(0, 4)
  // A look that never had a year ("2 Oct") gains it for another year.
  const addYear: Intl.DateTimeFormatOptions =
    !thisYear && !ownFields.year && !ownFields.dateStyle ? { year: 'numeric' } : {}
  const dateFields: Intl.DateTimeFormatOptions = { ...ownFields, ...addYear }
  const datePart = () => {
    // The short weekday form ("Sa 02.01.") has its own writing and never had a year.
    if (style === formats.dateTime.weekday) {
      const short = formatDisplayDate(uiLocale, date, 'weekday', zone)
      return thisYear ? short : `${short}${uiLocale === 'de' ? '' : '/'}${day.slice(0, 4)}`
    }
    return thisYear ? withoutYear(format(dateFields), date) : format(dateFields).format(date)
  }

  const time = format(timeFields).format(date)
  if (day === today) return { today: true, date: '', time, stamp: time }
  const dateText = datePart()
  if (separator !== undefined) {
    return { today: false, date: dateText, time, stamp: `${dateText}${separator}${time}` }
  }
  const whole = format({ ...style, ...addYear })
  return { today: false, date: dateText, time, stamp: thisYear ? withoutYear(whole, date) : whole.format(date) }
}

export function formatDisplayStamp(
  locale: string | null | undefined,
  value: Date | number | string,
  timeZone?: string | null,
  options?: StampOptions
): string {
  return formatDisplayStampParts(locale, value, timeZone, options).stamp
}

type RoutineCadence = WorkCaptureChatRoutineDraft['cadence']
type RoutineCadenceFormatter = Pick<ReturnType<typeof useFormatter>, 'dateTime' | 'list'>

export function formatRoutineCadence(
  cadence: RoutineCadence,
  format: RoutineCadenceFormatter,
  translate: (kind: RoutineCadence['kind'], values?: Record<string, string | number>) => string,
): string {
  if (cadence.kind === 'hourly') return translate(cadence.kind)
  if (cadence.kind === 'weekly') {
    const weekdays = cadence.weekdays.map(day => format.dateTime(new Date(Date.UTC(2023, 0, 1 + day)), {
      weekday: 'long', timeZone: 'UTC',
    }))
    return translate(cadence.kind, { days: format.list(weekdays, { type: 'conjunction' }), time: cadence.time })
  }
  if (cadence.kind === 'monthly_day') {
    return translate(cadence.kind, { day: cadence.day, time: cadence.time })
  }
  return translate(cadence.kind, { time: cadence.time })
}

export type CalendarDateLocale = 'en' | 'de-AT'

export interface CalendarDateFormatters {
  readonly monthYear: (value: Date) => string
  readonly weekdayShort: (value: Date) => string
  readonly dayNumber: (value: Date) => string
  readonly fullDate: (value: Date) => string
}

/**
 * Calendar labels represent local civil dates. Keep the caller's explicit calendar locale and,
 * when no zone is supplied, let Intl use the host-local timezone rather than the configured
 * product timezone used by timestamp display helpers.
 */
export function createCalendarDateFormatters(
  locale: CalendarDateLocale,
  timeZone?: string
): CalendarDateFormatters {
  const zone = timeZone === undefined ? {} : { timeZone }
  const monthYear = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', ...zone })
  const weekdayShort = new Intl.DateTimeFormat(locale, { weekday: 'short', ...zone })
  const dayNumber = new Intl.DateTimeFormat(locale, { day: 'numeric', ...zone })
  const fullDate = new Intl.DateTimeFormat(locale, { dateStyle: 'full', ...zone })

  return {
    monthYear: (value) => monthYear.format(value),
    weekdayShort: (value) => weekdayShort.format(value),
    dayNumber: (value) => dayNumber.format(value),
    fullDate: (value) => fullDate.format(value),
  }
}

export function formatRelative(
  locale: UiLocale,
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  style: Intl.RelativeTimeFormatStyle = 'long'
): string {
  return new Intl.RelativeTimeFormat(formattingLocale(locale), { numeric: 'auto', style }).format(
    value,
    unit
  )
}

export function formatNumber(locale: UiLocale, value: number): string {
  const formatter = new Intl.NumberFormat(formattingLocale(locale), formats.number.decimal)
  const parts = formatter.formatToParts(value)
  return parts.map((part) => (locale === 'de' && part.type === 'group' ? '.' : part.value)).join('')
}

/** A round large number in words ("1 Mio."); small ones stay digits. */
export function formatCompactNumber(locale: UiLocale, value: number): string {
  return new Intl.NumberFormat(formattingLocale(locale), { notation: 'compact' }).format(value)
}

export function formatPercentage(locale: UiLocale, value: number): string {
  return new Intl.NumberFormat(formattingLocale(locale), formats.number.percent).format(value)
}

export function formatCurrency(locale: UiLocale, value: number, currencyCode: string): string {
  try {
    return new Intl.NumberFormat(formattingLocale(locale), {
      style: 'currency',
      currency: currencyCode,
    }).format(value)
  } catch {
    return `${formatNumber(locale, value)} ${currencyCode}`.trim()
  }
}

export function formatList(
  locale: UiLocale,
  values: readonly string[],
  type: ListFormatType = 'conjunction'
): string {
  const { ListFormat } = globalThis.Intl as unknown as IntlWithListFormat
  return new ListFormat(formattingLocale(locale), { type }).format(values)
}
