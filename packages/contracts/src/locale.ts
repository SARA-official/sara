export const UI_LOCALES = ['en', 'de'] as const
export type UiLocale = (typeof UI_LOCALES)[number]
export const DEFAULT_UI_LOCALE: UiLocale = 'en'

export const FORMAT_LOCALE_BY_UI_LOCALE = {
  en: 'en-GB',
  de: 'de-AT',
} as const

export const DEFAULT_TIME_ZONE = 'Europe/Vienna'

export const LOCALE_COOKIE_NAME = 'sara_locale'
export const TIMEZONE_COOKIE_NAME = 'sara_timezone'
export const LOCALE_HEADER_NAME = 'X-User-Locale'
export const TIMEZONE_HEADER_NAME = 'X-User-Timezone'

export function isUiLocale(value: unknown): value is UiLocale {
  return typeof value === 'string' && UI_LOCALES.includes(value as UiLocale)
}

export function normalizeBrowserLocale(acceptLanguage: string | null | undefined): UiLocale | null {
  if (typeof acceptLanguage !== 'string' || acceptLanguage.trim() === '') return null

  const candidates = acceptLanguage
    .split(',')
    .map((entry, index) => {
      const [rawLanguage = '', ...rawParameters] = entry.split(';')
      const language = rawLanguage.trim().toLowerCase()
      let quality = 1

      for (const rawParameter of rawParameters) {
        const match = rawParameter.trim().match(/^q\s*=\s*(.+)$/iu)
        if (!match) continue
        const parsed = Number(match[1])
        quality = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0
        break
      }

      const primaryLanguage = language.split('-')[0]
      const locale = isUiLocale(primaryLanguage) ? primaryLanguage : null
      return { index, locale, quality }
    })
    .filter(
      (candidate): candidate is { index: number; locale: UiLocale; quality: number } =>
        candidate.locale !== null && candidate.quality > 0
    )
    .sort((left, right) => right.quality - left.quality || left.index - right.index)

  return candidates[0]?.locale ?? null
}

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '') return false

  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format()
    return true
  } catch {
    return false
  }
}
