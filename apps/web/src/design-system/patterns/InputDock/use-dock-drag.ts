'use client'

import { useMemo, useRef, type MouseEvent, type PointerEvent, type RefObject } from 'react'

/** Until here it could still become a tap or a scroll. */
const SLOP_PX = 8
/** Shorter ways only decide when the finger was fast. */
const FIELD_WAY_PX = 48
const HANDLE_WAY_PX = 24
/** A touch the browser takes over counts from this way on: a twitch of the finger is no wipe. */
const TAKEN_OVER_WAY_PX = 24
const FLICK_PX_PER_MS = 0.4
/** From the handle the field comes a little faster than the finger: it has to come a long way. */
const HANDLE_REACH = 0.7

/** Whether the field goes away (or comes back) once the finger has left. Pure. */
export function decidesDrag(from: 'field' | 'handle', dx: number, elapsedMs: number): boolean {
  const speed = dx / Math.max(16, elapsedMs)
  return from === 'field'
    ? dx >= FIELD_WAY_PX || speed > FLICK_PX_PER_MS
    : dx <= -HANDLE_WAY_PX || speed < -FLICK_PX_PER_MS
}

interface Drag {
  x: number
  y: number
  at: number
  width: number
  moving: boolean
  /** Where the moving finger was last: what counts when the browser takes the touch over. */
  dx: number
  now: number
}

/**
 * The finger moves the one number everything is drawn from (`--input-dock-p`, 0 there, 1 away), on the dock
 * and on its layer alike. While it does, nothing animates; when it leaves, the rest of the way does.
 */
export function useDockDrag({
  rootRef,
  layerRef,
  from,
  enabled,
  onDecide,
  onLeave,
}: {
  rootRef: RefObject<HTMLElement | null>
  layerRef: RefObject<HTMLElement | null>
  from: 'field' | 'handle'
  enabled: () => boolean
  onDecide: (away: boolean) => void
  /** The finger has left and what it decided is drawn: the rest of the way has begun. */
  onLeave: () => void
}) {
  const drag = useRef<Drag | null>(null)
  const swallowUntil = useRef(0)
  const live = useRef({ enabled, onDecide, onLeave })
  live.current = { enabled, onDecide, onLeave }

  return useMemo(() => {
    const drawn = () => [rootRef.current, layerRef.current].filter((part) => part !== null)
    const letGo = () => {
      drag.current = null
      for (const part of drawn()) part.removeAttribute('data-drag')
      // The way back or on starts where the finger left: the movement has to be on before the number goes.
      for (const part of drawn()) void part.offsetWidth
      for (const part of drawn()) part.style.removeProperty('--input-dock-p')
      requestAnimationFrame(() => live.current.onLeave())
    }
    return {
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        swallowUntil.current = 0
        // A mouse selects text or presses the handle; only a finger wipes. Its events stay with what it touched
        // first, so nothing has to be captured.
        if (event.pointerType === 'mouse' || !live.current.enabled()) return
        const field = rootRef.current?.querySelector<HTMLElement>('[data-input-dock-part="field"]')
        drag.current = {
          x: event.clientX,
          y: event.clientY,
          at: event.timeStamp,
          width: Math.max(1, field?.offsetWidth ?? 1),
          moving: false,
          dx: 0,
          now: event.timeStamp,
        }
      },
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        const now = drag.current
        if (!now) return
        const dx = event.clientX - now.x
        const dy = event.clientY - now.y
        if (!now.moving) {
          // A thumb begins on a slant (owner's iPhone, 2026-12-30): nothing is given up here, the finger
          // stays watched from where it began. Up or down is the page's scrolling, which the browser takes
          // over and cancels.
          const along = from === 'field' ? dx : -dx
          if (along < SLOP_PX || along < Math.abs(dy)) return
          now.moving = true
          for (const part of drawn()) part.setAttribute('data-drag', '')
          rootRef.current?.removeAttribute('data-gone')
        }
        now.dx = dx
        now.now = event.timeStamp
        const p = from === 'field' ? dx / now.width : 1 + dx / (now.width * HANDLE_REACH)
        for (const part of drawn()) part.style.setProperty('--input-dock-p', String(Math.max(0, Math.min(1, p))))
      },
      onPointerUp: (event: PointerEvent<HTMLElement>) => {
        const now = drag.current
        if (!now?.moving) {
          drag.current = null
          return
        }
        // The click this very gesture may bring along must not send the message it ended on.
        swallowUntil.current = Date.now() + 400
        const decides = decidesDrag(from, event.clientX - now.x, event.timeStamp - now.at)
        letGo()
        if (decides) live.current.onDecide(from === 'field')
      },
      // iOS takes a touch over in the middle of a wipe and sends no release: what the finger had done counts.
      onPointerCancel: () => {
        const now = drag.current
        if (!now?.moving) {
          drag.current = null
          return
        }
        const decides = Math.abs(now.dx) >= TAKEN_OVER_WAY_PX && decidesDrag(from, now.dx, now.now - now.at)
        letGo()
        if (decides) live.current.onDecide(from === 'field')
      },
      onClickCapture: (event: MouseEvent<HTMLElement>) => {
        if (Date.now() >= swallowUntil.current) return
        swallowUntil.current = 0
        event.preventDefault()
        event.stopPropagation()
      },
    }
  }, [from, layerRef, rootRef])
}
