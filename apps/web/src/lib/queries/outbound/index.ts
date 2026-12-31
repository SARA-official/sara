'use client'

import { useRef } from 'react'
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  type QueryClient,
} from '@tanstack/react-query'
import { OUTBOUND_OPEN_STATES, outboundApi, type OutboundSendStatus } from '@/lib/api/outbound'

export const outboundKeys = {
  all: ['outbound'] as const,
  capabilities: (contactId: string | null, draftId: string | null) =>
    ['outbound', 'capabilities', contactId ?? '', draftId ?? ''] as const,
  draft: (id: string) => ['outbound', 'draft', id] as const,
  drafts: (contactId: string | null, limit = 20) =>
    ['outbound', 'drafts', contactId ?? '', limit] as const,
  send: (id: string) => ['outbound', 'send', id] as const,
  sends: (contactId: string) => ['outbound', 'sends', contactId] as const,
  openSends: (contactId: string, pageSize: number) =>
    ['outbound', 'sends', contactId, 'open', pageSize] as const,
  attachmentCandidates: (search: string, cursor: string | null) =>
    ['outbound', 'attachment-candidates', search, cursor ?? ''] as const,
}

/** Status polling stops after this long; the composer then offers a manual refresh. */
export const OUTBOUND_STATUS_POLL_BOUND_MS = 10 * 60_000
export const OUTBOUND_STATUS_POLL_INTERVAL_MS = 3_000

export function useOutboundCapabilities(
  contactId: string | null,
  draftId: string | null,
  enabled = true
) {
  return useQuery({
    queryKey: outboundKeys.capabilities(contactId, draftId),
    queryFn: () => outboundApi.capabilities({ contactId, draftId }),
    enabled,
    retry: false,
    // A new draft id changes the key; keep the last answer on screen instead of blanking senders.
    placeholderData: keepPreviousData,
  })
}

export function useOutboundDraft(id: string | null) {
  return useQuery({
    queryKey: outboundKeys.draft(id ?? ''),
    queryFn: () => outboundApi.draft(id!),
    enabled: Boolean(id),
    retry: false,
  })
}

export function useOutboundDrafts(contactId: string | null, enabled = true, limit = 20) {
  return useQuery({
    queryKey: outboundKeys.drafts(contactId, limit),
    queryFn: () => outboundApi.drafts({ contactId, limit }),
    enabled,
    retry: false,
  })
}

export function useOutboundSends(contactId: string | null, enabled = true) {
  return useQuery({
    queryKey: outboundKeys.sends(contactId ?? ''),
    queryFn: () => outboundApi.sends(contactId!),
    enabled: enabled && Boolean(contactId),
    retry: false,
  })
}

/**
 * The contact's sends that are not finished (queued, sending, failed, delivery unknown), newest
 * first, page by page. The first page's `counts` are Core's exact numbers per state.
 */
export function useOutboundOpenSends(contactId: string | null, enabled = true, pageSize = 10) {
  return useInfiniteQuery({
    queryKey: outboundKeys.openSends(contactId ?? '', pageSize),
    queryFn: ({ pageParam }) =>
      outboundApi.sends(contactId!, pageSize, { states: OUTBOUND_OPEN_STATES, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: enabled && Boolean(contactId),
    retry: false,
    staleTime: 10_000,
  })
}

/**
 * Whether a status read is worth repeating: only while a worker could still move it, and only
 * within a bound, so an undrained queue never polls forever.
 */
export function shouldPollOutboundSend(
  status: Pick<OutboundSendStatus, 'state' | 'post_send_pending'> | undefined,
  automaticDelivery: boolean,
  startedAt: number,
  now: number = Date.now()
): boolean {
  if (now - startedAt > OUTBOUND_STATUS_POLL_BOUND_MS) return false
  if (status?.post_send_pending === true) return true
  if (!automaticDelivery) return false
  return !status || status.state === 'queued' || status.state === 'sending'
}

/**
 * One send's status. `pollStopped` says the status is no longer refreshed by itself (no automatic
 * delivery here, or the bound passed), so the caller offers a manual refresh instead.
 */
export function useOutboundSendStatus(id: string | null, automaticDelivery: boolean) {
  const started = useRef<{ id: string | null; at: number }>({ id: null, at: 0 })
  if (started.current.id !== id) started.current = { id, at: Date.now() }
  const query = useQuery({
    queryKey: outboundKeys.send(id ?? ''),
    queryFn: () => outboundApi.sendStatus(id!),
    enabled: Boolean(id),
    retry: false,
    refetchInterval: (current) =>
      shouldPollOutboundSend(
        current.state.data as OutboundSendStatus | undefined,
        automaticDelivery,
        started.current.at
      )
        ? OUTBOUND_STATUS_POLL_INTERVAL_MS
        : false,
  })
  const waiting = !query.data || query.data.state === 'queued' || query.data.state === 'sending' || query.data.post_send_pending === true
  const pollStopped =
    Boolean(id) &&
    waiting &&
    !shouldPollOutboundSend(query.data, automaticDelivery, started.current.at)
  return { ...query, pollStopped }
}

export function useOutboundAttachmentCandidates(
  search: string,
  cursor: string | null,
  enabled: boolean
) {
  return useQuery({
    queryKey: outboundKeys.attachmentCandidates(search.trim(), cursor),
    queryFn: () => outboundApi.attachmentCandidates({ search, cursor, limit: 20 }),
    enabled,
    retry: false,
  })
}

/** After any draft or send command: every outbound read may have changed. */
export function invalidateOutbound(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: outboundKeys.all })
}
