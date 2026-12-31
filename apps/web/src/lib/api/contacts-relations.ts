/**
 * Read clients for the contact-linked collections Core serves beside the v2 identity read:
 * relationships, documents, work, history, and canonical channels.
 *
 * Every schema mirrors the Core presenter it names. Core owns order, totals, coverage, and
 * authorization; these clients only parse what it returned. The reads are GET-only; the
 * relationship writes at the end of this file call the route that owns each relation kind.
 */

import { z } from 'zod'
import {
  ContactsRelationOptionsSchema,
  type ContactsCompanyAssign,
  type ContactsCompanyLinkEnd,
  type ContactsCompanyLinkUpdate,
  type ContactsHatAssign,
  type ContactsHatLinkUpdate,
  type ContactsInitiativeParticipation,
  type ContactsRelationCreate,
  type ContactsRelationUpdate,
  type ContactsRelationOptions,
} from '@sara/contracts'
import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { runWithRequestDeadline, type RequestDeadlineOptions } from './request-deadline'
import { ContactsV2HttpError } from './contacts'

/** Relation reads version their own scope (contact revision + mailbox set). */
const RelationScopeSchema = z.object({
  tenant_id: z.string().min(1),
  principal_id: z.string().min(1),
  permission_revision: z.string().min(1),
})

/** `apps/core/src/services/contacts/relations/ContactRelationshipsReadService.ts` */
export const ContactRelationshipItemSchema = z.object({
  relation_id: z.string().min(1),
  source_system: z.enum(['person', 'graph', 'company', 'hat', 'initiative', 'project']),
  authority: z.enum(['explicit', 'derived']),
  direction: z.enum(['outgoing', 'incoming', 'undirected']),
  target_ref: z.object({ type: z.string(), id: z.string(), href: z.string() }),
  target_name: z.string(),
  role: z.string().nullable(),
  weight: z.number().nullable(),
  influence: z.number().nullable(),
  notes: z.string().nullable(),
  valid_from: z.string().nullable(),
  valid_to: z.string().nullable(),
  is_current: z.boolean().nullable(),
  is_primary: z.boolean().nullable(),
  confidence: z.number().nullable(),
  evidence_refs: z.array(z.string()),
  capabilities: z.array(z.string()),
  /** Stored-row version (companies, contact relations), sent back as `expected_version`. */
  version: z.string().nullable().optional(),
  /** Employment rows only: the link's own fields, dates as stored (`YYYY-MM-DD`). */
  employment: z
    .object({
      department: z.string().nullable(),
      email: z.string().nullable(),
      phone: z.string().nullable(),
      started_on: z.string().nullable(),
      ended_on: z.string().nullable(),
    })
    .nullable()
    .optional(),
})
export const ContactRelationshipsPageSchema = z.object({
  items: z.array(ContactRelationshipItemSchema),
  /** Relations this principal may add to the contact (`company.assign`, …); absent = none. */
  actions: z.array(z.string()).optional(),
  /** Queried sources whose rows Core cannot see (e.g. `initiative_stakeholder`): "unknown". */
  unreadable_sources: z.array(z.string()).optional(),
  count: z.number().int().nonnegative(),
  /** The same total per source system, counted by Core. Absent from a Core older than 2026-09-20. */
  count_by_source: z.record(z.string(), z.number().int().nonnegative()).optional(),
  next_cursor: z.string().min(1).nullable(),
  coverage: z.enum(['complete', 'partial', 'unknown']),
  scope: RelationScopeSchema,
  sources: z.array(z.string()),
})
export type ContactRelationshipItem = z.output<typeof ContactRelationshipItemSchema>
export type ContactRelationshipsPage = z.output<typeof ContactRelationshipsPageSchema>

/** `apps/core/src/services/contacts/relations/ContactDocumentsReadService.ts` */
const DocumentSourceSchema = z.object({
  type: z.enum(['contact', 'person', 'initiative']),
  id: z.string().min(1),
})
export const ContactDocumentsPageSchema = z.object({
  items: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string().nullable(),
      original_filename: z.string(),
      mime: z.string(),
      status: z.string(),
      current_version: z.number().int(),
      created_at: z.string(),
      href: z.string(),
      linked_scopes: z.array(DocumentSourceSchema),
    })
  ),
  next_cursor: z.string().min(1).nullable(),
  count: z.object({
    value: z.number().int().nonnegative(),
    relation: z.enum(['exact', 'lower_bound']),
  }),
  coverage: z.enum(['complete', 'partial']),
  filter: z.enum(['all', 'contact', 'initiative']),
  scope: RelationScopeSchema,
  sources: z.array(
    z.object({
      source: DocumentSourceSchema.shape.type,
      id: z.string().min(1),
      quality: z.enum(['complete', 'partial']),
    })
  ),
})
export type ContactDocumentsPage = z.output<typeof ContactDocumentsPageSchema>
export type ContactDocumentScope = ContactDocumentsPage['filter']

