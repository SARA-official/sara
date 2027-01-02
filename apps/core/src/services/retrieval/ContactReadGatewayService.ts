import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'
import { executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import { getContactReadStatementTimeoutMs } from '../../config/searchTimeouts'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import {readContactRelationships} from '../read-adapters/ContactRelationshipReadGateway'
import { activeContactPredicate } from '../contacts/read/selection/predicate'
import { contactChannelTexts, type ContactChannelTexts } from '../contacts/read/contactChannelTexts'
import { channelLabelsColumn, labelledChannels, type ChannelLabel } from '../../records/contact/readProfile'
import {
  extractContactContactAddresses,
  normalizeEmailAddress,
  normalizeEmailContactNameTokens,
  contactNameMatchesTokens,
  contactNameWords,
} from './EmailRetrievalGatewayService'

import {
  openReadCursor,
  sealReadCursor,
  readCursorBinding,
  readCursorStaleError,
  type ReadAdapterMeta,
} from '../read-adapters/ReadAdapter'
import { mailboxReadAccountPredicate, mailboxProcessingAccountPredicate, type MailboxUse } from '../MailboxReadAccess'

/** Source-policy predicate for aliases e (external_contact) and account (integration_account).
 * Callers must also bind e tenant/actor/deletion and join the account on tenant/id/actor/provider.
 */
export function externalContactSourceVisibilityPredicate(userId: string, use: MailboxUse) {
  return sql<boolean>`(account.id IS NOT NULL AND ${use === 'processing'
        ? mailboxProcessingAccountPredicate('account', userId, false)
        : mailboxReadAccountPredicate('account', userId, false)}
      AND NOT EXISTS (SELECT 1 FROM public.object_ref blocked WHERE blocked.tenant_id = e.tenant_id
        AND ((blocked.object_type = 'external_contact' AND blocked.object_id = e.id)
          OR (blocked.object_type = 'integration_account' AND blocked.object_id = e.source_account_id))
        AND (blocked.deleted_at IS NOT NULL OR blocked.no_ai_usage OR blocked.visibility_scope IN ('restricted','audit_only')
          OR (blocked.owner_user_id IS NOT NULL AND blocked.owner_user_id <> ${userId}::uuid)))
      AND NOT EXISTS (SELECT 1 FROM public.contact_source_link source_link
        LEFT JOIN public.contact linked ON linked.tenant_id = source_link.tenant_id AND linked.id = source_link.person_id
        WHERE source_link.tenant_id = e.tenant_id AND source_link.external_contact_id = e.id AND source_link.unlinked_at IS NULL
          AND (linked.id IS NULL OR NOT ${activeContactPredicate('linked')}
            OR NOT ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'linked.tenant_id', contactIdColumn: 'linked.id' })}
            OR EXISTS (SELECT 1 FROM public.object_ref blocked WHERE blocked.tenant_id = linked.tenant_id
              AND blocked.object_type = 'contact' AND blocked.object_id = linked.id
              AND (blocked.deleted_at IS NOT NULL OR blocked.no_ai_usage OR blocked.visibility_scope IN ('restricted','audit_only'))))))`
}

export const CONTACT_READ_GATEWAY_VERSION = 'sara.read-gateway.contact.v1'

export type ContactReadShape = 'contact.list' | 'contact.detail' | 'contact.by_email'

/**
 * Records returned by one contact read; mirrors the count cap of the typed schema.
 *
 * Deliberately BELOW the scan ceiling, and the two numbers mean different things: the scan bounds
 * how much of the book is looked at, so that `matched_person_count` is a fact; the page bounds how
 * much of it is carried, so that one read cannot post 500 records into a bundle that gets truncated
 * elsewhere. Levelling them either way is worse — down to 100 the match count becomes a floor over a
 * measured 131-row book, up to 500 the payload is the problem. What was wrong was the SENTENCE:
 * "raise count" was said above 100 matches too, where no value of count reaches the rest (doc 53B
 * point 12). Above this cap the read now names the name filter instead.
 */
const MAX_CONTACT_READ_COUNT = 100
const DEFAULT_CONTACT_READ_COUNT = 10
/**
 * Display-name records carried on an ambiguous match.
 *
 * Same cap the email resolution uses, for the same reason: the alternatives ride on the envelope and
 * a name that matched forty people would put forty records where a caller needs enough to choose
 * from. The count stays truthful; only the list is bounded.
 */
const MAX_RESOLUTION_ALTERNATIVES = 10

/**
 * Word split used identically in SQL and in TypeScript, so the SQL prefilter and the in-memory
 * whole-word check can never disagree about what a word is. Same pattern the email gateway's person
 * resolution uses; one vocabulary, two call sites.
 */
const PERSON_NAME_WORD_SPLIT_PATTERN = '[\\s,-]+'

export type ContactResolutionInputKind = 'name' | 'email' | 'record_ref'
export type ContactResolutionMethod = 'person_book' | 'verbatim_email' | 'record_ref'
export type ContactResolutionOutcome = 'unambiguous' | 'ambiguous' | 'unresolved'
export type ContactNameMatch = 'whole_word' | 'similar_spelling'

export interface ContactResolvedRef {
  person_ref: string
  display_name: string
}

/**
 * Identity evidence for a contact read.
 *
 * A whole-word name filter that matches exactly one person provides identity evidence.
 * Similar-spelling candidates do not resolve an identity, even when only one is returned.
 */
export interface ContactIdentityResolution {
  input_kind: ContactResolutionInputKind
  method: ContactResolutionMethod
  outcome: ContactResolutionOutcome
  matched_person_count: number
  address_count: number
  alternatives_count: number
  alternatives: ContactResolvedRef[]
  /** Whole-word tokens actually used; empty for the verbatim-email and record_ref paths. */
  name_tokens: string[]
}

/**
 * Identity metadata for one person, including their complete recorded address set.
 *
 * Two 75-KB read results took a whole turn down with a provider HTTP 400 on 2026-08-26
 * (ledger), so previews omit notes, tags, metadata blobs and avatar bytes. Addresses
 * remain complete: a primary-only preview silently narrows subsequent mail searches.
 */
export interface ContactPreview extends Omit<ContactChannelTexts, 'postal_addresses'> {
  created_at?: string
  ref: string
  record_version: number
  display_name: string
  primary_email: string | null
  emails: string[]
  company: string | null
}

export interface ContactByEmailPreview extends ContactPreview {
  /** The exact normalized address this person was matched on. Never a substring hit. */
  matched_email: string
}

export interface ContactCompanyAffiliation {
  name: string
  role: string | null
  department: string | null
  is_primary: boolean
}

export interface ContactDetailRecord extends ContactChannelTexts {
  business_relationship?: string | null
  is_active?: boolean
  /** E-mail addresses, phones and web addresses with the label they have, where the lists above do not show it. */
  labelled_channels?: string[]
  ref: string
  record_version: number
  display_name: string
  first_name: string | null
  last_name: string | null
  nickname: string | null
  formality: string | null
  gender: string | null
  preferred_language: string | null
  linkedin_url: string | null
  emails: string[]
  photo: {
    present: boolean
    source: string | null
    set_at: string | null
  }
  companies: ContactCompanyAffiliation[]
  created_at: string | null
  updated_at: string | null
}

export interface ContactReadCoverage {
  returned_count: number
  requested_count: number
  /** Rows matched the predicate beyond the returned window. */
  has_more: boolean
  /**
   * The scan reached the end of the person book rather than the scan ceiling, so the matched set IS
   * the filtered population. An empty result under an exhausted predicate is an honest negative.
   */
  predicate_exhausted: boolean
  negative_claims_allowed: boolean
  /** What the scan looked at, which is not what it returned. */
  examined_count: number
}

/**
 * Wall-clock of a contact read's stages, in milliseconds.
 *
 * Named for what this domain actually does, not copied from email: the person book is small and
 * read whole, then filtered in memory, then enriched with the company affiliation. Splitting the
 * statement from the in-memory match is the split that matters here — a slow whole-word check and a
 * slow book scan want opposite fixes, and a single number hides which one happened.
 *
 * A type alias rather than an interface, deliberately: the broker carries stage timings as the open
 * `ReadAdapterStageTimings` record, and only an alias gets the implicit index signature assignment
 * needs. Zero means "this stage did not run", never "unknown".
 */
export type ContactReadStageTimings = {
  /** Opening the transaction until its callback runs: connection acquisition plus BEGIN. */
  pool_wait_ms: number
  /** The person-book statement, including its correlated company lookup. */
  book_scan_ms: number
  /** In-memory whole-word name matching or exact address matching over the scanned rows. */
  match_ms: number
  /** Satellite statements for a detail read: company affiliations. */
  enrichment_ms: number
}

export interface ContactCreation {
  createdOrder?: 'asc' | 'desc'
  createdAt?: Array<{ comparison: 'eq' | 'lt' | 'lte' | 'gt' | 'gte'; value: string }>
}

function creationBinding(input: ContactCreation) {
  return input.createdAt || input.createdOrder ? [{ created_at: input.createdAt, order: input.createdOrder }] : []
}

export interface ContactListInput extends ContactCreation {
  /** Present on workspace reads; the internal knowledge identity resolver serves no cursor. */
  userId?: string
  cursor?: string
  tenantId: string
  /** Whole words first; only zero exact matches enables explicit close-spelling candidates. */
  name?: string
  /** Productive reads use active contacts; internal historical callers may opt out explicitly. */
  activeOnly?: boolean
  count?: number
  signal?: AbortSignal
}

export interface ContactListResult {
  continuation: ReadAdapterMeta['continuation']
  schema: 'sara.read-gateway.contact.list.v1'
  executed_shape: 'contact.list'
  status: 'success'
  retrieval: { name_tokens: string[]; scan_ceiling: number; name_match?: ContactNameMatch }
  contacts: ContactPreview[]
  resolution?: ContactIdentityResolution
  /** The complete matched population, for the ambiguity rule the adapter applies under `fact`. */
  matched_person_count: number
  matched_alternatives: ContactResolvedRef[]
  coverage: ContactReadCoverage
  limitations: string[]
  stage_timings: ContactReadStageTimings
}

export interface ContactByEmailInput extends ContactCreation {
  userId: string
  cursor?: string
  tenantId: string
  email: string
  count?: number
  signal?: AbortSignal
}

export interface ContactByEmailResult {
  continuation: ReadAdapterMeta['continuation']
  schema: 'sara.read-gateway.contact.by-email.v1'
  executed_shape: 'contact.by_email'
  status: 'success'
  retrieval: { address: string; scan_ceiling: number }
  contacts: ContactByEmailPreview[]
  resolution: ContactIdentityResolution
  coverage: ContactReadCoverage
  limitations: string[]
  stage_timings: ContactReadStageTimings
}

export interface ContactDetailInput {
  tenantId: string
  contactId: string
  signal?: AbortSignal
}

export interface ContactDetailResult {
  schema: 'sara.read-gateway.contact.detail.v1'
  executed_shape: 'contact.detail'
  status: 'success' | 'not_found'
  retrieval: { person_ref: string }
  contacts: ContactDetailRecord[]
  resolution: ContactIdentityResolution
  coverage: ContactReadCoverage
  limitations: string[]
  stage_timings: ContactReadStageTimings
}

export interface ExternalContactSourceInput extends ContactCreation {
  tenantId: string
  userId: string
  name?: string
  email?: string
  cursor?: string
  count?: number
  signal?: AbortSignal
  /** Server-owned proof from the exhausted zero-result CRM lookup, never a public selector. */
  crmNegativeClaimsAllowed?: boolean
}

export interface ExternalContactSourcePreview {
  ref: string
  record_type: 'external_contact'
  crm_contact: false
  display_name: string
  given_name: string | null
  family_name: string | null
  emails: string[]
  phones: string[]
  company: string | null
  source_provider: string
  source_account_ref: string
  source_version: string
  linked_person_refs: string[]
  source_records: Array<{
    ref: string
    display_name: string
    given_name: string | null
    family_name: string | null
    company: string | null
    emails: string[]
    phones: string[]
    source_provider: string
    source_account_ref: string
    source_version: string
  }>
}

export interface ExternalContactSourceResult {
  executed_shape: 'contact.external.list' | 'contact.external.by_email'
  records: ExternalContactSourcePreview[]
  continuation: ReadAdapterMeta['continuation']
  coverage: ContactReadCoverage
  limitations: string[]
  stage_timings: ContactReadStageTimings
}

function externalContactClaims(input: ExternalContactSourceInput) {
  return {
    scope: { tenantId: input.tenantId, actorId: input.userId },
    adapter: 'contact' as const,
    shape: input.email
      ? ('contact.external.by_email' as const)
      : ('contact.external.list' as const),
    binding: readCursorBinding([
      input.name ? normalizeEmailContactNameTokens(input.name) : [],
      input.email ? normalizeEmailAddress(input.email) : null,
      ...creationBinding(input),
    ]),
  }
}

function externalContactPosition(input: ExternalContactSourceInput): string | null {
  if (!input.cursor) return null
  const position = openReadCursor({
    ...externalContactClaims(input),
    token: input.cursor,
    field: 'contact_cursor',
  }) as { id?: unknown } | null
  if (!position || typeof position.id !== 'string' || !UUID_PATTERN.test(position.id))
    throw readCursorStaleError('contact_cursor', 'malformed')
  return position.id
}

/** A cursor from this separate source view must never enter the canonical person-book reader. */
export function isExternalContactSourceCursor(input: ExternalContactSourceInput): boolean {
  if (!input.cursor) return false
  try {
    return externalContactPosition(input) !== null
  } catch {
    return false
  }
}

type ExternalContactSourceRow = {
  id: string
  display_name: string | null
  given_name: string | null
  family_name: string | null
  emails: unknown
  phones: unknown
  org_name: string | null
  source_provider: string
  source_account_id: string
  source_etag: string | null
  ingested_at: Date | string
  linked_person_ids: string[]
}

type ContactBookRow = {
  created_at?: string
  id: string
  record_version: number
  first_name: string | null
  last_name: string | null
  nickname: string | null
  contacts: unknown
  company_name: string | null
}

type ContactBookScan = {
  rows: ContactBookRow[]
  policyWithheldCount: number
}

function contactSourcePolicyLimitation(count: number): string {
  const noun = count === 1 ? 'contact was' : 'contacts were'
  return `${count} ${noun} withheld from this AI read because one or more linked generic sources are unavailable or exclude AI use; do not make absence claims over those withheld contacts.`
}

type ContactDetailRow = {
  channel_labels?: ChannelLabel[] | null
  business_relationship?: string | null
  is_active?: boolean
  id: string
  record_version: number
  title_before: string | null
  first_name: string | null
  last_name: string | null
  title_after: string | null
  nickname: string | null
  formality: string | null
  gender: string | null
  preferred_language: string | null
  linkedin_url: string | null
  contacts: unknown
  website: unknown
  photo_present: boolean
  photo_source: unknown
  photo_set_at: unknown
  created_at: unknown
  updated_at: unknown
  ai_source_eligible: boolean
}

type CompanyAffiliationRow = {
  name: string
  role_title: string | null
  department: string | null
  is_primary: boolean | null
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The person id behind a contact record reference.
 *
 * `person:<uuid>` is the form the email gateway already emits for a resolved person, so it is the
 * form this domain accepts; `contact:<uuid>` is accepted too because `contact` is a view over
 * `person` and both names are live in this codebase. A bare uuid is accepted rather than rejected on
 * a technicality. Anything else fails loudly, because a ref that silently resolves to nothing is how
 * a detail read comes back empty and gets read as "this person has no data".
 */
export function parseContactRecordRef(value: string): string {
  const trimmed = value.trim()
  const withoutPrefix = trimmed.replace(/^(person|contact):/i, '')
  if (!UUID_PATTERN.test(withoutPrefix)) {
    throw new Error(
      'record_ref must be person:<uuid> (contact:<uuid> and a bare uuid are accepted too).'
    )
  }
  return withoutPrefix.toLowerCase()
}

export function contactDisplayName(input: {
  title_before?: string | null
  first_name?: string | null
  last_name?: string | null
  title_after?: string | null
}): string {
  return [input.title_before, input.first_name, input.last_name, input.title_after]
    .filter((value) => typeof value === 'string' && value.trim().length > 0)
    .map((value) => (value as string).trim())
    .join(' ')
    .trim()
}

/** Whole milliseconds since `startedAt`. Never negative, so a clock step cannot produce a lie. */
function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt)
}

