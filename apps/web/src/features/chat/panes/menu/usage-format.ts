import type { ChatThreadUsage } from '@sara/contracts'
import { useLocale, useTranslations } from 'next-intl'

import { FORMAT_LOCALE_BY_UI_LOCALE, type UiLocale } from '@/i18n/config'
import { formatDisplayDate } from '@/i18n/formats'
import { resolveClientTimezone } from '@/lib/locale-cookie'

export type UsageLine = ChatThreadUsage['breakdown'][number]
export type PriceTier = UsageLine['price_tiers'][number]

export function useUsageFormat() {
  const locale = useLocale() as UiLocale
  const t = useTranslations('chat.usage')
  const zone = resolveClientTimezone()
  const time = new Intl.DateTimeFormat(FORMAT_LOCALE_BY_UI_LOCALE[locale], {
    timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
  })
  const numbers = new Intl.NumberFormat(locale, { useGrouping: true, maximumFractionDigits: 20 })
  const unknown = t('unknown')
  const number = (value: number | null) => value === null ? unknown : numbers.format(value)
  // Milliseconds are kept; today drops the date and this year drops the year.
  const stamp = (value: string | null) => {
    if (!value) return unknown
    const day = formatDisplayDate(locale, value, 'dense', zone)
    const today = formatDisplayDate(locale, new Date(), 'dense', zone)
    const clock = time.format(new Date(value))
    if (day === today) return clock
    const shown = day.slice(-4) === today.slice(-4) ? formatDisplayDate(locale, value, 'dayMonth', zone) : day
    return `${shown}, ${clock}`
  }

  // Keep the entire decimal string, including trailing zeros and fractions below floating point precision.
  const decimal = (value: string | null) => {
    if (value === null) return unknown
    const [whole, fraction] = value.replace(/^-/, '').split('.')
    return (value.startsWith('-') ? '-' : '') + numbers.format(BigInt(whole)) +
      (fraction ? (locale === 'de' ? ',' : '.') + fraction : '')
  }
  return { t, locale, zone, number, decimal, stamp, unknown }
}

// Sum stored amounts, never quantity times rate. Missing prices cannot establish a zero cost.
export function priceTotals(tiers: PriceTier[]) {
  const sums = new Map<string, { event: string; currency: string | null; micros: bigint | null }>()
  for (const { event_type: event, currency, amount_micros: amount } of tiers) {
    const key = JSON.stringify([event, currency])
    const entry = sums.get(key) ?? { event, currency, micros: 0n }
    entry.micros = entry.micros === null || amount === null ? null : entry.micros + BigInt(amount)
    sums.set(key, entry)
  }
  return Array.from(sums.values(), ({ event, currency, micros }) => {
    const digits = micros?.toString().replace(/^-/, '').padStart(7, '0')
    const amount = micros === null || !digits ? null :
      (micros < 0n ? '-' : '') + digits.slice(0, -6) + '.' + digits.slice(-6)
    return { event, currency, amount }
  })
}
