'use client'

import * as React from 'react'

/** The three heights every resizable drawer can take. A pattern offers all of them. */
export type DrawerPoint = 'compact' | 'half' | 'full'
export const DRAWER_POINTS: readonly DrawerPoint[] = ['compact', 'half', 'full']

/** Share of the room the drawer may use (the viewport less the bars around it). */
const SHARE: Record<DrawerPoint, number> = { compact: 0.4, half: 0.7, full: 1 }
/** A pull below the smallest point by this much closes a closable drawer. */
const CLOSE_PULL_PX = 64
/** Movement under this is a tap, not a drag. */
const TAP_SLOP_PX = 6
/** Past the ends the drawer follows the finger at this fraction (rubber band). */
const RUBBER = 0.35
/** How far ahead of the finger the release velocity looks, in ms. */
const PROJECT_MS = 140

/** Footer rules of stops mode (ported from the phone footer's own handle, kept exactly). */
const STOPS_TAP_SLOP_PX = 3
/** A third of a stop is enough to commit: 1 - 0.3 = 0.7 (floor(p + 0.7) / ceil(p - 0.7)). */
const STOPS_COMMIT = 0.7
/** Release velocity above this (px per ms) decides the direction on its own. */
const STOPS_FLICK = 0.4
/** The velocity is taken over at most this many of the last pointer samples. */
const STOPS_SAMPLES = 8
/** A drag may overshoot the tallest stop by this much when it settles back. */
const STOPS_SETTLE_OVERSHOOT_PX = 40

/** Past the ends the height follows the finger at `factor` of the pull (rubber band). Shared by both modes. */
export function rubberBand(raw: number, min: number, max: number, belowFactor: number = RUBBER): number {
  return raw > max ? max + (raw - max) * RUBBER : raw < min ? min - (min - raw) * belowFactor : raw
}

/** What released the handle: a tap, a drag, or the keyboard. The caller may pick its animation by it. */
export type DrawerSettleSource = 'tap' | 'drag' | 'key'

/**
 * Stops mode: the drawer takes one of several heights in px (the phone footer: one per row of tiles)
 * instead of the three shared points. The caller owns the height and its animation; the hook only
 * decides, with the same gesture maths as point mode, which stop the drawer settles on.
 */
export interface DrawerStopsConfig {
  /** Ascending stop sizes in px (heights on the y axis, widths on the x axis), or a function read at the moment of each gesture (DOM metrics). */
  heights: readonly number[] | (() => readonly number[])
  /** Index of the stop the drawer is on. */
  index: number
  /** The drawer's live height in px right now (it may be mid animation). */
  currentHeight: () => number
  /** A pointer went down: stop a running animation, take the live height over and return it. */
  onDragStart: () => number
  /** Called while the finger moves, with the rubber-banded height. */
  onDragFrame: (height: number) => void
  /** Called on release, tap and keys with the chosen stop and the height to animate from. */
  onSettle: (stopIndex: number, fromHeight: number, source: DrawerSettleSource) => void
}

export interface UseDrawerSnapOptions {
  /** Stops mode (see {@link DrawerStopsConfig}). Without it the hook runs the three-point mode. */
  stops?: DrawerStopsConfig
  /**
   * Axis of the stops mode (default 'y', the bottom drawers, unchanged).
   *
   * SIGN CONVENTION. The hook always works with "pull": positive pull means the drawer gets larger.
   * 'y': the drawer is anchored at the bottom, the pointer is clientY, pull = startY - clientY (up is
   * larger); keys ArrowUp larger, ArrowDown smaller.
   * 'x': the drawer is anchored on the RIGHT edge and grows to the LEFT, the pointer is clientX,
   * pull = startX - clientX (left is wider); stops are widths in px; keys ArrowLeft wider, ArrowRight
   * narrower. Home is the smallest stop and End the largest on both axes. The values passed to
   * onDragFrame / onSettle / currentHeight are widths on 'x' (the names say height for history).
   * Point mode ignores the axis.
   */
  axis?: 'y' | 'x'
  /** Room the drawer may use, in px. 0 while it is not measured yet. */
  available: number
  /**
   * The points this drawer offers, ascending (default all three). A form that is useless at 40 % offers
   * ['half', 'full']: the handle steps, snaps and clamps within them, and a pull below the first closes.
   * With a single point there is nothing to step to: a tap, ArrowDown, Enter or Space closes the drawer.
   */
  points?: readonly DrawerPoint[]
  /** Where the drawer opens. A saved pixel height resolves to the nearest point once measured. */
  initial?: DrawerPoint | number
  /**
   * A point the drawer's own state asks for (a search asks for `full`). The reader's choice made
   * while the request stands wins; when the request ends, the drawer returns to the point the reader
   * had chosen.
   */
  requested?: DrawerPoint | null
  /** A pull down from the smallest point, or a flick down, closes the drawer. */
  onClose?: () => void
  /** Fired when the reader settles on a point, to remember the choice. */
  onPointChange?: (point: DrawerPoint) => void
}

