'use client'

import {
  useEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'

import { isBoardColumnKey, type BoardColumnKey } from '../../model/board-model'

/** Touch issues the same move command as mouse drag and the Move menu. */
export function useTouchTaskDrag<Status extends string = BoardColumnKey>({
  destinationKeys,
  taskId,
  status,
  bodyRef,
  disabled,
  ghostClassName,
  onDragStart,
  onDragEnd,
  onMoveTask,
}: {
  destinationKeys?: readonly Status[]
  taskId: string
  status: Status
  bodyRef: RefObject<HTMLButtonElement | null>
  disabled: boolean
  ghostClassName: string
  onDragStart: (id: string) => void
  onDragEnd: () => void
  onMoveTask: (id: string, status: Status, position?: number) => void
}) {
  const cleanupRef = useRef<(() => void) | null>(null)
  const suppressClick = useRef(false)
  const active = useRef(false)
  // Unmount and pointer cancellation never issue a move.
  useEffect(() => () => cleanupRef.current?.(), [])

  const onPointerDown = (event: ReactPointerEvent<HTMLLIElement>) => {
    suppressClick.current = false
    if (disabled || event.pointerType !== 'touch' || !event.isPrimary) return
    const body = bodyRef.current
    const target = event.target
    if (!body || !(target instanceof Element) || !body.contains(target)) return
    cleanupRef.current?.()
    const card = event.currentTarget
    const board = card.closest<HTMLElement>('[data-sara-tasks-region="board-lanes"]')
    if (!board) return

    const pointerId = event.pointerId
    const startX = event.clientX
    const startY = event.clientY
    const rect = body.getBoundingClientRect()
    let x = startX
    let y = startY
    let ghost: HTMLElement | null = null
    let over: HTMLElement | null = null
    let frame = 0

    const targetColumn = () => {
      const element = document.elementFromPoint(x, y)
      const column = element?.closest<HTMLElement>('[data-sara-tasks-column]') ?? null
      return column && board.contains(column) ? column : null
    }
    const update = () => {
      if (!active.current) return
      if (ghost) {
        ghost.style.left = `${x - (startX - rect.left)}px`
        ghost.style.top = `${y - (startY - rect.top)}px`
      }
      // Edge scrolling makes lanes outside the phone viewport reachable with one finger.
      const bounds = board.getBoundingClientRect()
      const horizontal = x < bounds.left + 32 ? -8 : x > bounds.right - 32 ? 8 : 0
      if (horizontal) board.scrollLeft += horizontal
      const column = targetColumn()
      if (over !== column) {
        over?.removeAttribute('data-touch-drop-over')
        over = column
        over?.setAttribute('data-touch-drop-over', '')
      }
      const laneBody = column?.querySelector<HTMLElement>('[data-dropzone="lane-body"]')
      if (laneBody) {
        const laneRect = laneBody.getBoundingClientRect()
        if (y < laneRect.top + 32) laneBody.scrollTop -= 8
        else if (y > laneRect.bottom - 32) laneBody.scrollTop += 8
      }
      frame = requestAnimationFrame(update)
    }
    const preventScroll = (touch: TouchEvent) => {
      if (active.current && touch.cancelable) touch.preventDefault()
    }
    const cleanup = () => {
      clearTimeout(timer)
      cancelAnimationFrame(frame)
      document.removeEventListener('pointermove', move, true)
      document.removeEventListener('pointerup', end, true)
      document.removeEventListener('pointercancel', cancel, true)
      document.removeEventListener('touchmove', preventScroll, true)
      window.removeEventListener('blur', cancel)
      ghost?.remove()
      over?.removeAttribute('data-touch-drop-over')
      const wasActive = active.current
      active.current = false
      cleanupRef.current = null
      if (wasActive) onDragEnd()
    }
    const move = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return
      x = pointer.clientX
      y = pointer.clientY
      // A swipe before the long press remains native scrolling, with no pending move.
      if (!active.current && Math.hypot(x - startX, y - startY) > 8) cleanup()
      else if (active.current && pointer.cancelable) pointer.preventDefault()
    }
    const end = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return
      x = pointer.clientX
      y = pointer.clientY
      const column = active.current ? targetColumn() : null
      const destination = column?.dataset.saraTasksColumn
      const targetCard = document.elementFromPoint(x, y)?.closest('[data-sara-tasks-card]')
      const cards = column ? Array.from(column.querySelectorAll('[data-sara-tasks-card]')) : []
      const position = targetCard ? cards.indexOf(targetCard) : undefined
      cleanup()
      if (
        destination &&
        (destinationKeys
          ? destinationKeys.includes(destination as Status)
          : isBoardColumnKey(destination)) &&
        destination !== status
      ) {
        onMoveTask(taskId, destination as Status, position === -1 ? undefined : position)
      }
    }
    const cancel = () => cleanup()
    const timer = window.setTimeout(() => {
      active.current = true
      suppressClick.current = true
      ghost = body.cloneNode(true) as HTMLElement
      ghost.classList.add(ghostClassName)
      ghost.setAttribute('aria-hidden', 'true')
      ghost.removeAttribute('aria-current')
      ghost.style.width = `${rect.width}px`
      document.body.appendChild(ghost)
      onDragStart(taskId)
      update()
    }, 300)
    document.addEventListener('pointermove', move, true)
    document.addEventListener('pointerup', end, true)
    document.addEventListener('pointercancel', cancel, true)
    // Non-passive only while a card is pressed; ordinary swipes remain native before activation.
    document.addEventListener('touchmove', preventScroll, { capture: true, passive: false })
    window.addEventListener('blur', cancel)
    cleanupRef.current = cleanup
  }

  return {
    onPointerDown,
    onClickCapture: (event: ReactMouseEvent) => {
      if (!suppressClick.current) return
      suppressClick.current = false
      event.preventDefault()
      event.stopPropagation()
    },
    onContextMenu: (event: ReactMouseEvent) => {
      if (cleanupRef.current || suppressClick.current) event.preventDefault()
    },
    isActive: () => active.current,
  }
}
