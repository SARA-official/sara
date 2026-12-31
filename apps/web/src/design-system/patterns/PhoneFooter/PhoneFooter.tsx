'use client'

import * as React from 'react'
import { createPortal } from 'react-dom'

import { SaraIcon } from '../../icons/SaraIcon'
import type { IconName } from '../../icons/icon-types'
import { DrawerHandle } from '../DrawerHandle/DrawerHandle'
import { useDrawerSnap } from '../DrawerHandle/useDrawerSnap'
import { NavigationLink } from '../../layout/GlobalNavigation/NavigationLink'
import type { BasePrimitiveProps } from '../../primitives/_contract'
import { cn } from '../../utilities/cn'

import styles from './PhoneFooter.module.css'

/** One destination of the menu. */
export interface PhoneFooterEntry {
  id: string
  label: string
  icon: IconName
  href: string
  /** An action instead of a page: the tile is a button and `href` is not used. */
  onSelect?: () => void
  /** The page the reader is on. */
  active?: boolean
}

/** Every text the pattern shows; it never reads messages itself. */
export interface PhoneFooterLabels {
  /** Accessible name of the bar. */
  region: string
  /** Accessible name of the menu button while the drawer is closed. */
  menu: string
  /** Accessible name of the menu button while the drawer is open. */
  close: string
  /** Accessible name of the drawer. */
  drawer: string
  /** Placeholder and accessible name of the search field. */
  search: string
  /** Shown when the search matches no entry. */
  noMatch: string
  /** Shown next to {@link noMatch} when `onSearch` is given. */
  searchAll: string
  /** Text link to the next page (every page but the last). */
  next: string
  /** Text link to the previous page (from the second page on). */
  back: string
  /** Accessible name of the row of page dots. */
  pages: string
  /** Accessible name of one page dot, e.g. "Page 2 of 4". */
  pageOf: (page: number, total: number) => string
  /** Accessible name of the handle that changes the drawer's height. */
  resize: string
  /** Spoken value of the handle, e.g. "2 rows". Optional: without it the screen reader says the number. */
  rowsOf?: (rows: number) => string
}

export interface PhoneFooterProps extends BasePrimitiveProps {
  /**
   * What this route puts into the bar, left of the menu button (for Today: the SARA mark and the
   * Brief / At hand switch). The bar spaces its children evenly, the menu button is always last.
   */
  children: React.ReactNode
  /** The main destinations, shown first. */
  items: readonly PhoneFooterEntry[]
  /** Everything else, after the main destinations. */
  moreItems?: readonly PhoneFooterEntry[]
  labels: PhoneFooterLabels
  /** Called with the search text when nothing matches and the reader asks to search everywhere. */
  onSearch?: (query: string) => void
  /** `panel` tints the bar like the Today "At hand" page. */
  surface?: 'canvas' | 'panel' | 'surface'
  onOpenChange?: (open: boolean) => void
  /** The drawer's height in rows of tiles. Give it with `onRowsChange` to keep the choice (cookie, settings); without it the pattern remembers it only while mounted. */
  rows?: number
  onRowsChange?: (rows: number) => void
  /**
   * Number of cells across the bar, the menu button being the last one (Chat: 5 = SARA, search, new,
   * history, menu). Every child is one 48 px button. The first cell keeps Today's SARA position and the
   * menu button its fixed one; the cells between are spread evenly. Without it the bar keeps its
   * two-ends layout: a left control, a freely sized middle and the menu button at the right.
   */
  columns?: number
  /**
   * Pill layout: full-width bar with Today's outer edges (68 px column with `lead` centred in it, the
   * pill, 68 px column with the 48 px menu button 16 px from the edge; identical on every page);
   * `children` are the page's own cells (up to three) and sit inside one borderless pill between
   * them, filled with the page's canvas tone. Cells carry no
   * active state; the page's main action is a 36 px disc inside its cell. Without it the bar keeps its
   * other layouts.
   */
  pill?: boolean
  /** Cell 1 of the pill layout, the same on every page (SARA). Ignored without `pill`. */
  lead?: React.ReactNode
  /** Pill layout: draws the middle column itself from the page's cells (`LiquidFooter`'s swipeable pill). */
  renderPill?: (cells: React.ReactNode) => React.ReactNode
  /** No bar of its own: the cells float over the page and the menu button is a filled disc. */
  floating?: boolean
}

