import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { getWorkspaceBookReadStatementTimeoutMs } from '../../config/searchTimeouts'
import { normalizeEmailAddress, contactNameWords } from './EmailRetrievalGatewayService'
import { readCompanyProfile } from '../../records/company/readProfile'

import {
  openReadCursor,
  sealReadCursor,
  readCursorBinding,
  readCursorStaleError,
  type ReadAdapterMeta,
} from '../read-adapters/ReadAdapter'

export const COMPANY_READ_GATEWAY_VERSION = 'sara.read-gateway.company.v1'

export type CompanyReadShape = 'company.list' | 'company.detail'

/** Records returned by one company read; mirrors the count cap of the typed schema. */
const MAX_COMPANY_READ_COUNT = 100
const DEFAULT_COMPANY_READ_COUNT = 10

/**
 * Current people carried on one company detail record.
 *
 * Doc 48's cap. The count stays truthful whatever the list holds: a company with sixty current
 * affiliations reports sixty and shows fifteen, because the number is the fact and the list is the
 * preview.
 */
const MAX_DETAIL_LINKED_PEOPLE = 15
/**
 * Contact pairs lifted out of `company.contacts`.
 *
 * The blob itself is never served. It is a free-form jsonb column with no schema anything enforces,
 * so serving it raw is serving whatever a writer happened to put there — which at preview level is
 * exactly the unbounded payload this facade exists to keep out.
 */
const MAX_COMPANY_CONTACT_PAIRS = 8

export interface CompanyReadCoverage {
  returned_count: number
  requested_count: number
  /** Rows matched the predicate beyond the returned window. */
  has_more: boolean
  /**
   * The scan reached the end of the company book rather than the scan ceiling, so the matched set IS
   * the population. An empty result under an exhausted predicate is an honest negative.
   */
  predicate_exhausted: boolean
  negative_claims_allowed: boolean
  /** What the scan looked at, which is not what it returned. */
  examined_count: number
}

/**
 * Wall-clock of a company read's stages, in milliseconds.
 *
 * A type alias rather than an interface, deliberately: the broker carries stage timings as the open
 * `ReadAdapterStageTimings` record, and only an alias gets the implicit index signature assignment
 * needs. Zero means "this stage did not run", never "unknown".
 */
export type CompanyReadStageTimings = {
  /** Opening the transaction until its callback runs: connection acquisition plus BEGIN. */
  pool_wait_ms: number
  /** The company statement, including its grouped affiliation count. */
  book_scan_ms: number
  /** The satellite statement for a detail read: the current people on this company. */
  linkage_ms: number
}

/** The bounded preview of one company. Identifiers and recorded facts; no blobs. */
export interface CompanyPreview {
  ref: string
  name: string
  industry: string | null
  website: string | null
  size: string | null
  vat_id?: string | null
  /** Current affiliations recorded on `contact_company`. A true count, not a sample. */
  linked_contact_count: number
}

export interface CompanyLinkedContact {
  ref: string
  display_name: string
  role: string | null
  department: string | null
  is_primary: boolean
  /** When this affiliation was recorded. The linkage's own timestamp, not the person's. */
  linked_at: string | null
}

/** A label/address pair lifted out of the company's free-form contacts blob. */
export interface CompanyContactPair {
  label: string | null
  email: string | null
}

export interface CompanySourceRef { ref: string; run_id: string; step_id: string }

export interface CompanyDetailRecord extends CompanyPreview, Partial<Awaited<ReturnType<typeof readCompanyProfile>>> {
  relationship_type?: string | null
  organisation_kind?: string | null
  is_active?: boolean
  services?: string[]
  source_refs?: CompanySourceRef[]
  structured_fields_omitted?: { services: number; source_refs: number }
  /** Current affiliations only, most recently recorded first, capped — see the limitations. */
  linked_people: CompanyLinkedContact[]
  /** Normalized out of `company.contacts`; the raw blob and `company.metadata` are never served. */
  contacts: CompanyContactPair[]
  created_at: string | null
  updated_at: string | null
}

export interface CompanyListInput {
  /** Workspace actor; internal subject resolution callers serve no continuation. */
  userId?: string
  cursor?: string
  tenantId: string
  /** Every normalized name token must match a whole company-name word. */
  name?: string
  count?: number
  signal?: AbortSignal
}

