'use client'

import * as React from 'react'

export interface WindowedEntry {
  /** Fixed height class of the entry: section headers and file rows have different heights. */
  kind: 'header' | 'item'
}

export interface WindowedRange {
  start: number
  end: number
  /** Top offset (px) of every entry, plus the total as the last element. */
  tops: Float64Array
  total: number
}

interface Options {
  entries: readonly WindowedEntry[]
  headerHeight: number
  itemHeight: number
  scrollTop: number
  viewportHeight: number
  overscan?: number
}

/**
 * Windowing for a list whose entries have one of two FIXED heights. Pure computation, no DOM:
 * returns the slice of entries to render for a scroll position. 5,000 rows render ~20 nodes.
 */
export function computeWindow({
  entries,
  headerHeight,
  itemHeight,
  scrollTop,
  viewportHeight,
  overscan = 6,
}: Options): WindowedRange {
  const tops = new Float64Array(entries.length + 1)
  for (let i = 0; i < entries.length; i += 1) {
    tops[i + 1] = tops[i] + (entries[i].kind === 'header' ? headerHeight : itemHeight)
  }
  const total = tops[entries.length]
  if (entries.length === 0) return { start: 0, end: 0, tops, total }

  // Binary search: first entry whose bottom is below the top edge of the viewport.
  let lo = 0
  let hi = entries.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (tops[mid + 1] <= scrollTop) lo = mid + 1
    else hi = mid
  }
  const first = lo
  let last = first
  const bottom = scrollTop + viewportHeight
  while (last < entries.length - 1 && tops[last + 1] < bottom) last += 1

  return {
    start: Math.max(0, first - overscan),
    end: Math.min(entries.length, last + 1 + overscan),
    tops,
    total,
  }
}

/** Reads a size once and whenever the element resizes (a media query can change the row height). */
export function useMeasuredSize(
  ref: React.RefObject<HTMLElement | null>,
  axis: 'height',
  fallback: number
): number {
  const [size, setSize] = React.useState(fallback)
  React.useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const read = () => {
      const next = axis === 'height' ? node.getBoundingClientRect().height : fallback
      if (next > 0) setSize(next)
    }
    read()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    observer.observe(node)
    return () => observer.disconnect()
  }, [ref, axis, fallback])
  return size
}
