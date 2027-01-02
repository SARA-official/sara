'use client'

import { useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useQueryClient } from '@tanstack/react-query'
import {
  deleteContactsV2,
  getContactsV2Detail,
  restoreContactsV2,
  type ContactsV2DetailRead,
} from '@/lib/api/contacts'
import { invalidateContactsV2 } from '@/lib/queries/contacts'
import { toast } from '@/lib/toast'
import { DeleteContactDialog } from '../../editors/DeleteContactDialog'
import { contactLifecycleFailureKey } from './lifecycle-model'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface Props {
  read: ContactsV2DetailRead
  returnHref: string
  open: boolean
  onOpenChange: (open: boolean) => void
}

interface TrashedState {
  version: number | null
  purgeAt: string | null
  restorable: boolean
}

/**
 * Owns delete -> trash -> undo for the detail header. It stays mounted while the detail read
 * flips to `trash`, reads the purge deadline back from Core after the delete, and returns to the
 * list whenever the dialog closes on a trashed contact.
 */
export function ContactDeleteFlow({ read, returnHref, open, onOpenChange }: Props) {
  const t = useTranslations('crm.contactsV2.lifecycle2')
  const router = useRouter()
  const queryClient = useQueryClient()
  const [trashed, setTrashed] = useState<TrashedState | null>(null)
  // Event handlers created before an undo must still see that the contact is live again.
  const trashedRef = useRef(false)
  const detail = read.data
  if (!detail) return null
  const contact = detail

  async function remove() {
    await deleteContactsV2(contact.id, contact.record_version)
    trashedRef.current = true
    let next: TrashedState = { version: null, purgeAt: null, restorable: false }
    try {
      // Core sets the deadline on its own clock; read it back instead of computing it here.
      const after = await getContactsV2Detail(contact.id)
      if (after.data?.id === contact.id && after.data.lifecycle.state === 'trash') {
        next = {
          version: after.data.record_version,
          purgeAt: after.data.lifecycle.purge_at,
          restorable: after.data.capability.action_types.includes('restore'),
        }
      }
    } catch {
      // The delete itself committed. The trashed banner and Trash list still carry the deadline.
    }
    setTrashed(next)
    void invalidateContactsV2(queryClient, read, 'lifecycle', [contact.id])
  }

  async function undo() {
    if (trashed?.version == null) return
    await restoreContactsV2(contact.id, trashed.version)
    trashedRef.current = false
    setTrashed(null)
    await invalidateContactsV2(queryClient, read, 'lifecycle', [contact.id])
    toast.success({ title: t('restored', { name: contact.display_name }) })
  }

  function handleOpenChange(next: boolean) {
    onOpenChange(next)
    if (next || !trashedRef.current) return
    trashedRef.current = false
    setTrashed(null)
    router.push(returnHref)
  }

  const trashedNote = trashed?.purgeAt
    ? t('trashedUntil', {
        name: contact.display_name,
        purgeAt: formatDisplayStamp(null, trashed.purgeAt, undefined, { style: STAMP.long, plain: true }),
      })
    : t('trashedNoDeadline', { name: contact.display_name })

  return (
    <DeleteContactDialog
      contactName={contact.display_name}
      open={open}
      onOpenChange={handleOpenChange}
      onDelete={remove}
      onRestore={trashed?.restorable && trashed.version != null ? undo : undefined}
      trashedNote={trashedNote}
      describeError={(cause) => t(contactLifecycleFailureKey(cause))}
      copy={{
        title: (name) => t('deleteTitle', { name }),
        trashedTitle: (name) => t('trashedTitle', { name }),
        description: t('deleteDescription'),
        consequence: t('deleteConsequence'),
        trashed: (name) => t('trashedNoDeadline', { name }),
        confirm: t('confirm'),
        deleting: t('deleting'),
        undo: t('undo'),
        restoring: t('restoring'),
        cancel: t('cancel'),
        done: t('backToContacts'),
        close: t('close'),
        error: t('errorGeneric'),
      }}
    />
  )
}