function newStageTimings(): ContactReadStageTimings {
  return { pool_wait_ms: 0, book_scan_ms: 0, match_ms: 0, enrichment_ms: 0 }
}

function textArray(values: string[]) {
  return values.length > 0
    ? sql`ARRAY[${sql.join(values.map((value) => sql`${value}`))}]::text[]`
    : sql`'{}'::text[]`
}

function safeIso(value: unknown): string | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null
  if (typeof value === 'string') {
    const parsed = new Date(value)
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null
  }
  return null
}

/**
 * Bounds a contact read to the same window the typed schema advertises.
 * An out-of-range count is clamped rather than rejected; the executed value is reported back.
 */
function contactReadCount(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_CONTACT_READ_COUNT
  return Math.min(Math.max(Math.trunc(value as number), 1), MAX_CONTACT_READ_COUNT)
}

function previewOf(row: ContactBookRow): ContactPreview {
  const addresses = extractContactContactAddresses(row.contacts, true)
  const { phones, websites } = contactChannelTexts(row.contacts)
  return {
    ref: `person:${row.id}`,
    ...(row.created_at ? { created_at: row.created_at } : {}),
    record_version: row.record_version,
    display_name: contactDisplayName(row),
    primary_email: addresses[0] ?? null,
    emails: addresses,
    phones,
    websites,
    company: row.company_name,
  }
}

