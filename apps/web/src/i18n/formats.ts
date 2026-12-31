import type { WorkCaptureChatRoutineDraft } from '@sara/contracts'
import type { useFormatter } from 'next-intl'

import {
  DEFAULT_TIME_ZONE,
  FORMAT_LOCALE_BY_UI_LOCALE,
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
