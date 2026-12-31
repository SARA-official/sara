import { chatFileAccessPredicate } from '../../db/repositories/asset'
import { getWorkspaceArtifactVersionBindings, type WorkspaceArtifactBoundRevision, type WorkspaceArtifactCreationRequest as DocumentCreationRequest } from '../../db/repositories/agentSession'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { isAudioUploadMime } from '@sara/contracts'
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely'

import { getDatabase, type AssetStatus, type Database } from '../../config/database'
import { executeReadOnlyDatabaseQuery, executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import { artifactRenderBackingExclusionPredicate } from '../../artifacts/assetBackingScope'
import { internalToolBrokerResultExclusionPredicate } from '../../toolbroker/ToolBrokerPersistenceBudget'
import { extractArtifactSourceText } from '../../artifacts/artifactSourceText'
import type { ArtifactType } from '../../artifacts/types'
import { getEvidenceResearchStatementTimeoutMs } from '../../config/searchTimeouts'
import { getChatTurnSnapshotScope } from '../chat/ChatTurnSnapshot'
import { readAssetTextSegments, assetTextSourceSegments, assetTextPageFactIndex } from '../assetTextSegments'
import { DOCUMENT_INVENTORY_PAGE_SIZE } from './workspaceReadRequest'
import type {
  DocumentMimeClass,
  DocumentReadGateway,
  DocumentReadResult,
  DocumentWorkspaceReadInput,
} from './DocumentReadAdapter'
import {
  mailAttachmentAssetAccessPredicate,
  mailAttachmentAssetFlag,
  PRIVATE_MAIL_ATTACHMENT_VISIBILITY,
  resolvePreparedObjectMailboxAccess,
  type PreparedObjectMailboxAccess,
} from '../prepared-metadata/PreparedObjectReadService'
import { PreparedRetrievalBranchProvider } from '../retrieval/RetrievalGatewayService'
import { documentCandidateQuery, documentCopiesColumn, documentCopiesForPageQuery, documentParentMailColumn, documentSelectorPredicate } from './documentReadSelectors'
import {
  decodeReadCursor,
  openReadCursor,
  sealReadCursor,
  validateReadCursorPosition,
  readCursorStaleError,
  decodeReadOffsetCursor,
  encodeReadOffsetCursor,
  encodeReadCursor,
  readCursorBinding,
  ReadAdapterRequestError,
} from './ReadAdapter'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Said when the whole selection was counted. Another reader takes the number from here. */
export const notReadyNote = (count: number) => `${count} selected readable documents are not ready and were excluded; no unfiltered tenant census ran.`
export const notReadyIn = (notes: readonly string[]) => notes.flatMap(note => /^(\d+) selected readable documents are not ready/.exec(note)?.[1] ?? []).map(Number)[0]

/** Same cap as the note title: past this a title is content, and content is not preview material. */
export const DOCUMENT_TITLE_CHARS = 160

/** `description` is detail-only, and bounded there. It is free text a user typed, not metadata. */
export const DOCUMENT_DETAIL_DESCRIPTION_CHARS = 400

const DOCUMENT_DETAIL_CURSOR_VERSION = 2
const DOCUMENT_DETAIL_CURSOR_SHAPE = 'document.direct_lookup'
const DOCUMENT_DETAIL_CURSOR_DIGEST = /^[a-f0-9]{64}$/
const DOCUMENT_DETAIL_CURSOR_PART = /^[A-Za-z0-9_-]+$/
const DOCUMENT_DETAIL_TEXT_CHARS = 8_000

type DocumentDetailCursorPayload = {
  v: typeof DOCUMENT_DETAIL_CURSOR_VERSION
  s: typeof DOCUMENT_DETAIL_CURSOR_SHAPE
  /** Tenant and asset-ref fingerprint. */
  b: string
  /** Exact stored description-generation fingerprint. */
  c: string
  /** Exact current extracted-text generation fingerprint, or the empty-document fingerprint. */
  e: string
  /** Unicode code-point offset of the next unread description character. */
  o: number
  /** Unicode code-point offset of the next unread extracted-text character. */
  t: number
}

type DocumentDetailCursorSecretProvider = () => Promise<string>

/**
 * The status a document read serves unless the caller asks for another one.
 *
 * Measured on the owner tenant 2026-08-28: 1,220 live assets, of which ready 909, ingesting 260,
 * failed 48, processing 2, uploading 1. A default that returned all of them would answer "my newest
 * documents" with rows that have no readable content yet -- which is why the 311 it leaves out are
 * counted and disclosed on every list read instead of silently vanishing.
 */
const DEFAULT_STATUS: AssetStatus = 'ready'

/**
 * The mime-class mapping, written out rather than inferred.
 *
 * Every class is an exact-match set plus a prefix set, and both halves reach the query as literal
 * predicates. A mime that matches no class is `other`: it is still returned by an unfiltered read
 * and still classified honestly, it simply cannot be selected by class.
 */
const MIME_CLASSES: Readonly<
  Record<DocumentMimeClass, { exact: readonly string[]; prefixes: readonly string[] }>
> = Object.freeze({
  pdf: { exact: ['application/pdf'], prefixes: [] },
  presentation: {
    exact: ['application/vnd.ms-powerpoint', 'application/vnd.oasis.opendocument.presentation',
      'application/vnd.oasis.opendocument.presentation-template'],
    prefixes: ['application/vnd.openxmlformats-officedocument.presentationml.', 'application/vnd.ms-powerpoint.'],
  },
  document: {
    exact: [
      'application/pdf',
      'application/msword',
      'application/rtf',
      'application/vnd.oasis.opendocument.text',
      'text/plain',
      'text/markdown',
    ],
    prefixes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.'],
  },
  image: { exact: [], prefixes: ['image/'] },
  spreadsheet: {
    exact: [
      'text/csv',
      'application/vnd.ms-excel',
      'application/vnd.oasis.opendocument.spreadsheet',
    ],
    prefixes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.'],
  },
  web: { exact: ['text/html', 'application/xhtml+xml'], prefixes: [] },
})

/** The mapping, as one sentence the model reads. Interpolated, so it cannot drift from the code. */
export const MIME_CLASS_DISCLOSURE = `mime_class is a mapping over the raw mime type, not a stored field: ${(
  Object.keys(MIME_CLASSES) as DocumentMimeClass[]
)
  .map(
    (name) =>
      `${name} = ${[...MIME_CLASSES[name].exact, ...MIME_CLASSES[name].prefixes.map((prefix) => `${prefix}*`)].join(' / ')}`
  )
  .join(
    '; '
  )}. Anything else is reported as mime_class=other and cannot be selected by a mime_class filter.`



interface DocumentArtifactBinding {
  revision_ref: string
  revision_number: string
  title: string
  type: ArtifactType
  format: string
  pdf_available: boolean
  slide_count: number
  source_slide_count: number | null
  origin_chat_title: string | null
  origin_chat_ref: string | null
  created_at: string | null
  creation_requests: DocumentCreationRequest[]
}

interface AssetRow {
  is_test?: boolean
  test_marker_reason?: string
  id: string
  title: string | null
  description: string | null
  original_filename: string
  mime: string
  size_bytes: number | null
  status: AssetStatus
  owner_id: string
  created_at: Date
  /** The stored time with its microseconds. A Date ends at milliseconds, and files of one moment would fall between two pages. */
  created_at_exact?: string
  updated_at: Date
  /** Selected only for a reader with an active mailbox; see `mailAttachmentFlagColumn`. */
  is_mail_attachment?: boolean
  parent_mails?: Array<Record<string, unknown>>
  copies?: { count: number; basis: string; group_ref: string }
  asset_version_id?: string | null
  extracted_text_available?: boolean
  extracted_text_coverage_status?: string | null
  extracted_page_counts?: number[]
  is_audio_derived?: boolean
  content?: string | null
  content_coverage_status?: string | null
  content_warnings?: string[]
  content_source?: string | null
  artifact?: DocumentArtifactBinding
  artifact_bindings?: DocumentArtifactBinding[]
  source_providers?: string[]
  related_files?: Array<Record<string, unknown>>
}

interface DocumentDetailRow extends AssetRow {
  current_version: number
  extracted_version_id: string | null
  extracted_version_number: number | null
  extracted_version_updated_at: Date | string | null
  extracted_text: string | null
  extracted_text_length: number | null
  extracted_text_content_hash: string | null
  extracted_text_revision_hash: string | null
  extracted_text_updated_at: Date | string | null
  extracted_text_source: string | null
  extracted_text_coverage_status: string | null
  extracted_text_extraction_version: string | null
  extracted_text_warnings: string[] | null
}

interface DocumentDescriptionPage {
  value: string | null
  offset: number
  end: number
  total: number
  has_more: boolean
}

interface DocumentTextPage {
  value: string | null
  offset: number
  end: number
  total: number
  has_more: boolean
}

const DOCUMENT_ENUMERATION_SHAPE = 'document.enumeration'
const DOCUMENT_RANKED_ENUMERATION_SHAPE = 'document.ranked_enumeration'

/** Places before the first file of an order. The id has no part in it. */
const AFTER_ALL_FILES = { at: '9999-12-31T00:00:00.000Z', id: 'ffffffff-ffff-4fff-bfff-ffffffffffff' }
const BEFORE_ALL_FILES = { at: '0001-01-01T00:00:00.000Z', id: '00000000-0000-4000-8000-000000000000' }

/** The longest a finished page waits for a number beside it. */
const BESIDE_PAGE_MS = 1_000
/** Every file is checked for the rights of the reader before it counts, about 0.5 ms each. Above this it says "more than". */
const COUNTED_BESIDE_PAGE = 1_000

function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt)
}

/** Every nested file is independently authorized by the same gateway before a handle is issued. */
function documentSourceRefs(record: Record<string, unknown>): string[] {
  const related = Array.isArray(record.related_files) ? record.related_files : []
  const mails = Array.isArray(record.parent_mails) ? record.parent_mails : []
  return [String(record.ref), ...[...related, ...mails].flatMap(value =>
    value && typeof value === 'object' && typeof value.ref === 'string' ? [value.ref] : [])]
}

function isoOf(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function normalizedDocumentDescription(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function documentDescriptionPage(
  value: string | null | undefined,
  offset = 0
): DocumentDescriptionPage {
  const characters = Array.from(normalizedDocumentDescription(value))
  const end = Math.min(offset + DOCUMENT_DETAIL_DESCRIPTION_CHARS, characters.length)
  const served = characters.slice(offset, end).join('')
  return {
    value: served.length > 0 ? served : null,
    offset,
    end,
    total: characters.length,
    has_more: end < characters.length,
  }
}

function documentTextPage(value: string | null, total: number, offset = 0): DocumentTextPage {
  const characters = Array.from(value ?? '').slice(0, DOCUMENT_DETAIL_TEXT_CHARS)
  const end = Math.min(offset + characters.length, total)
  const served = characters.join('')
  return {
    value: served.length > 0 ? served : null,
    offset,
    end,
    total,
    has_more: end < total,
  }
}

function documentDetailCursorBinding(tenantId: string, userId: string, assetId: string): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        tenantId.trim().toLowerCase(),
        userId.trim().toLowerCase(),
        assetId.toLowerCase(),
        DOCUMENT_DETAIL_CURSOR_SHAPE,
      ]),
      'utf8'
    )
    .digest('hex')
}

function documentDetailDescriptionDigest(row: AssetRow, description: string): string {
  return createHash('sha256')
    .update(JSON.stringify([row.id, isoOf(row.updated_at), description]), 'utf8')
    .digest('hex')
}

function documentDetailTextDigest(row: DocumentDetailRow): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        row.id,
        row.current_version,
        row.extracted_version_id,
        row.extracted_version_number,
        row.extracted_version_updated_at ? isoOf(row.extracted_version_updated_at) : null,
        row.extracted_text_revision_hash,
        row.extracted_text_content_hash,
        row.extracted_text_updated_at ? isoOf(row.extracted_text_updated_at) : null,
        row.extracted_text_length ?? 0,
        row.extracted_text_source,
        row.extracted_text_coverage_status,
        row.extracted_text_extraction_version,
      ]),
      'utf8'
    )
    .digest('hex')
}