/** Bounded Levenshtein distance over normalized name words, never addresses or metadata. */
function closeNameWord(left: string, right: string): boolean {
  const a = Array.from(left)
  const b = Array.from(right)
  if (Math.abs(a.length - b.length) > 2) return false
  let previous = new Map<number, number>()
  for (let column = 0; column <= Math.min(2, b.length); column += 1) previous.set(column, column)
  for (let row = 1; row <= a.length; row += 1) {
    const current = new Map<number, number>()
    if (row <= 2) current.set(0, row)
    let minimum = current.get(0) ?? 3
    // A path with distance at most two cannot leave this diagonal band.
    for (let column = Math.max(1, row - 2); column <= Math.min(b.length, row + 2); column += 1) {
      const distance = Math.min((current.get(column - 1) ?? 3) + 1,
        (previous.get(column) ?? 3) + 1,
        (previous.get(column - 1) ?? 3) + (a[row - 1] === b[column - 1] ? 0 : 1))
      current.set(column, distance)
      minimum = Math.min(minimum, distance)
    }
    if (minimum > 2) return false
    previous = current
  }
  return (previous.get(b.length) ?? 3) <= 2
}

function contactNameHasSimilarSpelling(row: ContactBookRow, tokens: string[]): boolean {
  const words = contactNameWords([row.first_name, row.last_name, row.nickname])
  if (tokens.length === 0 || tokens.length > words.length) return false
  const edges = tokens.map((token) => words.map((word) => closeNameWord(token, word)))
  const assigned = new Array<number>(words.length).fill(-1)
  // Distinct words must serve distinct query tokens, including when an earlier assignment moves.
  const assign = (token: number, visited: Set<number>): boolean => {
    for (let word = 0; word < words.length; word += 1) {
      if (!edges[token]![word] || visited.has(word)) continue
      visited.add(word)
      if (assigned[word] === -1 || assign(assigned[word]!, visited)) {
        assigned[word] = token
        return true
      }
    }
    return false
  }
  return tokens.every((_, token) => assign(token, new Set()))
}

