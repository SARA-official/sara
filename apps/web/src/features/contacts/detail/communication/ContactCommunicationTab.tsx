'use client'

import { useMemo } from 'react'
import { useTranslations } from 'next-intl'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import { useCommunicationAddressOptions } from '@/lib/queries/contacts-communication'
import { useMailboxAccountLabels } from '@/lib/queries/contacts-relations'
import { ContactCommunication } from './ContactCommunication'

/** Filter choices come from Core reads: `contact_point` IDs for addresses, provider labels for mailboxes. */
export function ContactCommunicationTab({
  read,
  identity,
}: {
  read: ContactsV2DetailRead
  identity: Parameters<typeof ContactCommunication>[0]['identity']
}) {
  const t = useTranslations('crm.contactsV2.relations2')
  const id = read.data?.id ?? ''
  const addresses = useCommunicationAddressOptions(read, id)
  const mailboxes = useMailboxAccountLabels(identity)
  const accounts = useMemo(
    () =>
      (mailboxes.data ?? []).map((account) => ({
        id: account.id,
        label:
          account.email && account.label && account.label !== account.email
            ? `${account.label} (${account.email})`
            : account.email || account.label || account.provider,
      })),
    [mailboxes.data]
  )
  // "Not canonical" is only true while this contact still has current email addresses without a
  // `contact_point` (see `useCommunicationAddressOptions`); it names how many. A contact with no
  // linked email at all is a different state, and one whose channel quality is not yet
  // `complete` is neither — asserting "no email" there would be a false negative.
  const hasEmailChannel = (read.data?.channels ?? []).some((channel) => channel.type === 'email')
  const channelQuality = read.data?.source_quality ?? read.coverage.quality
  const unfilterable = addresses.data?.unfilterable ?? 0
  const addressesNote = addresses.isPending
    ? t('comm.addressesLoading')
    : addresses.isError
      ? t('comm.addressesFailed')
      : addresses.data?.options.length
        ? undefined
        : !hasEmailChannel
          ? channelQuality === 'complete'
            ? t('comm.addressesNone')
            : t('comm.addressesUnknown')
          : unfilterable > 0
            ? t('comm.addressesNotRegistered', { count: unfilterable })
            : t('comm.addressesMismatch')
  const addressesAside =
    addresses.data?.options.length && unfilterable > 0
      ? t('comm.addressesSomeNotRegistered', { count: unfilterable })
      : undefined
  return (
    <ContactCommunication
      contactId={id}
      identity={identity}
      contactName={read.data?.display_name}
      emailOnRecord={hasEmailChannel ? 'yes' : channelQuality === 'complete' ? 'no' : 'unknown'}
      accounts={accounts}
      addresses={addresses.data?.options ?? []}
      addressesNote={addressesNote}
      addressesAside={addressesAside}
    />
  )
}
