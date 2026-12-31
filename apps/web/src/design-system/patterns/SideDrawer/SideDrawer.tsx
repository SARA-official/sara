'use client'

import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { Button } from '../../primitives/Button'
import { cn } from '../../utilities/cn'
import { DrawerHandle } from '../DrawerHandle/DrawerHandle'
import { useDrawerSnap } from '../DrawerHandle/useDrawerSnap'

import styles from './SideDrawer.module.css'
import { defaultSideDrawerStops, type SideDrawerStop } from './sideDrawerStops'

export type SideDrawerMode = 'auto' | 'docked' | 'overlay'
export type SideDrawerResolvedMode = 'docked' | 'overlay'
/**
 * 'content' (default): the drawer sits under the app top bar and may dock beside the page.
 * 'window': the drawer covers the whole viewport height, above the app top bar, and never docks: the
 * page behind keeps its full width. The scrim only shows at the full stop.
 */
export type SideDrawerLayer = 'content' | 'window'

/** The CSS variable on `documentElement` that carries the width the page must make room for. */
export const SIDE_DRAWER_WIDTH_VAR = '--sara-side-drawer-width'

export interface SideDrawerProps {
  open: boolean
  /** Called with false when the drawer asks to close (the minimised bar's close button). */
  onOpenChange: (open: boolean) => void
  /** Stops, ascending, or a function of the available width. Default {@link defaultSideDrawerStops}. */
  stops?: readonly SideDrawerStop[] | ((availableWidth: number) => readonly SideDrawerStop[])
  /** Id of the current stop (controlled). Without it the drawer keeps its own. */
  stop?: string
  onStopChange?: (id: string) => void
  /**
   * 'docked' pushes the page, 'overlay' floats over it with a scrim, 'auto' (default) decides by
   * `pushMinPage`: docked only when availableWidth minus the drawer's width leaves at least that much.
   */
  mode?: SideDrawerMode
  /** Page width that must stay for the page when docked (px, default 700). */
  pushMinPage?: number
  /** Width of the room the drawer may use (right of the sidebar). Default: the viewport width. */
  availableWidth?: number
  /**
   * Called with the width the page must make room for (0 when not docked, closed or minimised) and
   * the resolved mode. The same width is set as `--sara-side-drawer-width` on `documentElement`.
   */
  onWidthChange?: (pushWidth: number, mode: SideDrawerResolvedMode) => void
  /** Set `--sara-side-drawer-width` on documentElement (default true). Previews switch it off. */
  rootVariable?: boolean
  /** See {@link SideDrawerLayer}. Default 'content'. */
  layer?: SideDrawerLayer
  /** Distance from the top of the viewport (default the app top bar height token; 0 for layer 'window'). */
  top?: number | string
  /** Accessible name of the drawer. */
  label: string
  /** Header band colour: 'default' (the drawer surface) or 'panel' (the app navigation colour, `--sara-color-bg-panel`). */
  headerTone?: 'default' | 'panel'
  /** Title block (56 px band). */
  title: React.ReactNode
  /** Actions at the end of the title band: minimise, close, whatever the consumer needs. */
  actions?: React.ReactNode
  /** Body. Scrolls inside the drawer. */
  children?: React.ReactNode
  /** Docked between the scrolling body and the footer: it never scrolls away (the composer's SARA bar). */
  dock?: React.ReactNode
  footer?: React.ReactNode
  /** Accessible name of the resize handle. */
  handleLabel: string
  /** Spoken value per stop id, e.g. standard: 'Standard'. */
  stopLabels?: Readonly<Record<string, string>>
  /** The scrim was clicked (overlay mode). The consumer minimises. */
  onMinimize?: () => void
  /**
   * When the scrim (and so click-outside-to-close) applies on the window layer. 'full' (default): only at
   * the full stop, so the page stays usable beside the composer. 'always': at every stop, for drawers
   * that close when the reader clicks outside (task detail, decided 04.12.2026).
   */
  windowScrim?: 'full' | 'always'
  /** Show the bottom-right bar instead of the drawer. */
  minimized?: boolean
  minimizedTitle?: React.ReactNode
  minimizedSubtitle?: React.ReactNode
  /** The minimised bar was clicked. */
  onRestore?: () => void
  /** Accessible names of the minimised bar's two buttons. */
  restoreLabel?: string
  closeLabel?: string
  /**
   * Viewport width under which the drawer renders `phone` instead of itself (default 760). Pass the
   * existing phone sheet pattern (MobileDrawer, same body) there; SideDrawer does not duplicate it. Without
   * `phone` nothing is rendered under the breakpoint.
   */
  phone?: React.ReactNode
  phoneBreakpoint?: number
  className?: string
}

function useViewportWidth(): number | null {
  const [width, setWidth] = React.useState<number | null>(null)
  React.useEffect(() => {
    const read = () => setWidth(window.innerWidth)
    read()
    window.addEventListener('resize', read)
    return () => window.removeEventListener('resize', read)
  }, [])
  return width
}

/**
 * Right-anchored drawer of the contact composer: three width stops, resized by dragging its inner
 * edge (the shared drawer handle engine, x axis), docked (the page makes room) or floating over a
 * light scrim, and minimised to a bar at the bottom right. Presentational: Esc, focus and data are the
 * consumer's.
 */
