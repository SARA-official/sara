'use client'

import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query'
import { contactsV2ListVolumeBps } from '@sara/contracts'
import {
  getContactsV2BulkCapabilities,
  getContactsV2BulkJob,
  getContactsV2FacetSearch,
  getContactsV2Detail,
  getContactsV2Communication,
  getContactsV2Favourite,
  getContactsV2Labels,
  getContactsV2ListMail,
  getContactsV2ListOverview,
  getContactsV2Overview,
  getContactsV2Trash,
  restoreContactsV2,
  ContactsV2HttpError,
  getContactsV2Preferences,
  getContactsUnmatched,
  getContactsDuplicateGroups,
  getContactsImportJob,
  type ContactsImportJob,
  type ContactsV2FacetQuery,
  type ContactsV2FacetsRead,
  type ContactsV2DetailRead,
  type ContactsV2CommunicationQuery,
  type ContactsV2CommunicationRead,
  type ContactsV2ListRead,
  type ContactsV2ListMailRead,
  type ContactsV2ListOverviewRead,
  type ContactsV2ListQuery,
  type ContactsV2OverviewRead,
  type ContactsV2TrashRead,
} from '@/lib/api/contacts'
import {
  isTransientReadError,
  isTransientReadStatus,
  READ_RETRY_DELAYS_MS,
  readRetryDelay,
  retryHungRead,
} from '@/lib/api/read-retry'
import {
  contactsV2CacheScope,
  contactsV2ListScopeKey,
  discardPersistedContactsLists,
  persistVerifiedQuery,
} from '@/lib/persisted-query-cache'
import {
  contactOverviewMessagesQuery,
  contactsV2DetailProbeKey,
  contactsV2OverviewProbeKey,
} from './read-keys'

export interface ContactsAuthIdentity {
  userId: string
  activeTenantId: string | null
}

type Read =
  | ContactsV2ListRead
  | ContactsV2ListOverviewRead
  | ContactsV2FacetsRead
  | ContactsV2OverviewRead
  | ContactsV2DetailRead
  | ContactsV2TrashRead

export class ContactsScopeChangedError extends Error {}

/** The list's second read was answered under a newer scope than its first: read both again. */
class ContactsScopeMovedError extends ContactsScopeChangedError {}

/**
 * Silent rereads in a row before a list scope that keeps moving is reported: one at once, then one
 * after each step of the shared read delays, because a sync run moves the scope several times.
 */
export const LIST_SCOPE_REREADS = 1 + READ_RETRY_DELAYS_MS.length

function assertIdentity(read: Pick<Read, 'scope'>, identity: ContactsAuthIdentity): void {
  if (
    read.scope.principal_id !== identity.userId ||
    (identity.activeTenantId && read.scope.tenant_id !== identity.activeTenantId)
  ) {
    throw new ContactsScopeChangedError('Contacts scope changed; refresh the workspace.')
  }
}

function assertSameScope(read: Pick<Read, 'scope'>, prior: Read): void {
  if (
    read.scope.tenant_id !== prior.scope.tenant_id ||
    read.scope.principal_id !== prior.scope.principal_id ||
    read.scope.workspace_id !== prior.scope.workspace_id ||
    read.scope.permission_revision !== prior.scope.permission_revision ||
    [...read.scope.account_ids].sort().join('|') !== [...prior.scope.account_ids].sort().join('|')
  ) {
    throw new ContactsScopeChangedError('Contacts permission scope changed; refresh the workspace.')
  }
}

/**
 * Core answered the same principal and tenant under another scope revision. For the per-contact
 * reads that revision is derived from the contact's own last change as well, so every edit of the
 * contact (a label, the form of address) moves it. That is not a lost permission: the fresh answer
 * is what Core authorises now, so it is filed as the verified scope and replaces the read, exactly
 * as a moved revision replaces the list. Without this the profile showed "your permissions
 * changed" after every label change.
 */
function isSameScope(read: Read, prior: Read): boolean {
  try {
    assertSameScope(read, prior)
    return true
  } catch {
    return false
  }
}

function scopeKey(read: Read) {
  return contactsV2CacheScope(read.scope)
}

