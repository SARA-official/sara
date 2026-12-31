import { DEFAULT_UI_LOCALE, isUiLocale, normalizeBrowserLocale, type UiLocale } from './config'

export function resolveUiLocale(
  cookieLocale: string | null | undefined,
  acceptLanguage: string | null | undefined
): UiLocale {
  if (isUiLocale(cookieLocale)) return cookieLocale
  return normalizeBrowserLocale(acceptLanguage) ?? DEFAULT_UI_LOCALE
}
