import { readableNoteLink } from '../../../../services/NoteLinkAccess'
import { proposalSourceAccess } from '../../../../services/ProposalAccess'
import { providerBudgetSourceFields } from '../../../../ai-runtime/usage/budget/ProviderBudgetSourceContext'
import { taskOpenToAi } from '../../../../db/repositories/objectRef'
import { listAssetEmailAttachmentsPage } from '../../../../db/repositories/emailMessage'
import { listAttachmentCompanyContactsPage } from '../../../../db/repositories/emailMessage'
import { listAttachmentContactsPage } from '../../../../db/repositories/emailMessage'
import { listAttachmentAddressPage } from '../../../../db/repositories/emailMessage'
import { listAttachmentThreadsPage } from '../../../../db/repositories/emailMessage'
import { listAttachmentMessagesPage } from '../../../../db/repositories/emailMessage'
import { assetAccessFilter, applyAssetDocumentFilters, assetCompanyScopePredicate } from '../../../../db/repositories/emailMessage'
export { assetAccessFilter } from '../../../../db/repositories/emailMessage'
import { createHmac, timingSafeEqual } from 'crypto'
import { sql, type RawBuilder, type Selectable } from 'kysely'
import {
  formatStructuredError,
  normalizeEmailAddress,
  notFoundError,
  type CanonicalAgentExecutorContext,
  isChatThreadTenantVisible,
  MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE,
} from './shared'
import { readAssetTextSegments, assetTextSourceSegments, assetTextPageFactIndex } from '../../../../services/assetTextSegments'
import { resolveAssetTextExtractionSupport } from '../../../../services/assetTextExtraction'
import { internalToolBrokerResultExclusionPredicate } from '../../../../toolbroker/ToolBrokerPersistenceBudget'
import { artifactRenderBackingExclusionPredicate } from '../../../../artifacts/assetBackingScope'
import {
  PreparedAssetReadinessService,
  requirementForAssetJobType,
  shouldEnqueuePreparedAssetWork,
} from '../../../../services/prepared-work/PreparedAssetReadinessService'
import { env } from '../../../../config/env'
import { recordFileReadRequest } from '../../../../services/prepared-work/MailFileModelAdmission'
import {
  mailAttachmentAssetAccessPredicate,
  preparedObjectMailboxRefusal,
  preparedObjectMailboxRefusalLimitation,
  PRIVATE_MAIL_ATTACHMENT_VISIBILITY,
  mailAttachmentAssetFlag,
  resolvePreparedObjectMailboxAccess,
  assetMailVisibility,
  type AssetMailVisibility,
  type PreparedObjectMailboxAccess,
} from '../../../../services/prepared-metadata/PreparedObjectReadService'
import type { ContactCompanyTable, ContactTable } from '../../../../config/database'
import { readCompanyProfile } from '../../../../records/company/readProfile'
import { CompanyAssigneeService } from '../../../../services/CompanyAssigneeService'
import { actingUserRefusalError, policyDeniedError } from './errors'
import { resolveCompanySetupTaskContext } from './companySetupReadContext'
import { countTaskParts } from '../../../../services/read-adapters/taskPartCounts'

const DETAIL_SOURCE_POLICY = {
  raw_source_inspected: true,
  raw_bodies_included: false,
  prompt_1_executed: false,
  prompt_2_executed: false,
} as const

export const assetTextContentHashExpression = sql<string>`coalesce(
  content_hash,
  encode(extensions.digest(convert_to(text_plain, 'UTF8'), 'sha256'), 'hex')
)`

export function assetTextSubstringExpression(
  textExpression: RawBuilder<unknown>,
  oneBasedStart: number,
  length: number
): RawBuilder<string> {
  return sql<string>`substring(
    ${textExpression}
    from ${oneBasedStart}::integer
    for ${length}::integer
  )`
}

function contentPolicy(included: string[], excluded: string[]) {
  return {
    included,
    excluded,
  }
}

function dateIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  return value
}

function charCount(value: string | null | undefined): number {
  return value?.length ?? 0
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  return Array.from(new Set(values.filter((value): value is string => Boolean(value))))
}

/**
 * Row shape produced by the `contact_company as cc` left-joined to `person as p` lookup in
 * `discoverAssetsByCompany`. That query is built through a deliberately untyped `any` builder,
 * so the select list is restated here from the two table contracts it reads. The `person`
 * columns are additionally nullable because the join is a left join.
 */
interface CompanyContactRow {
  contact_id: Selectable<ContactCompanyTable>['contact_id']
  company_id: Selectable<ContactCompanyTable>['company_id']
  company_link_email: Selectable<ContactCompanyTable>['email']
  contact_data: Selectable<ContactTable>['contacts'] | null
  first_name: Selectable<ContactTable>['first_name'] | null
  last_name: Selectable<ContactTable>['last_name'] | null
}

interface AssetTextCursor {
  version: 2
  asset_version_id: string
  offset: number
  content_hash: string
  issued_at: number
}

interface AssetTextSearchCursor {
  version: 1
  query_hash: string
  offset: number
  issued_at: number
}

function encodeAssetTextCursor(cursor: AssetTextCursor): string {
  const body = Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
  const signature = createHmac('sha256', getAssetTextCursorSecret())
    .update(body)
    .digest('base64url')
  return `${body}.${signature}`
}

