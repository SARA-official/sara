'use client'

import { useCallback } from 'react'
import { useQueries, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useAuth } from '@/lib/supabase/auth-context'
import { getActiveWorkspaceId } from '@/lib/active-workspace'
import {
  getContactsDuplicateGroups,
  getContactsImportJob,
  getContactsUnmatched,
  getContactsV2Detail,
  getContactsV2ListOverview,
  type ContactsV2DetailRead,
} from '@/lib/api/contacts'
import { getContactEmailImportSummary } from '@/lib/api/contact-email-import'
import {
  getContactsHatCandidates,
  getContactsUnmatchedReview,
  type ContactsUnmatchedStatus,
} from '@/lib/api/contacts-review'
import type { ContactsHatCandidateStatus } from '@sara/contracts'

/** Every key starts with the viewer and the active workspace, so a switch never shows old rows. */
export function useReviewScope(): string | null {
  const { user } = useAuth()
  if (!user?.id) return null
  return `${user.id}:${getActiveWorkspaceId(user.id) ?? 'default'}`
}

/**
 * Same keys and reads as the Contacts rail (`ContactsScreen`), so the tab counts and the rail
 * badges come from one cache entry and one `invalidateContactsReview` refreshes both.
 */
export function useReviewCounts() {
  const { user } = useAuth()
  const tenant = user?.id ? getActiveWorkspaceId(user.id) : undefined
  const unmatched = useQuery({
    queryKey: ['contacts-review', 'unmatched', 'count', tenant],
    queryFn: () => getContactsUnmatched({ page: 1, page_size: 25 }),
    enabled: Boolean(user?.id),
    staleTime: 60_000,
    retry: false,
  })
  const duplicates = useQuery({
    queryKey: ['contacts-review', 'duplicates', 'count', tenant],
    queryFn: () => getContactsDuplicateGroups({ page: 1, page_size: 25 }),
    enabled: Boolean(user?.id),
    staleTime: 60_000,
    retry: false,
  })
  // The hat queues are the same rows the hat pages decide; only the open ones need a badge.
  const hatCandidates = useQuery({
    queryKey: ['contacts-review', 'hat-candidates', 'count', tenant],
    queryFn: () => getContactsHatCandidates({ status: 'pending', page: 1, page_size: 1 }),
    enabled: Boolean(user?.id),
    staleTime: 60_000,
    retry: false,
  })
  return {
    unmatched: typeof unmatched.data?.total === 'number' ? unmatched.data.total : null,
    duplicates: typeof duplicates.data?.total === 'number' ? duplicates.data.total : null,
    duplicatesOpen: openDuplicates(duplicates.data),
    /** Exact number of open hat candidates, or null while Core has not answered. */
    hatCandidates:
      typeof hatCandidates.data?.status_counts?.pending === 'number'
        ? hatCandidates.data.status_counts.pending
        : null,
    hatCandidatesFailed: hatCandidates.isError,
  }
}

export const HAT_CANDIDATE_PAGE_SIZE = 25
/** One page of the hat-scoped candidates, with Core's exact total for the chosen status. */
export function useHatCandidateReview(status: ContactsHatCandidateStatus, q: string, page: number) {
  const scope = useReviewScope()
  return useQuery({
    queryKey: ['contacts-review', 'hat-candidates', 'list', scope, status, q, page],
    queryFn: () =>
      getContactsHatCandidates({ status, q, page, page_size: HAT_CANDIDATE_PAGE_SIZE }),
    enabled: Boolean(scope),
    retry: false,
    // Only paging keeps the rows on screen; a new status or search never reuses the old answer.
    placeholderData: (previous, previousQuery) => {
      const key = previousQuery?.queryKey
      return key && key[3] === scope && key[4] === status && key[5] === q ? previous : undefined
    },
  })
}

/**
 * Core's `total` counts every listed pair, open and dismissed alike; `open_total` subtracts the
 * dismissals whose evidence is unchanged, so it is exact. Without it (an older Core), the open
 * count is exact only when this first page holds every pair, and a lower bound otherwise.
 */
export type OpenDuplicateCount =
  | { relation: 'exact'; open: number; total: number }
  | { relation: 'lower_bound'; open: number; total: number }
export function openDuplicates(
  data: { items?: Array<{ status?: string }>; total?: number; open_total?: number } | undefined
): OpenDuplicateCount | null {
  if (!data || typeof data.total !== 'number') return null
  if (typeof data.open_total === 'number') {
    return { relation: 'exact', open: data.open_total, total: data.total }
  }
  const items = data.items ?? []
  const open = items.filter((item) => item.status !== 'dismissed').length
  return {
    relation: items.length >= data.total ? 'exact' : 'lower_bound',
    open,
    total: data.total,
  }
}

export const UNMATCHED_PAGE_SIZE = 50
export function useUnmatchedReview(status: ContactsUnmatchedStatus, q: string, page: number) {
  const scope = useReviewScope()
  return useQuery({
    queryKey: ['contacts-review', 'unmatched', 'list', scope, status, q, page],
    queryFn: () => getContactsUnmatchedReview({ status, q, page, page_size: UNMATCHED_PAGE_SIZE }),
    enabled: Boolean(scope),
    retry: false,
    // Only paging keeps the rows on screen while the next page loads (the list says so). A new
    // status or search never shows the previous filter's rows as if they were its result.
    placeholderData: (previous, previousQuery) => {
      const key = previousQuery?.queryKey
      return key && key[3] === scope && key[4] === status && key[5] === q ? previous : undefined
    },
  })
}

