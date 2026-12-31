'use client'

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type UIEvent,
} from 'react'

import type { RouteLayoutType } from '@sara/contracts'

import { Sheet, SheetContent } from '../../primitives/Sheet'
import { useNestedScrollOwnerWarning } from '../AppFrame/layout-invariants'
import styles from './SplitLayout.module.css'
import {
  INITIAL_SCROLL_INTENT,
  reduceScrollIntent,
  startScrollIntent,
  type ScrollIntentState,
} from './scroll-intent'

export const SPLIT_LAYOUT_TYPE = 'split' satisfies RouteLayoutType
const MOBILE_QUERY = '(width < 768px)'
const SCROLL_IDLE_DELAY_MS = 700

function subscribeToMobileViewport(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function')
    return () => undefined
  const query = window.matchMedia(MOBILE_QUERY)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

function getMobileViewportSnapshot(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(MOBILE_QUERY).matches
  )
}

export interface SplitLayoutProps {
  /** The always-present primary pane. */
  primary: ReactNode
  /** The optional sources or detail pane. */
  secondary?: ReactNode
  /** Accessible name for the primary scrolling region. */
  primaryLabel: string
  /** Accessible name for the secondary scrolling region. */
  secondaryLabel: string
  /** Whether the optional secondary pane is exposed. */
  secondaryOpen?: boolean
  /** Accessible name for the mobile scrim action. */
  closeSecondaryLabel: string
  /** Called when the mobile scrim is activated. */
  onSecondaryClose: () => void
  /** Opts the existing primary owner into mobile-only active-scroll feedback. */
  mobileScrollFeedback?: boolean
}

interface MobileSecondaryRegionProps {
  children: ReactNode
  label: string
}

function MobileSecondaryRegion({ children, label }: MobileSecondaryRegionProps) {
  const ref = useRef<HTMLDivElement>(null)
  useNestedScrollOwnerWarning(ref, 'SplitLayout mobile secondary')

  return (
    <div
      ref={ref}
      className={styles.mobileSecondary}
      role="region"
      aria-label={label}
      tabIndex={0}
      data-sara-scroll-owner="split-secondary"
    >
      {children}
    </div>
  )
}

export function SplitLayout({
  primary,
  secondary,
  primaryLabel,
  secondaryLabel,
  secondaryOpen = false,
  closeSecondaryLabel,
  onSecondaryClose,
  mobileScrollFeedback = false,
}: SplitLayoutProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const mobileReturnFocusRef = useRef<HTMLElement | null>(null)
  const scrollIdleTimerRef = useRef<number | null>(null)
  const scrollIntentRef = useRef<ScrollIntentState>(INITIAL_SCROLL_INTENT)
  const [primaryScrolling, setPrimaryScrolling] = useState(false)
  const [primaryScrollDirection, setPrimaryScrollDirection] = useState(
    INITIAL_SCROLL_INTENT.direction
  )
  useNestedScrollOwnerWarning(rootRef, 'SplitLayout')
  const isMobile = useSyncExternalStore(
    subscribeToMobileViewport,
    getMobileViewportSnapshot,
    () => false
  )

  const hasSecondary = secondary !== null && secondary !== undefined && secondary !== false
  const showsSecondary = hasSecondary && secondaryOpen

  const handlePrimaryScrollStart = useCallback((event: UIEvent<HTMLElement>) => {
    scrollIntentRef.current = startScrollIntent(
      scrollIntentRef.current,
      event.currentTarget.scrollTop
    )
  }, [])

  const handlePrimaryScroll = useCallback((event: UIEvent<HTMLElement>) => {
    const scrollOwner = event.currentTarget
    const next = reduceScrollIntent(
      scrollIntentRef.current,
      scrollOwner.scrollTop,
      scrollOwner.scrollHeight - scrollOwner.clientHeight
    )
    scrollIntentRef.current = next
    setPrimaryScrollDirection(next.direction)

    setPrimaryScrolling(true)
    if (scrollIdleTimerRef.current !== null) window.clearTimeout(scrollIdleTimerRef.current)
    scrollIdleTimerRef.current = window.setTimeout(() => {
      setPrimaryScrolling(false)
      scrollIdleTimerRef.current = null
    }, SCROLL_IDLE_DELAY_MS)
  }, [])

  useEffect(
    () => () => {
      if (scrollIdleTimerRef.current !== null) window.clearTimeout(scrollIdleTimerRef.current)
    },
    []
  )

  return (
    <>
      <div
        ref={rootRef}
        className={styles.root}
        data-has-secondary={hasSecondary}
        data-secondary-open={showsSecondary && !isMobile}
        data-sara-layout={SPLIT_LAYOUT_TYPE}
      >
        <section
          className={styles.primary}
          role="region"
          aria-label={primaryLabel}
          tabIndex={0}
          data-sara-scroll-owner="split-primary"
          data-mobile-scroll-feedback={mobileScrollFeedback || undefined}
          data-primary-scrolling={mobileScrollFeedback && primaryScrolling ? true : undefined}
          data-primary-scroll-direction={mobileScrollFeedback ? primaryScrollDirection : undefined}
          onPointerDown={mobileScrollFeedback ? handlePrimaryScrollStart : undefined}
          onScroll={mobileScrollFeedback ? handlePrimaryScroll : undefined}
        >
          {primary}
        </section>

        {showsSecondary && !isMobile ? (
          <aside
            className={styles.secondary}
            role="region"
            aria-label={secondaryLabel}
            tabIndex={0}
            data-sara-scroll-owner="split-secondary"
          >
            {secondary}
          </aside>
        ) : null}
      </div>

      <Sheet
        open={showsSecondary && isMobile}
        onOpenChange={(open) => {
          if (!open) onSecondaryClose()
        }}
      >
        <SheetContent
          className={styles.mobileSheet}
          overlayClassName={styles.mobileOverlay}
          side="bottom"
          size="lg"
          title={secondaryLabel}
          closeLabel={closeSecondaryLabel}
          onOpenAutoFocus={() => {
            mobileReturnFocusRef.current = document.activeElement as HTMLElement | null
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            mobileReturnFocusRef.current?.focus()
            mobileReturnFocusRef.current = null
          }}
        >
          <MobileSecondaryRegion label={secondaryLabel}>{secondary}</MobileSecondaryRegion>
        </SheetContent>
      </Sheet>
    </>
  )
}
