/**
 * Maintained contact groups (owner decision D5, migration M6).
 *
 * Core owns the catalogue, the membership and every count; these clients only parse what it
 * returned. Until M6 is applied every read answers `availability: 'schema_pending'` with an
 * unknown count — the UI says so rather than showing an empty list or a zero.
 */

import {
  ContactsContactGroupsSchema,
  ContactsGroupListSchema,
  ContactsGroupMembersSchema,
  ContactsGroupSchema,
  type ContactsContactGroups,
  type ContactsGroup,
  type ContactsGroupCreate,
  type ContactsGroupList,
  type ContactsGroupMembers,
  type ContactsGroupUpdate,
} from '@sara/contracts'
import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { runWithRequestDeadline, type RequestDeadlineOptions } from './request-deadline'
import { ContactsV2HttpError } from './contacts'
import { ContactRelationWriteError } from './contacts-relations'

export type {
  ContactsContactGroups,
  ContactsGroup,
  ContactsGroupList,
  ContactsGroupMembers,
} from '@sara/contracts'

async function groupsRead<T>(
  path: string,
  schema: { parse: (value: unknown) => T },
  options: RequestDeadlineOptions
): Promise<T> {
  return runWithRequestDeadline(
    { ...options, timeoutMessage: 'Loading contact groups timed out. Try again.' },
    async ({ signal, guard }) => {
      const headers = new Headers(await guard(getAuthHeaders()))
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

/** Failures keep Core's code (`schema_pending`, `version_conflict`, …) so a form can explain them. */
async function groupsWrite(
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown
): Promise<unknown> {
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
    throw new ContactRelationWriteError(
      0,
      'network',
      cause instanceof Error ? cause.message : 'Network error'
    )
  }
  if (response.status === 204) return null
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const error =
      payload && typeof payload === 'object' && 'error' in payload
        ? (payload as { error: unknown }).error
        : null
    const detail =
      error && typeof error === 'object' ? (error as Record<string, unknown>) : ({} as never)
    throw new ContactRelationWriteError(
      response.status,
      typeof detail.code === 'string' ? detail.code : `http_${response.status}`,
      typeof detail.message === 'string'
        ? detail.message
        : typeof error === 'string'
          ? error
          : response.statusText
    )
  }
  return payload
}

export function getContactGroups(
  query: { search?: string; includeArchived?: boolean; page?: number; pageSize?: number } = {},
  options: RequestDeadlineOptions = {}
): Promise<ContactsGroupList> {
  const params = new URLSearchParams({
    page: String(query.page ?? 1),
    page_size: String(query.pageSize ?? 25),
  })
  if (query.search?.trim()) params.set('search', query.search.trim())
  if (query.includeArchived) params.set('include_archived', 'true')
  return groupsRead(`/api/contacts/groups?${params}`, ContactsGroupListSchema, options)
}

export function getContactGroupMembers(
  groupId: string,
  query: { page?: number; pageSize?: number } = {},
  options: RequestDeadlineOptions = {}
): Promise<ContactsGroupMembers> {
  const params = new URLSearchParams({
    page: String(query.page ?? 1),
    page_size: String(query.pageSize ?? 25),
  })
  return groupsRead(
    `/api/contacts/groups/${encodeURIComponent(groupId)}/members?${params}`,
    ContactsGroupMembersSchema,
    options
  )
}

/** The groups one contact is in, paged, with the exact number it belongs to. */
export function getGroupsOfContact(
  contactId: string,
  query: { page?: number; pageSize?: number } = {},
  options: RequestDeadlineOptions = {}
): Promise<ContactsContactGroups> {
  const params = new URLSearchParams({
    page: String(query.page ?? 1),
    page_size: String(query.pageSize ?? 25),
  })
  return groupsRead(
    `/api/contacts/${encodeURIComponent(contactId)}/groups?${params}`,
    ContactsContactGroupsSchema,
    options
  )
}

export async function createContactGroup(input: ContactsGroupCreate): Promise<ContactsGroup> {
  return ContactsGroupSchema.parse(await groupsWrite('POST', '/api/contacts/groups', input))
}

export async function editContactGroup(
  groupId: string,
  input: ContactsGroupUpdate
): Promise<ContactsGroup> {
  return ContactsGroupSchema.parse(
    await groupsWrite('PATCH', `/api/contacts/groups/${encodeURIComponent(groupId)}`, input)
  )
}

export function addContactToGroup(contactId: string, groupId: string) {
  return groupsWrite(
    'PUT',
    `/api/contacts/${encodeURIComponent(contactId)}/groups/${encodeURIComponent(groupId)}`
  )
}

export function removeContactFromGroup(contactId: string, groupId: string) {
  return groupsWrite(
    'DELETE',
    `/api/contacts/${encodeURIComponent(contactId)}/groups/${encodeURIComponent(groupId)}`
  )
}
