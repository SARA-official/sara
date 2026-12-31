/**
 * Contacts review transport (`/contacts/review`): the unmatched-address queue with its filters and
 * the duplicate merge preview/confirm pair, typed to what Core actually returns.
 *
 * Core owners of each shape:
 * - `GET  /api/contacts/unmatched`                 apps/core/src/routes/contact-unmatched.ts
 *   (`querySchema`) and `ContactCandidateService.list` / `dto` in
 *   apps/core/src/services/contacts/candidates/service.ts
 * - `POST /api/contacts/unmatched/:ref/decision`   same files (`decisionSchema`, `decide`)
 * - `POST /api/contacts/merge/preview`             apps/core/src/routes/contact-merge.ts
 *   (`previewBody`) returning `previewMerge` from apps/core/src/services/contacts/merge/preview.ts
 * - `POST /api/contacts/merge/confirm`             apps/core/src/routes/contact-merge.ts (strict
 *   body: `preview_token`, `request_id`, `field_decisions` = field path -> surviving contact id,
 *   `expected_versions`); every `field_conflicts[].field` needs exactly one decision
 *   (`resolveFields` in apps/core/src/services/contacts/merge/service.ts), and a decision for a
 *   field without a conflict is rejected.
 *
 * The older helpers in `./contacts` stay for the list rail counts, duplicate decisions and the file
 * import; they are reused, not duplicated, by the review surface.
 */
import {
  ContactsHatCandidatePageSchema,
  type ContactsHatCandidatePage,
  type ContactsHatCandidateStatus,
} from '@sara/contracts'
import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'

/** Error carrying Core's HTTP status and, when Core sent one, its error code and message. */
export class ContactsReviewRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | null,
    public readonly detail: string | null
  ) {
    super(`Contacts review request failed (${status}${code ? ` ${code}` : ''})`)
  }
}

async function reviewRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(await getAuthHeaders())
  headers.set('X-Contacts-Contract', 'sara.contacts.v2')
  if (init.body !== undefined) headers.set('Content-Type', 'application/json')
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers,
    cache: 'no-store',
  })
  if (!response.ok) {
    let code: string | null = null
    let detail: string | null = null
    try {
      const body = (await response.json()) as { error?: unknown } | null
      const error = body?.error as { code?: unknown; message?: unknown } | string | undefined
      if (typeof error === 'string') code = error
      else if (error && typeof error === 'object') {
        if (typeof error.code === 'string') code = error.code
        if (typeof error.message === 'string') detail = error.message
      }
    } catch {
      // A body that is not JSON still leaves the status as the truthful signal.
    }
    throw new ContactsReviewRequestError(response.status, code, detail)
  }
  return (await response.json()) as T
}

/* ── Unmatched addresses ─────────────────────────────────────────────────── */

export type ContactsUnmatchedStatus = 'pending' | 'linked' | 'classified' | 'ignored'
export type ContactsUnmatchedDisposition =
  | 'pending'
  | 'linked'
  | 'created_contact'
  | 'classified'
  | 'ignored'
export type ContactsUnmatchedClassification =
  | 'person'
  | 'company_mailbox'
  | 'system_sender'
  | 'other_non_person'
export type ContactsUnmatchedDecision = 'create' | 'link' | 'classify' | 'ignore' | 'reopen'

/** `dto()` in apps/core/src/services/contacts/candidates/service.ts. */
export interface ContactsUnmatchedReviewItem {
  record_kind: 'unmatched_address'
  address_ref: string
  address: string
  display_name: string | null
  display_name_from_source: string | null
  matching_suggestions: Array<{ contact_id: string; evidence: unknown[] }>
  status: ContactsUnmatchedStatus
  disposition: ContactsUnmatchedDisposition
  classification: ContactsUnmatchedClassification | null
  contact_id: string | null
  evidence_count: { value: number; relation: 'exact' }
  /** The message total, counted by Core. Absent only from a Core older than 2026-09-20. */
  evidence_messages?: { value: number; relation: 'exact' }
  version: number
  source_refs: Array<{
    source_type: string
    account_id: string
    provider: string
    thread_count: number
    message_count: number
    sync_states: string[]
  }>
  candidate_refs: string[]
  source_coverage: { state: 'partial'; accounts: number; reason: string }
  available_actions: ContactsUnmatchedDecision[]
}

