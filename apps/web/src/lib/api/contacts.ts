/**
 * Contacts API Client
 *
 * Provides methods for interacting with the contacts API.
 * Supports CRUD operations for contact management.
 */

import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { runWithRequestDeadline, type RequestDeadlineOptions } from './request-deadline'
import { getCurrentTenantId } from './current-tenant'
import {
  ContactsV2CreateSchema,
  ContactsV2DetailsResponseSchema,
  ContactsV2MutationResultSchema,
  ContactsV2PatchSchema,
  ContactsV2FacetsResponseSchema,
  ContactsV2ListMailPageResponseSchema,
  ContactsV2ListOverviewResponseSchema,
  ContactsV2ListResponseSchema,
  ContactsV2OverviewResponseSchema,
  ContactsV2TrashResponseSchema,
  type ContactsV2ListQuerySchema,
} from '@sara/contracts'
import {
  ContactsV2BulkCapabilitiesSchema,
  ContactsV2BulkJobCreateSchema,
  ContactsV2BulkJobSchema,
  ContactsV2BulkOutcomePageSchema,
  ContactsV2ExportRequestSchema,
  ContactsV2FavouriteWriteSchema,
  ContactsV2SelectionCreateSchema,
  ContactsV2ViewPreferenceReadSchema,
  ContactsV2ViewPreferenceSchema,
  ContactsV2LabelCreateSchema,
  ContactsV2LabelReorderSchema,
  ContactsV2LabelUpdateSchema,
  type ContactsV2BulkOutcomeKindSchema,
} from '@sara/contracts'
import { z } from 'zod'

/** W03 grouping is additive to the list query; Core owns normalization and adjustments. */
export type ContactsV2ListQuery = z.input<typeof ContactsV2ListQuerySchema> & {
  group?: 'none' | 'alphabetical' | 'activity_age' | 'company' | 'favourites'
}
export type ContactsV2ListRead = z.output<typeof ContactsV2ListResponseSchema>
export type ContactsV2ListOverviewRead = z.output<typeof ContactsV2ListOverviewResponseSchema>
export type ContactsV2ListMailRead = z.output<typeof ContactsV2ListMailPageResponseSchema>
export type ContactsV2FacetsRead = z.output<typeof ContactsV2FacetsResponseSchema>
export type ContactsV2OverviewRead = z.output<typeof ContactsV2OverviewResponseSchema>
export type ContactsV2DetailRead = z.output<typeof ContactsV2DetailsResponseSchema>
export type ContactsV2TrashRead = z.output<typeof ContactsV2TrashResponseSchema>
/** W07 communication stays separate from the bounded legacy intelligence preview. */
export const ContactsV2CommunicationSectionSchema = z.enum([
  'messages',
  'threads',
  'workstreams',
  'cohorts',
  'connections',
])
export type ContactsV2CommunicationSection = z.output<typeof ContactsV2CommunicationSectionSchema>
export interface ContactsV2CommunicationQuery {
  section: ContactsV2CommunicationSection
  perspective: 'personal'
  account_ids?: string[]
  address_ids?: string[]
  from_date?: string
  to_date?: string
  time_zone?: string
  cursor?: string
  limit?: 25 | 50 | 100
}
const ContactsV2CommunicationReadSchema = z.object({
  scope: z.object({
    tenant_id: z.string(),
    principal_id: z.string(),
    workspace_id: z.string().nullable().optional(),
    perspective: z.literal('personal'),
    account_ids: z.array(z.string()),
    permission_revision: z.string(),
    applied_filters: z.record(z.string(), z.unknown()),
    relevance_policy: z.string().optional(),
    dedup_state: z.string().optional(),
  }),
  availability: z
    .object({ state: z.string(), reason_code: z.string().nullable().optional() })
    .optional(),
  coverage: z.object({
    quality: z.enum(['complete', 'partial', 'unknown']),
    reason_codes: z.array(z.string()),
    sources: z.array(
      z.object({ source: z.string(), quality: z.enum(['complete', 'partial', 'unknown']) })
    ),
    /** The period the mailboxes are complete for (decision D2); absent from older Core. */
    mail: z
      .object({
        quality: z.enum(['complete_since', 'partial', 'unknown']),
        since: z.string().nullable(),
        reason_code: z.string().nullable(),
        accounts: z.array(
          z.object({
            account_id: z.string(),
            provider: z.string(),
            quality: z.string(),
            since: z.string().nullable(),
            last_sync_at: z.string().nullable(),
          })
        ),
      })
      .optional(),
  }),
  freshness: z.object({
    state: z.enum(['current', 'stale', 'rebuilding']),
    source_watermark: z.string().nullable(),
    generated_at: z.string().nullable(),
  }),
  data: z
    .object({
      items: z.array(
        z.object({
          id: z.string(),
          kind: ContactsV2CommunicationSectionSchema,
          occurred_at: z.string(),
          subject: z.string().nullable(),
          direction: z.enum(['inbound', 'outbound', 'other', 'unknown']),
          message_count_in_scope: z.number().int().nonnegative().optional(),
          message_count_total: z.number().int().nonnegative().nullable().optional(),
          metric_scope: z.literal('filtered').optional(),
          evidence_href: z.string().nullable().optional(),
        })
      ),
      count: z.discriminatedUnion('relation', [
        z.object({ relation: z.literal('exact'), value: z.number().int().nonnegative() }),
        z.object({ relation: z.literal('lower_bound'), value: z.number().int().nonnegative() }),
        z.object({ relation: z.literal('unknown'), value: z.null() }),
      ]),
      page_info: z.object({
        mode: z.literal('cursor'),
        page_size: z.number().int().positive(),
        dataset_revision: z.string(),
        has_more: z.boolean(),
        next_cursor: z.string().nullable(),
      }),
    })
    .nullable(),
})
export type ContactsV2CommunicationRead = z.output<typeof ContactsV2CommunicationReadSchema>
export type ContactsV2ListItem = NonNullable<ContactsV2ListRead['data']>['items'][number]
export type ContactsV2Detail = NonNullable<ContactsV2DetailRead['data']>
export type ContactsV2PatchChanges = z.input<typeof ContactsV2PatchSchema>['changes']
export type ContactsV2MutationResult = z.output<typeof ContactsV2MutationResultSchema>
export type ContactsV2Label = z.infer<typeof ContactsV2LabelSchema>
export type ContactsV2ViewPreference = z.input<typeof ContactsV2ViewPreferenceSchema>
export type ContactsV2ViewPreferenceRead = z.output<typeof ContactsV2ViewPreferenceReadSchema>
export type ContactsV2Favourite = z.infer<typeof ContactsV2FavouriteSchema>
export type ContactsV2Selection = z.infer<typeof ContactsV2SelectionSchema>
export type ContactsV2BulkJob = z.output<typeof ContactsV2BulkJobSchema>
export type ContactsV2BulkOutcome = ContactsV2BulkJob['outcomes'][number]
export type ContactsV2BulkOutcomeKind = z.output<typeof ContactsV2BulkOutcomeKindSchema>
export type ContactsV2BulkOutcomePage = z.output<typeof ContactsV2BulkOutcomePageSchema>
export type ContactsV2BulkCapabilities = z.output<typeof ContactsV2BulkCapabilitiesSchema>
export type ContactsV2LabelCreate = z.input<typeof ContactsV2LabelCreateSchema>
export type ContactsV2LabelUpdate = z.input<typeof ContactsV2LabelUpdateSchema>
export type ContactsV2SelectionCreate = z.input<typeof ContactsV2SelectionCreateSchema>
export type ContactsV2BulkJobCreate = z.input<typeof ContactsV2BulkJobCreateSchema>
export type ContactsV2ExportRequest = z.input<typeof ContactsV2ExportRequestSchema>

