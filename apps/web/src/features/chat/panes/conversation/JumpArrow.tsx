'use client'

import { useTranslations } from 'next-intl'

import { SaraIcon } from '@/design-system'

import styles from './JumpArrow.module.css'

export interface JumpArrowProps {
  /** Enough follows below. */
  offered: boolean
  /** SARA works: the ring turns. */
  working: boolean
  /** An answer has come that was not in view yet: the ring is closed. */
  unseenAnswer: boolean
  /** A question of SARA waits below for the reader. It says so in words. */
  questionOpen: boolean
  onJump: () => void
}

/**
 * The way down (decided 2026-12-29). It never comes and goes with the direction of a scroll, only with what
 * follows below. On a phone it stands in the corner of the input's dock, so never alone.
 */
export function JumpArrow({ offered, working, unseenAnswer, questionOpen, onJump }: JumpArrowProps) {
  const t = useTranslations('chat')
  const state = working ? 'works' : unseenAnswer ? 'done' : 'rest'
  const label = questionOpen
    ? t('scroll.questionOpen')
    : t(state === 'works' ? 'scroll.working' : state === 'done' ? 'scroll.newAnswer' : 'scroll.toLatest')
  return (
    <button
      type="button"
      className={`${styles.jump} ${questionOpen ? styles.question : ''}`}
      data-chat-jump={state}
      data-offered={offered || undefined}
      aria-hidden={offered ? undefined : true}
      tabIndex={offered ? 0 : -1}
      aria-label={label}
      title={label}
      onClick={onJump}
    >
      <span className={styles.disc} aria-hidden="true" />
      {questionOpen ? null : (
        <svg className={styles.ring} viewBox="0 0 44 44" aria-hidden="true">
          <circle className={styles.track} cx="22" cy="22" r="20.5" pathLength="100" />
          <circle className={styles.way} cx="22" cy="22" r="20.5" pathLength="100" />
        </svg>
      )}
      <span className={styles.arrow} aria-hidden="true">
        <SaraIcon name="action.moveDown" size="lg" decorative />
      </span>
      {questionOpen ? <span className={styles.label}>{t('scroll.questionOpen')}</span> : null}
    </button>
  )
}