export const contactsV2Keys = {
  scope: (read: Read) => ['contacts-v2', scopeKey(read)] as const,
  lists: (read: Read) => [...contactsV2Keys.scope(read), 'list'] as const,
  list: (read: Read, query: ContactsV2ListQuery) =>
    [
      ...contactsV2Keys.lists(read),
      {
        ...query,
        activity: query.activity ?? 'active',
        company_ids: [...(query.company_ids ?? [])].sort(),
        initiative_ids: [...(query.initiative_ids ?? [])].sort(),
        hat_ids: [...(query.hat_ids ?? [])].sort(),
        label_ids: [...(query.label_ids ?? [])].sort(),
        tags: [...(query.tags ?? [])].sort(),
      },
    ] as const,
  details: (read: Read) => [...contactsV2Keys.scope(read), 'detail'] as const,
  trash: (read: Read, page: number, pageSize: number) =>
    [...contactsV2Keys.scope(read), 'trash', page, pageSize] as const,
  detail: (read: Read, id: string) => [...contactsV2Keys.details(read), id] as const,
  facets: (read: Read) => [...contactsV2Keys.scope(read), 'facets'] as const,
  facetSearch: (read: Read, query: ContactsV2FacetQuery) =>
    [
      ...contactsV2Keys.facets(read),
      {
        ...query,
      },
    ] as const,
  overview: (read: Read, id: string) => [...contactsV2Keys.scope(read), 'overview', id] as const,
  candidates: (read: Read) => [...contactsV2Keys.scope(read), 'candidates'] as const,
  importJobs: (read: Read) => [...contactsV2Keys.scope(read), 'import-jobs'] as const,
  draft: (read: Read, id: string) => [...contactsV2Keys.scope(read), 'draft', id] as const,
  outbound: (read: Read) => [...contactsV2Keys.scope(read), 'outbound'] as const,
  wiki: (read: Read, id: string) => [...contactsV2Keys.scope(read), 'wiki', id] as const,
  communication: (read: Read, id: string, query?: ContactsV2CommunicationQuery) =>
    [
      ...contactsV2Keys.scope(read),
      'communication',
      id,
      query
        ? {
            ...query,
            account_ids: [...(query.account_ids ?? [])].sort(),
            address_ids: [...(query.address_ids ?? [])].sort(),
            cursor: undefined,
          }
        : undefined,
    ] as const,
  labels: (identity: ContactsAuthIdentity) =>
    ['contacts-v2', 'labels', identity.userId, identity.activeTenantId] as const,
  preferences: (identity: ContactsAuthIdentity) =>
    ['contacts-v2', 'preferences', identity.userId, identity.activeTenantId] as const,
  favourite: (identity: ContactsAuthIdentity, id: string) =>
    ['contacts-v2', 'favourite', identity.userId, identity.activeTenantId, id] as const,
  bulkJob: (identity: ContactsAuthIdentity, id: string) =>
    ['contacts-v2', 'bulk-job', identity.userId, identity.activeTenantId, id] as const,
  bulkCapabilities: (identity: ContactsAuthIdentity) =>
    ['contacts-v2', 'bulk-capabilities', identity.userId, identity.activeTenantId] as const,
  facetNames: (identity: ContactsAuthIdentity, facet: string, keys: readonly string[]) =>
    ['contacts-v2', 'facet-names', identity.userId, identity.activeTenantId, facet, keys] as const,
  review: (kind: 'unmatched' | 'duplicates' | 'import', id?: string) =>
    ['contacts-review', kind, id] as const,
  /** Every per-contact relation read (relationships, work, history, documents, channels…). */
  relations: (read: Read) => [...contactsV2Keys.scope(read), 'relations'] as const,
  /** Calendar, timeline, linked notes and records, mail documents, closed tasks. */
  activity: (read: Read) => [...contactsV2Keys.scope(read), 'activity'] as const,
}

/**
 * The review queues that a contact mutation can change: an address can stop being unmatched, a
 * duplicate pair can disappear, and a hat candidate can find its contact.
 */
export const CONTACTS_REVIEW_QUEUE_KEYS = [
  ['contacts-review', 'unmatched'],
  ['contacts-review', 'duplicates'],
  ['contacts-review', 'hat-candidates'],
] as const

/** Communication figures live outside the contacts scope key, so they are named separately. */
export const CONTACTS_COMMUNICATION_COUNT_KEYS = [
  ['contacts-v2-communication-count'],
  ['contacts-v2-communication-metrics'],
] as const

export function useContactsUnmatched() {
  return useQuery({
    queryKey: ['contacts-review', 'unmatched'],
    queryFn: () => getContactsUnmatched(),
    retry: false,
  })
}

export function useContactsDuplicateGroups() {
  return useQuery({
    queryKey: ['contacts-review', 'duplicates'],
    queryFn: () => getContactsDuplicateGroups(),
    retry: false,
  })
}

export function useContactsImportJob(id: string | null) {
  return useQuery<ContactsImportJob>({
    queryKey: id ? ['contacts-review', 'import-job', id] : ['contacts-review', 'import-inactive'],
    queryFn: () => getContactsImportJob(id!),
    enabled: Boolean(id),
    retry: false,
    refetchInterval: (query) =>
      query.state.data && ['complete', 'failed', 'partial'].includes(query.state.data.status)
        ? false
        : 1_000,
  })
}

/**
 * Core restarting (502/503/504) or the network dropping is an outage that heals; a 4xx is an
 * answer. Only the former is asked again.
 */
export function isContactsTransientError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  if (typeof status === 'number') return isTransientReadStatus(status)
  return isTransientReadError(error)
}

/**
 * Contacts follows the shared read policy (`@/lib/api/read-retry`): a restarting Core is waited
 * out below `fetch` for about 90 s, so a 502/503/504 or a network failure that still reaches a
 * query has already had its retries. What is left for the query is the read that hung until its
 * own deadline, which is asked once more. A 4xx or a 500 is never asked again.
 */
export function contactsRetry(failureCount: number, error: unknown): boolean {
  return retryHungRead(failureCount, error)
}

/** The shared sequence: 1 s, 2 s, 4 s, 8 s. */
export function contactsRetryDelay(failureCount: number): number {
  return readRetryDelay(failureCount)
}

/** Core refused the principal: nothing read earlier may stay on screen. */
export function isContactsAuthFailure(error: unknown): boolean {
  return error instanceof ContactsV2HttpError && (error.status === 401 || error.status === 403)
}

function discardDeniedList(client: QueryClient, signal: AbortSignal, error: unknown): never {
  if (!signal.aborted && (isContactsAuthFailure(error) || error instanceof ContactsScopeChangedError)) {
    void discardPersistedContactsLists(client)
  }
  throw error
}

type ContactsListScope = ContactsV2ListOverviewRead['scope']

function listScopeRead(scope: ContactsListScope): ContactsV2ListOverviewRead {
  return { scope } as ContactsV2ListOverviewRead
}

function listScopeHash(scope: ContactsListScope): string {
  return JSON.stringify(scopeKey(listScopeRead(scope)))
}

/** True for a `['contacts-v2', scopeKey, …]` entry that belongs to this user. */
function isScopedKeyOfUser(queryKey: readonly unknown[], userId: string): boolean {
  const scope = queryKey[1] as { userId?: unknown } | null | undefined
  return (
    queryKey[0] === 'contacts-v2' &&
    typeof scope === 'object' &&
    scope !== null &&
    scope.userId === userId
  )
}

/**
 * The last scope Core verified for this user and workspace, also restored with the saved list.
 */
export { contactsV2ListScopeKey }

const COMMUNICATION_METRICS_PENDING = 'communication_metrics_pending'