function decodeAssetTextCursor(value: string): AssetTextCursor | null {
  try {
    const [body, signature] = value.split('.')
    if (!body || !signature) return null
    const expected = createHmac('sha256', getAssetTextCursorSecret()).update(body).digest()
    const actual = Buffer.from(signature, 'base64url')
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null

    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as AssetTextCursor
    if (
      parsed.version !== 2 ||
      typeof parsed.asset_version_id !== 'string' ||
      !Number.isInteger(parsed.offset) ||
      parsed.offset < 0 ||
      !/^[a-f0-9]{64}$/.test(parsed.content_hash) ||
      !Number.isInteger(parsed.issued_at) ||
      parsed.issued_at <= 0 ||
      Date.now() - parsed.issued_at > 24 * 60 * 60 * 1000
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

function encodeAssetTextSearchCursor(cursor: AssetTextSearchCursor): string {
  const body = Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
  const signature = createHmac('sha256', getAssetTextCursorSecret())
    .update(body)
    .digest('base64url')
  return `${body}.${signature}`
}

function decodeAssetTextSearchCursor(value: string): AssetTextSearchCursor | null {
  try {
    const [body, signature] = value.split('.')
    if (!body || !signature) return null
    const expected = createHmac('sha256', getAssetTextCursorSecret()).update(body).digest()
    const actual = Buffer.from(signature, 'base64url')
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null

    const parsed = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8')
    ) as AssetTextSearchCursor
    if (
      parsed.version !== 1 ||
      !/^[a-f0-9]{64}$/.test(parsed.query_hash) ||
      !Number.isInteger(parsed.offset) ||
      parsed.offset < 0 ||
      !Number.isInteger(parsed.issued_at) ||
      parsed.issued_at <= 0 ||
      Date.now() - parsed.issued_at > 24 * 60 * 60 * 1000
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

function getAssetTextCursorSecret(): string {
  const secret = env.JWT_SECRET || env.SUPABASE_JWT_SECRET || env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!secret || secret.length < 32) {
    throw new Error('Asset text cursor signing secret is not configured')
  }
  return secret
}

export function reconstructAssetTextRangeFromSegments(input: {
  rangeStart: number
  rangeEnd: number
  segments: Array<{
    char_start: number
    char_end: number
    text_exact: string
  }>
}): { text: string; complete: boolean } {
  let text = ''
  let reconstructedUntil = input.rangeStart
  for (const segment of input.segments) {
    const segmentStart = Number(segment.char_start)
    const segmentEnd = Number(segment.char_end)
    const overlapStart = Math.max(input.rangeStart, segmentStart, reconstructedUntil)
    const overlapEnd = Math.min(input.rangeEnd, segmentEnd)
    if (overlapEnd <= overlapStart) continue
    if (overlapStart > reconstructedUntil) break
    text += segment.text_exact.slice(overlapStart - segmentStart, overlapEnd - segmentStart)
    reconstructedUntil = overlapEnd
    if (reconstructedUntil >= input.rangeEnd) break
  }
  return {
    text,
    complete: reconstructedUntil === input.rangeEnd,
  }
}

/**
 * The acting user's access for an asset read. A DAM asset ingested from an email attachment carries
 * that mailbox's content (its text, segments and excerpts are the attachment's), so it is readable
 * only when its parent email is in the acting user's own active mailboxes; every other asset keeps
 * tenant scope. See `mailAttachmentAssetAccessPredicate` for the identification rule.
 */
export type AssetTextReadContext = {
  db: CanonicalAgentExecutorContext['db']
  input: Pick<CanonicalAgentExecutorContext['input'], 'tenantId' | 'userId'> & {
    runtime?: { chatThreadId?: string | null }
    signal?: AbortSignal
  }
}

export async function resolveAssetAccess(ctx: AssetTextReadContext) {
  if (await isChatThreadTenantVisible(ctx)) {
    return {
      tenantId: ctx.input.tenantId,
      use: 'reading' as const,
      mailboxOwnerUserId: ctx.input.userId ?? null,
      hasActiveMailbox: false,
      sharedThreadMailAccessDisabled: true,
    }
  }
  return resolvePreparedObjectMailboxAccess(ctx.db, { use: 'reading',
    tenantId: ctx.input.tenantId,
    userId: ctx.input.userId,
  })
}

/** Restricts an `assets` query to the assets `access` may read. */
/**
 * A missing asset. When the run cannot read mail at all it also says that attachment documents
 * were outside the read, which is never a claim that none exists.
 */
function assetNotFound(message: string, access: PreparedObjectMailboxAccess) {
  const refusal = preparedObjectMailboxRefusal(access)
  return notFoundError(
    refusal ? `${message}. ${preparedObjectMailboxRefusalLimitation(refusal)}` : message
  )
}

/**
 * The limitation a multi-asset answer carries when the run cannot read mail at all: every
 * attachment document was outside it, so an empty or short answer is no claim that none exists.
 * A reader with an active mailbox gets none, so another member's attachments leave no trace.
 */
function assetMailboxLimitations(access: PreparedObjectMailboxAccess): string[] {
  const refusal = preparedObjectMailboxRefusal(access)
  return refusal ? [preparedObjectMailboxRefusalLimitation(refusal)] : []
}

/** An asset tool run carrying the acting user's access down to every discovery query. */
export type AssetSearchContext = CanonicalAgentExecutorContext & {
  readonly assetAccess: PreparedObjectMailboxAccess
  readonly companySetupScope?: {
    companyId: string
    lookbackStart: string | null
  }
}

async function prepareCompanySetupSourceRead(
  ctx: CanonicalAgentExecutorContext,
  source: 'asset' | 'note',
  verifiedBinding?: Awaited<ReturnType<typeof resolveCompanySetupTaskContext>>
) {
  const binding = verifiedBinding ?? (await resolveCompanySetupTaskContext(ctx))
  if (!binding) return null
  if (!ctx.input.userId || ctx.input.userId !== binding.creatorUserId) {
    return {
      kind: 'error' as const,
      output: actingUserRefusalError(
        'The Company Setup source reader is limited to the user who created this Setup Task.',
        { reason: 'company_setup_creator_mismatch' }
      ),
    }
  }

  const { CompanySetupService } = await import('../../../../services/CompanySetupService')
  const setup = new CompanySetupService(ctx.db as any)
  const position = await setup.getTrustedSourcePosition(
    ctx.input.tenantId,
    binding.taskId,
    source,
    binding.actorContext
  )
  if (
    position.company_id !== binding.companyId ||
    position.creator_user_id !== binding.creatorUserId
  ) {
    return {
      kind: 'error' as const,
      output: policyDeniedError('The Company Setup source position could not be verified.'),
    }
  }
  return { kind: 'setup' as const, binding, setup, position }
}

async function loadAssetBase(
  ctx: AssetTextReadContext,
  assetId: string,
  access: PreparedObjectMailboxAccess
): Promise<{
  asset: any
  versions: any[]
  currentVersion: any | null
  visibility: AssetMailVisibility
} | null> {
  const { input, db } = ctx
  // Another member's mail attachment reads exactly like a missing asset: no existence oracle.
  // The marker is selected in the same statement that applies the access filter.
  const asset = await db
    .selectFrom('assets')
    .selectAll()
    .select(mailAttachmentAssetFlag('assets.id', input.tenantId).as('mail_attachment_asset'))
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', assetId)
    .where('deleted_at', 'is', null)
    .where(internalToolBrokerResultExclusionPredicate('assets.id'))
    .where(artifactRenderBackingExclusionPredicate('assets.id', input.userId))
    .where(assetAccessFilter('assets', access))
    .executeTakeFirst()

  if (!asset) return null

  const versions = await db
    .selectFrom('asset_versions')
    .selectAll()
    .where('asset_id', '=', asset.id)
    .where('deleted_at', 'is', null)
    .orderBy('version_number', 'desc')
    .limit(10)
    .execute()

  const currentVersion =
    versions.find((version) => version.version_number === asset.current_version) ??
    versions[0] ??
    null

  return {
    asset,
    versions,
    currentVersion,
    visibility: assetMailVisibility(asset.mail_attachment_asset === true),
  }
}

export type AssetDocumentSearchPayload = {
  query?: string
  document_type?: 'pdf' | 'document' | 'any'
  selectors?: Array<Record<string, any>>
  date_range?: { from?: string; to?: string }
  extraction_filter?: 'any' | 'readable' | 'missing_or_weak' | 'ocr_failed'
  limit?: number
}

type AssetMatchEvidence = {
  evidence_type: string
  reason: string
  selector_type?: string
  source_field?: string
  value?: string | null
  entity_type?: string
  entity_id?: string
  contact_id?: string
  contact_name?: string | null
  company_id?: string
  company_name?: string | null
  email_message_id?: string
  email_thread_id?: string | null
  email_attachment_id?: string | null
  source_provider?: string | null
  source_object_id?: string | null
  source_parent_type?: string | null
  source_parent_id?: string | null
}

type AssetCandidate = {
  assetId: string
  firstSeen: number
  evidence: AssetMatchEvidence[]
}

function addAssetCandidate(
  candidates: Map<string, AssetCandidate>,
  order: { value: number },
  assetId: string | null | undefined,
  evidence: AssetMatchEvidence
): void {
  if (!assetId) return
  const current = candidates.get(assetId)
  if (!current) {
    candidates.set(assetId, { assetId, firstSeen: order.value++, evidence: [evidence] })
    return
  }

  const duplicate = current.evidence.some(
    (item) =>
      item.evidence_type === evidence.evidence_type &&
      item.source_field === evidence.source_field &&
      item.entity_id === evidence.entity_id &&
      item.email_message_id === evidence.email_message_id &&
      item.email_attachment_id === evidence.email_attachment_id &&
      item.value === evidence.value
  )
  if (!duplicate) current.evidence.push(evidence)
}

/**
 * The filters every discovery query applies to its `assets as a` join. The access filter runs in
 * the query itself, before its limit, so another member's mail attachments can neither be named
 * nor crowd readable documents out of the result.
 */
/**
 * Apply the existing company-asset associations before each discovery limit. Using an EXISTS
 * predicate avoids narrowing a search to a bounded, separately prefetched list of asset IDs.
 */
function baseAssetIdQuery(ctx: AssetSearchContext, payload: AssetDocumentSearchPayload): any {
  return applyAssetDocumentFilters(
    ctx.db
      .selectFrom('assets as a')
      .select(['a.id as asset_id'])
      .where('a.tenant_id', '=', ctx.input.tenantId)
      .where('a.deleted_at', 'is', null),
    payload,
    ctx.assetAccess,
    ctx.companySetupScope
  )
}

function extractEmailsFromContactData(contactData: unknown): string[] {
  const emails: string[] = []
  const record = (contactData as Record<string, unknown> | null | undefined) ?? {}

  for (const key of ['email', 'work_email', 'personal_email']) {
    const normalized = normalizeEmailAddress(record[key])
    if (normalized) emails.push(normalized)
  }

  const nested = record.emails
  if (Array.isArray(nested)) {
    for (const item of nested) {
      if (typeof item === 'string') {
        const normalized = normalizeEmailAddress(item)
        if (normalized) emails.push(normalized)
      } else if (item && typeof item === 'object') {
        const itemRecord = item as Record<string, unknown>
        const normalized = normalizeEmailAddress(itemRecord.value ?? itemRecord.email)
        if (normalized) emails.push(normalized)
      }
    }
  }

  return uniqueStrings(emails)
}

function contactDisplayName(row: {
  first_name?: string | null
  last_name?: string | null
}): string | null {
  return [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || null
}

async function loadAssetTextSummary(
  ctx: CanonicalAgentExecutorContext,
  assetVersionId: string | null | undefined
): Promise<{
  exists: boolean
  row_exists: boolean
  text_exists: boolean
  text_empty: boolean
  readable_for_ai: boolean
  text_source: string | null
  confidence: number | null
  char_count: number
  normalized_char_count: number
  extraction_quality: string
  warnings: string[]
} | null> {
  if (!assetVersionId) return null
  const [row, latestAttempt] = await Promise.all([
    ctx.db
      .selectFrom('asset_text')
      .select([
        'asset_version_id',
        'text_source',
        'confidence',
        sql<number>`length(text_plain)`.as('char_count'),
        sql<number>`length(btrim(text_plain))`.as('normalized_char_count'),
      ])
      .where('asset_version_id', '=', assetVersionId)
      .executeTakeFirst(),
    ctx.db
      .selectFrom('asset_text_extraction_attempt')
      .select(['quality_state', 'warnings_json'])
      .where('asset_version_id', '=', assetVersionId)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst(),
  ])

  if (!row) {
    const quality = latestAttempt?.quality_state ? String(latestAttempt.quality_state) : 'missing'
    return {
      exists: false,
      row_exists: false,
      text_exists: false,
      text_empty: quality === 'completed_empty',
      readable_for_ai: false,
      text_source: null,
      confidence: null,
      char_count: 0,
      normalized_char_count: 0,
      extraction_quality: quality,
      warnings: Array.isArray(latestAttempt?.warnings_json) ? latestAttempt.warnings_json : [],
    }
  }
  const normalizedCount = Number((row as any).normalized_char_count ?? 0)
  const textExists = normalizedCount > 0
  const quality =
    latestAttempt?.quality_state == null
      ? textExists
        ? 'usable'
        : 'completed_empty'
      : String(latestAttempt.quality_state)
  return {
    exists: textExists,
    row_exists: true,
    text_exists: textExists,
    text_empty: !textExists,
    readable_for_ai: textExists,
    text_source: String(row.text_source),
    confidence: row.confidence == null ? null : Number(row.confidence),
    char_count: Number((row as any).char_count ?? 0),
    normalized_char_count: normalizedCount,
    extraction_quality: quality,
    warnings: Array.isArray(latestAttempt?.warnings_json) ? latestAttempt.warnings_json : [],
  }
}

async function loadLatestExtractionAttempts(
  ctx: CanonicalAgentExecutorContext,
  assetVersionId: string | null | undefined
): Promise<any[]> {
  if (!assetVersionId) return []

  const rows = await ctx.db
    .selectFrom('asset_text_extraction_attempt')
    .selectAll()
    .where('asset_version_id', '=', assetVersionId)
    .orderBy('created_at', 'desc')
    .limit(6)
    .execute()

  return rows.map((row) => ({
    id: row.id,
    source: row.source,
    status: row.status,
    quality_state: row.quality_state,
    char_count: Number(row.char_count ?? 0),
    normalized_char_count: Number(row.normalized_char_count ?? 0),
    page_count: row.page_count == null ? null : Number(row.page_count),
    confidence: row.confidence == null ? null : Number(row.confidence),
    warnings: Array.isArray(row.warnings_json) ? row.warnings_json : [],
    errors: Array.isArray(row.errors_json) ? row.errors_json : [],
    metadata: row.metadata ?? {},
    started_at: dateIso(row.started_at),
    finished_at: dateIso(row.finished_at),
    created_at: dateIso(row.created_at),
  }))
}

function extractionMatchesFilter(
  textSummary: Awaited<ReturnType<typeof loadAssetTextSummary>>,
  attempts: any[],
  filter: AssetDocumentSearchPayload['extraction_filter']
): boolean {
  const resolvedFilter = filter ?? 'any'
  if (resolvedFilter === 'any') return true

  const readable = Boolean(textSummary?.readable_for_ai)
  if (resolvedFilter === 'readable') return readable
  if (resolvedFilter === 'missing_or_weak') {
    return (
      !readable ||
      textSummary?.extraction_quality === 'weak' ||
      textSummary?.extraction_quality === 'completed_empty' ||
      textSummary?.extraction_quality === 'missing'
    )
  }
  if (resolvedFilter === 'ocr_failed') {
    return attempts.some(
      (attempt) => attempt.source === 'ocr' && attempt.quality_state === 'failed'
    )
  }

  return true
}

function recommendedAssetDocumentToolCalls(
  asset: any,
  version: any,
  textSummary: any,
  attempts: any[]
) {
  if (asset.no_ai_usage) {
    return [
      {
        tool: 'document_lookup_one',
        reason: 'Inspect metadata only; no_ai_usage blocks extracted text access.',
        payload_preview: { asset_id: asset.id },
      },
    ]
  }

  if (asset.status !== 'ready' || version?.status !== 'ready') {
    return [
      {
        tool: 'document_lookup_one',
        reason: 'Asset or current version is not ready yet; inspect processing status first.',
        payload_preview: { asset_id: asset.id },
      },
    ]
  }

  if (textSummary?.readable_for_ai) {
    return [
      {
        tool: 'document_text_read',
        reason:
          'Canonical extracted text is readable; request a bounded excerpt before answering from file text.',
        payload_preview: { asset_id: asset.id, asset_version_id: version?.id },
      },
    ]
  }

  const latestOcrFailed = attempts.some(
    (attempt) => attempt.source === 'ocr' && attempt.quality_state === 'failed'
  )
  return [
    {
      tool: 'document_text_extract',
      reason: latestOcrFailed
        ? 'OCR has failed or text is unreadable; queue an explicit OCR retry if the user needs this document.'
        : 'Text is missing, empty, or weak; queue native PDF extraction plus OCR before reading text.',
      payload_preview: {
        asset_id: asset.id,
        asset_version_id: version?.id,
        mode: latestOcrFailed ? 'ocr_only' : 'native_then_ocr',
        force_ocr: latestOcrFailed,
      },
    },
  ]
}

async function discoverAssetsByTextLike(
  ctx: AssetSearchContext,
  payload: AssetDocumentSearchPayload,
  candidates: Map<string, AssetCandidate>,
  order: { value: number },
  text: string,
  selectorType: string,
  fields: Array<'metadata' | 'text'>
): Promise<void> {
  const term = `%${text.trim()}%`
  const limit = Math.max(10, Math.min((payload.limit ?? 10) * 4, 80))
  let query: any = ctx.db
    .selectFrom('assets as a')
    .leftJoin('asset_versions as av', (join) =>
      join.onRef('av.asset_id', '=', 'a.id').onRef('av.version_number', '=', 'a.current_version')
    )
    .leftJoin('asset_text as at', 'at.asset_version_id', 'av.id')
    .select([
      'a.id as asset_id',
      'a.title as title',
      'a.description as description',
      'a.original_filename as original_filename',
      'av.filename as version_filename',
      sql<boolean>`at.text_plain ilike ${term}`.as('text_matched'),
    ])
    .where('a.tenant_id', '=', ctx.input.tenantId)
    .where('a.deleted_at', 'is', null)
    .where((eb: any) => {
      const clauses = []
      if (fields.includes('metadata')) {
        clauses.push(
          eb('a.title', 'ilike', term),
          eb('a.description', 'ilike', term),
          eb('a.original_filename', 'ilike', term),
          eb('av.filename', 'ilike', term)
        )
      }
      if (fields.includes('text')) {
        clauses.push(eb('at.text_plain', 'ilike', term))
      }
      return eb.or(clauses)
    })

  query = applyAssetDocumentFilters(query, payload, ctx.assetAccess, ctx.companySetupScope)
  const rows = await query.orderBy('a.created_at', 'desc').limit(limit).execute()

  for (const row of rows) {
    const lowerText = text.trim().toLowerCase()
    const metadataMatches = [
      ['assets.title', row.title],
      ['assets.description', row.description],
      ['assets.original_filename', row.original_filename],
      ['asset_versions.filename', row.version_filename],
    ].filter(([, value]) =>
      String(value ?? '')
        .toLowerCase()
        .includes(lowerText)
    )

    if (metadataMatches.length > 0) {
      for (const [field, value] of metadataMatches.slice(0, 3)) {
        addAssetCandidate(candidates, order, row.asset_id, {
          evidence_type: 'metadata_text_match',
          selector_type: selectorType,
          reason: `${field} matched "${text.trim()}".`,
          source_field: field,
          value: value == null ? null : String(value),
        })
      }
    }

    if (row.text_matched) {
      addAssetCandidate(candidates, order, row.asset_id, {
        evidence_type: 'extracted_text_match',
        selector_type: selectorType,
        reason: `Extracted text contains "${text.trim()}".`,
        source_field: 'asset_text.text_plain',
        value: text.trim(),
      })
    }
  }
}

async function discoverAssetsByEntityLinks(
  ctx: AssetSearchContext,
  payload: AssetDocumentSearchPayload,
  candidates: Map<string, AssetCandidate>,
  order: { value: number },
  entityTypes: string[],
  entityIds: string[],
  baseEvidence: Omit<AssetMatchEvidence, 'entity_type' | 'entity_id' | 'reason'>
): Promise<void> {
  const uniqueEntityIds = uniqueStrings(entityIds)
  if (entityTypes.length === 0 || uniqueEntityIds.length === 0) return

  let query: any = ctx.db
    .selectFrom('asset_entity_links as ael')
    .innerJoin('assets as a', 'a.id', 'ael.asset_id')
    .select(['a.id as asset_id', 'ael.entity_type', 'ael.entity_id'])
    .where('a.tenant_id', '=', ctx.input.tenantId)
    .where('a.deleted_at', 'is', null)
    .where('ael.entity_type', 'in', entityTypes)
    .where('ael.entity_id', 'in', uniqueEntityIds)

  query = applyAssetDocumentFilters(query, payload, ctx.assetAccess, ctx.companySetupScope)
  const rows = await query.limit(100).execute()
  for (const row of rows) {
    addAssetCandidate(candidates, order, row.asset_id, {
      ...baseEvidence,
      evidence_type: baseEvidence.evidence_type,
      entity_type: row.entity_type,
      entity_id: row.entity_id,
      reason: `DAM entity link matched ${row.entity_type}:${row.entity_id}.`,
      source_field: 'asset_entity_links',
    })
  }
}

async function discoverAssetsBySource(
  ctx: AssetSearchContext,
  payload: AssetDocumentSearchPayload,
  candidates: Map<string, AssetCandidate>,
  order: { value: number },
  selector: Record<string, any>
): Promise<void> {
  let query: any = ctx.db
    .selectFrom('asset_sources as asrc')
    .innerJoin('assets as a', 'a.id', 'asrc.asset_id')
    .select([
      'a.id as asset_id',
      'asrc.source_provider',
      'asrc.source_object_id',
      'asrc.source_parent_type',
      'asrc.source_parent_id',
    ])
    .where('a.tenant_id', '=', ctx.input.tenantId)
    .where('a.deleted_at', 'is', null)

  if (selector.source_provider)
    query = query.where('asrc.source_provider', '=', selector.source_provider)
  if (selector.source_account_id) {
    query = query.where('asrc.source_account_id', '=', selector.source_account_id)
  }
  if (selector.source_object_id) {
    query = query.where('asrc.source_object_id', '=', selector.source_object_id)
  }
  if (selector.source_parent_type) {
    query = query.where('asrc.source_parent_type', '=', selector.source_parent_type)
  }
  if (selector.source_parent_id) {
    query = query.where('asrc.source_parent_id', '=', selector.source_parent_id)
  }

  query = applyAssetDocumentFilters(query, payload, ctx.assetAccess, ctx.companySetupScope)
  const rows = await query.limit(100).execute()
  for (const row of rows) {
    addAssetCandidate(candidates, order, row.asset_id, {
      evidence_type: 'asset_source_match',
      selector_type: 'source',
      reason: 'Asset source/provenance matched the requested source selector.',
      source_field: 'asset_sources',
      source_provider: row.source_provider,
      source_object_id: row.source_object_id,
      source_parent_type: row.source_parent_type,
      source_parent_id: row.source_parent_id,
    })
  }
}

async function discoverAssetsByEmailMessageIds(
  ctx: AssetSearchContext,
  payload: AssetDocumentSearchPayload,
  candidates: Map<string, AssetCandidate>,
  order: { value: number },
  messageIds: string[],
  selectorType: string,
  reasonPrefix: string
): Promise<void> {
  const uniqueMessageIds = uniqueStrings(messageIds)
  if (uniqueMessageIds.length === 0) return

    const attachmentRows: Awaited<ReturnType<typeof listAttachmentMessagesPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listAttachmentMessagesPage(ctx, payload, uniqueMessageIds, after)
      attachmentRows.push(...page.rows)
      after = page.next
    } while (after)
  for (const row of attachmentRows) {
    addAssetCandidate(candidates, order, row.asset_id, {
      evidence_type: 'email_attachment_match',
      selector_type: selectorType,
      reason: `${reasonPrefix} matched an email attachment.`,
      source_field: 'email_attachment.asset_id',
      value: row.filename,
      email_message_id: row.email_message_id,
      email_thread_id: row.email_thread_id,
      email_attachment_id: row.email_attachment_id,
    })
  }

  await discoverAssetsByEntityLinks(
    ctx,
    payload,
    candidates,
    order,
    ['email_message'],
    uniqueMessageIds,
    {
      evidence_type: 'email_message_entity_link_match',
      selector_type: selectorType,
    }
  )

  for (const messageId of uniqueMessageIds) {
    await discoverAssetsBySource(ctx, payload, candidates, order, {
      selector_type: 'source',
      source_parent_type: 'email_message',
      source_parent_id: messageId,
    })
  }
}

async function discoverAssetsByEmailThreadIds(
  ctx: AssetSearchContext,
  payload: AssetDocumentSearchPayload,
  candidates: Map<string, AssetCandidate>,
  order: { value: number },
  threadIds: string[],
  selectorType: string,
  reasonPrefix: string
): Promise<void> {
  const uniqueThreadIds = uniqueStrings(threadIds)
  if (uniqueThreadIds.length === 0) return

    const attachmentRows: Awaited<ReturnType<typeof listAttachmentThreadsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listAttachmentThreadsPage(ctx, payload, uniqueThreadIds, after)
      attachmentRows.push(...page.rows)
      after = page.next
    } while (after)
  for (const row of attachmentRows) {
    addAssetCandidate(candidates, order, row.asset_id, {
      evidence_type: 'email_thread_attachment_match',
      selector_type: selectorType,
      reason: `${reasonPrefix} matched an attachment in the email thread.`,
      source_field: 'email_message.thread_id',
      value: row.filename,
      email_message_id: row.email_message_id,
      email_thread_id: row.email_thread_id,
      email_attachment_id: row.email_attachment_id,
    })
  }

  await discoverAssetsByEntityLinks(
    ctx,
    payload,
    candidates,
    order,
    ['email_thread'],
    uniqueThreadIds,
    {
      evidence_type: 'email_thread_entity_link_match',
      selector_type: selectorType,
    }
  )

  for (const threadId of uniqueThreadIds) {
    await discoverAssetsBySource(ctx, payload, candidates, order, {
      selector_type: 'source',
      source_parent_type: 'email_thread',
      source_parent_id: threadId,
    })
  }
}

async function discoverAssetsByEmailAddresses(
  ctx: AssetSearchContext,
  payload: AssetDocumentSearchPayload,
  candidates: Map<string, AssetCandidate>,
  order: { value: number },
  emailAddresses: string[],
  selectorType: string,
  reasonPrefix: string
): Promise<void> {
  const emails = uniqueStrings(emailAddresses.map((value) => normalizeEmailAddress(value)))
  if (emails.length === 0) return

  for (const email of emails.slice(0, 10)) {
    const rows: Awaited<ReturnType<typeof listAttachmentAddressPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listAttachmentAddressPage(ctx, payload, email, after)
      rows.push(...page.rows)
      after = page.next
    } while (after)
    for (const row of rows) {
      addAssetCandidate(candidates, order, row.asset_id, {
        evidence_type: 'email_address_attachment_match',
        selector_type: selectorType,
        reason: `${reasonPrefix} matched an email participant address with an attachment.`,
        source_field: 'email_message.addresses',
        value: email,
        email_message_id: row.email_message_id,
        email_thread_id: row.email_thread_id,
        email_attachment_id: row.email_attachment_id,
      })
    }
  }
}

async function resolveContactSelector(
  ctx: CanonicalAgentExecutorContext,
  selector: Record<string, any>
): Promise<Array<{ id: string; name: string | null; emails: string[] }>> {
  let query: any = ctx.db
    .selectFrom('contact as p')
    .leftJoin('contact_company as cc', (join) =>
      join.onRef('cc.contact_id', '=', 'p.id').onRef('cc.tenant_id', '=', 'p.tenant_id')
    )
    .select(['p.id', 'p.first_name', 'p.last_name', 'p.contacts', 'cc.email as company_link_email'])
    .where('p.tenant_id', '=', ctx.input.tenantId)

  if (selector.contact_id) {
    query = query.where('p.id', '=', selector.contact_id)
  } else if (selector.email_address) {
    const email = normalizeEmailAddress(selector.email_address)
    query = query.where((eb: any) =>
      eb.or([
        sql<boolean>`lower(coalesce(p.contacts->>'email', '')) = ${email}`,
        sql<boolean>`lower(coalesce(cc.email, '')) = ${email}`,
      ])
    )
  } else if (selector.name) {
    const term = `%${selector.name.trim()}%`
    query = query.where((eb: any) =>
      eb.or([
        sql<boolean>`concat_ws(' ', p.first_name, p.last_name) ilike ${term}`,
        eb('p.first_name', 'ilike', term),
        eb('p.last_name', 'ilike', term),
      ])
    )
  }

  const rows = await query.limit(20).execute()
  const byId = new Map<string, { id: string; name: string | null; emails: string[] }>()

  for (const row of rows) {
    const existing = byId.get(row.id) ?? {
      id: row.id,
      name: contactDisplayName(row),
      emails: [],
    }
    existing.emails = uniqueStrings([
      ...existing.emails,
      ...extractEmailsFromContactData(row.contacts),
      normalizeEmailAddress(row.company_link_email),
    ])
    byId.set(row.id, existing)
  }

  return [...byId.values()]
}

async function discoverAssetsByContact(
  ctx: AssetSearchContext,
  payload: AssetDocumentSearchPayload,
  candidates: Map<string, AssetCandidate>,
  order: { value: number },
  selector: Record<string, any>
): Promise<void> {
  const contacts = await resolveContactSelector(ctx, selector)
  const contactIds = contacts.map((contact) => contact.id)
  const emails = uniqueStrings(contacts.flatMap((contact) => contact.emails))

  await discoverAssetsByEntityLinks(
    ctx,
    payload,
    candidates,
    order,
    ['contact', 'person', 'crm_contact'],
    contactIds,
    {
      evidence_type: 'contact_entity_link_match',
      selector_type: 'contact',
    }
  )

  if (contactIds.length > 0) {
    const rows: Awaited<ReturnType<typeof listAttachmentContactsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listAttachmentContactsPage(ctx, payload, contactIds, after)
      rows.push(...page.rows)
      after = page.next
    } while (after)
    for (const row of rows) {
      const contact = contacts.find((item) => item.id === row.contact_id)
      addAssetCandidate(candidates, order, row.asset_id, {
        evidence_type: 'contact_email_attachment_match',
        selector_type: 'contact',
        reason: 'Resolved contact participates in an email with this attachment.',
        source_field: 'email_contact_link',
        contact_id: row.contact_id,
        contact_name: contact?.name ?? null,
        value: row.filename,
        email_message_id: row.email_message_id,
        email_thread_id: row.email_thread_id,
        email_attachment_id: row.email_attachment_id,
      })
    }
  }

  await discoverAssetsByEmailAddresses(
    ctx,
    payload,
    candidates,
    order,
    selector.email_address ? uniqueStrings([selector.email_address, ...emails]) : emails,
    'contact',
    'Resolved contact'
  )
}

async function resolveCompanySelector(
  ctx: CanonicalAgentExecutorContext,
  selector: Record<string, any>
): Promise<Array<{ id: string; name: string }>> {
  let query: any = ctx.db
    .selectFrom('company')
    .select(['id', 'name'])
    .where('tenant_id', '=', ctx.input.tenantId)

  if (selector.company_id) {
    query = query.where('id', '=', selector.company_id)
  } else if (selector.name) {
    query = query.where('name', 'ilike', `%${selector.name.trim()}%`)
  }

  return query.orderBy('name', 'asc').limit(20).execute()
}

async function discoverAssetsByCompany(
  ctx: AssetSearchContext,
  payload: AssetDocumentSearchPayload,
  candidates: Map<string, AssetCandidate>,
  order: { value: number },
  selector: Record<string, any>
): Promise<void> {
  const companies = await resolveCompanySelector(ctx, selector)
  const companyIds = companies.map((company) => company.id)
  if (companyIds.length === 0) return

  await discoverAssetsByEntityLinks(ctx, payload, candidates, order, ['company'], companyIds, {
    evidence_type: 'company_entity_link_match',
    selector_type: 'company',
  })

  let contactQuery: any = ctx.db
    .selectFrom('contact_company as cc')
    .leftJoin('contact as p', (join) =>
      join.onRef('p.id', '=', 'cc.contact_id').onRef('p.tenant_id', '=', 'cc.tenant_id')
    )
    .select([
      'cc.contact_id',
      'cc.company_id',
      'cc.email as company_link_email',
      'p.contacts as contact_data',
      'p.first_name',
      'p.last_name',
    ])
    .where('cc.tenant_id', '=', ctx.input.tenantId)
    .where('cc.company_id', 'in', companyIds)
    .where('cc.is_current', '=', true)

  const companyContacts = await contactQuery.limit(100).execute()
  const contactIds = uniqueStrings(companyContacts.map((row: CompanyContactRow) => row.contact_id))
  const emails = uniqueStrings(
    companyContacts.flatMap((row: CompanyContactRow) => [
      normalizeEmailAddress(row.company_link_email),
      ...extractEmailsFromContactData(row.contact_data),
    ])
  )

  await discoverAssetsByEntityLinks(
    ctx,
    payload,
    candidates,
    order,
    ['contact', 'person', 'crm_contact'],
    contactIds,
    {
      evidence_type: 'company_contact_entity_link_match',
      selector_type: 'company',
    }
  )

  if (contactIds.length > 0) {
    const rows: Awaited<ReturnType<typeof listAttachmentCompanyContactsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listAttachmentCompanyContactsPage(ctx, payload, contactIds, after)
      rows.push(...page.rows)
      after = page.next
    } while (after)
    for (const row of rows) {
      const companyContact = companyContacts.find(
        (item: CompanyContactRow) => item.contact_id === row.contact_id
      )
      const company = companies.find((item) => item.id === companyContact?.company_id)
      addAssetCandidate(candidates, order, row.asset_id, {
        evidence_type: 'company_contact_email_attachment_match',
        selector_type: 'company',
        reason:
          'A current contact at the resolved company participates in an email with this attachment.',
        source_field: 'contact_company/email_contact_link',
        company_id: company?.id,
        company_name: company?.name ?? null,
        contact_id: row.contact_id,
        contact_name: companyContact ? contactDisplayName(companyContact) : null,
        value: row.filename,
        email_message_id: row.email_message_id,
        email_thread_id: row.email_thread_id,
        email_attachment_id: row.email_attachment_id,
      })
    }
  }

  await discoverAssetsByEmailAddresses(
    ctx,
    payload,
    candidates,
    order,
    emails,
    'company',
    'Resolved company contact'
  )
}

