import type { ContactsV2Detail } from '@/lib/api/contacts'
import {
  ContactChannelWriteError,
  type ContactAddressRow,
  type ContactChannelRow,
  type ContactsChannelRead,
} from '@/lib/api/contacts-channels'

export type ChannelAction = 'edit' | 'primary' | 'end' | 'undo'
export type DetailChannel = ContactsV2Detail['channels'][number]

/**
 * The canonical row behind a value the detail read shows. Both reads name the same rows: a
 * canonical channel by its link id, a value only the contact record carries by the identifier
 * both derive from it. URLs normalize differently on the two sides, so the raw value decides
 * when the identifier does not match.
 */
export function matchChannel(
  channels: ContactsChannelRead | undefined,
  channel: DetailChannel
): ContactChannelRow | null {
  if (!channels) return null
  const current = channels.channels.filter((row) => row.valid_to === null)
  return (
    current.find((row) => row.id === channel.id) ??
    current.find(
      (row) => row.type === channel.type && row.value_raw.trim() === channel.value.trim()
    ) ??
    null
  )
}

export function matchAddress(
  channels: ContactsChannelRead | undefined,
  value: string
): ContactAddressRow | null {
  if (!channels) return null
  return (
    channels.postal_addresses.find(
      (row) => row.valid_to === null && row.value_raw.trim() === value.trim()
    ) ?? null
  )
}

/** Values that ended: kept as history, shown on demand, never silently dropped. */
export function endedChannels(channels: ContactsChannelRead | undefined) {
  return {
    channels: (channels?.channels ?? []).filter((row) => row.valid_to !== null),
    addresses: (channels?.postal_addresses ?? []).filter((row) => row.valid_to !== null),
  }
}

/** What the form says after a refused write, and whether reloading the reads is the next step. */
export interface ChannelFailure {
  /** A key under `crm.contactsV2.detail3.data.channels.errors`. */
  key: string
  reload: boolean
  /** The contact a lifecycle refusal points at, when it is not this one. */
  contactId: string | null
  /** The address belonged to a contact deleted for good; the user may confirm using it again. */
  canConfirm: boolean
}

const CODE_KEYS: Record<string, string> = {
  forbidden: 'forbidden',
  invalid_request: 'invalidRequest',
  invalid_value: 'invalidValue',
  already_linked: 'alreadyLinked',
  contact_merged: 'contactMerged',
  channel_ended: 'channelEnded',
  channel_not_found: 'gone',
  not_found: 'gone',
  stale: 'stale',
  network: 'network',
  unauthorized: 'unauthorized',
}

export function describeChannelFailure(error: unknown, contactId: string): ChannelFailure {
  if (!(error instanceof ContactChannelWriteError))
    return { key: 'failed', reload: false, contactId: null, canConfirm: false }
  const foreign = error.contactId && error.contactId !== contactId ? error.contactId : null
  if (error.code === 'CONTACT_IN_TRASH')
    return {
      key: foreign ? 'addressInTrash' : 'contactInTrash',
      reload: !foreign,
      contactId: foreign,
      canConfirm: false,
    }
  if (error.code === 'ADDRESS_SUPPRESSED')
    return { key: 'addressSuppressed', reload: false, contactId: null, canConfirm: true }
  if (error.code === 'undo_not_allowed')
    return {
      key: `undo.${error.reason ?? 'not_hand_added'}`,
      reload: error.reason === 'not_hand_added',
      contactId: null,
      canConfirm: false,
    }
  const key = CODE_KEYS[error.code]
  return {
    key: key ?? 'failed',
    reload: key === 'stale' || key === 'gone' || key === 'channelEnded' || key === 'contactMerged',
    contactId: null,
    canConfirm: false,
  }
}

/** A label as it is sent: blank clears it. */
export function labelValue(text: string): string | null {
  return text.trim() ? text.trim() : null
}

/** The address parts a form collected, `null` where the user cleared a part. */
export function addressBody(form: {
  line_1: string
  line_2: string
  postal_code: string
  locality: string
  region: string
  country_code: string
  label: string
}) {
  return {
    line_1: labelValue(form.line_1),
    line_2: labelValue(form.line_2),
    postal_code: labelValue(form.postal_code),
    locality: labelValue(form.locality),
    region: labelValue(form.region),
    country_code: labelValue(form.country_code),
    label: labelValue(form.label),
  }
}

/** Whether the form still holds what the row holds; a save with nothing changed is not offered. */
export function addressChanged(
  row: Pick<
    ContactAddressRow,
    'line_1' | 'line_2' | 'postal_code' | 'locality' | 'region' | 'country_code' | 'label'
  >,
  body: ReturnType<typeof addressBody>
): boolean {
  return (
    ['line_1', 'line_2', 'postal_code', 'locality', 'region', 'country_code', 'label'] as const
  ).some((key) => (row[key] ?? null) !== body[key])
}
