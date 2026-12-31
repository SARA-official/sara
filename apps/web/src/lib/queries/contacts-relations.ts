'use client'

import { useInfiniteQuery, useQueries, useQuery, type QueryClient } from '@tanstack/react-query'
import type { ContactsV2CommunicationQuery, ContactsV2DetailRead } from '@/lib/api/contacts'
import {
  getContactCommunicationCount,
  type ContactCommunicationCountRead,
  type ContactCommunicationDirection,
  getContactDocuments,
  getContactHistory,
  getContactRelationships,
  getContactWork,
  getMailboxAccounts,
  type ContactDocumentScope,
  type ContactRelationshipsPage,
  type ContactWorkSource,
} from '@/lib/api/contacts-relations'
import {
  ContactsScopeChangedError,
  contactsV2Keys,
  invalidateContactsV2,
  type ContactsAuthIdentity,
} from '@/lib/queries/contacts'

/**
 * The identity read reports `permission_revision: "unversioned"` while the relation reads version
 * their own scope, so only tenant and principal are comparable with the detail read. The relation
 * revision is instead held constant along one cursor chain (see `sameRevision`).
 */
function assertDetailScope(
  scope: { tenant_id: string; principal_id: string },
  read: ContactsV2DetailRead
): void {
  if (scope.tenant_id !== read.scope.tenant_id || scope.principal_id !== read.scope.principal_id) {
    throw new ContactsScopeChangedError('Contacts scope changed; refresh the workspace.')
  }
}

/** A continuation is followed only while Core reports the revision the chain started with. */
export function sameRevision<T extends { scope: { permission_revision: string } }>(
  pages: readonly T[]
): T[] {
  const revision = pages[0]?.scope.permission_revision
  return pages.filter((page) => page.scope.permission_revision === revision)
}

function relationKey(read: ContactsV2DetailRead, kind: string, id: string, params?: unknown) {
  return [...contactsV2Keys.scope(read), 'relations', kind, id, params ?? null] as const
}

export type ContactRelationshipsLoader = typeof getContactRelationships

/** Core owns relation order and totals; the chain stops if the relation revision changes. */
export function useContactRelationships(
  read: ContactsV2DetailRead,
  id: string,
  enabled = true,
  loadPage: ContactRelationshipsLoader = getContactRelationships
) {
  return useInfiniteQuery({
    queryKey: relationKey(read, 'relationships', id),
    queryFn: async ({ signal, pageParam }): Promise<ContactRelationshipsPage> => {
      const page = await loadPage(
        id,
        { limit: 30, ...(pageParam ? { cursor: pageParam } : {}) },
        { signal }
      )
      assertDetailScope(page.scope, read)
      return page
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last, all) =>
      last.next_cursor && sameRevision(all).length === all.length ? last.next_cursor : undefined,
    enabled: Boolean(enabled && id),
    staleTime: 5_000,
    retry: false,
  })
}

export function useContactDocuments(
  read: ContactsV2DetailRead,
  id: string,
  scope: ContactDocumentScope,
  enabled = true
) {
  return useInfiniteQuery({
    queryKey: relationKey(read, 'documents', id, { scope }),
    queryFn: async ({ signal, pageParam }) => {
      const page = await getContactDocuments(
        id,
        { scope, limit: 25, ...(pageParam ? { cursor: pageParam } : {}) },
        { signal }
      )
      assertDetailScope(page.scope, read)
      return page
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last, all) =>
      last.next_cursor && sameRevision(all).length === all.length ? last.next_cursor : undefined,
    enabled: Boolean(enabled && id),
    staleTime: 5_000,
    retry: false,
  })
}

/** Work pages are offset-based in Core; each source keeps its own chain. */
export function useContactWork(
  read: ContactsV2DetailRead,
  id: string,
  source: ContactWorkSource,
  enabled = true
) {
  return useInfiniteQuery({
    queryKey: relationKey(read, 'work', id, { source }),
    queryFn: ({ signal, pageParam }) =>
      getContactWork(id, { source, limit: 25, offset: pageParam }, { signal }),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_offset ?? undefined,
    enabled: Boolean(enabled && id),
    staleTime: 5_000,
    retry: false,
  })
}

export function useContactHistory(read: ContactsV2DetailRead, id: string, enabled = true) {
  return useInfiniteQuery({
    queryKey: relationKey(read, 'history', id),
    queryFn: async ({ signal, pageParam }) => {
      const page = await getContactHistory(
        id,
        { limit: 30, ...(pageParam ? { cursor: pageParam } : {}) },
        { signal }
      )
      assertDetailScope(page.scope, read)
      return page
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last, all) =>
      last.next_cursor && sameRevision(all).length === all.length ? last.next_cursor : undefined,
    enabled: Boolean(enabled && id),
    staleTime: 5_000,
    retry: false,
  })
}

