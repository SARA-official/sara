'use client'

import * as React from 'react'

import {
  clampChatRailWidth,
  DEFAULT_CHAT_RAIL_WIDTH,
  writeChatRailWidthCookie,
} from '@/lib/chat-rail-cookie'

export { DEFAULT_CHAT_RAIL_WIDTH, MIN_CHAT_RAIL_WIDTH, MAX_CHAT_RAIL_WIDTH } from '@/lib/chat-rail-cookie'

/**
 * The pointer gesture behind the chat rail's 7px resize handle (SPEC §2(b)), mirroring
 * `useNavigationResize`'s mechanics: capture the pointer on press, measure the horizontal delta
 * against the width at press, clamp to 200..420, and persist every accepted width.
 *
 * Unlike the shell hook this one does not own the width: the app frame's grid column is sized by
 * the rail width, so the state lives one level up (the shell) and this hook reports each clamped
 * width through `onWidthChange`. Persistence stays here, next to the gesture that produces it,
 * exactly as `useNavigationResize` writes its own cookie.
 */
export interface ColumnResizeOptions {
  /** Clamp for every accepted width. Default: the chat rail's 200..420. */
  clamp?: (width: number) => number
  /** Persist an accepted width. Default: the chat rail's cookie. */
  persist?: (width: number) => void
  /** Which edge carries the handle: `start` (a trailing column) grows when dragged to the left. */
  edge?: 'end' | 'start'
  /** Width a double click returns to. Default: the chat rail's 320. */
  resetWidth?: number
}

export function useChatRailResize(
  width: number,
  onWidthChange: (nextWidth: number) => void,
  options: ColumnResizeOptions = {}
) {
  const { clamp = clampChatRailWidth, persist = writeChatRailWidthCookie, edge = 'end', resetWidth = DEFAULT_CHAT_RAIL_WIDTH } = options
  const optionsRef = React.useRef({ clamp, persist, edge, resetWidth })
  optionsRef.current = { clamp, persist, edge, resetWidth }
  const [dragging, setDragging] = React.useState(false)
  const dragRef = React.useRef<{ startX: number; startWidth: number } | null>(null)
  const reportRef = React.useRef(onWidthChange)
  reportRef.current = onWidthChange

  const setPersistedWidth = React.useCallback((nextWidth: number) => {
    const next = optionsRef.current.clamp(nextWidth)
    try {
      optionsRef.current.persist(next)
    } catch {
      // A blocked cookie jar must not disable resizing for this session.
    }
    reportRef.current(next)
  }, [])

  const onPointerDown = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return
      dragRef.current = { startX: event.clientX ?? 0, startWidth: width }
      event.currentTarget.setPointerCapture?.(event.pointerId)
      setDragging(true)
    },
    [width]
  )

  React.useEffect(() => {
    if (!dragging) return
    const onPointerMove = (event: PointerEvent) => {
      const drag = dragRef.current
      if (!drag) return
      const delta = event.clientX - drag.startX
      setPersistedWidth(drag.startWidth + (optionsRef.current.edge === 'start' ? -delta : delta))
    }
    const onPointerUp = () => {
      dragRef.current = null
      setDragging(false)
    }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
    }
  }, [dragging, setPersistedWidth])

  /** SPEC §2(b): double-click on the handle returns the rail to its 320px default. */
  const reset = React.useCallback(() => setPersistedWidth(optionsRef.current.resetWidth), [setPersistedWidth])

  return { dragging, onPointerDown, reset }
}
