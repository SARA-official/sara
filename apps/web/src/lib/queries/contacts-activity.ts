'use client'

import { useInfiniteQuery } from '@tanstack/react-query'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import {
  getContactCalendar,
  getContactClosedTasks,
  getContactEmailDocuments,
  getContactLinkedNotes,
  getContactLinkedRecords,
  getContactTimeline,
  viewerTimeZone,
  type ContactActivityPageQuery,
  type ContactsCalendarWhen,
} from '@/lib/api/contacts-activity'
import { sameRevision } from '@/lib/queries/contacts-relations'
import { ContactsScopeChangedError, contactsV2Keys } from '@/lib/queries/contacts'

interface ActivityPage {
  next_cursor: string | null
  scope: { tenant_id: string; principal_id: string; permission_revision: string }
}

type Loader<P> = (
  id: string,
  query: ContactActivityPageQuery,
  options: { signal?: AbortSignal }
) => Promise<P>

/**
 * One cursor chain per read. A page computed for another tenant or principal than the detail
 * read is a scope change, never shown; a chain stops when Core's revision changes mid-way.
 */
function useActivityPages<P extends ActivityPage>(
  read: ContactsV2DetailRead,
  kind: string,
  id: string,
  params: Record<string, unknown> | null,
  load: Loader<P>,
  enabled: boolean
) {
  return useInfiniteQuery({
    queryKey: [...contactsV2Keys.scope(read), 'activity', kind, id, params] as const,
    queryFn: async ({ signal, pageParam }): Promise<P> => {
      const page = await load(id, { limit: 25, cursor: pageParam }, { signal })
      if (
        page.scope.tenant_id !== read.scope.tenant_id ||
        page.scope.principal_id !== read.scope.principal_id
      )
        throw new ContactsScopeChangedError('Contacts scope changed; refresh the workspace.')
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

/** Meetings with the contact from the viewer's own calendars: upcoming soonest, past newest. */
export function useContactCalendar(
  read: ContactsV2DetailRead,
  id: string,
  when: ContactsCalendarWhen,
  enabled = true
) {
  const timeZone = viewerTimeZone()
  return useActivityPages(
    read,
    'calendar',
    id,
    { when, timeZone: timeZone ?? null },
    (contactId, query, options) =>
      getContactCalendar(contactId, { ...query, when, timeZone }, options),
    enabled
  )
}

export function useContactTimeline(read: ContactsV2DetailRead, id: string, enabled = true) {
  return useActivityPages(read, 'timeline', id, null, getContactTimeline, enabled)
}

export function useContactLinkedNotes(read: ContactsV2DetailRead, id: string, enabled = true) {
  return useActivityPages(read, 'linked-notes', id, null, getContactLinkedNotes, enabled)
}

export function useContactLinkedRecords(read: ContactsV2DetailRead, id: string, enabled = true) {
  return useActivityPages(read, 'linked-records', id, null, getContactLinkedRecords, enabled)
}

export function useContactClosedTasks(read: ContactsV2DetailRead, id: string, enabled = true) {
  return useActivityPages(read, 'closed-tasks', id, null, getContactClosedTasks, enabled)
}

export function useContactEmailDocuments(
  read: ContactsV2DetailRead,
  id: string,
  inline: 'exclude' | 'include',
  enabled = true
) {
  return useActivityPages(
    read,
    'email-documents',
    id,
    { inline },
    (contactId, query, options) =>
      getContactEmailDocuments(contactId, { ...query, inline }, options),
    enabled
  )
}
