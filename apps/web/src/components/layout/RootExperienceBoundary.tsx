'use client'

import { Suspense, useEffect } from 'react'
import { usePathname } from 'next/navigation'
import { ActivityTrackingProvider } from '@/components/activity/ActivityTrackingProvider'
import { AppShell } from '@/components/layout/AppShell'
import { ModulesProvider } from '@/components/modules/ModulesProvider'
import { NotificationProvider } from '@/components/notifications/NotificationProvider'
import { CompatibilityRedirectTracker } from '@/components/navigation/CompatibilityRedirectTracker'
import { ConnectionState } from '@/components/providers/ConnectionState'
// Catches the browser's install offer early, on every route; Today and the settings show it.
import '@/components/pwa/install-device'
import { SettingsRouteTracker } from '@/components/settings/SettingsRouteTracker'
import { ComposerHost } from '@/features/communication/compose/ComposerHost'
import { HatProvider } from '@/lib/hat-context'
import type { HatBootstrapHint } from '@/lib/hat-bootstrap'

export function isPlatformAdminPath(pathname: string | null): boolean {
  return pathname === '/admin' || pathname?.startsWith('/admin/') === true
}

/**
 * Routes that bring their own full-page frame and must not be wrapped in workspace chrome.
 *
 * The four auth paths are the unauthenticated entry points (docs/AUTHENTICATION.md). A
 * visitor there has no session, so sidebar navigation, the header clock, notifications, and
 * the mobile tab bar were advertising a workspace that does not exist. `/design-system` is
 * the direct-URL-only internal catalog; it renders its own heading and page frame.
 */
const STANDALONE_PATHS = [
  '/login',
  '/register',
  '/forgot-password',
  '/reset-password',
  '/design-system',
] as const

export function isStandalonePath(pathname: string | null): boolean {
  if (!pathname) return false
  return STANDALONE_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`))
}

/**
 * Keeps the platform administration environment and the standalone public routes out of
 * workspace-only state. Authentication, query caching, theming, and toasts remain shared in
 * the root layout; workspace navigation and tenant-scoped providers live here.
 */
export function RootExperienceBoundary({
  children,
  initialHatDisplay,
  initialNavigationWidth,
  initialChatRailWidth,
  initialChatRailOpen,
  initialCompanionWidth,
  initialCompanionOpen,
  initialCompanionSheetHeight,
}: {
  children: React.ReactNode
  initialHatDisplay?: HatBootstrapHint | null
  initialNavigationWidth?: number
  initialChatRailWidth?: number
  initialChatRailOpen?: boolean
  initialCompanionWidth?: number
  initialCompanionOpen?: boolean
  initialCompanionSheetHeight?: import('@/lib/chat-rail-cookie').CompanionSheetHeight | null
}) {
  const pathname = usePathname()

  useEffect(() => {
    const root = document.documentElement
    const onPointerDown = () => {
      root.dataset.saraFocusModality = 'pointer'
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) {
        root.dataset.saraFocusModality = 'keyboard'
      }
    }
    // A layout scroll region is focusable (tabindex=0) so it can be scrolled by keyboard, which
    // also means a click on empty page space focuses it. The browser then turns :focus-visible on
    // for it at the next key press (an arrow key, a shortcut, a screenshot chord), and the
    // modality flag flips to 'keyboard' at that same key press — so a region-sized focus ring
    // appeared around the whole main area without anyone tabbing into it. Remember how the region
    // got its focus instead: only a region reached by keyboard shows its ring. A tab panel is the
    // same kind of focusable container (the Work page's panel fills the main area).
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (!target.matches('[data-sara-scroll-owner], [role="tabpanel"]')) return
      if (root.dataset.saraFocusModality !== 'keyboard') target.dataset.saraFocusOrigin = 'pointer'
    }
    const onFocusOut = (event: FocusEvent) => {
      const target = event.target
      // The window losing focus blurs the region too; it is still the same pointer focus when the
      // window comes back.
      if (!(target instanceof HTMLElement) || !document.hasFocus()) return
      delete target.dataset.saraFocusOrigin
    }
    // Text fields and focus restored by dialogs can match :focus-visible after a tap.
    // Keep that browser semantic, but show focus decoration only for keyboard interaction.
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('focusout', onFocusOut, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('focusout', onFocusOut, true)
      delete root.dataset.saraFocusModality
    }
  }, [])

  return (
    <>
      <Suspense fallback={null}>
        <CompatibilityRedirectTracker />
      </Suspense>
      {isPlatformAdminPath(pathname) || isStandalonePath(pathname) || pathname === '/welcome' ? (
        children
      ) : (
        <HatProvider>
          <NotificationProvider>
            <ModulesProvider>
              <AppShell
                initialHatDisplay={initialHatDisplay}
                initialNavigationWidth={initialNavigationWidth}
                initialChatRailWidth={initialChatRailWidth}
                initialChatRailOpen={initialChatRailOpen}
                initialCompanionWidth={initialCompanionWidth}
                initialCompanionOpen={initialCompanionOpen}
                initialCompanionSheetHeight={initialCompanionSheetHeight}
              >
                {children}
              </AppShell>
            </ModulesProvider>
            <ComposerHost />
            <SettingsRouteTracker />
            <ActivityTrackingProvider />
            <ConnectionState />
          </NotificationProvider>
        </HatProvider>
      )}
    </>
  )
}