/** `apps/core/src/routes/contact-work-read.ts` with `services/contacts/work/*-reader.ts` */
const ContactTaskItemSchema = z.object({
  id: z.string().min(1),
  href: z.string(),
  title: z.string(),
  status: z.string(),
  dueAt: z.string().nullable(),
  nextAction: z.string().nullable(),
  ready: z.boolean(),
})
const ContactProposalItemSchema = z.object({
  id: z.string().min(1),
  href: z.null(),
  type: z.string(),
  status: z.string(),
  title: z.string(),
  originalText: z.string(),
  finalText: z.string().nullable(),
  wasEdited: z.boolean(),
  authorAgentRef: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  acceptedAt: z.string().nullable(),
  executedAt: z.string().nullable(),
  version: z.string(),
  sourceRefs: z.array(z.string()),
  actions: z.array(z.string()),
})
const WorkCoverageSchema = z.object({
  quality: z.enum(['complete', 'partial', 'unknown']),
  sources: z.array(z.string()),
})
export const ContactWorkPageSchema = z.discriminatedUnion('source', [
  z.object({
    source: z.literal('tasks'),
    items: z.array(ContactTaskItemSchema),
    total: z.number().int().nonnegative(),
    next_offset: z.number().int().nonnegative().nullable(),
    coverage: WorkCoverageSchema,
  }),
  z.object({
    source: z.literal('proposals'),
    items: z.array(ContactProposalItemSchema),
    total: z.number().int().nonnegative(),
    next_offset: z.number().int().nonnegative().nullable(),
    coverage: WorkCoverageSchema,
  }),
])
export type ContactWorkPage = z.output<typeof ContactWorkPageSchema>
export type ContactWorkSource = ContactWorkPage['source']
export type ContactTaskItem = z.output<typeof ContactTaskItemSchema>
export type ContactProposalItem = z.output<typeof ContactProposalItemSchema>

const ContactSourceEvidenceSchema = z.object({
  ref: z.string(),
  quote: z.string(),
  version: z.string().optional(),
})
const ContactSourceUndoSchema = z.object({
  available: z.boolean(),
  reason: z.string().nullable(),
  href: z.string(),
})
export const ContactSourceLinkHistorySchema = z.object({
  link_id: z.string().uuid(),
  action: z.enum(['linked', 'unlinked']),
  source_available: z.boolean(),
  evidence: ContactSourceEvidenceSchema.nullable(),
  provider: z.string().nullable(),
  link_version: z.number().int().positive(),
  undo: ContactSourceUndoSchema,
})
const ContactSourceLinksSchema = z.object({
  contact_id: z.string().uuid(),
  record_version: z.number().int().positive(),
  can_write: z.boolean(),
  items: z.array(
    z.object({
      id: z.string().uuid(),
      active: z.boolean(),
      link_version: z.number().int().positive(),
      unlinked_at: z.string().nullable(),
      source_provider: z.string().nullable(),
      source_available: z.boolean(),
      source: z.object({ ref: z.string(), version: z.string() }).nullable(),
    })
  ),
  total: z.number().int().nonnegative(),
  next_cursor: z.string().uuid().nullable(),
  coverage: z.enum(['partial', 'complete']),
  scope: z.object({ tenant_id: z.string().uuid(), principal_id: z.string().uuid() }),
  scope_description: z.string(),
})
const ContactSourceWriteSchema = z.object({
  contact_id: z.string().uuid(),
  link_id: z.string().uuid(),
  history_id: z.string().uuid().nullable(),
  record_version: z.number().int().positive(),
  link_version: z.number().int().positive(),
  active: z.boolean(),
  state: z.enum(['changed', 'unchanged', 'already_undone']),
})
export type ContactSourceLink = z.output<typeof ContactSourceLinksSchema>['items'][number]
export type ContactSourceWrite = z.output<typeof ContactSourceWriteSchema>

