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

const SERVER_NOTES = ['newer_version', 'save_unconfirmed', 'receipt_missing', 'mail_card_missing', 'decline_missing'] as const

function listed(value: unknown): string[] | null {
  if (typeof value !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.map(String) : null
  } catch {
    return null
  }
}

/** What the system says about an answer: under it, never inside SARA's words (decided 2027-01-01). All of it shows. */
export function ServerNotes({ params }: { params: Record<string, unknown> }) {
  const t = useTranslations('chat.answerFooter.server')
  const cause = useTranslations('chat.runtime.causes')
  const text = (key: string) => (typeof params[key] === 'string' && params[key] ? params[key] as string : null)
  const retained = text('retained_cause') ?? 'ended'
  const notes = (listed(params.server_notes) ?? []).flatMap((code) => {
    if (code === 'retained') return [t('retained', { cause: cause(cause.has(retained) ? retained : 'ended') })]
    return SERVER_NOTES.some((known) => known === code) ? [t(code)] : []
  })
  const choices = listed(params.missing_choices)
  const title = text('proactive_topic_title')
  const lines = [
    title ? t('proactiveTopic', { title }) : null,
    ...notes,
    choices ? (choices.length ? t('choicesAsText') : t('choicesLost')) : null,
    ...(choices ?? []).map((label, index) => `${index + 1}. ${label}`),
    ...(listed(params.remember_receipts) ?? []),
    text('fresh_reexecution_notice'),
  ].filter((line): line is string => Boolean(line))
  if (!lines.length) return null
  return (
    <div className={styles.answerMetadata} data-chat-server-notes="" role="note">
      {lines.map((line, index) => <p key={index} className={styles.metadataLine}>{line}</p>)}
    </div>
  )
}