export interface ContactsUnmatchedReviewPage {
  items: ContactsUnmatchedReviewItem[]
  total: number
  page: number
  page_size: number
  source_coverage?: { state: string; reason: string }
}

export function getContactsUnmatchedReview(
  query: { status?: ContactsUnmatchedStatus; q?: string; page?: number; page_size?: number } = {}
): Promise<ContactsUnmatchedReviewPage> {
  const params = new URLSearchParams({
    status: query.status ?? 'pending',
    page: String(query.page ?? 1),
    page_size: String(query.page_size ?? 50),
  })
  const search = query.q?.trim()
  if (search) params.set('q', search.slice(0, 200))
  return reviewRequest(`/api/contacts/unmatched?${params}`)
}

export interface ContactsUnmatchedDecisionInput {
  request_id: string
  expected_version: number
  decision: ContactsUnmatchedDecision
  contact_id?: string | null
  classification?: Exclude<ContactsUnmatchedClassification, 'person'>
  first_name?: string
  last_name?: string
  /**
   * The user confirmed creating a contact for an address whose earlier contact was deleted
   * permanently (Core refused the first attempt with `ADDRESS_SUPPRESSED`). A contact still in the
   * trash is restored instead; Core never recreates it.
   */
  recreate_deleted?: boolean
}

