'use client'

import { useId, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useQueryClient } from '@tanstack/react-query'
import { Alert } from '@/design-system'
import { restoreContactsV2, type ContactsV2DetailRead } from '@/lib/api/contacts'
import { invalidateContactsV2, type ContactsAuthIdentity } from '@/lib/queries/contacts'
import { toast } from '@/lib/toast'
import { ContactLifecycleActions } from '../../list/ContactLifecycleActions'
import { contactLifecycleFailureKey } from './lifecycle-model'
import styles from './lifecycle.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface Props {
  read: ContactsV2DetailRead
  identity: ContactsAuthIdentity | null
}

/**
 * A trashed contact replaces the header actions with this banner. Deadline, deleter, and the
 * restore capability come from the Core detail read; the device clock decides nothing.
 */
export function ContactTrashBanner({ read, identity }: Props) {
  const t = useTranslations('crm.contactsV2.lifecycle2')
  const queryClient = useQueryClient()
  const titleId = useId()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const detail = read.data
  if (!detail || detail.lifecycle.state !== 'trash') return null
  const { deleted_at: deletedAt, deleted_by: deletedBy, purge_at: purgeAt } = detail.lifecycle
  const canRestore = detail.capability.action_types.includes('restore')
  // A role that only reads is offered no action at all: the deadline is not why it can't restore.
  const readOnlyRole = detail.capability.reason_code === 'role_read_only'
  const deletedLabel = formatDisplayStamp(null, deletedAt, undefined, { style: STAMP.long, plain: true })
  const purgeLabel = formatDisplayStamp(null, purgeAt, undefined, { style: STAMP.long, plain: true })

  async function restore() {
    if (!detail || pending) return
    setPending(true)
    setError(null)
    try {
      await restoreContactsV2(detail.id, detail.record_version)
      await invalidateContactsV2(queryClient, read, 'lifecycle', [detail.id])
      toast.success({ title: t('restored', { name: detail.display_name }) })
    } catch (cause) {
      setError(t(contactLifecycleFailureKey(cause)))
    } finally {
      setPending(false)
    }
  }

  return (
    <Alert
      role="region"
      tone="warning"
      icon="status.warning"
      className={styles.banner}
      aria-labelledby={titleId}
    >
      <div className={styles.body}>
        <h2 id={titleId} className={styles.title}>
          {t('bannerTitle')}
        </h2>
        <p>
          {identity && deletedBy === identity.userId
            ? t('bannerDeletedByYou', { deletedAt: deletedLabel })
            : t('bannerDeleted', { deletedAt: deletedLabel })}
        </p>
        {readOnlyRole ? (
          <>
            <p>{t('bannerRoleReadOnly')}</p>
            <p>{t('bannerDeadline', { purgeAt: purgeLabel })}</p>
          </>
        ) : (
          <>
            <p>
              {canRestore
                ? t('bannerRestorable', { purgeAt: purgeLabel })
                : t('bannerExpired', { purgeAt: purgeLabel })}
            </p>
            <p className={styles.muted}>{t('bannerReadOnly')}</p>
          </>
        )}
        {error ? (
          <p role="alert" className={styles.error}>
            {error ?? ''}
          </p>
        ) : null}
        {readOnlyRole ? null : (
          <div className={styles.actions}>
            <ContactLifecycleActions
              lifecycle={{
                state: 'trash',
                canRestore,
                capability: detail.capability,
              }}
              showStatus={false}
              pending={pending}
              onRestore={() => void restore()}
              labels={{
                restore: pending ? t('restoring') : t('restore'),
                locked: t('restoreUnavailable'),
                group: t('actionsGroup'),
              }}
            />
          </div>
        )}
      </div>
    </Alert>
  )
}