async function loadAssetConnections(ctx: CanonicalAgentExecutorContext, assetId: string) {
  const [entityLinks, sources, emailAttachments] = await Promise.all([
    ctx.db
      .selectFrom('asset_entity_links')
      .selectAll()
      .where('asset_id', '=', assetId)
      .orderBy('created_at', 'desc')
      .limit(50)
      .execute(),
    ctx.db
      .selectFrom('asset_sources')
      .selectAll()
      .where('asset_id', '=', assetId)
      .orderBy('created_at', 'desc')
      .limit(20)
      .execute(),
    (async () => {
      const rows: Awaited<ReturnType<typeof listAssetEmailAttachmentsPage>>['rows'] = []
      let after: string | null = null
      do {
        const page = await listAssetEmailAttachmentsPage({ tenantId: ctx.input.tenantId, trx: ctx.db }, assetId, after)
        rows.push(...page.rows)
        after = page.next
      } while (after)
      return rows
    })(),
  ])

  return {
    entity_links: entityLinks.map((link) => ({
      id: link.id,
      entity_type: link.entity_type,
      entity_id: link.entity_id,
      created_at: dateIso(link.created_at),
    })),
    sources: sources.map((source) => ({
      id: source.id,
      source_provider: source.source_provider,
      source_account_id: source.source_account_id,
      source_object_id: source.source_object_id,
      source_parent_type: source.source_parent_type,
      source_parent_id: source.source_parent_id,
      created_at: dateIso(source.created_at),
    })),
    email_attachments: emailAttachments.map((attachment) => ({
      email_attachment_id: attachment.email_attachment_id,
      email_message_id: attachment.email_message_id,
      email_thread_id: attachment.email_thread_id,
      asset_version_id: attachment.asset_version_id,
      filename: attachment.filename,
      mime_type: attachment.mime_type,
      dam_ingest_status: attachment.dam_ingest_status,
      email_subject: attachment.email_subject,
      email_thread_subject: attachment.email_thread_subject,
      email_received_at: dateIso(attachment.email_received_at),
      email_sent_at: dateIso(attachment.email_sent_at),
    })),
  }
}

