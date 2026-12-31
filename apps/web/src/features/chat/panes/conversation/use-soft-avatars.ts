'use client'

/**
 * The avatar of a message stays in the top line of the conversation for as long as its message is
 * there: that is `position: sticky` alone. What this hook adds is the change from one message to the
 * next (decided 2026-12-29): the leaving avatar is pushed out by the end of its message, and on that way
 * it gets smaller and fades instead of being cut off at the edge.
 *
 * The slot is measured, the face in it is changed, so a change never measures itself. It reads the
 * scroll position and never writes it.
 */

import { useLayoutEffect, type RefObject } from 'react'

/** Where an avatar stands in the top line; the same as `top` of the slots in the styles. */
export const AVATAR_LINE_PX = 12

/** How far an avatar has left the top line, 0 to 1. */
export function avatarLeaving(slotTop: number, slotHeight: number, line: number): number {
  if (slotHeight <= 0) return 0
  const gone = (line - slotTop) / slotHeight
  // Half a pixel of a fractional screen is not a movement.
  return gone * slotHeight < 0.5 ? 0 : Math.min(1, gone)
}

function paint(face: HTMLElement, gone: number, height: number): void {
  const next = gone === 0 ? '' : gone.toFixed(3)
  if ((face.dataset.leaving ?? '') === next) return
  if (gone === 0) {
    delete face.dataset.leaving
    face.style.removeProperty('opacity')
    face.style.removeProperty('transform')
    return
  }
  face.dataset.leaving = next
  face.style.opacity = String(1 - gone)
  face.style.transform = `translateY(${(gone * height * 0.55).toFixed(2)}px) scale(${(1 - gone * 0.35).toFixed(3)})`
}

export function useSoftAvatars(anchorRef: RefObject<HTMLElement | null>, contentKey: string): void {
  useLayoutEffect(() => {
    const pane = anchorRef.current
    const owner = pane?.closest<HTMLElement>('[data-sara-scroll-owner]')
    if (!pane || !owner) return
    const soften = () => {
      const edge = owner.getBoundingClientRect().top
      const line = edge + AVATAR_LINE_PX
      const changes: Array<[HTMLElement, number, number]> = []
      let below = false
      for (const slot of pane.querySelectorAll<HTMLElement>('[data-chat-avatar-slot]')) {
        const face = slot.firstElementChild
        if (!(face instanceof HTMLElement)) continue
        // The slots stand in reading order: below the line nothing leaves, so nothing is measured there.
        if (below) {
          if (face.dataset.leaving) changes.push([face, 0, 0])
          continue
        }
        const place = slot.getBoundingClientRect()
        changes.push([face, avatarLeaving(place.top, place.height, line), place.height])
        below = place.top > line + place.height
      }
      for (const change of changes) paint(...change)
    }
    soften()
    owner.addEventListener('scroll', soften, { passive: true })
    return () => owner.removeEventListener('scroll', soften)
  }, [anchorRef, contentKey])
}
