'use client'

import { MobileLayoutProvider } from '@/components/layout/MobileLayout'
import { usePhoneFooterStyle } from '@/components/layout/PhoneFooterStyleProvider'
import type { HatBootstrapHint } from '@/lib/hat-bootstrap'
import {
  ShellNavigationProvider,
  useShellNavigation,
} from '@/components/layout/ShellNavigationContext'
import { AppFrame } from '@/design-system/layout/AppFrame'
import { MobileDrawerCoordinator } from '@/design-system/patterns/MobileDrawer'

import styles from './AppShell.module.css'

/**
 * Keeps the route content out of the direct children of an HTML element. While the module behind
 * `app/error.tsx` is still loading, Next hands the route over as a lazy node. If that node sits
 * directly in a `<div>` or `<main>`, React (19.3 canary in Next 16.1) repeats the element once the
 * module arrives, but has already stepped into its server HTML, and reports a hydration mismatch
 *. A component in between can be repeated safely.
 */
function RouteContent({ children }: { children: React.ReactNode }) {
  return children
}

function RuntimeAppFrame({
  children,
  initialNavigationWidth,
}: {
  children: React.ReactNode
  initialNavigationWidth?: number
}) {
  const shell = useShellNavigation()
  const { style: phoneFooterStyle } = usePhoneFooterStyle()
  const content = <RouteContent>{children}</RouteContent>

  return (
    <AppFrame
      navigation={shell.navigation}
      commandBar={shell.commandBar}
      mobileBar={shell.mobileBar}
      mobileNavigation={shell.mobileNavigation}
      mobileNavigationKind={shell.mobileNavigationKind}
      mobileNavigationFloating={phoneFooterStyle === 'liquid'}
      navigationMode={shell.navigationMode}
      navigationLabel={shell.navigationLabel}
      mainLabel={shell.mainLabel}
      skipLinkLabel={shell.skipLinkLabel}
      navigationKey={shell.navigationKey}
      routeAnnouncement={shell.routeAnnouncement}
      onBeforeNavigation={shell.closeTransientNavigation}
      initialNavigationWidth={initialNavigationWidth}
      leadingPanel={shell.leadingPanel}
      leadingPanelWidth={shell.leadingPanelWidth}
      leadingPanelDragging={shell.leadingPanelDragging}
      trailingPanel={shell.trailingPanel}
      trailingPanelWidth={shell.trailingPanelWidth}
    >
      {/*
        A migrated route brings its own layout primitive and its own scroll containers. Wrapping
        it in the compatibility scroller would nest a second one inside it, so the shell steps
        aside. The route list lives in `route-scroll-ownership`; the shell only reads the answer,
        which keeps route knowledge out of this file.
      */}
      {shell.routeOwnsScroll ? (
        content
      ) : (
        <div
          className={styles.routeScroll}
          data-sara-scroll-owner="legacy-route-compatibility"
        >
          {content}
        </div>
      )}
    </AppFrame>
  )
}

export function AppShell({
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
  return (
    <MobileLayoutProvider>
      <MobileDrawerCoordinator>
        <ShellNavigationProvider
          initialHatDisplay={initialHatDisplay}
          initialChatRailWidth={initialChatRailWidth}
          initialChatRailOpen={initialChatRailOpen}
          initialCompanionWidth={initialCompanionWidth}
          initialCompanionOpen={initialCompanionOpen}
          initialCompanionSheetHeight={initialCompanionSheetHeight}
        >
          <RuntimeAppFrame initialNavigationWidth={initialNavigationWidth}>
            {children}
          </RuntimeAppFrame>
        </ShellNavigationProvider>
      </MobileDrawerCoordinator>
    </MobileLayoutProvider>
  )
}
