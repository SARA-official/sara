'use client'

/**
 * The lane scroller's shell behaviour, shared by every board that draws Task lanes: the native
 * status board (`TaskBoard`) and the board-local select columns (`components/boards/BoardKanban`,
 * the `taskCards` path). One implementation, so both boards measure, end and scroll alike
 * (decided 2026-10-26; tasks DoD 349 #2567).
 *
 * - **Full height.** Inside the shell's vertical scroll owner the scroller is measured to end where
 *   the scroll owner ends (top of the mobile tab bar, viewport bottom on desktop). The lanes stop
 *   one board gutter above that edge — the inset of the board shell at the sides, 16px on phones,
 *   24px on desktop — and the horizontal scrollbar sits in that gap. The board shell's own bottom
 *   padding is taken back while filling, so the page itself never scrolls. Every ancestor up to the
 *   scroll owner and the toolbar are watched, so a header that grows ("⋯" row, search) shortens
 *   the lanes instead of pushing them under the tab bar. Without a scroll owner (tests, embedded
 *   uses) nothing is measured and the lanes keep their content height.
 * - **Drag-to-scroll.** A mouse press on the empty board background followed by a drag scrolls the
 *   lanes. Never on a card, a control, a field or a Tab stop inside the lanes, never for touch
 *   (which swipes natively); shift+wheel and trackpads stay the platform's.
 *
 * The board shell is the nearest ancestor carrying `data-sara-tasks-board-shell`; `fallbackShell`
 * names it where no ancestor does.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'

/** Pointer travel before a press on the board background becomes a horizontal drag. */
const DRAG_SCROLL_THRESHOLD_PX = 4

/** What a press may start on and still be "the empty board": never a card or a control. */
const NOT_BACKGROUND =
  '[data-sara-tasks-card], [data-object-ref-id], button, a, input, textarea, select, summary, label, [role="menuitem"], [role="checkbox"], [contenteditable="true"], [tabindex]'

/** Below this the lanes would be too short to work in; the page then scrolls instead. */
const MIN_FILL_HEIGHT = 240

/** The nearest ancestor that scrolls vertically: the shell's workspace scroll owner. */
function verticalScrollOwner(start: HTMLElement): HTMLElement | null {
  let element = start.parentElement
  while (element && element !== document.body) {
    const overflowY = getComputedStyle(element).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll') return element
    element = element.parentElement
  }
  return null
}

interface LaneFill {
  height: number
  endGap: number
}

export interface BoardLanesShell {
  /** Spread onto the lane scroller (merge `onScroll` yourself if the board needs it). */
  readonly lanesProps: {
    readonly 'data-sara-tasks-fill'?: true
    readonly 'data-drag-scrolling'?: true
    readonly style?: CSSProperties
    readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
    readonly onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void
    readonly onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void
    readonly onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void
  }
  /** Re-measure, e.g. after folding a lane (the horizontal scrollbar can come or go). */
  readonly remeasure: () => void
}

export function useBoardLanes(
  lanesRef: RefObject<HTMLElement | null>,
  options: { readonly fallbackShell?: () => HTMLElement | null } = {}
): BoardLanesShell {
  const [fill, setFill] = useState<LaneFill | null>(null)
  const fallbackRef = useRef(options.fallbackShell)
  fallbackRef.current = options.fallbackShell

  const shellOf = useCallback((lanes: HTMLElement): HTMLElement | null => {
    return (
      lanes.closest<HTMLElement>('[data-sara-tasks-board-shell]') ?? fallbackRef.current?.() ?? null
    )
  }, [])

  const measure = useCallback(() => {
    const lanes = lanesRef.current
    if (!lanes) return
    const owner = verticalScrollOwner(lanes)
    if (!owner) {
      setFill((current) => (current === null ? current : null))
      return
    }
    const ownerRect = owner.getBoundingClientRect()
    const lanesTop =
      lanes.getBoundingClientRect().top - ownerRect.top - owner.clientTop + owner.scrollTop
    const height = Math.max(MIN_FILL_HEIGHT, Math.floor((owner.clientHeight - lanesTop) * 2) / 2)
    const shell = shellOf(lanes)
    const gutter = shell ? Number.parseFloat(getComputedStyle(shell).paddingInlineStart) || 0 : 0
    const scrollbar = Math.max(0, lanes.offsetHeight - lanes.clientHeight)
    const endGap = Math.max(0, gutter - scrollbar)
    setFill((current) =>
      current && current.height === height && current.endGap === endGap
        ? current
        : { height, endGap }
    )
  }, [lanesRef, shellOf])

  useEffect(() => {
    measure()
    const lanes = lanesRef.current
    const owner = lanes ? verticalScrollOwner(lanes) : null
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => measure())
    if (owner) observer?.observe(owner)
    let ancestor = lanes?.parentElement ?? null
    while (ancestor && ancestor !== owner) {
      observer?.observe(ancestor)
      ancestor = ancestor.parentElement
    }
    const toolbar = owner?.querySelector('[data-sara-tasks-pane="toolbar"]')
    if (toolbar) observer?.observe(toolbar)
    window.addEventListener('resize', measure)
    window.addEventListener('orientationchange', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('orientationchange', measure)
    }
  }, [lanesRef, measure])

  /* While filling, the board shell's bottom padding would only add an empty page scroll. */
  const filling = fill !== null
  useEffect(() => {
    const lanes = lanesRef.current
    const shell = lanes ? shellOf(lanes) : null
    if (!filling || !shell) return
    const previous = shell.style.paddingBlockEnd
    shell.style.paddingBlockEnd = '0px'
    return () => {
      shell.style.paddingBlockEnd = previous
    }
  }, [filling, lanesRef, shellOf])

  const dragRef = useRef<{
    pointerId: number
    startX: number
    startScroll: number
    moved: boolean
  } | null>(null)
  const [dragScrolling, setDragScrolling] = useState(false)

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return
    const target = event.target as HTMLElement | null
    const lanes = lanesRef.current
    if (!target || !lanes || lanes.scrollWidth <= lanes.clientWidth) return
    /* Only what is inside the lanes counts: the shell's own focusable scroll region above must not
       turn every press into "a control". */
    const hit = target.closest(NOT_BACKGROUND)
    if (hit && hit !== lanes && lanes.contains(hit)) return
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startScroll: lanes.scrollLeft,
      moved: false,
    }
    /* No text selection starts from the background. */
    event.preventDefault()
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    const lanes = lanesRef.current
    if (!drag || !lanes || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    if (!drag.moved) {
      if (Math.abs(dx) < DRAG_SCROLL_THRESHOLD_PX) return
      drag.moved = true
      setDragScrolling(true)
      try {
        lanes.setPointerCapture(event.pointerId)
      } catch {
        /* A pointer that has already left the window cannot be captured; scrolling still works. */
      }
    }
    lanes.scrollLeft = drag.startScroll - dx
  }

  const endDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragScrolling(false)
    const lanes = lanesRef.current
    if (lanes?.hasPointerCapture?.(event.pointerId)) lanes.releasePointerCapture(event.pointerId)
  }

  return {
    lanesProps: {
      ...(fill ? { 'data-sara-tasks-fill': true as const } : {}),
      ...(dragScrolling ? { 'data-drag-scrolling': true as const } : {}),
      style: fill
        ? ({
            blockSize: fill.height,
            '--sara-task-lanes-end': `${fill.endGap}px`,
          } as CSSProperties)
        : undefined,
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
    },
    remeasure: measure,
  }
}
