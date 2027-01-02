import { STAMP, formatDisplayStamp } from '@/i18n/formats'
/** Shared next-intl contract and locale-aware format adapters for the inbound-email surface. */

export const SETTINGS_INBOUND_EMAIL_NAMESPACE = 'settings.inboundEmail' as const

export type InboundEmailMessageValues = Record<string, string | number | Date>

/** The subset of the next-intl translator consumed by pure semantic mapping helpers. */
export interface InboundEmailTranslator {
  (key: string, values?: InboundEmailMessageValues): string
  has(key: string): boolean
}

/** The subset of the active-locale next-intl formatter consumed by pure format helpers. */
export interface InboundEmailFormatter {
  number(value: number, options?: Intl.NumberFormatOptions): string
  dateTime(value: Date, options?: Intl.DateTimeFormatOptions): string
}

export function formatCount(formatter: InboundEmailFormatter, value: number): string {
  return formatter.number(value)
}

/** Scores use their recorded scale; format and round them without rescaling. */
export function formatScore(formatter: InboundEmailFormatter, value: number | null): string | null {
  if (value === null || Number.isNaN(value)) return null
  return formatter.number(value, { maximumFractionDigits: 2 })
}

export function formatConfidence(
  formatter: InboundEmailFormatter,
  value: number | null
): string | null {
  if (value === null || Number.isNaN(value)) return null
  return formatter.number(value, { style: 'percent', maximumFractionDigits: 0 })
}

export function formatDateTime(value: string | null): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return formatDisplayStamp(null, date, undefined, { style: STAMP.medium, plain: true })
}
