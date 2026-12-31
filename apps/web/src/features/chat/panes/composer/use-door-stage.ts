'use client'

/**
 * The box's grip (decided 2026-12-09, V1): four stages, Kompakt, Halb (50 %), Groß (72 %) and
 * Vollbild. The gesture is the canonical drawer handle's (`useDrawerSnap` in stops mode, the same
 * engine as the phone footer and every drawer): drag with rubber band, a third of a stop commits, a
 * flick sets the direction, a tap steps up and wraps, arrows, Home and End. This hook only owns the
 * heights and their glide (.45s, the prototype's curve) unless the reader asked for reduced motion.
 *
 * The heights are written straight onto the door element: a drag runs at pointer rate and must not
 * re-render the composer on every move.
 *
 * The compact height is the door's chrome (padding, border, bar and other rows, gaps) plus the
 * field's natural height, never read from the field element: a stretched textarea does not always
 * fill its track (iOS Safari, 09.12.2026), and right after a release the field is not re-measured
 * yet (WebKit measured 09.12.2026: the box glided to 206px instead of 178px and then jumped). A drag
 * never takes the box below Kompakt: there is nothing to close, so no rubber band downwards.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

import { useDrawerSnap, type DrawerSnap } from '@/design-system'

import { DOOR_STAGE_COUNT, doorStageHeights } from './composer-door'

const STAGE_TRANSITION = 'height .45s cubic-bezier(.4,0,.2,1)'
/** A glide that never reports its end (no change, a hidden tab) still hands the height back. */
const STAGE_TRANSITION_GUARD_MS = 600
/** Below this the box keeps a margin to whatever sits above the chat pane. */
const TOP_MARGIN = 8

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Everything of the door that is not the field: padding, border, the other rows (bar, pills,
 * thumbnails) and the row gaps. Read from computed styles, never from the field element, so it is
 * right in every frame, also while the field's own height is not yet re-measured.
 */
function doorChrome(door: HTMLElement): number | null {
  const style = getComputedStyle(door)
  const tracks = style.gridTemplateRows.split(' ').map((value) => Number.parseFloat(value))
  if (tracks.length < 2 || tracks.some((value) => !Number.isFinite(value))) return null
  const others = [...tracks.slice(0, -2), tracks[tracks.length - 1] as number].reduce((sum, value) => sum + value, 0)
  const px = (value: string) => Number.parseFloat(value) || 0
  return (
    px(style.paddingTop) + px(style.paddingBottom) + px(style.borderTopWidth) + px(style.borderBottomWidth) +
    others + px(style.rowGap) * (tracks.length - 1)
  )
}

export interface DoorStage {
  stage: number
  /** True while the grip is held: the door is staged even before it settles. */
  dragging: boolean
  setStage: (stage: number) => void
  /** Back to Kompakt at once, without a glide (a sent turn). */
  resetStage: () => void
  /** The canonical handle's engine, rendered with `DrawerHandle`. */
  snap: DrawerSnap
}

interface StageState {
  stage: number
  tick: number
  animate: boolean
  /** The height the glide starts from (a released drag), else the door's live height. */
  from: number | null
}

/**
 * `naturalFieldHeight` answers how tall the field would be at Kompakt (its own autogrow measure),
 * so the compact door height can be computed while the door is stretched.
 */
