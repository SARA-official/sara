'use client'

import { useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/design-system'
import styles from './MessageTurn.module.css'

/** `message_params.source_status_notice` is a JSON string `{ lines, summary?, paged? }` written by Core. */
export function readAnswerNotice(value: unknown): { lines: string[]; summary: string; paged: boolean } {
  try {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : null
    const { lines, summary, paged } = (parsed ?? {}) as { lines?: unknown; summary?: unknown; paged?: unknown }
    return {
      lines: Array.isArray(lines) ? lines.filter((line): line is string => typeof line === 'string') : [],
      summary: typeof summary === 'string' ? summary : '',
      paged: paged === true,
    }
  } catch {
    return { lines: [], summary: '', paged: false }
  }
}

/** Everything an answer could not read: one small line, the details only when opened. */
export function AnswerNotes({ notice, gaps = [], children }: {
  notice: unknown
  /** Short names of gaps the client knows beside the stored notice. */
  gaps?: readonly string[]
  children?: ReactNode
}) {
  const t = useTranslations('chat.answerFooter')
  const [open, setOpen] = useState(false)
  const { lines, summary } = readAnswerNotice(notice)
  if (!lines.length && !children) return null
  return (
    <section className={styles.answerMetadata} data-chat-answer-notes="" aria-label={t('sourceStatus')}>
      <div className={styles.answerControls}>
        <p className={styles.metadataLine}>{[summary, ...gaps].filter(Boolean).join(' · ') || t('notes')}</p>
        <Button variant="ghost" appearance="link" size="md" compactPadding
          leadingIcon={open ? 'action.expand' : 'action.collapse'}
          aria-expanded={open} onClick={() => setOpen(value => !value)}>
          {t('notesDetails')}
        </Button>
      </div>
      {open ? (
        <>
          {lines.map((text, index) => <p key={index} className={styles.metadataLine}>{text}</p>)}
          {children}
        </>
      ) : null}
    </section>
  )
}
