'use client'

import { useFormatter, useTranslations } from 'next-intl'
import { Button } from '@/design-system'
import type { OutboundDraft } from '@/lib/api/outbound'
import styles from './composer.module.css'

interface Props {
  drafts: OutboundDraft[]
  /** Core's exact count of open drafts in this scope. */
  total: number
  onResume: (draft: OutboundDraft) => void
  onShowMore?: () => void
}

/** Saved drafts for this contact, newest first, so a reload or a closed dialog loses nothing. */
export function ComposerDraftList({ drafts, total, onResume, onShowMore }: Props) {
  const t = useTranslations('crm.contactsV2.compose.drafts')
  const format = useFormatter()
  if (total === 0) return null
  return (
    <section className={styles.draftList} aria-label={t('title')}>
      <p className={styles.hint}>
        {drafts.length < total
          ? t('countPartial', { shown: drafts.length, total })
          : t('count', { total })}
      </p>
      <ul>
        {drafts.map((draft) => (
          <li key={draft.id}>
            <span>
              <strong>{draft.subject.trim() || t('noSubject')}</strong>
              {draft.to_addrs.length
                ? ` · ${draft.to_addrs.map((item) => item.email).join(', ')}`
                : ''}
              {' · '}
              {t('saved', {
                time: format.dateTime(new Date(draft.updated_at), {
                  dateStyle: 'short',
                  timeStyle: 'short',
                }),
              })}
            </span>
            <Button type="button" variant="ghost" size="sm" onClick={() => onResume(draft)}>
              {t('resume')}
            </Button>
          </li>
        ))}
      </ul>
      {drafts.length < total && onShowMore ? (
        <Button type="button" variant="ghost" size="sm" onClick={onShowMore}>
          {t('showMore')}
        </Button>
      ) : null}
    </section>
  )
}
