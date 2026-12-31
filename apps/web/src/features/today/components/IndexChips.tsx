'use client'

import { useTranslations } from 'next-intl'

import { Button } from '@/design-system'

import styles from './IndexChips.module.css'

export interface IndexChip {
  key: string
  count: number
  label: string
  attention?: boolean
}

/**
 * A touch on the chip row belongs to the row: while the finger is down, the page pager behind it cannot
 * take the horizontal gesture (some phones hand a pan to the outer scroller first, so the row only moved
 * on the second try, and a swipe changed the page instead). The pager is released on lift or cancel.
 */
function holdPager(row: HTMLElement) {
  const pager = row.closest<HTMLElement>('[data-today-pager]')
  if (!pager || pager.dataset.held === 'true') return
  pager.dataset.held = 'true'
  pager.style.overflowX = 'hidden'
  // Released by the TOUCH events only: the browser raises pointercancel the moment a native pan starts,
  // which would unlock the pager in the middle of the swipe. A timer is the safety net.
  // After the lift the row may still be gliding (iOS momentum). Changing the pager's overflow at that
  // moment stops the glide, so the unlock waits until the row has been still for a moment.
  let timer = 0
  let idle = 0
  const release = () => {
    window.clearTimeout(timer)
    window.clearTimeout(idle)
    row.removeEventListener('scroll', onScroll)
    pager.style.overflowX = ''
    delete pager.dataset.held
    window.removeEventListener('touchend', onLift, true)
    window.removeEventListener('touchcancel', onLift, true)
  }
  const onScroll = () => {
    window.clearTimeout(idle)
    idle = window.setTimeout(release, 200)
  }
  const onLift = () => {
    row.addEventListener('scroll', onScroll, { passive: true })
    onScroll()
  }
  window.addEventListener('touchend', onLift, true)
  window.addEventListener('touchcancel', onLift, true)
  timer = window.setTimeout(release, 10000)
}

/** The row of jump chips under the greeting: "4 to decide · 6 prepared …". */
export function IndexChips({ chips, onJump }: { chips: IndexChip[]; onJump: (key: string) => void }) {
  const t = useTranslations('today')
  return (
    <nav
      className={styles.root}
      data-today-section="index-chips"
      aria-label={t('index.label')}
      onPointerDown={(event) => event.pointerType !== 'mouse' && holdPager(event.currentTarget)}
      onTouchStart={(event) => holdPager(event.currentTarget)}
    >
      {chips.map((chip) => (
        <Button key={chip.key} variant="neutral" shape="pill" size="xs" compactPadding onClick={() => onJump(chip.key)}>
          <span className={styles.chip}>
            {chip.attention ? <span className={styles.dot} aria-hidden="true" /> : null}
            <span className={styles.count}>{chip.count}</span>
            <span className={styles.label}>{chip.label}</span>
          </span>
        </Button>
      ))}
    </nav>
  )
}
