'use client'

import * as React from 'react'

import type { RouteLayoutType } from '@sara/contracts'

import { useNestedScrollOwnerWarning } from '../AppFrame/layout-invariants'
import styles from './WorkspaceLayout.module.css'

export const WORKSPACE_LAYOUT_TYPE = 'workspace' satisfies RouteLayoutType

export interface WorkspaceLayoutProps {
  id?: string
  children?: React.ReactNode
  scrollRegionLabel: string
  header?: React.ReactNode
  bottomBar?: React.ReactNode
  /**
   * Optional side pane, such as a route's view rail. It is a sibling scroll owner, so it stays in
   * place while the main region scrolls and scrolls on its own when taller than the viewport; its
   * scrollbar shows only while it is being scrolled. Hidden below 768px, where routes offer the
   * same content in a sheet.
   */
  aside?: React.ReactNode
  /** Accessible name for the side pane. Required whenever `aside` is rendered. */
  asideLabel?: string
}

const SCROLL_IDLE_DELAY_MS = 700

export const WorkspaceLayout = React.forwardRef<HTMLDivElement, WorkspaceLayoutProps>(
  ({ children, scrollRegionLabel, header, bottomBar, aside, asideLabel, id }, ref) => {
    const rootRef = React.useRef<HTMLDivElement>(null)
    const idleTimerRef = React.useRef<number | null>(null)
    const [asideScrolling, setAsideScrolling] = React.useState(false)
    useNestedScrollOwnerWarning(rootRef, 'WorkspaceLayout')
    const hasAside = aside !== null && aside !== undefined && aside !== false

    const handleAsideScroll = React.useCallback(() => {
      setAsideScrolling(true)
      if (idleTimerRef.current !== null) window.clearTimeout(idleTimerRef.current)
      idleTimerRef.current = window.setTimeout(() => {
        setAsideScrolling(false)
        idleTimerRef.current = null
      }, SCROLL_IDLE_DELAY_MS)
    }, [])
    React.useEffect(
      () => () => {
        if (idleTimerRef.current !== null) window.clearTimeout(idleTimerRef.current)
      },
      []
    )

    React.useImperativeHandle(ref, () => rootRef.current as HTMLDivElement)

    return (
      <div
        id={id}
        ref={rootRef}
        className={styles.root}
        data-has-bottom-bar={Boolean(bottomBar)}
        data-has-header={Boolean(header)}
        data-has-aside={hasAside || undefined}
        data-sara-layout={WORKSPACE_LAYOUT_TYPE}
      >
        {header ? <header className={styles.header}>{header}</header> : null}
        {hasAside ? (
          <aside
            className={styles.aside}
            aria-label={asideLabel}
            data-sara-scroll-owner="workspace-aside"
            data-scrolling={asideScrolling || undefined}
            onScroll={handleAsideScroll}
          >
            {aside}
          </aside>
        ) : null}
        <section
          className={styles.scrollOwner}
          role="region"
          aria-label={scrollRegionLabel}
          tabIndex={0}
          data-sara-scroll-owner={WORKSPACE_LAYOUT_TYPE}
        >
          {children}
        </section>
        {bottomBar ? <footer className={styles.bottomBar}>{bottomBar}</footer> : null}
      </div>
    )
  }
)
WorkspaceLayout.displayName = 'WorkspaceLayout'
