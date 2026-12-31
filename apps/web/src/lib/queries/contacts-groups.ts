'use client'

import { useQuery, type QueryClient } from '@tanstack/react-query'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import {
  getContactGroups,
  getGroupsOfContact,
  type ContactsContactGroups,
  type ContactsGroupList,
} from '@/lib/api/contacts-groups'
import { contactsV2Keys, invalidateContactsV2 } from '@/lib/queries/contacts'

/**
 * Reads for maintained contact groups. Core pages every list and carries the exact total; the
 * hooks never merge pages behind the UI's back, so what is counted is what is shown.
 */

export type ContactGroupsLoader = typeof getContactGroups
export type GroupsOfContactLoader = typeof getGroupsOfContact

function groupKey(read: ContactsV2DetailRead, kind: string, id: string, params?: unknown) {
  return [...contactsV2Keys.scope(read), 'groups', kind, id, params ?? null] as const
}

/** The groups this contact is in. One page at a time, with Core's exact total. */
export function useGroupsOfContact(
  read: ContactsV2DetailRead,
  contactId: string,
  page: number,
  enabled = true,
  load: GroupsOfContactLoader = getGroupsOfContact
) {
  return useQuery<ContactsContactGroups>({
    queryKey: groupKey(read, 'of-contact', contactId, { page }),
    queryFn: ({ signal }) => load(contactId, { page, pageSize: 25 }, { signal }),
    enabled: Boolean(enabled && contactId),
    staleTime: 5_000,
    retry: false,
  })
}

/** The tenant's group catalogue, for picking one to add a contact to and for maintaining it. */
export function useContactGroupCatalogue(
  read: ContactsV2DetailRead,
  query: { search?: string; page?: number; includeArchived?: boolean },
  enabled = true,
  load: ContactGroupsLoader = getContactGroups
) {
  const params = {
    search: query.search?.trim() || undefined,
    page: query.page ?? 1,
    includeArchived: Boolean(query.includeArchived),
  }
  return useQuery<ContactsGroupList>({
    queryKey: groupKey(read, 'catalogue', 'tenant', params),
    queryFn: ({ signal }) => load(params, { signal }),
    enabled,
    staleTime: 5_000,
    retry: false,
  })
}

/**
 * After a group write (nothing optimistic): the catalogue, this contact's groups, and the list
 * reads whose group facet and filter counts move with it.
 */
export async function invalidateContactGroups(
  client: QueryClient,
  read: ContactsV2DetailRead,
  contactIds: readonly string[] = []
): Promise<void> {
  await Promise.all([
    client.invalidateQueries({ queryKey: [...contactsV2Keys.scope(read), 'groups'] }),
    invalidateContactsV2(client, read, 'filing', contactIds),
  ])
}