/** Provider account labels for the signed-in user; Core still decides which IDs are selectable. */
export function useMailboxAccountLabels(identity: ContactsAuthIdentity | null, enabled = true) {
  return useQuery({
    queryKey: ['contacts-v2', 'mailbox-labels', identity?.userId, identity?.activeTenantId],
    queryFn: ({ signal }) => getMailboxAccounts({ signal }),
    enabled: Boolean(enabled && identity),
    staleTime: 5 * 60_000,
    retry: false,
  })
}

/** Every figure of the communication tab: a collection count, or the messages in one direction. */
export const COMMUNICATION_COUNT_KEYS = [
  'messages',
  'inbound',
  'outbound',
  'threads',
  'workstreams',
  'cohorts',
  'connections',
] as const
export type CommunicationCountKey = (typeof COMMUNICATION_COUNT_KEYS)[number]
export type CommunicationCountFilters = Pick<
  ContactsV2CommunicationQuery,
  'account_ids' | 'address_ids' | 'from_date' | 'to_date' | 'time_zone'
>

/**
 * Core's count for each collection under exactly the filters the lists use (mailboxes, contact
 * addresses, local dates with their time zone). Nothing is summed or derived here.
 */
export function useContactCommunicationCounts(
  identity: ContactsAuthIdentity | null,
  id: string,
  filters: CommunicationCountFilters,
  enabled = true
) {
  const normalized = {
    ...filters,
    account_ids: [...(filters.account_ids ?? [])].sort(),
    address_ids: [...(filters.address_ids ?? [])].sort(),
  }
  const results = useQueries({
    queries: COMMUNICATION_COUNT_KEYS.map((key) => {
      const direction: ContactCommunicationDirection | undefined =
        key === 'inbound' || key === 'outbound' ? key : undefined
      const section = key === 'inbound' || key === 'outbound' ? 'messages' : key
      return {
        queryKey: [
          'contacts-v2-communication-count',
          identity?.userId,
          identity?.activeTenantId,
          id,
          key,
          normalized,
        ],
        queryFn: async ({ signal }: { signal: AbortSignal }) => {
          const read: ContactCommunicationCountRead = await getContactCommunicationCount(
            id,
            {
              ...normalized,
              section,
              perspective: 'personal',
              ...(direction ? { direction } : {}),
            },
            { signal }
          )
          if (
            read.scope.principal_id !== identity?.userId ||
            (identity.activeTenantId && read.scope.tenant_id !== identity.activeTenantId)
          )
            throw new ContactsScopeChangedError('Contacts scope changed; refresh the workspace.')
          return read
        },
        enabled: Boolean(enabled && identity && id),
        staleTime: 5_000,
        retry: false,
      }
    }),
  })
  return Object.fromEntries(
    COMMUNICATION_COUNT_KEYS.map((key, index) => [key, results[index]!])
  ) as Record<CommunicationCountKey, (typeof results)[number]>
}

/**
 * After a relationship write (no optimistic update): every relationship read in this scope — a
 * contact relation shows on both contacts — and the reads that show a contact's companies and hats
 * (detail head, list, facets, overview).
 */
export async function invalidateContactRelationships(
  client: QueryClient,
  read: ContactsV2DetailRead,
  contactIds: readonly string[]
): Promise<void> {
  await Promise.all([
    client.invalidateQueries({
      queryKey: [...contactsV2Keys.scope(read), 'relations', 'relationships'],
    }),
    invalidateContactsV2(client, read, 'filing', contactIds),
  ])
}

/** Refresh existing contact and both history placements after canonical per-field Undo. */
export function invalidateContactEnrichment(
  client: QueryClient,
  scope: { tenant_id: string; principal_id: string },
  contactId: string
): Promise<void> {
  return client.invalidateQueries({
    predicate: ({ queryKey: key }) => {
      if (key[0] === 'contact-audit-history') {
        return key[1] === scope.tenant_id && key[2] === scope.principal_id && key[3] === contactId
      }
      if (key[0] !== 'contacts-v2' || !key[1] || typeof key[1] !== 'object') return false
      const owner = key[1] as { tenantId?: unknown; userId?: unknown }
      if (owner.tenantId !== scope.tenant_id || owner.userId !== scope.principal_id) return false
      return ((key[2] === 'detail' || key[2] === 'overview') && key[3] === contactId) ||
        (key[2] === 'relations' && key[4] === contactId) ||
        key[2] === 'list' || key[2] === 'facets'
    },
  })
}