const COLUMNS = 4
const DEFAULT_ROWS = 2
/** The drawer's top edge never gets closer than this to the top of the screen. */
const TOP_RESERVE = 96

function fold(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

const useIsoLayoutEffect = typeof window === 'undefined' ? React.useEffect : React.useLayoutEffect

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function chunk<T>(list: readonly T[], size: number): T[][] {
  const pages: T[][] = []
  for (let start = 0; start < list.length; start += size) pages.push(list.slice(start, start + size))
  return pages
}

function cssNumber(node: Element | null, name: string, fallback: number): number {
  if (!node) return fallback
  const value = Number.parseFloat(getComputedStyle(node).getPropertyValue(name))
  return Number.isFinite(value) ? value : fallback
}

/**
 * The phone footer: a bar that holds the route's own controls and, always at its right end, the
 * menu button. The button is the four-circle grid on every page (decided 2026-12-30); it turns into a cross while
 * the drawer rises over the bar.
 *
 * The drawer shows all entries in a grid of four columns. Its height changes in steps of one row
 * (drag the handle at the top, or use the arrow keys on it). When the rows do not hold every entry,
 * the entries continue on further pages that sit side by side in a scroll-snap pager. Swipe, or use
 * the strip above the bottom row: "Back" (from the second page on), the page dots (tappable tabs) and
 * "Next" (until the last page). The bottom row holds the search field; like the menu button it stays when the pages change. The menu button never moves, so the bar's other content can change from route to route.
 */
export function PhoneFooter({
  children,
  items,
  moreItems = [],
  labels,
  onSearch,
  surface = 'canvas',
  onOpenChange,
  rows: rowsProp,
  onRowsChange,
  columns: barColumns,
  pill = false,
  lead,
  renderPill,
  floating = false,
  className,
  'data-testid': testId,
}: PhoneFooterProps) {
  const [open, setOpenState] = React.useState(false)
  const [page, setPage] = React.useState(0)
  const [query, setQuery] = React.useState('')
  const [rowsState, setRowsState] = React.useState(DEFAULT_ROWS)
  const rowsPref = rowsProp ?? rowsState
  const commitRows = (value: number) => {
    setRowsState(value)
    onRowsChange?.(value)
  }
  const [maxRows, setMaxRows] = React.useState(4)
  // The scrim lives on <body>, outside every clipped or stacked ancestor, so it covers the top bar and
  // the system area as well. It exists only while the drawer is open or fading out.
  const [scrimMounted, setScrimMounted] = React.useState(false)
  const [scrimShown, setScrimShown] = React.useState(false)
  // While the finger pulls the drawer up, the grid already holds the rows that come into view.
  const [preview, setPreview] = React.useState<number | null>(null)
  const toggleRef = React.useRef<HTMLButtonElement>(null)
  const drawerRef = React.useRef<HTMLDivElement>(null)
  const pagerRef = React.useRef<HTMLDivElement>(null)
  const searchRef = React.useRef<HTMLInputElement>(null)
  const frame = React.useRef(0)
  // While "More" or "Back" scrolls the pager, the page does not follow the scroll position.
  const travelTo = React.useRef<number | null>(null)
  const travelTimer = React.useRef(0)
  // True from the finger touching the handle until it lets go: rows that join meanwhile start faded.
  const pulling = React.useRef(false)
  // The drawer's height in px while it follows the finger or settles; null means "as many rows as set".
  const liveHeight = React.useRef<number | null>(null)
  const settleTimer = React.useRef(0)
  const clearAfterCommit = React.useRef(false)
  const shownRows = React.useRef(DEFAULT_ROWS)
  // The first entry of the page in view: a new height keeps it on screen.
  const anchor = React.useRef(0)
  const drawerId = React.useId()

  const all = React.useMemo(() => [...items, ...moreItems], [items, moreItems])
  const needle = fold(query.trim())
  const matches = needle ? all.filter((entry) => fold(entry.label).includes(needle)) : null

  const wanted = Math.ceil(all.length / COLUMNS)
  const rows = Math.max(1, Math.min(rowsPref, maxRows, Math.max(wanted, 1)))
  const displayRows = Math.max(rows, preview ?? 0)
  shownRows.current = displayRows
  const cells = displayRows * COLUMNS
  // Every cell is an entry. What does not fit goes on further pages (swipe, or the links below).
  const pages: PhoneFooterEntry[][] = matches ? [matches.slice(0, cells)] : chunk(all, cells)
  const pageCount = pages.length
  const lastPage = pageCount - 1
  const capacity = cells

  // The tallest drawer that still leaves the reserve at the top, in rows.
  const measure = React.useCallback(() => {
    const drawer = drawerRef.current
    const pager = pagerRef.current
    if (!drawer || !pager) return
    const tile = cssNumber(pager, '--sara-phone-footer-tile', 88)
    const gap = cssNumber(pager, '--sara-phone-footer-gap', 2)
    const clip = pager.querySelector<HTMLElement>('[data-clip]')
    const grid = pager.querySelector<HTMLElement>('[data-grid]')
    const pad = grid ? Number.parseFloat(getComputedStyle(grid).paddingTop) || 0 : 0
    const chrome = drawer.offsetHeight - ((clip?.offsetHeight ?? 0) - pad)
    const free = window.innerHeight - TOP_RESERVE - chrome
    setMaxRows(Math.max(1, Math.floor((free + gap) / (tile + gap))))
  }, [])
  React.useEffect(() => {
    if (!open) return
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [open, measure])

  const goToPage = React.useCallback((next: number, instant = false) => {
    const pager = pagerRef.current
    setPage(next)
    if (!pager) return
    const smooth = !instant && !prefersReducedMotion()
    travelTo.current = smooth ? next * pager.clientWidth : null
    window.clearTimeout(travelTimer.current)
    if (smooth) travelTimer.current = window.setTimeout(() => (travelTo.current = null), 700)
    pager.scrollTo({ left: next * pager.clientWidth, behavior: smooth ? 'smooth' : 'auto' })
  }, [])

  // A new height or a search regroups the entries: stay on the page that holds the same first entry.
  React.useEffect(() => {
    const target = matches ? 0 : Math.min(lastPage, Math.floor(anchor.current / Math.max(capacity, 1)))
    if (target !== page) goToPage(target, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, matches === null])
  React.useEffect(() => {
    if (!matches) anchor.current = page * capacity
  }, [page, capacity, matches])

  React.useEffect(() => {
    if (open) {
      setScrimMounted(true)
      const frameId = requestAnimationFrame(() => setScrimShown(true))
      return () => cancelAnimationFrame(frameId)
    }
    setScrimShown(false)
    const timer = window.setTimeout(() => setScrimMounted(false), 260)
    return () => window.clearTimeout(timer)
  }, [open])

  const setOpen = React.useCallback(
    (next: boolean) => {
      setOpenState(next)
      onOpenChange?.(next)
      if (!next) {
        setQuery('')
            anchor.current = 0
        goToPage(0, true)
      }
    },
    [goToPage, onOpenChange]
  )

  const onPagerScroll = () => {
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => {
      const pager = pagerRef.current
      if (!pager) return
      if (travelTo.current !== null) {
        if (Math.abs(pager.scrollLeft - travelTo.current) < 2) {
          travelTo.current = null
          window.clearTimeout(travelTimer.current)
        }
        return
      }
      const next = Math.min(lastPage, Math.max(0, Math.round(pager.scrollLeft / pager.clientWidth)))
      setPage((current) => (current === next ? current : next))
      })
  }
  React.useEffect(
    () => () => {
      cancelAnimationFrame(frame.current)
      window.clearTimeout(travelTimer.current)
    },
    []
  )

  // The handle at the top: the drawer follows the finger and settles on a whole number of rows.
  const limit = () => Math.max(1, Math.min(maxRows, Math.max(wanted, 1)))
  const metrics = () => {
    const pager = pagerRef.current
    const tile = cssNumber(pager, '--sara-phone-footer-tile', 88)
    const gap = cssNumber(pager, '--sara-phone-footer-gap', 2)
    const grid = pager?.querySelector<HTMLElement>('[data-grid]')
    const pad = grid ? Number.parseFloat(getComputedStyle(grid).paddingTop) || 0 : 0
    return { tile, gap, pad, step: tile + gap, height: (count: number) => pad + count * tile + (count - 1) * gap }
  }
  const currentHeight = () => {
    const clip = pagerRef.current?.querySelector<HTMLElement>('[data-clip]')
    return clip ? clip.getBoundingClientRect().height : metrics().height(rows)
  }
  const setClip = (height: number | null) => {
    const pager = pagerRef.current
    liveHeight.current = height
    if (!pager) return
    if (height === null) pager.style.removeProperty('--sara-phone-footer-clip')
    else pager.style.setProperty('--sara-phone-footer-clip', `${height}px`)
  }
  // Tiles fade in, rise and grow with the share of their row that is in view.
  const revealTiles = (height: number | null) => {
    const { tile, pad, step } = metrics()
    const items = pagerRef.current?.querySelectorAll<HTMLElement>('[data-page] [data-grid] > li')
    items?.forEach((item, index) => {
      if (!item.closest(`[data-page="${page}"]`)) return
      if (height === null) {
        item.style.opacity = ''
        item.style.transform = ''
        item.style.transition = ''
        return
      }
      const share = clamp((height - (pad + Math.floor(index / COLUMNS) * step)) / tile, 0, 1)
      item.style.opacity = String(share)
      item.style.transform = `translateY(${((1 - share) * 12).toFixed(1)}px) scale(${(0.94 + 0.06 * share).toFixed(3)})`
    })
  }
  const settleTo = (target: number, fromHeight: number, duration: number) => {
    const pager = pagerRef.current
    window.clearTimeout(settleTimer.current)
    const toHeight = metrics().height(target)
    const finish = () => {
      clearAfterCommit.current = target !== rows || preview !== null
      if (target !== rows) commitRows(target)
      setPreview(null)
      if (!clearAfterCommit.current) {
        setClip(null)
        revealTiles(null)
      }
      if (pager) delete pager.dataset.settle
    }
    if (!pager || prefersReducedMotion() || Math.abs(fromHeight - toHeight) < 0.5) {
      setClip(toHeight)
      finish()
      return
    }
    setClip(fromHeight)
    revealTiles(fromHeight)
    void pager.offsetHeight
    pager.dataset.settle = 'true'
    pager.style.setProperty('--sara-phone-footer-settle', `${duration}ms`)
    const easing = 'cubic-bezier(0.22, 1, 0.36, 1)'
    pager.querySelectorAll<HTMLElement>('[data-page] [data-grid] > li').forEach((item) => {
      if (!item.closest(`[data-page="${page}"]`) || item.style.opacity === '') return
      item.style.transition = `opacity ${duration}ms ${easing}, transform ${duration}ms ${easing}`
      item.style.opacity = '1'
      item.style.transform = 'none'
    })
    requestAnimationFrame(() => setClip(toHeight))
    settleTimer.current = window.setTimeout(finish, duration + 40)
  }
  // After the new row count has rendered, the pattern's own height takes over again.
  useIsoLayoutEffect(() => {
    if (!clearAfterCommit.current) return
    clearAfterCommit.current = false
    setClip(null)
    revealTiles(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, preview])
  // Rows that join while the finger pulls start out faded.
  useIsoLayoutEffect(() => {
    if (pulling.current && liveHeight.current !== null) revealTiles(liveHeight.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview])
  React.useEffect(() => () => window.clearTimeout(settleTimer.current), [])

  // The handle's gesture engine is the shared `useDrawerSnap` in stops mode (one stop per row). It
  // decides which row to settle on; the animation below (clip, tile reveal, settle) stays this pattern's.
  const snap = useDrawerSnap({
    available: 0,
    stops: {
      heights: () => {
        const { height } = metrics()
        return Array.from({ length: limit() }, (_, index) => height(index + 1))
      },
      index: rows - 1,
      currentHeight,
      onDragStart: () => {
        window.clearTimeout(settleTimer.current)
        const pager = pagerRef.current
        if (pager) delete pager.dataset.settle
        const height = currentHeight()
        setClip(height)
        pulling.current = true
        return height
      },
      onDragFrame: (next) => {
        const { pad, gap, step } = metrics()
        const most = limit()
        const needed = clamp(Math.ceil((next - pad + gap) / step), 1, most)
        if (needed > shownRows.current) setPreview(needed)
        setClip(next)
        revealTiles(next)
      },
      onSettle: (stopIndex, fromHeight, source) => {
        pulling.current = false
        settleTo(stopIndex + 1, fromHeight, source === 'tap' ? 260 : source === 'drag' ? 280 : 240)
      },
    },
  })

  // Keyboard users land on the first tile of the page that has just come into view.
  const root = React.useRef<HTMLElement>(null)
  const pageNode = (index: number) => root.current?.querySelector<HTMLElement>(`[data-page="${index}"]`)
  React.useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      pageNode(page)?.querySelector<HTMLElement>('[data-tile]')?.focus({ preventScroll: true })
    }, 120)
    return () => window.clearTimeout(timer)
  }, [open, page])

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!open) return
    if (event.key === 'Escape') {
      event.stopPropagation()
      setOpen(false)
      toggleRef.current?.focus()
      return
    }
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: COLUMNS, ArrowUp: -COLUMNS }[event.key]
    if (!step) return
    const current = pageNode(page)
    if (!current) return
    const tiles = Array.from(current.querySelectorAll<HTMLElement>('[data-tile]'))
    const index = tiles.indexOf(document.activeElement as HTMLElement)
    if (index < 0) {
      if (event.key === 'ArrowUp' && tiles.length > 0) {
        event.preventDefault()
        tiles[tiles.length - 1]?.focus()
      }
      return
    }
    event.preventDefault()
    const next = index + step
    if (next >= 0 && next < tiles.length) tiles[next]?.focus()
    else if (next >= tiles.length) searchRef.current?.focus()
  }

  const renderEntry = (entry: PhoneFooterEntry) => {
    const content = (
      <>
        <span className={styles.icon}>
          <SaraIcon name={entry.icon} size="toolbar" decorative />
        </span>
        <span className={styles.label}>{entry.label}</span>
      </>
    )
    return (
      <li key={entry.id}>
        {entry.onSelect ? (
          <button
            type="button"
            className={styles.tile}
            data-tile=""
            onClick={() => {
              setOpen(false)
              entry.onSelect?.()
            }}
          >
            {content}
          </button>
        ) : (
          <NavigationLink
            href={entry.href}
            className={styles.tile}
            data-tile=""
            data-active={entry.active ? 'true' : undefined}
            aria-current={entry.active ? 'page' : undefined}
            onClick={() => setOpen(false)}
          >
            {content}
          </NavigationLink>
        )}
      </li>
    )
  }

  return (
    <nav
      ref={root}
      className={cn(styles.root, className)}
      data-surface={surface}
      data-open={open ? 'true' : undefined}
      data-columns={barColumns && !pill ? 'equal' : undefined}
      data-pill={pill ? '' : undefined}
      data-floating={floating ? '' : undefined}
      style={barColumns && !pill ? ({ ['--sara-phone-footer-columns' as string]: barColumns } as React.CSSProperties) : undefined}
      aria-label={labels.region}
      data-testid={testId}
      onKeyDown={onKeyDown}
    >
      {pill ? (
        <>
          <div className={styles.lead}>{lead}</div>
          {renderPill ? (
            renderPill(children)
          ) : (
            <div className={styles.pill}>
              {children}
            </div>
          )}
        </>
      ) : (
        children
      )}

      <div className={styles.menuSlot}>
        <button
          ref={toggleRef}
          type="button"
          // `dark`: in a floating footer the menu button is of the pill's kind, which keeps the dark theme's tokens.
          className={cn(styles.toggle, floating && 'dark')}
          aria-expanded={open}
          aria-controls={drawerId}
          aria-label={open ? labels.close : labels.menu}
          onClick={() => setOpen(!open)}
        >
          <span className={styles.menuGlyph} aria-hidden="true">
            <SaraIcon name="navigation.layoutGridCircles" size="toolbar" decorative />
          </span>
          <span className={styles.plus} aria-hidden="true">
            <SaraIcon name="action.create" size="toolbar" decorative />
          </span>
        </button>
      </div>

      {scrimMounted && typeof document !== 'undefined'
        ? createPortal(
            <div
              className={styles.scrim}
              data-shown={scrimShown ? 'true' : undefined}
              aria-hidden="true"
              onClick={() => setOpen(false)}
            />,
            document.body
          )
        : null}

      <div
        id={drawerId}
        ref={drawerRef}
        className={styles.drawer}
        role="dialog"
        aria-label={labels.drawer}
        inert={open ? undefined : true}
      >
        <div className={styles.head}>
          <DrawerHandle
            snap={snap}
            label={labels.resize}
            stopCount={limit()}
            valueMin={1}
            valueText={labels.rowsOf?.(rows)}
            className={styles.handle}
          />
        </div>
        <div
          ref={pagerRef}
          className={styles.pager}
          onScroll={onPagerScroll}
          style={{ ['--sara-phone-footer-rows' as string]: displayRows }}
        >
          {pages.map((entries, index) => (
            <section
              key={index}
              className={styles.page}
              data-page={index}
              inert={page !== index ? true : undefined}
              aria-hidden={page !== index ? true : undefined}
            >
              <div className={styles.clip} data-clip="">
              <ul className={styles.grid} role="list" data-grid="">
                {matches && matches.length === 0 ? (
                  <li className={styles.empty}>
                    <span>{labels.noMatch}</span>
                    {onSearch ? (
                      <button type="button" data-tile="" onClick={() => onSearch(query.trim())}>
                        {labels.searchAll}
                      </button>
                    ) : null}
                  </li>
                ) : (
                  <>
                    {entries.map(renderEntry)}
                  </>
                )}
              </ul>
              </div>
            </section>
          ))}
        </div>
              <div className={styles.bottom}>
                <label className={styles.field}>
                  <SaraIcon name="action.search" size="lg" decorative />
                  <input
                    ref={searchRef}
                    type="search"
                    value={query}
                    placeholder={labels.search}
                    aria-label={labels.search}
                    autoComplete="off"
                    enterKeyHint="search"
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && matches && matches.length === 0 && onSearch) {
                        onSearch(query.trim())
                      }
                    }}
                  />
                </label>
              </div>
        {pageCount > 1 && !matches ? (
          <div className={styles.nav}>
            <span className={styles.navSide}>
              {page > 0 ? (
                <button type="button" className={styles.navLink} onClick={() => goToPage(page - 1)}>
                  <SaraIcon name="navigation.chevronLeft" size="md" decorative />
                  {labels.back}
                </button>
              ) : null}
            </span>
            <span className={styles.dots} role="tablist" aria-label={labels.pages}>
              {pages.map((_, index) => (
                <button
                  key={index}
                  type="button"
                  role="tab"
                  className={styles.dot}
                  aria-selected={index === page}
                  aria-label={labels.pageOf(index + 1, pageCount)}
                  data-active={index === page ? 'true' : undefined}
                  onClick={() => goToPage(index)}
                />
              ))}
            </span>
            <span className={cn(styles.navSide, styles.navEnd)}>
              {page < lastPage ? (
                <button type="button" className={styles.navLink} onClick={() => goToPage(page + 1)}>
                  {labels.next}
                  <SaraIcon name="navigation.chevronRight" size="md" decorative />
                </button>
              ) : null}
            </span>
          </div>
        ) : null}
      </div>
    </nav>
  )
}
