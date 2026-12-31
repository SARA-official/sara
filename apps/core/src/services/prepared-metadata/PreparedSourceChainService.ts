import { createHash } from 'node:crypto'
import { sql, type Kysely, type RawBuilder, type Selectable } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import type { PreparedObjectMetadataJob } from './PreparedMetadataDeterministicService'
import { mailboxReadAccountPredicate } from '../MailboxReadAccess'

export const PREPARED_SOURCE_CHAIN_VERSION = 'prepared-source-chain.v1'
export const PREPARED_VISUAL_EVIDENCE_RENDER_PROFILE = 'visual-evidence.page.v1'

const MAX_ATTACHMENTS_PER_TRACE = 50
const MAX_ASSET_VERSIONS_PER_TRACE = 20
const MAX_MIRROR_CANDIDATES = 12
export const MAX_SELECTED_VISUAL_PAGE_NUMBER = 10_000

export const SOURCE_CHAIN_INCLUDE_OPTIONS = [
  'message',
  'mirrored_sources',
  'attachments',
  'asset',
  'asset_versions',
  'storage_object',
  'source_file_metadata',
  'extracted_text_state',
  'visual_pages',
] as const

export type SourceChainInclude = (typeof SOURCE_CHAIN_INCLUDE_OPTIONS)[number]

export type SourceChainTraceStatus = 'active' | 'blocked_by_policy' | 'unavailable'

export type SourceChainCompleteness =
  | 'complete'
  | 'partial'
  | 'metadata_only'
  | 'visual_pending'
  | 'unavailable'

export type SourceChainEdgeConfidenceKind = 'deterministic' | 'probabilistic' | 'derived_status'

export type SourceChainEdgeStatus = 'active' | 'partial' | 'blocked_by_policy'

export type VisualEvidencePageStatus =
  | 'available'
  | 'queued'
  | 'failed'
  | 'not_applicable'
  | 'unavailable'
  | 'blocked_by_policy'

export interface PreparedSourceChainEdge {
  edge_key: string
  from_ref: string
  to_ref: string
  edge_type: string
  resolution_method: string
  confidence_kind: SourceChainEdgeConfidenceKind
  confidence_score: number | null
  status: SourceChainEdgeStatus
  evidence: Record<string, unknown>
  coverage: Record<string, unknown>
}

export interface PreparedVisualEvidencePage {
  ref: string
  asset_id: string
  asset_version_id: string
  page_number: number
  render_profile_version: string
  status: VisualEvidencePageStatus
  derivative_ref: string | null
  reason_code: string | null
  metadata: Record<string, unknown>
  source_hash: string
}

export interface PreparedSourceChainSourceSnapshot {
  source_ref: string
  source_hash: string
  source_version: string
}

export interface PreparedSourceChainTrace {
  schema: 'sara.prepared-source-chain.v1'
  start_ref: string
  root_ref: string
  status: SourceChainTraceStatus
  completeness: SourceChainCompleteness
  policy: {
    raw_source_inspected: boolean
    raw_headers_inspected?: boolean
    raw_headers_exposed?: false
    binary_accessed: false
    no_ai_usage_respected: true
  }
  materialization: {
    status: 'current' | 'stale_or_unmaterialized' | 'not_available'
    schema_ready: boolean
    prepared_chain_ref?: string | null
    source_snapshot?: {
      prepared_source_hash: string
      prepared_chain_version: string
      root_source_hash: string
      root_source_version: number
    } | null
  }
  source_snapshots: PreparedSourceChainSourceSnapshot[]
  edges: PreparedSourceChainEdge[]
  visual_pages: PreparedVisualEvidencePage[]
  coverage: Record<string, unknown>
  limitations: string[]
}

export interface PreparedSourceChainCoverageSnapshot {
  schema: 'sara.source-chain.coverage.v1'
  available: boolean
  measurement_status: 'measured' | 'undetermined'
  prepared_chain_count: number | null
  deterministic_edge_count: number | null
  probabilistic_edge_count: number | null
  visual_page_available_count: number | null
  visual_page_pending_count: number | null
  unavailable_reason: string | null
}

interface ParsedSourceRef {
  kind: 'object_ref' | 'email_message' | 'email_attachment' | 'asset' | 'asset_version'
  id: string
}

interface SourceChainRoot {
  root_ref: string
  no_ai_usage: boolean
  object_ref: Pick<
    Selectable<Database['object_ref']>,
    | 'id'
    | 'object_type'
    | 'object_id'
    | 'source_hash'
    | 'source_version'
    | 'no_ai_usage'
    | 'updated_at'
  > | null
  message_id: string | null
  attachment_id: string | null
  asset_id: string | null
  asset_version_id: string | null
}

interface ChainBundle {
  root: SourceChainRoot
  status: SourceChainTraceStatus
  completeness: SourceChainCompleteness
  source_hash: string
  edges: PreparedSourceChainEdge[]
  visual_pages: PreparedVisualEvidencePage[]
  coverage: Record<string, unknown>
  limitations: string[]
}

interface MirrorMessageMetadata {
  id: string
  internet_message_id: string | null
  message_id_header: string | null
  subject_normalized: string | null
  from_email_norm: string | null
  to_emails_norm: unknown
  cc_emails_norm: unknown
  body_hash: string | null
  direction: 'inbound' | 'outbound' | null
  sent_at: Date | null
  received_at: Date | null
  ingested_at: Date
  updated_at: Date
}

interface MirrorAttachmentContext {
  starting_message_ref: string
  mirror_ref: string
  confidence_kind: 'deterministic' | 'probabilistic'
  resolution_method: string
}

/**
 * Whose mail a chain may read. A mailbox belongs to one workspace user (`integration_account.
 * user_id`), and every `email_message` / `email_attachment` row carries the user it was ingested
 * for, so a trace for an acting user reads only that user's own active mailboxes: its root, its
 * attachments and its mirror candidates. `system` is the unscoped materialization job, whose chain
 * is persisted but never returned to a caller. `none` is a run without an acting user: it reads no
 * mail at all.
 */
type SourceChainMailScope =
  | { kind: 'system' }
  | { kind: 'owner'; userId: string; accountIds: readonly string[] }
  | { kind: 'none' }

export type SourceChainMailboxScopeRefusal = 'no_acting_user' | 'no_active_mailbox'

/** A trace that would have to read mail it has no mailbox for. Nothing from the mail was read. */
export class SourceChainMailboxScopeError extends Error {
  readonly name = 'SourceChainMailboxScopeError'

