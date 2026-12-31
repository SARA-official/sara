'use client'

import * as React from 'react'
import { createPortal, flushSync } from 'react-dom'

import { SaraIcon } from '../../icons/SaraIcon'
import { NavigationLink } from '../../layout/GlobalNavigation/NavigationLink'
import type { DrawerPoint } from '../DrawerHandle'
import { DrawerHeader, MobileDrawer } from '../MobileDrawer'
import { Button } from '../../primitives/Button'
import { SegmentedControl } from '../../primitives/SegmentedControl'
import { cn } from '../../utilities/cn'
import { PhoneFooter, type PhoneFooterProps } from '../PhoneFooter/PhoneFooter'

import { fitHistoryRows } from './historyFit'
import styles from './LiquidFooter.module.css'
import { pullTo, releaseAt, shapeAt, springStep, type Level } from './levels'
import type { LiquidHistory } from './types'

export type { LiquidHistory, LiquidHistoryItem } from './types'

export interface LiquidFooterLabels {
  /** The handle above the pill, closed and open. */
  openHistory: string
  close: string
  /** Names of the two sides of the pill. */
  deckHere: string
  deckEverywhere: string
  historyCard: string
  historyTitle: string
  all: string
  here: string
  more: (remaining: number) => string
  failed: string
  retry: string
  empty: string
  /** The drawer's handle and its three heights. */
  resize: string
  points: Record<DrawerPoint, string>
}

export interface LiquidFooterProps {
  /** The on-screen keyboard covers part of the screen: the history takes a larger share of the rest. */
  keyboardOpen?: boolean
  /** Everything the canonical footer draws itself: lead, menu, drawer. */
  footer: Omit<PhoneFooterProps, 'children' | 'pill' | 'renderPill' | 'floating'>
  /** The page's own cells: side one of the pill. */
  children: React.ReactNode
  /** Side two of the pill, the same everywhere; it can open the history. */
  everywhere: (api: { openHistory: () => void }) => React.ReactNode
  history: LiquidHistory
  /** Called when history opens, so its content is read only when asked for. */
  onHistoryOpen: () => void
  /** A change (the route) closes history. */
  resetKey: string
  labels: LiquidFooterLabels
}

type Mode = 'vertical' | 'horizontal'

interface Drag {
  id: number
  x: number
  y: number
  from: Level
  held: Level
  onCard: boolean
  mode: Mode | null
  /** [time, x, y] of the last moments, for the speed at the lift. */
  samples: [number, number, number][]
}

const START_PX = 8

// Limit the preview to five complete entries. More opens the entire history.
const HISTORY_SHARE = 0.5
const HISTORY_SHARE_KEYBOARD = 0.78
const HISTORY_ROWS = 5
const SPEED_WINDOW_MS = 100
const SLIDE_MS = 240
/** The handle stays this long after the last touch. */
const HANDLE_LINGER_MS = 2000

function speed(samples: Drag['samples'], axis: 1 | 2): number {
  const first = samples[0]
  const last = samples[samples.length - 1]
  if (!first || !last) return 0
  return (last[axis] - first[axis]) / Math.max(16, last[0] - first[0])
}

function vibrate(): void {
  if (typeof navigator !== 'undefined') navigator.vibrate?.(10)
}

/**
 * The second phone footer style: the canonical `PhoneFooter` (lead, menu button, drawer) with a pill
 * that swipes between two sides. Swipe up for history and down to close. The handle does
 * the same by tap and keyboard; it shows while the footer is touched, wherever that is, and shortly
 * after. An aborted touch changes nothing.
 */