/** Mirrors `ContactsV2FacetKeySchema`; `group` is a maintained contact group (F-3/M6). */
export type ContactsV2FacetKey = 'company' | 'initiative' | 'hat' | 'label' | 'group' | 'tag'
export interface ContactsV2FacetQuery {
  activity?: 'active' | 'inactive' | 'all'
  facet: ContactsV2FacetKey
  search?: string
  /** Only these values: names the chips of a filter that came from the URL. */
  keys?: readonly string[]
  page?: number
  page_size?: 25 | 50 | 100
  cursor?: string
}

const ContactsV2LabelSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  color_key: z.string(),
  sort_order: z.number(),
  archived_at: z.string().nullable(),
  version: z.number(),
  contact_count: z.number().int().nonnegative().optional(),
  company_count: z.number().int().nonnegative().optional(),
})
const ContactsV2LabelsResponseSchema = z.object({ items: z.array(ContactsV2LabelSchema) })
const ContactsV2FavouriteSchema = z.object({
  is_favourite: z.boolean(),
  record_version: z.number(),
})
const ContactsV2SelectionSchema = z.object({
  token: z.string(),
  target_count: z.number(),
  expires_at: z.string(),
  query_hash: z.string(),
  mode: z.enum(['current_page', 'entire_query']),
})
/**
 * A failed Contacts request: the HTTP status and, when Core sent one, its error code
 * (`{ error: 'code' }` or `{ error: { code, message } }`) and message, so the UI can say what
 * happened and offer the action Core allows instead of a generic failure.
 */
export class ContactsV2HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | null = null,
    public readonly detail: string | null = null,
    public readonly body: Record<string, unknown> | null = null
  ) {
    super(`Contacts read failed (${status})`)
  }
}

/** Reads Core's error body without ever failing on a body that is not JSON. */
export async function contactsV2Failure(response: Response): Promise<ContactsV2HttpError> {
  let code: string | null = null
  let detail: string | null = null
  let body: Record<string, unknown> | null = null
  try {
    const parsed = (await response.json()) as unknown
    if (parsed && typeof parsed === 'object') {
      body = parsed as Record<string, unknown>
      const error = body.error as { code?: unknown; message?: unknown } | string | undefined
      if (typeof error === 'string') code = error
      else if (error && typeof error === 'object') {
        if (typeof error.code === 'string') code = error.code
        if (typeof error.message === 'string') detail = error.message
      }
    }
  } catch {
    // The status stays the truthful signal.
  }
  return new ContactsV2HttpError(response.status, code, detail, body)
}

async function contactsV2Read<T>(
  path: string,
  schema: { parse: (value: unknown) => T },
  options: RequestDeadlineOptions
): Promise<T> {
  return runWithRequestDeadline(
    { ...options, timeoutMessage: 'Loading contacts timed out. Try again.' },
    async ({ signal, guard }) => {
      const headers = new Headers(await guard(getAuthHeaders()))
      headers.set('X-Contacts-Contract', 'sara.contacts.v2')
      const response = await fetch(`${getApiBaseUrl()}${path}`, {
        headers,
        signal,
        cache: 'no-store',
      })
      if (!response.ok) throw await contactsV2Failure(response)
      return schema.parse(await guard(response.json()))
    }
  )
}