/**
 * The canonical contact reader for `workspace_read`.
 *
 * Three reviewed shapes over the one identity table (`contact` is a view over `person`, doc 08 §1),
 * each in a bounded transaction (reusing the caller's transaction when present), with the plan-cache
 * setting the email reads needed: a generic plan over a small tenant-partitioned table is the pathology that took email reads from 5.6 ms to
 * seconds (#0701/#0702, merged as 7f9421b44), and nothing about this table makes it immune.
 *
 * Name matching is the email gateway's exported whole-word helper, not a second implementation:
 * identity is never a substring match, and it is never matched against an address column at all.
 * `ContactService.getPeopleList` searches with `ILIKE '%term%'` over both name fields AND
 * `contacts->>'email'` — correct for a People page with a human reading the result, and exactly the
 * predicate doc 08 §2 forbids on a read whose answer a model will state as fact.
 */
type ContactListPosition = { createdAt?: string; lastName: string | null; firstName: string | null; id: string; nameMatch?: ContactNameMatch }

function contactListPosition(token: string | undefined, claims: Omit<Parameters<typeof openReadCursor>[0], 'token' | 'field'>): ContactListPosition | null {
  if (!token) return null
  const position = openReadCursor({ ...claims, token, field: 'contact_cursor' }) as ContactListPosition | null
  if (!position || !(position.lastName === null || typeof position.lastName === 'string') || !(position.firstName === null || typeof position.firstName === 'string') || typeof position.id !== 'string' || !UUID_PATTERN.test(position.id)) throw readCursorStaleError('contact_cursor', 'malformed')
  if (position.nameMatch !== undefined && position.nameMatch !== 'whole_word' && position.nameMatch !== 'similar_spelling') throw readCursorStaleError('contact_cursor', 'malformed')
  return position
}

export class ContactReadGatewayService {
  relationships(input:{tenantId:string;userId:string;contactId:string;signal?:AbortSignal}) {
    return readContactRelationships(this.db,input)
  }
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private readTransaction<R>(work: (trx: Transaction<Database>) => Promise<R>): Promise<R> {
    // Memory commits already own a fenced transaction. Kysely forbids nesting;
    // keep its connection/RLS context and the same tenant-scoped SELECTs instead.
    // Standalone reads still acquire a server-enforced READ ONLY transaction.
    return this.db.isTransaction
      ? work(this.db as Transaction<Database>)
      : executeReadOnlyDatabaseTransaction(this.db, work, 'read committed')
  }

  /**
   * `contact.list` — whole-word name matches, or explicit spelling candidates after zero matches.
   *
   * The authorized remainder is scanned before the existing whole-word predicate is applied,
   * so the matching count stays exact and the keyset makes every match reachable.
   */
  async list(input: ContactListInput): Promise<ContactListResult> {
    input = { ...input, activeOnly: input.activeOnly ?? true }
    if (input.cursor && !input.userId) throw readCursorStaleError('contact_cursor', 'unverified')
    input.signal?.throwIfAborted()
    const count = contactReadCount(input.count)
    const tokens =
      typeof input.name === 'string' && input.name.trim()
        ? normalizeEmailContactNameTokens(input.name)
        : []
    if (typeof input.name === 'string' && input.name.trim() && tokens.length === 0) {
      throw new Error('name contains no usable word to match a contact on.')
    }

    const claims = { scope: { tenantId: input.tenantId, actorId: input.userId ?? '' }, adapter: 'contact' as const, shape: 'contact.list', binding: readCursorBinding([tokens, ...(input.activeOnly ? ['active_subject_resolution'] : []), ...creationBinding(input)]) }
    const position = contactListPosition(input.cursor, claims)
    const stageTimings = newStageTimings()
    let nameMatch: ContactNameMatch = position?.nameMatch ?? 'whole_word'
    let scan = await this.scanContactBook({
      tenantId: input.tenantId,
      tokens: nameMatch === 'similar_spelling' ? [] : tokens,
      activeOnly: input.activeOnly,
      position,
      createdOrder: input.createdOrder, createdAt: input.createdAt,
      stageTimings,
      signal: input.signal,
    })
    let rows = scan.rows
    input.signal?.throwIfAborted()

    let matchStartedAt = Date.now()
    // The SQL prefilter is an overlap (ANY token); whole-word AND-matching is the in-memory step,
    // exactly as the email gateway's resolution does it. Same helper, same answer.
    let matched =
      tokens.length > 0
        ? rows.filter((row) =>
            nameMatch === 'similar_spelling'
              ? contactNameHasSimilarSpelling(row, tokens)
              : contactNameMatchesTokens([row.first_name, row.last_name, row.nickname], tokens)
          )
        : rows
    // Only a complete initial exact search can authorize fallback. An exhausted exact cursor
    // never switches modes. The signed, actor/query-bound cursor keeps the chosen mode thereafter.
    if (tokens.length > 0 && !position && matched.length === 0) {
      stageTimings.match_ms += elapsedMs(matchStartedAt)
      nameMatch = 'similar_spelling'
      scan = await this.scanContactBook({ tenantId: input.tenantId, tokens: [], activeOnly: input.activeOnly, createdOrder: input.createdOrder, createdAt: input.createdAt, stageTimings, signal: input.signal })
      rows = scan.rows
      input.signal?.throwIfAborted()
      matchStartedAt = Date.now()
      matched = rows.filter((row) => contactNameHasSimilarSpelling(row, tokens))
    }
    stageTimings.match_ms += elapsedMs(matchStartedAt)

    const page = matched.slice(0, count)
    const hasMore = matched.length > page.length
    const last = page.at(-1)
    // On a continuation, the remaining rows cannot establish uniqueness in the full match set.
    const resolution: ContactIdentityResolution | undefined =
      tokens.length > 0 && nameMatch === 'whole_word' && !position && matched.length === 1
        ? {
            input_kind: 'name',
            method: 'person_book',
            outcome: 'unambiguous',
            matched_person_count: 1,
            address_count: 0,
            alternatives_count: 0,
            alternatives: [],
            name_tokens: tokens,
          }
        : undefined

    return {
      continuation: { supported: !!input.userId, token: input.userId && hasMore && last ? sealReadCursor({ ...claims, position: { ...(input.createdOrder ? { createdAt: last.created_at } : {}), lastName: last.last_name, firstName: last.first_name, id: last.id, nameMatch } }) : null },
      schema: 'sara.read-gateway.contact.list.v1',
      executed_shape: 'contact.list',
      status: 'success',
      retrieval: { name_tokens: tokens, scan_ceiling: rows.length, name_match: nameMatch },
      contacts: page.map(previewOf),
      resolution,
      matched_person_count: matched.length,
      matched_alternatives: matched.slice(0, MAX_RESOLUTION_ALTERNATIVES).map((row) => ({
        person_ref: `person:${row.id}`,
        display_name: contactDisplayName(row),
      })),
      coverage: {
        returned_count: page.length,
        requested_count: count,
        has_more: hasMore,
        predicate_exhausted: !position,
        negative_claims_allowed: !position && nameMatch === 'whole_word' && scan.policyWithheldCount === 0,
        examined_count: matched.length,
      },
      limitations: [
        ...(tokens.length > 0
          ? [
              nameMatch === 'similar_spelling'
                ? `Similar spelling (ähnliche Schreibweise): ${matched.length} candidate contacts ${position ? 'remain' : 'found'} after zero whole-word matches. Each query token is within edit distance 2 of a distinct first-name, last-name or nickname word. These are spelling candidates, not a resolved identity, even when there is only one; the model must decide or ask the user. Use a chosen record_ref for a detail or knowledge read.`
                : 'The name was matched as whole words against first name, last name and nickname. It was never matched as a fragment and never against an address.',
            ]
          : []),
        ...(hasMore ? [`${matched.length} contacts remain in this read; ${page.length} are returned. Continue with contact_cursor and the same name/email selectors to read the rest.`] : []),
        ...(position ? ['This continuation covers the remaining contacts only, not the whole person book.'] : []),
        'Contact metadata only: postal addresses, notes, tags and custom metadata were not read.',
        ...(scan.policyWithheldCount > 0
          ? [contactSourcePolicyLimitation(scan.policyWithheldCount)]
          : []),
      ],
      stage_timings: stageTimings,
    }
  }