function withListMail(
  overview: ContactsV2ListOverviewRead & { data: NonNullable<ContactsV2ListOverviewRead['data']> },
  mail: ContactsV2ListMailRead
): ContactsV2ListOverviewRead {
  const mailById = new Map(mail.items.map(({ id, ...fields }) => [id, fields]))
  return {
    ...overview,
    coverage: mail.coverage,
    freshness: mail.freshness,
    facets: { ...overview.facets, rail: mail.rail },
    data: {
      ...overview.data,
      page_info: mail.page_info,
      adjustments: mail.adjustments,
      items: overview.data.items.map((item) => {
        const fields = mailById.get(item.id)!
        return {
          ...item,
          ...fields,
          relationship: fields.relationship && {
            ...fields.relationship,
            volume_bps: contactsV2ListVolumeBps(fields.traffic.total.value, mail.max_total_count),
          },
        }
      }),
    },
  }
}

/**
 * The list, shown from cache on return and revalidated against Core on every mount.
 *
 * The cache key carries the user, tenant, workspace, permission revision and mailbox scope Core
 * last verified (`scopeKey`). What keeps a kept list from outliving its permission:
 * - every mount refetches (`refetchOnMount: 'always'`), so a kept list is on screen unverified for
 *   the length of one request;
 * - a 401/403, or an answer for another principal or tenant, hides the kept list in the same
 *   render (`data` below) and drops every kept read of that user;
 * - an answer under a new permission revision or mailbox scope replaces the list at once and the
 *   lists kept under the superseded scope are dropped;
 * - sign-out, another user, and a workspace switch drop all contacts reads (`cache-scope.ts`).
 */