async function contactsV2Write<T>(
  path: string,
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  schema: { parse: (value: unknown) => T },
  body?: unknown,
  options: RequestDeadlineOptions = {}
): Promise<T> {
  return runWithRequestDeadline(
    { ...options, timeoutMessage: 'Saving contacts timed out. Try again.' },
    async ({ signal, guard }) => {
      const headers = new Headers(await guard(getAuthHeaders()))
      headers.set('X-Contacts-Contract', 'sara.contacts.v2')
      if (body !== undefined) headers.set('Content-Type', 'application/json')
      const response = await fetch(`${getApiBaseUrl()}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      })
      if (!response.ok) throw await contactsV2Failure(response)
      if (response.status === 204) return undefined as T
      return schema.parse(await guard(response.json()))
    }
  )
}

function contactsV2ListParams(query: ContactsV2ListQuery): URLSearchParams {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) value.forEach((item) => params.append(key, String(item)))
    else if (value !== undefined && value !== null) params.set(key, String(value))
  }
  return params
}

/** W03 list reads include server-computed rail facets and ordered grouping. */
export function getContactsV2ListOverview(
  query: ContactsV2ListQuery,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2ListOverviewRead> {
  return contactsV2Read(
    `/api/contacts/overview?${contactsV2ListParams(query)}`,
    ContactsV2ListOverviewResponseSchema,
    options
  )
}

export function getContactsV2ListMail(
  query: ContactsV2ListQuery,
  contactIds: readonly string[],
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2ListMailRead> {
  const params = contactsV2ListParams({ ...query, mail_metrics: 'deferred' })
  for (const id of contactIds) params.append('contact_id', id)
  return contactsV2Read(
    `/api/contacts/list-mail?${params}`,
    ContactsV2ListMailPageResponseSchema,
    options
  )
}

/** Filter catalog search is paginated by Core; the browser never filters a partial catalog. */
export function getContactsV2FacetSearch(
  query: ContactsV2FacetQuery,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2FacetsRead> {
  const params = new URLSearchParams({ facet: query.facet })
  if (query.activity) params.set('activity', query.activity)
  if (query.search) params.set('search', query.search)
  for (const key of query.keys ?? []) params.append('keys', key)
  if (query.page) params.set('page', String(query.page))
  if (query.page_size) params.set('page_size', String(query.page_size))
  if (query.cursor) params.set('cursor', query.cursor)
  return contactsV2Read(`/api/contacts/facets?${params}`, ContactsV2FacetsResponseSchema, options)
}

export function getContactsV2Detail(
  id: string,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2DetailRead> {
  return contactsV2Read(
    `/api/contacts/${encodeURIComponent(id)}/details`,
    ContactsV2DetailsResponseSchema,
    options
  )
}

export function getContactsV2Communication(
  id: string,
  query: ContactsV2CommunicationQuery,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2CommunicationRead> {
  const params = new URLSearchParams({
    section: query.section,
    perspective: query.perspective,
    limit: String(query.limit ?? 25),
  })
  for (const accountId of query.account_ids ?? []) params.append('account_ids', accountId)
  for (const addressId of query.address_ids ?? []) params.append('address_ids', addressId)
  if (query.from_date) params.set('from_date', query.from_date)
  if (query.to_date) params.set('to_date', query.to_date)
  if (query.time_zone && (query.from_date || query.to_date))
    params.set('time_zone', query.time_zone)
  if (query.cursor) params.set('cursor', query.cursor)
  return contactsV2Read(
    `/api/contacts/${encodeURIComponent(id)}/communication?${params}`,
    ContactsV2CommunicationReadSchema,
    options
  )
}

/** Trash availability, restore capability, deadline, and total come only from Core. */
export function getContactsV2Trash(
  page = 1,
  pageSize = 25,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2TrashRead> {
  const params = new URLSearchParams({ page: String(page), page_size: String(pageSize) })
  return contactsV2Read(`/api/contacts/trash?${params}`, ContactsV2TrashResponseSchema, options)
}

const ContactsV2LifecycleResultSchema = z.object({
  id: z.string().uuid(),
  record_version: z.number().int().nonnegative(),
  deleted_at: z.string().nullable(),
  deleted_by: z.string().uuid().nullable(),
  purge_at: z.string().nullable(),
})
export type ContactsV2LifecycleResult = z.output<typeof ContactsV2LifecycleResultSchema>

export function deleteContactsV2(
  id: string,
  expectedVersion: number,
  options: RequestDeadlineOptions = {}
): Promise<void> {
  return contactsV2Write(
    `/api/contacts/${encodeURIComponent(id)}`,
    'DELETE',
    z.void(),
    { expected_version: expectedVersion },
    options
  )
}

export function restoreContactsV2(
  id: string,
  expectedVersion: number,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2LifecycleResult> {
  return contactsV2Write(
    `/api/contacts/${encodeURIComponent(id)}/restore`,
    'POST',
    ContactsV2LifecycleResultSchema,
    { expected_version: expectedVersion },
    options
  )
}

export function setContactActive(id: string, isActive: boolean) {
  return contactsV2Write(
    `/api/contacts/${encodeURIComponent(id)}/active`,
    'PUT',
    z.object({ id: z.string().uuid(), is_active: z.boolean() }),
    { is_active: isActive }
  )
}

/** Quick peek uses the canonical overview read, not row metadata or a second summary. */
export function getContactsV2Overview(
  id: string,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2OverviewRead> {
  return contactsV2Read(
    `/api/contacts/${encodeURIComponent(id)}/overview`,
    ContactsV2OverviewResponseSchema,
    options
  )
}

export function getContactsV2Labels(
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2Label[]> {
  return contactsV2Read('/api/contacts/labels', ContactsV2LabelsResponseSchema, options).then(
    (read) => read.items
  )
}

export function createContactsV2Label(
  input: ContactsV2LabelCreate,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2Label> {
  return contactsV2Write(
    '/api/contacts/labels',
    'POST',
    ContactsV2LabelSchema,
    ContactsV2LabelCreateSchema.parse(input),
    options
  )
}

export function updateContactsV2Label(
  id: string,
  input: ContactsV2LabelUpdate,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2Label> {
  return contactsV2Write(
    `/api/contacts/labels/${encodeURIComponent(id)}`,
    'PATCH',
    ContactsV2LabelSchema,
    ContactsV2LabelUpdateSchema.parse(input),
    options
  )
}

export function setContactsV2LabelMembership(
  contactId: string,
  labelId: string,
  assigned: boolean,
  options: RequestDeadlineOptions = {}
): Promise<{ contact_id: string; label_id: string; assigned: boolean }> {
  const schema = z.object({
    contact_id: z.string().uuid(),
    label_id: z.string().uuid(),
    assigned: z.boolean(),
  })
  return contactsV2Write(
    `/api/contacts/${encodeURIComponent(contactId)}/labels/${encodeURIComponent(labelId)}`,
    assigned ? 'PUT' : 'DELETE',
    schema,
    undefined,
    options
  )
}

export function getContactsV2Preferences(
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2ViewPreferenceRead> {
  return contactsV2Read('/api/contacts/preferences', ContactsV2ViewPreferenceReadSchema, options)
}

/** `choices` is read-only and is never sent back. */
export function updateContactsV2Preferences(
  input: ContactsV2ViewPreference | ContactsV2ViewPreferenceRead,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2ViewPreferenceRead> {
  const stored: Record<string, unknown> = { ...input }
  delete stored.choices
  return contactsV2Write(
    '/api/contacts/preferences',
    'PUT',
    ContactsV2ViewPreferenceReadSchema,
    ContactsV2ViewPreferenceSchema.parse(stored),
    options
  )
}

/**
 * Moves the whole label catalogue in one versioned write. Core refuses the order when a version
 * changed or a label was added or removed elsewhere (409), and then nothing moves.
 */
export function reorderContactsV2Labels(
  items: ReadonlyArray<{ id: string; expected_version: number }>,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2Label[]> {
  return contactsV2Write(
    '/api/contacts/labels/order',
    'PUT',
    ContactsV2LabelsResponseSchema,
    ContactsV2LabelReorderSchema.parse({ items }),
    options
  ).then((read) => read.items)
}

export function getContactsV2Favourite(
  contactId: string,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2Favourite> {
  return contactsV2Read(
    `/api/contacts/${encodeURIComponent(contactId)}/favourite`,
    ContactsV2FavouriteSchema,
    options
  )
}

export function setContactsV2Favourite(
  contactId: string,
  input: z.input<typeof ContactsV2FavouriteWriteSchema>,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2Favourite> {
  return contactsV2Write(
    `/api/contacts/${encodeURIComponent(contactId)}/favourite`,
    'PUT',
    ContactsV2FavouriteSchema,
    ContactsV2FavouriteWriteSchema.parse(input),
    options
  )
}

export function createContactsV2Selection(
  input: ContactsV2SelectionCreate,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2Selection> {
  return contactsV2Write(
    '/api/contacts/selections',
    'POST',
    ContactsV2SelectionSchema,
    ContactsV2SelectionCreateSchema.parse(input),
    options
  )
}

export function createContactsV2BulkJob(
  input: ContactsV2BulkJobCreate,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2BulkJob> {
  return contactsV2Write(
    '/api/contacts/bulk-jobs',
    'POST',
    ContactsV2BulkJobSchema,
    ContactsV2BulkJobCreateSchema.parse(input),
    options
  )
}

export function getContactsV2BulkJob(
  id: string,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2BulkJob> {
  return contactsV2Read(
    `/api/contacts/bulk-jobs/${encodeURIComponent(id)}`,
    ContactsV2BulkJobSchema,
    options
  )
}

/** Which bulk operations this principal can start now, and Core's reason when one cannot. */
export function getContactsV2BulkCapabilities(
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2BulkCapabilities> {
  return contactsV2Read(
    '/api/contacts/bulk-capabilities',
    ContactsV2BulkCapabilitiesSchema,
    options
  )
}

/** One page of a job's outcomes, optionally only some kinds, with the exact matching total. */
export function getContactsV2BulkOutcomes(
  id: string,
  query: { outcomes?: readonly ContactsV2BulkOutcomeKind[]; after?: string | null; limit?: number },
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2BulkOutcomePage> {
  const params = new URLSearchParams({ limit: String(query.limit ?? 50) })
  for (const outcome of query.outcomes ?? []) params.append('outcome', outcome)
  if (query.after) params.set('after', query.after)
  return contactsV2Read(
    `/api/contacts/bulk-jobs/${encodeURIComponent(id)}/outcomes?${params}`,
    ContactsV2BulkOutcomePageSchema,
    options
  )
}

export function advanceContactsV2BulkJob(
  id: string,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2BulkJob> {
  return contactsV2Write(
    `/api/contacts/bulk-jobs/${encodeURIComponent(id)}/advance`,
    'POST',
    ContactsV2BulkJobSchema,
    undefined,
    options
  )
}

/** W05 review transport. Core owns matching, parsing, progress, versions, and outcomes. */
export type ContactsReviewPage<T> = {
  items: T[]
  total: number
  /** Duplicates only: pairs not dismissed on unchanged evidence. */
  open_total?: number
  page: number
  page_size: number
  next_cursor?: string | null
  scope?: unknown
  availability?: unknown
  coverage?: unknown
  freshness?: unknown
  server_now?: string
}
export type ContactsUnmatchedAddress = {
  record_kind: 'unmatched_address'
  address_ref: string
  address: string
  display_name_from_source: string | null
  source_refs: Array<{
    source_type: string
    account_id: string
    provider: string
    thread_count: number
    message_count: number
    sync_states: string[]
  }>
  candidate_refs: string[]
  name_quality: unknown
  matching_suggestions: Array<{ contact_id: string; evidence: unknown[]; confidence?: number }>
  disposition: 'pending' | 'linked' | 'created_contact' | 'classified' | 'ignored'
  version: number
  available_actions: Array<'create' | 'link' | 'classify' | 'ignore' | 'reopen'>
}
export type ContactsImportJob = {
  id: string
  job_id: string
  columns: string[]
  status: 'pending' | 'running' | 'complete' | 'failed' | 'partial'
  total: number
  completed: number
  succeeded: number
  failed: number
  row_errors: Array<{ row: number; message: string; fields?: string[] }>
  outcomes: Array<{ row: number; status: 'succeeded' | 'failed' | 'skipped'; message?: string }>
  error?: string | null
  mapping?: Record<string, string>
  preview?: Array<Record<string, unknown>>
}
export type ContactsDuplicateGroup = {
  id: string
  contact_ids: [string, string]
  input_fingerprint: string
  decision_version: number | null
  review_reason: string | null
  evidence: Array<{ kind: string; label: string; detail: string; source_ref?: string }>
  confidence: 'high' | 'medium' | 'low' | 'unknown'
  status: 'pending' | 'dismissed' | 'merged'
  versions: Record<string, number>
}

async function contactsReviewRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(await getAuthHeaders())
  headers.set('X-Contacts-Contract', 'sara.contacts.v2')
  if (init.body && !(init.body instanceof FormData)) headers.set('Content-Type', 'application/json')
  const response = await fetch(`${getApiBaseUrl()}${path}`, { ...init, headers, cache: 'no-store' })
  if (!response.ok) throw await contactsV2Failure(response)
  return (await response.json()) as T
}

export function getContactsUnmatched(
  query: { page?: number; page_size?: number; cursor?: string } = {}
) {
  const params = new URLSearchParams({
    page: String(query.page ?? 1),
    page_size: String(query.page_size ?? 50),
  })
  if (query.cursor) params.set('cursor', query.cursor)
  return contactsReviewRequest<ContactsReviewPage<ContactsUnmatchedAddress>>(
    `/api/contacts/unmatched?${params}`
  )
}
export function startContactsImport(file: File, mapping?: Record<string, string>) {
  const body = new FormData()
  body.set('file', file)
  if (mapping) body.set('mapping', JSON.stringify(mapping))
  return contactsReviewRequest<ContactsImportJob>('/api/contacts/import', { method: 'POST', body })
}
export function getContactsImportJob(id: string) {
  return contactsReviewRequest<ContactsImportJob>(
    `/api/contacts/import/jobs/${encodeURIComponent(id)}`
  )
}
export function updateContactsImportMapping(id: string, mapping: Record<string, string>) {
  return contactsReviewRequest<ContactsImportJob>(
    `/api/contacts/import/jobs/${encodeURIComponent(id)}/mapping`,
    { method: 'PUT', body: JSON.stringify({ mapping }) }
  )
}
export function previewContactsImport(id: string) {
  return contactsReviewRequest<ContactsImportJob>(
    `/api/contacts/import/jobs/${encodeURIComponent(id)}/preview`,
    { method: 'POST' }
  )
}
export function confirmContactsImport(id: string, requestId: string) {
  return contactsReviewRequest<ContactsImportJob>(
    `/api/contacts/import/jobs/${encodeURIComponent(id)}/confirm`,
    { method: 'POST', body: JSON.stringify({ request_id: requestId }) }
  )
}
export function getContactsDuplicateGroups(query: { page?: number; page_size?: number } = {}) {
  const params = new URLSearchParams({
    page: String(query.page ?? 1),
    page_size: String(query.page_size ?? 50),
  })
  return contactsReviewRequest<ContactsReviewPage<ContactsDuplicateGroup>>(
    `/api/contacts/duplicates?${params}`
  )
}
export function decideContactsDuplicate(input: {
  contact_ids: [string, string]
  input_fingerprint: string
  expected_version: number | null
  action: 'dismiss' | 'reopen'
  reason?: string
}) {
  return contactsReviewRequest<ContactsDuplicateGroup>('/api/contacts/duplicates/decisions', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function requestContactsV2Export(
  input: ContactsV2ExportRequest,
  options: RequestDeadlineOptions = {}
): Promise<Blob> {
  const body = ContactsV2ExportRequestSchema.parse(input)
  return runWithRequestDeadline(
    { ...options, timeoutMessage: 'Export timed out. Try again.' },
    async ({ signal, guard }) => {
      const headers = new Headers(await guard(getAuthHeaders()))
      headers.set('Content-Type', 'application/json')
      headers.set('X-Contacts-Contract', 'sara.contacts.v2')
      const response = await fetch(`${getApiBaseUrl()}/api/contacts/export`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      })
      if (!response.ok) throw await contactsV2Failure(response)
      return guard(response.blob())
    }
  )
}

/** Create through the v2 contract; Core derives the tenant from the session, never from the body. */
export function createContactsV2(
  input: Omit<z.input<typeof ContactsV2CreateSchema>, 'request_id' | 'idempotency_key'>,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2MutationResult> {
  const key = crypto.randomUUID()
  return contactsV2Write(
    '/api/contacts',
    'POST',
    ContactsV2MutationResultSchema,
    ContactsV2CreateSchema.parse({ ...input, request_id: key, idempotency_key: key }),
    options
  )
}

/** Serialize only explicit changes; omitted fields remain owned by the server and unknown fields survive. */
export async function patchContactsV2(
  id: string,
  changes: ContactsV2PatchChanges,
  expectedVersion: number,
  options: RequestDeadlineOptions = {}
): Promise<ContactsV2MutationResult> {
  const body = ContactsV2PatchSchema.parse({
    request_id: crypto.randomUUID(),
    idempotency_key: crypto.randomUUID(),
    expected_version: expectedVersion,
    changes,
  })
  return runWithRequestDeadline(
    { ...options, timeoutMessage: 'Saving contact timed out. Try again.' },
    async ({ signal, guard }) => {
      const headers = new Headers(await guard(getAuthHeaders()))
      headers.set('Content-Type', 'application/json')
      headers.set('X-Contacts-Contract', 'sara.contacts.v2')
      const response = await fetch(`${getApiBaseUrl()}/api/contacts/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(body),
        signal,
      })
      if (!response.ok) throw await contactsV2Failure(response)
      return ContactsV2MutationResultSchema.parse(await guard(response.json()))
    }
  )
}

