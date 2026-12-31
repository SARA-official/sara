/**
 * The contact's channels and postal addresses: the canonical read that says what Core will accept
 * for each row, and the writes that go to the one channel writer in Core
 * (`apps/core/src/services/contacts/channels/writer.ts`).
 *
 * Core owns normalization, the primary rule, history and provenance; this client only sends what
 * the form collected and keeps Core's code (`already_linked`, `CONTACT_IN_TRASH`, `stale`, …) so a
 * form can say what happened and keep its draft. Nothing here is optimistic: a write is followed
 * by a refetch of the reads it touched.
 */

import {
  ContactsChannelReadSchema,
  ContactsChannelWriteResultSchema,
  type ContactsChannelRead,
  type ContactsChannelWriteResult,
} from '@sara/contracts'
import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { runWithRequestDeadline, type RequestDeadlineOptions } from './request-deadline'
import { ContactsV2HttpError } from './contacts'

export type ContactChannelRow = ContactsChannelRead['channels'][number]
export type ContactAddressRow = ContactsChannelRead['postal_addresses'][number]
export type { ContactsChannelRead, ContactsChannelWriteResult }

const contactPath = (id: string, suffix: string) =>
  `/api/contacts/${encodeURIComponent(id)}/${suffix}`

/** `GET /api/contacts/:id/channels` — canonical rows, legacy-bridge rows and their actions. */
export function getContactChannelDetail(
  id: string,
  options: RequestDeadlineOptions = {}
): Promise<ContactsChannelRead> {
  return runWithRequestDeadline(
    { ...options, timeoutMessage: 'Loading the contact’s channels timed out. Try again.' },
    async ({ signal, guard }) => {
      const headers = new Headers(await guard(getAuthHeaders()))
      headers.set('X-Contacts-Contract', 'sara.contacts.v2')
      const response = await fetch(`${getApiBaseUrl()}${contactPath(id, 'channels')}`, {
        headers,
        signal,
        cache: 'no-store',
      })
      if (!response.ok) throw new ContactsV2HttpError(response.status)
      return ContactsChannelReadSchema.parse(await guard(response.json()))
    }
  )
}

/** A refused channel write, with Core's own code and what it is about. */
export class ContactChannelWriteError extends Error {
  constructor(
    readonly status: number,
    /** Core's code, or `network` / `http_<status>` when Core did not name one. */
    readonly code: string,
    message: string,
    /** The contact a lifecycle refusal is about (this one, or the one that owns the address). */
    readonly contactId: string | null = null,
    /** The channel or address a conflict is about. */
    readonly channelId: string | null = null,
    /** Why an undo was refused: `not_hand_added`, `shared_value`, `schema_pending`. */
    readonly reason: string | null = null
  ) {
    super(message)
    this.name = 'ContactChannelWriteError'
  }
}

async function channelWrite(
  method: 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown
): Promise<ContactsChannelWriteResult> {
  const headers = new Headers(await getAuthHeaders())
  if (body === undefined) headers.delete('Content-Type')
  else headers.set('Content-Type', 'application/json')
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}${path}`, {
      method,
      headers,
      cache: 'no-store',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch (cause) {
    throw new ContactChannelWriteError(
      0,
      'network',
      cause instanceof Error ? cause.message : 'Network error'
    )
  }
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const error =
      payload && typeof payload === 'object' && 'error' in payload
        ? ((payload as { error: unknown }).error as Record<string, unknown> | null)
        : null
    const detail = error && typeof error === 'object' ? error : {}
    throw new ContactChannelWriteError(
      response.status,
      typeof detail.code === 'string' ? detail.code : `http_${response.status}`,
      typeof detail.message === 'string' ? detail.message : response.statusText,
      typeof detail.contact_id === 'string' ? detail.contact_id : null,
      typeof detail.channel_id === 'string' ? detail.channel_id : null,
      typeof detail.reason === 'string' ? detail.reason : null
    )
  }
  return ContactsChannelWriteResultSchema.parse(payload)
}

export interface ChannelAddBody {
  type: 'email' | 'phone' | 'url'
  value_raw: string
  label?: string | null
  primary?: boolean
  verified?: boolean | null
  confirm_deleted_address?: boolean
  expected_version: number
}
export interface ChannelUpdateBody {
  label?: string | null
  primary?: true
  verified?: boolean | null
  expected_version: number
}
export interface AddressBody {
  value_raw?: string
  line_1?: string | null
  line_2?: string | null
  locality?: string | null
  region?: string | null
  postal_code?: string | null
  country_code?: string | null
  label?: string | null
  primary?: boolean
  expected_version: number
}

export function addContactChannel(contactId: string, body: ChannelAddBody) {
  return channelWrite('POST', contactPath(contactId, 'channels'), body)
}
export function updateContactChannel(
  contactId: string,
  channelId: string,
  body: ChannelUpdateBody
) {
  return channelWrite('PATCH', contactPath(contactId, `channels/${channelId}`), body)
}
export function endContactChannel(contactId: string, channelId: string, expectedVersion: number) {
  return channelWrite('POST', contactPath(contactId, `channels/${channelId}/end`), {
    expected_version: expectedVersion,
  })
}
export function undoContactChannel(contactId: string, channelId: string, expectedVersion: number) {
  return channelWrite(
    'DELETE',
    `${contactPath(contactId, `channels/${channelId}`)}?expected_version=${expectedVersion}`
  )
}
export function addContactAddress(contactId: string, body: AddressBody) {
  return channelWrite('POST', contactPath(contactId, 'postal-addresses'), body)
}
export function updateContactAddress(contactId: string, addressId: string, body: AddressBody) {
  return channelWrite('PATCH', contactPath(contactId, `postal-addresses/${addressId}`), body)
}
export function endContactAddress(contactId: string, addressId: string, expectedVersion: number) {
  return channelWrite('POST', contactPath(contactId, `postal-addresses/${addressId}/end`), {
    expected_version: expectedVersion,
  })
}
export function undoContactAddress(contactId: string, addressId: string, expectedVersion: number) {
  return channelWrite(
    'DELETE',
    `${contactPath(contactId, `postal-addresses/${addressId}`)}?expected_version=${expectedVersion}`
  )
}
