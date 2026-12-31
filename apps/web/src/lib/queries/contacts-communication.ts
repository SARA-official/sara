'use client'

import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import type { ContactsV2CommunicationQuery, ContactsV2DetailRead } from '@/lib/api/contacts'
import {
  getContactCommunicationMetrics,
  getContactCommunicationPage,
  type CommunicationFilters,
  type ContactCommunicationPage,
} from '@/lib/api/contacts-communication'
import { getContactChannels } from '@/lib/api/contacts-relations'
import {
  ContactsScopeChangedError,
  contactsV2Keys,
  type ContactsAuthIdentity,
} from '@/lib/queries/contacts'

function assertIdentity(
  scope: { tenant_id: string; principal_id: string },
  identity: ContactsAuthIdentity
) {
  if (
    scope.principal_id !== identity.userId ||
    (identity.activeTenantId && scope.tenant_id !== identity.activeTenantId)
  ) {
    throw new ContactsScopeChangedError('Contacts scope changed; refresh the workspace.')
  }
}

function scopeKey(read: Pick<ContactCommunicationPage, 'scope'>) {
  return {
    tenantId: read.scope.tenant_id,
    userId: read.scope.principal_id,
    workspaceId: read.scope.workspace_id ?? null,
    permissionRevision: read.scope.permission_revision,
    mailboxScope: [...read.scope.account_ids].sort(),
  }
}

function normalizeFilters<T extends CommunicationFilters>(filters: T): T {
  return {
    ...filters,
    account_ids: [...(filters.account_ids ?? [])].sort(),
    address_ids: [...(filters.address_ids ?? [])].sort(),
  }
}

/**
 * One collection of the Communication tab: a probe fixes the permission scope, then each filter
 * set owns its own cursor chain. The rows carry Core's reply context and drilldown link.
 */
export function useContactCommunicationList(
  identity: ContactsAuthIdentity | null,
  id: string,
  query: ContactsV2CommunicationQuery,
  enabled = true
) {
  const normalized = { ...normalizeFilters(query), cursor: undefined }
  const probe = useQuery({
    queryKey: [
      'contacts-v2-communication-list-probe',
      identity?.userId,
      identity?.activeTenantId,
      id,
      normalized,
    ],
    queryFn: async ({ signal }) => {
      const result = await getContactCommunicationPage(id, normalized, { signal })
      assertIdentity(result.scope, identity!)
      return result
    },
    enabled: Boolean(enabled && identity && id),
    gcTime: 0,
    retry: false,
  })
  const read = useInfiniteQuery({
    // Under the contacts scope key, so contact invalidations reach it; `replies` keeps it apart
    // from the overview's lighter read of the same collection.
    queryKey: probe.data
      ? ['contacts-v2', scopeKey(probe.data), 'communication', id, normalized, 'replies']
      : ['contacts-v2-communication-list-inactive', id, normalized],
    queryFn: async ({ signal, pageParam }) => {
      const result = await getContactCommunicationPage(
        id,
        { ...normalized, cursor: pageParam ?? undefined },
        { signal }
      )
      assertIdentity(result.scope, identity!)
      if (JSON.stringify(scopeKey(result)) !== JSON.stringify(scopeKey(probe.data!)))
        throw new ContactsScopeChangedError(
          'Contacts permission scope changed; refresh the workspace.'
        )
      return result
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last, all) => {
      if (!last.data?.page_info.has_more) return undefined
      if (all[0]?.data?.page_info.dataset_revision !== last.data.page_info.dataset_revision)
        return undefined
      return last.data.page_info.next_cursor ?? undefined
    },
    enabled: Boolean(enabled && identity && probe.data),
    retry: false,
    staleTime: 5_000,
  })
  return { probe, read }
}

/** The traffic card's metrics (split, reply latency) under exactly the lists' filters. */
export function useContactCommunicationMetrics(
  identity: ContactsAuthIdentity | null,
  id: string,
  filters: CommunicationFilters,
  enabled = true
) {
  const normalized = normalizeFilters(filters)
  return useQuery({
    queryKey: [
      'contacts-v2-communication-metrics',
      identity?.userId,
      identity?.activeTenantId,
      id,
      normalized,
    ],
    queryFn: async ({ signal }) => {
      const result = await getContactCommunicationMetrics(id, normalized, { signal })
      assertIdentity(result.scope, identity!)
      return result
    },
    enabled: Boolean(enabled && identity && id),
    staleTime: 5_000,
    retry: false,
  })
}

export interface CommunicationAddressChoice {
  id: string
  label: string
}

/**
 * Address filter choices: Communication accepts `contact_point` IDs, so a current email channel
 * becomes a choice once it carries a `point_id` (canonical links, and legacy values already in
 * the tenant's address registry). `unfilterable` counts the contact's current email addresses
 * that have none yet: they still count under "all addresses" but cannot be picked one by one.
 */
export function useCommunicationAddressOptions(
  read: ContactsV2DetailRead,
  id: string,
  enabled = true
) {
  const linked = new Set(
    (read.data?.channels ?? [])
      .filter((channel) => channel.type === 'email')
      .map((channel) => channel.normalized_value.toLowerCase())
  )
  return useQuery({
    // Same key and loader as the other channel readers of this contact, so one read serves all.
    queryKey: [...contactsV2Keys.scope(read), 'relations', 'channels', id, null] as const,
    queryFn: async ({ signal }) => {
      const channels = await getContactChannels(id, { signal })
      if (channels.contact_id.toLowerCase() !== id.toLowerCase())
        throw new ContactsScopeChangedError('Contact channel read returned another contact.')
      return channels
    },
    select: (channels) => {
      const seen = new Set<string>()
      const options: CommunicationAddressChoice[] = []
      const unfilterable = new Set<string>()
      for (const channel of channels.channels) {
        if (channel.type !== 'email' || channel.valid_to !== null) continue
        const value = channel.value_norm.toLowerCase()
        if (!linked.has(value)) continue
        if (!channel.point_id) {
          unfilterable.add(value)
          continue
        }
        if (seen.has(channel.point_id)) continue
        seen.add(channel.point_id)
        options.push({
          id: channel.point_id,
          label: channel.label ? `${channel.value_raw} (${channel.label})` : channel.value_raw,
        })
      }
      // An address offered through another channel row is filterable after all.
      const offered = new Set(
        channels.channels
          .filter((channel) => channel.type === 'email' && channel.point_id && !channel.valid_to)
          .map((channel) => channel.value_norm.toLowerCase())
      )
      return {
        options,
        unfilterable: [...unfilterable].filter((value) => !offered.has(value)).length,
        quality: channels.quality,
      }
    },
    enabled: Boolean(enabled && id),
    staleTime: 30_000,
    retry: false,
  })
}
