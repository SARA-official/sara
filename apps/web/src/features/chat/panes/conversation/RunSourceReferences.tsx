'use client'

import { useLocale, useTranslations } from 'next-intl'
import { readableSourceTitle, sourceReferenceKind } from '@sara/contracts'
import type { ChatRunDetails } from '@/lib/api/chat-run-details'
import styles from './WorkTimeline.module.css'

type SourceRead = ChatRunDetails['sources']['reads'][number]
type SourceGroup = 'mail' | 'document' | 'person' | 'chat' | 'task' | 'note' | 'event' | 'company' | 'other'
function group(kind: string): SourceGroup {
  if (['email', 'email_message', 'email_thread'].includes(kind)) return 'mail'
  if (['asset', 'asset_version', 'file', 'document', 'pdf', 'email_attachment'].includes(kind)) return 'document'
  if (['person', 'contact'].includes(kind)) return 'person'
  if (['chat', 'chat_thread', 'chat_message'].includes(kind)) return 'chat'
  if (kind === 'task' || kind === 'note') return kind
  if (['event', 'calendar_event'].includes(kind)) return 'event'
  if (['company', 'organization'].includes(kind)) return 'company'
  return 'other'
}

/** Owner disclosure: refs remain identity in transport, while every rendered label is readable. */
export function RunSourceReferences({ source }: { source: SourceRead }) {
  const t = useTranslations('chat.runDetails')
  const language = useLocale() === 'en' ? 'en' : 'de'
  if (source.history === 'access_withheld') return <p>{t('accessWithheld')}</p>
  if (source.source_refs === null) return <p>{t('unknown')}</p>
  const refs = [...new Set(source.source_refs.filter(ref => ref.trim()))]
  if (!refs.length) return <p>{t('noRefs')}</p>
  const labels = new Map((source.display_sources ?? []).map(item => [item.ref, item]))
  const counts = new Map<SourceGroup, number>()
  const rows = refs.map(ref => {
    const kind = sourceReferenceKind({ ref })
    const category = group(kind)
    counts.set(category, (counts.get(category) ?? 0) + 1)
    const label = labels.get(ref)
    return { ref, title: label?.availability === 'unavailable'
      ? t('sourceUnavailable', { kind: readableSourceTitle(null, kind, language) })
      : label?.availability === 'untitled'
        ? t('sourceUntitled', { kind: readableSourceTitle(null, kind, language) })
        : readableSourceTitle(label?.title, kind, language) }
  })
  return (
    <details className={styles.sourceReferences} data-run-source-references="true">
      <summary className={styles.sourceReferencesSummary}>
        {[...counts].map(([kind, count]) => t(`referenceCount.${kind}`, { count })).join(' · ')}
      </summary>
      <ul className={styles.sourceReferenceList}>
        {rows.map(row => <li key={row.ref}>{row.title}</li>)}
      </ul>
    </details>
  )
}