export function LiquidFooter({
  footer,
  children,
  everywhere,
  history,
  onHistoryOpen,
  keyboardOpen = false,
  resetKey,
  labels,
}: LiquidFooterProps) {
  const [level, setLevel] = React.useState<Level>(0)
  const [deck, setDeck] = React.useState<0 | 1>(0)
  const [historyOpen, setHistoryOpen] = React.useState(false)
  const [historyVisibleCount, setHistoryVisibleCount] = React.useState<number | null>(null)
  const [layoutTick, setLayoutTick] = React.useState(0)
  const surface = React.useRef<HTMLDivElement>(null)
  const pill = React.useRef<HTMLDivElement>(null)
  const list = React.useRef<HTMLDivElement>(null)
  const historyMeasure = React.useRef<HTMLDivElement>(null)
  const drag = React.useRef<Drag | null>(null)
  const swallow = React.useRef(false)
  const menuOpen = React.useRef(false)
  const slideTimer = React.useRef(0)
  const pendingDeck = React.useRef<0 | 1 | null>(null)
  const levelRef = React.useRef<Level>(0)
  levelRef.current = level

  // Follow the finger on the same spring even when a fast swipe crosses the threshold.
  const motion = React.useRef({ target: 0, value: 0, velocity: 0, frame: 0, at: 0 })
  const paint = React.useCallback((progress: number) => {
    const state = motion.current
    state.target = progress
    if (state.frame) return
    const reduced =
      document.documentElement.dataset.reducedMotion === 'always' ||
      (document.documentElement.dataset.reducedMotion !== 'never' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    const step = (now: number) => {
      const seconds = state.at ? (now - state.at) / 1000 : 1 / 60
      state.at = now
      ;[state.value, state.velocity] = springStep(state.value, state.velocity, state.target, seconds)
      const settled = reduced || (Math.abs(state.value - state.target) < 0.002 && Math.abs(state.velocity) < 0.02)
      if (settled) Object.assign(state, { value: state.target, velocity: 0 })
      const node = surface.current
      if (node) for (const [name, value] of Object.entries(shapeAt(state.value))) node.style.setProperty(name, value)
      state.frame = settled || !node ? 0 : window.requestAnimationFrame(step)
      if (!state.frame) state.at = 0
    }
    state.frame = window.requestAnimationFrame(step)
  }, [])
  React.useEffect(
    () => () => {
      window.cancelAnimationFrame(motion.current.frame)
      motion.current.frame = 0
    },
    []
  )

  const go = React.useCallback(
    (next: Level) => {
      if (next !== levelRef.current) vibrate()
      levelRef.current = next
      setLevel(next)
      paint(next)
    },
    [paint]
  )

  React.useEffect(() => {
    go(0)
    setHistoryOpen(false)
  }, [resetKey, go])

  const openHistoryRef = React.useRef(onHistoryOpen)
  openHistoryRef.current = onHistoryOpen
  React.useEffect(() => {
    if (level === 1) openHistoryRef.current()
  }, [level])

  // Reserve the action before fitting whole rows above the pill.
  React.useLayoutEffect(() => {
    const node = surface.current
    if (!node) return
    const viewport = window.visualViewport?.height ?? window.innerHeight
    const top = Math.min(viewport, node.getBoundingClientRect().top)
    const listNode = list.current
    const listStyle = listNode ? window.getComputedStyle(listNode) : null
    const gap = Number.parseFloat(listStyle?.rowGap ?? '') || 6
    const paddingBottom = Number.parseFloat(listStyle?.paddingBottom ?? '') || 8
    const measureRows = historyMeasure.current?.querySelectorAll<HTMLElement>('[data-lf-history-row]') ?? []
    const heights = Array.from(measureRows, (row) => row.offsetHeight)
    const historyHead = 52
    // Keep the gaps above the pill and below the status bar clear.
    const availableForHistory = Math.max(0, top - 6 - 8 - (keyboardOpen ? 8 : 84))
    const share = keyboardOpen ? HISTORY_SHARE_KEYBOARD : HISTORY_SHARE
    const cardLimit = Math.floor(Math.min(availableForHistory, viewport * share))
    const listBudget = Math.max(0, cardLimit - historyHead)
    const fitWithoutAction = fitHistoryRows(heights, listBudget, gap, paddingBottom)
    const needsAction =
      !history.loading &&
      !history.error &&
      (history.remaining > 0 || fitWithoutAction < history.items.length)
    // The sheet-opening action is a 44 px footer under the list; reserve it before fitting rows so
    // the whole upper card stays inside its limit.
    const actionReserve = needsAction ? 44 : 0
    const listLimit = Math.max(0, listBudget - actionReserve)
    const fitting = fitHistoryRows(heights, Math.max(0, listLimit - 1), gap, paddingBottom)
    const fit = keyboardOpen ? fitting : Math.min(fitting, HISTORY_ROWS)
    node.style.setProperty('--lf-list-height', `${listLimit}px`)
    setHistoryVisibleCount((current) => (current === fit ? current : fit))
  }, [level, history.items, history.remaining, history.loading, history.error, layoutTick, keyboardOpen])

  React.useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const bump = () => setLayoutTick((tick) => tick + 1)
    window.addEventListener('resize', bump)
    window.visualViewport?.addEventListener('resize', bump)
    return () => {
      window.removeEventListener('resize', bump)
      window.visualViewport?.removeEventListener('resize', bump)
    }
  }, [])

  const finishSlide = React.useCallback(() => {
    window.clearTimeout(slideTimer.current)
    const next = pendingDeck.current
    pendingDeck.current = null
    const node = pill.current
    if (!node) return
    delete node.dataset.sliding
    if (next !== null) flushSync(() => setDeck(next))
    node.style.setProperty('--lf-x', '0px')
    node.style.setProperty('--lf-t', '0')
  }, [])

  const offset = (x: number) => {
    const node = pill.current
    if (!node) return
    const width = node.clientWidth || 1
    node.style.setProperty('--lf-x', `${x}px`)
    node.style.setProperty('--lf-t', String(Math.min(1, Math.abs(x) / width)))
    if (x !== 0) node.style.setProperty('--lf-side', x > 0 ? '1' : '-1')
  }

  /** Slides to the other side (-1 to the left, 1 to the right) or back (0). */
  const slide = React.useCallback(
    (direction: -1 | 0 | 1) => {
      const node = pill.current
      if (!node) return
      finishSlide()
      node.dataset.sliding = 'true'
      if (direction !== 0) {
        pendingDeck.current = deck === 0 ? 1 : 0
        node.style.setProperty('--lf-side', String(direction))
        void node.offsetWidth
        vibrate()
      }
      offset(direction * (node.clientWidth || 0))
      slideTimer.current = window.setTimeout(finishSlide, SLIDE_MS)
    },
    [deck, finishSlide]
  )
  React.useEffect(() => () => window.clearTimeout(slideTimer.current), [])

  const handleTimer = React.useRef(0)
  const showHandle = (touching: boolean) => {
    window.clearTimeout(handleTimer.current)
    if (surface.current) surface.current.dataset.touched = 'true'
    if (touching) return
    handleTimer.current = window.setTimeout(() => delete surface.current?.dataset.touched, HANDLE_LINGER_MS)
  }
  React.useEffect(() => () => window.clearTimeout(handleTimer.current), [])

  const setDragging = (on: boolean) => {
    if (!on) surface.current?.style.setProperty('--lf-bend', '0px')
    for (const node of [surface.current, pill.current]) {
      if (!node) continue
      if (on) node.dataset.dragging = 'true'
      else delete node.dataset.dragging
    }
  }

  const movePull = (state: Drag, dy: number) => {
    const next = pullTo(state.from, state.held, dy)
    if (next.level !== state.held) {
      state.held = next.level
      go(next.level)
    }
    paint(next.progress)
  }

  const endPull = (state: Drag, dy: number) => {
    go(releaseAt(state.from, state.held, dy, speed(state.samples, 2)))
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    swallow.current = false
    const target = event.target as Element
    // The drawer, the scrim (a portal) and the scrolling list have gestures of their own.
    if (menuOpen.current || !event.currentTarget.contains(target)) return
    if (target.closest('[role="dialog"], [data-lf-scroll]')) return
    if (drag.current || (event.pointerType === 'mouse' && event.button !== 0)) return
    finishSlide()
    drag.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      from: levelRef.current,
      held: levelRef.current,
      onCard: Boolean(target.closest('[data-lf-card]')),
      mode: null,
      samples: [[event.timeStamp, event.clientX, event.clientY]],
    }
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = drag.current
    if (!state || event.pointerId !== state.id) return
    const dx = event.clientX - state.x
    const dy = event.clientY - state.y
    if (!state.mode) {
      if (Math.abs(dx) < START_PX && Math.abs(dy) < START_PX) return
      const vertical = Math.abs(dy) >= Math.abs(dx)
      if (vertical) state.mode = 'vertical'
      else if (!state.onCard) state.mode = 'horizontal'
      else {
        drag.current = null
        return
      }
      swallow.current = true
      setDragging(true)
      try {
        surface.current?.setPointerCapture(state.id)
      } catch {
        // The pointer is already gone.
      }
    }
    state.samples.push([event.timeStamp, event.clientX, event.clientY])
    while (state.samples.length > 2 && event.timeStamp - state.samples[0]![0] > SPEED_WINDOW_MS) state.samples.shift()

    if (state.mode === 'horizontal') {
      const width = pill.current?.clientWidth || 1
      const soft = width * 0.72
      const distance = Math.abs(dx)
      offset(distance <= soft ? dx : Math.sign(dx) * Math.min(width, soft + (distance - soft) * 0.22))
      return
    }
    if (state.mode === 'vertical') {
      movePull(state, dy)
      surface.current?.style.setProperty('--lf-bend', `${state.from === 0 && dy < -10 ? Math.max(-6, Math.min(6, -dx * 0.06)) : 0}px`)
    }
  }

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = drag.current
    if (!state || event.pointerId !== state.id) return
    drag.current = null
    if (!state.mode) return
    setDragging(false)
    // The click that follows a drag in the same task is not a tap.
    window.setTimeout(() => (swallow.current = false), 0)
    const dx = event.clientX - state.x
    if (state.mode === 'horizontal') {
      const velocity = speed(state.samples, 1)
      slide(dx < -38 || velocity < -0.3 ? -1 : dx > 38 || velocity > 0.3 ? 1 : 0)
      return
    }
    if (state.mode === 'vertical') endPull(state, event.clientY - state.y)
  }

  const onPointerCancel = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = drag.current
    if (!state || event.pointerId !== state.id) return
    drag.current = null
    if (!state.mode) return
    setDragging(false)
    swallow.current = false
    if (state.mode === 'horizontal') slide(0)
    else go(state.from)
  }

  // The history scrolls on its own; pulled down from its top it closes.
  React.useEffect(() => {
    const node = list.current
    if (!node) return
    let state: Drag | null = null
    const start = (event: TouchEvent) => {
      const touch = event.touches[0]
      state =
        touch && node.scrollTop <= 0
          ? {
              id: touch.identifier,
              x: touch.clientX,
              y: touch.clientY,
              from: levelRef.current,
              held: levelRef.current,
              onCard: true,
              mode: null,
              samples: [[event.timeStamp, touch.clientX, touch.clientY]],
            }
          : null
    }
    const move = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (!state || !touch) return
      const dy = touch.clientY - state.y
      if (!state.mode) {
        if (Math.abs(dy) < START_PX) return
        if (dy < 0 || node.scrollTop > 0) {
          state = null
          return
        }
        state.mode = 'vertical'
        swallow.current = true
        setDragging(true)
      }
      event.preventDefault()
      state.samples.push([event.timeStamp, touch.clientX, touch.clientY])
      while (state.samples.length > 2 && event.timeStamp - state.samples[0]![0] > SPEED_WINDOW_MS) state.samples.shift()
      movePull(state, dy)
    }
    const end = (event: TouchEvent) => {
      const current = state
      state = null
      if (!current?.mode) return
      setDragging(false)
      window.setTimeout(() => (swallow.current = false), 0)
      if (event.type === 'touchcancel') go(current.from)
      else endPull(current, (current.samples[current.samples.length - 1]?.[2] ?? current.y) - current.y)
    }
    node.addEventListener('touchstart', start, { passive: true })
    node.addEventListener('touchmove', move, { passive: false })
    node.addEventListener('touchend', end)
    node.addEventListener('touchcancel', end)
    return () => {
      node.removeEventListener('touchstart', start)
      node.removeEventListener('touchmove', move)
      node.removeEventListener('touchend', end)
      node.removeEventListener('touchcancel', end)
    }
    // The handlers read refs only; `movePull` and `endPull` use stable callbacks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [go])

  const openHistory = () => go(1)
  // Closing the drawer closes the history card behind it as well.
  const closeHistory = (open: boolean) => {
    setHistoryOpen(open)
    if (!open) go(0)
  }
  const visibleHistory = historyVisibleCount === null ? history.items : history.items.slice(0, historyVisibleCount)
  const hiddenHistory = Math.max(0, history.items.length - visibleHistory.length) + history.remaining
  const showHistoryAction = !history.loading && !history.error && hiddenHistory > 0

  const historyRow = (
    item: LiquidHistory['items'][number],
    index: number,
    mode: 'list' | 'measure' | 'sheet'
  ) => {
    const content = (
      <>
        <span className={styles.rowIcon}>
          <SaraIcon name={item.icon} size="md" decorative />
        </span>
        <span className={styles.rowText}>
          <span className={styles.rowTitle}>{item.title}</span>
          <span className={styles.rowMeta}>{item.meta}</span>
        </span>
        <span className={styles.rowWhen}>{item.when}</span>
        {index === 0 && item.detail ? <span className={styles.rowDetail}>{item.detail}</span> : null}
      </>
    )
    // The measurement copy is out of flow and never interactive; it only gives the fit calculation
    // the real row heights (including the first entry's optional detail excerpt).
    if (mode === 'measure') {
      return (
        <div key={item.id} className={styles.row} data-lf-history-row="">
          {content}
        </div>
      )
    }
    return (
      <NavigationLink
        key={item.id}
        href={item.href}
        className={styles.row}
        onClick={() => {
          if (mode === 'sheet') setHistoryOpen(false)
          go(0)
        }}
      >
        {content}
      </NavigationLink>
    )
  }

  const renderPill = (cells: React.ReactNode) => (
    <div className={styles.middle}>
      <button
        type="button"
        className={styles.handle}
        aria-expanded={level > 0}
        aria-label={level === 0 ? labels.openHistory : labels.close}
        onClick={() => go(level === 0 ? 1 : 0)}
      />
      {/* `dark`: the pill keeps the dark theme's tokens in both themes, so its cells read on it. */}
      <div ref={pill} className={cn('dark', styles.pill)}>
        {[cells, everywhere({ openHistory })].map((content, index) => (
          <div
            key={index}
            className={styles.deck}
            data-role={index === deck ? 'current' : 'other'}
            ref={(node) => { node?.toggleAttribute('inert', index !== deck) }}
            aria-hidden={index !== deck ? true : undefined}
          >
            {content}
          </div>
        ))}
      </div>
      <div className={styles.dots}>
        {[labels.deckHere, labels.deckEverywhere].map((name, index) => (
          <button
            key={name}
            type="button"
            className={styles.dot}
            aria-label={name}
            aria-pressed={index === deck}
            onClick={() => {
              if (index !== deck) slide(index === 1 ? -1 : 1)
            }}
          />
        ))}
      </div>
    </div>
  )

  return (
    <div
      ref={surface}
      className={styles.surface}
      data-level={level}
      data-lf-surface=""
      onPointerDownCapture={() => showHandle(true)}
      onPointerUpCapture={() => showHandle(false)}
      onPointerCancelCapture={() => showHandle(false)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onClickCapture={(event) => {
        if (!swallow.current) return
        swallow.current = false
        event.preventDefault()
        event.stopPropagation()
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || levelRef.current === 0 || !event.currentTarget.contains(event.target as Node)) return
        event.stopPropagation()
        go(0)
      }}
    >
      {level > 0 && typeof document !== 'undefined'
        ? createPortal(<div className={styles.scrim} aria-hidden="true" onClick={() => go(0)} />, document.body)
        : null}

      {/* The page runs on underneath the footer and fades out here. */}
      <div className={styles.fade} data-lf-fade="" aria-hidden="true" />

      {/* The liquid: it shows only while a card is on its way. */}
      <div className={styles.goo} aria-hidden="true">
        <svg width="0" height="0" focusable="false">
          <filter id="sara-liquid-goo">
            <feGaussianBlur in="SourceGraphic" stdDeviation="9" result="blur" />
            <feColorMatrix in="blur" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 28 -12" />
          </filter>
        </svg>
        <span className={styles.gooBase} />
        <span className={styles.gooNeck} />
      </div>

      <div className={styles.levels}>
        <section
          className={cn(styles.card, styles.history)}
          data-lf-card=""
          aria-label={labels.historyCard}
          ref={(node) => { node?.toggleAttribute('inert', level === 0) }}
        >
          <div className={styles.head}>
            <span className={styles.title}>{labels.historyTitle}</span>
            {history.hasHere ? (
              <SegmentedControl
                label={labels.historyTitle}
                size="sm"
                value={history.scope}
                options={[
                  { value: 'all', label: labels.all },
                  { value: 'here', label: labels.here },
                ]}
                onValueChange={(value) => history.onScopeChange(value === 'here' ? 'here' : 'all')}
              />
            ) : null}
          </div>
          <div ref={list} className={styles.list} data-lf-scroll="">
            {visibleHistory.map((item, index) => historyRow(item, index, 'list'))}
            {history.error ? (
              <p className={styles.note} role="alert">
                {labels.failed}{' '}
                <Button variant="ghost" size="sm" onClick={history.onRetry}>
                  {labels.retry}
                </Button>
              </p>
            ) : null}
            {!history.loading && !history.error && history.items.length === 0 ? (
              <p className={styles.note}>{labels.empty}</p>
            ) : null}
          </div>
          {/* Out of flow: only measured, never shown or announced. */}
          <div ref={historyMeasure} className={styles.measure} aria-hidden="true">
            {history.items.map((item, index) => historyRow(item, index, 'measure'))}
          </div>
          {showHistoryAction ? (
            <div className={styles.historyMore}>
              <Button variant="soft" size="sm" onClick={() => setHistoryOpen(true)}>
                {labels.more(hiddenHistory)}
              </Button>
            </div>
          ) : null}
        </section>
      </div>

      <PhoneFooter
        {...footer}
        pill
        floating
        renderPill={renderPill}
        onOpenChange={(open) => {
          menuOpen.current = open
          if (open) go(0)
          footer.onOpenChange?.(open)
        }}
      >
        {children}
      </PhoneFooter>

      {/* The bounded card stays glanceable; the full history remains reachable without a scroll
          inside that card by opening the complete list on request. */}
      {/* The drawer the chat uses, too (owner: one drawer for every phone list). */}
      <MobileDrawer
        open={historyOpen}
        onOpenChange={closeHistory}
        title={labels.historyTitle}
        resizeLabel={labels.resize}
        pointLabels={labels.points}
        edgeToEdge
        header={<DrawerHeader title={labels.historyTitle} closeLabel={labels.close} onClose={() => closeHistory(false)} />}
      >
        <div className={styles.sheetList} data-sara-scroll="">
          {history.items.map((item, index) => historyRow(item, index, 'sheet'))}
          {history.error ? (
            <p className={styles.note} role="alert">
              {labels.failed}{' '}
              <Button variant="ghost" size="sm" onClick={history.onRetry}>
                {labels.retry}
              </Button>
            </p>
          ) : null}
          {!history.loading && !history.error && history.items.length === 0 ? (
            <p className={styles.note}>{labels.empty}</p>
          ) : null}
          {history.remaining > 0 && !history.loading && !history.error ? (
            <Button variant="ghost" size="sm" onClick={history.onMore}>
              {labels.more(history.remaining)}
            </Button>
          ) : null}
        </div>
      </MobileDrawer>
    </div>
  )
}