export interface CompanyListResult {
  continuation: ReadAdapterMeta['continuation']
  schema: 'sara.read-gateway.company.list.v1'
  executed_shape: 'company.list'
  status: 'success'
  retrieval: { scan_ceiling: number }
  companies: CompanyPreview[]
  coverage: CompanyReadCoverage
  limitations: string[]
  stage_timings: CompanyReadStageTimings
}

export interface CompanyDetailInput {
  tenantId: string
  companyId: string
  signal?: AbortSignal
}

export interface CompanyDetailResult {
  schema: 'sara.read-gateway.company.detail.v1'
  executed_shape: 'company.detail'
  status: 'success' | 'not_found'
  retrieval: { company_ref: string }
  companies: CompanyDetailRecord[]
  coverage: CompanyReadCoverage
  limitations: string[]
  stage_timings: CompanyReadStageTimings
}

type CompanyBookRow = {
  matched_count?: number | string
  id: string
  name: string
  industry: string | null
  website: string | null
  size: string | null
  linked_contact_count: number | string
  vat_id?: unknown
}

type CompanyDetailRow = CompanyBookRow & {
  relationship_type?: string | null
  organisation_kind?: string | null
  is_active?: boolean
  contacts: unknown
  services?: unknown
  source_refs?: unknown
  services_stored_count?: number | string
  source_refs_stored_count?: number | string
  created_at: unknown
  updated_at: unknown
}

type CompanyLinkedContactRow = {
  person_id: string
  display_name: string | null
  role_title: string | null
  department: string | null
  is_primary: boolean | null
  linked_at: unknown
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The company id behind a record reference.
 *
 * A bare uuid is accepted rather than rejected on a technicality. Anything else fails loudly,
 * because a ref that silently resolves to nothing is how a detail read comes back empty and gets
 * read as "this company has no data".
 */
export function parseCompanyRecordRef(value: string): string {
  const withoutPrefix = value.trim().replace(/^company:/i, '')
  if (!UUID_PATTERN.test(withoutPrefix)) {
    throw new Error('record_ref must be company:<uuid> (a bare uuid is accepted too).')
  }
  return withoutPrefix.toLowerCase()
}

/** Whole milliseconds since `startedAt`. Never negative, so a clock step cannot produce a lie. */
function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt)
}

