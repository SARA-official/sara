import type { Metadata, Viewport } from 'next'
import { Suspense } from 'react'
import '../assets/fonts/fonts.css'
import './globals.css'
import '../design-system/tokens/index.css'
import '../design-system/adapters/calendar/index.css'
import '../design-system/adapters/email-preview/index.css'
import '../design-system/adapters/chat-motion/index.css'
import '../design-system/adapters/scrollbars/index.css'
import { ThemeProvider } from '@/components/providers/ThemeProvider'
import { QueryProvider } from '@/lib/query-client'
import { AuthProvider } from '@/lib/supabase/auth-context'
// By path: the barrel in a server component would put every primitive into the root layout's chunk.
import { Toaster } from '@/design-system/primitives/Toast'
import { RootExperienceBoundary } from '@/components/layout/RootExperienceBoundary'
import { AvailabilityOverlay } from '@/components/shell/AvailabilityOverlay'
import { readSessionHatBootstrapHint } from '@/lib/hat-bootstrap'
import { BrowserPageTitle } from '@/components/layout/BrowserPageTitle'
import { getLocale, getMessages, getTimeZone } from 'next-intl/server'
import { IntlErrorHandlingProvider } from '@/i18n/IntlErrorHandlingProvider'
import { LocaleSynchronizer } from '@/i18n/LocaleSynchronizer'
import { loadMessages } from '@/i18n/load-messages'
import { formats } from '@/i18n/formats'
import {
  FULL_CATALOG_PROBE_HEADER,
  SHELL_MESSAGE_PATHS,
  pickMessagePaths,
  prepareClientCatalog,
} from '@/i18n/client-catalog'
import { AppearanceSynchronizer } from '@/design-system/providers/AppearanceSynchronizer'
import { AppearanceBootstrap } from '@/design-system/providers/AppearanceBootstrap'
import { headers } from 'next/headers'
import { DEFAULT_NAVIGATION_WIDTH, readNavigationWidthCookie } from '@/lib/navigation-width-cookie'
import { DEFAULT_PHONE_FOOTER_STYLE, readPhoneFooterStyle } from '@/lib/phone-footer-style'
import { PhoneFooterStyleProvider } from '@/components/layout/PhoneFooterStyleProvider'
import { DEFAULT_CHAT_WAIT_STYLE, readChatWaitStyle } from '@/lib/chat-wait-style'
import { ChatWaitStyleProvider } from '@/components/layout/ChatWaitStyleProvider'
import {
  DEFAULT_CHAT_RAIL_WIDTH,
  DEFAULT_COMPANION_WIDTH,
  readChatRailOpenCookie,
  readCompanionOpenCookie,
  readCompanionSheetHeightCookie,
  readCompanionWidthCookie,
  readChatRailWidthCookie,
} from '@/lib/chat-rail-cookie'