  /**
   * `contact.by_email` — the reverse lookup, by exact normalized address equality.
   *
   * The address set of each person is read with the same extractor the email gateway uses, which
   * reads both live shapes of `person.contacts` (`email` string, `emails` array of strings or of
   * `{label, value}` objects). Matching uses equality on normalized values.
   * A substring match on the address column can return unrelated contacts.
   */
  async byEmail(input: ContactByEmailInput): Promise<ContactByEmailResult> {
    input.signal?.throwIfAborted()
    const count = contactReadCount(input.count)
    const address = normalizeEmailAddress(input.email)
    if (!address) throw new Error('email is not a usable email address.')

    const claims = { scope: { tenantId: input.tenantId, actorId: input.userId }, adapter: 'contact' as const, shape: 'contact.by_email', binding: readCursorBinding([address, ...creationBinding(input)]) }
    const position = contactListPosition(input.cursor, claims)
    const stageTimings = newStageTimings()
    const scan = await this.scanContactBook({
      tenantId: input.tenantId,
      tokens: [],
      position,
      createdOrder: input.createdOrder, createdAt: input.createdAt,
      stageTimings,
      signal: input.signal,
    })
    const rows = scan.rows
    input.signal?.throwIfAborted()

    const matchStartedAt = Date.now()
    const matched = rows.filter((row) =>
      extractContactContactAddresses(row.contacts, true).includes(address)
    )
    stageTimings.match_ms = elapsedMs(matchStartedAt)

    const page = matched.slice(0, count)
    const hasMore = matched.length > page.length
    const last = page.at(-1)

    return {
      continuation: { supported: true, token: hasMore && last ? sealReadCursor({ ...claims, position: { ...(input.createdOrder ? { createdAt: last.created_at } : {}), lastName: last.last_name, firstName: last.first_name, id: last.id } }) : null },
      schema: 'sara.read-gateway.contact.by-email.v1',
      executed_shape: 'contact.by_email',
      status: 'success',
      retrieval: { address, scan_ceiling: rows.length },
      contacts: page.map((row) => ({ ...previewOf(row), matched_email: address })),
      // The address is the identity and it was used verbatim, so the lookup is unambiguous whatever
      // the population holds. Nobody holding it is an answer about the book, not a failed
      // resolution — and the two must not be reported as the same thing.
      resolution: {
        input_kind: 'email',
        method: 'verbatim_email',
        outcome: scan.policyWithheldCount > 0 ? 'unresolved' : 'unambiguous',
        matched_person_count: matched.length,
        address_count: 1,
        alternatives_count: 0,
        alternatives: [],
        name_tokens: [],
      },
      coverage: {
        returned_count: page.length,
        requested_count: count,
        has_more: hasMore,
        predicate_exhausted: !position,
        negative_claims_allowed: !position && scan.policyWithheldCount === 0,
        examined_count: matched.length,
      },
      limitations: [
        'The address was matched by exact normalized equality against the addresses recorded on the contact record. Addresses seen only in mail traffic and never recorded on a contact are outside this shape.',
        ...(hasMore ? [`${matched.length} contacts remain for this address; ${page.length} are returned. Continue with contact_cursor and the same email selector.`] : []),
        ...(position ? ['This continuation covers the remaining contacts only, not the whole person book.'] : []),
        ...(scan.policyWithheldCount > 0
          ? [contactSourcePolicyLimitation(scan.policyWithheldCount)]
          : []),
        'Contact metadata only: postal addresses, notes, tags and custom metadata were not read.',
      ],
      stage_timings: stageTimings,
    }
  }

