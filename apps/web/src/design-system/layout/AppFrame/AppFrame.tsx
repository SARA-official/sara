'use client'

import * as React from 'react'

import { useKeyboardOpen } from '@/lib/hooks/useKeyboardOpen'

import styles from './AppFrame.module.css'
import { NavigationResizer } from './NavigationResizer'
import { useNavigationResize } from './useNavigationResize'

export type AppFrameNavigationMode = 'auto' | 'open' | 'collapsed'

export interface AppFrameProps {
  id?: string
  children?: React.ReactNode
  navigation?: React.ReactNode
  commandBar?: React.ReactNode
  mobileBar?: React.ReactNode
  mobileNavigation?: React.ReactNode
  /**
   * What `mobileNavigation` is. `tabs` (default) is the shell's tab bar; `footer` is a phone footer
   * (`PhoneFooter`) whose drawer rises over the page, so the slot must not clip and takes the footer's own height.
   */
  mobileNavigationKind?: 'tabs' | 'footer'
  /**
   * The phone footer has no bar of its own (`LiquidFooter`): below 768px the workspace then reaches to the
   * bottom of the screen and publishes the footer's height as `--sara-footer-underlap`. A region that takes
   * it up scrolls on underneath the footer (see README); every other one still ends above it.
   */
  mobileNavigationFloating?: boolean
  navigationMode?: AppFrameNavigationMode
  navigationLabel: string
  mainLabel: string
  skipLinkLabel: string
  navigationKey: string
  routeAnnouncement: string
  contentId?: string
  onBeforeNavigation?: () => void
  /**
   * The navigation rail width read server-side from its cookie, so this client component's
   * very first render (during SSR) already agrees with what `useNavigationResize` will read on
   * the client, instead of the two starting from different values (DEFAULT_NAVIGATION_WIDTH on
   * the server vs. a stored width on the client) and React reporting a hydration mismatch.
   * Defaults to DEFAULT_NAVIGATION_WIDTH for callers that don't have a cookie to read (preview,
   * tests).
   */
  initialNavigationWidth?: number
  /**
   * A second column between the navigation and the workspace (the chat rail, SPEC §2). Absent on
   * every route that does not bring one: the frame then paints exactly the two-column grid it has
   * always painted, with no attribute, no variable and no rule applying to it.
   */
  leadingPanel?: React.ReactNode
  /**
   * The leading panel's width in px, already resolved by the caller (0 while collapsed). Feeds
   * `--sara-chat-rail-width`, the middle track of the three-column grid.
   */
  leadingPanelWidth?: number
  /** While the panel's resize handle is dragged the width transition switches off (SPEC §2(b)). */
  leadingPanelDragging?: boolean
  /** Optional companion column, present only while its desktop panel is open. */
  trailingPanel?: React.ReactNode
  /** The trailing panel's width in px (the reader's dragged width); absent keeps the 420px measure. */
  trailingPanelWidth?: number
}

function closeOpenDialogs(): void {
  document
    .querySelectorAll<HTMLElement>('[role="dialog"]:not([aria-hidden="true"]), dialog[open]')
    .forEach((dialog) => {
      if (dialog.hasAttribute('data-sara-preserve-on-navigation')) return
      dialog.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          code: 'Escape',
          bubbles: true,
          cancelable: true,
        })
      )
      if (dialog.tagName === 'DIALOG' && 'close' in dialog) {
        const nativeDialog = dialog as HTMLDialogElement
        nativeDialog.close()
      }
    })
}

function focusTarget(target: HTMLElement): void {
  if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1')
  target.focus({ preventScroll: true })
}

function focusRouteTarget(main: HTMLElement): void {
  const heading = main.querySelector<HTMLElement>('[data-sara-route-heading]')
  focusTarget(heading ?? main)
}