async function executeAssetDocumentSearch(
  ctx: CanonicalAgentExecutorContext,
  payload: AssetDocumentSearchPayload,
  access: PreparedObjectMailboxAccess,
  setupRead?: Awaited<ReturnType<typeof prepareCompanySetupSourceRead>>
) {
  if (!setupRead) return runAssetDocumentSearch({ ...ctx, assetAccess: access }, payload)
  if (setupRead.kind === 'error') return setupRead.output

  const explicitCompanySelectors = (payload.selectors ?? []).filter(
    (selector) => selector.selector_type === 'company'
  )
  if (
    explicitCompanySelectors.some((selector) => selector.company_id !== setupRead.binding.companyId)
  ) {
    return policyDeniedError(
      'The requested Company selector does not match the active Company Setup Task.'
    )
  }

  const baseContext: AssetSearchContext = {
    ...ctx,
    assetAccess: access,
    companySetupScope: {
      companyId: setupRead.binding.companyId,
      lookbackStart: setupRead.position.lookback_start,
    },
  }
  const result = await runAssetDocumentSearch(baseContext, payload)
  let parsed: Record<string, any>
  try {
    parsed = JSON.parse(result)
  } catch {
    return result
  }
  if (!Array.isArray(parsed.results)) return result

  const sourceRefs = parsed.results
    .map((item: any) => item?.asset?.id)
    .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
    .map((id: string) => ({ id }))
  const reasonCodes = ['asset_document_search_is_non_exhaustive']
  await setupRead.setup.recordTrustedSourcePage(
    ctx.input.tenantId,
    setupRead.binding.taskId,
    {
      source: 'asset',
      input_cursor: setupRead.position.input_cursor,
      page_item_count: parsed.results.length,
      known_total: null,
      next_cursor: null,
      has_more: false,
      coverage_quality: 'partial',
      reason_codes: reasonCodes,
      observed_source_refs: sourceRefs,
    },
    setupRead.binding.actorContext
  )

  return JSON.stringify(
    {
      ...parsed,
      effective_setup_scope: {
        company_id: setupRead.position.company_id,
        principal_binding: 'company_setup_task_creator',
        lookback_start: setupRead.position.lookback_start,
        query_preserved: payload.query ?? null,
        explicit_company_selector_matched: explicitCompanySelectors.length > 0,
      },
      setup_source_observation: {
        source: 'asset',
        returned_count: parsed.results.length,
        known_total: null,
        has_more: false,
        coverage_quality: 'partial',
        reason_codes: reasonCodes,
        observed_source_refs: sourceRefs,
      },
    },
    null,
    2
  )
}

async function runAssetDocumentSearch(
  ctx: AssetSearchContext,
  payload: AssetDocumentSearchPayload
) {
  const access = ctx.assetAccess
  const candidates = new Map<string, AssetCandidate>()
  const order = { value: 0 }
  const limit = Math.max(1, Math.min(payload.limit ?? 10, 20))

  if (payload.query?.trim()) {
    await discoverAssetsByTextLike(ctx, payload, candidates, order, payload.query, 'query', [
      'metadata',
      'text',
    ])
  }

  for (const selector of payload.selectors ?? []) {
    switch (selector.selector_type) {
      case 'asset_id': {
        let query = baseAssetIdQuery(ctx, payload).where('a.id', '=', selector.asset_id)
        if (selector.asset_version_id) {
          query = query.where(
            sql<boolean>`exists (
              select 1 from asset_versions av
              where av.asset_id = a.id
                and av.id = ${selector.asset_version_id}::uuid
                and av.deleted_at is null
            )`
          )
        }
        const rows = await query.limit(1).execute()
        for (const row of rows) {
          addAssetCandidate(candidates, order, row.asset_id, {
            evidence_type: 'asset_id_match',
            selector_type: 'asset_id',
            reason: 'Exact asset id selector matched.',
            source_field: 'assets.id',
            value: selector.asset_id,
          })
        }
        break
      }
      case 'filename_or_title':
        await discoverAssetsByTextLike(
          ctx,
          payload,
          candidates,
          order,
          selector.text,
          selector.selector_type,
          ['metadata']
        )
        break
      case 'text_contains':
        await discoverAssetsByTextLike(
          ctx,
          payload,
          candidates,
          order,
          selector.text,
          selector.selector_type,
          ['text']
        )
        break
      case 'email_message':
        await discoverAssetsByEmailMessageIds(
          ctx,
          payload,
          candidates,
          order,
          [selector.message_id],
          'email_message',
          'Email message selector'
        )
        break
      case 'email_thread':
        await discoverAssetsByEmailThreadIds(
          ctx,
          payload,
          candidates,
          order,
          [selector.thread_id],
          'email_thread',
          'Email thread selector'
        )
        break
      case 'contact':
        await discoverAssetsByContact(ctx, payload, candidates, order, selector)
        break
      case 'company':
        await discoverAssetsByCompany(ctx, payload, candidates, order, selector)
        break
      case 'entity_link':
        await discoverAssetsByEntityLinks(
          ctx,
          payload,
          candidates,
          order,
          [selector.entity_type],
          [selector.entity_id],
          {
            evidence_type: 'entity_link_match',
            selector_type: 'entity_link',
          }
        )
        break
      case 'source':
        await discoverAssetsBySource(ctx, payload, candidates, order, selector)
        break
      default:
        break
    }
  }

  const sortedCandidates = [...candidates.values()].sort((left, right) => {
    const scoreDelta = right.evidence.length - left.evidence.length
    return scoreDelta || left.firstSeen - right.firstSeen
  })

  const results = []
  for (const candidate of sortedCandidates) {
    if (results.length >= limit) break
    const loaded = await loadAssetBase(ctx, candidate.assetId, access)
    if (!loaded) continue

    const textSummary = await loadAssetTextSummary(ctx, loaded.currentVersion?.id)
    const attempts = await loadLatestExtractionAttempts(ctx, loaded.currentVersion?.id)
    if (!extractionMatchesFilter(textSummary, attempts, payload.extraction_filter)) continue

    const connections = await loadAssetConnections(ctx, loaded.asset.id)
    results.push({
      asset: {
        id: loaded.asset.id,
        title: loaded.asset.title,
        description_present: Boolean(loaded.asset.description),
        original_filename: loaded.asset.original_filename,
        mime: loaded.asset.mime,
        size_bytes: loaded.asset.size_bytes == null ? null : Number(loaded.asset.size_bytes),
        read_only: Boolean(loaded.asset.read_only),
        no_ai_usage: Boolean(loaded.asset.no_ai_usage),
        current_version: loaded.asset.current_version,
        status: loaded.asset.status,
        owner_id: loaded.asset.owner_id,
        created_at: dateIso(loaded.asset.created_at),
        updated_at: dateIso(loaded.asset.updated_at),
        visibility: loaded.visibility,
      },
      current_version: serializeAssetVersion(loaded.currentVersion),
      match: {
        score: candidate.evidence.length,
        evidence: candidate.evidence.slice(0, 12),
      },
      connections,
      extracted_text: textSummary ?? {
        exists: false,
        row_exists: false,
        text_exists: false,
        text_empty: false,
        readable_for_ai: false,
        text_source: null,
        confidence: null,
        char_count: 0,
        normalized_char_count: 0,
        extraction_quality: 'missing',
        warnings: [],
      },
      extraction_attempts: attempts,
      recommended_next_tool_calls: recommendedAssetDocumentToolCalls(
        loaded.asset,
        loaded.currentVersion,
        textSummary,
        attempts
      ),
    })
  }

  return JSON.stringify(
    {
      source_policy: {
        ...DETAIL_SOURCE_POLICY,
        raw_file_text_included: false,
      },
      content_policy: contentPolicy(
        [
          'asset metadata',
          'asset version metadata',
          'connection evidence',
          'text extraction status metadata',
          'latest extraction attempt metadata',
        ],
        ['file bytes', 'extracted file text']
      ),
      search: {
        query: payload.query ?? null,
        document_type: payload.document_type ?? 'pdf',
        extraction_filter: payload.extraction_filter ?? 'any',
        candidate_count: candidates.size,
        returned_count: results.length,
        limit,
      },
      results,
      limitations: assetMailboxLimitations(access),
    },
    null,
    2
  )
}