export function useDoorStage(
  doorRef: RefObject<HTMLElement | null>,
  fieldRef: RefObject<HTMLElement | null>,
  naturalFieldHeight: () => number
): DoorStage {
  const [state, setState] = useState<StageState>({ stage: 0, tick: 0, animate: false, from: null })
  const [dragging, setDragging] = useState(false)
  const draggingRef = useRef(false)
  const dragFloorRef = useRef(0)
  const naturalRef = useRef(naturalFieldHeight)
  naturalRef.current = naturalFieldHeight

  const stageHeights = useCallback((): number[] => {
    const door = doorRef.current
    const field = fieldRef.current
    if (!door || !field) return [0, 0, 0, 0]
    const chrome = doorChrome(door) ?? door.offsetHeight - field.getBoundingClientRect().height
    const compact = Math.round(chrome + naturalRef.current())
    const viewport = window.visualViewport?.height ?? window.innerHeight
    /* The room is what is visible between the pane's top and the box's bottom. A box taller than
       that pushes its own bottom out of the pane (a keyboard opening at Vollbild, WebKit measured
       09.12.2026: 579px box in a 306px pane, the page scrolled and the box left the screen), so the
       bottom is also capped at the pane's content edge and at the visible viewport's bottom. */
    const pane = door.closest('main') ?? document.body
    const paneRect = pane.getBoundingClientRect()
    const paneStyle = getComputedStyle(pane)
    const visualTop = window.visualViewport?.offsetTop ?? 0
    const visualBottom = visualTop + viewport
    const paneTop = Math.max(0, paneRect.top, visualTop)
    const paneBottom = paneRect.bottom - (Number.parseFloat(paneStyle.paddingBottom) || 0) -
      (Number.parseFloat(paneStyle.borderBottomWidth) || 0)
    /* Whatever the pane shows below the box (the hint line) keeps its room. */
    const doorBottom = door.getBoundingClientRect().bottom
    const contentBottom = paneRect.top + pane.clientTop + pane.scrollHeight - pane.scrollTop -
      (Number.parseFloat(paneStyle.paddingBottom) || 0)
    const below = Math.max(0, contentBottom - doorBottom)
    const bottom = Math.min(doorBottom, paneBottom - below, visualBottom - TOP_MARGIN - below)
    /* The grip stands out above the box's top edge: its whole hit strip stays below the pane's top
       (the top bar), or the handle cannot be reached (owner iPhone 12.12.2026 22:42). */
    const grip = door.querySelector('[data-sara-chat-grip]')
    const gripAbove = grip ? Math.max(0, door.getBoundingClientRect().top - grip.getBoundingClientRect().top) : 0
    const available = bottom - paneTop - TOP_MARGIN - gripAbove
    /* The handle's engine needs strictly rising stops: with little room (a keyboard open) Halb,
       Groß and Vollbild can share one height, so each stop is kept a pixel above the one before. */
    const heights = doorStageHeights(compact, viewport, available)
    for (let index = 1; index < heights.length; index += 1) {
      heights[index] = Math.max(heights[index] as number, (heights[index - 1] as number) + 1)
    }
    return heights
  }, [doorRef, fieldRef])

  /* Applies the stage after the render that set it, so the door already carries its staged layout. */
  useLayoutEffect(() => {
    const door = doorRef.current
    if (!door) return undefined
    const { stage, animate, from: start } = state
    const release = () => {
      door.style.transition = ''
      if (stage === 0) door.style.height = ''
    }
    if (!animate || reducedMotion()) {
      door.style.transition = ''
      door.style.height = stage === 0 ? '' : `${stageHeights()[stage]}px`
      return undefined
    }
    /* The glide starts where the box is, held there for this frame. The target is read one frame
       later: the composer re-measures its field in its own layout effect, which runs after this
       one, and Kompakt is then simply the height the door takes with no height set (WebKit measured
       09.12.2026: read in this effect it came out 40px too tall and the box jumped at the end). */
    const from = start ?? door.offsetHeight
    door.style.transition = 'none'
    door.style.height = `${from}px`
    let guard = 0
    const done = (event: TransitionEvent) => {
      if (event.propertyName !== 'height') return
      finish()
    }
    function finish() {
      window.clearTimeout(guard)
      door!.removeEventListener('transitionend', done)
      if (!draggingRef.current) release()
    }
    const frame = window.requestAnimationFrame(() => {
      let target: number
      if (stage === 0) {
        door.style.height = ''
        target = door.offsetHeight
        door.style.height = `${from}px`
      } else {
        target = stageHeights()[stage] ?? from
      }
      if (Math.abs(from - target) < 1) {
        release()
        return
      }
      void door.offsetHeight
      door.style.transition = STAGE_TRANSITION
      door.style.height = `${target}px`
      guard = window.setTimeout(() => finish(), STAGE_TRANSITION_GUARD_MS)
      door.addEventListener('transitionend', done)
    })
    return () => {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(guard)
      door.removeEventListener('transitionend', done)
    }
  }, [doorRef, stageHeights, state])

  /* A rotation or a keyboard changes what each stage means. The viewport event arrives before the
     app frame has fitted itself to the visible area (it re-renders on the same event), so measured
     then the room still counts the top bar and the box ends up under it (owner iPhone 12.12.2026
     22:42: handle out of reach). The pane is therefore also observed, and every follow is measured
     one frame later, once the frame's new layout is in place. */
  useEffect(() => {
    if (state.stage === 0) return undefined
    let frame = 0
    const apply = () => {
      const door = doorRef.current
      if (door && !draggingRef.current) door.style.height = `${stageHeights()[state.stage]}px`
    }
    const follow = () => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(apply)
    }
    const pane = doorRef.current?.closest('main') ?? null
    const observer = pane && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(follow) : null
    if (pane) observer?.observe(pane)
    window.addEventListener('resize', follow)
    window.visualViewport?.addEventListener('resize', follow)
    window.visualViewport?.addEventListener('scroll', follow)
    return () => {
      window.cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', follow)
      window.visualViewport?.removeEventListener('resize', follow)
      window.visualViewport?.removeEventListener('scroll', follow)
    }
  }, [doorRef, stageHeights, state.stage])

  const setStage = useCallback((stage: number) => {
    const next = Math.max(0, Math.min(DOOR_STAGE_COUNT - 1, stage))
    setState((current) => ({ stage: next, tick: current.tick + 1, animate: true, from: null }))
  }, [])

  const resetStage = useCallback(() => {
    draggingRef.current = false
    setDragging(false)
    setState((current) =>
      current.stage === 0 ? current : { stage: 0, tick: current.tick + 1, animate: false, from: null }
    )
  }, [])

  const snap = useDrawerSnap({
    available: 0,
    stops: {
      heights: stageHeights,
      index: state.stage,
      currentHeight: () => doorRef.current?.offsetHeight ?? 0,
      onDragStart: () => {
        const door = doorRef.current
        const height = door?.offsetHeight ?? 0
        if (door) {
          door.style.transition = 'none'
          door.style.height = `${height}px`
        }
        dragFloorRef.current = stageHeights()[0] ?? 0
        draggingRef.current = true
        setDragging(true)
        return height
      },
      onDragFrame: (height: number) => {
        const door = doorRef.current
        if (door) door.style.height = `${Math.max(dragFloorRef.current, height)}px`
      },
      onSettle: (stopIndex: number, fromHeight: number) => {
        draggingRef.current = false
        setDragging(false)
        const next = Math.max(0, Math.min(DOOR_STAGE_COUNT - 1, stopIndex))
        /* The engine hands back the rubber-banded height; the box itself never went below Kompakt. */
        const from = Math.max(dragFloorRef.current, fromHeight)
        setState((current) => ({ stage: next, tick: current.tick + 1, animate: true, from }))
      },
    },
  })

  return { stage: state.stage, dragging, setStage, resetStage, snap }
}