export const DUPLICATES_PAGE_SIZE = 25
export function useDuplicateReview(page: number) {
  const scope = useReviewScope()
  return useQuery({
    queryKey: ['contacts-review', 'duplicates', 'list', scope, page],
    queryFn: () => getContactsDuplicateGroups({ page, page_size: DUPLICATES_PAGE_SIZE }),
    enabled: Boolean(scope),
    retry: false,
  })
}

/** Polls only while Core is committing rows; a job waiting for its mapping is not re-read. */
/** The cache entry of one import job, so a caller can show Core's answer without a round trip. */
export const importJobKey = (id: string) => ['contacts-review', 'import-job', id]

export function useImportJob(id: string | null) {
  return useQuery({
    queryKey: id ? importJobKey(id) : ['contacts-review', 'import-inactive'],
    queryFn: () => getContactsImportJob(id!),
    enabled: Boolean(id),
    retry: false,
    refetchInterval: (query) => (query.state.data?.status === 'running' ? 1_000 : false),
  })
}

export function useEmailImportSummary() {
  const scope = useReviewScope()
  return useQuery({
    queryKey: ['contacts-review', 'email-summary', scope],
    queryFn: () => getContactEmailImportSummary(),
    enabled: Boolean(scope),
    staleTime: 60_000,
    retry: false,
  })
}

export interface ReviewContactSummary {
  id: string
  name: string | null
  email: string | null
  /** false while loading; true when Core answered (with or without a readable record). */
  settled: boolean
  /**
   * true when Core answered without this contact's record (failed or empty read). Then `name` and
   * `email` are unknown, not absent: never render them as "no email address".
   */
  unavailable?: boolean
}

function summaryFrom(
  id: string,
  read: ContactsV2DetailRead | undefined,
  settled: boolean
): ReviewContactSummary {
  const data = read?.data && read.data.id.toLowerCase() === id.toLowerCase() ? read.data : null
  const emails = data?.channels.filter((channel) => channel.type === 'email') ?? []
  const email = (emails.find((channel) => channel.primary) ?? emails[0])?.value ?? null
  return { id, name: data?.display_name ?? null, email, settled, unavailable: settled && !data }
}

/**
 * Names for contacts the review only knows by id (duplicate pairs, link results). Uses the canonical
 * detail read; kept outside the `contacts-review` prefix so a decision does not refetch every name.
 */
export function useContactSummaries(ids: readonly string[]): Map<string, ReviewContactSummary> {
  const scope = useReviewScope()
  const unique = [...new Set(ids.filter(Boolean))]
  const results = useQueries({
    queries: unique.map((id) => ({
      queryKey: ['contacts-review-names', scope, id],
      queryFn: ({ signal }: { signal: AbortSignal }) => getContactsV2Detail(id, { signal }),
      enabled: Boolean(scope),
      staleTime: 5 * 60_000,
      retry: false,
    })),
  })
  const map = new Map<string, ReviewContactSummary>()
  unique.forEach((id, index) => {
    const result = results[index]
    map.set(id, summaryFrom(id, result?.data, Boolean(result && !result.isPending)))
  })
  return map
}

export async function invalidateReviewNames(client: QueryClient, ids: readonly string[]) {
  await Promise.all(
    ids.map((id) =>
      client.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === 'contacts-review-names' && query.queryKey[2] === id,
      })
    )
  )
}

export interface ReviewContactOption {
  id: string
  name: string
  email: string | null
  company: string | null
}

export interface ReviewContactSearch {
  /** Every contact Core returned for the term (one page of `CONTACT_SEARCH_PAGE_SIZE`). */
  items: ReviewContactOption[]
  /** Core's match count for the term, with its relation; `unknown` means only `hasMore` is known. */
  count: { value: number | null; relation: 'exact' | 'lower_bound' | 'unknown' }
  hasMore: boolean
}

export const CONTACT_SEARCH_PAGE_SIZE = 25

/**
 * Name search over the canonical list read (`/api/contacts/overview?search=`), as a loader for the
 * contact picker. Null while no workspace is known.
 */
export function useContactSearchLoader() {
  const client = useQueryClient()
  const scope = useReviewScope()
  return useCallback(
    async (term: string): Promise<ReviewContactSearch | null> => {
      const search = term.trim()
      if (!scope || search.length < 2 || search.length > 200) return null
      return client.fetchQuery({
        queryKey: ['contacts-review-search', scope, search],
        queryFn: async ({ signal }): Promise<ReviewContactSearch> => {
          const read = await getContactsV2ListOverview(
            { search, page_size: CONTACT_SEARCH_PAGE_SIZE, activity: 'all' },
            { signal }
          )
          // A read without data did not answer the search; it is a failure, not "no match".
          if (!read.data) throw new Error('Contact search returned no data')
          return {
            items: read.data.items.map((item) => ({
              id: item.id,
              name: item.display_name,
              email: item.primary_email ?? item.primary_channel ?? null,
              company: item.company_name,
            })),
            count: read.data.count,
            hasMore: read.data.page_info.has_more,
          }
        },
        staleTime: 30_000,
        retry: false,
      })
    },
    [client, scope]
  )
}