  /** Actor-owned synchronized source metadata after a complete zero-result CRM lookup only.
   * Kept separate from list/byEmail so internal identity callers never receive source IDs as people.
   */
  async externalSources(input: ExternalContactSourceInput): Promise<ExternalContactSourceResult> {
    const count = contactReadCount(input.count)
    const stageTimings = newStageTimings()
    const shape = input.email
      ? ('contact.external.by_email' as const)
      : ('contact.external.list' as const)
    if (!input.userId?.trim())
      return {
        executed_shape: shape,
        records: [],
        continuation: { supported: false, token: null },
        coverage: {
          returned_count: 0,
          requested_count: count,
          has_more: false,
          predicate_exhausted: false,
          negative_claims_allowed: false,
          examined_count: 0,
        },
        limitations: [
          'External contact sources were not searched without an authenticated acting user; absence across sources is unproven.',
        ],
        stage_timings: stageTimings,
      }
    const position = externalContactPosition(input)
    const tokens = input.name ? normalizeEmailContactNameTokens(input.name) : []
    const address = input.email ? normalizeEmailAddress(input.email) : null
    if (input.email && !address) throw new Error('email is not a usable email address.')
    if (input.name?.trim() && !tokens.length)
      throw new Error('name contains no usable word to match a contact on.')
    const sourceVisible = externalContactSourceVisibilityPredicate(input.userId, 'reading')
    const nameFilter = tokens.length
      ? sql`AND (
      regexp_split_to_array(lower(btrim(coalesce(e.given_name,''))), ${PERSON_NAME_WORD_SPLIT_PATTERN}) && ${textArray(tokens)}
      OR regexp_split_to_array(lower(btrim(coalesce(e.family_name,''))), ${PERSON_NAME_WORD_SPLIT_PATTERN}) && ${textArray(tokens)}
      OR regexp_split_to_array(lower(btrim(coalesce(e.display_name,''))), ${PERSON_NAME_WORD_SPLIT_PATTERN}) && ${textArray(tokens)}
    )`
      : sql``
    const opened = Date.now()
    const scan = await this.readTransaction(async (trx) => {
      stageTimings.pool_wait_ms += elapsedMs(opened)
      await this.applyContactReadTransactionSettings(trx)
      input.signal?.throwIfAborted()
      const started = Date.now()
      const accountJoin = sql`LEFT JOIN public.integration_account account ON account.tenant_id = e.tenant_id
        AND account.id = e.source_account_id AND account.user_id = e.user_id
        AND account.user_id = ${input.userId}::uuid AND account.provider = e.source_provider::text`
      const withheld = (
        await sql<{
          policy_withheld_count: number | string
        }>`SELECT count(*)::text AS policy_withheld_count
        FROM public.external_contact e ${accountJoin}
        WHERE e.tenant_id = ${input.tenantId}::uuid AND e.user_id = ${input.userId}::uuid AND e.deleted_at IS NULL
          AND NOT ${sourceVisible}
      `.execute(trx)
      ).rows[0]
      const withheldCount = Number(withheld?.policy_withheld_count)
      if (!Number.isSafeInteger(withheldCount) || withheldCount < 0)
        throw new Error('External contact source-policy count was invalid.')
      const rows = (
        await sql<ExternalContactSourceRow>`SELECT e.id,e.display_name,e.given_name,e.family_name,e.emails,e.phones,e.org_name,
        e.source_provider,e.source_account_id,e.source_etag,e.ingested_at,
        ARRAY(SELECT DISTINCT source_link.person_id::text FROM public.contact_source_link source_link
          WHERE source_link.tenant_id = e.tenant_id AND source_link.external_contact_id = e.id AND source_link.unlinked_at IS NULL
          ORDER BY source_link.person_id::text) AS linked_person_ids
        FROM public.external_contact e ${accountJoin}
        WHERE e.tenant_id = ${input.tenantId}::uuid AND e.user_id = ${input.userId}::uuid AND e.deleted_at IS NULL
          AND ${sourceVisible} ${nameFilter}
        ORDER BY e.id
      `.execute(trx)
      ).rows
      stageTimings.book_scan_ms += elapsedMs(started)
      return { rows, withheldCount }
    })
    input.signal?.throwIfAborted()
    const started = Date.now()
    const groups = new Map<string, ExternalContactSourceRow[]>()
    for (const row of scan.rows) {
      if (
        tokens.length &&
        !contactNameMatchesTokens([row.given_name, row.family_name, row.display_name], tokens)
      )
        continue
      if (
        address &&
        !extractContactContactAddresses({ emails: row.emails }, true).includes(address)
      )
        continue
      // Only an explicit maintained mapping groups sources; never guess from names or addresses.
      const linked = row.linked_person_ids ?? []
      const key = linked.length === 1 ? `person:${linked[0]}` : `external_contact:${row.id}`
      const group = groups.get(key) ?? []
      group.push(row)
      groups.set(key, group)
    }
    const matched = [...groups.values()].filter((group) => !position || group[0]!.id > position)
    stageTimings.match_ms = elapsedMs(started)
    const page = matched.slice(0, count),
      hasMore = matched.length > page.length
    const readPhones = (value: unknown): string[] => [
      ...new Set(
        (Array.isArray(value) ? value : []).flatMap((item) => {
          const raw =
            typeof item === 'string'
              ? item
              : item && typeof item === 'object'
                ? ((item as Record<string, unknown>).value ??
                  (item as Record<string, unknown>).number ??
                  (item as Record<string, unknown>).phone)
                : null
          return typeof raw === 'string' && raw.trim() ? [raw.trim()] : []
        })
      ),
    ]
    return {
      executed_shape: shape,
      records: page.map<ExternalContactSourcePreview>((group) => {
        const row = group[0]!
        const sources = group.map((source) => ({
          ref: `external_contact:${source.id}`,
          display_name:
            source.display_name?.trim() ||
            [source.given_name, source.family_name].filter(Boolean).join(' '),
          given_name: source.given_name,
          family_name: source.family_name,
          company: source.org_name,
          emails: extractContactContactAddresses({ emails: source.emails }, true),
          phones: readPhones(source.phones),
          source_provider: source.source_provider,
          source_account_ref: `integration_account:${source.source_account_id}`,
          source_version: source.source_etag ?? new Date(source.ingested_at).toISOString(),
        }))
        return {
          ref: `external_contact:${row.id}`,
          record_type: 'external_contact',
          crm_contact: false,
          display_name: sources[0]!.display_name,
          given_name: row.given_name,
          family_name: row.family_name,
          emails: [
            ...new Set(
              group.flatMap((source) =>
                extractContactContactAddresses({ emails: source.emails }, true)
              )
            ),
          ],
          phones: [...new Set(group.flatMap((source) => readPhones(source.phones)))],
          company: row.org_name,
          source_provider: row.source_provider,
          source_account_ref: `integration_account:${row.source_account_id}`,
          source_version: sources[0]!.source_version,
          linked_person_refs: (row.linked_person_ids ?? []).map((id) => `person:${id}`),
          source_records: sources,
        }
      }),
      continuation: {
        supported: true,
        token: hasMore
          ? sealReadCursor({
              ...externalContactClaims(input),
              position: { id: page.at(-1)![0]!.id },
            })
          : null,
      },
      coverage: {
        returned_count: page.length,
        requested_count: count,
        has_more: hasMore,
        predicate_exhausted: !position,
        negative_claims_allowed:
          !position &&
          !hasMore &&
          scan.withheldCount === 0 &&
          input.crmNegativeClaimsAllowed === true,
        examined_count: matched.length,
      },
      limitations: [
        ...(input.createdOrder ? ['External contacts have no creation time and are listed in source order.'] : []),
        'Synchronized external contact source records only; these are not SARA CRM contacts or a resolved CRM identity. linked_person_refs are maintained source mappings, never name-based guesses. Sources mapped to the same person are grouped; source_records preserves every source and all recorded addresses and phones.',
        ...(hasMore
          ? [
              'More matching source records remain. Continue with contact_cursor and the same name/email selectors.',
            ]
          : []),
        ...(scan.withheldCount
          ? [
              'Some actor-owned external contact sources are unavailable or exclude AI use; absence across those sources is unproven.',
            ]
          : []),
        ...(position
          ? ['This continuation covers remaining synchronized source records only.']
          : []),
      ],
      stage_timings: stageTimings,
    }
  }