export async function getTenantId(): Promise<string | null> {
  return getCurrentTenantId()
}

// Contact interfaces matching backend
export interface Contact {
  is_active?: boolean
  id: string
  tenant_id: string
  title_before?: string | null
  first_name: string
  last_name: string
  title_after?: string | null
  avatar_url?: string | null
  contacts?: {
    email?: string | null
    phone?: string | null
    role?: string | null
    emails?: unknown
  }
  linkedin_url?: string | null
  formality: 'du' | 'Sie' | 'unknown'
  preferred_language: 'de' | 'en' | 'fr' | 'es' | 'it' | 'unknown'
  gender?: 'male' | 'female' | 'non-binary' | 'other' | 'unknown'
  company_id?: string | null
  tags?: Record<string, string[]>
  notes?: string | null
  created_at: string
  updated_at: string
  deleted_at: string | null
}

export interface CreateContactInput {
  tenant_id: string
  title_before?: string | null
  first_name: string
  last_name: string
  title_after?: string | null
  email?: string | null
  phone?: string | null
  linkedin_url?: string | null
  role?: string | null
  company_id?: string | null
  formality?: 'du' | 'Sie' | 'unknown'
  preferred_language?: 'de' | 'en' | 'fr' | 'es' | 'it' | 'unknown'
  gender?: 'male' | 'female' | 'non-binary' | 'other' | 'unknown'
}

