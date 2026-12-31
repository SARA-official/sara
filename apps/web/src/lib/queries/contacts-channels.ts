'use client'

import { useQuery, type QueryClient } from '@tanstack/react-query'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import { getContactChannelDetail, type ContactsChannelRead } from '@/lib/api/contacts-channels'
import {
  ContactsScopeChangedError,
  contactsV2Keys,
  invalidateContactsV2,
} from '@/lib/queries/contacts'

/**
 * The canonical channel read of one contact, with the actions Core offers per row. Kept apart
 * from the communication address options (which read the same route but keep only what their
 * filter needs), so both can hold the shape they parse.
 */
export function channelKey(read: ContactsV2DetailRead, id: string) {
  return [...contactsV2Keys.scope(read), 'channels', id] as const
}

export function useContactChannels(read: ContactsV2DetailRead, id: string, enabled = true) {
  return useQuery({
    queryKey: channelKey(read, id),
    queryFn: async ({ signal }): Promise<ContactsChannelRead> => {
      const channels = await getContactChannelDetail(id, { signal })
      if (channels.contact_id.toLowerCase() !== id.toLowerCase())
        throw new ContactsScopeChangedError('Contact channel read returned another contact.')
      return channels
    },
    enabled: Boolean(enabled && id),
    staleTime: 5_000,
    retry: false,
  })
}

/**
 * After a channel or address write: the contact's own reads (detail, channels, communication,
 * overview) and the lists that show its primary address. Nothing is patched in place — every
 * surface reads Core again.
 */
export async function invalidateContactChannels(
  client: QueryClient,
  read: ContactsV2DetailRead,
  id: string
): Promise<void> {
  await Promise.all([
    invalidateContactsV2(client, read, 'identity', [id]),
    client.invalidateQueries({ queryKey: channelKey(read, id) }),
    // The communication filter and the relationship tab read the same route with their own key.
    client.invalidateQueries({
      queryKey: [...contactsV2Keys.scope(read), 'relations', 'channels', id],
    }),
    client.invalidateQueries({ queryKey: [...contactsV2Keys.scope(read), 'communication', id] }),
    client.invalidateQueries({ queryKey: contactsV2Keys.overview(read, id) }),
  ])
}
