'use client'

/** Why, what and how, the note of a proposal, and its question. The same in the inbox and the drawer. */

import { useTranslations } from 'next-intl'

import { MarkdownBody } from '@/features/chat/panes/conversation/MarkdownBody'

import { briefPoints, noteLines, type BriefLine } from './brief-text'
import styles from './brief.module.css'

function Labelled({ line }: { line: BriefLine }) {
  return <p className={styles.line}>{line.label ? <span className={styles.label}>{line.label}</span> : null}{line.text}</p>
}

export function BriefText({ text }: { text: string }) {
  const parts = briefPoints(text)
  if (!parts) return <MarkdownBody content={text} density="compact" images="alt" />
  return (
    <div className={styles.brief}>
      <ul className={styles.points}>{parts.points.map((point) => <li key={point}>{point}</li>)}</ul>
      {parts.asides.map((line) => <div className={styles.aside} key={line.text}><Labelled line={line} /></div>)}
    </div>
  )
}

/** Everything else the note says: verdict, what is unsure, what is old. */
export function BriefNote({ note }: { note: string | null }) {
  const t = useTranslations('tasks.project')
  const rest = note ? noteLines(note).filter((line) => !line.question) : []
  if (rest.length === 0) return null
  return <div aria-label={t('order.note')} className={styles.note} role="note">{rest.map((line) => <Labelled key={`${line.label}:${line.text}`} line={line} />)}</div>
}