export interface ContactFilters {
  activity?: 'active' | 'inactive' | 'all'
  tenant_id?: string
  search?: string
  project?: string
  company?: string
  introducedBy?: string
  tags?: string[]
  formality?: 'du' | 'Sie' | 'unknown'
  page?: number
  pageSize?: number
  sortBy?: 'created_at' | 'updated_at' | 'last_name'
  sortOrder?: 'asc' | 'desc'
}

export interface ContactListResponse {
  people: Contact[]
  /** Compatibility alias for older component callers. */
  data: Contact[]
  total: number
  page: number
  pageSize: number
  hasNextPage: boolean
}

export interface ContactFilterOptionsResponse {
  contacts: Array<{
    id: string
    first_name: string
    last_name: string
    email: string | null
  }>
  contactTotal: number
  tags: Array<{ value: string; count: number }>
  tagTotal: number
  limit: number
}

export async function findContactsByEmails(emails: string[]): Promise<Contact[]> {
  const normalizedEmails = emails.map((value) => value.trim()).filter(Boolean)
  if (normalizedEmails.length === 0) return []

  const params = new URLSearchParams()
  params.set('emails', normalizedEmails.join(','))

  const response = await fetch(
    `${getApiBaseUrl()}/api/contacts/lookup-by-email?${params.toString()}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )

  if (!response.ok) {
    throw new Error(`Failed to lookup contacts by email: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Get contacts with pagination and filtering
 */
export async function getContactsEnhanced(
  filters?: ContactFilters,
  options: RequestDeadlineOptions = {}
): Promise<ContactListResponse> {
  const params = new URLSearchParams()
  if (filters?.activity) params.set('activity', filters.activity)
  if (filters?.tenant_id) params.set('tenant_id', filters.tenant_id)
  if (filters?.search) params.set('search', filters.search)
  if (filters?.project) params.set('projectId', filters.project)
  if (filters?.company) params.set('companyId', filters.company)
  if (filters?.introducedBy) params.set('introducedBy', filters.introducedBy)
  if (filters?.tags?.length) params.set('tags', filters.tags.join(','))
  if (filters?.formality) params.set('formality', filters.formality)
  if (filters?.page) params.set('page', filters.page.toString())
  if (filters?.pageSize) params.set('pageSize', filters.pageSize.toString())
  if (filters?.sortBy) params.set('sortBy', filters.sortBy)
  if (filters?.sortOrder) params.set('sortOrder', filters.sortOrder)

  /*
   * Bounded, and bounded around the whole call rather than only the network part.
   *
   * `getAuthHeaders()` is awaited before the request is even issued; a token refresh that never
   * settles pins this promise open just as effectively as a hung socket, and a signal handed only
   * to `fetch` would not touch it. Both go through the same deadline.
   */
  const payload = await runWithRequestDeadline(
    {
      ...options,
      timeoutMessage: 'Loading contacts timed out. Check your connection and try again.',
    },
    async ({ signal, guard }) => {
      const headers = await guard(getAuthHeaders())
      const fetched = await fetch(
        `${getApiBaseUrl()}/api/contacts-enhanced/enriched?${params.toString()}`,
        { headers, signal }
      )

      if (!fetched.ok) {
        throw new Error(`Failed to fetch contacts: ${fetched.statusText}`)
      }

      return (await fetched.json()) as {
        people?: unknown
        total?: unknown
        page?: unknown
        pageSize?: unknown
        hasNextPage?: unknown
      }
    }
  )
  const contacts = Array.isArray(payload.people) ? payload.people : []
  return {
    people: contacts,
    data: contacts,
    total: Number(payload.total) || 0,
    page: Number(payload.page) || filters?.page || 1,
    pageSize: Number(payload.pageSize) || filters?.pageSize || 50,
    hasNextPage:
      typeof payload.hasNextPage === 'boolean'
        ? payload.hasNextPage
        : (Number(payload.page) || 1) * (Number(payload.pageSize) || 50) <
          (Number(payload.total) || 0),
  }
}

export async function getContactFilterOptions(options?: {
  activity?: 'active' | 'inactive' | 'all'
  contactSearch?: string
  tagSearch?: string
  limit?: number
}): Promise<ContactFilterOptionsResponse> {
  const params = new URLSearchParams()
  if (options?.activity) params.set('activity', options.activity)
  if (options?.contactSearch?.trim()) params.set('contactSearch', options.contactSearch.trim())
  if (options?.tagSearch?.trim()) params.set('tagSearch', options.tagSearch.trim())
  params.set('limit', String(Math.min(50, Math.max(1, options?.limit ?? 25))))

  const response = await fetch(
    `${getApiBaseUrl()}/api/contacts-enhanced/filter-options?${params.toString()}`,
    { headers: await getAuthHeaders(), cache: 'no-store' }
  )
  if (!response.ok) {
    throw new Error(`Failed to fetch contact filter options: ${response.statusText}`)
  }
  return response.json()
}

/**
 * Get a single contact by ID
 */
export async function getContactById(id: string): Promise<Contact> {
  const response = await fetch(`${getApiBaseUrl()}/api/contacts/${id}`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch contact: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Get contact details with relations
 */
export async function getContactDetails(
  id: string
): Promise<Contact & { relations?: any[]; interactions?: any[] }> {
  const response = await fetch(`${getApiBaseUrl()}/api/contacts/${id}/details`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch contact details: ${response.statusText}`)
  }

  return response.json()
}

const LegacyContactSnapshotSchema = z.object({
  id: z.string(),
  summary: z.string().nullable(),
  next_action: z.string().nullable(),
  created_at: z.string(),
})

export type LegacyContactSnapshot = z.output<typeof LegacyContactSnapshotSchema>

/** Historical AI snapshots remain on the legacy read route during the v2 cutover. */
export async function getLegacyContactSnapshots(id: string): Promise<LegacyContactSnapshot[]> {
  const tenantId = await getTenantId()
  if (!tenantId) throw new Error('No active workspace')
  const params = new URLSearchParams({ tenant_id: tenantId, limit: '100' })
  const response = await fetch(
    `${getApiBaseUrl()}/api/contacts/${encodeURIComponent(id)}/snapshots?${params}`,
    { headers: await getAuthHeaders(), cache: 'no-store' }
  )
  if (!response.ok) throw new ContactsV2HttpError(response.status)
  return z.array(LegacyContactSnapshotSchema).parse(await response.json())
}

/**
 * Create a new contact
 */
export async function createContact(input: CreateContactInput): Promise<Contact> {
  const response = await fetch(`${getApiBaseUrl()}/api/contacts`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })

  if (!response.ok) {
    const errorData = await response
      .json()
      .catch(() => ({ error: { message: response.statusText } }))
    throw new Error(errorData.error?.message || `Failed to create contact: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Update contact formality
 */
export async function updateContactFormality(
  id: string,
  formality: 'du' | 'Sie' | 'unknown'
): Promise<Contact> {
  const response = await fetch(`${getApiBaseUrl()}/api/contacts/${id}/formality`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ formality }),
  })

  if (!response.ok) {
    throw new Error(`Failed to update formality: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Get contact relations
 */
export async function getContactRelations(id: string, tenantId?: string): Promise<any[]> {
  const params = tenantId ? `?tenant_id=${tenantId}` : ''
  const response = await fetch(`${getApiBaseUrl()}/api/contacts/${id}/relations${params}`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch relations: ${response.statusText}`)
  }

  return response.json()
}

export async function getHatContacts(hatId: string): Promise<Contact[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}/contacts`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch hat contacts: ${response.statusText}`)
  }

  return response.json()
}