export function useContactsV2List(
  identity: ContactsAuthIdentity | null,
  query: ContactsV2ListQuery
) {
  const client = useQueryClient()
  const pointerKey: readonly unknown[] = identity
    ? contactsV2ListScopeKey(identity)
    : ['contacts-v2-list-scope-inactive']
  const pointer = useQuery<ContactsListScope | null>({
    queryKey: pointerKey,
    queryFn: () => client.getQueryData<ContactsListScope | null>(pointerKey) ?? null,
    // Never fetched: written only from a verified list answer below.
    enabled: false,
    staleTime: Infinity,
  })
  const known = pointer.data ?? null
  const scope =
    identity &&
    known &&
    known.principal_id === identity.userId &&
    (!identity.activeTenantId || known.tenant_id === identity.activeTenantId)
      ? known
      : null
  const scopeHash = scope ? listScopeHash(scope) : null
  const userId = identity?.userId ?? null
  // Core's refusal outlives the kept entries it removes: until the reader asks again, or leaves,
  // the list stays refused instead of falling back to a loading state.
  const identityHash = JSON.stringify(pointerKey)
  const [refusal, setRefusal] = useState<{ identity: string; kind: 'denied' | 'scope' } | null>(
    null
  )
  const refused = refusal && refusal.identity === identityHash ? refusal.kind : null

  const read = useQuery<ContactsV2ListOverviewRead>({
    queryKey: scope
      ? contactsV2Keys.list(listScopeRead(scope), query)
      : ['contacts-v2-probe', identity?.userId, identity?.activeTenantId, query],
    queryFn: ({ signal }) =>
      getContactsV2ListOverview({ ...query, mail_metrics: 'deferred' }, { signal }).then(next => {
        signal.throwIfAborted()
        assertIdentity(next, identity!)
        const prior = client.getQueryData<ContactsListScope | null>(pointerKey)
        if (!prior || listScopeHash(prior) !== listScopeHash(next.scope)) {
          // File the verified answer under its own scope, even when the probe supplied it.
          const key = contactsV2Keys.list(next, query)
          if (prior) void discardPersistedContactsLists(client, next.scope)
          client.setQueryData(key, next)
          persistVerifiedQuery(client, key, next)
          client.setQueryData(pointerKey, next.scope)
        }
        return next
      }).catch(error => discardDeniedList(client, signal, error)),
    enabled: Boolean(identity) && !refused,
    // Until a scope is verified the entry is not reusable.
    ...(scope ? {} : { gcTime: 0 }),
    staleTime: 5_000,
    refetchOnMount: 'always',
    retry: contactsRetry,
    retryDelay: contactsRetryDelay,
    // A page, filter or sort change keeps the previous rows until the new ones arrive, but only
    // rows read under the scope that is verified now.
    placeholderData: (previous, previousQuery) =>
      scopeHash &&
      userId &&
      previousQuery &&
      isScopedKeyOfUser(previousQuery.queryKey, userId) &&
      JSON.stringify(previousQuery.queryKey[1]) === scopeHash &&
      ((previousQuery.queryKey[3] as ContactsV2ListQuery | undefined)?.activity ?? 'active') ===
        (query.activity ?? 'active')
        ? previous
        : undefined,
  })

  const overview = read.data
  const firstPage = overview?.data
  const deferred = useMemo(
    () =>
      overview &&
      firstPage?.adjustments.includes(COMMUNICATION_METRICS_PENDING) &&
      listScopeHash(overview.scope) === scopeHash
        ? { ...overview, data: firstPage }
        : undefined,
    [overview, firstPage, scopeHash]
  )
  const contactIds = deferred?.data.items.map((item) => item.id) ?? []
  const canReadMail =
    Boolean(identity && deferred) &&
    !read.isPlaceholderData &&
    !refused &&
    !isContactsAuthFailure(read.error) &&
    !(read.error instanceof ContactsScopeChangedError)
  const mail = useQuery({
    queryKey: deferred
      ? [
          ...contactsV2Keys.lists(deferred),
          'mail',
          deferred.data.applied_filters,
          deferred.data.page_info.dataset_revision,
          contactIds,
        ]
      : ['contacts-v2-list-mail-inactive'],
    queryFn: ({ signal }) =>
      getContactsV2ListMail(query, contactIds, { signal }).then(next => {
        signal.throwIfAborted()
        assertIdentity(next, identity!)
        if (!isSameScope(next, deferred!)) {
          throw new ContactsScopeMovedError('Contacts scope moved while the list was loading.')
        }
        const returnedIds = new Set(next.items.map((item) => item.id))
        if (returnedIds.size !== contactIds.length || contactIds.some((id) => !returnedIds.has(id))) {
          throw new Error('The contact list changed while loading its mail metrics.')
        }
        return next
      }).catch(error => discardDeniedList(client, signal, error)),
    enabled: canReadMail,
    staleTime: 5_000,
    refetchOnMount: 'always',
    retry: contactsRetry,
    retryDelay: contactsRetryDelay,
  })

  const deniedNow = isContactsAuthFailure(read.error) || isContactsAuthFailure(mail.error)
  // A mailbox sync between the two reads moves the scope. Nothing read under the old one may stay,
  // so it is dropped as for any scope change, and then read again without bothering the reader.
  const [reread, setReread] = useState<{ identity: string; count: number; error: Error | null }>({
    identity: identityHash,
    count: 0,
    error: null,
  })
  const rereads = reread.identity === identityHash ? reread.count : 0
  const rereading =
    !deniedNow &&
    !(read.error instanceof ContactsScopeChangedError) &&
    mail.error instanceof ContactsScopeMovedError &&
    (mail.error === reread.error || rereads < LIST_SCOPE_REREADS)
  const scopeChangedNow =
    !rereading &&
    (read.error instanceof ContactsScopeChangedError ||
      mail.error instanceof ContactsScopeChangedError)
  const denied = deniedNow || refused === 'denied'
  const scopeChanged = scopeChangedNow || refused === 'scope'
  const revoked = denied || scopeChanged || rereading
  const answered =
    read.isSuccess && !read.isPlaceholderData && scopeHash !== null && !deniedNow && !scopeChangedNow

  // Core refused, or answered for someone else: forget everything kept for this user, at once.
  useEffect(() => {
    if (!(deniedNow || scopeChangedNow) || !userId) return
    setRefusal({ identity: identityHash, kind: deniedNow ? 'denied' : 'scope' })
    client.removeQueries({
      predicate: ({ queryKey }) => isScopedKeyOfUser(queryKey, userId),
    })
    client.setQueryData(pointerKey, null)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pointerKey is identityHash
  }, [client, deniedNow, scopeChangedNow, userId, identityHash])

  // Without the pointer the list reads from the start, and its mail metrics follow.
  useEffect(() => {
    if (!rereading || !userId || mail.error === reread.error) return
    let dropped = false
    const drop = () => {
      dropped = true
      // The probe goes too: one still counted as fresh would not be asked again.
      client.removeQueries({
        predicate: ({ queryKey }) =>
          queryKey[0] === 'contacts-v2-probe' || isScopedKeyOfUser(queryKey, userId),
      })
      client.setQueryData(pointerKey, null)
    }
    const timer = setTimeout(
      () => {
        setReread({ identity: identityHash, count: rereads + 1, error: mail.error })
        drop()
      },
      rereads === 0 ? 0 : contactsRetryDelay(rereads - 1)
    )
    // Leaving while waiting must not keep the superseded reads for the next visit.
    return () => {
      clearTimeout(timer)
      if (!dropped) drop()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pointerKey is identityHash
  }, [client, rereading, mail.error, userId, identityHash])

  // Both reads agree again: the next move starts its own count.
  useEffect(() => {
    if (mail.isSuccess && reread.count) setReread({ identity: identityHash, count: 0, error: null })
  }, [mail.isSuccess, reread.count, identityHash])

  // A later answer Core accepted (the reader asked again) lifts the refusal.
  useEffect(() => {
    if (answered) setRefusal(null)
  }, [answered])

  // Core moves the permission revision when a mailbox is connected, blocked or removed. A list kept
  // under a superseded scope can no longer be resolved by the pointer; drop it, not keep it 30 minutes.
  useEffect(() => {
    if (!scopeHash || !userId) return
    client.removeQueries({
      type: 'inactive',
      predicate: (cached) =>
        isScopedKeyOfUser(cached.queryKey, userId) &&
        cached.queryKey[2] === 'list' &&
        JSON.stringify(cached.queryKey[1]) !== scopeHash,
    })
  }, [client, scopeHash, userId])

  const mailData = mail.data
  const data = useMemo(
    () => (revoked ? undefined : deferred && mailData ? withListMail(deferred, mailData) : overview),
    [revoked, deferred, mailData, overview]
  )

  return {
    read,
    data,
    mailError: rereading ? null : mail.error,
    rereading,
    retry: () => {
      setReread({ identity: identityHash, count: 0, error: null })
      void read.refetch()
      if (mail.error && canReadMail && !revoked) void mail.refetch()
    },
    denied,
    scopeChanged,
  }
}

export function useContactsV2FacetSearch(
  identity: ContactsAuthIdentity | null,
  query: ContactsV2FacetQuery
) {
  const probe = useQuery<ContactsV2FacetsRead>({
    queryKey: ['contacts-v2-facet-probe', identity?.userId, identity?.activeTenantId, query],
    queryFn: async ({ signal }) => {
      const read = await getContactsV2FacetSearch(query, { signal })
      assertIdentity(read, identity!)
      return read
    },
    enabled: Boolean(identity),
    gcTime: 0,
    retry: contactsRetry,
    retryDelay: contactsRetryDelay,
  })
  const read = useQuery<ContactsV2FacetsRead>({
    queryKey: probe.data
      ? contactsV2Keys.facetSearch(probe.data, query)
      : ['contacts-v2-facet-inactive', query],
    queryFn: async ({ signal }) => {
      const next = await getContactsV2FacetSearch(query, { signal })
      assertIdentity(next, identity!)
      assertSameScope(next, probe.data!)
      return next
    },
    enabled: Boolean(identity && probe.data),
    initialData: probe.data,
    staleTime: 30_000,
    retry: contactsRetry,
    retryDelay: contactsRetryDelay,
  })
  return { probe, read }
}

const contactDetailFreshness = { staleTime: 5_000, retry: false } as const

const detailPrefetchKey = (identity: ContactsAuthIdentity, id: string) =>
  ['contacts-v2-detail-prefetch', identity.userId, identity.activeTenantId, id] as const

async function readVerifiedContactDetail(
  identity: ContactsAuthIdentity,
  id: string,
  signal: AbortSignal
) {
  const read = await getContactsV2Detail(id, { signal })
  assertIdentity(read, identity)
  return read
}

/** Warm the detail read on link intent. Navigation still owns its authorization probe. */
export function prefetchContactsV2Detail(
  client: QueryClient,
  identity: ContactsAuthIdentity | null,
  id: string
) {
  if (!identity?.userId || !id) return
  const listScope = client.getQueryData<ContactsListScope>(contactsV2ListScopeKey(identity))
  const activeTenantId = identity.activeTenantId ?? (
    listScope?.principal_id === identity.userId ? listScope.tenant_id : null
  )
  if (!activeTenantId) return
  const prefetchIdentity = { ...identity, activeTenantId }
  return client.prefetchQuery({
    queryKey: detailPrefetchKey(prefetchIdentity, id),
    queryFn: ({ signal }) => readVerifiedContactDetail(prefetchIdentity, id, signal),
    gcTime: 10_000,
    ...contactDetailFreshness,
  })
}

function admittedContactDetail(client: QueryClient, id: string, verified: ContactsV2DetailRead) {
  const identity = { userId: verified.scope.principal_id, activeTenantId: verified.scope.tenant_id }
  const prefetched = client.getQueryData<ContactsV2DetailRead>(detailPrefetchKey(identity, id))
  // Only a successful navigation probe can admit an intent read into the detail cache.
  return prefetched &&
    verified.data &&
    isSameScope(prefetched, verified) &&
    prefetched.scope.perspective === verified.scope.perspective &&
    prefetched.data?.record_version === verified.data.record_version &&
    Date.parse(prefetched.server_now) >= Date.parse(verified.server_now)
    ? prefetched
    : verified
}

export function useContactsV2Detail(identity: ContactsAuthIdentity | null, id: string) {
  const client = useQueryClient()
  const probe = useQuery({
    queryKey: contactsV2DetailProbeKey(identity?.userId, identity?.activeTenantId, id),
    queryFn: async ({ signal }) => {
      const verified = await readVerifiedContactDetail(identity!, id, signal)
      signal.throwIfAborted()
      client.setQueryData(contactsV2Keys.detail(verified, id), admittedContactDetail(client, id, verified))
      return verified
    },
    enabled: Boolean(identity && id),
    gcTime: 0,
    retry: false,
  })
  const read = useQuery({
    queryKey: probe.data
      ? contactsV2Keys.detail(probe.data, id)
      : ['contacts-v2-detail-inactive', id],
    queryFn: async ({ signal }) => {
      const next = await getContactsV2Detail(id, { signal })
      assertIdentity(next, identity!)
      assertSameScope(next, probe.data!)
      return next
    },
    enabled: Boolean(identity && probe.data),
    initialData: () => probe.isSuccess ? admittedContactDetail(client, id, probe.data) : probe.data,
    initialDataUpdatedAt: probe.dataUpdatedAt,
    ...contactDetailFreshness,
  })
  return { probe, read }
}

export interface ContactOverviewMessagesRead {
  navigationId: string
  contactId: string
  result: Promise<{ read: ContactsV2CommunicationRead } | { status: number }>
}

export const ContactOverviewMessagesContext = createContext<ContactOverviewMessagesRead | null>(null)

/** Each filter set owns its own cursor chain; no background polling or cross-scope placeholder data. */
export function useContactsV2Communication(
  identity: ContactsAuthIdentity | null,
  id: string,
  query: ContactsV2CommunicationQuery,
  enabled = true
) {
  const normalized = {
    ...query,
    account_ids: [...(query.account_ids ?? [])].sort(),
    address_ids: [...(query.address_ids ?? [])].sort(),
    cursor: undefined,
  }
  const client = useQueryClient()
  const navigationRead = useContext(ContactOverviewMessagesContext)
  const routeRead =
    query === contactOverviewMessagesQuery && navigationRead?.contactId.toLowerCase() === id.toLowerCase()
      ? navigationRead
      : null
  const consumedNavigation = useRef<string | null>(null)
  const probeKey = [
    'contacts-v2-communication-probe',
    identity?.userId,
    identity?.activeTenantId,
    id,
    normalized,
    ...(routeRead ? [routeRead.navigationId] : []),
  ]
  const probe = useQuery({
    queryKey: probeKey,
    queryFn: async ({ signal }) => {
      if (routeRead && consumedNavigation.current !== routeRead.navigationId) {
        const outcome = await routeRead.result
        signal.throwIfAborted()
        consumedNavigation.current = routeRead.navigationId
        if ('status' in outcome) {
          const error = new ContactsV2HttpError(outcome.status)
          if (isContactsAuthFailure(error)) {
            client.removeQueries({
              predicate: ({ queryKey }) =>
                isScopedKeyOfUser(queryKey, identity!.userId) &&
                queryKey[2] === 'communication' && queryKey[3] === id,
            })
          }
          throw error
        }
        assertCommunicationIdentity(outcome.read, identity!)
        const key = scopedCommunicationKey(outcome.read)
        client.setQueryData<InfiniteData<ContactsV2CommunicationRead, string | null>>(
          key,
          (previous) => {
            const revision = outcome.read.data?.page_info.dataset_revision
            if (
              previous &&
              revision &&
              previous.pages[0]?.data?.page_info.dataset_revision === revision
            ) {
              return { ...previous, pages: [outcome.read, ...previous.pages.slice(1)] }
            }
            return { pages: [outcome.read], pageParams: [null] }
          }
        )
        return outcome.read
      }
      const result = await getContactsV2Communication(id, normalized, { signal })
      assertCommunicationIdentity(result, identity!)
      return result
    },
    enabled: Boolean(enabled && identity && id),
    gcTime: 0,
    retry: false,
  })
  function scopedCommunicationKey(result: ContactsV2CommunicationRead) {
    return ['contacts-v2', communicationScopeKey(result), 'communication', id, normalized] as const
  }
  const read = useInfiniteQuery({
    queryKey: probe.data
      ? scopedCommunicationKey(probe.data)
      : ['contacts-v2-communication-inactive', id, normalized],
    queryFn: async ({ signal, pageParam }) => {
      const result = await getContactsV2Communication(
        id,
        { ...normalized, cursor: pageParam ?? undefined },
        { signal }
      )
      assertCommunicationIdentity(result, identity!)
      // The first page under a moved revision re-files the read (see `isSameScope`); a later page
      // must still belong to the scope its chain started in.
      if (
        !pageParam &&
        JSON.stringify(communicationScopeKey(result)) !==
          JSON.stringify(communicationScopeKey(probe.data!))
      ) {
        client.setQueryData(probeKey, result)
        return result
      }
      assertCommunicationScope(result, probe.data!)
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
    // The live probe already returned page one for this scope and filter set.
    initialData: probe.isSuccess ? { pages: [probe.data], pageParams: [null] } : undefined,
    initialDataUpdatedAt: probe.dataUpdatedAt,
    ...contactDetailFreshness,
  })
  return { probe, read }
}

function assertCommunicationIdentity(
  read: ContactsV2CommunicationRead,
  identity: ContactsAuthIdentity
) {
  if (
    read.scope.principal_id !== identity.userId ||
    (identity.activeTenantId && read.scope.tenant_id !== identity.activeTenantId)
  ) {
    throw new ContactsScopeChangedError('Contacts scope changed; refresh the workspace.')
  }
}

function communicationScopeKey(read: ContactsV2CommunicationRead) {
  return {
    tenantId: read.scope.tenant_id,
    userId: read.scope.principal_id,
    workspaceId: read.scope.workspace_id ?? null,
    permissionRevision: read.scope.permission_revision,
    mailboxScope: [...read.scope.account_ids].sort(),
  }
}

function assertCommunicationScope(
  read: ContactsV2CommunicationRead,
  prior: ContactsV2CommunicationRead
) {
  if (
    JSON.stringify(communicationScopeKey(read)) !== JSON.stringify(communicationScopeKey(prior))
  ) {
    throw new ContactsScopeChangedError('Contacts permission scope changed; refresh the workspace.')
  }
}

export function useContactsV2Trash(identity: ContactsAuthIdentity | null, page = 1, pageSize = 25) {
  const probe = useQuery({
    queryKey: [
      'contacts-v2-trash-probe',
      identity?.userId,
      identity?.activeTenantId,
      page,
      pageSize,
    ],
    queryFn: async ({ signal }) => {
      const next = await getContactsV2Trash(page, pageSize, { signal })
      assertIdentity(next, identity!)
      return next
    },
    enabled: Boolean(identity),
    gcTime: 0,
    retry: false,
  })
  const read = useQuery({
    queryKey: probe.data
      ? contactsV2Keys.trash(probe.data, page, pageSize)
      : ['contacts-v2-trash-inactive', page, pageSize],
    queryFn: async ({ signal }) => {
      const next = await getContactsV2Trash(page, pageSize, { signal })
      assertIdentity(next, identity!)
      assertSameScope(next, probe.data!)
      return next
    },
    enabled: Boolean(identity && probe.data),
    initialData: probe.data,
    staleTime: 5_000,
    retry: false,
  })
  return { probe, read }
}

/** The item version and restore decision are server-owned; no client clock is consulted. */
export async function restoreContactsV2TrashItem(
  client: QueryClient,
  read: ContactsV2TrashRead,
  item: NonNullable<ContactsV2TrashRead['data']>['items'][number]
): Promise<{
  status: 'restored' | 'conflict' | 'expired' | 'forbidden' | 'not_found' | 'failed'
  id: string
  record_version?: number
  message?: string
}> {
  try {
    const restored = await restoreContactsV2(item.id, item.record_version)
    await invalidateContactsV2(client, read, 'lifecycle', [item.id])
    return { status: 'restored', id: restored.id, record_version: restored.record_version }
  } catch (error) {
    const status = error instanceof ContactsV2HttpError ? error.status : 0
    return {
      status:
        status === 409
          ? 'conflict'
          : status === 410
            ? 'expired'
            : status === 401 || status === 403
              ? 'forbidden'
              : status === 404
                ? 'not_found'
                : 'failed',
      id: item.id,
      message: error instanceof Error ? error.message : undefined,
    }
  }
}

export function useContactsV2Overview(identity: ContactsAuthIdentity | null, id: string) {
  const client = useQueryClient()
  const probeKey = contactsV2OverviewProbeKey(
    identity?.userId,
    identity?.activeTenantId,
    id
  )
  const probe = useQuery<ContactsV2OverviewRead>({
    queryKey: probeKey,
    queryFn: async ({ signal }) => {
      const read = await getContactsV2Overview(id, { signal })
      assertIdentity(read, identity!)
      client.setQueryData(contactsV2Keys.overview(read, id), read)
      return read
    },
    enabled: Boolean(identity && id),
    gcTime: 0,
    retry: false,
  })
  const read = useQuery<ContactsV2OverviewRead>({
    queryKey: probe.data
      ? contactsV2Keys.overview(probe.data, id)
      : ['contacts-v2-overview-inactive', id],
    queryFn: async ({ signal }) => {
      const next = await getContactsV2Overview(id, { signal })
      assertIdentity(next, identity!)
      // A moved revision for the same principal re-files the read under the scope Core verified.
      if (!isSameScope(next, probe.data!)) client.setQueryData(probeKey, next)
      return next
    },
    enabled: Boolean(identity && probe.data),
    initialData: probe.data,
    initialDataUpdatedAt: probe.dataUpdatedAt,
    ...contactDetailFreshness,
  })
  return { probe, read }
}

/**
 * Starts the same scope-verifying overview probe used by `useContactsV2Overview`. The contact
 * frame calls this while its detail read is still in flight, so mounting the Overview tab joins
 * the request instead of starting it afterwards.
 */
export function prefetchContactsV2Overview(
  client: QueryClient,
  identity: ContactsAuthIdentity,
  id: string
): Promise<void> {
  return client.prefetchQuery({
    queryKey: contactsV2OverviewProbeKey(identity.userId, identity.activeTenantId, id),
    queryFn: async ({ signal }) => {
      const read = await getContactsV2Overview(id, { signal })
      assertIdentity(read, identity)
      return read
    },
    // Keep a probe that beats the detail read around long enough for the tab to mount. Its key is
    // user/workspace scoped and the global contacts cache is dropped on either scope change.
    gcTime: 10_000,
    ...contactDetailFreshness,
  })
}

export function useContactsV2Labels(identity: ContactsAuthIdentity | null) {
  return useQuery({
    queryKey: identity ? contactsV2Keys.labels(identity) : ['contacts-v2-labels-inactive'],
    queryFn: ({ signal }) => getContactsV2Labels({ signal }),
    enabled: Boolean(identity),
    staleTime: 30_000,
    retry: contactsRetry,
    retryDelay: contactsRetryDelay,
  })
}

export function useContactsV2Preferences(identity: ContactsAuthIdentity | null) {
  return useQuery({
    queryKey: identity
      ? contactsV2Keys.preferences(identity)
      : ['contacts-v2-preferences-inactive'],
    queryFn: ({ signal }) => getContactsV2Preferences({ signal }),
    enabled: Boolean(identity),
    staleTime: 30_000,
    retry: contactsRetry,
    retryDelay: contactsRetryDelay,
  })
}

export function useContactsV2Favourite(identity: ContactsAuthIdentity | null, id: string) {
  return useQuery({
    queryKey: identity
      ? contactsV2Keys.favourite(identity, id)
      : ['contacts-v2-favourite-inactive', id],
    queryFn: ({ signal }) => getContactsV2Favourite(id, { signal }),
    enabled: Boolean(identity && id),
    staleTime: 5_000,
    retry: false,
  })
}

export function useContactsV2BulkJob(identity: ContactsAuthIdentity | null, id: string | null) {
  return useQuery({
    queryKey:
      identity && id ? contactsV2Keys.bulkJob(identity, id) : ['contacts-v2-bulk-job-inactive', id],
    queryFn: ({ signal }) => getContactsV2BulkJob(id!, { signal }),
    enabled: Boolean(identity && id),
    staleTime: 1_000,
    retry: false,
  })
}

/**
 * Which bulk operations the principal can start (role, and migration M1 for trash and restore).
 * Re-read after a minute so an applied migration shows without a reload.
 */
export function useContactsV2BulkCapabilities(identity: ContactsAuthIdentity | null) {
  return useQuery({
    queryKey: identity
      ? contactsV2Keys.bulkCapabilities(identity)
      : ['contacts-v2-bulk-capabilities-inactive'],
    queryFn: ({ signal }) => getContactsV2BulkCapabilities({ signal }),
    enabled: Boolean(identity),
    staleTime: 60_000,
    retry: contactsRetry,
    retryDelay: contactsRetryDelay,
  })
}

/**
 * The names Core has for filter values that came from the URL (a reloaded or shared link), so a
 * chip reads "Acme" rather than an ID. Only the requested keys are read; a key Core does not
 * return has no contact in the list any more.
 */
export function useContactsV2FacetNames(
  identity: ContactsAuthIdentity | null,
  facet: ContactsV2FacetQuery['facet'],
  keys: readonly string[]
) {
  const sorted = [...new Set(keys)].sort()
  return useQuery({
    queryKey: identity
      ? contactsV2Keys.facetNames(identity, facet, sorted)
      : ['contacts-v2-facet-names-inactive', facet, sorted],
    queryFn: async ({ signal }) => {
      const read = await getContactsV2FacetSearch(
        { facet, keys: sorted, page: 1, page_size: 100 },
        { signal }
      )
      assertIdentity(read, identity!)
      return read
    },
    enabled: Boolean(identity && sorted.length),
    staleTime: 60_000,
    retry: false,
  })
}

/** Invalidates personal preference/favourite/label caches and the shared contact projections. */
export async function invalidateContactsV2Personal(
  client: QueryClient,
  identity: ContactsAuthIdentity,
  kind: 'labels' | 'preferences' | 'favourite' | 'bulk',
  id?: string
): Promise<void> {
  const keys: Array<readonly unknown[]> = [['contacts-v2']]
  if (kind === 'labels') keys.push(contactsV2Keys.labels(identity))
  if (kind === 'preferences') keys.push(contactsV2Keys.preferences(identity))
  if (kind === 'favourite' && id) keys.push(contactsV2Keys.favourite(identity, id))
  // A bulk change can trash or restore contacts, so the review queues counted them before.
  if (kind === 'bulk') {
    if (id) keys.push(contactsV2Keys.bulkJob(identity, id))
    keys.push(...CONTACTS_REVIEW_QUEUE_KEYS)
  }
  await Promise.all([
    discardPersistedContactsLists(client),
    ...keys.map((queryKey) => client.invalidateQueries({ queryKey })),
  ])
}

/**
 * Review mutations affect lists, counts, peeks, profiles, labels, and review jobs. A decision can
 * also add an address to a contact, so the communication figures outside the contacts scope key
 * are included.
 */
export async function invalidateContactsReview(client: QueryClient): Promise<void> {
  await Promise.all([
    discardPersistedContactsLists(client),
    client.invalidateQueries({ queryKey: ['contacts-v2'] }),
    client.invalidateQueries({ queryKey: ['contacts-review'] }),
    ...CONTACTS_COMMUNICATION_COUNT_KEYS.map((queryKey) => client.invalidateQueries({ queryKey })),
  ])
}

/**
 * Every mutation the contacts surface performs, as the kind its caller names. The table below says
 * which cache families each one makes stale; `invalidation.test.ts` pins it, so a mutation that
 * forgets a read fails there rather than showing the reader a stale number.
 */
export const CONTACTS_V2_MUTATION_KINDS = [
  'identity',
  'filing',
  'candidate',
  'merge',
  'lifecycle',
  'wiki',
  'draft',
  'label',
  'favourite',
  'preference',
  'bulk',
] as const
export type ContactsV2MutationKind = (typeof CONTACTS_V2_MUTATION_KINDS)[number]

type ScopedFamily =
  | 'lists'
  | 'facets'
  | 'details'
  | 'trash'
  | 'candidates'
  | 'importJobs'
  | 'relations'
  | 'activity'
  | 'outbound'
type ContactFamily =
  | 'detail'
  | 'overview'
  | 'communication'
  | 'wiki'
  | 'draft'
  | 'communicationCounts'
  | 'reviewNames'

interface InvalidationRule {
  /** Families under the verified contacts scope key. */
  scoped: readonly ScopedFamily[]
  /** Families keyed by one contact id, invalidated for every id the caller names. */
  perContact: readonly ContactFamily[]
  /** The review queues (unmatched, duplicates, hat candidates). */
  review: boolean
}

export const CONTACTS_V2_INVALIDATION: Record<ContactsV2MutationKind, InvalidationRule> = {
  // A changed name, address or number shows in the list, the facets, every relation that names
  // this contact, the calendar and mail matched by address, and the review queues.
  identity: {
    scoped: ['lists', 'facets', 'details', 'relations', 'activity'],
    perContact: ['detail', 'overview', 'communication', 'communicationCounts', 'reviewNames'],
    review: true,
  },
  // Company, hat, initiative and contact relations: the head, the list, and the relation reads.
  filing: {
    scoped: ['lists', 'facets', 'details', 'relations'],
    perContact: ['detail', 'overview'],
    review: false,
  },
  candidate: {
    scoped: ['lists', 'facets', 'details', 'candidates', 'importJobs', 'relations', 'activity'],
    perContact: ['detail', 'overview', 'communication', 'communicationCounts'],
    review: true,
  },
  merge: {
    scoped: ['lists', 'facets', 'details', 'candidates', 'importJobs', 'relations', 'activity'],
    perContact: [
      'detail',
      'overview',
      'communication',
      'wiki',
      'communicationCounts',
      'reviewNames',
    ],
    review: true,
  },
  lifecycle: {
    scoped: ['lists', 'facets', 'details', 'trash', 'relations'],
    perContact: ['detail', 'overview', 'reviewNames'],
    review: true,
  },
  // A dossier change reaches the overview card and the humans the dossier names.
  wiki: { scoped: ['relations'], perContact: ['overview', 'wiki'], review: false },
  draft: {
    scoped: ['outbound'],
    perContact: ['overview', 'draft', 'communication'],
    review: false,
  },
  label: {
    scoped: ['lists', 'facets', 'details'],
    perContact: ['detail', 'overview', 'communication'],
    review: false,
  },
  favourite: {
    scoped: ['lists', 'facets', 'details'],
    perContact: ['detail', 'overview', 'communication'],
    review: false,
  },
  // Stored list defaults decide sort, grouping and the quiet horizon the list and facets count by.
  preference: { scoped: ['lists', 'facets'], perContact: ['overview'], review: false },
  bulk: {
    scoped: ['lists', 'facets', 'details', 'trash', 'relations'],
    perContact: ['detail', 'overview'],
    review: true,
  },
}

/** Call after a persisted mutation; these keys intentionally share one verified scope. */
export async function invalidateContactsV2(
  client: QueryClient,
  read: Read,
  kind: ContactsV2MutationKind,
  ids: readonly string[] = []
): Promise<void> {
  const rule = CONTACTS_V2_INVALIDATION[kind]
  const keys = [] as Array<readonly unknown[]>
  const scopedKey: Record<ScopedFamily, readonly unknown[]> = {
    lists: contactsV2Keys.lists(read),
    facets: contactsV2Keys.facets(read),
    details: contactsV2Keys.details(read),
    trash: [...contactsV2Keys.scope(read), 'trash'],
    candidates: contactsV2Keys.candidates(read),
    importJobs: contactsV2Keys.importJobs(read),
    relations: contactsV2Keys.relations(read),
    activity: contactsV2Keys.activity(read),
    outbound: contactsV2Keys.outbound(read),
  }
  for (const family of rule.scoped) keys.push(scopedKey[family])
  if (rule.review) keys.push(...CONTACTS_REVIEW_QUEUE_KEYS)
  const predicates: Array<(queryKey: readonly unknown[]) => boolean> = []
  for (const id of ids) {
    for (const family of rule.perContact) {
      if (family === 'detail') keys.push(contactsV2Keys.detail(read, id))
      if (family === 'overview') keys.push(contactsV2Keys.overview(read, id))
      if (family === 'communication') keys.push(contactsV2Keys.communication(read, id))
      if (family === 'wiki') keys.push(contactsV2Keys.wiki(read, id))
      if (family === 'draft') keys.push(contactsV2Keys.draft(read, id))
      if (family === 'communicationCounts')
        // These keys are identity-scoped, not read-scoped: the contact id is their fourth part.
        predicates.push(
          (queryKey) =>
            (queryKey[0] === 'contacts-v2-communication-count' ||
              queryKey[0] === 'contacts-v2-communication-metrics') &&
            queryKey[3] === id
        )
      if (family === 'reviewNames')
        predicates.push((queryKey) => queryKey[0] === 'contacts-review-names' && queryKey[2] === id)
    }
  }
  await Promise.all([
    ...(rule.scoped.includes('lists') ? [discardPersistedContactsLists(client)] : []),
    ...keys.map((queryKey) => client.invalidateQueries({ queryKey })),
    ...predicates.map((predicate) =>
      client.invalidateQueries({ predicate: (query) => predicate(query.queryKey) })
    ),
  ])
}
