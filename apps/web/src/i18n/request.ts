import { cookies, headers } from 'next/headers'
import { getRequestConfig } from 'next-intl/server'
import { LOCALE_COOKIE_NAME, TIMEZONE_COOKIE_NAME } from '@sara/contracts'
import { DEFAULT_TIME_ZONE, isValidTimeZone } from './config'
import { formats } from './formats'
import { loadMessages } from './load-messages'
import { resolveUiLocale } from './locale-resolution'
import { createIntlErrorHandlers } from './error-handling'

export default getRequestConfig(async () => {
  const cookieStore = await cookies()
  const requestHeaders = await headers()
  const locale = resolveUiLocale(
    cookieStore.get(LOCALE_COOKIE_NAME)?.value,
    requestHeaders.get('accept-language')
  )
  const cookieTimeZone = cookieStore.get(TIMEZONE_COOKIE_NAME)?.value
  const timeZone = isValidTimeZone(cookieTimeZone) ? cookieTimeZone : DEFAULT_TIME_ZONE
  const messages = await loadMessages(locale)
  const fallbackMessages = locale === 'en' ? messages : await loadMessages('en')

  return {
    locale,
    timeZone,
    messages,
    formats,
    ...createIntlErrorHandlers(fallbackMessages),
  }
})
