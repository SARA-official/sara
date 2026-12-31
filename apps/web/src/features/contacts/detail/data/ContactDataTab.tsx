'use client'

import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import { getActiveWorkspaceId } from '@/lib/active-workspace'
import { useAuth } from '@/lib/supabase/auth-context'
import { contactTabHref } from '../../model/url-state'
import { ContactHistory } from '../../screens/ContactHistory'
import { ContactActivity } from './ContactActivity'
import { ContactData } from './ContactData'
import { ContactDocuments } from './ContactDocuments'
import { ContactProvenance } from './ContactProvenance'
import { ContactWork } from './ContactWork'
import { StateNotice } from '@/design-system'
import styles from '../detail.module.css'

interface Props {
  read: ContactsV2DetailRead
  /** Opens the one contact editor (a sheet owned by the screen); absent without write access. */
  onEdit?: () => void
  /** Opens the avatar editor sheet owned by the screen; absent without write access. */
  onChangePicture?: () => void
  /** Something on the contact changed on the server; the screen rereads the detail. */
  onChanged: () => void
  dossierHref: string
}

/**
 * The Data tab: every field, document and origin of the contact. Fields come from the identity
 * read; documents, work, activity and history from their own Core reads, each paged with its own
 * count. Linked records moved to the Relationships tab, where the plan puts them (REL-13).
 */
export function ContactDataTab({ read, onEdit, onChangePicture, onChanged, dossierHref }: Props) {
  const searchParams = useSearchParams()
  const { user } = useAuth()
  // The same identity the screen and head use, so the personal favourite shares their cache.
  const identity = user?.id
    ? { userId: user.id, activeTenantId: getActiveWorkspaceId(user.id) }
    : null
  const t = useTranslations('crm.contactsV2.detail3.data')
  const detail = read.data
  if (!detail) return null
  if (!detail.capability.read)
    return (
      <>
        <StateNotice kind="forbidden" message={t('unavailable')} />
        <ContactHistory contactId={detail.id} dossierHref={dossierHref} />
      </>
    )
  const relationshipsHref = contactTabHref(
    detail.id,
    'relationships',
    new URLSearchParams(searchParams.toString())
  )
  return (
    <div className={styles.grid} data-testid="contact-data">
      <div className={styles.column}>
        <ContactData
          read={read}
          onEdit={onEdit}
          onChangePicture={onChangePicture}
          identity={identity}
          relationshipsHref={relationshipsHref}
          onChanged={onChanged}
        />
        <ContactWork read={read} />
        <ContactActivity read={read} />
      </div>
      <div className={styles.column}>
        <ContactDocuments read={read} />
        <ContactProvenance read={read} />
        <ContactHistory contactId={detail.id} dossierHref={dossierHref} />
      </div>
    </div>
  )
}