type AssetTextExtractionRequestPayload = {
  asset_id: string
  asset_version_id?: string
  mode?: 'native_then_ocr' | 'native_only' | 'ocr_only'
  force_ocr?: boolean
  reason?: string | null
}

export async function ensureAssetExtractionJob(
  ctx: AssetTextReadContext,
  input: {
    assetId: string
    assetVersionId: string
    jobType: 'text_extract' | 'ocr'
    priority: number
    payload: Record<string, unknown>
  }
) {
  const forceRefresh =
    input.payload.force === true ||
    input.payload.force_ocr === true ||
    input.payload.forceOcr === true
  const readiness = await new PreparedAssetReadinessService(ctx.db).resolve({
    tenantId: ctx.input.tenantId,
    assetId: input.assetId,
    assetVersionId: input.assetVersionId,
    requirement: requirementForAssetJobType(input.jobType),
    explicitOcr: forceRefresh,
  })
  if (
    !forceRefresh &&
    (readiness.state === 'ready_reusable' || readiness.reason === 'ocr_not_required_native_usable')
  ) {
    return {
      id: null,
      job_type: input.jobType,
      status: 'completed',
      priority: input.priority,
      deduped: true,
      readiness_reused: true,
      readiness: readiness,
      created_at: null,
      updated_at: null,
    }
  }
  if (
    !forceRefresh &&
    !shouldEnqueuePreparedAssetWork(readiness) &&
    readiness.state !== 'in_progress'
  ) {
    return {
      id: null,
      job_type: input.jobType,
      status: 'completed',
      priority: input.priority,
      deduped: true,
      readiness_reused: false,
      readiness,
      created_at: null,
      updated_at: null,
    }
  }

  const existing = await ctx.db
    .selectFrom('asset_processing_jobs')
    .select(['id', 'job_type', 'status', 'priority', 'created_at', 'updated_at'])
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('asset_id', '=', input.assetId)
    .where('asset_version_id', '=', input.assetVersionId)
    .where('job_type', '=', input.jobType)
    .where('status', 'in', ['pending', 'running', 'failed'])
    .where(sql<boolean>`attempts < max_attempts`)
    .orderBy('created_at', 'desc')
    .executeTakeFirst()

  if (existing) {
    await recordFileReadRequest(ctx.db, { tenantId: ctx.input.tenantId, jobId: existing.id,
      requestedByTool: input.payload.requested_by_tool })
    return {
      id: existing.id,
      job_type: existing.job_type,
      status: existing.status,
      priority: existing.priority,
      deduped: true,
      created_at: dateIso(existing.created_at),
      updated_at: dateIso(existing.updated_at),
    }
  }

  const inserted = await ctx.db
    .insertInto('asset_processing_jobs')
    .values({
      tenant_id: ctx.input.tenantId,
      asset_id: input.assetId,
      asset_version_id: input.assetVersionId,
      job_type: input.jobType,
      status: 'pending',
      priority: input.priority,
      payload: { ...input.payload, ...providerBudgetSourceFields(ctx.input.tenantId) },
    } as any)
    .returning(['id', 'job_type', 'status', 'priority', 'created_at', 'updated_at'])
    .executeTakeFirstOrThrow()

  return {
    id: inserted.id,
    job_type: inserted.job_type,
    status: inserted.status,
    priority: inserted.priority,
    deduped: false,
    created_at: dateIso(inserted.created_at),
    updated_at: dateIso(inserted.updated_at),
  }
}

async function executeAssetTextExtractionRequest(
  ctx: CanonicalAgentExecutorContext,
  payload: AssetTextExtractionRequestPayload,
  access: PreparedObjectMailboxAccess
) {
  const loaded = await loadAssetBase(ctx, payload.asset_id, access)
  if (!loaded) return assetNotFound('Asset not found', access)

  if (loaded.asset.no_ai_usage) {
    return formatStructuredError({
      error_code: 'PERMISSION_DENIED',
      message: 'Asset text extraction is blocked because no_ai_usage is enabled for this asset.',
      runtime_retryable: false,
      planner_retryable: false,
    })
  }

  const version =
    (payload.asset_version_id
      ? loaded.versions.find((candidate) => candidate.id === payload.asset_version_id)
      : loaded.currentVersion) ?? null

  if (!version) return notFoundError('Asset version not found')

  const extractionSupport = resolveAssetTextExtractionSupport({
    mime: version.mime || loaded.asset.mime,
    filename: version.filename || loaded.asset.original_filename,
  })
  if (!extractionSupport.supported) {
    return formatStructuredError({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message: 'This asset format does not have a bounded native text extractor.',
      detected: {
        mime: version.mime || loaded.asset.mime || null,
        filename: version.filename || loaded.asset.original_filename || null,
        reason: extractionSupport.reason,
      },
      recovery: {
        strategy: 'use_asset_metadata_only_or_supply_a_supported_text_document',
        tool_name: 'document_lookup_one',
      },
      runtime_retryable: false,
      planner_retryable: true,
    })
  }

  const sizeBytes = Number(version.size_bytes ?? loaded.asset.size_bytes ?? 0)
  if (Number.isFinite(sizeBytes) && sizeBytes > extractionSupport.maxInputBytes) {
    return formatStructuredError({
      error_code: 'TOOL_RESULT_OVERSIZE',
      message: 'The asset exceeds the bounded extraction input size for this format.',
      detected: {
        format: extractionSupport.format,
        size_bytes: sizeBytes,
        max_input_bytes: extractionSupport.maxInputBytes,
      },
      recovery: {
        strategy: 'use_asset_metadata_only_or_upload_a_smaller_source_document',
        tool_name: 'document_lookup_one',
      },
      runtime_retryable: false,
      planner_retryable: true,
    })
  }

  const mode = payload.mode ?? 'native_then_ocr'
  if (mode === 'ocr_only' && !extractionSupport.ocrSupported) {
    return formatStructuredError({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message: 'OCR-only extraction is available for PDF assets only.',
      detected: {
        format: extractionSupport.format,
        requested_mode: mode,
        supported_mode: 'native_only',
      },
      recovery: {
        strategy: 'retry_with_native_only',
        tool_name: 'document_text_extract',
        example: {
          asset_id: loaded.asset.id,
          asset_version_id: version.id,
          mode: 'native_only',
        },
      },
      runtime_retryable: false,
      planner_retryable: true,
    })
  }
  const effectiveMode = extractionSupport.ocrSupported ? mode : 'native_only'
  const requestedJobs: Array<{
    jobType: 'text_extract' | 'ocr'
    priority: number
    payload: Record<string, unknown>
  }> = []

  if (effectiveMode === 'native_then_ocr' || effectiveMode === 'native_only') {
    requestedJobs.push({
      jobType: 'text_extract',
      priority: 60,
      payload: {
        source: extractionSupport.source,
        format: extractionSupport.format,
        coverage_contract: 'prepared_asset_text.v1',
        requested_by_tool: 'document_text_extract',
        reason: payload.reason ?? null,
      },
    })
  }

  if (effectiveMode === 'native_then_ocr' || effectiveMode === 'ocr_only') {
    requestedJobs.push({
      jobType: 'ocr',
      priority: mode === 'ocr_only' ? 60 : 70,
      payload: {
        languages: ['de', 'en'],
        force_ocr: Boolean(payload.force_ocr),
        requested_by_tool: 'document_text_extract',
        reason: payload.reason ?? null,
      },
    })
  }

  const jobs = []
  for (const job of requestedJobs) {
    jobs.push(
      await ensureAssetExtractionJob(ctx, {
        assetId: loaded.asset.id,
        assetVersionId: version.id,
        jobType: job.jobType,
        priority: job.priority,
        payload: job.payload,
      })
    )
  }

  const [textSummary, attempts] = await Promise.all([
    loadAssetTextSummary(ctx, version.id),
    loadLatestExtractionAttempts(ctx, version.id),
  ])

  return JSON.stringify(
    {
      source_policy: {
        ...DETAIL_SOURCE_POLICY,
        raw_file_text_included: false,
      },
      content_policy: contentPolicy(
        ['asset metadata', 'asset version metadata', 'queued extraction job metadata'],
        ['file bytes', 'extracted file text']
      ),
      request: {
        requested_mode: mode,
        effective_mode: effectiveMode,
        force_ocr: Boolean(payload.force_ocr),
        reason: payload.reason ?? null,
      },
      extraction_capability: {
        format: extractionSupport.format,
        source: extractionSupport.source,
        native_extraction: extractionSupport.nativeExtraction,
        ocr_supported: extractionSupport.ocrSupported,
        max_input_bytes: extractionSupport.maxInputBytes,
        detection: extractionSupport.detection,
        mime_format: extractionSupport.mimeFormat,
        extension_format: extractionSupport.extensionFormat,
        format_mismatch: extractionSupport.formatMismatch,
        warnings: extractionSupport.warnings,
      },
      coverage: {
        coverage_status: jobs.some((job) => job.status !== 'completed')
          ? 'in_progress'
          : 'complete_for_request',
        limitations: extractionSupport.ocrSupported
          ? []
          : ['OCR is not applicable to this native text format.'],
      },
      asset: {
        id: loaded.asset.id,
        title: loaded.asset.title,
        original_filename: loaded.asset.original_filename,
        mime: loaded.asset.mime,
        status: loaded.asset.status,
        no_ai_usage: Boolean(loaded.asset.no_ai_usage),
        visibility: loaded.visibility,
      },
      version: serializeAssetVersion(version),
      jobs,
      extracted_text: textSummary ?? {
        exists: false,
        row_exists: false,
        text_exists: false,
        text_empty: false,
        readable_for_ai: false,
        text_source: null,
        confidence: null,
        char_count: 0,
        normalized_char_count: 0,
        extraction_quality: 'missing',
        warnings: [],
      },
      extraction_attempts: attempts,
    },
    null,
    2
  )
}

function serializeAssetVersion(version: any) {
  if (!version) return null
  return {
    id: version.id,
    version_number: version.version_number,
    filename: version.filename,
    mime: version.mime,
    size_bytes: version.size_bytes == null ? null : Number(version.size_bytes),
    checksum_present: Boolean(version.checksum),
    metadata: version.metadata ?? {},
    status: version.status,
    created_by: version.created_by,
    created_at: dateIso(version.created_at),
    updated_at: dateIso(version.updated_at),
  }
}