export interface DrawerSnap {
  point: DrawerPoint
  /** The drawer's height in px; undefined until `available` is measured. */
  height: number | undefined
  dragging: boolean
  handleProps: React.HTMLAttributes<HTMLDivElement> & { 'data-dragging'?: 'true' }
  /** The next larger point, and from the largest back to the smallest. */
  step: () => void
  setPoint: (point: DrawerPoint) => void
  index: number
  /** How many points the handle offers (3 unless `points` narrows it). */
  count: number
}

/**
 * The one resize behaviour of every drawer handle (owner standard, 2026-11-10): drag with rubber
 * band that settles on the nearest point with the release velocity taken in, tap to step, arrow keys,
 * and a state-aware request that never overrules the reader.
 */
export function useDrawerSnap({
  stops,
  axis = 'y',
  available,
  points,
  initial = 'half',
  requested = null,
  onClose,
  onPointChange,
}: UseDrawerSnapOptions): DrawerSnap {
  const pts: readonly DrawerPoint[] = points && points.length > 0 ? points : DRAWER_POINTS
  const [chosen, setChosen] = React.useState<DrawerPoint | null>(() =>
    typeof initial === 'number' ? null : pts.includes(initial) ? initial : pts[pts.length - 1]
  )
  const [overridden, setOverridden] = React.useState(false)
  const [dragHeight, setDragHeight] = React.useState<number | null>(null)
  const drag = React.useRef<{
    y: number
    h0: number
    moved: boolean
    samples: Array<[number, number]>
    last: number
  } | null>(null)

  React.useEffect(() => {
    setOverridden(false)
  }, [requested])

  const heightOf = React.useCallback(
    (p: DrawerPoint) => Math.round(available * SHARE[p]),
    [available]
  )
  const nearest = (height: number) => pts.reduce((best, candidate) =>
    Math.abs(heightOf(candidate) - height) < Math.abs(heightOf(best) - height) ? candidate : best
  )
  // Resolve a legacy pixel preference only once. Rotation and keyboard changes keep the same point.
  if (chosen === null && available && typeof initial === 'number') setChosen(nearest(initial))
  const wanted: DrawerPoint = requested && !overridden ? requested : chosen ?? 'half'
  const point: DrawerPoint = pts.includes(wanted) ? wanted : (pts.find((p) => DRAWER_POINTS.indexOf(p) >= DRAWER_POINTS.indexOf(wanted)) ?? pts[pts.length - 1])
  const index = pts.indexOf(point)

  const choose = React.useCallback(
    (next: DrawerPoint) => {
      setChosen(next)
      setOverridden(true)
      onPointChange?.(next)
    },
    [onPointChange]
  )

  const single = pts.length === 1
  const step = () => {
    if (single) onClose?.()
    else choose(pts[(index + 1) % pts.length])
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!available) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = {
      y: event.clientY,
      h0: heightOf(point),
      moved: false,
      samples: [[event.timeStamp, event.clientY]],
      last: heightOf(point),
    }
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = drag.current
    if (!start) return
    const pull = start.y - event.clientY
    if (!start.moved && Math.abs(pull) < TAP_SLOP_PX) return
    start.moved = true
    start.samples.push([event.timeStamp, event.clientY])
    if (start.samples.length > 8) start.samples.shift()
    const min = heightOf(pts[0])
    const max = heightOf(pts[pts.length - 1])
    const next = rubberBand(start.h0 + pull, min, max, onClose ? 0.8 : RUBBER)
    start.last = next
    setDragHeight(Math.max(next, 0))
  }

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = drag.current
    drag.current = null
    if (!start) return
    if (!start.moved) {
      step()
      return
    }
    const min = heightOf(pts[0])
    const now = start.last
    // Velocity over the last samples, in px per ms, upward positive.
    const [t0, y0] = start.samples.find(([t]) => event.timeStamp - t <= 120) ?? start.samples[0]
    const dt = Math.max(event.timeStamp - t0, 1)
    const velocity = (y0 - event.clientY) / dt
    const projected = now + velocity * PROJECT_MS
    setDragHeight(null)
    if (onClose && (now < min - CLOSE_PULL_PX || projected < min - CLOSE_PULL_PX * 1.5)) {
      onClose()
      return
    }
    if (!single) choose(nearest(projected))
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (single) {
      if (event.key !== 'ArrowDown' && event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      onClose?.()
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      choose(pts[Math.min(index + 1, pts.length - 1)])
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      choose(pts[Math.max(index - 1, 0)])
    } else if (event.key === 'Home') {
      event.preventDefault()
      choose(pts[0])
    } else if (event.key === 'End') {
      event.preventDefault()
      choose(pts[pts.length - 1])
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      step()
    }
  }

  // Stops mode. The decision rules are the phone footer's, kept as they were: tap slop 3 px with the
  // samples recorded from the first event, velocity over the last 8 samples, a third of a stop commits,
  // a flick over 0.4 px/ms sets the direction, the tap steps up and wraps to the first stop.
  const stopsDrag = React.useRef<{ y: number; h0: number; moved: boolean; points: Array<[number, number]>; last: number } | null>(null)
  const stopHeights = (): readonly number[] => (typeof stops?.heights === 'function' ? stops.heights() : (stops?.heights ?? []))
  /** Fractional stop index of a height, interpolated (and extended past the ends) along the stops. */
  const stopPosition = (heights: readonly number[], h: number) => {
    const n = heights.length
    if (n < 2) return 0
    let lo = 0
    while (lo < n - 2 && h >= heights[lo + 1]) lo += 1
    const a = heights[lo]
    const b = heights[lo + 1]
    return lo + (h - a) / (b - a)
  }
  const clampIndex = (value: number, count: number) => Math.min(count - 1, Math.max(0, value))

  const stopsDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!stops) return
    event.currentTarget.setPointerCapture(event.pointerId)
    const height = stops.onDragStart()
    const pointer = axis === 'x' ? event.clientX : event.clientY
    stopsDrag.current = { y: pointer, h0: height, moved: false, points: [[event.timeStamp, pointer]], last: height }
  }
  const stopsMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = stopsDrag.current
    if (!start || !stops) return
    const pointer = axis === 'x' ? event.clientX : event.clientY
    const pull = start.y - pointer
    start.points.push([event.timeStamp, pointer])
    if (start.points.length > STOPS_SAMPLES) start.points.shift()
    if (Math.abs(pull) > STOPS_TAP_SLOP_PX) start.moved = true
    if (!start.moved) return
    const heights = stopHeights()
    const next = rubberBand(start.h0 + pull, heights[0] ?? 0, heights[heights.length - 1] ?? 0)
    start.last = next
    stops.onDragFrame(next)
  }
  const stopsUp = () => {
    const start = stopsDrag.current
    stopsDrag.current = null
    if (!start || !stops) return
    const heights = stopHeights()
    const count = heights.length
    if (count === 0) return
    const now = start.last
    if (!start.moved) {
      stops.onSettle(stops.index >= count - 1 ? 0 : stops.index + 1, now, 'tap')
      return
    }
    const first = start.points[0]
    const last = start.points[start.points.length - 1]
    const velocity = first && last && last[0] > first[0] ? (first[1] - last[1]) / (last[0] - first[0]) : 0
    const projected = stopPosition(heights, now + velocity * PROJECT_MS)
    const flick = Math.abs(velocity) > STOPS_FLICK
    const growing = flick ? velocity > 0 : now >= start.h0
    const target = clampIndex(growing ? Math.floor(projected + STOPS_COMMIT) : Math.ceil(projected - STOPS_COMMIT), count)
    stops.onSettle(target, Math.min(now, heights[count - 1] + STOPS_SETTLE_OVERSHOOT_PX), 'drag')
  }
  const stopsKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!stops) return
    const larger = axis === 'x' ? 'ArrowLeft' : 'ArrowUp'
    const smaller = axis === 'x' ? 'ArrowRight' : 'ArrowDown'
    const delta = ({ [larger]: 1, [smaller]: -1 } as Record<string, number>)[event.key]
    if (delta === undefined && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    event.stopPropagation()
    const count = stopHeights().length
    if (count === 0) return
    const target = clampIndex(event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : stops.index + (delta ?? 0), count)
    if (target !== stops.index) stops.onSettle(target, stops.currentHeight(), 'key')
  }

  if (stops) {
    return {
      point,
      index: stops.index,
      count: stopHeights().length,
      height: undefined,
      dragging: false,
      step: () => stops.onSettle(stops.index >= stopHeights().length - 1 ? 0 : stops.index + 1, stops.currentHeight(), 'tap'),
      setPoint: () => undefined,
      handleProps: {
        onPointerDown: stopsDown,
        onPointerMove: stopsMove,
        onPointerUp: stopsUp,
        onPointerCancel: stopsUp,
        onKeyDown: stopsKey,
      },
    }
  }

  return {
    point,
    index,
    count: pts.length,
    height: available ? (dragHeight ?? heightOf(point)) : undefined,
    dragging: dragHeight !== null,
    step,
    setPoint: choose,
    handleProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: () => {
        drag.current = null
        setDragHeight(null)
      },
      onKeyDown,
    },
  }
}