export async function addContactToHat(
  hatId: string,
  contactId: string,
  roleInContext?: string
): Promise<{ success: boolean }> {
  const response = await fetch(`${getApiBaseUrl()}/api/hats/${hatId}/contacts`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({
      contact_id: contactId,
      ...(roleInContext ? { role_in_context: roleInContext } : {}),
    }),
  })

  if (!response.ok) {
    const errorData = await response
      .json()
      .catch(() => ({ error: { message: response.statusText } }))
    throw new Error(
      errorData.error?.message || `Failed to add contact to hat: ${response.statusText}`
    )
  }

  return response.json()
}

// Contact relations (`/api/contacts/relations`). Core takes the tenant from the token and names
// the two contacts `contact_id` / `related_contact_id`; the Relationships tab writes through
// `recordContactRelation` & co. in `./contacts-relations`, which keep Core's error codes.
export interface ContactRelation {
  id: string
  contact_id: string
  related_contact_id: string
  type: 'introduced_by' | 'dislikes' | 'collaborator' | 'referred_by' | 'gatekeeper_for'
  weight?: number | null
  notes?: string | null
  created_at: string
  updated_at: string
  version?: string
}

export interface CreateRelationInput {
  /** The contact the type is said of: `contact_id` was introduced by `related_contact_id`. */
  contact_id: string
  related_contact_id: string
  type: 'introduced_by' | 'dislikes' | 'collaborator' | 'referred_by' | 'gatekeeper_for'
  weight?: number
  notes?: string | null
}