function parseDocumentDetailCursor(token: string): DocumentDetailCursorPayload | null {
  try {
    const parts = token.trim().split('.')
    if (parts.length !== 2) return null
    const [body, signature] = parts
    if (
      !body ||
      !signature ||
      !DOCUMENT_DETAIL_CURSOR_PART.test(body) ||
      !DOCUMENT_DETAIL_CURSOR_PART.test(signature)
    ) {
      return null
    }
    const candidate = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8')
    ) as Partial<DocumentDetailCursorPayload> | null
    if (
      !candidate ||
      candidate.v !== DOCUMENT_DETAIL_CURSOR_VERSION ||
      candidate.s !== DOCUMENT_DETAIL_CURSOR_SHAPE ||
      typeof candidate.b !== 'string' ||
      !DOCUMENT_DETAIL_CURSOR_DIGEST.test(candidate.b) ||
      typeof candidate.c !== 'string' ||
      !DOCUMENT_DETAIL_CURSOR_DIGEST.test(candidate.c) ||
      typeof candidate.e !== 'string' ||
      !DOCUMENT_DETAIL_CURSOR_DIGEST.test(candidate.e) ||
      !Number.isSafeInteger(candidate.o) ||
      (candidate.o ?? -1) < 0 ||
      !Number.isSafeInteger(candidate.t) ||
      (candidate.t ?? -1) < 0 ||
      ((candidate.o ?? 0) === 0 && (candidate.t ?? 0) === 0)
    ) {
      return null
    }
    return candidate as DocumentDetailCursorPayload
  } catch {
    return null
  }
}