function newStageTimings(): CompanyReadStageTimings {
  return { pool_wait_ms: 0, book_scan_ms: 0, linkage_ms: 0 }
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
 * Bounds a company read to the same window the typed schema advertises.
 * An out-of-range count is clamped rather than rejected; the executed value is reported back.
 */
function companyReadCount(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_COMPANY_READ_COUNT
  return Math.min(Math.max(Math.trunc(value as number), 1), MAX_COMPANY_READ_COUNT)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function trimmedOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * `company.contacts` reduced to label/address pairs.
 *
 * The column is free-form jsonb that nothing validates, and doc 48 is explicit that this domain
 * serves normalized pairs ONLY. So the shapes that are recognised are enumerated here and everything
 * else is dropped rather than passed through: an unrecognised shape carried verbatim is the raw blob
 * again, one level down.
 *
 * Recognised: `{email, name?}`; `{emails: [...]}`; an array of strings or of
 * `{label|name, value|email|address}` objects. An entry with neither a label nor a usable address
 * is dropped, because a pair of two nulls tells a reader nothing and still costs bytes.
 */
export function normalizeCompanyContacts(value: unknown): CompanyContactPair[] {
  const pairs: CompanyContactPair[] = []
  const seen = new Set<string>()

  const push = (label: unknown, address: unknown): void => {
    const normalizedLabel = trimmedOrNull(label)
    const normalizedEmail = normalizeEmailAddress(address)
    if (!normalizedLabel && !normalizedEmail) return
    const key = `${normalizedLabel ?? ''}|${normalizedEmail ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    pairs.push({ label: normalizedLabel, email: normalizedEmail })
  }

  const readEntry = (entry: unknown): void => {
    if (typeof entry === 'string') {
      push(null, entry)
      return
    }
    if (!isRecord(entry)) return
    const address = entry.value ?? entry.email ?? entry.address ?? entry.raw
    push(entry.label ?? entry.name ?? entry.role, address)
  }

  if (Array.isArray(value)) value.forEach(readEntry)
  else if (isRecord(value)) {
    if (Array.isArray(value.contacts)) value.contacts.forEach(readEntry)
    if (Array.isArray(value.emails)) value.emails.forEach(readEntry)
    if (typeof value.email === 'string') push(value.name ?? value.label, value.email)
    if (Array.isArray(value.email)) value.email.forEach(readEntry)
  }

  return pairs.slice(0, MAX_COMPANY_CONTACT_PAIRS)
}

export function normalizeCompanyVatId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 40
    ? value.trim().toUpperCase() : null
}

export function normalizeCompanyServices(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string =>
    typeof entry === 'string' && entry.trim().length > 0 && entry.trim().length <= 300)
    .slice(0, 100).map(entry => entry.trim()) : []
}

export function normalizeCompanySourceRefs(value: unknown): CompanySourceRef[] {
  if (!Array.isArray(value)) return []
  const refs: CompanySourceRef[] = []
  for (const entry of value.slice(0, 20)) {
    if (!isRecord(entry) || typeof entry.ref !== 'string' || entry.ref.length > 2048 ||
      typeof entry.run_id !== 'string' || !UUID_PATTERN.test(entry.run_id) ||
      typeof entry.step_id !== 'string' || !UUID_PATTERN.test(entry.step_id)) continue
    try {
      const url = new URL(entry.ref)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue
    } catch { continue }
    refs.push({ ref: entry.ref, run_id: entry.run_id, step_id: entry.step_id })
  }
  return refs
}

function previewOf(row: CompanyBookRow): CompanyPreview {
  return {
    ref: `company:${row.id}`,
    name: row.name,
    industry: row.industry,
    website: row.website,
    size: row.size,
    vat_id: normalizeCompanyVatId(row.vat_id),
    linked_contact_count: Number(row.linked_contact_count ?? 0),
  }
}

/**
 * The canonical company reader for `workspace_read`.
 *
 * Two reviewed shapes over the company book, each in a bounded transaction with the
 * plan-cache setting the email reads needed: a generic plan over a small tenant-partitioned table is
 * the pathology that took email reads from 5.6 ms to seconds (#0701/#0702, merged as 7f9421b44).
 *
 * Optional company identity resolution uses the same whole-word tokenizer as the person book.
 * The predicate and its continuation are bound together; no first-window identity inference.
 */
export class CompanyReadGatewayService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  /**
   * `company.list` — the whole company book, each row with its current affiliation count.
   *
   * The count is a grouped count over `contact_company`, computed in the same statement. It is a
   * true count of the affiliations recorded on that company, not the length of a list this read
   * happened to fetch.
   */
  async list(input: CompanyListInput): Promise<CompanyListResult> {
    const actorId = input.userId?.trim()
    if (input.cursor && !actorId) throw readCursorStaleError('company_cursor', 'unverified')
    input.signal?.throwIfAborted()
    const count = companyReadCount(input.count)
    const nameTokens = contactNameWords([input.name])
    if (input.name?.trim() && nameTokens.length === 0) {
      throw new Error('Company name must contain at least one name word.')
    }
    const namePredicate = nameTokens.length
      ? sql`AND (ARRAY(SELECT regexp_replace(word, '^[^[:alnum:]]+|[^[:alnum:]]+$', '', 'g')
          FROM regexp_split_to_table(lower(btrim(c.name)), ${'[\\s,-]+'}) word)
          @> ARRAY[${sql.join(nameTokens.map(token => sql`${token}`))}]::text[]
          OR (jsonb_typeof(c.metadata->'vat_id')='string' AND upper(btrim(c.metadata->>'vat_id')) = ${input.name?.trim().toUpperCase() ?? ''}))`
      : sql``

    const claims = actorId
      ? { scope: { tenantId: input.tenantId, actorId }, adapter: 'company' as const, shape: 'company.list', binding: readCursorBinding({ nameTokens, vatId: input.name?.trim().toUpperCase() ?? null }) }
      : null
    const position = input.cursor && claims ? openReadCursor({ ...claims, token: input.cursor, field: 'company_cursor' }) as { name: string; id: string } : null
    if (input.cursor && (!position || typeof position.name !== 'string' || typeof position.id !== 'string' || !UUID_PATTERN.test(position.id))) throw readCursorStaleError('company_cursor', 'malformed')
    const after = position ? sql`AND (c.name, c.id) > (${position.name}, ${position.id}::uuid)` : sql``
    const stageTimings = newStageTimings()
    const transactionOpenedAt = Date.now()
    const rows = await this.inReadTransaction(async (trx) => {
      stageTimings.pool_wait_ms = this.db.isTransaction ? 0 : elapsedMs(transactionOpenedAt)
      await this.applyReadTransactionSettings(trx)
      input.signal?.throwIfAborted()

      const scanStartedAt = Date.now()
      const result = await sql<CompanyBookRow>`
        SELECT c.id, c.name, c.industry, c.website, c.size,
               CASE WHEN jsonb_typeof(c.metadata->'vat_id')='string' THEN left(c.metadata->>'vat_id',41) END AS vat_id,
               count(*) OVER () AS matched_count,
               (
                 SELECT count(*)::bigint
                 FROM public.contact_company cc
                 WHERE cc.company_id = c.id
                   AND cc.tenant_id = c.tenant_id
                   AND cc.is_current = true
               ) AS linked_contact_count
        FROM public.company c
        WHERE c.tenant_id = ${input.tenantId}::uuid
          AND c.deleted_at IS NULL
        ${namePredicate}
        ${after}
        ORDER BY c.name, c.id
        LIMIT ${count + 1}
      `.execute(trx)
      stageTimings.book_scan_ms = elapsedMs(scanStartedAt)
      return result.rows
    })

    input.signal?.throwIfAborted()

    const page = rows.slice(0, count)
    const hasMore = rows.length > count
    const matchedCount = Number(rows[0]?.matched_count ?? 0)
    const last = page.at(-1)

    return {
      continuation: { supported: !!claims, token: claims && hasMore && last ? sealReadCursor({ ...claims, position: { name: last.name, id: last.id } }) : null },
      schema: 'sara.read-gateway.company.list.v1',
      executed_shape: 'company.list',
      status: 'success',
      retrieval: { scan_ceiling: count + 1 },
      companies: page.map(previewOf),
      coverage: {
        returned_count: page.length,
        requested_count: count,
        has_more: hasMore,
        predicate_exhausted: !position,
        negative_claims_allowed: !position,
        examined_count: matchedCount,
      },
      limitations: [
        ...(nameTokens.length ? ['Matched every name token as a whole company-name word, or the exact recorded VAT/UID value. Multiple matches remain candidates; this read does not choose a company.'] : []),
        ...(hasMore ? [`${matchedCount} companies remain in this read; ${page.length} are returned. Continue with company_cursor and the same selectors to read the rest.`] : []),
        ...(position ? ['This continuation covers the remaining companies only, not the whole book.'] : []),
        'The linked-contact count counts current affiliations recorded on the company; ended affiliations are not counted. read_mode=detail on one record_ref returns who those people are.',
        'Company metadata only: the free-form metadata blob, notes, documents, projects and interactions were not read.',
      ],
      stage_timings: stageTimings,
    }
  }

  /** `company.detail` — one company by reference, with the people currently affiliated to it. */
  async detail(input: CompanyDetailInput): Promise<CompanyDetailResult> {
    input.signal?.throwIfAborted()
    const stageTimings = newStageTimings()
    const companyRef = `company:${input.companyId}`

    const transactionOpenedAt = Date.now()
    const executed = await this.inReadTransaction(async (trx) => {
      stageTimings.pool_wait_ms = this.db.isTransaction ? 0 : elapsedMs(transactionOpenedAt)
      await this.applyReadTransactionSettings(trx)
      input.signal?.throwIfAborted()

      const scanStartedAt = Date.now()
      const found = await sql<CompanyDetailRow>`
        SELECT c.id, c.name, c.industry, c.website, c.size, c.contacts, c.relationship_type, c.organisation_kind, c.is_active,
               CASE WHEN jsonb_typeof(c.metadata->'vat_id')='string' THEN left(c.metadata->>'vat_id',41) END AS vat_id,
               CASE WHEN jsonb_typeof(c.metadata->'services')='array' THEN
                 (SELECT coalesce(jsonb_agg(CASE WHEN jsonb_typeof(value)='string' THEN left(value #>> '{}',301) END),'[]'::jsonb)
                  FROM (SELECT value FROM jsonb_array_elements(c.metadata->'services') LIMIT 100) bounded) END AS services,
               CASE WHEN jsonb_typeof(c.metadata->'source_refs')='array' THEN
                 (SELECT coalesce(jsonb_agg(jsonb_build_object(
                   'ref', CASE WHEN jsonb_typeof(value->'ref')='string' THEN left(value->>'ref',2049) END,
                   'run_id', CASE WHEN jsonb_typeof(value->'run_id')='string' THEN left(value->>'run_id',37) END,
                   'step_id', CASE WHEN jsonb_typeof(value->'step_id')='string' THEN left(value->>'step_id',37) END)),'[]'::jsonb)
                  FROM (SELECT value FROM jsonb_array_elements(c.metadata->'source_refs') LIMIT 20) bounded) END AS source_refs,
               CASE WHEN jsonb_typeof(c.metadata->'services')='array' THEN jsonb_array_length(c.metadata->'services')
                 WHEN c.metadata->'services' IS NULL OR c.metadata->'services'='null'::jsonb THEN 0 ELSE 1 END AS services_stored_count,
               CASE WHEN jsonb_typeof(c.metadata->'source_refs')='array' THEN jsonb_array_length(c.metadata->'source_refs')
                 WHEN c.metadata->'source_refs' IS NULL OR c.metadata->'source_refs'='null'::jsonb THEN 0 ELSE 1 END AS source_refs_stored_count,
               c.created_at, c.updated_at,
               (
                 SELECT count(*)::bigint
                 FROM public.contact_company cc
                 WHERE cc.company_id = c.id
                   AND cc.tenant_id = c.tenant_id
                   AND cc.is_current = true
               ) AS linked_contact_count
        FROM public.company c
        WHERE c.tenant_id = ${input.tenantId}::uuid
          AND c.id = ${input.companyId}::uuid
          AND c.deleted_at IS NULL
        LIMIT 1
      `.execute(trx)
      stageTimings.book_scan_ms = elapsedMs(scanStartedAt)

      const row = found.rows[0]
      if (!row) return { row: null, people: [] as CompanyLinkedContactRow[], profile: undefined }

      input.signal?.throwIfAborted()
      const linkageStartedAt = Date.now()
      // Most recently recorded affiliations first, primary ahead of the rest: the cap is a window
      // over a list that has an order, so which fifteen it shows is a decision, not an accident.
      const people = await sql<CompanyLinkedContactRow>`
        SELECT p.id AS person_id,
               nullif(btrim(concat_ws(' ',
                 nullif(btrim(coalesce(p.title_before, '')), ''),
                 nullif(btrim(coalesce(p.first_name, '')), ''),
                 nullif(btrim(coalesce(p.last_name, '')), ''),
                 nullif(btrim(coalesce(p.title_after, '')), '')
               )), '') AS display_name,
               cc.role_title, cc.department,
               -- The company's primary contact: its own column once migration M8 split it from
               -- the person's primary employer, the shared flag before that.
               coalesce((to_jsonb(cc)->>'is_company_primary_contact')::boolean, cc.is_primary)
                 AS is_primary,
               cc.created_at AS linked_at
        FROM public.contact_company cc
        JOIN public.contact p ON p.id = cc.contact_id AND p.tenant_id = cc.tenant_id
        WHERE cc.tenant_id = ${input.tenantId}::uuid
          AND cc.company_id = ${input.companyId}::uuid
          AND cc.is_current = true
        ORDER BY is_primary DESC, cc.created_at DESC, p.id
        LIMIT ${MAX_DETAIL_LINKED_PEOPLE}
      `.execute(trx)
      const profile = await readCompanyProfile(trx, input.tenantId, input.companyId, row.contacts)
      stageTimings.linkage_ms = elapsedMs(linkageStartedAt)

      return { row, people: people.rows, profile }
    })

    input.signal?.throwIfAborted()

    if (!executed.row) {
      return {
        schema: 'sara.read-gateway.company.detail.v1',
        executed_shape: 'company.detail',
        status: 'not_found',
        retrieval: { company_ref: companyRef },
        companies: [],
        coverage: {
          returned_count: 0,
          requested_count: 1,
          has_more: false,
          // The lookup addressed one record by its own key and that record is not in this tenant.
          // The population it scanned is complete; it simply has one member and that member is
          // absent.
          predicate_exhausted: true,
          negative_claims_allowed: true,
          examined_count: 0,
        },
        limitations: [`No company ${companyRef} exists in this workspace.`],
        stage_timings: stageTimings,
      }
    }

    const row = executed.row
    const linkedCount = Number(row.linked_contact_count ?? 0)
    const record: CompanyDetailRecord = {
      ...previewOf(row),
      linked_people: executed.people.map((person) => ({
        ref: `person:${person.person_id}`,
        display_name: person.display_name ?? '',
        role: person.role_title,
        department: person.department,
        is_primary: person.is_primary === true,
        linked_at: safeIso(person.linked_at),
      })),
      // The addresses SARA or the page stored are listed with their label under emails; contacts carries the other shapes.
      contacts: normalizeCompanyContacts(isRecord(row.contacts) ? { ...row.contacts, emails: undefined } : row.contacts),
      relationship_type: row.relationship_type,
      organisation_kind: row.organisation_kind,
      is_active: row.is_active,
      ...executed.profile,
      services: normalizeCompanyServices(row.services),
      source_refs: normalizeCompanySourceRefs(row.source_refs),
      structured_fields_omitted: {
        services: Math.max(0, Number(row.services_stored_count ?? 0) - normalizeCompanyServices(row.services).length),
        source_refs: Math.max(0, Number(row.source_refs_stored_count ?? 0) - normalizeCompanySourceRefs(row.source_refs).length),
      },
      created_at: safeIso(row.created_at),
      updated_at: safeIso(row.updated_at),
    }

    return {
      schema: 'sara.read-gateway.company.detail.v1',
      executed_shape: 'company.detail',
      status: 'success',
      retrieval: { company_ref: companyRef },
      companies: [record],
      coverage: {
        returned_count: 1,
        requested_count: 1,
        has_more: false,
        predicate_exhausted: true,
        negative_claims_allowed: true,
        examined_count: 1,
      },
      limitations: [
        linkedCount > record.linked_people.length
          ? `${linkedCount} people are currently affiliated to this company; the ${record.linked_people.length} most recently recorded are listed. The count is complete, the list is not.`
          : 'Current affiliations only; ended affiliations were not read.',
        ...((record.structured_fields_omitted?.services || record.structured_fields_omitted?.source_refs) ? ['Structured company fields are a bounded projection; structured_fields_omitted reports malformed or undisplayed stored values. Do not claim complete source/service coverage.'] : []),
        "The company's own contact entries are served as label and address pairs only. Only typed UID, service and source-reference fields were lifted from metadata; the raw contacts/metadata blobs were not returned. Source references are lineage, not permission to open a source.",
        'Company records carry no notes, documents, projects, interactions or mail traffic.',
      ],
      stage_timings: stageTimings,
    }
  }

  private async inReadTransaction<T>(read: (trx: Transaction<Database>) => Promise<T>): Promise<T> {
    if (!this.db.isTransaction) return this.db.transaction().setAccessMode('read only').execute(read)

    // Mail materialization owns a serializable transaction that includes this lookup. Reuse
    // it, keeping the gateway's temporary read settings from leaking into its later writes.
    const trx = this.db as Transaction<Database>
    const prior = (await sql<{ statement_timeout: string; plan_cache_mode: string }>`
      SELECT current_setting('statement_timeout') AS statement_timeout,
             current_setting('plan_cache_mode') AS plan_cache_mode
    `.execute(trx)).rows[0]!
    const restore = () => sql`
      SELECT set_config('statement_timeout', ${prior.statement_timeout}, true),
             set_config('plan_cache_mode', ${prior.plan_cache_mode}, true)
    `.execute(trx)
    let result: T
    try {
      result = await read(trx)
    } catch (error) {
      // A JS-only failure need not abort the caller's transaction. Restore when possible;
      // an already-aborted SQL transaction rejects that restore, without masking its cause.
      try { await restore() } catch { /* The original read error remains authoritative. */ }
      throw error
    }
    await restore()
    return result
  }

  /**
   * Statement budget and plan-cache mode for one company read transaction.
   *
   * Same reasoning as every other read on this surface: `force_custom_plan` because a parameterized
   * predicate over a tenant-partitioned table is where PostgreSQL's generic plan misjudges
   * selectivity (#0701/#0702, fixed in 7f9421b44), and the budget from the config accessor rather
   * than a constant beside the query, per the decided 2026-08-25 ruling.
   */
  private async applyReadTransactionSettings(trx: Transaction<Database>): Promise<void> {
    await sql`
      select
        set_config('statement_timeout', ${String(getWorkspaceBookReadStatementTimeoutMs())}, true),
        set_config('plan_cache_mode', 'force_custom_plan', true)
    `.execute(trx)
  }
}
