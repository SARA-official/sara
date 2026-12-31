'use client'

import {
  type ComponentProps,
  type ReactNode,
  createContext,
  useContext,
  useMemo,
  lazy,
} from 'react'
import { NextIntlClientProvider, useMessages } from 'next-intl'
import { createIntlErrorHandlers } from './error-handling'
import { usePathname } from 'next/navigation'
import { mergeMessages, pageMessagePaths, pageMessages, prepareClientCatalog } from './client-catalog'

type ProviderProps = ComponentProps<typeof NextIntlClientProvider>
type Messages = NonNullable<ProviderProps['messages']>

const FallbackOverridesContext = createContext<Messages>({})

export interface IntlErrorHandlingProviderProps {
  children: ReactNode
  locale: string
  messages: Messages
  fallbackMessages?: Messages
  timeZone: string
  formats: NonNullable<ProviderProps['formats']>
}

export function IntlErrorHandlingProvider({
  children,
  locale,
  messages,
  fallbackMessages,
  timeZone,
  formats,
}: IntlErrorHandlingProviderProps) {
  const { onError, getMessageFallback } = useMemo(
    () => createIntlErrorHandlers(mergeMessages(messages, fallbackMessages ?? {})),
    [messages, fallbackMessages]
  )

  return (
    <FallbackOverridesContext.Provider value={fallbackMessages ?? {}}>
      <NextIntlClientProvider
        locale={locale}
        messages={messages}
        timeZone={timeZone}
        formats={formats}
        onError={onError as NonNullable<ProviderProps['onError']>}
        getMessageFallback={getMessageFallback as NonNullable<ProviderProps['getMessageFallback']>}
      >
        {children}
      </NextIntlClientProvider>
    </FallbackOverridesContext.Provider>
  )
}

/** The route template changes with the first path segment; the auth/shell providers stay outside
 * it. Parent shell copy is merged in memory, not serialized a second time with every page. */
function InheritedIntlProvider(props: IntlErrorHandlingProviderProps) {
  const parent = useMessages()
  const parentFallback = useContext(FallbackOverridesContext)
  const messages = useMemo(() => mergeMessages(parent, props.messages), [parent, props.messages])
  const fallback = useMemo(
    () => mergeMessages(parentFallback, props.fallbackMessages ?? {}),
    [parentFallback, props.fallbackMessages]
  )
  return <IntlErrorHandlingProvider {...props} messages={messages} fallbackMessages={fallback} />
}

interface RouteIntlProviderProps extends IntlErrorHandlingProviderProps {
  catalogPathname?: string | null
}

// Retained templates load only the destination's copy; an unknown route keeps the complete fallback.
const lazyCatalogs = new Map<string, ReturnType<typeof makeLazyCatalog>>()
function makeLazyCatalog(locale: 'de' | 'en', pathname: string) {
  return lazy(async () => {
    const { loadMessages } = await import('./load-messages')
    const paths = pageMessagePaths(pathname)
    const english = await loadMessages('en', paths)
    const localized = locale === 'en' ? english : await loadMessages(locale, paths)
    const catalog = prepareClientCatalog(pageMessages(localized, pathname), pageMessages(english, pathname))
    return {
      default: (props: IntlErrorHandlingProviderProps) => (
        <InheritedIntlProvider
          {...props}
          messages={catalog.messages}
          fallbackMessages={catalog.fallbackMessages}
        />
      ),
    }
  })
}

export function RouteIntlProvider(props: RouteIntlProviderProps) {
  const pathname = usePathname()
  const initialPaths = pageMessagePaths(props.catalogPathname)
  const destinationPaths = pageMessagePaths(pathname)
  if (initialPaths !== null && pathname && JSON.stringify(initialPaths) !== JSON.stringify(destinationPaths)) {
    const locale = props.locale === 'de' ? 'de' : 'en'
    const key = JSON.stringify([locale, destinationPaths])
    let Catalog = lazyCatalogs.get(key)
    if (!Catalog) {
      Catalog = makeLazyCatalog(locale, pathname)
      lazyCatalogs.set(key, Catalog)
    }
    // Every Next path change (router push/replace/refresh, redirect, popstate, history patches) runs in a
    // transition (checked in 16.1.6), so React keeps the page on screen until the next one and its copy are
    // ready. No Suspense boundary here: one mounted now would show its fallback instead of the old page, and
    // one always present, above the admin and settings layouts, would turn their 307 and notFound into 200.
    return <Catalog {...props} />
  }
  return <InheritedIntlProvider {...props} />
}