function encodeDocumentDetailCursor(payload: DocumentDetailCursorPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${signature}`
}

function verifyDocumentDetailCursor(
  token: string,
  secret: string
): DocumentDetailCursorPayload | null {
  const payload = parseDocumentDetailCursor(token)
  const [body, signature] = token.trim().split('.')
  if (!payload || !body || !signature) return null
  const expected = createHmac('sha256', secret).update(body).digest()
  const actual = Buffer.from(signature, 'base64url')
  if (actual.toString('base64url') !== signature) return null
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null
  return payload
}

async function loadDocumentDetailCursorSecret(): Promise<string> {
  // Lazy so importing the read projection in isolated unit tests does not validate the process
  // environment. The live runtime already carries this secret chain for authenticated cursors.
  const { env } = await import('../../config/env')
  const secret = env.JWT_SECRET || env.SUPABASE_JWT_SECRET || env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (secret.length < 32) {
    throw new Error('Document detail cursor signing secret is not configured.')
  }
  return secret
}

/**
 * `, <flag> AS is_mail_attachment` for a reader with an active mailbox, so the owner marker comes
 * from the statement that resolved the row; nothing otherwise, because the mailbox scope then
 * admits no mail attachment at all.
 */
function mailAttachmentFlagColumn(access: PreparedObjectMailboxAccess): RawBuilder<unknown> {
  return access.mailboxOwnerUserId && access.hasActiveMailbox
    ? sql`, ${mailAttachmentAssetFlag('a.id', access.tenantId)} AS is_mail_attachment`
    : sql``
}

/**
 * `{ visibility }` for the reader's own private mail attachment; nothing for any other document.
 * Only rows past the mailbox scope reach it, so a flagged row is the reader's own.
 */
function mailVisibilityOf(row: AssetRow): Record<string, unknown> {
  return row.is_mail_attachment === true ? { visibility: PRIVATE_MAIL_ATTACHMENT_VISIBILITY } : {}
}

export function documentMimeClass(mime: string): DocumentMimeClass | 'other' {
  const normalized = mime.trim().toLowerCase()
  for (const [name, rule] of Object.entries(MIME_CLASSES) as Array<
    [DocumentMimeClass, { exact: readonly string[]; prefixes: readonly string[] }]
  >) {
    if (rule.exact.includes(normalized)) return name
    if (rule.prefixes.some((prefix) => normalized.startsWith(prefix))) return name
  }
  return 'other'
}

/**
 * The preview projection for one asset row: an explicit allow-list, in the #692 pattern.
 *
 * `description` is not here. It is user-written free text of unbounded length, it is the one field
 * on this table that can be a paragraph, and `read_mode=detail` is where it belongs.
 */
export function documentPreviewRecord(
  row: AssetRow,
  input: { userId: string; level: 'preview' | 'detail'; descriptionOffset?: number }
): Record<string, unknown> {
  const description =
    input.level === 'detail'
      ? documentDescriptionPage(row.description, input.descriptionOffset ?? 0)
      : null

  return {
    ref: `asset:${row.id}`,
    ...(row.is_test ? {is_test:true} : {}),
    ...(row.test_marker_reason ? {test_marker_reason:row.test_marker_reason} : {}),
    title: row.artifact?.title ?? row.title ?? row.original_filename,
    document_kind: row.artifact?.type === 'presentation' ? 'presentation'
      : row.mime.startsWith('audio/') ? 'recording'
      : row.mime.startsWith('image/') ? 'image'
      : documentMimeClass(row.mime) === 'spreadsheet' ? 'spreadsheet' : 'document',
    created_at: isoOf(row.created_at),
    updated_at: isoOf(row.updated_at),
    ...(row.parent_mails ? { parent_mails: row.parent_mails } : {}),
    ...(row.artifact ? { artifact: row.artifact } : {}),
    ...(row.artifact_bindings?.length ? { artifact_bindings: row.artifact_bindings } : {}),
    ...(row.related_files?.length ? { related_files: row.related_files } : {}),
    ...(row.source_providers ? { source_providers: row.source_providers } : {}),
    ...(row.extracted_page_counts ? { extracted_page_counts: row.extracted_page_counts } : {}),
    original_filename: row.original_filename,
    mime: row.mime,
    mime_class: documentMimeClass(row.mime),
    size_bytes: row.size_bytes,
    status: row.status,
    owned_by_me: row.owner_id === input.userId,
    ...(row.extracted_text_available === undefined ? {} : {
      asset_id: row.id,
      asset_version_id: row.asset_version_id ?? null,
      extracted_text_available: row.extracted_text_available,
      text_readiness: row.extracted_text_available ? 'available' : 'unavailable',
      extracted_text_coverage_status: row.extracted_text_coverage_status ?? 'unknown',
      is_audio_derived: row.is_audio_derived === true,
    }),
    ...(input.level === 'detail'
      ? { description: description?.value ?? null, description_truncated: description?.has_more }
      : {}),
    ...(row.content === undefined ? {} : {
      content: row.content,
      content_coverage_status: row.content_coverage_status ?? 'unknown',
      content_warnings: Array.isArray(row.content_warnings) ? row.content_warnings.filter(warning => typeof warning === 'string') : [],
      content_source: row.content_source ?? null,
    }),
  }
}

/** The one status this read covers, or `null` for "every status except deleted". */
function statusOf(filter: DocumentWorkspaceReadInput['filters']): AssetStatus | null {
  const status = filter?.status ?? DEFAULT_STATUS
  return status === 'all' ? null : (status as AssetStatus)
}

/** Every effective SQL selector that must remain fixed while an enumeration cursor is reused. */
function enumerationBinding(input: DocumentWorkspaceReadInput, status: AssetStatus | null): string {
  return readCursorBinding({
    tenant_id: input.tenantId,
    user_id: input.userId,
    status: status ?? 'all',
    mime_class: input.filters?.mime_class ?? null,
    mine_only: input.filters?.mine_only ?? false,
    selectors: input.selectors ?? [],
    date_range: input.dateRange ?? null,
    ...(input.dataQuery ? { data_query: input.dataQuery, count: input.count } : {}),
    ...(input.projection ? { projection: input.projection, inventory_page_size: input.count } : {}),
  })
}

/**
 * Reads the workspace `assets` table directly.
 *
 * THE GATE, and the reason this gateway exists rather than a wrapper around `AssetService.list`:
 * `no_ai_usage = TRUE` rows are excluded from every statement in this file, unconditionally, and so
 * are `deleted_at IS NOT NULL` and `status = 'deleted'` rows. `no_ai_usage` is a privacy opt-out,
 * and a read surface that lets an opted-out document's EXISTENCE reach the model has already
 * defeated it -- which is why the exclusion is never counted, never disclosed per row, and never
 * distinguishable from "no such document". `read_only` is a write flag and does NOT gate reads.
 *
 * No transaction and no plan-cache pinning: every shape here is a single autocommit SELECT (plus,
 * for the list shapes, one COUNT for the status disclosure) over `idx_assets_tenant_created` or
 * `idx_assets_tenant_owner`. Relationship selectors also use the tenant-leading email_attachment asset index.
 */
export class WorkspaceDocumentReadGateway implements DocumentReadGateway {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly documentDetailCursorSecret: DocumentDetailCursorSecretProvider = loadDocumentDetailCursorSecret
  ) {}

  /** Resolve metadata only. The caller must pass the returned version to the byte reader. */
  async resolveOwnedDocumentVersion(input: {
    tenantId: string
    userId: string
    assetId?: string
    assetVersionId?: string
    signal?: AbortSignal
  }) {
    const { tenantId, userId, assetId, assetVersionId, signal } = input
    if ((!assetId && !assetVersionId) || (assetId && !UUID_PATTERN.test(assetId)) ||
        (assetVersionId && !UUID_PATTERN.test(assetVersionId))) return null
    signal?.throwIfAborted()
    // Human attachment grants and paused/error mailbox access do not confer AI access.
    const mailboxAccess = await resolvePreparedObjectMailboxAccess(this.db, { use: 'reading', tenantId, userId, allowReadGrants: false })
    signal?.throwIfAborted()
    const query = sql<{ assetId: string; assetVersionId: string; filename: string; mime: string; sizeBytes: number | string | null }>`
      SELECT a.id AS "assetId", v.id AS "assetVersionId", v.filename, v.mime, v.size_bytes AS "sizeBytes"
      FROM public.assets a
      JOIN public.asset_versions v ON v.asset_id = a.id AND v.version_number = a.current_version
      WHERE ${this.scopePredicate({ domain: 'document', tenantId, userId, answerContract: 'fact', count: 1 }, mailboxAccess, false)}
        AND a.owner_id = ${userId}::uuid
        AND a.work_capture_id IS NULL
        AND v.deleted_at IS NULL
        AND v.status IN ('ready', 'processing')
        AND ${assetId ? sql`a.id = ${assetId}::uuid` : sql`true`}
        AND ${assetVersionId ? sql`v.id = ${assetVersionId}::uuid` : sql`true`}
        AND ${internalToolBrokerResultExclusionPredicate('a.id')}
    `
    const result = await executeReadOnlyDatabaseQuery(this.db, query.compile(this.db))
    signal?.throwIfAborted()
    return result.rows[0] ?? null
  }

  /** Broker discovery reuses this reader's scoped, signed keyset walk; no text is returned. */
  async discovery(
    input: DocumentWorkspaceReadInput,
    options: { query?: string; mailboxAccess: PreparedObjectMailboxAccess }
  ): Promise<DocumentReadResult> {
    if (options.mailboxAccess.tenantId !== input.tenantId ||
        options.mailboxAccess.mailboxOwnerUserId !== input.userId) {
      throw new ReadAdapterRequestError('invalid_request', 'Document discovery requires the resolved actor scope.')
    }
    return this.list({
      domain: 'document', tenantId: input.tenantId, userId: input.userId,
      answerContract: 'list', readMode: 'enumeration', count: input.count,
      cursor: input.cursor, filters: { status: 'all' }, projection: 'filename_inventory',
    }, {
      continuation: true,
      discovery: { query: options.query?.trim() || null, mailboxAccess: options.mailboxAccess },
    })
  }

  async recency(input: DocumentWorkspaceReadInput): Promise<DocumentReadResult> {
    return this.list(input, { continuation: true })
  }

  async enumeration(input: DocumentWorkspaceReadInput): Promise<DocumentReadResult> {
    if (input.dataQuery) return this.list(input, { continuation: true })
    if (input.answerContract === 'relationship' && input.recordRef) return this.group(input)
    if (input.question?.trim() && ['research', 'explain', 'relationship'].includes(input.answerContract)) {
      // A fallback metadata cursor chooses its original authenticated reader, never a new vector
      // ranking. The selected reader verifies the full signed scope/binding before returning rows.
      if (input.cursor) {
        try {
          if (JSON.parse(Buffer.from(input.cursor.split('.')[1] ?? '', 'base64url').toString('utf8')).s === DOCUMENT_ENUMERATION_SHAPE)
            return this.list(input, { continuation: true })
        } catch { throw new ReadAdapterRequestError('invalid_request', 'Invalid document continuation token.') }
      }
      return this.rankedEnumeration(input)
    }
    return this.list(input, { continuation: true })
  }

  /** Explicit file-group reads follow recorded source relationships, never inferred title terms. */
  private async group(input: DocumentWorkspaceReadInput): Promise<DocumentReadResult> {
    const seedRead = await this.detail({ ...input, readMode: 'detail', cursor: undefined,
      selectors: undefined, dateRange: undefined, projection: undefined, inventoryPageSize: undefined })
    const seed = seedRead.records[0]
    const seedVersion = seed?.asset_version_id ?? seed?.extracted_text_version_id
    if (!seed || typeof seed.ref !== 'string' || typeof seedVersion !== 'string' || !UUID_PATTERN.test(seedVersion)) {
      throw new ReadAdapterRequestError('not_found',
        'Die Ausgangsdatei hat keine zugängliche eindeutig bestimmte Fassung; ihre Dateigruppe konnte nicht gelesen werden.')
    }
    input.signal?.throwIfAborted()
    const mailboxAccess = await this.mailboxAccess(input)
    const parentRefs = [...new Set((Array.isArray(seed.parent_mails) ? seed.parent_mails : [])
      .flatMap(value => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return []
        const ref = (value as Record<string, unknown>).ref
        return typeof ref === 'string' && ref.startsWith('email_message:') &&
          UUID_PATTERN.test(ref.slice('email_message:'.length)) ? [ref] : []
      }))].sort()
    let candidates: RawBuilder<unknown>
    let sourceBinding: Record<string, unknown>
    let relationWarning: string
    if (parentRefs.length) {
      // The existing selector rechecks every parent under live mailbox authority. Original
      // date/literal constraints stay a separate intersection with this source membership.
      candidates = documentCandidateQuery({ ...input, dateRange: undefined,
        selectors: parentRefs.map(ref => ({ selector_type: 'email_message' as const, message_id: ref.slice('email_message:'.length) })) }, mailboxAccess)!
      sourceBinding = { basis: 'same_readable_parent_mail', parent_refs: parentRefs }
      relationWarning = 'Diese Dateigruppe umfasst die aktuell zugänglichen Dateien aus allen gelesenen Herkunftsmails der Ausgangsdatei. Gemeinsam versendet bedeutet nicht, dass eine Datei technisch aus einer anderen erzeugt wurde.'
    } else {
      const peers = (Array.isArray(seed.related_files) ? seed.related_files : []).flatMap(value => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return []
        const row = value as Record<string, unknown>
        return typeof row.ref === 'string' && row.ref.startsWith('asset:') && UUID_PATTERN.test(row.ref.slice('asset:'.length))
          ? [{ ref: row.ref, version: typeof row.asset_version_id === 'string' ? row.asset_version_id : null }] : []
      })
      const identities = [{ ref: seed.ref, version: seedVersion }, ...peers]
        .sort((left, right) => left.ref.localeCompare(right.ref) || String(left.version).localeCompare(String(right.version)))
      const assetIds = [...new Set(identities.map(row => row.ref.slice('asset:'.length)))]
      candidates = sql`SELECT unnest(${assetIds}::uuid[]) AS asset_id`
      sourceBinding = { basis: peers.length ? 'same_recording_asset' : 'seed_only', files: identities }
      relationWarning = peers.length
        ? 'Diese Dateigruppe folgt dem aufgezeichneten gemeinsamen Aufnahmebezug und enthält die Ausgangsdatei sowie alle darüber zugänglichen Hauptdateien. Das beweist keine direkte technische Elternschaft zwischen den Dateien und keine bytegleiche historische Audiofassung.'
        : 'Für die Ausgangsdatei wurde keine weitere gemeinsame Herkunft belegt. Daher wird nur diese zugängliche Datei gelesen; das beweist nicht, dass keine weiteren zugehörigen Dateien existieren.'
    }
    return this.list(input, { continuation: true, group: {
      candidates, mailboxAccess,
      binding: readCursorBinding({ seed_ref: seed.ref, seed_version: seedVersion, source: sourceBinding }),
      warning: relationWarning,
    } })
  }

  async detail(input: DocumentWorkspaceReadInput): Promise<DocumentReadResult> {
    const raw = input.recordRef?.trim() ?? ''
    const assetId = raw.startsWith('asset:') ? raw.slice('asset:'.length) : null
    if (!assetId || !UUID_PATTERN.test(assetId)) {
      throw new ReadAdapterRequestError(
        'invalid_request',
        'workspace_read document record_ref must be asset:<uuid>.'
      )
    }

    const cursorBinding = documentDetailCursorBinding(input.tenantId, input.userId, assetId)
    const continuationToken = input.cursor?.trim() || null
    let cursor: DocumentDetailCursorPayload | null = null
    let cursorSecret: string | null = null
    if (continuationToken) {
      cursorSecret = await this.documentDetailCursorSecret()
      cursor = verifyDocumentDetailCursor(continuationToken, cursorSecret)
      if (!cursor) {
        throw new ReadAdapterRequestError(
          'invalid_request',
          'workspace_read document_cursor is not a continuation token issued by this document detail read. Present the token from the previous page verbatim, or omit it to start over.'
        )
      }
      if (cursor.b !== cursorBinding) {
        throw new ReadAdapterRequestError(
          'invalid_request',
          'workspace_read document_cursor was issued for a different question. Workspace identity and record_ref must be repeated unchanged; change either and start a new read without the token.'
        )
      }
    }

    const mailboxAccess = await this.mailboxAccess(input)
    const queryStartedAt = Date.now()
    const textOffset = cursor?.t ?? 0
    const readDetail = () => executeReadOnlyDatabaseQuery(this.db, sql<DocumentDetailRow>`
      SELECT a.id, a.title, a.description, a.original_filename, a.mime, a.size_bytes,
             a.status, a.owner_id, a.created_at, a.updated_at, a.current_version,
             v.id AS extracted_version_id, v.version_number AS extracted_version_number,
             v.updated_at AS extracted_version_updated_at,
             substring(t.text_plain FROM ${textOffset + 1}::int FOR ${DOCUMENT_DETAIL_TEXT_CHARS + 1}::int) AS extracted_text,
             CASE WHEN t.asset_version_id IS NULL THEN NULL ELSE char_length(t.text_plain)::int END AS extracted_text_length,
             t.content_hash AS extracted_text_content_hash,
             CASE WHEN t.asset_version_id IS NULL THEN NULL ELSE md5(t.text_plain) END AS extracted_text_revision_hash,
             t.updated_at AS extracted_text_updated_at, t.text_source AS extracted_text_source,
             t.coverage_status AS extracted_text_coverage_status,
             t.extraction_version AS extracted_text_extraction_version,
             t.metadata_json->'warnings' AS extracted_text_warnings${mailAttachmentFlagColumn(mailboxAccess)}${documentParentMailColumn(mailboxAccess)}${documentCopiesColumn(mailboxAccess)}
      FROM public.assets a
      LEFT JOIN public.asset_versions v
        ON v.asset_id = a.id
       AND v.version_number = a.current_version
       AND v.deleted_at IS NULL
      LEFT JOIN public.asset_text t ON t.asset_version_id = v.id
      WHERE a.tenant_id = ${input.tenantId}::uuid
        AND a.id = ${assetId}::uuid
        AND a.deleted_at IS NULL
        AND a.status <> 'deleted'
        AND a.no_ai_usage = FALSE
        AND (${input.expectedAssetVersionId ?? null}::uuid IS NULL OR v.id = ${input.expectedAssetVersionId ?? null}::uuid)
        AND ${artifactRenderBackingExclusionPredicate('a.id', input.userId)}
        AND ${chatFileAccessPredicate('a', input.tenantId, input.userId)}
        AND ${mailAttachmentAssetAccessPredicate({ tenantId: 'a.tenant_id', assetId: 'a.id' }, mailboxAccess)}
      LIMIT 1
    `.compile(this.db))
    let row = (await readDetail()).rows[0]
    let artifactReadReason: string | undefined, readNote: string | undefined

    if (!row) {
      // A NAMED refusal, matching the calendar and task domains: a ref that resolves to nothing is
      // a refusal, never a result with zero records.
      //
      // The causes collapse into ONE message on purpose. Distinguishing them would turn this
      // lookup into an oracle for the opt-out -- "this ref exists but is withheld" is exactly the
      // fact the flag exists to keep from the model -- and, for another member's mail attachment
      //, for the existence of their mail. The refusal names them together and says which
      // one applies to none of them.
      throw new ReadAdapterRequestError(
        'not_found',
        "No readable document exists for that record_ref in this workspace: it is unknown, deleted, or excluded from AI usage by its owner, or it is an attachment from another member's mail. These are deliberately not distinguishable. Nothing was read, so do not describe the document."
      )
    }

    if ((!row.extracted_text_length || row.extracted_text_length <= 0) && row.extracted_version_id) {
      input.signal?.throwIfAborted()
      const file = { tenantId: input.tenantId, userId: input.userId, assetId: row.id, assetVersionId: row.extracted_version_id }
      // In a chat a recording is transcribed when the user asks. Work outside of one never spends money on it.
      const { turnId, threadId } = isAudioUploadMime(row.mime) && getChatTurnSnapshotScope() || {}
      const reading = turnId && threadId ? await (await import('../voice-input/transcribeOnOpen')).transcribeOnOpen(this.db, { ...file, turnId, threadId }, input.signal)
        : await new (await import('../AssetService')).AssetService(this.db).ensureDocumentTextForRead({ ...file, signal: input.signal })
      artifactReadReason = reading.reason
      readNote = 'note' in reading ? reading.note : undefined
      if (reading.available) {
        const refreshed = (await readDetail()).rows[0]
        if (!refreshed) throw new ReadAdapterRequestError('not_found', 'Die Datei ist für diesen Lesezugriff nicht mehr verfügbar.')
        row = refreshed
      }
    }
    row.asset_version_id = row.extracted_version_id
    await this.enrichArtifactRows([row], input, this.db, false, true, mailboxAccess)
    const queryMs = elapsedMs(queryStartedAt)

    const fullDescription = normalizedDocumentDescription(row.description)
    const descriptionDigest = documentDetailDescriptionDigest(row, fullDescription)
    const textDigest = documentDetailTextDigest(row)
    if (cursor && cursor.c !== descriptionDigest) {
      throw new ReadAdapterRequestError(
        'invalid_request',
        'The stored description changed since this document_cursor was issued; restart the detail read without the token rather than combining different description generations.'
      )
    }
    if (cursor && cursor.e !== textDigest) {
      throw new ReadAdapterRequestError(
        'invalid_request',
        'The current extracted text or its version changed since this document_cursor was issued; restart the detail read without the token rather than combining different text generations.'
      )
    }
    const descriptionOffset = cursor?.o ?? 0
    const descriptionLength = Array.from(fullDescription).length
    if (cursor && descriptionOffset > descriptionLength) {
      throw new ReadAdapterRequestError(
        'invalid_request',
        'The document detail continuation no longer identifies unread description text; restart the detail read without document_cursor.'
      )
    }
    const textLength = row.extracted_text_length ?? 0
    if (cursor && textOffset > textLength) {
      throw new ReadAdapterRequestError(
        'invalid_request',
        'The document detail continuation no longer identifies unread extracted text; restart the detail read without document_cursor.'
      )
    }
    const descriptionPage = documentDescriptionPage(row.description, descriptionOffset)
    const textPage = documentTextPage(row.extracted_text, textLength, textOffset)
    const sourceSegments = row.extracted_version_id && textPage.value !== null
      ? await readAssetTextSegments(this.db, {
          tenantId: input.tenantId,
          assetVersionId: row.extracted_version_id,
          rangeStart: textPage.offset,
          rangeEnd: textPage.end,
        })
      : []
    const hasMore = descriptionPage.has_more || textPage.has_more
    const continued = cursor !== null
    const nextContinuationToken = hasMore
      ? encodeDocumentDetailCursor(
          {
            v: DOCUMENT_DETAIL_CURSOR_VERSION,
            s: DOCUMENT_DETAIL_CURSOR_SHAPE,
            b: cursorBinding,
            c: descriptionDigest,
            e: textDigest,
            o: descriptionPage.end,
            t: textPage.end,
          },
          cursorSecret ?? (await this.documentDetailCursorSecret())
        )
      : null
    const record = {
      ...documentPreviewRecord(row, {
        userId: input.userId,
        level: 'detail',
        descriptionOffset,
      }),
      ...mailVisibilityOf(row),
      parent_mails: row.parent_mails ?? [],
      copies: row.copies ?? { count: 1, basis: 'identity_not_verified', group_ref: `asset:${row.id}` },
    }
    const descriptionRangeLimitation =
      continued || descriptionPage.has_more
        ? descriptionPage.total === 0
          ? 'No non-empty owner description is stored.'
          : descriptionPage.value === null
            ? 'No new description characters are on this page; the stored description was returned on earlier page(s).'
            : `This page returned description characters ${descriptionPage.offset + 1}-${descriptionPage.end} of ${descriptionPage.total}; ${
                descriptionPage.has_more
                  ? `${descriptionPage.total - descriptionPage.end} characters remain unread.`
                  : 'this page reached the end of the stored description.'
              }`
        : descriptionPage.total > DOCUMENT_DETAIL_DESCRIPTION_CHARS
          ? `The description is cut to the first ${DOCUMENT_DETAIL_DESCRIPTION_CHARS} characters.`
          : 'The full stored description was returned.'
    const hasCurrentExtractedText = Boolean(row.extracted_version_id && textLength > 0)
    const extractionCoverageComplete =
      row.extracted_text_coverage_status === 'complete' ||
      row.extracted_text_coverage_status === 'complete_for_request'
    const storedTextCovered =
      hasCurrentExtractedText && extractionCoverageComplete && !textPage.has_more
    const textRangeLimitation = !hasCurrentExtractedText
      ? artifactReadReason ?? 'No non-empty extracted text is available for the asset current version; the original file content is unread and coverage is partial.'
      : textPage.value === null
        ? `No new extracted-text characters are on this page; the ${textPage.total}-character stored text stream from current version ${row.extracted_version_number} is exhausted. Source ${row.extracted_text_source ?? 'unknown'}, extraction coverage ${row.extracted_text_coverage_status ?? 'unknown'}.`
        : `This page returned stored extracted-text characters ${textPage.offset + 1}-${textPage.end} of ${textPage.total} from current version ${row.extracted_version_number}; source ${row.extracted_text_source ?? 'unknown'}, extraction coverage ${row.extracted_text_coverage_status ?? 'unknown'}${textPage.has_more ? `, ${textPage.total - textPage.end} characters remain unread` : ', no more stored text characters remain'}.`
    const completeForRequest = storedTextCovered && !hasMore && !continued
    return {
      records: [
        {
          ...record,
          extracted_text: textPage.value,
          source_segments: assetTextSourceSegments(sourceSegments),
          page_fact_index: assetTextPageFactIndex({ text: textPage.value ?? '', rangeStart: textPage.offset,
            rangeEnd: textPage.end, hasMore: textPage.has_more, segments: sourceSegments }),
          extracted_text_available: hasCurrentExtractedText,
          ...(!hasCurrentExtractedText && artifactReadReason ? { content_unavailable_reason: artifactReadReason } : {}),
          ...(row.extracted_text_warnings?.length ? { content_limitations: row.extracted_text_warnings } : {}),
          extracted_text_version_id: row.extracted_version_id,
          extracted_text_version: row.extracted_version_number,
          extracted_text_content_hash: row.extracted_text_content_hash,
          extracted_text_source: row.extracted_text_source,
          extracted_text_coverage_status: row.extracted_text_coverage_status,
          extracted_text_extraction_version: row.extracted_text_extraction_version,
          extracted_text_range: {
            start: textPage.value === null ? null : textPage.offset + 1,
            end: textPage.end,
            total_characters: textPage.total,
            has_more: textPage.has_more,
          },
        },
      ],
      source_refs: documentSourceRefs(record),
      examined_count: 1,
      returned_count: 1,
      has_more: hasMore,
      predicate_exhausted: completeForRequest,
      negative_claims_allowed: completeForRequest,
      document_scope: { warnings: [
        ...this.documentScopeWarnings(input),
        'Gelesen wurden die gespeicherte Beschreibung und der verfügbare Text dieser Dateifassung; Originaldatei und Bildinhalt wurden hier nicht erneut gelesen.',
        !hasCurrentExtractedText
          ? artifactReadReason ?? 'Für diese Dateifassung ist noch kein lesbarer Text vorhanden; ihr Inhalt wurde nicht vollständig gelesen.'
          : textPage.value === null
            ? `Diese Seite enthält keinen weiteren Dateitext; die ${textPage.total} Zeichen des gespeicherten Texts wurden auf vorherigen Seiten erreicht.`
            : `Dateitext: Zeichen ${textPage.offset + 1} bis ${textPage.end} von ${textPage.total} gelesen; ${textPage.total - textPage.end} Zeichen sind auf Folgeseiten erreichbar.`,
        ...(hasCurrentExtractedText && !extractionCoverageComplete
          ? ['Der gespeicherte Textauszug ist unvollständig oder nicht vollständig geprüft; fehlender Text beweist keine Lücke in der Originaldatei.'] : []),
        ...(row.extracted_text_warnings ?? []),
        ...(readNote ? [readNote] : []),
        descriptionPage.total === 0
          ? 'Es ist keine zusätzliche Beschreibung gespeichert.'
          : descriptionPage.value === null
            ? 'Diese Seite enthält keine weiteren Zeichen der Beschreibung; frühere Seiten enthalten die bereits gelesenen Teile.'
            : `Beschreibung: Zeichen ${descriptionPage.offset + 1} bis ${descriptionPage.end} von ${descriptionPage.total} gelesen; ${descriptionPage.total - descriptionPage.end} Zeichen sind auf Folgeseiten erreichbar.`,
        ...(continued ? ['Dies ist eine Fortsetzung; zuvor gelesene Text- und Beschreibungsteile sind auf dieser Seite nicht erneut enthalten.'] : []),
      ] },
      limitations: [
        ...this.shapeLimitations(),
        'This read covers asset metadata, the owner description, and stored extracted text only; it does not read the original file bytes or visual content.',
        textRangeLimitation,
        ...(hasCurrentExtractedText && !extractionCoverageComplete
          ? [
              'The stored extraction is marked partial or unverified; do not treat missing text as absent from the source file.',
            ]
          : []),
        descriptionRangeLimitation,
        ...(continued
          ? [
              'This continuation page covers only the ranges shown here; earlier description or extracted-text ranges are not included in this page.',
            ]
          : []),
      ],
      continuation: {
        supported: hasMore,
        token: nextContinuationToken,
      },
      stage_timings: { query_ms: queryMs },
    }
  }

  /** Question embeddings change ordering only; explicit selectors still define membership. */
  private async rankedEnumeration(input: DocumentWorkspaceReadInput): Promise<DocumentReadResult> {
    const question = input.question!.trim()
    const status = statusOf(input.filters)
    const mailboxAccess = await this.mailboxAccess(input)
    const candidates = documentCandidateQuery(input, mailboxAccess)
    const candidateCte = candidates ? sql`WITH selected_ids AS MATERIALIZED (${candidates})` : sql``
    const candidateFrom = candidates ? sql`selected_ids selected JOIN public.assets a ON a.id = selected.asset_id` : sql`public.assets a`
    // Cheap native fields and explicit selectors precede both word/vector matching and mailbox
    // authority. The canonical helper authorizes only their complete candidate union.
    const scope = this.scopePredicate(input, mailboxAccess, false, false)
    const where = status ? sql`${scope} AND a.status = ${status}` : scope
    const ranking = await new PreparedRetrievalBranchProvider(this.db).prepareDomainRanking({
      tenantId: input.tenantId, userId: input.userId, domain: 'document', question,
      signal: input.signal,
      eligibleSources: sql`${candidateCte} SELECT a.id AS source_id, 'asset'::text AS object_type,
          ts_rank_cd(to_tsvector('simple', concat_ws(' ', a.title, a.original_filename, current_text.text_plain)),
            websearch_to_tsquery('simple', ${question}))::float8 AS lexical_score,
          a.created_at AS occurred_at
        FROM ${candidateFrom} LEFT JOIN public.asset_versions current_version
          ON current_version.asset_id = a.id AND current_version.version_number = a.current_version
            AND current_version.deleted_at IS NULL
        LEFT JOIN public.asset_text current_text ON current_text.asset_version_id = current_version.id
        WHERE ${where}`,
    })
    const binding = readCursorBinding({ scope: enumerationBinding(input, status), question,
      ranking: ranking.rankingIdentity })
    const count = Math.min(100, Math.max(1, input.count))
    input.signal?.throwIfAborted()
    // A single read snapshot binds the census/ranking revision and the page to the same source
    // generation. Each new page rechecks current privacy/grants and rejects a changed ranking.
    const result = await executeReadOnlyDatabaseTransaction(this.db, async trx => {
      await sql`SELECT set_config('statement_timeout', ${String(getEvidenceResearchStatementTimeoutMs())}, true)`.execute(trx)
      const startedAt = Date.now()
      const census = await sql<{ eligible: number; indexed: number; extraction_gaps: number; revision: string }>`
        WITH ranked AS (${ranking.query})
        SELECT count(*)::int AS eligible,
          count(*) FILTER (WHERE ranked.semantic_score IS NOT NULL)::int AS indexed,
          count(*) FILTER (WHERE current_text.asset_version_id IS NULL
            OR COALESCE(current_text.text_plain, '') = ''
            OR COALESCE(current_text.coverage_status, 'unknown') NOT IN ('complete', 'complete_for_request'))::int AS extraction_gaps,
          md5(COALESCE(string_agg(concat_ws(':', a.id, a.updated_at, a.current_version,
            ranked.ranking_score, ranked.lexical_score, ranked.semantic_generation, current_version.id,
            current_text.content_hash, current_text.updated_at), ',' ORDER BY a.id), '')) AS revision
        FROM ranked JOIN public.assets a ON a.id = ranked.source_id AND a.tenant_id = ${input.tenantId}::uuid
        LEFT JOIN public.asset_versions current_version ON current_version.asset_id = a.id
          AND current_version.version_number = a.current_version AND current_version.deleted_at IS NULL
        LEFT JOIN public.asset_text current_text ON current_text.asset_version_id = current_version.id
      `.execute(trx)
      const coverage = census.rows[0]!
      if (coverage.eligible === 0 && !input.cursor) return null
      const claims = { scope: { tenantId: input.tenantId, actorId: input.userId },
        adapter: 'document' as const, shape: DOCUMENT_RANKED_ENUMERATION_SHAPE,
        binding, revision: coverage.revision }
      const cursor = input.cursor?.trim()
        ? decodeReadOffsetCursor({ ...claims, token: input.cursor.trim(), field: 'document_cursor' })
        : { offset: 0, character: 0 }
      if (cursor.character !== 0 || cursor.offset > coverage.eligible) {
        throw new ReadAdapterRequestError('invalid_request',
          'Document ranking continuation no longer identifies a page; restart without document_cursor.')
      }
      input.signal?.throwIfAborted()
      const rows = await sql<AssetRow & { lexical_score: number; semantic_score: number | null; ranking_score: number }>`
        WITH ranked AS (${ranking.query})
        SELECT a.id, a.title, a.description, a.original_filename, a.mime, a.size_bytes,
          a.status, a.owner_id, a.created_at, a.updated_at,
          current_version.id AS asset_version_id,
          current_text.text_plain AS content, current_text.coverage_status AS content_coverage_status,
          current_text.metadata_json->'warnings' AS content_warnings,
          current_text.metadata_json->>'provenance' AS content_source,
          (COALESCE(current_text.text_plain, '') <> '') AS extracted_text_available,
          current_text.coverage_status AS extracted_text_coverage_status,
          ARRAY(SELECT DISTINCT source.source_provider FROM public.asset_sources source WHERE source.asset_id = a.id) AS source_providers,
          ranked.lexical_score, ranked.semantic_score, ranked.ranking_score
          ${mailAttachmentFlagColumn(mailboxAccess)}${documentParentMailColumn(mailboxAccess)}
        FROM ranked JOIN public.assets a ON a.id = ranked.source_id AND a.tenant_id = ${input.tenantId}::uuid
        LEFT JOIN public.asset_versions current_version ON current_version.asset_id = a.id
          AND current_version.version_number = a.current_version AND current_version.deleted_at IS NULL
        LEFT JOIN public.asset_text current_text ON current_text.asset_version_id = current_version.id
        ORDER BY ranked.ranking_score DESC, a.created_at DESC, a.id DESC
        OFFSET ${cursor.offset} LIMIT ${count + 1}
      `.execute(trx)
      input.signal?.throwIfAborted()
      const hasMore = rows.rows.length > count
      const page = rows.rows.slice(0, count)
      await this.enrichArtifactRows(page, input, trx, true, true, mailboxAccess)
      const copies = page.length ? await documentCopiesForPageQuery(mailboxAccess, page.map(row => row.id)).execute(trx) : null
      const copiesByAsset = new Map(copies?.rows.map(row => [row.asset_id, row.copies]) ?? [])
      const records = page.map(row => ({
        ...documentPreviewRecord(row, { userId: input.userId, level: 'preview' }),
        ...mailVisibilityOf(row), parent_mails: row.parent_mails ?? [],
        copies: copiesByAsset.get(row.id) ?? { count: 1, basis: 'identity_not_verified', group_ref: `asset:${row.id}` },
        relevance: { word_match: Number(row.lexical_score) > 0, semantic_indexed: row.semantic_score !== null,
          ranking_score: Number(row.ranking_score), interpretation: 'ranking_only_not_factual_confidence' },
      }))
      return {
        records,
        source_refs: [...new Set(records.flatMap(documentSourceRefs))],
        examined_count: Math.max(0, coverage.eligible - cursor.offset), returned_count: records.length, has_more: hasMore,
        predicate_exhausted: false,
        negative_claims_allowed: false,
        document_scope: { warnings: [
          ...this.documentScopeWarnings(input),
          ranking.semanticAvailable
            ? 'Die Reihenfolge verbindet Worttreffer mit der Bedeutungssuche in aktuell vorbereiteten Textteilen; die Reihenfolge ist kein Beweis für die Richtigkeit einer Aussage.'
            : 'Die Bedeutungssuche war hier nicht verfügbar; die vollständig zugelassene Wortsuche bleibt erreichbar. Das Fehlen von Bedeutungstreffern beweist keine Abwesenheit im Dateiinhalt.',
          `${coverage.eligible} zugelassene Dateien passen zur Wort- oder Bedeutungssuche; ${coverage.indexed} besitzen einen aktuellen Bedeutungsindex, ${coverage.eligible - coverage.indexed} sind nur Worttreffer. Bei ${coverage.extraction_gaps} passenden Dateien fehlt ein vollständiger Textauszug.`,
          'Dateien ohne aktuellen Bedeutungsindex und ohne Worttreffer wurden nicht vollständig aufgezählt oder gezählt. Fehlende Treffer beweisen nicht, dass der gesuchte Inhalt in keiner Originaldatei steht.',
          `Diese Seite enthält die Positionen ${records.length ? cursor.offset + 1 : 0} bis ${cursor.offset + records.length} von ${coverage.eligible} gefundenen Dateien. Die Fortsetzung bleibt an dieselbe Suchreihenfolge und Textfassung gebunden.`,
          'Für den vollständigen Dateibestand ist die normale Dateiliste mit denselben gewählten Filtern vollständig weiterzublättern.',
          ...(hasMore ? ['Weitere passende Dateien sind über die Fortsetzung erreichbar.'] : []),
          status ? 'Die Zahl ausgeschlossener Dateien mit anderem Bearbeitungsstand wurde hier nicht ermittelt; dies ist keine Zählung des gesamten Dateibestands.' : 'Alle Bearbeitungsstände außer gelöschten Dateien sind zugelassen; gezählt wurden nur passende Suchkandidaten, nicht der gesamte Dateibestand.',
        ] },
        limitations: [...this.shapeLimitations(), ...ranking.limitations,
          `The complete union of ${coverage.eligible} currently authorized word/vector candidates matching the explicit selectors is ordered by RRF k=60. ${coverage.indexed} candidates have a current matching semantic index; ${coverage.eligible - coverage.indexed} are word matches only. ${coverage.extraction_gaps} matching candidates have partial or missing original-file extraction.`,
          'Unindexed sources without word matches were not globally enumerated or counted. Missing semantic/word matches never prove absence of relevant original content. For the complete physical document population, use ordinary read_mode=enumeration with answer_contract=list and the same explicit selectors, then follow its cursor.',
          `This page covers document positions ${records.length ? cursor.offset + 1 : 0}-${cursor.offset + records.length} of ${coverage.eligible}. Ranking and native source generation are bound to the cursor; a changed generation requires restarting.`,
          ...(status ? [`Only status ${status} was searched; no unfiltered tenant status census ran.`] : []),
        ],
        continuation: { supported: true, token: hasMore ? encodeReadOffsetCursor({ ...claims,
          position: { offset: cursor.offset + records.length, character: 0 } }) : null },
        stage_timings: { query_ms: elapsedMs(startedAt) },
      }
    }, 'repeatable read')
    if (result) return result
    const fallback = await this.list(input, { continuation: true })
    return { ...fallback, shorter: undefined, negative_claims_allowed: false, predicate_exhausted: false,
      document_scope: { warnings: [
        ...(fallback.document_scope?.warnings ?? []),
        ...(ranking.semanticAvailable ? [] : ['Die Bedeutungssuche war hier nicht verfügbar; fehlende Bedeutungstreffer beweisen keine Abwesenheit im Dateiinhalt.']),
        'Die Wort- und Bedeutungssuche lieferte keinen aktuellen Kandidaten. Gezeigt wird stattdessen eine zugelassene Dateiliste mit verfügbarem Text und vollständiger Fortsetzung; das ist kein Beweis, dass passende Dateien oder Inhalte fehlen.',
        'Fehlender Suchindex und noch nicht ausgelesene Originalinhalte bleiben ungeklärt.',
      ] },
      limitations: [...fallback.limitations, ...ranking.limitations,
        'No current word/vector candidate was available. This is an ordinary authorized document page with stored/source text and complete continuation, not an empty semantic search or evidence that relevant content is absent. Index readiness and unextracted content remain unresolved.'] }
  }

  /**
   * `document.recency` and `document.enumeration` use the same predicate and ordering.
   * Both recency and enumeration expose a keyset cursor. The executed shape remains part of the
   * cursor binding so a continuation repeats the same read mode.
   */
  private async list(
    input: DocumentWorkspaceReadInput,
    options: {
      continuation: boolean
      discovery?: { query: string | null; mailboxAccess: PreparedObjectMailboxAccess }
      group?: { candidates: RawBuilder<unknown>; binding: string; warning: string; mailboxAccess: PreparedObjectMailboxAccess }
    }
  ): Promise<DocumentReadResult> {
    const filters = input.filters ?? {}
    const status = statusOf(filters)
    const dataQuery = input.dataQuery
    const ascending = dataQuery?.direction === 'asc'
    const discovery = options.discovery
    const splitText = dataQuery?.text !== undefined
    let binding = options.group ? readCursorBinding({
      base: enumerationBinding(input, status), group: options.group.binding,
    }) : discovery ? readCursorBinding({
      // Discovery's internal carrier projection changes no selector or public cursor scope.
      base: enumerationBinding({ ...input, projection: undefined }, status),
      population: 'document_or_audio_with_current_text',
      query: discovery.query,
      has_active_mailbox: discovery.mailboxAccess.hasActiveMailbox,
      allow_read_grants: discovery.mailboxAccess.allowReadGrants === true,
    }) : enumerationBinding(input, status)
    if (splitText) binding = readCursorBinding({ base: binding, order: 'text_hits_then_gaps_v1' })
    const cursorToken = options.continuation ? input.cursor?.trim() : undefined
    const cursorClaims = {
      scope: { tenantId: input.tenantId, actorId: input.userId }, adapter: 'document' as const,
      shape: input.readMode === 'recency' || !input.readMode ? 'document.recency' : DOCUMENT_ENUMERATION_SHAPE,
      binding,
    }
    const position = cursorToken && splitText
      ? openReadCursor({ ...cursorClaims, token: cursorToken, field: 'document_cursor' }) as { phase?: unknown }
      : null
    if (position && position.phase !== 'hits' && position.phase !== 'gaps') throw readCursorStaleError('document_cursor', 'malformed')
    const phase = position?.phase ?? 'hits'
    const cursor = cursorToken ? splitText
      ? validateReadCursorPosition(position, 'document_cursor')
      : decodeReadCursor({ ...cursorClaims, token: cursorToken, field: 'document_cursor' }) : null

    const mailboxAccess = discovery?.mailboxAccess ?? options.group?.mailboxAccess ?? await this.mailboxAccess(input)
    const candidatePopulation = (population: 'hits' | 'gaps') => {
      const selected = documentCandidateQuery(input, mailboxAccess, population)
      return options.group
        ? selected ? sql`SELECT asset_id FROM (${options.group.candidates}) source_group
            INTERSECT SELECT asset_id FROM (${selected}) requested_selection` : options.group.candidates
        : selected
    }
    const candidates = candidatePopulation('hits')
    // MATERIALIZED is intentional: first resolve the requested relationships/name/text/date,
    // then apply expensive live asset/mailbox authorization to that selected population only.
    const candidateCte = candidates ? sql`WITH candidate_ids AS MATERIALIZED (${candidates})` : sql``
    const candidateFrom = candidates
      ? sql`candidate_ids candidate JOIN public.assets a ON a.id = candidate.asset_id`
      : sql`public.assets a`
    const scope = this.scopePredicate(input, mailboxAccess, false)
    const statusPredicate = status ? sql`a.status = ${status}` : sql`true`
    const positionPredicate = cursor && (!splitText || phase === 'hits')
      ? ascending ? sql`(a.created_at, a.id) > (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
        : sql`(a.created_at, a.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : sql`true`
    const hasText = sql`COALESCE(preview_text.text_plain, '') <> ''`
    const knownAudioDerived = sql`(a.work_capture_derived_from_asset_id IS NOT NULL
      OR COALESCE(preview_version.metadata->>'source', '') = 'audio_transcription_derived')`
    // The shared list must not offer a metadata-only audio derivative as readable source content.
    const readableDerivative = sql`NOT (${knownAudioDerived} AND NOT (${hasText}))`
    const discoveryScope = discovery ? sql`
      AND (a.work_capture_id IS NULL OR a.owner_id = ${input.userId}::uuid)
      AND ((a.mime = 'application/pdf' OR a.mime LIKE 'text/%'
        OR a.mime LIKE '%officedocument%' OR a.mime LIKE '%msword%'
        OR a.mime LIKE '%spreadsheet%' OR a.mime LIKE '%presentation%')
        OR (a.mime LIKE 'audio/%' AND ${hasText}))
      ${discovery.query ? sql`AND (a.title ILIKE ${'%' + discovery.query + '%'}
        OR a.original_filename ILIKE ${'%' + discovery.query + '%'}
        OR a.description ILIKE ${'%' + discovery.query + '%'}
        OR preview_text.text_plain ILIKE ${'%' + discovery.query + '%'})` : sql``}
    ` : sql``
    const currentTextJoin = sql`
      LEFT JOIN public.asset_versions preview_version ON preview_version.asset_id = a.id
        AND preview_version.version_number = a.current_version AND preview_version.deleted_at IS NULL
      LEFT JOIN public.asset_text preview_text ON preview_text.asset_version_id = preview_version.id
    `
    const inventory = input.projection === 'filename_inventory'
    const contentColumns = inventory || dataQuery ? sql`` : sql`, preview_text.text_plain AS content,
      preview_text.coverage_status AS content_coverage_status,
      preview_text.metadata_json->'warnings' AS content_warnings,
      preview_text.metadata_json->>'provenance' AS content_source`
    const textPreviewColumns = sql`, to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_exact, preview_version.id AS asset_version_id,
      (${hasText}) AS extracted_text_available,
      preview_text.coverage_status AS extracted_text_coverage_status${contentColumns}${dataQuery ? sql`` : sql`,
      ARRAY(SELECT DISTINCT source.source_provider FROM public.asset_sources source WHERE source.asset_id = a.id) AS source_providers,
      (${knownAudioDerived}) AS is_audio_derived`}`
    const where = sql`${scope} AND ${readableDerivative} AND ${statusPredicate} AND ${positionPredicate} ${discoveryScope}`
    const continued = cursor !== null
    const count = Math.min(inventory && !discovery ? DOCUMENT_INVENTORY_PAGE_SIZE : 100, Math.max(1, input.count))
    const pageOrder = ascending ? sql`a.created_at ASC, a.id ASC` : sql`a.created_at DESC, a.id DESC`
    const queryStartedAt = Date.now()
    // The selection is resolved and authorized once, for the page and for its numbers. The page then loads its own files,
    // which pass the same conditions again.
    const selected = candidates && !splitText ? (await executeReadOnlyDatabaseQuery(this.db, sql<{ ids: string[] | null; matched: number; non_ready: number; failed: number }>`
      ${candidateCte}
      SELECT (array_agg(a.id ORDER BY ${pageOrder})
          FILTER (WHERE ${statusPredicate} AND ${positionPredicate}))[1:${count + 1}::int] AS ids,
        count(*) FILTER (WHERE ${statusPredicate} AND ${positionPredicate})::int AS matched,
        count(*) FILTER (WHERE a.status NOT IN ('ready', 'failed'))::int AS non_ready,
        count(*) FILTER (WHERE a.status = 'failed')::int AS failed
      FROM ${candidateFrom} ${currentTextJoin} WHERE ${scope} AND ${readableDerivative} ${discoveryScope}
    `.compile(this.db))).rows[0]! : null
    const rowsQuery = sql<AssetRow>`
      ${selected ? sql`WITH candidate_ids AS MATERIALIZED (SELECT unnest(${selected.ids ?? []}::uuid[]) AS asset_id)` : candidateCte}
      SELECT a.id, a.title, ${dataQuery ? sql`NULL::text AS description` : sql`a.description`}, a.original_filename, a.mime, a.size_bytes,
             a.status, a.owner_id, a.created_at, a.updated_at${textPreviewColumns}${mailAttachmentFlagColumn(mailboxAccess)}${dataQuery ? sql`` : documentParentMailColumn(mailboxAccess)}
      FROM ${candidateFrom} ${currentTextJoin}
      WHERE ${where}
      ORDER BY ${pageOrder}
      LIMIT ${count + 1}
    `
    const rows = splitText && phase === 'gaps' || selected && !selected.ids?.length ? { rows: [] as AssetRow[] }
      : await executeReadOnlyDatabaseQuery(this.db, rowsQuery.compile(this.db))
    // Files without readable text are no hits. They have pages of their own behind the last hit, and the page with the
    // last hit names their number.
    const withoutText = (page: RawBuilder<unknown>) => sql<AssetRow>`
      SELECT file.* FROM (
        SELECT a.id, a.created_at FROM public.assets a
        WHERE a.tenant_id = ${input.tenantId}::uuid AND ${statusPredicate} AND ${page}
          -- Asked file by file in the order of the page, so that a page ends the walk. As a join, all of them are read first.
          AND EXISTS (SELECT 1 FROM (${candidatePopulation('gaps')!}) gap WHERE gap.asset_id = a.id OFFSET 0)
        ORDER BY ${pageOrder}
      ) candidate CROSS JOIN LATERAL (
        SELECT a.id, a.title, NULL::text AS description, a.original_filename, a.mime, a.size_bytes,
          a.status, a.owner_id, a.created_at, a.updated_at${textPreviewColumns}${mailAttachmentFlagColumn(mailboxAccess)}
        FROM public.assets a ${currentTextJoin}
        WHERE a.id = candidate.id AND ${scope} AND ${readableDerivative} AND ${statusPredicate} AND NOT (${hasText})
        OFFSET 0
      ) file`
    let filesWithoutText: number | null | undefined
    if (splitText && phase === 'gaps') {
      const behind = ascending ? sql`(a.created_at, a.id) > (${cursor!.at}::timestamptz, ${cursor!.id}::uuid)`
        : sql`(a.created_at, a.id) < (${cursor!.at}::timestamptz, ${cursor!.id}::uuid)`
      rows.rows.push(...(await executeReadOnlyDatabaseQuery(this.db, sql<AssetRow>`${withoutText(behind)}
        ORDER BY ${ascending ? sql`candidate.created_at ASC, candidate.id ASC` : sql`candidate.created_at DESC, candidate.id DESC`}
        LIMIT ${count + 1}`.compile(this.db))).rows)
    } else if (splitText && rows.rows.length <= count) {
      filesWithoutText = await this.countBesidePage(sql<{ files: number }>`SELECT count(*)::int AS files FROM (${withoutText(sql`true`)} LIMIT ${COUNTED_BESIDE_PAGE + 1}) unread`)
    }
    const queryMs = elapsedMs(queryStartedAt)
    const whole = rows.rows.slice(0, count)
    const enrichmentStartedAt = Date.now()
    if (!dataQuery) await this.enrichArtifactRows(whole, input, this.db, !inventory, !options.group, mailboxAccess)
    const enrichmentMs = elapsedMs(enrichmentStartedAt)
    const copies = whole.length && !discovery && !inventory && !options.group && !dataQuery ? await documentCopiesForPageQuery(mailboxAccess, whole.map(row => row.id)).execute(this.db) : null
    const copiesByAsset = new Map(copies?.rows.map(row => [row.asset_id, row.copies]) ?? [])

    // No unfiltered authorization census. A broad recency/enumeration walk reports its page/probe
    // and cursor honestly; a selected read counts only its materialized candidate set.
    const matchedTotal = selected?.matched ?? rows.rows.length
    const nonReadyCount = selected?.non_ready ?? null
    const failedCount = selected?.failed ?? 0
    const searchesText = dataQuery?.text !== undefined || (input.selectors?.some(selector => selector.selector_type === 'text_contains') ?? false)

    const unread = filesWithoutText == null ? 'There may be files that' : filesWithoutText === 1 ? '1 file'
      : `${filesWithoutText > COUNTED_BESIDE_PAGE ? `More than ${COUNTED_BESIDE_PAGE}` : filesWithoutText} files`
    const unreadNote = phase === 'gaps' ? 'These files have no readable text. The words were not searched in them, so they are no hits.'
      : filesWithoutText === 0 ? 'Every file in this selection has readable text.'
      : `${unread} ${filesWithoutText === 1 ? 'has' : 'have'} no readable text${filesWithoutText === null ? ', not counted' : ''}. The words were not searched in them, so they are no hits. They follow on the pages behind the last hit.`
    const pageOf = (size: number): DocumentReadResult => {
      const page = whole.slice(0, size), moreRows = rows.rows.length > size
      // Behind the last hit the files without text begin, also when their number is not known.
      const unreadFollow = !moreRows && filesWithoutText !== undefined && filesWithoutText !== 0
      const hasMore = moreRows || unreadFollow
      const records = page.map((row) => dataQuery ? {
        ref: `asset:${row.id}`,
        asset_id: row.id,
        asset_version_id: row.asset_version_id ?? null,
        owner_id: row.owner_id,
        title: row.title ?? row.original_filename,
        original_filename: row.original_filename,
        mime: row.mime,
        created_at: isoOf(row.created_at),
        extracted_text_available: row.extracted_text_available === true,
        extracted_text_coverage_status: row.extracted_text_coverage_status ?? 'unknown',
        data_query_match: dataQuery.text !== undefined && row.extracted_text_available !== true ? 'gap' : 'match',
        ...(dataQuery.text !== undefined && row.extracted_text_available !== true ? { data_query_gap_reason: 'not_extracted' } : {}),
        ...mailVisibilityOf(row),
      } : ({
        ...documentPreviewRecord(row, { userId: input.userId, level: 'preview' }),
        ...mailVisibilityOf(row),
        parent_mails: row.parent_mails ?? [],
        ...((!inventory || discovery) && !options.group ? { copies: copiesByAsset.get(row.id) ??
          { count: 1, basis: 'identity_not_verified', group_ref: `asset:${row.id}` } } : {}),
      }))
      const last = page[page.length - 1]

      return {
        records,
        source_refs: [...new Set(records.flatMap(documentSourceRefs))],
        examined_count: Math.max(matchedTotal, records.length),
        returned_count: records.length,
        has_more: hasMore,
        // A continuation page reached the end of the walk, not the end of the population: the rows
        // before the cursor were covered by an earlier page and are not in this result. So the last
        // page of a walk must not license "there are none" -- that claim belongs to the whole set,
        // and this read only looked at its tail.
        ...(continued || searchesText || !candidates || options.group ? { negative_claims_allowed: false } : {}),
        ...(searchesText ? { predicate_exhausted: false } : {}),
        document_scope: dataQuery ? { warnings: [
          'This structured query returns selected file metadata. Original text and file contents remain accessible through the existing document detail reader.',
          'Supplied exact MIME values and file creation bounds are applied before paging; no presentation class or parent-mail date was substituted.',
          ...(searchesText ? [unreadNote] : []),
          ...(unreadFollow ? [] : hasMore ? [phase === 'gaps' ? 'More files without readable text follow on the next page.' : 'More matching files follow on the next page.'] : []),
        ] } : { warnings: [
          ...this.documentScopeWarnings(input),
          ...(options.group ? [options.group.warning,
            'Gezählt werden nur die aktuellen zugänglichen Mitglieder dieser Herkunftsgruppe. Globale Kopien in anderen Herkunftsgruppen wurden nicht nachgezählt.',
            'Zeitangaben unterscheiden: Der Eingang in der Ablage ist kein Verfassungs- oder Veranstaltungsdatum. Empfangs- und Sendedatum gehören zur Herkunftsmail; eine Datumsangabe im Betreff bleibt eine Quellenbeschriftung. Die Liste liest aktuelle zugängliche Dateifassungen und behauptet keinen unveränderlichen Gesamtbestand.'] : []),
          discovery
            ? 'Dies ist eine Metadatensuche: Der Suchbegriff wird auch im vorhandenen Text geprüft, hier wird jedoch kein Dateitext und keine Beschreibung zurückgegeben. Für den vollständigen Inhalt muss die Datei geöffnet werden.'
            : inventory
            ? 'Dies ist ausschließlich eine Dateinamenliste mit Herkunftsangaben; Dateiinhalte, Beschreibungen und Kopien wurden hier nicht gelesen. Für Inhalte muss die gewählte Datei geöffnet werden.'
            : 'Enthalten sind der vollständig verfügbare gespeicherte Text der aktuellen Dateifassung oder ihr verfasster Artefakt-Quelltext. Einschränkungen stehen beim Inhalt; Originaldatei und Bildinhalt wurden hier nicht erneut gelesen. Größere Ergebnisse bleiben über die Fortsetzung vollständig erreichbar.',
          'Aus Aufnahmen abgeleitete Dateien ohne gespeicherten Text der aktuellen Fassung sind nicht enthalten; ihre Originalaufnahmen bleiben auffindbar. Ein vorhandener Textauszug beweist keine vollständige Erfassung der Aufnahme.',
          ...(discovery ? [
            'Diese Dateisuche umfasst Dokumente und Audio mit gespeichertem Text. Audio ohne Text und daraus abgeleitete Dateien ohne Text sind nicht enthalten; ihr Fehlen beweist nicht, dass keine Aufnahme existiert.',
          ] : []),
          ...(searchesText ? [
            'Die Inhaltssuche prüfte gespeicherte Textauszüge aktueller Dateifassungen und wörtliche Inhaltsfelder des verfassten Artefakt-Quelltexts. Metadaten und Vorlagenkennungen wurden nicht als Inhalt durchsucht. Fehlende oder unvollständige Auszüge und ungelesene Bildinhalte sind damit nicht vollständig durchsucht.',
          ] : []),
          ...(!candidates ? [
            'Es wurde keine Gesamtzahl aller zugelassenen Dateien ermittelt; die geprüfte Anzahl umfasst nur diese Seite und die Prüfung auf eine nächste Datei. Für eine vollständige Liste bis zum Ende weiterblättern.',
          ] : []),
          ...(continued ? ['Diese Fortsetzung umfasst nur Dateien nach der vorherigen Seite; sie allein beschreibt nicht den gesamten Bestand.'] : []),
          nonReadyCount === null
            ? 'Wie viele Dateien wegen ihres Bearbeitungsstands nicht in dieser Seite erscheinen, wurde nicht ermittelt; fehlende Treffer beweisen keine Abwesenheit.'
            : status === 'ready'
              ? `${nonReadyCount} ausgewählte und lesbare Dateien sind noch nicht fertig und wurden ausgeschlossen. Dies ist keine Zählung des gesamten Dateibestands.`
              : `${nonReadyCount} Dateien im ausgewählten lesbaren Bereich sind noch nicht fertig. Dies ist keine Zählung des gesamten Dateibestands.`,
          ...(failedCount ? [`Bei ${failedCount} ausgewählten und lesbaren Dateien ist die Verarbeitung gescheitert${status === 'ready' ? '; sie wurden ausgeschlossen' : ''}. Ohne den Filter status erscheinen sie in der Liste, und beim Öffnen steht der Grund.`] : []),
          ...(hasMore ? ['Weitere passende Dateien sind über die Fortsetzung erreichbar; diese Seite allein ist unvollständig.'] : []),
        ] },
        limitations: dataQuery ? [
          searchesText
            ? 'This data.query page contains metadata only. The text predicate checked the current stored extraction; no full file content, visual content, or owner description was returned.'
            : 'This data.query page contains metadata only. No content predicate was requested or evaluated, and no file content or owner description was returned.',
          'Every supplied exact MIME value, file creation bound and literal title/text restriction was applied before keyset paging, with the same current tenant, actor, mailbox and privacy checks as the existing document reader.',
          ...(splitText ? [unreadNote] : []),
          'Missing or partial text extraction cannot prove absence. Original text remains readable through the existing document detail or asset text read paths.',
          'Known audio-derived files without current-version stored text remain outside this canonical document list. Their original recordings remain discoverable; an empty document page is not evidence of their absence.',
        ] : [
          ...this.shapeLimitations(),
          ...(options.group ? [options.group.warning, 'Explicit file group: recorded source membership is intersected with all supplied selectors/filters/date bounds. Current authorized versions remain separately pageable; related-file expansion is not repeated for each member. No fixed group size or technical parentage is inferred.'] : []),
          ...(inventory && !discovery ? ['Explicit filename inventory only: complete original_filename, asset_id, asset_version_id, ref, privacy and parent-mail headers. Other metadata and file content were not read. Use document detail by ref for current metadata/content and verify its version; ordinary enumeration without document_projection retains copy metadata. Follow document_cursor until has_more=false. No total or snapshot is inferred.'] : []),
          discovery ? 'Discovery returns metadata only. Its literal query may match stored text, but no file content or owner description is returned; open document detail to read it.' : inventory ? 'This filename inventory reads no file content.' : 'This page includes the full available stored text of each exact current version, or authored text of its exact artifact revision when no stored text exists. Coverage and warnings stay beside the content; original bytes and visual content were not read. The document adapter continues oversized pages without truncating this content.',
          'Known audio-derived files without non-empty stored text on their exact current version are outside this list. Original audio remains discoverable; text readiness and version identifiers describe the current stored extraction, not complete extraction.',
          'Use asset_id and asset_version_id verbatim for asset text reads; never substitute a metadata-only derivative for source content.',
          ...(discovery ? [
            'Discovery includes document metadata and audio with non-empty stored text on the current version. Audio without current text and known audio-derived files without current text are outside this population; absence never establishes that no recording exists. This discovery projection returns no stored/source text or owner description; use the existing document detail read for file contents.',
            'Use the returned asset_id and asset_version_id verbatim for asset text reads; they are different identifiers. Text availability is independent of asset status and does not establish complete extraction. Never use a metadata-only derivative as substitute source content.',
          ] : []),
          ...(searchesText ? [
            'Literal text search covered stored extractions of current document versions and authored content fields of exact primary artifact revisions, excluding source metadata. Missing/partial extractions and unread visual content cannot support a negative claim. Metadata, filename and parent-mail matches are not proof that file contents were read.',
          ] : []),
          ...(!candidates ? ['No tenant-wide authorized count or status census ran. examined_count covers this page and its one-row continuation probe only; follow document_cursor until has_more=false for complete enumeration.'] : []),
          ...(continued
            ? [
                'This page continues an earlier enumeration: it covers only the documents after the supplied continuation token, so it cannot say anything about the set as a whole.',
              ]
            : []),
          nonReadyCount === null
            ? `Status ${status ?? 'all'} was applied to this page; the number of excluded non-ready documents was not measured. Missing page results never establish that no documents exist.`
            : status === 'ready'
              ? notReadyNote(nonReadyCount)
              : `Status ${status ?? 'all'} was applied; ${nonReadyCount} documents in the selected readable population are not ready.`,
          ...(filters.mime_class ? [MIME_CLASS_DISCLOSURE] : []),
        ],
        continuation: {
          supported: options.continuation,
          token:
            options.continuation && unreadFollow ? sealReadCursor({ ...cursorClaims,
              position: { ...(ascending ? BEFORE_ALL_FILES : AFTER_ALL_FILES), phase: 'gaps' } })
            : options.continuation && hasMore && last
              ? splitText ? sealReadCursor({ ...cursorClaims,
                  position: { at: last.created_at_exact ?? isoOf(last.created_at), id: last.id,
                    phase },
                }) : encodeReadCursor({ ...cursorClaims, position: { at: last.created_at_exact ?? isoOf(last.created_at), id: last.id } })
              : null,
        },
        stage_timings: {
          query_ms: queryMs,
          artifact_enrichment_ms: enrichmentMs,
        },
      }
    }
    const result = pageOf(count)
    // A page that is too large for one response is cut from the rows that were just read. Its token goes on behind the last
    // file it keeps. The tokens of the other two lists name their page size, so those are read again.
    return dataQuery || input.projection ? result : { ...result, shorter: pageOf }
  }

  /** Readable scope is produced from the executed structured selectors, never by parsing
   * technical limitation strings. The durable limitation list remains unchanged beside it. */
  private documentScopeWarnings(input: DocumentWorkspaceReadInput): string[] {
    const status = statusOf(input.filters)
    const statuses: Record<string, string> = {
      ready: 'fertig', ingesting: 'wird eingelesen', processing: 'wird verarbeitet',
      failed: 'Verarbeitung fehlgeschlagen', uploading: 'wird hochgeladen', uploaded: 'hochgeladen',
    }
    const kinds: Record<string, string> = {
      document: 'Dokumente: PDF, Word, OpenDocument-Text, RTF, Text und Markdown',
      image: 'Bilder aller unterstützten Bildformate',
      spreadsheet: 'Tabellen: Excel, OpenDocument-Tabellen und CSV',
      web: 'Webdokumente: HTML und XHTML',
      presentation: 'Präsentationen: PowerPoint und OpenDocument-Präsentationen',
      pdf: 'ausschließlich PDF-Dateien',
    }
    const selections = (input.selectors ?? []).map(selector => {
      switch (selector.selector_type) {
        case 'filename_or_title': return `Dateiname oder Titel enthält „${selector.text}“`
        case 'text_contains': return `gespeicherter Text oder verfasster Artefakt-Quelltext enthält „${selector.text}“`
        case 'email_message': return 'Dateien mit Bezug zur ausgewählten E-Mail'
        case 'email_thread': return 'Dateien mit Bezug zum ausgewählten E-Mail-Verlauf'
        case 'contact': return selector.name ? `Dateien mit Bezug zum Kontakt „${selector.name}“`
          : selector.email_address ? `Dateien mit Bezug zum Kontakt ${selector.email_address}` : 'Dateien mit Bezug zum ausgewählten Kontakt'
        case 'company': return selector.name ? `Dateien mit Bezug zur Firma „${selector.name}“` : 'Dateien mit Bezug zur ausgewählten Firma'
      }
    })
    const localDate = (value: string | undefined) => {
      if (!value) return null
      const date = new Date(value)
      return Number.isFinite(date.getTime())
        ? new Intl.DateTimeFormat('de-AT', { timeZone: 'Europe/Vienna', dateStyle: 'medium', timeStyle: 'short' }).format(date)
        : 'nicht lesbare Zeitgrenze'
    }
    const from = localDate(input.dateRange?.from)
    const to = localDate(input.dateRange?.to)
    return [
      'Von der KI-Nutzung ausgenommene oder gelöschte Dateien sind nicht enthalten; aus Datenschutzgründen wird ihre Anzahl nicht genannt. Mailanhänge folgen den Leserechten der zugänglichen Postfächer.',
      'Eigenständige Folienbilder, Ordnerbäume und ältere Dateiversionen gehören nicht zu dieser Dateiliste; zugängliche Hauptdateien und ihre zugeordneten Fassungen bleiben unterscheidbar.',
      'Weitere Präsentationen aus derselben Aufnahme sind getrennte Herkunftsangaben: zugängliche fertige Hauptdateien mit derselben gespeicherten Aufnahmeidentität, keine zusätzlichen wörtlichen Suchtreffer. Zwischenfassungen bleiben enthalten. Das beweist weder eine direkte PPTX-Ableitung noch identische historische Audio-Bytes; ihre Inhalte müssen über die Dateigriffe gelesen werden.',
      'Wenn Kopienzahlen vorhanden sind, beruhen sie auf gleichen Dateibytes oder gleichem gespeichertem Text. Gleicher gespeicherter Text beweist keine Gleichheit der vollständigen Originaldateien; ohne solchen Nachweis gilt die Kopienidentität als ungeprüft.',
      status ? `Angewendeter Bearbeitungsstand: ${statuses[status] ?? 'ausgewählter Bearbeitungsstand'}.` : 'Alle Bearbeitungsstände außer gelöschten Dateien sind zugelassen.',
      ...(input.filters?.mine_only ? ['Die Auswahl ist auf deine eigenen Dateien beschränkt.'] : []),
      ...(input.filters?.mime_class ? [`Angewendeter Dateitypfilter: ${kinds[input.filters.mime_class] ?? 'ausgewählte Dateiart'}. Die Zuordnung erfolgt anhand des gespeicherten Dateiformats.`] : []),
      ...(selections.length ? [`Dateiauswahl: ${selections.join(' ODER ')}. Mehrere Auswahlkriterien bilden eine gemeinsame Treffermenge; sie müssen nicht alle zugleich zutreffen.`] : []),
      ...(from || to ? [`Zeitraum: ${from ? `ab ${from}` : 'ohne Untergrenze'} ${to ? `bis ${to}` : 'ohne Obergrenze'}. Bei E-Mail-Bezügen zählt das Empfangsdatum, ersatzweise das Sendedatum; sonst das Erstellungsdatum der Datei.`] : []),
    ]
  }

  /** Enrich only already-authorized current versions. Source text is read in memory, never
   * backfilled by list reads. Several exact revision bindings remain visible rather than picking
   * one by title or silently treating the newest revision as the file's only origin. */
  private async enrichArtifactRows(
    rows: AssetRow[],
    input: DocumentWorkspaceReadInput,
    executor: Kysely<Database> | Transaction<Database> = this.db,
    includeSourceContent = true,
    includeRelatedFiles = true,
    resolvedMailboxAccess?: PreparedObjectMailboxAccess
  ): Promise<void> {
    const versionIds = rows.flatMap(row => row.asset_version_id ? [row.asset_version_id] : [])
    for (const row of rows) row.extracted_page_counts = []
    if (!versionIds.length) return
    input.signal?.throwIfAborted()
    const pageCountsQuery = sql<{ asset_version_id: string; page_counts: number[] }>`
      SELECT attempt.asset_version_id,
        array_agg(DISTINCT attempt.page_count ORDER BY attempt.page_count) AS page_counts
      FROM public.asset_text_extraction_attempt attempt
      JOIN public.asset_versions version ON version.id = attempt.asset_version_id AND version.deleted_at IS NULL
      JOIN public.assets asset ON asset.id = version.asset_id AND asset.current_version = version.version_number
      WHERE attempt.tenant_id = ${input.tenantId}::uuid AND asset.tenant_id = ${input.tenantId}::uuid
        AND attempt.asset_version_id = ANY(${versionIds}::uuid[])
        AND attempt.asset_id = asset.id AND asset.deleted_at IS NULL
        AND asset.status <> 'deleted' AND asset.no_ai_usage = false
        AND attempt.status IN ('completed', 'completed_empty') AND attempt.page_count IS NOT NULL
      GROUP BY attempt.asset_version_id
    `
    const pageCounts = await executeReadOnlyDatabaseQuery(executor, pageCountsQuery.compile(executor))
    const countsByVersion = new Map(pageCounts.rows.map(row => [row.asset_version_id, row.page_counts]))
    for (const row of rows) row.extracted_page_counts = countsByVersion.get(row.asset_version_id ?? '') ?? []
    // Stored text already wins below. Do not transfer large source manifests for versions whose
    // text will never be used; keep exact metadata and every revision binding for all versions.
    const sourceVersionIds = includeSourceContent ? rows.flatMap(row =>
      row.asset_version_id && !row.content?.trim() ? [row.asset_version_id] : []) : []
    input.signal?.throwIfAborted()
    // Preserve the caller-owned read executor, including its snapshot or reserved connection.
    const bindings = await getWorkspaceArtifactVersionBindings(
      { tenantId: input.tenantId, trx: executor as Transaction<Database> },
      { userId: input.userId, versionIds, sourceVersionIds }
    )
    const byVersion = new Map<string, WorkspaceArtifactBoundRevision[]>()
    for (const binding of bindings.rows) {
      const existing = byVersion.get(binding.asset_version_id) ?? []
      existing.push(binding)
      byVersion.set(binding.asset_version_id, existing)
    }
    for (const row of rows) {
      const exact = byVersion.get(row.asset_version_id ?? '') ?? []
      if (!exact.length) continue
      const registryReasons=[...new Set(exact.flatMap(binding=>binding.test_marker_reason?[binding.test_marker_reason]:[]))]
      if (registryReasons.length) {row.is_test=true;row.test_marker_reason=registryReasons.join('; ')}
      row.artifact_bindings = exact.map(binding => ({
        revision_ref: binding.revision_ref, revision_number: binding.revision_number,
        title: binding.title, type: binding.type, format: binding.format,
        pdf_available: binding.pdf_available, slide_count: binding.slide_count,
        source_slide_count: binding.source_slide_count,
        origin_chat_title: binding.origin_chat_title, origin_chat_ref: binding.origin_chat_ref,
        creation_requests: binding.creation_requests,
        created_at: isoOf(binding.created_at),
      }))
      if (row.artifact_bindings.length === 1) row.artifact = row.artifact_bindings[0]
      if (!includeSourceContent || row.content?.trim()) continue
      const sources = exact.map(binding => ({ binding,
        text: extractArtifactSourceText(binding.type, binding.source_manifest, binding.title) }))
      const readable = sources.filter(source => source.text?.text.trim())
      if (!readable.length) continue
      const texts = [...new Set(readable.map(source => source.text!.text))]
      row.content = texts.length === 1 ? texts[0] : readable.map(source =>
        `Fassung ${source.binding.revision_number}:\n${source.text!.text}`).join('\n\n')
      row.content_source = 'artifact_revision.source_manifest'
      row.content_coverage_status = sources.every(source => source.text &&
        ['complete', 'complete_for_request'].includes(String(source.text.metadata.coverage_status)))
        ? 'complete_for_request' : 'partial'
      row.content_warnings = [...new Set(readable.flatMap(source => source.text!.warnings))]
      if (texts.length > 1) row.content_warnings.push('Diese Datei ist mehreren Fassungen mit unterschiedlichem Quelltext zugeordnet; die Inhalte sind nach Fassung getrennt.')
      if (readable.length < sources.length) row.content_warnings.push(
        `Für ${sources.length - readable.length} zugeordnete Fassung(en) ist hier kein lesbarer Quelltext vorhanden.`)
    }
    if (!includeRelatedFiles) return
    const recordingIds = [...new Set(bindings.rows.flatMap(binding => binding.creation_requests.flatMap(request => {
      const id = request.recording_asset_ref?.slice('asset:'.length)
      return request.recording_asset_ref?.startsWith('asset:') && id && UUID_PATTERN.test(id) ? [id] : []
    })))]
    if (!recordingIds.length) return
    input.signal?.throwIfAborted()
    const mailboxAccess = resolvedMailboxAccess ?? await this.mailboxAccess(input)
    // This is a provenance edge, not an expanded text predicate or a choice of the "short" deck.
    // All ready, current peer outputs are retained, including intermediate versions and formats.
    const peersQuery = sql<AssetRow & { recording_id: string }>`
      SELECT DISTINCT job.entity_id AS recording_id,
        a.id, a.title, a.original_filename, a.mime, a.size_bytes, a.status, a.owner_id,
        a.created_at, a.updated_at, version.id AS asset_version_id,
        EXISTS (SELECT 1 FROM public.asset_text text
          WHERE text.asset_version_id = version.id AND COALESCE(text.text_plain, '') <> '') AS extracted_text_available
      FROM public.ai_knowledge_job job
      JOIN public.artifact_instance instance ON instance.tenant_id = job.tenant_id
        AND instance.public_id = job.metadata_json #>> '{artifact,artifact_ref}'
      JOIN public.artifact_revision revision ON revision.tenant_id = instance.tenant_id
        AND revision.artifact_id = instance.id
        AND revision.id = CASE WHEN job.metadata_json #>> '{artifact,revision_ref}' ~*
          '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN (job.metadata_json #>> '{artifact,revision_ref}')::uuid ELSE NULL END
      JOIN public.artifact_output output ON output.tenant_id = revision.tenant_id
        AND output.revision_id = revision.id AND output.role = 'primary' AND output.state = 'ready'
      JOIN public.asset_versions version ON version.id = output.asset_version_id AND version.deleted_at IS NULL
      JOIN public.assets a ON a.id = version.asset_id AND a.current_version = version.version_number
      WHERE job.tenant_id = ${input.tenantId}::uuid AND job.user_id = ${input.userId}::uuid
        AND job.job_type = 'audio_presentation' AND job.entity_type = 'asset'
        AND job.entity_id = ANY(${recordingIds}::text[])
        AND COALESCE(job.metadata_json #>> '{input,source,kind}', 'audio') = 'audio'
        AND COALESCE(job.metadata_json #>> '{input,source,asset_id}', job.entity_id) = job.entity_id
        AND instance.owner_user_id = ${input.userId}::uuid AND instance.deleted_at IS NULL
        AND instance.artifact_type = 'presentation' AND a.owner_id = ${input.userId}::uuid
        AND a.status = 'ready' AND ${this.scopePredicate(input, mailboxAccess, false)}
      ORDER BY a.created_at, a.id, version.id
    `
    const peers = await executeReadOnlyDatabaseQuery(executor, peersQuery.compile(executor))
    const uniquePeers = new Map(peers.rows.map(peer => [peer.asset_version_id!, peer]))
    await this.enrichArtifactRows([...uniquePeers.values()], input, executor, false, false, mailboxAccess)
    for (const row of rows) {
      const ownRevisions = new Set((row.artifact_bindings ?? []).map(binding => binding.revision_ref))
      const ownRecordings = new Set((row.artifact_bindings ?? []).flatMap(binding =>
        binding.creation_requests.flatMap(request => request.recording_asset_ref ? [request.recording_asset_ref.slice('asset:'.length)] : [])))
      const related = peers.rows.filter(peer => ownRecordings.has(peer.recording_id))
        .map(peer => uniquePeers.get(peer.asset_version_id!)!)
        .filter(peer => !(peer.artifact_bindings ?? []).some(binding => ownRevisions.has(binding.revision_ref)))
      row.related_files = [...new Map(related.map(peer => [peer.asset_version_id!, {
        ...documentPreviewRecord(peer, { userId: input.userId, level: 'preview' }),
        relation_basis: 'same_recording_asset',
      }])).values()]
    }
  }

  /**
   * The acting user's mailbox access: a document ingested from an email attachment is read
   * only by the member whose active mailbox received its parent email. A missing or malformed actor
   * issues no statement and reads no mail attachment.
   */
  private mailboxAccess(input: DocumentWorkspaceReadInput): Promise<PreparedObjectMailboxAccess> {
    if (input.mailboxAccess) {
      if (input.mailboxAccess.tenantId !== input.tenantId || input.mailboxAccess.mailboxOwnerUserId !== input.userId) {
        throw new ReadAdapterRequestError('invalid_request', 'Document mailbox scope does not match the authenticated actor.')
      }
      return Promise.resolve(input.mailboxAccess)
    }
    return resolvePreparedObjectMailboxAccess(this.db, { use: 'reading',
      tenantId: input.tenantId,
      userId: input.userId,
    })
  }

  /** A number beside a page that is already read, with a time of its own. Without it the page goes out all the same. */
  private countBesidePage(query: RawBuilder<{ files: number }>): Promise<number | null> {
    return executeReadOnlyDatabaseTransaction(this.db, async trx => {
      await sql`SELECT set_config('statement_timeout', ${String(BESIDE_PAGE_MS)}, true)`.execute(trx)
      return (await query.execute(trx)).rows[0]!.files
    }, 'read committed').catch(() => null)
  }

  /**
   * Tenant, the two exclusion gates, the mailbox scope, and the caller's non-status filters.
   *
   * One function, used by the page query AND by the status count, so the disclosed non-ready number
   * is a count over the same population the read covered rather than over the whole tenant --
   * another member's mail attachments are neither listed nor counted.
   */
  private scopePredicate(
    input: DocumentWorkspaceReadInput,
    mailboxAccess: PreparedObjectMailboxAccess,
    applySelectors = true,
    authorizeMail = true
  ): RawBuilder<unknown> {
    const filters = input.filters ?? {}
    let where = sql`a.tenant_id = ${input.tenantId}::uuid
      AND a.deleted_at IS NULL
      AND a.status <> 'deleted'
      AND a.no_ai_usage = FALSE
      AND (a.work_capture_id IS NULL OR a.owner_id = ${input.userId}::uuid)
      AND ${artifactRenderBackingExclusionPredicate('a.id', input.userId)}
      AND ${chatFileAccessPredicate('a', input.tenantId, input.userId)}
      AND ${authorizeMail ? mailAttachmentAssetAccessPredicate({ tenantId: 'a.tenant_id', assetId: 'a.id' }, mailboxAccess) : sql`true`}
      AND ${applySelectors ? documentSelectorPredicate(input, mailboxAccess) : sql`true`}`
    if (filters.mine_only === true) where = sql`${where} AND a.owner_id = ${input.userId}::uuid`
    if (filters.mime_class) {
      const rule = MIME_CLASSES[filters.mime_class]
      if (!rule) {
        throw new ReadAdapterRequestError(
          'invalid_request',
          `workspace_read document document_filters.mime_class must be one of: ${Object.keys(MIME_CLASSES).join(', ')}.`
        )
      }
      const clauses: Array<RawBuilder<unknown>> = []
      if (rule.exact.length > 0) {
        clauses.push(
          sql`lower(a.mime) = ANY(${sql`ARRAY[${sql.join(rule.exact.map((mime) => sql`${mime}`))}]::text[]`})`
        )
      }
      for (const prefix of rule.prefixes) {
        clauses.push(sql`lower(a.mime) LIKE ${`${prefix}%`}`)
      }
      where = sql`${where} AND (${sql.join(clauses, sql` OR `)})`
    }
    return where
  }

  /** Unconditional, because they are statements about the shape rather than about one result. */
  private shapeLimitations(): string[] {
    return [
      'Document lists support exact email/thread, participating contact/company and filename/title selectors before pagination. Multiple selectors form a union. date_range intersects each selector: relationship selectors use parent-mail received_at (fallback sent_at), other reads use asset created_at. Contact/company names cover every matching entity; no identity is silently chosen. text_contains searches a literal case-insensitive substring across every stored current-version extraction before pagination; it never searches old versions.',
      'Documents whose owner excluded them from AI usage are omitted from every document read, and their number is deliberately not reported.',
      'Copies are grouped by current-version binary checksum when available, otherwise by stored extracted-text identity. Identical stored text does not establish equality of original file bytes or complete extraction. copies.count counts all currently readable non-deleted copies, including other names and statuses; each physical document retains its own ref and pagination position.',
      'Folder trees, document versions and derivatives are not enumerable through this surface.',
      "A document ingested from an email attachment is private to the member whose mailbox received it: only that member's reads include it, marked visibility private_mail_attachment, and other members' attachments are neither listed nor counted.",
    ]
  }
}