  constructor(readonly reason: SourceChainMailboxScopeRefusal) {
    super(
      reason === 'no_acting_user'
        ? 'Source-chain tracing reads email only for the acting workspace user, and this run has none; no email was read.'
        : 'The acting user has no active connected mailbox in this workspace, so no email was read. This is not evidence that the source does not exist.'
    )
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Whether a start ref names mail directly, so it cannot be traced without an acting user. */
export function sourceChainStartRefReadsMail(startRef: string): boolean {
  const kind = parseSourceRef(startRef)?.kind
  return kind === 'email_message' || kind === 'email_attachment'
}

function mailReadable(scope: SourceChainMailScope): boolean {
  return scope.kind === 'system' || (scope.kind === 'owner' && scope.accountIds.length > 0)
}

function mailRefusal(scope: SourceChainMailScope): SourceChainMailboxScopeError {
  return new SourceChainMailboxScopeError(
    scope.kind === 'owner' ? 'no_active_mailbox' : 'no_acting_user'
  )
}

function uuidArray(values: readonly string[]) {
  return sql`ARRAY[${sql.join(values.map((value) => sql`${value}`))}]::uuid[]`
}

/**
 * The owner predicate for a mail row (`email_message` or `email_attachment`) under `alias`. Refuses
 * a scope that covers no mailbox: an empty account set must never widen into a tenant-wide read.
 */
function mailOwnerPredicate(scope: SourceChainMailScope, alias: string) {
  if (scope.kind === 'system') return sql<boolean>`TRUE`
  if (scope.kind !== 'owner' || scope.accountIds.length === 0) throw mailRefusal(scope)
  return sql<boolean>`(${sql.ref(`${alias}.user_id`)} = ${scope.userId}::uuid AND ${sql.ref(
    `${alias}.source_account_id`
  )} = ANY(${uuidArray(scope.accountIds)}))`
}

const MAIL_ASSET_SOURCE_PARENT_TYPES = ['email_message', 'email_attachment'] as const

/**
 * True when `assetId` is a mail attachment by either server-owned provenance record: an
 * `email_attachment` row of the tenant links it, or an `asset_sources` row names an email parent.
 * Both arms are correlated per asset (never a tenant-wide list), and EXISTS is never NULL.
 */
function mailAttachmentAssetPredicate(assetId: RawBuilder<unknown>, tenantId: string) {
  return sql<boolean>`(EXISTS (
    SELECT 1
    FROM public.email_attachment mail_attachment
    WHERE mail_attachment.tenant_id = ${tenantId}::uuid
      AND mail_attachment.asset_id = ${assetId}
  ) OR EXISTS (
    SELECT 1
    FROM public.asset_sources mail_asset_source
    WHERE mail_asset_source.asset_id = ${assetId}
      AND mail_asset_source.source_parent_type IN (${sql.join(
        MAIL_ASSET_SOURCE_PARENT_TYPES.map((type) => sql.lit(type))
      )})
  ))`
}

/**
 * True when a parent email of `assetId`, reached through any provenance link, lies in `owner`'s own
 * active mailboxes. Correlated per asset; the parent email is reached by its primary key.
 */
function ownedMailAttachmentAssetPredicate(
  assetId: RawBuilder<unknown>,
  tenantId: string,
  owner: string,
  ownedAccountIds: readonly string[]
) {
  const ownedMessage = sql`owned_message.tenant_id = ${tenantId}::uuid
        AND owned_message.user_id = ${owner}::uuid
        AND owned_message.source_account_id = ANY(${uuidArray(ownedAccountIds)})`
  return sql<boolean>`(EXISTS (
    SELECT 1
    FROM public.email_attachment owned_attachment
    JOIN public.email_message owned_message ON owned_message.id = owned_attachment.email_message_id
    WHERE owned_attachment.tenant_id = ${tenantId}::uuid
      AND owned_attachment.asset_id = ${assetId}
      AND ${ownedMessage}
  ) OR EXISTS (
    SELECT 1
    FROM public.asset_sources owned_source
    JOIN public.email_message owned_message ON owned_message.id = owned_source.source_parent_id
    WHERE owned_source.asset_id = ${assetId}
      AND owned_source.source_parent_type = 'email_message'
      AND ${ownedMessage}
  ) OR EXISTS (
    SELECT 1
    FROM public.asset_sources owned_source
    JOIN public.email_attachment parent_attachment ON parent_attachment.id = owned_source.source_parent_id
    JOIN public.email_message owned_message ON owned_message.id = parent_attachment.email_message_id
    WHERE owned_source.asset_id = ${assetId}
      AND owned_source.source_parent_type = 'email_attachment'
      AND parent_attachment.tenant_id = ${tenantId}::uuid
      AND ${ownedMessage}
  ))`
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? {})}::jsonb`
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function normalizedText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized || null
}

function normalizedEmailArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(
    new Set(
      value
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean)
    )
  ).sort()
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function hash(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex')
}

function sourceRef(
  kind:
    | ParsedSourceRef['kind']
    | 'storage_file'
    | 'asset_derivative'
    | 'visual_evidence_page'
    | 'prepared_source_chain',
  id: string
) {
  return `${kind}:${id}`
}

function safeDate(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function messageTimestamp(value: MirrorMessageMetadata): Date | null {
  return value.received_at ?? value.sent_at ?? value.ingested_at ?? null
}

function parseSourceRef(value: string): ParsedSourceRef | null {
  const separator = value.indexOf(':')
  if (separator <= 0 || separator === value.length - 1) return null
  const kind = value.slice(0, separator)
  const id = value.slice(separator + 1).trim()
  if (!id) return null
  if (
    kind !== 'object_ref' &&
    kind !== 'email_message' &&
    kind !== 'email_attachment' &&
    kind !== 'asset' &&
    kind !== 'asset_version'
  ) {
    return null
  }
  return { kind, id }
}

function sameSet(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function evidencePageRef(assetVersionId: string, pageNumber: number): string {
  return sourceRef('visual_evidence_page', `${assetVersionId}:${pageNumber}`)
}

function visualPageDerivativeVariant(pageNumber: number): string {
  return pageNumber === 1 ? 'pdf_first_page_preview' : `pdf_page_${pageNumber}_preview`
}

export function selectedVisualPageJobPayload(assetVersionId: string, pageNumber: number) {
  return {
    requested_by: 'prepared_source_chain',
    requested_page: pageNumber,
    requested_asset_version_id: assetVersionId,
    render_profile_version: PREPARED_VISUAL_EVIDENCE_RENDER_PROFILE,
    selected_visual_review: true,
  }
}

function edgeKey(
  input: Pick<PreparedSourceChainEdge, 'from_ref' | 'to_ref' | 'edge_type' | 'resolution_method'>
) {
  return hash(input).slice(0, 32)
}

function makeEdge(input: Omit<PreparedSourceChainEdge, 'edge_key'>): PreparedSourceChainEdge {
  return { edge_key: edgeKey(input), ...input }
}

function includeRequested(
  include: readonly SourceChainInclude[],
  candidate: SourceChainInclude
): boolean {
  return include.includes(candidate)
}

export function deriveMirroredMessageEdges(input: {
  source: MirrorMessageMetadata
  candidates: MirrorMessageMetadata[]
}): PreparedSourceChainEdge[] {
  const sourceTimestamp = messageTimestamp(input.source)?.getTime() ?? null
  const sourceRecipients = normalizedEmailArray(input.source.to_emails_norm).concat(
    normalizedEmailArray(input.source.cc_emails_norm)
  )

  return input.candidates
    .filter((candidate) => candidate.id !== input.source.id)
    .flatMap((candidate) => {
      const exactInternetMessageId =
        Boolean(input.source.internet_message_id) &&
        input.source.internet_message_id === candidate.internet_message_id
      const exactMessageHeader =
        Boolean(input.source.message_id_header) &&
        input.source.message_id_header === candidate.message_id_header
      if (exactInternetMessageId || exactMessageHeader) {
        return [
          makeEdge({
            from_ref: sourceRef('email_message', input.source.id),
            to_ref: sourceRef('email_message', candidate.id),
            edge_type: 'mirrored_message',
            resolution_method: exactInternetMessageId
              ? 'exact_internet_message_id'
              : 'exact_message_id_header',
            confidence_kind: 'deterministic',
            confidence_score: 1,
            status: 'active',
            evidence: {
              exact_internet_message_id: exactInternetMessageId,
              exact_message_id_header: exactMessageHeader,
            },
            coverage: { raw_body_inspected: false },
          }),
        ]
      }

      const candidateTimestamp = messageTimestamp(candidate)?.getTime() ?? null
      const timestampDelta =
        sourceTimestamp != null && candidateTimestamp != null
          ? Math.abs(sourceTimestamp - candidateTimestamp)
          : null
      const candidateRecipients = normalizedEmailArray(candidate.to_emails_norm).concat(
        normalizedEmailArray(candidate.cc_emails_norm)
      )
      const sameEnvelope =
        input.source.direction === candidate.direction &&
        input.source.subject_normalized === candidate.subject_normalized &&
        input.source.from_email_norm === candidate.from_email_norm
      const sameBodyHash =
        Boolean(input.source.body_hash) && input.source.body_hash === candidate.body_hash
      const sameRecipients = sameSet(sourceRecipients.sort(), candidateRecipients.sort())

      if (
        sameEnvelope &&
        (sameBodyHash || sameRecipients) &&
        timestampDelta != null &&
        timestampDelta <= 5 * 60 * 1000
      ) {
        return [
          makeEdge({
            from_ref: sourceRef('email_message', input.source.id),
            to_ref: sourceRef('email_message', candidate.id),
            edge_type: 'mirrored_message_candidate',
            resolution_method: 'heuristic_metadata_match',
            confidence_kind: 'probabilistic',
            confidence_score: sameBodyHash && sameRecipients ? 0.86 : 0.68,
            status: 'partial',
            evidence: {
              same_subject_normalized: true,
              same_sender: true,
              same_direction: true,
              same_body_hash: sameBodyHash,
              same_recipient_set: sameRecipients,
              timestamp_delta_ms: timestampDelta,
            },
            coverage: {
              raw_body_inspected: false,
              attachment_claim_allowed: false,
              requires_confirmation_before_attachment_attribution: true,
            },
          }),
        ]
      }

      return []
    })
}

export function deriveVisualEvidencePage(input: {
  asset_id: string
  asset_version_id: string
  page_number?: number
  mime: string | null
  source_hash: string
  derivative: {
    id: string
    variant: string
    mime: string | null
    status: string
    metadata: unknown
  } | null
  processing_job: { status: string; attempts: number; max_attempts: number } | null
}): PreparedVisualEvidencePage {
  const pageNumber = input.page_number ?? 1
  const base = {
    ref: evidencePageRef(input.asset_version_id, pageNumber),
    asset_id: input.asset_id,
    asset_version_id: input.asset_version_id,
    page_number: pageNumber,
    render_profile_version: PREPARED_VISUAL_EVIDENCE_RENDER_PROFILE,
    source_hash: input.source_hash,
  }
  const mime = normalizedText(input.mime)?.toLowerCase() ?? null
  if (mime !== 'application/pdf') {
    return {
      ...base,
      status: 'not_applicable',
      derivative_ref: null,
      reason_code: 'non_pdf_visual_page_not_defined',
      metadata: {
        mime,
        readiness_only: true,
        visual_inspection_performed: false,
        visual_claim_allowed: false,
        signature_claim_allowed: false,
      },
    }
  }

  const derivativeMetadata = asRecord(input.derivative?.metadata)
  const derivativeMode = normalizedText(derivativeMetadata.mode)
  const derivativeIsVisual =
    input.derivative?.status === 'ready' &&
    input.derivative.mime?.startsWith('image/') === true &&
    derivativeMode !== 'passthrough_copy' &&
    derivativeMode !== 'placeholder'
  if (derivativeIsVisual && input.derivative) {
    return {
      ...base,
      status: 'available',
      derivative_ref: sourceRef('asset_derivative', input.derivative.id),
      reason_code: null,
      metadata: {
        derivative_variant: input.derivative.variant,
        derivative_mode: derivativeMode,
        readiness_only: true,
        visual_inspection_performed: false,
        visual_claim_allowed: false,
        signature_claim_allowed: false,
      },
    }
  }

  if (input.derivative?.status === 'ready') {
    return {
      ...base,
      status: 'unavailable',
      derivative_ref: sourceRef('asset_derivative', input.derivative.id),
      reason_code: 'derivative_is_not_a_verified_visual_render',
      metadata: {
        derivative_variant: input.derivative.variant,
        derivative_mode: derivativeMode,
        readiness_only: true,
        visual_inspection_performed: false,
        visual_claim_allowed: false,
        signature_claim_allowed: false,
      },
    }
  }

  if (input.processing_job?.status === 'pending' || input.processing_job?.status === 'running') {
    return {
      ...base,
      status: 'queued',
      derivative_ref: null,
      reason_code: 'visual_preview_processing_pending',
      metadata: {
        processing_status: input.processing_job.status,
        attempts: input.processing_job.attempts,
        max_attempts: input.processing_job.max_attempts,
        readiness_only: true,
        visual_inspection_performed: false,
        visual_claim_allowed: false,
        signature_claim_allowed: false,
      },
    }
  }

  if (input.processing_job?.status === 'failed' || input.processing_job?.status === 'dead_letter') {
    return {
      ...base,
      status: 'failed',
      derivative_ref: null,
      reason_code: 'visual_preview_processing_failed',
      metadata: {
        processing_status: input.processing_job.status,
        attempts: input.processing_job.attempts,
        max_attempts: input.processing_job.max_attempts,
        readiness_only: true,
        visual_inspection_performed: false,
        visual_claim_allowed: false,
        signature_claim_allowed: false,
      },
    }
  }

  return {
    ...base,
    status: 'unavailable',
    derivative_ref: null,
    reason_code: 'visual_preview_not_requested',
    metadata: {
      readiness_only: true,
      visual_inspection_performed: false,
      visual_claim_allowed: false,
      signature_claim_allowed: false,
    },
  }
}

export class PreparedSourceChainService {
  private schemaReadyPromise: Promise<boolean> | null = null

  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async isSchemaReady(): Promise<boolean> {
    if (!this.schemaReadyPromise) {
      this.schemaReadyPromise = sql<{ ready: boolean }>`
        SELECT
          to_regclass('public.prepared_source_chain') IS NOT NULL
          AND to_regclass('public.prepared_source_chain_edge') IS NOT NULL
          AND to_regclass('public.prepared_visual_evidence_page') IS NOT NULL AS ready
      `
        .execute(this.db)
        .then((result) => Boolean(result.rows[0]?.ready))
        .catch(() => false)
    }
    return this.schemaReadyPromise
  }

  async getCoverageSnapshot(tenantId: string): Promise<PreparedSourceChainCoverageSnapshot> {
    if (!(await this.isSchemaReady())) {
      return {
        schema: 'sara.source-chain.coverage.v1',
        available: false,
        measurement_status: 'undetermined',
        prepared_chain_count: null,
        deterministic_edge_count: null,
        probabilistic_edge_count: null,
        visual_page_available_count: null,
        visual_page_pending_count: null,
        unavailable_reason: 'The prepared source-chain schema is not available yet.',
      }
    }

    const [chains, edges, pages] = await Promise.all([
      this.db
        .selectFrom('prepared_source_chain')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'active')
        .executeTakeFirst(),
      this.db
        .selectFrom('prepared_source_chain_edge')
        .select(({ fn }) => [
          fn
            .count<string>('id')
            .filterWhere('confidence_kind', '=', 'deterministic')
            .as('deterministic'),
          fn
            .count<string>('id')
            .filterWhere('confidence_kind', '=', 'probabilistic')
            .as('probabilistic'),
        ])
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst(),
      this.db
        .selectFrom('prepared_visual_evidence_page')
        .select(({ fn }) => [
          fn.count<string>('id').filterWhere('status', '=', 'available').as('available'),
          fn.count<string>('id').filterWhere('status', '=', 'queued').as('queued'),
        ])
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst(),
    ])

    return {
      schema: 'sara.source-chain.coverage.v1',
      available: true,
      measurement_status: 'measured',
      prepared_chain_count: Number(chains?.count ?? 0),
      deterministic_edge_count: Number(edges?.deterministic ?? 0),
      probabilistic_edge_count: Number(edges?.probabilistic ?? 0),
      visual_page_available_count: Number(pages?.available ?? 0),
      visual_page_pending_count: Number(pages?.queued ?? 0),
      unavailable_reason: null,
    }
  }

  /**
   * Traces one exact source for the acting user. `userId` is the server-derived principal; null
   * means the run has none, which reads no mail. A mail ref outside the user's own mailboxes answers
   * null exactly like a missing one; a mail root the user has no mailbox for throws
   * `SourceChainMailboxScopeError` instead of reading anything.
   */
  async trace(input: {
    tenantId: string
    userId: string | null
    startRef: string
    include?: readonly SourceChainInclude[]
  }): Promise<PreparedSourceChainTrace | null> {
    const parsed = parseSourceRef(input.startRef)
    if (!parsed) return null
    if (input.userId !== null && !UUID_PATTERN.test(input.userId.trim())) {
      throw new SourceChainMailboxScopeError('no_acting_user')
    }
    if (input.userId === null && sourceChainStartRefReadsMail(input.startRef)) {
      throw new SourceChainMailboxScopeError('no_acting_user')
    }
    const scope = await this.resolveMailScope(input.tenantId, input.userId)
    if (sourceChainStartRefReadsMail(input.startRef) && !mailReadable(scope)) {
      throw mailRefusal(scope)
    }
    const bundle = await this.buildBundle(input.tenantId, parsed, scope)
    if (!bundle) return null
    const schemaReady = await this.isSchemaReady()
    const current =
      schemaReady && bundle.status === 'active' && bundle.root.object_ref
        ? await this.db
            .selectFrom('prepared_source_chain')
            .select(['id', 'source_hash', 'chain_version', 'status'])
            .where('tenant_id', '=', input.tenantId)
            .where('object_ref_id', '=', bundle.root.object_ref.id)
            .where('chain_version', '=', PREPARED_SOURCE_CHAIN_VERSION)
            .executeTakeFirst()
        : null
    const currentMaterialization =
      schemaReady && current?.source_hash === bundle.source_hash && current.status === 'active'
        ? current
        : null
    const include = input.include?.length ? input.include : SOURCE_CHAIN_INCLUDE_OPTIONS
    const edges = bundle.edges.filter((edge) => this.edgeIncluded(edge, include))
    const visualPages = includeRequested(include, 'visual_pages') ? bundle.visual_pages : []
    const sourceRefs = new Set<string>([input.startRef, bundle.root.root_ref])
    for (const edge of edges) {
      sourceRefs.add(edge.from_ref)
      sourceRefs.add(edge.to_ref)
    }
    for (const page of visualPages) sourceRefs.add(page.ref)
    const sourceSnapshots = [...sourceRefs].sort().map((sourceRefValue) => ({
      source_ref: sourceRefValue,
      source_hash: hash({
        prepared_source_hash: bundle.source_hash,
        source_ref: sourceRefValue,
      }),
      source_version: `${PREPARED_SOURCE_CHAIN_VERSION}:${bundle.root.object_ref?.source_version ?? 0}`,
    }))

    return {
      schema: 'sara.prepared-source-chain.v1',
      start_ref: input.startRef,
      root_ref: bundle.root.root_ref,
      status: bundle.status,
      completeness: bundle.completeness,
      policy: {
        raw_source_inspected: bundle.coverage.raw_source_inspected === true,
        raw_headers_inspected: bundle.coverage.raw_headers_inspected === true,
        raw_headers_exposed: false,
        binary_accessed: false,
        no_ai_usage_respected: true,
      },
      materialization: {
        status: currentMaterialization
          ? 'current'
          : schemaReady && bundle.status === 'active' && bundle.root.object_ref
            ? 'stale_or_unmaterialized'
            : 'not_available',
        schema_ready: schemaReady,
        prepared_chain_ref: currentMaterialization
          ? sourceRef('prepared_source_chain', currentMaterialization.id)
          : null,
        source_snapshot: currentMaterialization
          ? {
              prepared_source_hash: currentMaterialization.source_hash,
              prepared_chain_version: currentMaterialization.chain_version,
              root_source_hash: bundle.root.object_ref!.source_hash,
              root_source_version: bundle.root.object_ref!.source_version,
            }
          : null,
      },
      source_snapshots: sourceSnapshots,
      edges,
      visual_pages: visualPages,
      coverage: bundle.coverage,
      limitations: bundle.limitations,
    }
  }

  private async resolveMailScope(
    tenantId: string,
    userId: string | null
  ): Promise<SourceChainMailScope> {
    if (userId === null) return { kind: 'none' }
    const actor = userId.trim().toLowerCase()
    const rows = await this.db
      .selectFrom('integration_account')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', actor)
      .where(mailboxReadAccountPredicate('integration_account', actor, false))
      .orderBy('id')
      .execute()
    return {
      kind: 'owner',
      userId: actor,
      accountIds: [...new Set(rows.map((row) => String(row.id).toLowerCase()))],
    }
  }

  async materializeForPreparedObject(
    job: PreparedObjectMetadataJob
  ): Promise<{ materialized: boolean; edge_count: number; reason?: string }> {
    if (!(await this.isSchemaReady())) {
      return { materialized: false, edge_count: 0, reason: 'schema_unavailable' }
    }
    // The materialized chain is an internal cache keyed by object and never returned to a caller,
    // so it is built unscoped; every trace rebuilds its own chain under the acting user.
    const bundle = await this.buildBundle(
      job.tenant_id,
      { kind: 'object_ref', id: job.object_ref_id },
      { kind: 'system' }
    )
    if (!bundle?.root.object_ref || bundle.root.object_ref.id !== job.object_ref_id) {
      return { materialized: false, edge_count: 0, reason: 'object_ref_not_found' }
    }

    await this.persistBundle(job.tenant_id, bundle)
    return {
      materialized: bundle.status !== 'unavailable',
      edge_count: bundle.edges.length,
      ...(bundle.status !== 'active' ? { reason: bundle.status } : {}),
    }
  }

  /**
   * This creates only one explicit PDF page-preview job for a requested source.
   * It is intentionally not exposed as an agent mutation: CoreEngine or a
   * future WorkPlanner must supply policy/approval before invoking it.
   */
  async requestSelectedVisualPage(input: {
    tenantId: string
    assetId: string
    assetVersionId: string
    pageNumber: number
  }): Promise<PreparedVisualEvidencePage | null> {
    if (
      !Number.isInteger(input.pageNumber) ||
      input.pageNumber < 1 ||
      input.pageNumber > MAX_SELECTED_VISUAL_PAGE_NUMBER
    ) {
      return null
    }
    const asset = await this.db
      .selectFrom('assets')
      .where('assets.work_capture_id', 'is', null)
      .innerJoin('asset_versions', 'asset_versions.asset_id', 'assets.id')
      .select([
        'assets.id as asset_id',
        'assets.no_ai_usage as no_ai_usage',
        'asset_versions.id as asset_version_id',
        'asset_versions.mime as mime',
        'asset_versions.updated_at as version_updated_at',
      ])
      .where('assets.tenant_id', '=', input.tenantId)
      .where('assets.id', '=', input.assetId)
      .where('asset_versions.id', '=', input.assetVersionId)
      .where('assets.deleted_at', 'is', null)
      .where('asset_versions.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!asset || asset.no_ai_usage) return null
    if (asset.mime !== 'application/pdf') return null

    const existing = await this.db
      .selectFrom('asset_processing_jobs')
      .select(['id', 'status', 'attempts', 'max_attempts'])
      .where('tenant_id', '=', input.tenantId)
      .where('asset_id', '=', input.assetId)
      .where('asset_version_id', '=', input.assetVersionId)
      .where('job_type', '=', 'pdf_preview')
      .where('status', 'in', ['pending', 'running'])
      .where(
        sql<boolean>`COALESCE(payload ->> 'requested_page', '1') = ${String(input.pageNumber)}`
      )
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    if (!existing) {
      await this.db
        .insertInto('asset_processing_jobs')
        .values({
          tenant_id: input.tenantId,
          asset_id: input.assetId,
          asset_version_id: input.assetVersionId,
          job_type: 'pdf_preview',
          status: 'pending',
          priority: 20,
          attempts: 0,
          max_attempts: 3,
          not_before: new Date(),
          payload: jsonb(selectedVisualPageJobPayload(input.assetVersionId, input.pageNumber)),
        } as any)
        .execute()
    }

    const preview = await this.loadVisualEvidencePage({
      tenantId: input.tenantId,
      assetId: input.assetId,
      assetVersionId: input.assetVersionId,
      pageNumber: input.pageNumber,
      mime: asset.mime,
      sourceHash: hash({ asset, requested_page: input.pageNumber }),
    })
    await this.persistVisualPage(input.tenantId, preview)
    return preview
  }

  private async persistBundle(tenantId: string, bundle: ChainBundle): Promise<void> {
    const objectRef = bundle.root.object_ref
    if (!objectRef) return

    await this.db.transaction().execute(async (trx) => {
      const chain = await trx
        .insertInto('prepared_source_chain')
        .values({
          tenant_id: tenantId,
          object_ref_id: objectRef.id,
          chain_version: PREPARED_SOURCE_CHAIN_VERSION,
          source_hash: bundle.source_hash,
          status: bundle.status,
          completeness: bundle.completeness,
          root_ref: bundle.root.root_ref,
          coverage_json: jsonb(bundle.coverage),
          limitations_json: jsonb(bundle.limitations),
          prepared_at: new Date(),
          invalidated_at: bundle.status === 'active' ? null : new Date(),
        } as any)
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'object_ref_id', 'chain_version']).doUpdateSet({
            source_hash: bundle.source_hash,
            status: bundle.status,
            completeness: bundle.completeness,
            root_ref: bundle.root.root_ref,
            coverage_json: jsonb(bundle.coverage),
            limitations_json: jsonb(bundle.limitations),
            prepared_at: new Date(),
            invalidated_at: bundle.status === 'active' ? null : new Date(),
            updated_at: new Date(),
          })
        )
        .returning('id')
        .executeTakeFirstOrThrow()

      await trx
        .deleteFrom('prepared_source_chain_edge')
        .where('tenant_id', '=', tenantId)
        .where('source_chain_id', '=', chain.id)
        .execute()

      if (bundle.edges.length > 0) {
        await trx
          .insertInto('prepared_source_chain_edge')
          .values(
            bundle.edges.map((edge) => ({
              tenant_id: tenantId,
              source_chain_id: chain.id,
              edge_key: edge.edge_key,
              from_ref: edge.from_ref,
              to_ref: edge.to_ref,
              edge_type: edge.edge_type,
              resolution_method: edge.resolution_method,
              confidence_kind: edge.confidence_kind,
              confidence_score: edge.confidence_score,
              status: edge.status,
              evidence_json: jsonb(edge.evidence),
              coverage_json: jsonb(edge.coverage),
            })) as any
          )
          .execute()
      }

      for (const visualPage of bundle.visual_pages) {
        await this.persistVisualPage(tenantId, visualPage, trx)
      }
    })
  }

  private async persistVisualPage(
    tenantId: string,
    visualPage: PreparedVisualEvidencePage,
    db: Kysely<Database> = this.db
  ): Promise<void> {
    const derivativeId = visualPage.derivative_ref?.startsWith('asset_derivative:')
      ? visualPage.derivative_ref.slice('asset_derivative:'.length)
      : null
    await db
      .insertInto('prepared_visual_evidence_page')
      .values({
        tenant_id: tenantId,
        asset_id: visualPage.asset_id,
        asset_version_id: visualPage.asset_version_id,
        page_number: visualPage.page_number,
        render_profile_version: visualPage.render_profile_version,
        status: visualPage.status,
        derivative_id: derivativeId,
        source_hash: visualPage.source_hash,
        reason_code: visualPage.reason_code,
        metadata_json: jsonb(visualPage.metadata),
        prepared_at: new Date(),
        invalidated_at: visualPage.status === 'available' ? null : new Date(),
      } as any)
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'asset_version_id', 'page_number', 'render_profile_version'])
          .doUpdateSet({
            asset_id: visualPage.asset_id,
            status: visualPage.status,
            derivative_id: derivativeId,
            source_hash: visualPage.source_hash,
            reason_code: visualPage.reason_code,
            metadata_json: jsonb(visualPage.metadata),
            prepared_at: new Date(),
            invalidated_at: visualPage.status === 'available' ? null : new Date(),
            updated_at: new Date(),
          })
      )
      .execute()
  }

  private async loadVisualEvidencePage(input: {
    tenantId: string
    assetId: string
    assetVersionId: string
    pageNumber: number
    mime: string | null
    sourceHash: string
  }): Promise<PreparedVisualEvidencePage> {
    const [derivative, processingJob] = await Promise.all([
      this.db
        .selectFrom('asset_derivatives')
        .select(['id', 'variant', 'mime', 'status', 'metadata'])
        .where('asset_version_id', '=', input.assetVersionId)
        .where('variant', '=', visualPageDerivativeVariant(input.pageNumber))
        .executeTakeFirst(),
      this.db
        .selectFrom('asset_processing_jobs')
        .select(['status', 'attempts', 'max_attempts'])
        .where('tenant_id', '=', input.tenantId)
        .where('asset_id', '=', input.assetId)
        .where('asset_version_id', '=', input.assetVersionId)
        .where('job_type', '=', 'pdf_preview')
        .where(
          sql<boolean>`COALESCE(payload ->> 'requested_page', '1') = ${String(input.pageNumber)}`
        )
        .orderBy('created_at', 'desc')
        .executeTakeFirst(),
    ])

    return deriveVisualEvidencePage({
      asset_id: input.assetId,
      asset_version_id: input.assetVersionId,
      page_number: input.pageNumber,
      mime: input.mime,
      source_hash: input.sourceHash,
      derivative: derivative
        ? {
            id: derivative.id,
            variant: derivative.variant,
            mime: derivative.mime,
            status: derivative.status,
            metadata: derivative.metadata,
          }
        : null,
      processing_job: processingJob
        ? {
            status: processingJob.status,
            attempts: processingJob.attempts,
            max_attempts: processingJob.max_attempts,
          }
        : null,
    })
  }

  private async buildBundle(
    tenantId: string,
    start: ParsedSourceRef,
    scope: SourceChainMailScope
  ): Promise<ChainBundle | null> {
    const root = await this.resolveRoot(tenantId, start, scope)
    if (!root) return null
    const edges: PreparedSourceChainEdge[] = []
    const visualPages: PreparedVisualEvidencePage[] = []
    const limitations = new Set<string>()
    const coverage: Record<string, unknown> = {
      raw_source_inspected: false,
      raw_headers_inspected: false,
      raw_headers_exposed: false,
      binary_accessed: false,
      bounded_attachment_limit: MAX_ATTACHMENTS_PER_TRACE,
      bounded_asset_version_limit: MAX_ASSET_VERSIONS_PER_TRACE,
      bounded_mirror_candidate_limit: MAX_MIRROR_CANDIDATES,
    }
    const seenEdges = new Set<string>()
    const seenAssetVersions = new Set<string>()
    let attachmentCount = 0
    let missingAssetLinkCount = 0
    let metadataOnlyFileCount = 0
    let visualPendingCount = 0
    let probabilisticMirrorCount = 0

    const addEdge = (edge: PreparedSourceChainEdge) => {
      if (seenEdges.has(edge.edge_key)) return
      seenEdges.add(edge.edge_key)
      edges.push(edge)
      if (edge.confidence_kind === 'probabilistic') probabilisticMirrorCount += 1
    }

    if (root.no_ai_usage) {
      return this.blockedBundle(root)
    }

    const addAssetVersion = async (assetId: string, assetVersionId: string) => {
      if (seenAssetVersions.has(assetVersionId)) return
      seenAssetVersions.add(assetVersionId)
      const version = await this.db
        .selectFrom('asset_versions')
        .innerJoin('assets', 'assets.id', 'asset_versions.asset_id')
        .where('assets.work_capture_id', 'is', null)
        .select([
          'asset_versions.id as asset_version_id',
          'asset_versions.asset_id as asset_id',
          'asset_versions.version_number as version_number',
          'asset_versions.filename as filename',
          'asset_versions.mime as mime',
          'asset_versions.size_bytes as size_bytes',
          'asset_versions.checksum as checksum',
          'asset_versions.status as version_status',
          'asset_versions.storage_bucket as storage_bucket',
          'asset_versions.storage_path as storage_path',
          'asset_versions.updated_at as version_updated_at',
          'assets.no_ai_usage as no_ai_usage',
          'assets.status as asset_status',
          'assets.updated_at as asset_updated_at',
        ])
        .where('assets.tenant_id', '=', tenantId)
        .where('asset_versions.id', '=', assetVersionId)
        .where('asset_versions.asset_id', '=', assetId)
        .where('assets.deleted_at', 'is', null)
        .where('asset_versions.deleted_at', 'is', null)
        .executeTakeFirst()
      if (!version) {
        limitations.add('A referenced asset version is no longer available in this tenant.')
        addEdge(
          makeEdge({
            from_ref: sourceRef('asset', assetId),
            to_ref: sourceRef('asset_version', assetVersionId),
            edge_type: 'asset_to_asset_version',
            resolution_method: 'canonical_foreign_key',
            confidence_kind: 'deterministic',
            confidence_score: 1,
            status: 'partial',
            evidence: { asset_version_available: false },
            coverage: { reason: 'asset_version_missing' },
          })
        )
        return
      }
      if (version.no_ai_usage) {
        limitations.add(
          'An asset in this chain is marked no_ai_usage and is not exposed for evidence use.'
        )
        addEdge(
          makeEdge({
            from_ref: sourceRef('asset', assetId),
            to_ref: sourceRef('asset_version', assetVersionId),
            edge_type: 'asset_to_asset_version',
            resolution_method: 'canonical_foreign_key',
            confidence_kind: 'deterministic',
            confidence_score: 1,
            status: 'blocked_by_policy',
            evidence: { no_ai_usage: true },
            coverage: { binary_access_allowed: false },
          })
        )
        return
      }

      addEdge(
        makeEdge({
          from_ref: sourceRef('asset', assetId),
          to_ref: sourceRef('asset_version', assetVersionId),
          edge_type: 'asset_to_asset_version',
          resolution_method: 'canonical_foreign_key',
          confidence_kind: 'deterministic',
          confidence_score: 1,
          status: 'active',
          evidence: {
            version_number: version.version_number,
            version_status: version.version_status,
          },
          coverage: { asset_version_available: true },
        })
      )

      addEdge(
        makeEdge({
          from_ref: sourceRef('asset_version', assetVersionId),
          to_ref: sourceRef('storage_file', assetVersionId),
          edge_type: 'asset_version_to_source_file_metadata',
          resolution_method: 'canonical_asset_version',
          confidence_kind: 'deterministic',
          confidence_score: 1,
          status: version.version_status === 'ready' ? 'active' : 'partial',
          evidence: {
            filename: version.filename,
            mime: version.mime,
            size_bytes: version.size_bytes,
            checksum_present: Boolean(version.checksum),
            storage_available: version.version_status === 'ready',
          },
          coverage: {
            storage_bucket_or_path_exposed: false,
            source_file_metadata_available: true,
          },
        })
      )

      const [text, extractionAttempt, derivative, processingJob] = await Promise.all([
        this.db
          .selectFrom('asset_text')
          .select(['text_source', 'confidence'])
          .where('asset_version_id', '=', assetVersionId)
          .executeTakeFirst(),
        this.db
          .selectFrom('asset_text_extraction_attempt')
          .select([
            'id',
            'status',
            'quality_state',
            'char_count',
            'normalized_char_count',
            'page_count',
            'confidence',
            'created_at',
          ])
          .where('tenant_id', '=', tenantId)
          .where('asset_id', '=', assetId)
          .where('asset_version_id', '=', assetVersionId)
          .orderBy('created_at', 'desc')
          .executeTakeFirst(),
        this.db
          .selectFrom('asset_derivatives')
          .select(['id', 'variant', 'mime', 'status', 'metadata', 'updated_at'])
          .where('asset_version_id', '=', assetVersionId)
          .where('variant', '=', 'pdf_first_page_preview')
          .executeTakeFirst(),
        this.db
          .selectFrom('asset_processing_jobs')
          .select(['status', 'attempts', 'max_attempts', 'updated_at'])
          .where('tenant_id', '=', tenantId)
          .where('asset_id', '=', assetId)
          .where('asset_version_id', '=', assetVersionId)
          .where('job_type', '=', 'pdf_preview')
          .orderBy('created_at', 'desc')
          .executeTakeFirst(),
      ])

      const textStatus = text
        ? 'available'
        : extractionAttempt
          ? extractionAttempt.status
          : 'unavailable'
      addEdge(
        makeEdge({
          from_ref: sourceRef('asset_version', assetVersionId),
          to_ref: `extracted_text_state:${assetVersionId}`,
          edge_type: 'asset_version_to_extracted_text_state',
          resolution_method: text ? 'canonical_asset_text' : 'canonical_extraction_attempt',
          confidence_kind: 'derived_status',
          confidence_score: text ? 1 : (extractionAttempt?.confidence ?? null),
          status: text ? 'active' : 'partial',
          evidence: {
            state: textStatus,
            text_source: text?.text_source ?? null,
            extraction_quality_state: extractionAttempt?.quality_state ?? null,
            normalized_char_count: extractionAttempt?.normalized_char_count ?? null,
            page_count: extractionAttempt?.page_count ?? null,
          },
          coverage: { text_content_included: false, no_ai_usage: false },
        })
      )
      if (!text) metadataOnlyFileCount += 1

      const visualPage = deriveVisualEvidencePage({
        asset_id: assetId,
        asset_version_id: assetVersionId,
        mime: version.mime,
        source_hash: hash({
          asset_id: assetId,
          asset_version_id: assetVersionId,
          version_updated_at: safeDate(version.version_updated_at),
          derivative: derivative
            ? { id: derivative.id, status: derivative.status, metadata: derivative.metadata }
            : null,
          processing_job: processingJob
            ? { status: processingJob.status, updated_at: safeDate(processingJob.updated_at) }
            : null,
        }),
        derivative: derivative
          ? {
              id: derivative.id,
              variant: derivative.variant,
              mime: derivative.mime,
              status: derivative.status,
              metadata: derivative.metadata,
            }
          : null,
        processing_job: processingJob
          ? {
              status: processingJob.status,
              attempts: processingJob.attempts,
              max_attempts: processingJob.max_attempts,
            }
          : null,
      })
      visualPages.push(visualPage)
      if (visualPage.status === 'queued') visualPendingCount += 1
      addEdge(
        makeEdge({
          from_ref: sourceRef('asset_version', assetVersionId),
          to_ref: visualPage.ref,
          edge_type: 'asset_version_to_visual_evidence_page',
          resolution_method: 'asset_derivative_status',
          confidence_kind: 'derived_status',
          confidence_score: visualPage.status === 'available' ? 1 : null,
          status: visualPage.status === 'available' ? 'active' : 'partial',
          evidence: {
            status: visualPage.status,
            reason_code: visualPage.reason_code,
            visual_claim_allowed: visualPage.metadata.visual_claim_allowed === true,
          },
          coverage: { visual_page_ref: visualPage.ref },
        })
      )
    }

    const addAsset = async (assetId: string, preferredVersionId: string | null = null) => {
      const asset = await this.db
        .selectFrom('assets')
        .where('assets.work_capture_id', 'is', null)
        .select(['id', 'no_ai_usage', 'status', 'current_version', 'updated_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', assetId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (!asset) {
        limitations.add('A referenced asset is no longer available in this tenant.')
        return
      }
      if (asset.no_ai_usage) {
        limitations.add(
          'An asset in this chain is marked no_ai_usage and cannot be used for evidence content.'
        )
        return
      }
      const versions = preferredVersionId
        ? await this.db
            .selectFrom('asset_versions')
            .select('id')
            .where('asset_id', '=', assetId)
            .where('id', '=', preferredVersionId)
            .where('deleted_at', 'is', null)
            .execute()
        : await this.db
            .selectFrom('asset_versions')
            .select('id')
            .where('asset_id', '=', assetId)
            .where('deleted_at', 'is', null)
            .orderBy('version_number', 'desc')
            .limit(MAX_ASSET_VERSIONS_PER_TRACE + 1)
            .execute()
      const truncated = versions.length > MAX_ASSET_VERSIONS_PER_TRACE
      if (truncated) limitations.add('Asset version history was bounded for this trace.')
      for (const version of versions.slice(0, MAX_ASSET_VERSIONS_PER_TRACE)) {
        await addAssetVersion(assetId, version.id)
      }
      const sources = await this.db
        .selectFrom('asset_sources')
        .select([
          'source_provider',
          'source_account_id',
          'source_object_id',
          'source_parent_type',
          'source_parent_id',
        ])
        .where('asset_id', '=', assetId)
        .limit(MAX_ATTACHMENTS_PER_TRACE + 1)
        .execute()
      if (sources.length > MAX_ATTACHMENTS_PER_TRACE) {
        limitations.add('Asset provenance sources were bounded for this trace.')
      }
      const boundedSources = sources.slice(0, MAX_ATTACHMENTS_PER_TRACE)
      const attachmentParentIds = [
        ...new Set(
          boundedSources.flatMap((source) =>
            source.source_parent_type === 'email_attachment' &&
            source.source_parent_id &&
            UUID_PATTERN.test(source.source_parent_id)
              ? [source.source_parent_id.toLowerCase()]
              : []
          )
        ),
      ]
      const readableAttachmentParents = new Set<string>()
      if (attachmentParentIds.length > 0 && mailReadable(scope)) {
        const owned = await this.db
          .selectFrom('email_attachment')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where(sql<boolean>`id = ANY(${uuidArray(attachmentParentIds)})`)
          .where(mailOwnerPredicate(scope, 'email_attachment'))
          .execute()
        for (const row of owned) readableAttachmentParents.add(String(row.id).toLowerCase())
      }
      let withheldAttachmentSources = 0
      for (const source of boundedSources) {
        if (source.source_parent_type === 'email_attachment' && source.source_parent_id) {
          if (!readableAttachmentParents.has(source.source_parent_id.toLowerCase())) {
            withheldAttachmentSources += 1
            continue
          }
          addEdge(
            makeEdge({
              from_ref: sourceRef('asset', assetId),
              to_ref: sourceRef('email_attachment', source.source_parent_id),
              edge_type: 'asset_to_email_attachment_source',
              resolution_method: 'canonical_asset_source',
              confidence_kind: 'deterministic',
              confidence_score: 1,
              status: 'active',
              evidence: { source_provider: source.source_provider },
              coverage: { source_account_id_present: Boolean(source.source_account_id) },
            })
          )
        }
      }
      if (withheldAttachmentSources > 0) {
        limitations.add(
          "Email-attachment provenance outside the acting user's own mailboxes was not read for this trace."
        )
      }
    }

    const addAttachment = async (
      attachmentId: string,
      messageId: string | null,
      mirrorContext: MirrorAttachmentContext | null = null
    ) => {
      if (!mailReadable(scope)) {
        limitations.add("Email attachments outside the acting user's own mailboxes were not read.")
        return
      }
      const attachment = await this.db
        .selectFrom('email_attachment')
        .select([
          'id',
          'email_message_id',
          'filename',
          'mime_type',
          'size_bytes',
          'asset_id',
          'asset_version_id',
          'dam_ingest_status',
          'source_provider',
          'source_account_id',
          'updated_at',
        ])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', attachmentId)
        .where('deleted_at', 'is', null)
        .where(mailOwnerPredicate(scope, 'email_attachment'))
        .executeTakeFirst()
      if (!attachment) {
        limitations.add('A referenced email attachment is no longer available in this tenant.')
        return
      }
      attachmentCount += 1
      if (messageId) {
        addEdge(
          makeEdge({
            from_ref: sourceRef('email_message', messageId),
            to_ref: sourceRef('email_attachment', attachment.id),
            edge_type: 'email_message_to_attachment',
            resolution_method: 'canonical_foreign_key',
            confidence_kind: 'deterministic',
            confidence_score: 1,
            status: mirrorContext?.confidence_kind === 'probabilistic' ? 'partial' : 'active',
            evidence: {
              filename: attachment.filename,
              mime: attachment.mime_type,
              size_bytes: attachment.size_bytes,
              dam_ingest_status: attachment.dam_ingest_status,
            },
            coverage: {
              attachment_metadata_available: true,
              attributed_message_ref: sourceRef('email_message', messageId),
              mirror_candidate_chain: mirrorContext?.confidence_kind === 'probabilistic',
              proves_transmission_from_starting_message: mirrorContext
                ? mirrorContext.confidence_kind === 'deterministic'
                : true,
              transmission_claim_allowed: mirrorContext
                ? mirrorContext.confidence_kind === 'deterministic'
                : true,
              ...(mirrorContext
                ? {
                    starting_message_ref: mirrorContext.starting_message_ref,
                    mirror_ref: mirrorContext.mirror_ref,
                    mirror_resolution_method: mirrorContext.resolution_method,
                  }
                : {}),
            },
          })
        )
      }
      const source = await this.db
        .selectFrom('email_attachment_source')
        .select(['id', 'source_provider', 'source_account_id', 'created_at'])
        .where('tenant_id', '=', tenantId)
        .where('email_attachment_id', '=', attachment.id)
        .executeTakeFirst()
      if (source) {
        addEdge(
          makeEdge({
            from_ref: sourceRef('email_attachment', attachment.id),
            to_ref: `attachment_source:${source.id}`,
            edge_type: 'email_attachment_to_provider_source',
            resolution_method: 'canonical_attachment_source',
            confidence_kind: 'deterministic',
            confidence_score: 1,
            status: 'active',
            evidence: { source_provider: source.source_provider },
            coverage: {
              provider_attachment_locator_available: true,
              source_account_id_present: Boolean(source.source_account_id),
            },
          })
        )
      }
      if (!attachment.asset_id || !attachment.asset_version_id) {
        missingAssetLinkCount += 1
        limitations.add(
          'An attachment has no linked DAM asset/version; the email attachment record remains the stable fallback.'
        )
        return
      }
      addEdge(
        makeEdge({
          from_ref: sourceRef('email_attachment', attachment.id),
          to_ref: sourceRef('asset', attachment.asset_id),
          edge_type: 'email_attachment_to_asset',
          resolution_method: 'canonical_foreign_key',
          confidence_kind: 'deterministic',
          confidence_score: 1,
          status: 'active',
          evidence: { dam_ingest_status: attachment.dam_ingest_status },
          coverage: {
            asset_version_id: attachment.asset_version_id,
            mirror_candidate_chain: mirrorContext?.confidence_kind === 'probabilistic',
            transmission_claim_allowed: mirrorContext
              ? mirrorContext.confidence_kind === 'deterministic'
              : true,
          },
        })
      )
      await addAsset(attachment.asset_id, attachment.asset_version_id)
    }

    const addMessageAttachments = async (
      messageId: string,
      onlyAttachmentId: string | null,
      mirrorContext: MirrorAttachmentContext | null = null
    ) => {
      if (!mailReadable(scope)) {
        limitations.add("Email attachments outside the acting user's own mailboxes were not read.")
        return
      }
      const remainingAttachmentCapacity = MAX_ATTACHMENTS_PER_TRACE - attachmentCount
      if (remainingAttachmentCapacity <= 0) {
        limitations.add('Message and mirror attachments were bounded for this trace.')
        return
      }
      const attachments = onlyAttachmentId
        ? [{ id: onlyAttachmentId }]
        : await this.db
            .selectFrom('email_attachment')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('email_message_id', '=', messageId)
            .where('deleted_at', 'is', null)
            .where(mailOwnerPredicate(scope, 'email_attachment'))
            .orderBy('is_inline', 'asc')
            .orderBy('created_at', 'asc')
            .limit(remainingAttachmentCapacity + 1)
            .execute()
      if (attachments.length > remainingAttachmentCapacity) {
        limitations.add('Message and mirror attachments were bounded for this trace.')
      }
      for (const attachment of attachments.slice(0, remainingAttachmentCapacity)) {
        await addAttachment(attachment.id, messageId, mirrorContext)
      }
    }

    const addMessage = async (messageId: string, onlyAttachmentId: string | null = null) => {
      if (!mailReadable(scope)) throw mailRefusal(scope)
      const message = await this.loadMirrorMessage(tenantId, messageId, scope)
      if (!message) {
        limitations.add('The requested email message is not available in this tenant.')
        return
      }
      coverage.raw_source_inspected = true
      coverage.raw_headers_inspected = true
      // Mirror candidates are the same message in other mailboxes; only the acting user's own
      // mailboxes are searched, so another member's copy never becomes an edge.
      const mirrors = await this.loadMirrorCandidates(tenantId, message, scope)
      const mirrorEdges = deriveMirroredMessageEdges({ source: message, candidates: mirrors })
      for (const edge of mirrorEdges) {
        addEdge(edge)
      }
      await addMessageAttachments(messageId, onlyAttachmentId)

      for (const mirrorEdge of mirrorEdges) {
        const mirror = mirrors.find(
          (candidate) => sourceRef('email_message', candidate.id) === mirrorEdge.to_ref
        )
        if (!mirror) continue
        await addMessageAttachments(mirror.id, null, {
          starting_message_ref: sourceRef('email_message', message.id),
          mirror_ref: sourceRef('email_message', mirror.id),
          confidence_kind:
            mirrorEdge.confidence_kind === 'deterministic' ? 'deterministic' : 'probabilistic',
          resolution_method: mirrorEdge.resolution_method,
        })
      }
    }

    if (
      root.object_ref &&
      (root.object_ref.object_type === 'email_message' || root.object_ref.object_type === 'asset')
    ) {
      const targetRef = sourceRef(
        root.object_ref.object_type === 'email_message' ? 'email_message' : 'asset',
        root.object_ref.object_id
      )
      addEdge(
        makeEdge({
          from_ref: sourceRef('object_ref', root.object_ref.id),
          to_ref: targetRef,
          edge_type: 'object_ref_to_source',
          resolution_method: 'canonical_object_ref',
          confidence_kind: 'deterministic',
          confidence_score: 1,
          status: 'active',
          evidence: { object_type: root.object_ref.object_type },
          coverage: { source_hash: root.object_ref.source_hash },
        })
      )
    }

    if (root.message_id) await addMessage(root.message_id, root.attachment_id)
    if (root.attachment_id && !root.message_id) await addAttachment(root.attachment_id, null)
    if (root.asset_id) await addAsset(root.asset_id, root.asset_version_id)
    if (root.asset_version_id && !root.asset_id) {
      limitations.add('An asset version cannot be traced without its canonical asset.')
    }

    const supportedSource = Boolean(root.message_id || root.attachment_id || root.asset_id)
    const status: SourceChainTraceStatus = supportedSource ? 'active' : 'unavailable'
    if (!supportedSource) limitations.add('This object type is not source-chain traceable yet.')
    const completeness: SourceChainCompleteness = !supportedSource
      ? 'unavailable'
      : visualPendingCount > 0
        ? 'visual_pending'
        : missingAssetLinkCount > 0
          ? 'partial'
          : metadataOnlyFileCount > 0
            ? 'metadata_only'
            : 'complete'
    Object.assign(coverage, {
      attachment_count: attachmentCount,
      missing_asset_link_count: missingAssetLinkCount,
      metadata_only_file_count: metadataOnlyFileCount,
      visual_pending_count: visualPendingCount,
      probabilistic_mirror_count: probabilisticMirrorCount,
      deterministic_edge_count: edges.filter((edge) => edge.confidence_kind === 'deterministic')
        .length,
      probabilistic_edge_count: probabilisticMirrorCount,
      visual_claims_require_available_page: true,
    })
    const sourceHash = hash({
      root: {
        root_ref: root.root_ref,
        object_ref_id: root.object_ref?.id ?? null,
        object_ref_source_hash: root.object_ref?.source_hash ?? null,
        object_ref_source_version: root.object_ref?.source_version ?? null,
      },
      status,
      completeness,
      edges,
      visual_pages: visualPages,
      coverage,
    })
    return {
      root,
      status,
      completeness,
      source_hash: sourceHash,
      edges,
      visual_pages: visualPages,
      coverage,
      limitations: Array.from(limitations),
    }
  }

  private blockedBundle(root: SourceChainRoot): ChainBundle {
    const coverage = {
      raw_source_inspected: false,
      raw_headers_inspected: false,
      raw_headers_exposed: false,
      binary_accessed: false,
      no_ai_usage: true,
      source_content_exposed: false,
    }
    return {
      root,
      status: 'blocked_by_policy',
      completeness: 'unavailable',
      source_hash: hash({ root: root.root_ref, no_ai_usage: true }),
      edges: [],
      visual_pages: [],
      coverage,
      limitations: [
        'Source-chain content is blocked because the root object is marked no_ai_usage.',
      ],
    }
  }

  private async resolveRoot(
    tenantId: string,
    start: ParsedSourceRef,
    scope: SourceChainMailScope
  ): Promise<SourceChainRoot | null> {
    if (start.kind === 'object_ref') {
      const objectRef = await this.db
        .selectFrom('object_ref')
        .select([
          'id',
          'object_type',
          'object_id',
          'source_hash',
          'source_version',
          'no_ai_usage',
          'updated_at',
        ])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', start.id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (!objectRef) return null
      // Mail in another member's mailbox answers exactly like a missing object; a run with no
      // mailbox to read refuses instead of reading anything.
      if (
        (objectRef.object_type === 'email_message' ||
          objectRef.object_type === 'email_attachment') &&
        !(await this.ownsMail(tenantId, objectRef.object_type, objectRef.object_id, scope))
      ) {
        return null
      }
      // Another member's mail-attachment asset answers exactly like a missing one.
      if (
        objectRef.object_type === 'asset' &&
        !(await this.assetReadable(tenantId, objectRef.object_id, scope))
      ) {
        return null
      }
      let sourcePolicyNoAiUsage = false
      if (objectRef.object_type === 'asset') {
        const assetPolicy = await this.db
          .selectFrom('assets')
          .where('assets.work_capture_id', 'is', null)
          .select('no_ai_usage')
          .where('tenant_id', '=', tenantId)
          .where('id', '=', objectRef.object_id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
        sourcePolicyNoAiUsage = assetPolicy?.no_ai_usage === true
      } else if (objectRef.object_type === 'email_attachment') {
        const attachmentPolicy = await this.db
          .selectFrom('email_attachment')
          .leftJoin('assets', 'assets.id', 'email_attachment.asset_id')
          .select('assets.no_ai_usage as asset_no_ai_usage')
          .where('email_attachment.tenant_id', '=', tenantId)
          .where('email_attachment.id', '=', objectRef.object_id)
          .where('email_attachment.deleted_at', 'is', null)
          .executeTakeFirst()
        sourcePolicyNoAiUsage = attachmentPolicy?.asset_no_ai_usage === true
      }
      return {
        root_ref: sourceRef('object_ref', objectRef.id),
        no_ai_usage: objectRef.no_ai_usage || sourcePolicyNoAiUsage,
        object_ref: objectRef,
        message_id: objectRef.object_type === 'email_message' ? objectRef.object_id : null,
        attachment_id: objectRef.object_type === 'email_attachment' ? objectRef.object_id : null,
        asset_id: objectRef.object_type === 'asset' ? objectRef.object_id : null,
        asset_version_id: null,
      }
    }

    if (start.kind === 'email_message') {
      // A message in another member's mailbox answers exactly like a missing one.
      if (!(await this.ownsMail(tenantId, 'email_message', start.id, scope))) return null
      const objectRef = await this.findObjectRef(tenantId, 'email_message', start.id)
      return {
        root_ref: sourceRef('email_message', start.id),
        no_ai_usage: objectRef?.no_ai_usage === true,
        object_ref: objectRef ?? null,
        message_id: start.id,
        attachment_id: null,
        asset_id: null,
        asset_version_id: null,
      }
    }

    if (start.kind === 'email_attachment') {
      const attachment = await this.db
        .selectFrom('email_attachment')
        .leftJoin('assets', 'assets.id', 'email_attachment.asset_id')
        .select([
          'email_attachment.id as id',
          'email_attachment.email_message_id as email_message_id',
          'email_attachment.asset_id as asset_id',
          'email_attachment.asset_version_id as asset_version_id',
          'assets.no_ai_usage as asset_no_ai_usage',
        ])
        .where('email_attachment.tenant_id', '=', tenantId)
        .where('email_attachment.id', '=', start.id)
        .where('email_attachment.deleted_at', 'is', null)
        .where(mailOwnerPredicate(scope, 'email_attachment'))
        .executeTakeFirst()
      if (!attachment) return null
      const objectRef = await this.findObjectRef(tenantId, 'email_attachment', start.id)
      return {
        root_ref: sourceRef('email_attachment', start.id),
        no_ai_usage: objectRef?.no_ai_usage === true || attachment.asset_no_ai_usage === true,
        object_ref: objectRef ?? null,
        message_id: attachment.email_message_id,
        attachment_id: attachment.id,
        asset_id: attachment.asset_id,
        asset_version_id: attachment.asset_version_id,
      }
    }

    if (start.kind === 'asset') {
      const [objectRef, asset] = await Promise.all([
        this.findObjectRef(tenantId, 'asset', start.id),
        this.db
          .selectFrom('assets')
          .where('assets.work_capture_id', 'is', null)
          .select('no_ai_usage')
          .where('tenant_id', '=', tenantId)
          .where('id', '=', start.id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst(),
      ])
      if (!asset) return null
      if (!(await this.assetReadable(tenantId, start.id, scope))) return null
      return {
        root_ref: sourceRef('asset', start.id),
        no_ai_usage: asset.no_ai_usage || objectRef?.no_ai_usage === true,
        object_ref: objectRef ?? null,
        message_id: null,
        attachment_id: null,
        asset_id: start.id,
        asset_version_id: null,
      }
    }

    const version = await this.db
      .selectFrom('asset_versions')
      .innerJoin('assets', 'assets.id', 'asset_versions.asset_id')
      .where('assets.work_capture_id', 'is', null)
      .select([
        'asset_versions.id as asset_version_id',
        'asset_versions.asset_id as asset_id',
        'assets.no_ai_usage as no_ai_usage',
      ])
      .where('assets.tenant_id', '=', tenantId)
      .where('asset_versions.id', '=', start.id)
      .where('assets.deleted_at', 'is', null)
      .where('asset_versions.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!version) return null
    if (!(await this.assetReadable(tenantId, version.asset_id, scope))) return null
    const objectRef = await this.findObjectRef(tenantId, 'asset', version.asset_id)
    return {
      root_ref: sourceRef('asset_version', start.id),
      no_ai_usage: version.no_ai_usage || objectRef?.no_ai_usage === true,
      object_ref: objectRef ?? null,
      message_id: null,
      attachment_id: null,
      asset_id: version.asset_id,
      asset_version_id: version.asset_version_id,
    }
  }

  private async findObjectRef(tenantId: string, objectType: string, objectId: string) {
    return this.db
      .selectFrom('object_ref')
      .select([
        'id',
        'object_type',
        'object_id',
        'source_hash',
        'source_version',
        'no_ai_usage',
        'updated_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', objectType)
      .where('object_id', '=', objectId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
  }

  /**
   * Whether the trace may name an asset: any tenant asset that is not a mail attachment, and a mail
   * attachment only when its parent email lies in the acting user's own active mailboxes. With no
   * acting user or no active mailbox no mail-attachment asset qualifies. Local equivalent of the
   * prepared-object read owner's `mailAttachmentAssetAccessPredicate`.
   */
  private async assetReadable(
    tenantId: string,
    assetId: string,
    scope: SourceChainMailScope
  ): Promise<boolean> {
    if (scope.kind === 'system') return true
    if (!UUID_PATTERN.test(assetId)) return false
    const candidate = sql`${assetId.toLowerCase()}::uuid`
    const notMailAttachment = sql<boolean>`NOT ${mailAttachmentAssetPredicate(candidate, tenantId)}`
    const access =
      scope.kind === 'owner' && scope.accountIds.length > 0
        ? sql<boolean>`COALESCE((${notMailAttachment} OR ${ownedMailAttachmentAssetPredicate(
            candidate,
            tenantId,
            scope.userId,
            scope.accountIds
          )}), false)`
        : sql<boolean>`COALESCE(${notMailAttachment}, false)`
    const result = await sql<{ readable: boolean }>`
      SELECT ${access} AS readable
    `.execute(this.db)
    return result.rows[0]?.readable === true
  }

  /**
   * Whether a mail row lies in one of the acting user's own mailboxes. Deleted or not: a deleted
   * row of the user's own still traces to its limitation, as it did before.
   */
  private async ownsMail(
    tenantId: string,
    table: 'email_message' | 'email_attachment',
    id: string,
    scope: SourceChainMailScope
  ): Promise<boolean> {
    if (!mailReadable(scope)) throw mailRefusal(scope)
    if (scope.kind === 'system') return true
    if (!UUID_PATTERN.test(id)) return false
    const row = await this.db
      .selectFrom(table)
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .where(mailOwnerPredicate(scope, table))
      .executeTakeFirst()
    return Boolean(row)
  }

  private async loadMirrorMessage(
    tenantId: string,
    messageId: string,
    scope: SourceChainMailScope
  ): Promise<MirrorMessageMetadata | null> {
    const message = await this.db
      .selectFrom('email_message')
      .select([
        'id',
        'internet_message_id',
        'message_id_header',
        'subject_normalized',
        'from_email_norm',
        'to_emails_norm',
        'cc_emails_norm',
        'body_hash',
        'direction',
        'sent_at',
        'received_at',
        'ingested_at',
        'updated_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', messageId)
      .where('deleted_at', 'is', null)
      .where(mailOwnerPredicate(scope, 'email_message'))
      .executeTakeFirst()

    return message ?? null
  }

  private async loadMirrorCandidates(
    tenantId: string,
    message: MirrorMessageMetadata,
    scope: SourceChainMailScope
  ): Promise<MirrorMessageMetadata[]> {
    const select = [
      'id',
      'internet_message_id',
      'message_id_header',
      'subject_normalized',
      'from_email_norm',
      'to_emails_norm',
      'cc_emails_norm',
      'body_hash',
      'direction',
      'sent_at',
      'received_at',
      'ingested_at',
      'updated_at',
    ] as const
    if (message.internet_message_id) {
      return this.db
        .selectFrom('email_message')
        .select(select)
        .where('tenant_id', '=', tenantId)
        .where('internet_message_id', '=', message.internet_message_id)
        .where('deleted_at', 'is', null)
        .where('id', '!=', message.id)
        .where(mailOwnerPredicate(scope, 'email_message'))
        .limit(MAX_MIRROR_CANDIDATES)
        .execute()
    }
    if (message.message_id_header) {
      return this.db
        .selectFrom('email_message')
        .select(select)
        .where('tenant_id', '=', tenantId)
        .where('message_id_header', '=', message.message_id_header)
        .where('deleted_at', 'is', null)
        .where('id', '!=', message.id)
        .where(mailOwnerPredicate(scope, 'email_message'))
        .limit(MAX_MIRROR_CANDIDATES)
        .execute()
    }
    const timestamp = messageTimestamp(message)
    if (!message.subject_normalized || !message.from_email_norm || !timestamp) return []
    const lower = new Date(timestamp.getTime() - 5 * 60 * 1000)
    const upper = new Date(timestamp.getTime() + 5 * 60 * 1000)
    return this.db
      .selectFrom('email_message')
      .select(select)
      .where('tenant_id', '=', tenantId)
      .where('subject_normalized', '=', message.subject_normalized)
      .where('from_email_norm', '=', message.from_email_norm)
      .where('direction', '=', message.direction)
      .where('deleted_at', 'is', null)
      .where('id', '!=', message.id)
      .where(mailOwnerPredicate(scope, 'email_message'))
      .where(
        sql<boolean>`COALESCE(received_at, sent_at, ingested_at, updated_at) BETWEEN ${lower} AND ${upper}`
      )
      .limit(MAX_MIRROR_CANDIDATES)
      .execute()
  }

  private edgeIncluded(
    edge: PreparedSourceChainEdge,
    include: readonly SourceChainInclude[]
  ): boolean {
    if (edge.edge_type === 'object_ref_to_source') return true
    if (edge.edge_type.includes('mirrored_message'))
      return includeRequested(include, 'mirrored_sources')
    if (edge.edge_type.includes('attachment')) return includeRequested(include, 'attachments')
    if (edge.edge_type.includes('asset_version')) {
      return (
        includeRequested(include, 'asset_versions') ||
        includeRequested(include, 'source_file_metadata')
      )
    }
    if (edge.edge_type.includes('source_file')) {
      return (
        includeRequested(include, 'storage_object') ||
        includeRequested(include, 'source_file_metadata')
      )
    }
    if (edge.edge_type.includes('extracted_text'))
      return includeRequested(include, 'extracted_text_state')
    if (edge.edge_type.includes('visual_evidence')) return includeRequested(include, 'visual_pages')
    if (edge.edge_type.includes('asset')) return includeRequested(include, 'asset')
    return true
  }
}