/** Core returns the updated candidate and the contact it now belongs to (create/link only). */
export function decideContactsUnmatchedReview(
  addressRef: string,
  input: ContactsUnmatchedDecisionInput
): Promise<{ candidate: ContactsUnmatchedReviewItem; contact_id: string | null }> {
  const body: Record<string, unknown> = {
    request_id: input.request_id,
    expected_version: input.expected_version,
    decision: input.decision,
    contact_id: input.decision === 'link' ? (input.contact_id ?? null) : null,
  }
  if (input.decision === 'classify' && input.classification)
    body.classification = input.classification
  if (input.decision === 'create') {
    // Core trims and requires min(1); an empty string would be a 400, so omit it instead.
    const first = input.first_name?.trim()
    const last = input.last_name?.trim()
    if (first) body.first_name = first
    if (last) body.last_name = last
    if (input.recreate_deleted) body.recreate_deleted = true
  }
  return reviewRequest(`/api/contacts/unmatched/${encodeURIComponent(addressRef)}/decision`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

/* ── Merge ───────────────────────────────────────────────────────────────── */

/** `FIELD_PATHS` in apps/core/src/services/contacts/merge/preview.ts, in Core's order. */
export const CONTACTS_MERGE_FIELD_PATHS = [
  'first_name',
  'last_name',
  'title_before',
  'title_after',
  'nickname',
  'linkedin_url',
  'preferred_language',
  'formality',
  'gender',
  'notes',
  'contacts.email',
  'contacts.phone',
  'contacts.role',
  'contacts.organization',
] as const
export type ContactsMergeFieldPath = (typeof CONTACTS_MERGE_FIELD_PATHS)[number]

export interface ContactsMergeContact {
  id: string
  first_name: string
  last_name: string
  title_before: string | null
  title_after: string | null
  nickname: string | null
  linkedin_url: string | null
  preferred_language: string | null
  formality: string | null
  gender: string | null
  notes: string | null
  contacts: Record<string, unknown> | null
  record_version: number
}

/** `previewMerge()` = `MergePlan` + `preview_token` + `expires_at`. */
export interface ContactsMergePreviewRead {
  preview_token: string
  expires_at: string
  target_contact: ContactsMergeContact
  source_contacts: ContactsMergeContact[]
  versions: Record<string, number>
  field_conflicts: Array<{
    field: ContactsMergeFieldPath
    values: Array<{ contact_id: string; value: unknown }>
  }>
  channels: Array<{
    id: string
    contact_id: string
    type: string
    value_raw: string
    is_primary: boolean
    verified: boolean | null
    ambiguous: boolean
  }>
  sources: Array<{
    id: string
    contact_id: string
    external_contact_id: string
    source_provider: string
    source_object_id: string
  }>
  labels: Array<{ contact_id: string; label_id: string }>
  favourites: Array<{ contact_id: string; user_id: string; is_favourite: boolean }>
  relationships: Array<{ id: string; contact_id: string; related_contact_id: string; type: string }>
  confirmed_values: Array<{
    contact_id: string
    field_path: string
    value_raw: unknown
    source_ref: string
  }>
  reference_impact: Array<{
    table: string
    column: string
    count: number
    handling: 'relink' | 'preserve_historical_source'
    coverage_reason?: string
  }>
  derived_impact: { knowledge_refresh: string[]; list_and_facet_invalidation: boolean }
  /** Every row the merge would relink, counted by Core. Absent from a Core older than 2026-09-20. */
  reference_total?: { value: number; relation: 'exact' }
  digest: string
}

/** Core rejects non-positive versions (`z.number().int().positive()`); contact versions start at 1. */
function positiveVersions(versions: Record<string, number> | undefined) {
  return Object.fromEntries(
    Object.entries(versions ?? {}).filter(([, version]) => Number.isInteger(version) && version > 0)
  )
}

export function previewContactsMergeReview(input: {
  target_contact_id: string
  source_contact_ids: string[]
  /** Versions the caller last saw; a mismatch is a 409 `stale_preview` before any plan is shown. */
  expected_versions?: Record<string, number>
}): Promise<ContactsMergePreviewRead> {
  return reviewRequest('/api/contacts/merge/preview', {
    method: 'POST',
    body: JSON.stringify({
      target_contact_id: input.target_contact_id,
      source_contact_ids: input.source_contact_ids,
      expected_versions: positiveVersions(input.expected_versions),
      request_id: crypto.randomUUID(),
    }),
  })
}

/**
 * `field_decisions` maps each conflicting field path to the contact whose value survives. A failed
 * confirm is stored under its `request_id`, so every attempt after a failure needs a new id.
 */
export function confirmContactsMergeReview(input: {
  preview: ContactsMergePreviewRead
  field_decisions: Partial<Record<ContactsMergeFieldPath, string>>
  request_id: string
}): Promise<{ merged_into_contact_id: string; status: 'complete' }> {
  const decisions: Record<string, string> = {}
  for (const conflict of input.preview.field_conflicts) {
    const chosen = input.field_decisions[conflict.field]
    if (chosen) decisions[conflict.field] = chosen
  }
  return reviewRequest('/api/contacts/merge/confirm', {
    method: 'POST',
    body: JSON.stringify({
      preview_token: input.preview.preview_token,
      request_id: input.request_id,
      field_decisions: decisions,
      expected_versions: positiveVersions(input.preview.versions),
    }),
  })
}

/* ── Hat candidates (C035) ───────────────────────────────────────────────── */

/**
 * The hat-scoped sent-contact candidates, read for the review surface through Core's contacts read
 * (`apps/core/src/routes/contact-candidates-hats.ts`) and decided through the hat owner's own
 * endpoints (`/api/hats/:id/sent-contact-candidates/*` in `apps/core/src/routes/hats.ts`) — one
 * queue, one owner, no second write path.
 */
export type ContactsHatCandidateBlockedReason =
  | 'low_name_confidence'
  | 'contact_in_trash'
  | 'address_suppressed'

export interface ContactsHatCandidateBlocked {
  candidate_id: string
  reason: ContactsHatCandidateBlockedReason | string
  /** Core's sentence, shown verbatim when this build does not know the reason. */
  message?: string | null
  email?: string | null
  name_parse?: {
    first_name?: string | null
    last_name?: string | null
    title_before?: string | null
    title_after?: string | null
  } | null
}

export interface ContactsHatCandidateAcceptResult {
  requested_count: number
  accepted_count: number
  blocked_count: number
  error_count: number
  accepted: Array<{ candidate_id: string; contact_id?: string | null }>
  blocked: ContactsHatCandidateBlocked[]
  errors: Array<{ candidate_id: string; message?: string | null }>
}

export function getContactsHatCandidates(
  query: {
    status?: ContactsHatCandidateStatus | 'all'
    q?: string
    page?: number
    page_size?: number
    hat_id?: string
  } = {}
): Promise<ContactsHatCandidatePage> {
  const params = new URLSearchParams({
    status: query.status ?? 'pending',
    page: String(query.page ?? 1),
    page_size: String(query.page_size ?? 25),
  })
  const search = query.q?.trim()
  if (search) params.set('q', search.slice(0, 200))
  if (query.hat_id) params.set('hat_id', query.hat_id)
  return reviewRequest<unknown>(`/api/contacts/hat-candidates?${params}`).then((body) =>
    // Core and this client share the contract; a shape that drifts fails loudly instead of
    // rendering half a row.
    ContactsHatCandidatePageSchema.parse(body)
  )
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}
function asList(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    : []
}

/** Core's bulk acceptance, with the candidates it could not accept and why, never a bare count. */
export function readHatCandidateAcceptResult(body: unknown): ContactsHatCandidateAcceptResult {
  const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  return {
    requested_count: asNumber(payload.requested_count),
    accepted_count: asNumber(payload.accepted_count),
    blocked_count: asNumber(payload.blocked_count),
    error_count: asNumber(payload.error_count),
    accepted: asList(payload.accepted).map((entry) => ({
      candidate_id: String(entry.candidate_id ?? ''),
      contact_id: typeof entry.contact_id === 'string' ? entry.contact_id : null,
    })),
    blocked: asList(payload.blocked).map((entry) => ({
      candidate_id: String(entry.candidate_id ?? ''),
      reason: typeof entry.reason === 'string' ? entry.reason : 'unknown',
      message: typeof entry.message === 'string' ? entry.message : null,
      email: typeof entry.email === 'string' ? entry.email : null,
      name_parse:
        entry.name_parse && typeof entry.name_parse === 'object'
          ? (entry.name_parse as ContactsHatCandidateBlocked['name_parse'])
          : null,
    })),
    errors: asList(payload.errors).map((entry) => ({
      candidate_id: String(entry.candidate_id ?? ''),
      message: typeof entry.message === 'string' ? entry.message : null,
    })),
  }
}

export async function acceptContactsHatCandidates(
  hatId: string,
  candidateIds: string[]
): Promise<ContactsHatCandidateAcceptResult> {
  const body = await reviewRequest<unknown>(
    `/api/hats/${encodeURIComponent(hatId)}/sent-contact-candidates/accept`,
    { method: 'POST', body: JSON.stringify({ candidate_ids: candidateIds }) }
  )
  return readHatCandidateAcceptResult(body)
}

export async function rejectContactsHatCandidates(
  hatId: string,
  candidateIds: string[]
): Promise<{ count: number }> {
  const body = (await reviewRequest<{ count?: unknown }>(
    `/api/hats/${encodeURIComponent(hatId)}/sent-contact-candidates/reject`,
    { method: 'POST', body: JSON.stringify({ candidate_ids: candidateIds }) }
  )) as { count?: unknown }
  return { count: asNumber(body?.count) }
}

/** The name Core needs before it will create a contact; both parts are required together. */
export function renameContactsHatCandidate(
  hatId: string,
  candidateId: string,
  name: { first_name: string; last_name: string }
): Promise<unknown> {
  return reviewRequest(
    `/api/hats/${encodeURIComponent(hatId)}/sent-contact-candidates/${encodeURIComponent(candidateId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({
        first_name: name.first_name.trim(),
        last_name: name.last_name.trim(),
      }),
    }
  )
}