export function SideDrawer({
  open,
  onOpenChange,
  stops: stopsProp,
  stop,
  onStopChange,
  mode = 'auto',
  pushMinPage = 700,
  availableWidth,
  onWidthChange,
  rootVariable = true,
  layer = 'content',
  top: topProp,
  label,
  headerTone = 'default',
  title,
  actions,
  children,
  dock,
  footer,
  handleLabel,
  stopLabels,
  onMinimize,
  windowScrim = 'full',
  minimized = false,
  minimizedTitle,
  minimizedSubtitle,
  onRestore,
  restoreLabel,
  closeLabel,
  phone,
  phoneBreakpoint = 760,
  className,
}: SideDrawerProps) {
  const viewport = useViewportWidth()
  const available = availableWidth ?? viewport ?? 0
  const list = React.useMemo<readonly SideDrawerStop[]>(
    () => (typeof stopsProp === 'function' ? stopsProp(available) : (stopsProp ?? defaultSideDrawerStops(available))),
    [stopsProp, available]
  )
  const [localStop, setLocalStop] = React.useState<string | undefined>(undefined)
  const currentId = stop ?? localStop
  const found = list.findIndex((entry) => entry.id === currentId)
  const index = found < 0 ? 0 : found
  const width = list[index]?.width ?? 0

  const windowLayer = layer === 'window'
  const top = topProp ?? (windowLayer ? 0 : 'var(--sara-measure-command-bar)')
  const resolved: SideDrawerResolvedMode = windowLayer
    ? 'overlay'
    : mode === 'auto'
      ? (available - width >= pushMinPage ? 'docked' : 'overlay')
      : mode

  const panelRef = React.useRef<HTMLDivElement>(null)
  const [dragWidth, setDragWidth] = React.useState<number | null>(null)
  const widths = React.useMemo(() => list.map((entry) => entry.width), [list])

  const snap = useDrawerSnap({
    available: 0,
    axis: 'x',
    stops: {
      heights: widths,
      index,
      currentHeight: () => panelRef.current?.getBoundingClientRect().width ?? width,
      onDragStart: () => {
        const live = panelRef.current?.getBoundingClientRect().width ?? width
        setDragWidth(live)
        return live
      },
      onDragFrame: (next) => setDragWidth(Math.max(next, 0)),
      onSettle: (target) => {
        setDragWidth(null)
        const next = list[target]
        if (!next) return
        setLocalStop(next.id)
        if (next.id !== currentId) onStopChange?.(next.id)
      },
    },
  })

  const showing = open && !minimized
  const pushWidth = showing && resolved === 'docked' ? width : 0
  const onWidthChangeRef = React.useRef(onWidthChange)
  onWidthChangeRef.current = onWidthChange
  React.useEffect(() => {
    if (rootVariable) document.documentElement.style.setProperty(SIDE_DRAWER_WIDTH_VAR, `${pushWidth}px`)
    onWidthChangeRef.current?.(pushWidth, resolved)
  }, [pushWidth, resolved, rootVariable])
  React.useEffect(
    () => () => {
      if (rootVariable) document.documentElement.style.removeProperty(SIDE_DRAWER_WIDTH_VAR)
    },
    [rootVariable]
  )

  if (!open || viewport === null) return null
  if (viewport < phoneBreakpoint) return <>{phone ?? null}</>

  const topValue = typeof top === 'number' ? `${top}px` : top
  const rootStyle = { '--sara-side-drawer-top': topValue } as React.CSSProperties

  if (minimized) {
    return (
      // The whole bar restores on click; the close button keeps its own action.
      <div className={cn(styles.minimized, className)} role="region" aria-label={label} onClick={onRestore}>
        <button type="button" className={styles.minimizedMain} aria-label={restoreLabel}>
          <span className={styles.minimizedTitle}>{minimizedTitle ?? title}</span>
          {minimizedSubtitle ? <span className={styles.minimizedSubtitle}>{minimizedSubtitle}</span> : null}
        </button>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="action.maximize"
          aria-label={restoreLabel ?? label}
          onClick={(event) => {
            event.stopPropagation()
            onRestore?.()
          }}
        />
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="action.close"
          aria-label={closeLabel ?? label}
          onClick={(event) => {
            event.stopPropagation()
            onOpenChange(false)
          }}
        />
      </div>
    )
  }

  const dragging = dragWidth !== null
  return (
    <>
      {resolved === 'overlay' && (!windowLayer || windowScrim === 'always' || list[index]?.id === 'full') ? (
        <div className={styles.scrim} style={rootStyle} onClick={onMinimize} aria-hidden="true" data-side-drawer-scrim="" />
      ) : null}
      <div
        ref={panelRef}
        role={resolved === 'overlay' && (!windowLayer || list[index]?.id === 'full') ? 'dialog' : 'complementary'}
        aria-label={label}
        data-mode={resolved}
        data-layer={layer}
        data-dragging={dragging ? 'true' : undefined}
        data-stop={list[index]?.id}
        className={cn(styles.panel, className)}
        style={{ ...rootStyle, inlineSize: dragWidth ?? width }}
      >
        <DrawerHandle
          snap={snap}
          label={handleLabel}
          orientation="horizontal"
          stopCount={list.length}
          valueText={list[index] ? stopLabels?.[list[index].id] : undefined}
          className={styles.grip}
        />
        <header className={styles.header} data-tone={headerTone === 'panel' ? 'panel' : undefined}>
          <div className={styles.titleBlock}>{title}</div>
          {actions ? <div className={styles.actions}>{actions}</div> : null}
        </header>
        <div className={styles.body}>{children}</div>
        {dock ? <div className={styles.dock}>{dock}</div> : null}
        {footer ? <footer className={styles.footer}>{footer}</footer> : null}
      </div>
    </>
  )
}
