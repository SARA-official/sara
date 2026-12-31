'use client'

import { useFormatter, useTranslations } from 'next-intl'
import { Alert, Button } from '@/design-system'
import type { ContactsV2Detail } from '@/lib/api/contacts'
import { useContactsV2Detail, type ContactsAuthIdentity } from '@/lib/queries/contacts'
import styles from './contacts.module.css'

const DATE = { dateStyle: 'medium' } as const

/**
 * Shown on the contact an old link was redirected to: which contact was merged into this one, and
 * when. Both come from Core's read of the merged-away record, and only when its redirect really
 * ends here — a hand-edited address never produces the sentence.
 */
export function MergedIntoNotice({
  fromId,
  currentId,
  identity,
  onDismiss,
}: {
  fromId: string
  currentId: string
  identity: ContactsAuthIdentity | null
  onDismiss: () => void
}) {
  const t = useTranslations('crm.contactsV2.detail3.merged')
  const format = useFormatter()
  const { probe, read } = useContactsV2Detail(identity, fromId)
  const source = (read.data ?? probe.data)?.data
  const merged = source?.merged_into
  if (!source || !merged || merged.id.toLowerCase() !== currentId.toLowerCase()) return null
  return (
    <Alert density="compact" role="status">
      <div className={styles.noticeRow}>
        <span>
          {t('redirected', {
            name: source.display_name,
            date: format.dateTime(new Date(merged.merged_at), DATE),
          })}
        </span>
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          {t('dismiss')}
        </Button>
      </div>
    </Alert>
  )
}

/**
 * On a merged-away record itself: while the redirect is under way, and — when the contact it was
 * merged into no longer exists — the only thing left to say, with no redirect.
 */
export function MergedAwayNotice({ detail }: { detail: ContactsV2Detail }) {
  const t = useTranslations('crm.contactsV2.detail3.merged')
  const format = useFormatter()
  const merged = detail.merged_into
  if (!merged) return null
  const date = format.dateTime(new Date(merged.merged_at), DATE)
  return (
    <Alert density="compact" role={merged.state === 'missing' ? 'note' : 'status'}>
      <span>
        {merged.state === 'missing'
          ? t('targetMissing', { name: detail.display_name, date })
          : t('redirecting', { name: detail.display_name, date })}
      </span>
    </Alert>
  )
}