export const metadata: Metadata = {
  title: 'SARA | Executive Assistant',
  description: 'AI-powered task management and proposal system',
  manifest: '/manifest.json',
  appleWebApp: {
    capable: true,
    title: 'SARA',
    // Let MobileBar paint the top inset; its padding keeps controls below it.
    statusBarStyle: 'black-translucent',
  },
  formatDetection: {
    telephone: false,
  },
  icons: {
    icon: [
      { url: '/icons/favicon.svg', type: 'image/svg+xml' },
      { url: '/icons/favicon-32.png', sizes: '32x32', type: 'image/png' },
      { url: '/icons/favicon-16.png', sizes: '16x16', type: 'image/png' },
    ],
    shortcut: [{ url: '/favicon.ico' }],
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // Without cover, iOS keeps the viewport inside the safe area and every
  // env(safe-area-inset-*) in the codebase resolves to 0 — the mobile tab bar and sheets
  // then sit under the home indicator at 390x844.
  viewportFit: 'cover',
  // AppearanceBootstrap resolves theme-color from the active bar, not a fixed palette.
  colorScheme: 'light dark',
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const [locale, messages, timeZone, requestHeaders] = await Promise.all([
    getLocale(),
    getMessages(),
    getTimeZone(),
    headers(),
  ])
  const fallbackMessages = locale === 'en' ? messages : await loadMessages('en')
  // Only an opt-in timing probe can request the old full payload for an in-process A/B.
  const clientCatalog =
    requestHeaders.get(FULL_CATALOG_PROBE_HEADER) === '1'
      ? { messages, fallbackMessages }
      : prepareClientCatalog(
          pickMessagePaths(messages, SHELL_MESSAGE_PATHS),
          pickMessagePaths(fallbackMessages, SHELL_MESSAGE_PATHS)
        )
  // Read the same way the client will: a cookie, not localStorage, so this first — server —
  // render of AppFrame already agrees with the client's first render instead of both disagreeing
  // and React reporting a hydration mismatch. See navigation-width-cookie.ts.
  const cookieHeader = requestHeaders.get('cookie') ?? undefined
  const initialNavigationWidth = readNavigationWidthCookie(cookieHeader) ?? DEFAULT_NAVIGATION_WIDTH
  // The chat rail's two cookies, read the same way for the same reason: the frame's middle grid
  // track and the rail's collapsed state must not flicker between the server's and the client's
  // first answer. See chat-rail-cookie.ts.
  const initialChatRailWidth = readChatRailWidthCookie(cookieHeader) ?? DEFAULT_CHAT_RAIL_WIDTH
  const initialChatRailOpen = readChatRailOpenCookie(cookieHeader) ?? true
  // The companion panel's cookies: read here so its width, open state and phone-sheet height are
  // part of the very first frame instead of arriving after the load.
  const initialCompanionWidth = readCompanionWidthCookie(cookieHeader) ?? DEFAULT_COMPANION_WIDTH
  const initialCompanionOpen = readCompanionOpenCookie(cookieHeader) ?? false
  const initialCompanionSheetHeight = readCompanionSheetHeightCookie(cookieHeader)
  const initialPhoneFooterStyle = readPhoneFooterStyle(cookieHeader) ?? DEFAULT_PHONE_FOOTER_STYLE
  const initialChatWaitStyle = readChatWaitStyle(cookieHeader) ?? DEFAULT_CHAT_WAIT_STYLE
  const initialHatDisplay = await readSessionHatBootstrapHint(cookieHeader)

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        <AppearanceBootstrap />
      </head>
      <body>
        <IntlErrorHandlingProvider
          locale={locale}
          messages={clientCatalog.messages}
          fallbackMessages={clientCatalog.fallbackMessages}
          timeZone={timeZone}
          formats={formats}
        >
          <AuthProvider>
            <QueryProvider>
              <ThemeProvider
                attribute="class"
                defaultTheme="system"
                enableSystem
                enableColorScheme
                storageKey="theme"
                disableTransitionOnChange
              >
                <AppearanceSynchronizer />
                <LocaleSynchronizer />
                <Suspense fallback={null}>
                  <BrowserPageTitle />
                </Suspense>
                <PhoneFooterStyleProvider initialStyle={initialPhoneFooterStyle}>
                <ChatWaitStyleProvider initialStyle={initialChatWaitStyle}>
                <RootExperienceBoundary
                  initialHatDisplay={initialHatDisplay}
                  initialNavigationWidth={initialNavigationWidth}
                  initialChatRailWidth={initialChatRailWidth}
                  initialChatRailOpen={initialChatRailOpen}
                  initialCompanionWidth={initialCompanionWidth}
                  initialCompanionOpen={initialCompanionOpen}
                  initialCompanionSheetHeight={initialCompanionSheetHeight}
                >
                  {children}
                </RootExperienceBoundary>
                </ChatWaitStyleProvider>
                </PhoneFooterStyleProvider>
                <Toaster />
              </ThemeProvider>
            </QueryProvider>
            {/* Core availability belongs to the tab, across workspace and route changes. */}
            <AvailabilityOverlay />
          </AuthProvider>
        </IntlErrorHandlingProvider>
      </body>
    </html>
  )
}
