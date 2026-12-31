import type { ReactNode } from 'react'
import { headers } from 'next/headers'
import { getLocale, getMessages, getTimeZone } from 'next-intl/server'
import { RouteIntlProvider } from '@/i18n/IntlErrorHandlingProvider'
import { loadMessages } from '@/i18n/load-messages'
import { formats } from '@/i18n/formats'
import {
  ROUTE_PATH_HEADER,
  FULL_CATALOG_PROBE_HEADER,
  pageMessages,
  prepareClientCatalog,
} from '@/i18n/client-catalog'

/** Route-level lifetime, unlike the persistent root layout. A navigation from Today to another
 * module therefore receives that module's catalogue while auth, shell and query state persist. */
export default async function Template({ children }: { children: ReactNode }) {
  const [requestHeaders, locale, messages, timeZone] = await Promise.all([
    headers(),
    getLocale(),
    getMessages(),
    getTimeZone(),
  ])
  if (requestHeaders.get(FULL_CATALOG_PROBE_HEADER) === '1') return children
  const english = locale === 'en' ? messages : await loadMessages('en')
  const pathname = requestHeaders.get(ROUTE_PATH_HEADER)
  const catalog = prepareClientCatalog(
    pageMessages(messages, pathname),
    pageMessages(english, pathname)
  )
  return (
    <RouteIntlProvider
      catalogPathname={pathname}
      locale={locale}
      timeZone={timeZone}
      formats={formats}
      messages={catalog.messages}
      fallbackMessages={catalog.fallbackMessages}
    >
      {children}
    </RouteIntlProvider>
  )
}