/** `apps/core/src/services/contacts/provenance/ContactHistoryReadService.ts` */
export const ContactHistoryItemSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['field_observation', 'snapshot', 'merge', 'audit']),
  occurred_at: z.string(),
  href: z.string(),
  field_path: z.string().nullable(),
  source: z.object({ type: z.string(), ref: z.string(), version: z.string() }).nullable(),
  presence: z.string().nullable(),
  value_raw: z.unknown().nullable(),
  authority: z.string().nullable(),
  confirmation: z.string().nullable(),
  extraction_locator: z.string().nullable(),
  valid_at: z.string().nullable(),
  summary: z.string().nullable(),
  next_action: z.string().nullable(),
  related_contact_id: z.string().nullable(),
  contact_mail_enrichment: z.object({
    field: z.enum(['formality', 'phone', 'role', 'company', 'address']),
    value: z.string(),
    source_mail_id: z.string().uuid().nullable(),
    source_mail_date: z.string().nullable(),
    source_available: z.boolean(),
  }).optional(),
  undo: z.object({ available: z.boolean(), reason: z.string().nullable(), href: z.string() }).optional(),
  source_link: ContactSourceLinkHistorySchema.optional(),
  /** A stored company-link change (added, primary switched, role changed, ended). */
  company_link: z.object({
    action: z.enum(['added', 'primary_changed', 'role_changed', 'ended', 'updated']),
    company_id: z.string().nullable(),
    company_name: z.string().nullable(),
    role: z.string().nullable(),
    department: z.string().nullable(),
    is_primary: z.boolean().nullable(),
    ended_at: z.string().nullable(),
  }).optional(),
  principal_mail_provenance: z.object({
    kind: z.literal('principal_mail'),
    principal_user_id: z.string().min(1),
    principal_display_name: z.string().nullable(),
  }).nullable().optional(),
})
export const ContactHistoryPageSchema = z.object({
  items: z.array(ContactHistoryItemSchema),
  count: z.number().int().nonnegative(),
  next_cursor: z.string().min(1).nullable(),
  coverage: z.enum(['complete', 'partial', 'unknown']),
  scope: RelationScopeSchema,
  sources: z.array(z.string()),
})
export type ContactHistoryItem = z.output<typeof ContactHistoryItemSchema>
export type ContactHistoryPage = z.output<typeof ContactHistoryPageSchema>

/**
 * `apps/core/src/routes/contact-channels.ts` (GET), reduced to what the communication filter
 * needs. Only canonical links carry a `point_id`; legacy-bridge rows report `null`.
 */
export const ContactChannelsReadSchema = z.object({
  contact_id: z.string().min(1),
  quality: z.enum(['complete', 'partial', 'unknown']),
  reason_codes: z.array(z.string()),
  channels: z.array(
    z.object({
      id: z.string().min(1),
      point_id: z.string().min(1).nullable(),
      type: z.enum(['email', 'phone', 'url']),
      value_raw: z.string(),
      value_norm: z.string(),
      label: z.string().nullable(),
      primary: z.boolean(),
      valid_to: z.string().nullable(),
      provenance: z.enum(['canonical', 'legacy_bridge']),
    })
  ),
})
export type ContactChannelsRead = z.output<typeof ContactChannelsReadSchema>

/** `GET /api/integrations/status?view=labels` — the caller's own provider accounts, used only for labels. */
const MailboxAccountSchema = z.object({
  id: z.string().min(1),
  label: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  status: z.string().optional(),
})
export const MailboxStatusSchema = z.object({
  integrations: z.record(
    z.string(),
    z.object({ accounts: z.array(MailboxAccountSchema).optional() }).nullable()
  ),
})
export type MailboxAccount = z.output<typeof MailboxAccountSchema> & { provider: string }

