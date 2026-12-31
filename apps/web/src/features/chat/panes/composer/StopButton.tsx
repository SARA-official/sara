'use client'

/**
 * Stop has two places (decided 2026-12-29): in the field, and at the end of SARA's own status line while
 * the button in the field sends. It is one button to the reader, so from one place to the other it moves
 * and does not jump.
 */

import { useLayoutEffect, useRef } from 'react'
import { useTranslations } from 'next-intl'

import { SaraIcon } from '@/design-system'

import styles from './StopButton.module.css'

const MOVE_MS = 340
/** Longer ago than this the other one was not the same Stop. A slow phone needs its time for the change. */
const SAME_MS = 1000

const there = new Set<HTMLElement>()
const left: { place: DOMRect | null; at: number } = { place: null, at: 0 }

function lessMotion(): boolean {
  const preference = document.documentElement.dataset.reducedMotion
  if (preference === 'always') return true
  if (preference === 'never') return false
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

/** Where the reader saw Stop last: still in its other place, or just gone from there. */
function placeBefore(): DOMRect | null {
  const [other] = there
  if (other) return other.getBoundingClientRect()
  return Date.now() - left.at < SAME_MS ? left.place : null
}

export function StopButton({
  onStop,
  place,
  className,
}: {
  onStop: () => void
  place: 'field' | 'status'
  className?: string
}) {
  const t = useTranslations('chat')
  const ref = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const button = ref.current
    if (!button) return
    const from = placeBefore()
    const to = button.getBoundingClientRect()
    there.add(button)
    // From outside the screen it would only fly across it.
    const wasSeen = from !== null && from.width > 0 && from.bottom > 0 && from.top < window.innerHeight
    if (from && wasSeen && button.animate && !lessMotion()) {
      const x = from.left + from.width / 2 - to.left - to.width / 2
      const y = from.top + from.height / 2 - to.top - to.height / 2
      button.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }], {
        duration: MOVE_MS,
        easing: 'cubic-bezier(0.3, 0, 0.1, 1)',
      })
    }
    return () => {
      there.delete(button)
      left.place = button.getBoundingClientRect()
      left.at = Date.now()
    }
  }, [])
  return (
    <button
      ref={ref}
      type="button"
      className={className ? `${styles.stop} ${className}` : styles.stop}
      data-place={place}
      data-mode="stop"
      data-chat-stop=""
      aria-label={t('composer.actions.stop')}
      onClick={(event) => {
        event.stopPropagation()
        onStop()
      }}
    >
      <SaraIcon name="action.stop" size="sm" filled decorative />
    </button>
  )
}