export interface UpdateRelationInput {
  type?: 'introduced_by' | 'dislikes' | 'collaborator' | 'referred_by' | 'gatekeeper_for'
  weight?: number
  /** `null` clears the note. */
  notes?: string | null
  /** Both, reversed, turn the stored edge around; the pair itself cannot change. */
  contact_id?: string
  related_contact_id?: string
}

async function contactRelationFailure(response: Response, action: string): Promise<Error> {
  const errorData = await response.json().catch(() => ({ error: { message: response.statusText } }))
  const message = typeof errorData?.error === 'string' ? errorData.error : errorData?.error?.message
  return new Error(message || `Failed to ${action} relation: ${response.statusText}`)
}

/**
 * Create a contact relation
 */
export async function createContactRelation(input: CreateRelationInput): Promise<ContactRelation> {
  const response = await fetch(`${getApiBaseUrl()}/api/contacts/relations`, {
    method: 'POST',
    headers: {
      ...(await getAuthHeaders()),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  })

  if (!response.ok) throw await contactRelationFailure(response, 'create')

  return response.json()
}

/**
 * Update a contact relation
 */
export async function updateContactRelation(
  relationId: string,
  input: UpdateRelationInput
): Promise<ContactRelation> {
  const response = await fetch(`${getApiBaseUrl()}/api/contacts/relations/${relationId}`, {
    method: 'PATCH',
    headers: {
      ...(await getAuthHeaders()),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  })

  if (!response.ok) throw await contactRelationFailure(response, 'update')

  return response.json()
}

/**
 * Delete a contact relation
 */
export async function deleteContactRelation(relationId: string): Promise<void> {
  const headers = new Headers(await getAuthHeaders())
  headers.delete('Content-Type')

  const response = await fetch(`${getApiBaseUrl()}/api/contacts/relations/${relationId}`, {
    method: 'DELETE',
    headers,
  })

  if (!response.ok && response.status !== 204)
    throw await contactRelationFailure(response, 'delete')
}

interface ContactAvatarWebCandidate {
  id: string
  image_url: string
  source: 'external_contact' | 'gravatar' | 'serper' | 'duckduckgo'
  label: string
  confidence: number
  query?: string
  source_page_url?: string | null
}

interface ContactAvatarMailCandidate {
  source: 'mail'
  asset_id: string | null
  email_attachment_id: string
  email_message_id: string
  filename: string | null
  mime: string
  is_inline: boolean
  sent_at: string | null
  subject: string | null
  filename_mentions_contact: boolean
  preview_url: string | null
}

export type ContactAvatarCandidate = ContactAvatarWebCandidate | ContactAvatarMailCandidate

export interface ContactAvatarCandidatesResponse {
  full_name: string
  company: string | null
  email: string | null
  has_serper: boolean
  candidates: ContactAvatarCandidate[]
  mail_images_unavailable?: { count: number; reasons: Record<string, number> }
}

export async function getContactAvatarCandidates(
  contactId: string
): Promise<ContactAvatarCandidatesResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/contacts/${contactId}/avatar-candidates`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) throw await contactsV2Failure(response)

  return response.json()
}

export async function uploadContactAvatar(
  contactId: string,
  file: File
): Promise<{
  avatar_url: string
  dam_asset_id: string | null
  source: string
}> {
  const headers = new Headers(await getAuthHeaders())
  // Let browser set multipart boundary automatically.
  headers.delete('Content-Type')

  const formData = new FormData()
  formData.append('file', file)

  const response = await fetch(`${getApiBaseUrl()}/api/contacts/${contactId}/avatar`, {
    method: 'POST',
    headers,
    body: formData,
  })

  if (!response.ok) throw await contactsV2Failure(response)

  return response.json()
}

type ContactAvatarCrop = { zoom?: number; offset_x?: number; offset_y?: number }

export function setContactAvatarFromUrl(
  contactId: string,
  imageUrl: string,
  source: string,
  crop?: ContactAvatarCrop
) {
  return setContactAvatarFromSuggestion(contactId, { image_url: imageUrl, source }, crop)
}

export function setContactAvatarFromAsset(
  contactId: string,
  assetId: string | { email_attachment_id: string },
  crop?: ContactAvatarCrop
) {
  const image = typeof assetId === 'string' ? { asset_id: assetId } : assetId
  return setContactAvatarFromSuggestion(contactId, image, crop)
}

async function setContactAvatarFromSuggestion(
  contactId: string,
  image:
    | { image_url: string; source: string }
    | { asset_id: string }
    | { email_attachment_id: string },
  crop?: ContactAvatarCrop
): Promise<{ avatar_url: string; dam_asset_id: string | null; source: string }> {
  const response = await fetch(`${getApiBaseUrl()}/api/contacts/${contactId}/avatar`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ ...image, crop }),
  })

  if (!response.ok) throw await contactsV2Failure(response)

  return response.json()
}

export async function removeContactAvatar(contactId: string): Promise<void> {
  const headers = new Headers(await getAuthHeaders())
  headers.delete('Content-Type')

  const response = await fetch(`${getApiBaseUrl()}/api/contacts/${contactId}/avatar`, {
    method: 'DELETE',
    headers,
  })

  if (!response.ok && response.status !== 204) throw await contactsV2Failure(response)
}