async function relationsRead<T>(
  path: string,
  schema: { parse: (value: unknown) => T },
  options: RequestDeadlineOptions,
  contract = true
): Promise<T> {
  return runWithRequestDeadline(
    { ...options, timeoutMessage: 'Loading contact records timed out. Try again.' },
    async ({ signal, guard }) => {
      const headers = new Headers(await guard(getAuthHeaders()))
      if (contract) headers.set('X-Contacts-Contract', 'sara.contacts.v2')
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

function contactPath(id: string, suffix: string, params: URLSearchParams): string {
  const query = params.toString()
  return `/api/contacts/${encodeURIComponent(id)}/${suffix}${query ? `?${query}` : ''}`
}

export function getContactRelationships(
  id: string,
  query: { limit?: number; cursor?: string } = {},
  options: RequestDeadlineOptions = {}
): Promise<ContactRelationshipsPage> {
  const params = new URLSearchParams({ limit: String(query.limit ?? 30) })
  if (query.cursor) params.set('cursor', query.cursor)
  return relationsRead(
    contactPath(id, 'relationships', params),
    ContactRelationshipsPageSchema,
    options
  )
}

export function getContactDocuments(
  id: string,
  query: { scope: ContactDocumentScope; initiativeId?: string; limit?: number; cursor?: string },
  options: RequestDeadlineOptions = {}
): Promise<ContactDocumentsPage> {
  const params = new URLSearchParams({ scope: query.scope, limit: String(query.limit ?? 25) })
  if (query.initiativeId) params.set('initiativeId', query.initiativeId)
  if (query.cursor) params.set('cursor', query.cursor)
  return relationsRead(contactPath(id, 'documents', params), ContactDocumentsPageSchema, options)
}

export function getContactWork(
  id: string,
  query: { source: ContactWorkSource; limit?: number; offset?: number },
  options: RequestDeadlineOptions = {}
): Promise<ContactWorkPage> {
  const params = new URLSearchParams({
    source: query.source,
    limit: String(query.limit ?? 25),
    offset: String(query.offset ?? 0),
  })
  return relationsRead(contactPath(id, 'work', params), ContactWorkPageSchema, options)
}

export function getContactHistory(
  id: string,
  query: { limit?: number; cursor?: string } = {},
  options: RequestDeadlineOptions = {}
): Promise<ContactHistoryPage> {
  const params = new URLSearchParams({ limit: String(query.limit ?? 30) })
  if (query.cursor) params.set('cursor', query.cursor)
  return relationsRead(contactPath(id, 'history', params), ContactHistoryPageSchema, options)
}

export function getContactChannels(
  id: string,
  options: RequestDeadlineOptions = {}
): Promise<ContactChannelsRead> {
  return relationsRead(
    contactPath(id, 'channels', new URLSearchParams()),
    ContactChannelsReadSchema,
    options
  )
}

/** Labels only: which accounts may filter a contact's communication is decided by Core. */
export async function getMailboxAccounts(
  options: RequestDeadlineOptions = {}
): Promise<MailboxAccount[]> {
  const status = await relationsRead(
    '/api/integrations/status?view=labels',
    MailboxStatusSchema,
    options,
    false
  )
  return Object.entries(status.integrations).flatMap(([provider, entry]) =>
    (entry?.accounts ?? []).map((account) => ({ ...account, provider }))
  )
}

/**
 * `GET /api/contacts/:id/communication`, read for its count only (the communication tab's
 * figures). Same scope, filters and coverage as the list; `direction` (messages only) narrows to
 * mail from the contact (`inbound`), to them (`outbound`) or copying them (`other`).
 */
export const ContactCommunicationCountReadSchema = z.object({
  scope: z.object({
    tenant_id: z.string().min(1),
    principal_id: z.string().min(1),
    account_ids: z.array(z.string()),
    permission_revision: z.string().min(1),
  }),
  coverage: z.object({
    quality: z.enum(['complete', 'partial', 'unknown']),
    reason_codes: z.array(z.string()),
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
  }),
  data: z
    .object({
      count: z.discriminatedUnion('relation', [
        z.object({ relation: z.literal('exact'), value: z.number().int().nonnegative() }),
        z.object({ relation: z.literal('lower_bound'), value: z.number().int().nonnegative() }),
        z.object({ relation: z.literal('unknown'), value: z.null() }),
      ]),
    })
    .nullable(),
})
export type ContactCommunicationCountRead = z.output<typeof ContactCommunicationCountReadSchema>
export type ContactCommunicationDirection = 'inbound' | 'outbound' | 'other'

export function getContactCommunicationCount(
  id: string,
  query: Omit<import('./contacts').ContactsV2CommunicationQuery, 'cursor' | 'limit'> & {
    direction?: ContactCommunicationDirection
  },
  options: RequestDeadlineOptions = {}
): Promise<ContactCommunicationCountRead> {
  const params = new URLSearchParams({
    section: query.section,
    perspective: query.perspective,
    limit: '25',
  })
  for (const accountId of query.account_ids ?? []) params.append('account_ids', accountId)
  for (const addressId of query.address_ids ?? []) params.append('address_ids', addressId)
  if (query.from_date) params.set('from_date', query.from_date)
  if (query.to_date) params.set('to_date', query.to_date)
  if (query.time_zone && (query.from_date || query.to_date))
    params.set('time_zone', query.time_zone)
  if (query.direction) params.set('direction', query.direction)
  return relationsRead(
    contactPath(id, 'communication', params),
    ContactCommunicationCountReadSchema,
    options
  )
}

// ── Relationship writes ──────────────────────────────────────────────────────────────────────
// Each write goes to the Core route that owns the relation kind. The tenant is the signed-in one;
// nothing here sends a tenant id. Failures keep Core's code (`rejoin_needs_history`, `stale`, …)
// so a form can explain them and keep its draft.

export class ContactRelationWriteError extends Error {
  constructor(
    readonly status: number,
    /** Core's error code, or `network` / `http_<status>` when Core did not name one. */
    readonly code: string,
    message: string,
    /** The existing link a conflict is about, when Core named one. */
    readonly relationId: string | null = null
  ) {
    super(message)
    this.name = 'ContactRelationWriteError'
  }

  get conflict(): boolean {
    return this.status === 409
  }
}

async function relationWrite(
  method: 'POST' | 'PATCH' | 'DELETE',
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
          : response.statusText,
      typeof detail.relation_id === 'string' ? detail.relation_id : null
    )
  }
  return payload
}

const contactRelationPath = (contactId: string, suffix: string) =>
  `/api/contacts/${encodeURIComponent(contactId)}/${suffix}`

/** Records a contact relation; the edge is stored as sent (`contact_id` "was introduced by" …). */
export function recordContactRelation(input: ContactsRelationCreate) {
  return relationWrite('POST', '/api/contacts/relations', input)
}

/** Edits a recorded relation on its original edge; both ids reversed turn it around. */
export function editContactRelation(relationId: string, input: ContactsRelationUpdate) {
  return relationWrite('PATCH', `/api/contacts/relations/${encodeURIComponent(relationId)}`, input)
}

export function deleteContactRelation(relationId: string) {
  return relationWrite('DELETE', `/api/contacts/relations/${encodeURIComponent(relationId)}`)
}

export function assignContactCompany(contactId: string, input: ContactsCompanyAssign) {
  return relationWrite('POST', contactRelationPath(contactId, 'companies'), input)
}

export function editContactCompanyLink(
  contactId: string,
  linkId: string,
  input: ContactsCompanyLinkUpdate
) {
  return relationWrite(
    'PATCH',
    contactRelationPath(contactId, `companies/links/${encodeURIComponent(linkId)}`),
    input
  )
}

/** The contact left: the employment stays as history. */
export function endContactCompanyLink(
  contactId: string,
  linkId: string,
  input: ContactsCompanyLinkEnd
) {
  return relationWrite(
    'POST',
    contactRelationPath(contactId, `companies/links/${encodeURIComponent(linkId)}/end`),
    input
  )
}

/** Deletes a mistaken employment entry, history included. */
export function removeContactCompanyLink(contactId: string, linkId: string) {
  return relationWrite(
    'DELETE',
    contactRelationPath(contactId, `companies/links/${encodeURIComponent(linkId)}`)
  )
}

export function assignContactHat(contactId: string, input: ContactsHatAssign) {
  return relationWrite('POST', contactRelationPath(contactId, 'hats'), input)
}

export function editContactHat(contactId: string, hatId: string, input: ContactsHatLinkUpdate) {
  return relationWrite(
    'PATCH',
    contactRelationPath(contactId, `hats/${encodeURIComponent(hatId)}`),
    input
  )
}

export function removeContactHat(contactId: string, hatId: string) {
  return relationWrite(
    'DELETE',
    contactRelationPath(contactId, `hats/${encodeURIComponent(hatId)}`)
  )
}

/**
 * This contact's participation in one initiative (C060). Core forwards it to the initiative's own
 * contact-scoped intent, which writes exactly this participation row; no other stakeholder of that
 * initiative is read or rewritten. Sending it again edits what is stored.
 */
export function editContactInitiativeParticipation(
  contactId: string,
  initiativeId: string,
  input: ContactsInitiativeParticipation
) {
  return relationWrite(
    'PATCH',
    contactRelationPath(contactId, `initiatives/${encodeURIComponent(initiativeId)}`),
    input
  )
}

/** Ends this contact's participation; the initiative and its other stakeholders stay. */
export function removeContactInitiativeParticipation(contactId: string, initiativeId: string) {
  return relationWrite(
    'DELETE',
    contactRelationPath(contactId, `initiatives/${encodeURIComponent(initiativeId)}`)
  )
}

/** Legacy project links are read and removed only. */
export function removeContactProject(contactId: string, projectId: string) {
  return relationWrite(
    'DELETE',
    contactRelationPath(contactId, `projects/${encodeURIComponent(projectId)}`)
  )
}

/**
 * Companies, hats or initiatives to link, searched and counted by Core, with this contact's
 * existing link to each.
 */
export function getContactRelationOptions(
  contactId: string,
  query: { kind: 'company' | 'hat' | 'initiative'; q?: string; limit?: number },
  options: RequestDeadlineOptions = {}
): Promise<ContactsRelationOptions> {
  const params = new URLSearchParams({ kind: query.kind, limit: String(query.limit ?? 20) })
  if (query.q?.trim()) params.set('q', query.q.trim())
  return relationsRead(
    contactPath(contactId, 'relationship-options', params),
    ContactsRelationOptionsSchema,
    options,
    false
  )
}

/** Bodyless, field-specific Undo; a returned href cannot move authenticated headers off this row. */
export async function undoContactEnrichment(contactId: string, historyId: string, href: string) {
  const expected = contactRelationPath(contactId, `history/${encodeURIComponent(historyId)}/undo`)
  if (href !== expected) {
    throw new ContactRelationWriteError(400, 'invalid_undo_scope', 'The Undo route does not match this history row.')
  }
  const result = z.object({
    contactId: z.string().uuid(),
    historyId: z.string().uuid(),
    undoneField: z.enum(['formality', 'phone', 'role', 'company', 'address']),
    status: z.enum(['undone', 'already_undone']),
  }).parse(await relationWrite('POST', href))
  if (result.contactId !== contactId || result.historyId !== historyId) {
    throw new ContactRelationWriteError(502, 'invalid_undo_response', 'The Undo response does not match this history row.')
  }
  return result
}

/** Contacts owns source identity mutations; no caller may replace the server-derived tenant. */
export async function getContactSourceLinks(contactId:string,cursor?:string,options:RequestDeadlineOptions={}) {
  const query=new URLSearchParams({limit:'50',...(cursor?{cursor}:{})})
  const result=await relationsRead(contactPath(contactId,'source-links',query),ContactSourceLinksSchema,options)
  if(result.contact_id.toLowerCase()!==contactId.toLowerCase())throw new ContactRelationWriteError(502,'invalid_source_scope','Source read returned another contact')
  return result
}
export async function changeContactSourceLink(contactId:string,linkId:string,action:'unlink'|'restore',input:{
  expected_version:number;expected_link_version:number;evidence:{quote:string;ref?:string;version?:string}
}) {
  const result=ContactSourceWriteSchema.parse(await relationWrite('POST',contactRelationPath(contactId,`source-links/${encodeURIComponent(linkId)}/${action}`),{...input,confirmed:true}))
  if(result.contact_id!==contactId || result.link_id!==linkId)throw new ContactRelationWriteError(502,'invalid_source_scope','Source link response scope changed')
  return result
}
export async function linkContactSource(contactId:string,input:{expected_version:number;source:{kind:'external_contact'|'uconnector_record';id:string};evidence:{quote:string;ref?:string;version?:string}}) {
  const result=ContactSourceWriteSchema.parse(await relationWrite('POST',contactRelationPath(contactId,'source-links'),{...input,confirmed:true}))
  if(result.contact_id!==contactId)throw new ContactRelationWriteError(502,'invalid_source_scope','Source link response scope changed')
  return result
}
export async function undoContactSourceLink(contactId:string,linkId:string,historyId:string,href?:string) {
  const expected=contactRelationPath(contactId,`source-links/${encodeURIComponent(linkId)}/undo`)+`?history_id=${encodeURIComponent(historyId)}`
  if(href!==undefined && href!==expected)throw new ContactRelationWriteError(400,'invalid_undo_scope','Undo does not match this source history row')
  const result=ContactSourceWriteSchema.parse(await relationWrite('POST',expected))
  if(result.contact_id!==contactId || result.link_id!==linkId)throw new ContactRelationWriteError(502,'invalid_source_scope','Source link response scope changed')
  return result
}