async function executeAssetLookupOne(
  ctx: CanonicalAgentExecutorContext,
  assetId: string,
  access: PreparedObjectMailboxAccess
) {
  const loaded = await loadAssetBase(ctx, assetId, access)
  if (!loaded) return assetNotFound('Asset not found', access)

  const textSummary = await loadAssetTextSummary(ctx, loaded.currentVersion?.id)

  return JSON.stringify(
    {
      source_policy: {
        ...DETAIL_SOURCE_POLICY,
        raw_file_text_included: false,
      },
      content_policy: contentPolicy(
        ['asset metadata', 'asset version metadata', 'text availability metadata'],
        ['file bytes', 'extracted file text']
      ),
      asset: {
        id: loaded.asset.id,
        title: loaded.asset.title,
        description: loaded.asset.description,
        original_filename: loaded.asset.original_filename,
        mime: loaded.asset.mime,
        size_bytes: loaded.asset.size_bytes == null ? null : Number(loaded.asset.size_bytes),
        read_only: Boolean(loaded.asset.read_only),
        no_ai_usage: Boolean(loaded.asset.no_ai_usage),
        current_version: loaded.asset.current_version,
        status: loaded.asset.status,
        owner_id: loaded.asset.owner_id,
        created_at: dateIso(loaded.asset.created_at),
        updated_at: dateIso(loaded.asset.updated_at),
        visibility: loaded.visibility,
      },
      current_version: serializeAssetVersion(loaded.currentVersion),
      recent_versions: loaded.versions.map(serializeAssetVersion),
      extracted_text: textSummary ?? {
        exists: false,
        text_source: null,
        confidence: null,
        char_count: 0,
      },
    },
    null,
    2
  )
}