export const AppFrame = React.forwardRef<HTMLDivElement, AppFrameProps>(
  (
    {
      children,
      navigation,
      commandBar,
      mobileBar,
      mobileNavigation,
      mobileNavigationKind = 'tabs',
      mobileNavigationFloating = false,
      navigationMode = 'auto',
      navigationLabel,
      mainLabel,
      skipLinkLabel,
      navigationKey,
      routeAnnouncement,
      contentId,
      onBeforeNavigation,
      id,
      initialNavigationWidth,
      leadingPanel,
      leadingPanelWidth,
      leadingPanelDragging = false,
      trailingPanel,
      trailingPanelWidth,
    },
    ref
  ) => {
    const generatedId = React.useId().replace(/:/g, '')
    const resolvedContentId = contentId ?? `sara-main-${generatedId}`
    const mainRef = React.useRef<HTMLElement>(null)
    const previousNavigationKey = React.useRef(navigationKey)
    const [announcement, setAnnouncement] = React.useState('')
    const navigationResize = useNavigationResize(initialNavigationWidth)
    /* The visible area while the on-screen keyboard is open; the phone stylesheet sizes the frame to it. */
    const keyboardOpen = useKeyboardOpen({ thresholdPx: 150, focusedThresholdPx: 50 })
    const [visibleArea, setVisibleArea] = React.useState<{ top: number; height: number } | null>(null)

    React.useEffect(() => {
      const viewport = window.visualViewport
      if (!keyboardOpen || !viewport) {
        setVisibleArea(null)
        return undefined
      }
      const measure = () => {
        const top = Math.round(viewport.offsetTop)
        const height = Math.round(viewport.height)
        setVisibleArea((current) => (current?.top === top && current.height === height ? current : { top, height }))
      }
      measure()
      viewport.addEventListener('resize', measure)
      viewport.addEventListener('scroll', measure)
      return () => {
        viewport.removeEventListener('resize', measure)
        viewport.removeEventListener('scroll', measure)
      }
    }, [keyboardOpen])

    React.useEffect(() => {
      if (previousNavigationKey.current === navigationKey) return
      previousNavigationKey.current = navigationKey
      onBeforeNavigation?.()
      closeOpenDialogs()
      let cancelled = false
      queueMicrotask(() => {
        if (cancelled) return
        if (mainRef.current && !document.querySelector('[role="dialog"][data-sara-preserve-on-navigation]')) {
          focusRouteTarget(mainRef.current)
        }
        setAnnouncement(routeAnnouncement)
      })
      return () => {
        cancelled = true
      }
    }, [navigationKey, onBeforeNavigation, routeAnnouncement])

    const moveToMain = (event: React.MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault()
      if (mainRef.current) focusTarget(mainRef.current)
    }

    // The rail width only enters the frame's inline style where a rail exists: a route without a
    // leading panel keeps the exact style attribute it has always had.
    const frameStyle = {
      '--sara-navigation-width': `${navigationResize.width}px`,
      ...(leadingPanel
        ? { '--sara-chat-rail-width': `${leadingPanelWidth ?? 0}px` }
        : null),
      ...(trailingPanel && trailingPanelWidth
        ? { '--sara-companion-width': `min(${trailingPanelWidth}px, 50vw)` }
        : null),
      ...(visibleArea
        ? {
            '--sara-frame-visible-top': `${visibleArea.top}px`,
            '--sara-frame-visible-height': `${visibleArea.height}px`,
          }
        : null),
    } as React.CSSProperties

    return (
      <div
        id={id}
        ref={ref}
        className={styles.frame}
        data-navigation-mode={navigationMode}
        data-leading-panel={leadingPanel ? '' : undefined}
        data-trailing-panel={trailingPanel ? '' : undefined}
        data-chat-rail-dragging={leadingPanel && leadingPanelDragging ? '' : undefined}
        style={frameStyle}
        data-mobile-navigation={mobileNavigation ? (mobileNavigationKind === 'footer' ? 'footer' : undefined) : 'none'}
        data-mobile-navigation-floating={
          mobileNavigation && mobileNavigationKind === 'footer' && mobileNavigationFloating ? '' : undefined
        }
        data-sara-app-frame=""
        data-keyboard-open={visibleArea ? 'true' : undefined}
      >
        <a className={styles.skipLink} href={`#${resolvedContentId}`} onClick={moveToMain}>
          {skipLinkLabel}
        </a>

        <div className={styles.mobileBar}>{mobileBar}</div>

        <header className={styles.commandBar}>{commandBar}</header>

        <aside className={styles.navigation} aria-label={navigationLabel}>
          {navigation}
        </aside>
        {navigationMode !== 'collapsed' ? (
          <NavigationResizer
            width={navigationResize.width}
            dragging={navigationResize.dragging}
            onPointerDown={navigationResize.onPointerDown}
            onReset={navigationResize.reset}
          />
        ) : null}

        {leadingPanel ? <div className={styles.leadingPanel}>{leadingPanel}</div> : null}

        <div className={styles.workspace}>
          <main ref={mainRef} id={resolvedContentId} className={styles.main} aria-label={mainLabel}>
            {children}
          </main>
        </div>

        {trailingPanel ? <div className={styles.trailingPanel}>{trailingPanel}</div> : null}

        <div className={styles.mobileNavigation}>{mobileNavigation}</div>
        <div className={styles.announcement} role="status" aria-live="polite" aria-atomic="true">
          {announcement}
        </div>
      </div>
    )
  }
)
AppFrame.displayName = 'AppFrame'