  /** `contact.detail` — one contact by reference, with its current company affiliations. */
  async detail(input: ContactDetailInput): Promise<ContactDetailResult> {
    input.signal?.throwIfAborted()
    const stageTimings = newStageTimings()
    const contactRef = `person:${input.contactId}`

    const transactionOpenedAt = Date.now()
    const executed = await timeStepAwait('read_source.contact.detail', () => this.readTransaction(async (trx) => {
      stageTimings.pool_wait_ms = elapsedMs(transactionOpenedAt)
      await this.applyContactReadTransactionSettings(trx)
      input.signal?.throwIfAborted()

      const scanStartedAt = Date.now()
      const person = await sql<ContactDetailRow>`
        SELECT p.id, p.record_version, p.title_before, p.first_name, p.last_name, p.title_after, p.nickname,
               p.formality, p.gender, p.preferred_language, p.linkedin_url, p.business_relationship, p.is_active,
               ${channelLabelsColumn} AS channel_labels,
               p.contacts, p.metadata -> 'website' AS website, p.created_at, p.updated_at,
               NULLIF(btrim(p.avatar_url), '') IS NOT NULL AS photo_present,
               p.metadata -> 'avatar_source' AS photo_source,
               p.metadata -> 'avatar_updated_at' AS photo_set_at,
               ${connectorContactAiVisibilityPredicate({
                 tenantIdColumn: 'p.tenant_id',
                 contactIdColumn: 'p.id',
               })} AS ai_source_eligible
        FROM public.contact p
        WHERE p.tenant_id = ${input.tenantId}::uuid
          AND p.id = ${input.contactId}::uuid
          AND ${activeContactPredicate('p')}
        LIMIT 1
      `.execute(trx)
      stageTimings.book_scan_ms = elapsedMs(scanStartedAt)

      const row = person.rows[0]
      const sourcePolicyWithheld = Boolean(row && !row.ai_source_eligible)
      if (!row || sourcePolicyWithheld) {
        return { row: null, companies: [] as CompanyAffiliationRow[], sourcePolicyWithheld }
      }

      input.signal?.throwIfAborted()
      const enrichmentStartedAt = Date.now()
      const companies = await sql<CompanyAffiliationRow>`
        SELECT c.name, cc.role_title, cc.department, cc.is_primary
        FROM public.contact_company cc
        JOIN public.company c ON c.id = cc.company_id AND c.tenant_id = cc.tenant_id
        WHERE cc.tenant_id = ${input.tenantId}::uuid
          AND cc.contact_id = ${input.contactId}::uuid
          AND cc.is_current = true
        ORDER BY cc.is_primary DESC, cc.created_at DESC, c.id
      `.execute(trx)
      stageTimings.enrichment_ms = elapsedMs(enrichmentStartedAt)

      return { row, companies: companies.rows, sourcePolicyWithheld: false }
    }))

    input.signal?.throwIfAborted()

    if (!executed.row) {
      return {
        schema: 'sara.read-gateway.contact.detail.v1',
        executed_shape: 'contact.detail',
        status: 'not_found',
        retrieval: { person_ref: contactRef },
        contacts: [],
        resolution: {
          input_kind: 'record_ref',
          method: 'record_ref',
          outcome: 'unresolved',
          matched_person_count: 0,
          address_count: 0,
          alternatives_count: 0,
          alternatives: [],
          name_tokens: [],
        },
        coverage: {
          returned_count: 0,
          requested_count: 1,
          has_more: false,
          // The lookup addressed one record by its own key and that record is not in this tenant.
          // The population it scanned is complete; it simply has one member and that member is
          // absent.
          predicate_exhausted: true,
          negative_claims_allowed: !executed.sourcePolicyWithheld,
          examined_count: 0,
        },
        limitations: [
          executed.sourcePolicyWithheld
            ? 'This contact is unavailable for AI use because a linked generic source is unavailable or excludes AI use.'
            : `No contact ${contactRef} exists in this workspace.`,
        ],
        stage_timings: stageTimings,
      }
    }

    const row = executed.row
    const addresses = extractContactContactAddresses(row.contacts, true)
    const channels = contactChannelTexts(row.contacts, row.website)
    const labelled = labelledChannels(row.channel_labels, [...channels.phones, ...channels.websites])
    const photoPresent = row.photo_present === true
    const photoSource = typeof row.photo_source === 'string' ? row.photo_source.trim() : ''
    // Older avatar writes accepted a caller-supplied source. Keep URL values out of the model read.
    const photoSourceIsUrl = /^(?:[a-z][a-z\d+.-]*:|\/)/i.test(photoSource)
    const record: ContactDetailRecord = {
      ref: contactRef,
      record_version: row.record_version,
      display_name: contactDisplayName(row),
      first_name: row.first_name,
      last_name: row.last_name,
      nickname: row.nickname,
      formality: row.formality,
      gender: row.gender ?? null,
      preferred_language: row.preferred_language ?? null,
      linkedin_url: row.linkedin_url ?? null,
      emails: addresses,
      ...channels,
      business_relationship: row.business_relationship,
      is_active: row.is_active,
      ...(labelled.length ? { labelled_channels: labelled } : {}),
      photo: {
        present: photoPresent,
        source: photoPresent && photoSource && !photoSourceIsUrl ? photoSource : null,
        set_at: photoPresent ? safeIso(row.photo_set_at) : null,
      },
      companies: executed.companies.map((company) => ({
        name: company.name,
        role: company.role_title,
        department: company.department,
        is_primary: company.is_primary === true,
      })),
      created_at: safeIso(row.created_at),
      updated_at: safeIso(row.updated_at),
    }

    return {
      schema: 'sara.read-gateway.contact.detail.v1',
      executed_shape: 'contact.detail',
      status: 'success',
      retrieval: { person_ref: contactRef },
      contacts: [record],
      resolution: {
        input_kind: 'record_ref',
        method: 'record_ref',
        outcome: 'unambiguous',
        matched_person_count: 1,
        address_count: addresses.length,
        alternatives_count: 0,
        alternatives: [],
        name_tokens: [],
      },
      coverage: {
        returned_count: 1,
        requested_count: 1,
        has_more: false,
        predicate_exhausted: true,
        negative_claims_allowed: true,
        examined_count: 1,
      },
      limitations: [
        'Current company affiliations only; ended affiliations were not read.',
        'Every stored email, phone, website and postal address is shown. One that is not shown is not stored.',
        'Contact metadata only: notes, tags, custom metadata, interactions and documents were not read.',
      ],
      stage_timings: stageTimings,
    }
  }

