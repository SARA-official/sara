/**
 * Read clients for the contact's activity and records: meetings, the typed timeline, linked
 * notes, linked records, closed tasks and documents from e-mail
 * (`apps/core/src/routes/contact-activity.ts`).
 *
 * Every page is parsed with its `@sara/contracts` schema. Core owns order, totals, coverage and
 * authorization; these clients only ask for a page and parse what came back. GET only.
 */

import {
  ContactsCalendarPageSchema,
  ContactsClosedTasksPageSchema,
  ContactsEmailDocumentsPageSchema,
  ContactsLinkedNotesPageSchema,
  ContactsLinkedRecordsPageSchema,
  ContactsTimelinePageSchema,
  type ContactsCalendarPage,
  type ContactsCalendarWhen,
  type ContactsClosedTasksPage,
  type ContactsEmailDocumentsPage,
  type ContactsLinkedNotesPage,
  type ContactsLinkedRecordsPage,
  type ContactsTimelinePage,
} from '@sara/contracts'
import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { runWithRequestDeadline, type RequestDeadlineOptions } from './request-deadline'
import { ContactsV2HttpError } from './contacts'

export type {
  ContactsCalendarPage,
  ContactsCalendarWhen,
  ContactsClosedTasksPage,
  ContactsEmailDocumentsPage,
  ContactsLinkedNotesPage,
  ContactsLinkedRecordsPage,
  ContactsTimelinePage,
}

export interface ContactActivityPageQuery {
  cursor?: string | null
  limit?: number
}

async function activityRead<T>(
  path: string,
  schema: { parse: (value: unknown) => T },
  options: RequestDeadlineOptions
): Promise<T> {
  return runWithRequestDeadline(
    { ...options, timeoutMessage: 'Loading contact activity timed out. Try again.' },
    async ({ signal, guard }) => {
      const headers = new Headers(await guard(getAuthHeaders()))
      headers.set('X-Contacts-Contract', 'sara.contacts.v2')
      const response = await fetch(`${getApiBaseUrl()}${path}`, {
        headers,
        signal,
        cache: 'no-store',
      })
      if (!response.ok) throw new ContactsV2HttpError(response.status)
      return schema.parse(await guard(response.json()))
    }
  )
}

function activityPath(
  id: string,
  suffix: string,
  query: ContactActivityPageQuery,
  extra: Record<string, string | undefined> = {}
): string {
  const params = new URLSearchParams({ limit: String(query.limit ?? 25) })
  if (query.cursor) params.set('cursor', query.cursor)
  for (const [key, value] of Object.entries(extra)) if (value) params.set(key, value)
  return `/api/contacts/${encodeURIComponent(id)}/${suffix}?${params.toString()}`
}

/** The viewer's zone, so each meeting links to its own day in the calendar. */
export function viewerTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined
  } catch {
    return undefined
  }
}

export function getContactCalendar(
  id: string,
  query: ContactActivityPageQuery & { when: ContactsCalendarWhen; timeZone?: string },
  options: RequestDeadlineOptions = {}
): Promise<ContactsCalendarPage> {
  return activityRead(
    activityPath(id, 'calendar', query, { when: query.when, time_zone: query.timeZone }),
    ContactsCalendarPageSchema,
    options
  )
}

export function getContactTimeline(
  id: string,
  query: ContactActivityPageQuery = {},
  options: RequestDeadlineOptions = {}
): Promise<ContactsTimelinePage> {
  return activityRead(activityPath(id, 'timeline', query), ContactsTimelinePageSchema, options)
}

export function getContactLinkedNotes(
  id: string,
  query: ContactActivityPageQuery = {},
  options: RequestDeadlineOptions = {}
): Promise<ContactsLinkedNotesPage> {
  return activityRead(
    activityPath(id, 'linked-notes', query),
    ContactsLinkedNotesPageSchema,
    options
  )
}

export function getContactLinkedRecords(
  id: string,
  query: ContactActivityPageQuery = {},
  options: RequestDeadlineOptions = {}
): Promise<ContactsLinkedRecordsPage> {
  return activityRead(
    activityPath(id, 'linked-records', query),
    ContactsLinkedRecordsPageSchema,
    options
  )
}

export function getContactClosedTasks(
  id: string,
  query: ContactActivityPageQuery = {},
  options: RequestDeadlineOptions = {}
): Promise<ContactsClosedTasksPage> {
  return activityRead(
    activityPath(id, 'closed-tasks', query),
    ContactsClosedTasksPageSchema,
    options
  )
}

export function getContactEmailDocuments(
  id: string,
  query: ContactActivityPageQuery & { inline?: 'exclude' | 'include' } = {},
  options: RequestDeadlineOptions = {}
): Promise<ContactsEmailDocumentsPage> {
  return activityRead(
    activityPath(id, 'email-documents', query, { inline: query.inline }),
    ContactsEmailDocumentsPageSchema,
    options
  )
}
