'use client'

import * as React from 'react'

import { Sheet, SheetContent } from '../../primitives/Sheet'
import styles from './NavigationDrawer.module.css'

export interface NavigationDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The visible heading and the dialog's accessible name. */
  title: React.ReactNode
  closeLabel: string
  children: React.ReactNode
  description?: React.ReactNode
  id?: string
  /**
   * A route identity. When it changes while the drawer is open, the drawer closes: a navigation
   * inside it has taken the reader somewhere, and a drawer left standing over the new surface
   * would be a layer nobody asked for.
   */
  routeKey?: string
}

/**
 * The mobile navigation drawer: a full-height panel that slides in from the leading edge.
 *
 * It is the side counterpart to `MobileDrawer`. A bottom sheet is the right shape for a short list
 * of commands; navigation history is a long, scrollable, searchable list, and on a phone that
 * wants the full height of the screen and the edge the reader swiped from. Everything modal —
 * scrim, Escape, focus trap, focus return to whatever opened it — comes from the accepted `Sheet`
 * primitive rather than from a second implementation.
 *
 * It owns no content of its own: the caller passes the list, and the drawer passes back only
 * `onOpenChange`.
 */
export function NavigationDrawer({
  open,
  onOpenChange,
  title,
  closeLabel,
  children,
  description,
  id,
  routeKey,
}: NavigationDrawerProps) {
  const openRef = React.useRef(open)
  openRef.current = open
  const onOpenChangeRef = React.useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  // Mount is not a route change, so the first value seen is recorded rather than acted on.
  const lastRouteKeyRef = React.useRef(routeKey)
  // Whatever had focus when the drawer opened is where focus goes back to. It is held explicitly
  // rather than left to the layer's default, for the same reason `MobileDrawer` holds it: the
  // reader's place in the page is not something a dismissed layer may guess at.
  const returnFocusRef = React.useRef<HTMLElement | null>(null)

  React.useEffect(() => {
    if (routeKey === undefined || lastRouteKeyRef.current === routeKey) return
    lastRouteKeyRef.current = routeKey
    if (openRef.current) onOpenChangeRef.current(false)
  }, [routeKey])

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        id={id}
        side="left"
        title={title}
        description={description}
        closeLabel={closeLabel}
        className={styles.drawer}
        onOpenAutoFocus={() => {
          returnFocusRef.current ??= document.activeElement as HTMLElement | null
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const target = returnFocusRef.current
          returnFocusRef.current = null
          if (target?.isConnected) target.focus()
        }}
      >
        {children}
      </SheetContent>
    </Sheet>
  )
}