  /**
   * The authorized person-book remainder, optionally prefiltered by whole-word name overlap.
   *
   * `regexp_split_to_array(...) && tokens` is array overlap over exact elements: it matches a token
   * against a *word* of a name field and never against a fragment of one. No ILIKE, no `%`, and no
   * cast of the contacts blob to text appears anywhere on this path.
   */
  private async scanContactBook(input: ContactCreation & {
    tenantId: string
    tokens: string[]
    activeOnly?: boolean
    position?: ContactListPosition | null
    stageTimings: ContactReadStageTimings
    signal?: AbortSignal
  }): Promise<ContactBookScan> {
    const split = PERSON_NAME_WORD_SPLIT_PATTERN
    const tokenArray = textArray(input.tokens)
    // Active = not trashed and not merged away (the same domain every other active reader uses).
    const activeFilter = input.activeOnly !== false ? sql`AND ${activeContactPredicate('p')}` : sql``
    const nameFilter =
      input.tokens.length > 0
        ? sql`AND (
            regexp_split_to_array(lower(btrim(coalesce(p.first_name, ''))), ${split}) && ${tokenArray}
            OR regexp_split_to_array(lower(btrim(coalesce(p.last_name, ''))), ${split}) && ${tokenArray}
            OR regexp_split_to_array(lower(btrim(coalesce(p.nickname, ''))), ${split}) && ${tokenArray}
          )`
        : sql``

    const position = input.position
    const operators = { eq: sql`=`, gt: sql`>`, gte: sql`>=`, lt: sql`<`, lte: sql`<=` }
    const created = input.createdAt?.length ? sql`AND ${sql.join(input.createdAt.map(bound =>
      sql`p.created_at ${operators[bound.comparison]} ${bound.value}::timestamptz`), sql` AND `)}` : sql``
    if (position && input.createdOrder && !position.createdAt) throw readCursorStaleError('contact_cursor', 'malformed')
    const after = position && input.createdOrder
      ? sql`AND (p.created_at, p.id) ${input.createdOrder === 'desc' ? sql`<` : sql`>`} (${position.createdAt}::timestamptz, ${position.id}::uuid)`
      : position ? sql`AND (
      p.last_name > ${position.lastName} OR (${position.lastName}::text IS NOT NULL AND p.last_name IS NULL)
      OR (p.last_name IS NOT DISTINCT FROM ${position.lastName}::text AND (
        p.first_name > ${position.firstName} OR (${position.firstName}::text IS NOT NULL AND p.first_name IS NULL)
        OR (p.first_name IS NOT DISTINCT FROM ${position.firstName}::text AND p.id > ${position.id}::uuid)
      ))
    )` : sql``
    const transactionOpenedAt = Date.now()
    return timeStepAwait('read_source.contact.scan_contact_book', () => this.readTransaction(async (trx) => {
      input.stageTimings.pool_wait_ms += elapsedMs(transactionOpenedAt)
      await this.applyContactReadTransactionSettings(trx)
      input.signal?.throwIfAborted()

      const scanStartedAt = Date.now()
      const withheld = await sql<{ policy_withheld_count: number | string }>`
        SELECT count(*)::text AS policy_withheld_count
        FROM public.contact AS p
        WHERE p.tenant_id = ${input.tenantId}::uuid
          ${activeFilter}
          AND NOT ${connectorContactAiVisibilityPredicate({
            tenantIdColumn: 'p.tenant_id',
            contactIdColumn: 'p.id',
          })}
      `.execute(trx)
      const countValue = withheld.rows[0]?.policy_withheld_count
      const policyWithheldCount = Number(countValue)
      if (countValue === undefined || !Number.isSafeInteger(policyWithheldCount) || policyWithheldCount < 0) {
        throw new Error('Contact source-policy count was invalid.')
      }
      input.signal?.throwIfAborted()

      const rows = await sql<ContactBookRow>`
        SELECT p.id, p.record_version, p.first_name, p.last_name, p.nickname, p.contacts,
               ${input.createdOrder || input.createdAt ? sql`to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,` : sql``}
               (
                 SELECT c.name
                 FROM public.contact_company cc
                 JOIN public.company c ON c.id = cc.company_id
                 WHERE cc.contact_id = p.id
                   AND cc.tenant_id = p.tenant_id
                   AND cc.is_current = true
                 ORDER BY cc.is_primary DESC, cc.created_at DESC
                 LIMIT 1
               ) AS company_name
        FROM public.contact p
        WHERE p.tenant_id = ${input.tenantId}::uuid
          ${activeFilter}
          AND ${connectorContactAiVisibilityPredicate({
            tenantIdColumn: 'p.tenant_id',
            contactIdColumn: 'p.id',
          })}
        ${nameFilter}
        ${created}
        ${after}
        ORDER BY ${input.createdOrder === 'desc' ? sql`p.created_at DESC, p.id DESC`
          : input.createdOrder === 'asc' ? sql`p.created_at ASC, p.id ASC` : sql`p.last_name, p.first_name, p.id`}
      `.execute(trx)
      input.stageTimings.book_scan_ms += elapsedMs(scanStartedAt)
      return { rows: rows.rows, policyWithheldCount }
    }))
  }

  /**
   * Statement budget and plan-cache mode for one contact read transaction.
   *
   * `force_custom_plan` is not cargo-culted from the email path: a parameterized predicate over a
   * tenant-partitioned table is exactly the shape where PostgreSQL's generic plan misjudges
   * selectivity, which is what drove the email reads into their timeout (#0701/#0702) and was fixed
   * in 7f9421b44. The cost is a few ms of extra planning per statement.
   *
   * `set_config(..., true)` scopes both values to the transaction and lets the configured timeout be
   * bound as a parameter rather than interpolated, so this must be the first statement executed on
   * the transaction. The budget comes from the config accessor, never from a constant next to it —
   * a hardcoded timeout beside the module built for exactly this is the defect the owner ruled on
   * 2026-08-25.
   */
  private async applyContactReadTransactionSettings(trx: Transaction<Database>): Promise<void> {
    await sql`
      select
        set_config('statement_timeout', ${String(getContactReadStatementTimeoutMs())}, true),
        set_config('plan_cache_mode', 'force_custom_plan', true)
    `.execute(trx)
  }
}