export async function executeAssetTextLookupOne(
  ctx: AssetTextReadContext,
  payload: {
    asset_id: string
    asset_version_id?: string
    max_chars?: number
    cursor?: string
    purpose?: string | null
    include_text?: boolean
  },
  access: PreparedObjectMailboxAccess & { sharedThreadMailAccessDisabled?: boolean }
) {
  const loaded = await loadAssetBase(ctx, payload.asset_id, access)
  if (!loaded)
    return access.sharedThreadMailAccessDisabled
      ? notFoundError(`Asset not found. ${MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE}`)
      : assetNotFound('Asset not found', access)

  if (loaded.asset.no_ai_usage) {
    return formatStructuredError({
      error_code: 'PERMISSION_DENIED',
      message: 'Asset text access is blocked because no_ai_usage is enabled for this asset.',
      runtime_retryable: false,
      planner_retryable: false,
    })
  }

  // The authorized asset, rather than its ten-version preview, owns an explicit version pin.
  const version = payload.asset_version_id
    ? await ctx.db
        .selectFrom('asset_versions')
        .selectAll()
        .where('asset_id', '=', loaded.asset.id)
        .where('id', '=', payload.asset_version_id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
    : loaded.currentVersion

  if (!version) return notFoundError('Asset version not found')

  const readText = () => ctx.db
    .selectFrom('asset_text')
    .select([
      'asset_version_id',
      'text_source',
      'confidence',
      'coverage_status',
      'extraction_version',
      'metadata_json',
      sql<number>`case
        when char_count > 0 then char_count
        else char_length(text_plain)
      end`.as('resolved_char_count'),
      sql<number>`case
        when text_search <> '' then char_length(text_search)
        else char_length(btrim(text_plain))
      end`.as('normalized_char_count'),
      assetTextContentHashExpression.as('resolved_content_hash'),
    ])
    .where('asset_version_id', '=', version.id)
    .executeTakeFirst()
  let row = await readText()
  let artifactReadReason: string | undefined
  let artifactReadReasonCode: 'ASSET_TEXT_UNAVAILABLE' | 'PERMISSION_DENIED' | undefined
  if ((!row || Number(row.normalized_char_count) <= 0) && ctx.input.userId) {
    ctx.input.signal?.throwIfAborted()
    const { AssetService } = await import('../../../../services/AssetService')
    const reading = await new AssetService(ctx.db).ensureDocumentTextForRead({
      tenantId: ctx.input.tenantId, userId: ctx.input.userId,
      assetId: loaded.asset.id, assetVersionId: version.id, signal: ctx.input.signal,
    })
    artifactReadReason = reading.reason
    artifactReadReasonCode = reading.reasonCode
    if (reading.available) row = await readText()
  }

  if (!row || Number(row.normalized_char_count) <= 0) {
    return formatStructuredError({
      error_code: artifactReadReasonCode === 'PERMISSION_DENIED' ? 'PERMISSION_DENIED' : 'ASSET_TEXT_UNAVAILABLE',
      message: artifactReadReasonCode === 'PERMISSION_DENIED'
        ? artifactReadReason!
        : `${version.filename || loaded.asset.original_filename || loaded.asset.id}: ${artifactReadReason ?? 'no readable text for this file - content not searchable'}`,
      runtime_retryable: false,
      planner_retryable: false,
    })
  }

  const fullTextCharCount = Number(row.resolved_char_count)
  const normalizedCount = Number(row.normalized_char_count)
  const textEmpty = normalizedCount <= 0
  const maxChars = Math.max(500, Math.min(payload.max_chars ?? 4_000, 12_000))
  const contentHash = row.resolved_content_hash
  const decodedCursor = payload.cursor ? decodeAssetTextCursor(payload.cursor) : null
  if (
    payload.cursor &&
    (!decodedCursor ||
      decodedCursor.asset_version_id !== version.id ||
      decodedCursor.content_hash !== contentHash)
  ) {
    return formatStructuredError({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message:
        'The asset text cursor is invalid or no longer matches the current extracted content.',
      runtime_retryable: false,
      planner_retryable: true,
    })
  }
  const rangeStart = decodedCursor?.offset ?? 0
  if (rangeStart > fullTextCharCount) {
    return formatStructuredError({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message: 'The asset text cursor starts beyond the available content.',
      runtime_retryable: false,
      planner_retryable: true,
    })
  }
  const rangeEnd = Math.min(fullTextCharCount, rangeStart + maxChars)
  const hasMore = rangeEnd < fullTextCharCount
  const nextCursor = hasMore
    ? encodeAssetTextCursor({
        version: 2,
        asset_version_id: version.id,
        offset: rangeEnd,
        content_hash: contentHash,
        issued_at: Date.now(),
      })
    : null
  const latestAttempt = await ctx.db
    .selectFrom('asset_text_extraction_attempt')
    .select(['quality_state', 'warnings_json'])
    .where('asset_version_id', '=', version.id)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  const sourceSegments = await readAssetTextSegments(ctx.db, {
    tenantId: ctx.input.tenantId,
    assetVersionId: version.id,
    rangeStart,
    rangeEnd,
  })
  const reconstructed = reconstructAssetTextRangeFromSegments({
    rangeStart,
    rangeEnd,
    segments: sourceSegments,
  })
  let exactText = reconstructed.text
  const reconstructedFromSegments = reconstructed.complete
  if (!reconstructedFromSegments && rangeEnd > rangeStart) {
    const fallback = await ctx.db
      .selectFrom('asset_text')
      .select(
        assetTextSubstringExpression(
          sql.ref('text_plain'),
          rangeStart + 1,
          rangeEnd - rangeStart
        ).as('text_exact')
      )
      .where('asset_version_id', '=', version.id)
      .executeTakeFirstOrThrow()
    exactText = fallback.text_exact
  }

  return JSON.stringify(
    {
      source_policy: {
        ...DETAIL_SOURCE_POLICY,
        raw_file_text_included: !textEmpty,
      },
      content_policy: contentPolicy(
        ['asset metadata', 'asset version metadata', 'exact extracted text range'],
        ['file bytes', 'content outside the returned range']
      ),
      access: {
        purpose: payload.purpose ?? null,
        max_chars: maxChars,
        full_text_char_count: fullTextCharCount,
        normalized_char_count: normalizedCount,
        text_exists: normalizedCount > 0,
        text_empty: textEmpty,
        readable_for_ai: normalizedCount > 0,
        extraction_quality:
          latestAttempt?.quality_state == null
            ? normalizedCount > 0
              ? 'usable'
              : 'completed_empty'
            : String(latestAttempt.quality_state),
        warnings: [
          ...(Array.isArray(latestAttempt?.warnings_json) ? latestAttempt.warnings_json : []),
          ...(Array.isArray(row.metadata_json?.warnings) ? row.metadata_json.warnings : []),
          ...(textEmpty && artifactReadReason ? [artifactReadReason] : []),
        ],
        range_start: rangeStart,
        range_end: rangeEnd,
        returned_char_count: exactText.length,
        has_more: hasMore,
        next_cursor: nextCursor,
        content_hash: contentHash,
        coverage_status: row.coverage_status,
        extraction_version: row.extraction_version,
        reconstructed_from_segments: reconstructedFromSegments,
        truncated: hasMore,
        source_segments: assetTextSourceSegments(sourceSegments),
        page_fact_index: assetTextPageFactIndex({ text: exactText, rangeStart, rangeEnd, hasMore, segments: sourceSegments }),
      },
      asset: {
        id: loaded.asset.id,
        title: loaded.asset.title,
        original_filename: loaded.asset.original_filename,
        mime: loaded.asset.mime,
        status: loaded.asset.status,
        visibility: loaded.visibility,
      },
      version: serializeAssetVersion(version),
      evidence: [
        {
          evidence_type: 'asset_text_excerpt',
          asset_id: loaded.asset.id,
          asset_version_id: version.id,
          source_field: 'asset_text.text_plain',
          text_source: row.text_source,
          confidence: row.confidence == null ? null : Number(row.confidence),
          char_count: fullTextCharCount,
          normalized_char_count: normalizedCount,
        },
      ],
      text_excerpt: exactText,
      text_exact: exactText,
    },
    null,
    2
  )
}

async function executeAssetTextSearchMany(
  ctx: CanonicalAgentExecutorContext,
  payload: {
    assets: Array<{ asset_id: string; asset_version_id?: string }>
    query: string
    limit?: number
    cursor?: string
  },
  access: PreparedObjectMailboxAccess
) {
  const requestedAssetIds = Array.from(new Set(payload.assets.map((asset) => asset.asset_id)))
  // Another member's mail attachment is excluded as `not_found`, like an asset that does not exist.
  const assetRows = await ctx.db
    .selectFrom('assets')
    .select(['id', 'current_version', 'no_ai_usage', 'status'])
    .select(mailAttachmentAssetFlag('assets.id', ctx.input.tenantId).as('mail_attachment_asset'))
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('id', 'in', requestedAssetIds)
    .where('deleted_at', 'is', null)
    .where(internalToolBrokerResultExclusionPredicate('assets.id'))
    .where(artifactRenderBackingExclusionPredicate('assets.id'))
    .where(assetAccessFilter('assets', access))
    .execute()

  const assetById = new Map(assetRows.map((asset) => [asset.id, asset]))
  const versionRows =
    assetById.size > 0
      ? await ctx.db
          .selectFrom('asset_versions')
          .select(['id', 'asset_id', 'version_number', 'filename', 'mime', 'status'])
          .where('asset_id', 'in', Array.from(assetById.keys()))
          .where('deleted_at', 'is', null)
          .execute()
      : []
  const versionsByAsset = new Map<string, typeof versionRows>()
  for (const version of versionRows) {
    const versions = versionsByAsset.get(version.asset_id) || []
    versions.push(version)
    versionsByAsset.set(version.asset_id, versions)
  }

  const selectedVersions: typeof versionRows = []
  const excludedAssets: Array<{ asset_id: string; reason: string }> = []
  for (const requested of payload.assets) {
    const asset = assetById.get(requested.asset_id)
    if (!asset) {
      excludedAssets.push({ asset_id: requested.asset_id, reason: 'not_found' })
      continue
    }
    if (asset.no_ai_usage) {
      excludedAssets.push({ asset_id: requested.asset_id, reason: 'no_ai_usage' })
      continue
    }
    const version = (versionsByAsset.get(requested.asset_id) || []).find((candidate) =>
      requested.asset_version_id
        ? candidate.id === requested.asset_version_id
        : candidate.version_number === asset.current_version
    )
    if (!version) {
      excludedAssets.push({ asset_id: requested.asset_id, reason: 'version_not_found' })
      continue
    }
    if (!selectedVersions.some((candidate) => candidate.id === version.id)) {
      selectedVersions.push(version)
    }
  }

  if (selectedVersions.length === 0) {
    const refusal = preparedObjectMailboxRefusal(access)
    return formatStructuredError({
      error_code: 'NOT_FOUND',
      message: refusal
        ? `None of the selected assets has an accessible text version. ${preparedObjectMailboxRefusalLimitation(refusal)}`
        : 'None of the selected assets has an accessible text version.',
      detected: { excluded_assets: excludedAssets },
      runtime_retryable: false,
      planner_retryable: true,
    })
  }

  const normalizedQuery = payload.query.trim()
  const queryHash = createHmac('sha256', getAssetTextCursorSecret())
    .update(
      JSON.stringify({
        query: normalizedQuery,
        versions: selectedVersions.map((version) => version.id).sort(),
      })
    )
    .digest('hex')
  const decodedCursor = payload.cursor ? decodeAssetTextSearchCursor(payload.cursor) : null
  if (payload.cursor && (!decodedCursor || decodedCursor.query_hash !== queryHash)) {
    return formatStructuredError({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message: 'The batch text search cursor is invalid or does not match this query.',
      runtime_retryable: false,
      planner_retryable: true,
    })
  }

  const offset = decodedCursor?.offset ?? 0
  const limit = Math.max(1, Math.min(payload.limit ?? 50, 200))
  const versionIds = selectedVersions.map((version) => version.id)
  const tsQuery = sql`websearch_to_tsquery('simple', ${normalizedQuery})`
  const rows = await ctx.db
    .selectFrom('asset_text_segment as segment')
    .innerJoin('asset_versions as version', 'version.id', 'segment.asset_version_id')
    .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
    .select([
      'asset.id as asset_id',
      'version.id as asset_version_id',
      'version.filename',
      'version.mime',
      'segment.segment_index',
      'segment.segment_kind',
      'segment.char_start',
      'segment.char_end',
      'segment.page_number',
      'segment.sheet_name',
      'segment.row_start',
      'segment.row_end',
      'segment.content_hash',
      sql<string>`ts_headline(
        'simple',
        segment.text_exact,
        ${tsQuery},
        'StartSel=<match>, StopSel=</match>, MaxFragments=3, MaxWords=80, MinWords=20'
      )`.as('excerpt'),
      sql<number>`ts_rank(to_tsvector('simple', segment.text_search), ${tsQuery})`.as('rank'),
    ])
    .where('segment.tenant_id', '=', ctx.input.tenantId)
    .where('segment.asset_version_id', 'in', versionIds)
    .where(internalToolBrokerResultExclusionPredicate('asset.id'))
    .where(artifactRenderBackingExclusionPredicate('asset.id'))
    .where(sql<boolean>`to_tsvector('simple', segment.text_search) @@ ${tsQuery}`)
    .orderBy('rank', 'desc')
    .orderBy('asset.id', 'asc')
    .orderBy('segment.segment_index', 'asc')
    .offset(offset)
    .limit(limit + 1)
    .execute()

  const indexedRows = await ctx.db
    .selectFrom('asset_text_segment')
    .select('asset_version_id')
    .distinct()
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('asset_version_id', 'in', versionIds)
    .execute()
  const indexedVersionIds = new Set(indexedRows.map((row) => row.asset_version_id))
  const privateAttachmentIds = new Set(
    assetRows.filter((asset) => asset.mail_attachment_asset === true).map((asset) => asset.id)
  )
  const hasMore = rows.length > limit
  const matches = rows.slice(0, limit)
  const nextCursor = hasMore
    ? encodeAssetTextSearchCursor({
        version: 1,
        query_hash: queryHash,
        offset: offset + matches.length,
        issued_at: Date.now(),
      })
    : null

  return JSON.stringify(
    {
      source_policy: {
        ...DETAIL_SOURCE_POLICY,
        raw_file_text_included: matches.length > 0,
      },
      content_policy: contentPolicy(
        ['selected asset metadata', 'indexed exact text excerpts', 'segment provenance'],
        ['file bytes', 'unmatched text', 'content outside returned excerpts']
      ),
      query: normalizedQuery,
      coverage: {
        requested_assets: payload.assets.length,
        accessible_assets: selectedVersions.length,
        indexed_assets: selectedVersions.filter((version) => indexedVersionIds.has(version.id))
          .length,
        matched_assets: new Set(matches.map((row) => row.asset_id)).size,
        excluded_assets: excludedAssets,
        unindexed_assets: selectedVersions
          .filter((version) => !indexedVersionIds.has(version.id))
          .map((version) => ({
            asset_id: version.asset_id,
            asset_version_id: version.id,
            filename: version.filename,
          })),
        // Which searched assets are the acting user's private mail attachments, stated explicitly.
        private_mail_attachments: selectedVersions
          .filter((version) => privateAttachmentIds.has(version.asset_id))
          .map((version) => ({
            asset_id: version.asset_id,
            visibility: PRIVATE_MAIL_ATTACHMENT_VISIBILITY,
          })),
        // Without an acting user or an active mailbox every attachment document was outside this
        // search; an excluded or unmatched asset is then no evidence about attachments.
        limitations: assetMailboxLimitations(access),
      },
      pagination: {
        offset,
        returned: matches.length,
        limit,
        has_more: hasMore,
        next_cursor: nextCursor,
      },
      matches: matches.map((row) => ({
        asset_id: row.asset_id,
        asset_version_id: row.asset_version_id,
        filename: row.filename,
        mime: row.mime,
        relevance: Number(row.rank),
        excerpt: row.excerpt,
        provenance: {
          segment_index: row.segment_index,
          segment_kind: row.segment_kind,
          char_start: Number(row.char_start),
          char_end: Number(row.char_end),
          page_number: row.page_number,
          sheet_name: row.sheet_name,
          row_start: row.row_start,
          row_end: row.row_end,
          content_hash: row.content_hash,
        },
      })),
    },
    null,
    2
  )
}

async function executeTaskLookupOne(ctx: CanonicalAgentExecutorContext, taskId: string) {
  const task = await ctx.db
    .selectFrom('task')
    .selectAll()
    .select(
      sql<string>`to_char(task.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        'updated_at_exact'
      )
    )
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('id', '=', taskId)
    .where('deleted_at', 'is', null)
    .where(taskOpenToAi('task'))
    .executeTakeFirst()

  if (!task) return notFoundError('Task not found')

  const exactUpdatedAt = typeof task.updated_at_exact === 'string' ? task.updated_at_exact : null
  const rawAssignmentVersion = task.ai_assignment_version
  const numericAssignmentVersion = Number(rawAssignmentVersion)
  const exactAssignmentVersion =
    Number.isSafeInteger(numericAssignmentVersion) &&
    numericAssignmentVersion >= 0 &&
    String(numericAssignmentVersion) === String(rawAssignmentVersion)
      ? numericAssignmentVersion
      : null
  const unavailableReleaseTokenReason =
    exactUpdatedAt === null
      ? 'exact_updated_at_unavailable'
      : exactAssignmentVersion === null
        ? 'assignment_version_not_safe_integer'
        : null

  const subtasks = await ctx.db
    .selectFrom('task_subtask')
    .selectAll()
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('task_id', '=', taskId)
    .orderBy('sort_order', 'asc')
    .execute()

  const counts = await countTaskParts(ctx.db, ctx.input.tenantId, taskId)

  return JSON.stringify(
    {
      source_policy: {
        ...DETAIL_SOURCE_POLICY,
        raw_task_description_included: task.description != null,
      },
      content_policy: contentPolicy(
        ['task record', 'task description', 'subtasks'],
        ['task comments', 'task result bodies']
      ),
      omitted: {
        comments: counts.comments,
        result_bodies: counts.result_bodies,
      },
      task: {
        ...task,
        shared_work_release_tokens: {
          status: unavailableReleaseTokenReason === null ? 'available' : 'unavailable',
          candidate_updated_at: exactUpdatedAt,
          candidate_assignment_version: exactAssignmentVersion,
          unavailable_reason: unavailableReleaseTokenReason,
        },
        due_date: dateIso(task.due_date),
        completed_at: dateIso(task.completed_at),
        created_at: dateIso(task.created_at),
        updated_at: dateIso(task.updated_at),
        deleted_at: dateIso(task.deleted_at),
      },
      subtasks: subtasks.map((subtask) => ({
        ...subtask,
        due_date: dateIso(subtask.due_date),
        started_at: dateIso(subtask.started_at),
        completed_at: dateIso(subtask.completed_at),
        created_at: dateIso(subtask.created_at),
        updated_at: dateIso(subtask.updated_at),
      })),
    },
    null,
    2
  )
}

async function executeNoteLookupOne(ctx: CanonicalAgentExecutorContext, noteId: string) {
  const setupRead = await prepareCompanySetupSourceRead(ctx, 'note')
  if (setupRead?.kind === 'error') return setupRead.output

  let noteQuery: any = ctx.db
    .selectFrom('notes')
    .selectAll()
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('id', '=', noteId)
    .where('deleted_at', 'is', null)
  if (setupRead?.kind === 'setup' && setupRead.position.lookback_start) {
    noteQuery = noteQuery.where('updated_at', '>=', new Date(setupRead.position.lookback_start))
  }
  const note = await noteQuery.executeTakeFirst()

  if (!note) return notFoundError('Note not found')

  const links = await ctx.db
    .selectFrom('note_links')
    .where(readableNoteLink('note_links', ctx.input.tenantId, ctx.input.userId, {
      ai: true, sharedChat: await isChatThreadTenantVisible(ctx),
    }))
    .selectAll()
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('note_id', '=', noteId)
    .orderBy('created_at', 'desc')
    .limit(50)
    .execute()

  const versions = await ctx.db
    .selectFrom('note_versions')
    .selectAll()
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('note_id', '=', noteId)
    .orderBy('version_number', 'desc')
    .limit(10)
    .execute()

  const output: Record<string, unknown> = {
    source_policy: {
      ...DETAIL_SOURCE_POLICY,
      raw_note_body_included: false,
      raw_file_text_included: false,
    },
    content_policy: contentPolicy(
      ['note metadata', 'note link metadata', 'note version metadata'],
      ['note preview_text', 'note body', 'backing asset text']
    ),
    note: {
      id: note.id,
      title: note.title,
      status: note.status,
      pinned: Boolean(note.pinned),
      owner_id: note.owner_id,
      note_folder_id: note.note_folder_id,
      current_asset_id: note.current_asset_id,
      current_asset_version_id: note.current_asset_version_id,
      preview_text_present: Boolean(note.preview_text),
      preview_text_char_count: charCount(note.preview_text),
      word_count: note.word_count,
      created_at: dateIso(note.created_at),
      updated_at: dateIso(note.updated_at),
    },
    links: links.map((link) => ({
      id: link.id,
      entity_type: link.entity_type,
      entity_id: link.entity_id,
      link_type: link.link_type,
      created_by: link.created_by,
      confidence_score: link.confidence_score == null ? null : Number(link.confidence_score),
      created_at: dateIso(link.created_at),
    })),
    versions: versions.map((version) => ({
      id: version.id,
      asset_version_id: version.asset_version_id,
      version_number: version.version_number,
      is_checkpoint: Boolean(version.is_checkpoint),
      checkpoint_label: version.checkpoint_label,
      checkpoint_note_present: Boolean(version.checkpoint_note),
      created_by: version.created_by,
      created_at: dateIso(version.created_at),
    })),
  }

  if (setupRead?.kind === 'setup') {
    const reasonCodes = [
      'selected_note_lookup_is_non_exhaustive',
      'note_body_and_content_not_returned_by_lookup',
    ]
    const sourceRefs = [{ id: note.id }]
    await setupRead.setup.recordTrustedSourcePage(
      ctx.input.tenantId,
      setupRead.binding.taskId,
      {
        source: 'note',
        input_cursor: setupRead.position.input_cursor,
        page_item_count: 1,
        known_total: null,
        next_cursor: null,
        has_more: false,
        coverage_quality: 'partial',
        reason_codes: reasonCodes,
        observed_source_refs: sourceRefs,
      },
      setupRead.binding.actorContext
    )
    output.effective_setup_scope = {
      company_id: setupRead.position.company_id,
      principal_binding: 'company_setup_task_creator',
      lookback_start: setupRead.position.lookback_start,
    }
    output.setup_source_observation = {
      source: 'note',
      returned_count: 1,
      known_total: null,
      has_more: false,
      coverage_quality: 'partial',
      reason_codes: reasonCodes,
      observed_source_refs: sourceRefs,
    }
  }

  return JSON.stringify(output, null, 2)
}

async function executeCompanyLookupOne(ctx: CanonicalAgentExecutorContext, companyId: string) {
  const company = await ctx.db
    .selectFrom('company')
    .selectAll()
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('id', '=', companyId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()

  if (!company) return notFoundError('Company not found')

  const assignments = await new CompanyAssigneeService(ctx.db).listForCompany(
    ctx.input.tenantId,
    companyId
  )

  const contactLinks = await ctx.db
    .selectFrom('contact_company')
    .select([
      'contact_id',
      'company_id',
      'role_title',
      'department',
      'email',
      'phone',
      'is_primary',
      'is_current',
      'started_at',
      'ended_at',
      'created_at',
      'updated_at',
    ])
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('company_id', '=', companyId)
    .orderBy('is_primary', 'desc')
    .orderBy('is_current', 'desc')
    .limit(50)
    .execute()

  return JSON.stringify(
    {
      source_policy: DETAIL_SOURCE_POLICY,
      content_policy: contentPolicy(
        ['company record', 'company-contact link metadata', 'complete company assignments'],
        []
      ),
      company: {
        ...company,
        ...await readCompanyProfile(ctx.db, ctx.input.tenantId, companyId, company.contacts),
        created_at: dateIso(company.created_at),
        updated_at: dateIso(company.updated_at),
      },
      contact_links: contactLinks.map((link) => ({
        ...link,
        started_at: dateIso(link.started_at),
        ended_at: dateIso(link.ended_at),
        created_at: dateIso(link.created_at),
        updated_at: dateIso(link.updated_at),
      })),
      assignments,
    },
    null,
    2
  )
}

async function executeInitiativeLookupOne(
  ctx: CanonicalAgentExecutorContext,
  initiativeId: string
) {
  const initiative = await ctx.db
    .selectFrom('initiative')
    .selectAll()
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('id', '=', initiativeId)
    .executeTakeFirst()

  if (!initiative) return notFoundError('Initiative not found')

  const goals = await ctx.db
    .selectFrom('initiative_goal')
    .select(['id', 'title', 'status', 'priority', 'start_date', 'end_date', 'created_at'])
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('initiative_id', '=', initiativeId)
    .orderBy('created_at', 'desc')
    .execute()

  const deliverables = await ctx.db
    .selectFrom('initiative_deliverable')
    .select(['id', 'title', 'status', 'due_date', 'sort_order', 'created_at'])
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('initiative_id', '=', initiativeId)
    .orderBy('sort_order', 'asc')
    .execute()

  return JSON.stringify(
    {
      source_policy: DETAIL_SOURCE_POLICY,
      content_policy: contentPolicy(
        ['initiative record', 'child goal summaries', 'child deliverable summaries'],
        []
      ),
      initiative: {
        ...initiative,
        start_date: dateIso(initiative.start_date),
        target_date: dateIso((initiative as any).target_date),
        end_date: dateIso((initiative as any).end_date),
        archived_at: dateIso(initiative.archived_at),
        created_at: dateIso(initiative.created_at),
        updated_at: dateIso(initiative.updated_at),
      },
      goals,
      deliverables,
      // Every one of them, so nothing here may be read as "at least".
      counts: { goals: goals.length, deliverables: deliverables.length },
    },
    null,
    2
  )
}

async function executeInitiativeGoalLookupOne(ctx: CanonicalAgentExecutorContext, goalId: string) {
  const goal = await ctx.db
    .selectFrom('initiative_goal')
    .selectAll()
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('id', '=', goalId)
    .executeTakeFirst()

  if (!goal) return notFoundError('Initiative goal not found')

  const current = await ctx.db
    .selectFrom('initiative_goal_current')
    .selectAll()
    .where('goal_id', '=', goalId)
    .executeTakeFirst()

  return JSON.stringify(
    {
      source_policy: DETAIL_SOURCE_POLICY,
      content_policy: contentPolicy(['initiative goal record', 'current metric value'], []),
      initiative_goal: {
        ...goal,
        start_date: dateIso(goal.start_date),
        end_date: dateIso(goal.end_date),
        archived_at: dateIso(goal.archived_at),
        created_at: dateIso(goal.created_at),
        updated_at: dateIso(goal.updated_at),
      },
      current_value: current
        ? {
            current_value: current.current_value,
            updated_at: dateIso(current.updated_at),
            updated_by: current.updated_by,
          }
        : null,
    },
    null,
    2
  )
}

async function executeInitiativeDeliverableLookupOne(
  ctx: CanonicalAgentExecutorContext,
  deliverableId: string
) {
  const deliverable = await ctx.db
    .selectFrom('initiative_deliverable')
    .selectAll()
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('id', '=', deliverableId)
    .executeTakeFirst()

  if (!deliverable) return notFoundError('Initiative deliverable not found')

  return JSON.stringify(
    {
      source_policy: DETAIL_SOURCE_POLICY,
      content_policy: contentPolicy(['initiative deliverable record'], []),
      initiative_deliverable: {
        ...deliverable,
        due_date: dateIso(deliverable.due_date),
        created_at: dateIso(deliverable.created_at),
        updated_at: dateIso(deliverable.updated_at),
      },
    },
    null,
    2
  )
}

async function executeProposalLookupOne(ctx: CanonicalAgentExecutorContext, proposalId: string) {
  const proposal = await ctx.db
    .selectFrom('ai_proposal')
    .selectAll()
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('id', '=', proposalId)
    .where(proposalSourceAccess(ctx.input.userId, { sharedChat: await isChatThreadTenantVisible(ctx) }))
    .executeTakeFirst()

  if (!proposal) return notFoundError('Proposal not found')

  return JSON.stringify(
    {
      source_policy: {
        ...DETAIL_SOURCE_POLICY,
        raw_proposal_text_included: false,
      },
      content_policy: contentPolicy(
        ['proposal metadata', 'proposal summary', 'actions json', 'plan json'],
        ['original_text', 'final_text', 'feedback_notes', 'cost/performance runtime metrics']
      ),
      proposal: {
        id: proposal.id,
        interaction_id: proposal.interaction_id,
        agent_id: proposal.agent_id,
        hat_id: proposal.hat_id,
        person_id: proposal.person_id,
        contact_id: (proposal as any).contact_id ?? null,
        project_id: proposal.project_id,
        type: proposal.type,
        status: proposal.status,
        title: proposal.title,
        summary: proposal.summary,
        actions: proposal.actions,
        plan: proposal.plan,
        source_automation_run_id: proposal.source_automation_run_id,
        auto_execute: Boolean(proposal.auto_execute),
        was_edited: Boolean(proposal.was_edited),
        original_text_present: Boolean(proposal.original_text),
        original_text_char_count: charCount(proposal.original_text),
        final_text_present: Boolean(proposal.final_text),
        final_text_char_count: charCount(proposal.final_text),
        feedback_notes_present: Boolean(proposal.feedback_notes),
        accepted_at: dateIso(proposal.accepted_at),
        executed_at: dateIso(proposal.executed_at),
        created_at: dateIso(proposal.created_at),
        updated_at: dateIso(proposal.updated_at),
      },
    },
    null,
    2
  )
}

async function executeAgentTodoLookupOne(ctx: CanonicalAgentExecutorContext, todoId: string) {
  if (!ctx.input.userId) return notFoundError('Agent todo not found')
  const row = await ctx.db
    .selectFrom('agent_todos as todo')
    .innerJoin('agent_runs as run', 'run.id', 'todo.run_id')
    .select([
      'todo.id',
      'todo.run_id',
      'todo.description',
      'todo.status',
      'todo.dependency_ids',
      'todo.assigned_agent_id',
      'todo.created_at',
      'todo.updated_at',
      'run.tenant_id',
      'run.goal as run_goal',
      'run.status as run_status',
      'run.hat_id as run_hat_id',
      'run.created_by as run_created_by',
    ])
    .where('run.tenant_id', '=', ctx.input.tenantId)
    .where('run.created_by', '=', ctx.input.userId)
    .where('todo.id', '=', todoId)
    .executeTakeFirst()

  if (!row) return notFoundError('Agent todo not found')

  return JSON.stringify(
    {
      source_policy: DETAIL_SOURCE_POLICY,
      content_policy: contentPolicy(['agent todo record', 'parent run summary'], []),
      agent_todo: {
        id: row.id,
        run_id: row.run_id,
        description: row.description,
        status: row.status,
        dependency_ids: row.dependency_ids ?? [],
        assigned_agent_id: row.assigned_agent_id,
        created_at: dateIso(row.created_at),
        updated_at: dateIso(row.updated_at),
      },
      parent_run: {
        id: row.run_id,
        goal: row.run_goal,
        status: row.run_status,
        hat_id: row.run_hat_id,
        created_by: row.run_created_by,
      },
    },
    null,
    2
  )
}

const ASSET_TOOLS = new Set<string>([
  'document_find',
  'document_lookup_one',
  'document_text_read',
  'document_text_search',
  'document_text_extract',
])

export async function executeCanonicalAgentSourceDetailTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const payload = ctx.parsed.data as any

  if (ASSET_TOOLS.has(ctx.input.toolName)) {
    let setupRead: Awaited<ReturnType<typeof prepareCompanySetupSourceRead>> | undefined
    if (ctx.input.toolName === 'document_find') {
      const binding = await resolveCompanySetupTaskContext(ctx)
      if (binding) {
        if (!ctx.input.userId || ctx.input.userId !== binding.creatorUserId) {
          return actingUserRefusalError(
            'The Company Setup source reader is limited to the user who created this Setup Task.',
            { reason: 'company_setup_creator_mismatch' }
          )
        }
        const companySelectors = (payload.selectors ?? []).filter(
          (selector: Record<string, unknown>) => selector.selector_type === 'company'
        )
        if (
          companySelectors.some(
            (selector: Record<string, unknown>) => selector.company_id !== binding.companyId
          )
        ) {
          return policyDeniedError(
            'The requested Company selector does not match the active Company Setup Task.'
          )
        }
        setupRead = await prepareCompanySetupSourceRead(ctx, 'asset', binding)
        if (setupRead?.kind === 'error') return setupRead.output
      } else {
        setupRead = null
      }
    }
    const access = await resolveAssetAccess(ctx)
    switch (ctx.input.toolName) {
      case 'document_find':
        return executeAssetDocumentSearch(ctx, payload, access, setupRead)
      case 'document_lookup_one':
        return executeAssetLookupOne(ctx, payload.asset_id, access)
      case 'document_text_read':
        return executeAssetTextLookupOne(ctx, payload, access)
      case 'document_text_search':
        return executeAssetTextSearchMany(ctx, payload, access)
      case 'document_text_extract':
        return executeAssetTextExtractionRequest(ctx, payload, access)
    }
  }

  switch (ctx.input.toolName) {
    case 'task_lookup_one':
      return executeTaskLookupOne(ctx, payload.task_id)
    case 'note_lookup_one':
      return executeNoteLookupOne(ctx, payload.note_id)
    case 'company_lookup_one':
      return executeCompanyLookupOne(ctx, payload.company_id)
    case 'initiative_lookup_one':
      return executeInitiativeLookupOne(ctx, payload.initiative_id)
    case 'initiative_goal_lookup_one':
      return executeInitiativeGoalLookupOne(ctx, payload.initiative_goal_id)
    case 'initiative_deliverable_lookup_one':
      return executeInitiativeDeliverableLookupOne(ctx, payload.initiative_deliverable_id)
    case 'ai_proposal_lookup_one':
      return executeProposalLookupOne(ctx, payload.proposal_id)
    case 'employee_work_item_lookup_one':
      return executeAgentTodoLookupOne(ctx, payload.agent_todo_id)
    default:
      return null
  }
}
