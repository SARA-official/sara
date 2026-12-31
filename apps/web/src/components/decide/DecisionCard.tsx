'use client'

import { useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Badge, Card } from '@/design-system'
import styles from './decision-options.module.css'

/** Inbox card styling with vertical reading preserved; only an explicit horizontal gesture acts. */
export function DecisionCard({ title, label, subheading, children, actions, onSwipe, disabled, swipeLabel, swipeDoneLabel, swipeApproveLabel }: {
  title: ReactNode
  label: string
  subheading?: ReactNode
  children: ReactNode
  actions: ReactNode
  onSwipe?: (direction: 'left' | 'right') => void
  disabled: boolean
  swipeLabel?: string
  swipeDoneLabel?: string
  swipeApproveLabel?: string
}) {
  const t = useTranslations('common.decideApproval')
  const start = useRef<{ x: number; y: number; pointer: number; callback: (direction: 'left' | 'right') => void } | null>(null)
  const [offset, setOffset] = useState(0)
  return (
    <div className={styles.frame}>
      {onSwipe && !disabled && Math.abs(offset) > 50 ? (
        <div className={styles.swipeHint} data-swipe-direction={offset > 0 ? 'right' : 'left'} aria-hidden="true">
          <Badge size="lg" tone={offset > 0 || swipeDoneLabel ? 'success' : 'danger'}
            icon={offset > 0 || swipeDoneLabel ? 'action.approve' : 'action.reject'}>
            {swipeDoneLabel ?? (offset > 0 ? swipeApproveLabel ?? t('release') : t('reject'))}
          </Badge>
        </div>
      ) : null}
    <section className={styles.swipe}
      style={{ transform: `translateX(${offset}px) rotate(${offset * 0.03}deg)`, touchAction: 'pan-y' }}
      onPointerDown={(event) => {
        if (!onSwipe || disabled || (event.pointerType === 'mouse' && event.button !== 0)) return
        if ((event.target as HTMLElement).closest('button, a, input, textarea, summary')) return
        start.current = { x: event.clientX, y: event.clientY, pointer: event.pointerId, callback: onSwipe }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        const origin = start.current
        if (!origin || origin.pointer !== event.pointerId) return
        const x = event.clientX - origin.x
        const y = event.clientY - origin.y
        if (Math.abs(y) > Math.abs(x) && Math.abs(y) > 8) { start.current = null; setOffset(0); return }
        if (Math.abs(x) > 8) setOffset(x)
      }}
      onPointerUp={(event) => {
        const origin = start.current
        start.current = null
        setOffset(0)
        if (!origin || disabled || origin.pointer !== event.pointerId) return
        const x = event.clientX - origin.x
        if (Math.abs(x) > 70 && Math.abs(x) > Math.abs(event.clientY - origin.y) * 1.5) origin.callback(x > 0 ? 'right' : 'left')
      }}
      onPointerCancel={() => { start.current = null; setOffset(0) }}>
      <Card size="lg">
        <div className={styles.cardParts}>
          <header className={styles.cardHead}>
            <p className={styles.kind}>{label}</p>
            <h2 className={styles.title}>{title}</h2>
            {subheading}
          </header>
          <div className={styles.cardBody}>{children}</div>
          <footer className={styles.cardFoot}>
            <div className={styles.buttons}>{actions}</div>
            {onSwipe ? <p className={styles.swipeNote}>{swipeLabel ?? t('swipeRelease')}</p> : null}
          </footer>
        </div>
      </Card>
    </section>
    </div>
  )
}
