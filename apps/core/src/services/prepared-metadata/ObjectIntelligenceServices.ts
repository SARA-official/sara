import { openObjectReference } from '../../db/repositories/privateCalendarEvents'
import { createHash } from 'crypto'
import {
  sql,
  type ExpressionBuilder,
  type Kysely,
  type OnConflictDatabase,
  type OnConflictTables,
} from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import {
  PreparedObjectReadService,
  preparedObjectMailboxAccessPredicate,
  preparedRelationCandidateTargetAccessPredicate,
  type PreparedObjectMailboxAccess,
  type PreparedObjectSelector,
} from './PreparedObjectReadService'
import type { PreparedObjectMetadataJob } from './PreparedMetadataDeterministicService'
import { MemoryFirewallService } from '../memory/MemoryFirewallService'

/**
 * Expression builder handed to the per-column `doUpdateSet` callbacks of an
 * `insertInto('prepared_object_field').onConflict(...)` clause. Kysely exposes the conflicting
 * row under the synthetic `excluded` table, which is what `OnConflictDatabase`/`OnConflictTables`
 * add to the schema for the duration of the callback.
 */
type PreparedObjectFieldUpsertEb = ExpressionBuilder<
  OnConflictDatabase<Database, 'prepared_object_field'>,
  OnConflictTables<'prepared_object_field'>
>

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value ?? {})} AS jsonb)`
}

function jsonbArray(value: unknown[] = []) {
  return sql`CAST(${JSON.stringify(value)} AS jsonb)`
}

function clampLimit(value: number | null | undefined, fallback: number, max: number): number {
  const parsed = Number(value ?? NaN)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(Math.max(Math.trunc(parsed), 1), max)
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function compactName(parts: Array<unknown>): string | null {
  return textOrNull(
    parts
      .map((part) => (typeof part === 'string' ? part.trim() : ''))
      .filter(Boolean)
      .join(' ')
  )
}

function objectTextValue(value: unknown, key: string): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return textOrNull((value as Record<string, unknown>)[key])
}

function objectKeyCount(value: unknown): number {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 0
  return Object.keys(value as Record<string, unknown>).length
}

function arrayCount(value: unknown): number {
  if (Array.isArray(value)) return value.length
  if (
    value &&
    typeof value === 'object' &&
    Array.isArray((value as Record<string, unknown>).items)
  ) {
    return ((value as Record<string, unknown>).items as unknown[]).length
  }
  return 0
}

function domainFromUrl(value: unknown): string | null {
  const text = textOrNull(value)
  if (!text) return null
  try {
    const candidate = text.includes('://') ? text : `https://${text}`
    return textOrNull(new URL(candidate).hostname.replace(/^www\./, '').toLowerCase())
  } catch {
    return textOrNull(
      text
        .replace(/^https?:\/\//, '')
        .replace(/^www\./, '')
        .split('/')[0]
    )
  }
}

function wordPreview(value: string | null | undefined, maxChars: number): string | null {
  const normalized = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (!normalized) return null
  if (normalized.length <= maxChars) return normalized
  const sliced = normalized.slice(0, maxChars)
  const lastSpace = sliced.lastIndexOf(' ')
  return `${sliced.slice(0, lastSpace > 200 ? lastSpace : maxChars).trim()}...`
}

function fieldValue(row: {
  value_text: string | null
  value_number: number | null
  value_boolean: boolean | null
  value_date: Date | null
  value_datetime: Date | null
  value_json: Record<string, any> | null
}) {
  if (row.value_text !== null) return row.value_text
  if (row.value_number !== null) return Number(row.value_number)
  if (row.value_boolean !== null) return row.value_boolean
  if (row.value_date !== null) return row.value_date
  if (row.value_datetime !== null) return row.value_datetime
  if (row.value_json !== null) return row.value_json
  return null
}

const OBJECT_FIELD_DISPLAY_KEY: Record<string, string> = {
  'object.title': 'knowledge.object.field.title',
  'asset.filename': 'knowledge.object.field.filename',
  'asset.mime_type': 'knowledge.object.field.mimeType',
  'asset.size_bytes': 'knowledge.object.field.sizeBytes',
  'asset.text_exists': 'knowledge.object.field.textExists',
  'asset.text_quality': 'knowledge.object.field.textQuality',
  'document.has_native_text': 'knowledge.object.field.hasNativeText',
  'document.has_ocr_text': 'knowledge.object.field.hasOcrText',
  'document.has_noisy_hidden_text': 'knowledge.object.field.hasNoisyHiddenText',
  'document.type': 'knowledge.object.field.documentType',
  'invoice.number': 'knowledge.object.field.invoiceNumber',
  'invoice.issue_date': 'knowledge.object.field.invoiceIssueDate',
  'invoice.due_date': 'knowledge.object.field.invoiceDueDate',
  'refund.amount': 'knowledge.object.field.refundAmount',
  'invoice.amount_due': 'knowledge.object.field.amountDue',
  'refund.currency': 'knowledge.object.field.refundCurrency',
  'invoice.currency': 'knowledge.object.field.invoiceCurrency',
  'refund.requested': 'knowledge.object.field.refundRequested',
  'submission.number': 'knowledge.object.field.submissionNumber',
  'bank.iban': 'knowledge.object.field.iban',
  'bank.bic': 'knowledge.object.field.bic',
  'signature.present': 'knowledge.object.field.signaturePresent',
  'signature.signer': 'knowledge.object.field.signer',
  'invoice.customer_email': 'knowledge.object.field.customerEmail',
  'document.page_count': 'knowledge.object.field.pageCount',
}

const OBJECT_SOURCE_DISPLAY_KEY: Record<string, string> = {
  'Asset row': 'knowledge.object.source.assetRow',
  'Asset version': 'knowledge.object.source.assetVersion',
  'Asset text': 'knowledge.object.source.assetText',
  'Latest extraction attempt': 'knowledge.object.source.latestExtractionAttempt',
}

export function objectFieldDisplay(input: {
  fieldKey: string
  fieldLabel: string
  sourceLabel: string | null
}) {
  const fieldKey = OBJECT_FIELD_DISPLAY_KEY[input.fieldKey]
  const sourceKey = input.sourceLabel ? OBJECT_SOURCE_DISPLAY_KEY[input.sourceLabel] : undefined
  return {
    field_label_key: fieldKey ?? 'knowledge.object.field.custom',
    field_label_params: fieldKey ? {} : { label: input.fieldLabel },
    source_label_key:
      input.sourceLabel === null ? null : (sourceKey ?? 'knowledge.object.source.custom'),
    source_label_params:
      input.sourceLabel === null ? {} : sourceKey ? {} : { label: input.sourceLabel },
  }
}

function hashValue(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(value ?? null))
    .digest('hex')
}

function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

const MAX_CONTEXT_PACK_FULL_SOURCE_CHARS = 80_000

function normalizePreviewText(value: string, maxChars: number): string {
  return wordPreview(value, maxChars) ?? ''
}

function qualityState(
  value: string | null | undefined
): 'usable' | 'weak' | 'noisy' | 'failed' | 'unknown' {
  const normalized = textOrNull(value)?.toLowerCase()
  if (!normalized) return 'unknown'
  if (normalized.includes('fail') || normalized.includes('error')) return 'failed'
  if (normalized.includes('weak') || normalized.includes('empty')) return 'weak'
  if (normalized.includes('noisy')) return 'noisy'
  if (normalized.includes('usable') || normalized.includes('complete')) return 'usable'
  return 'unknown'
}

function sourceMethodFromTextSource(
  value: string | null | undefined
): 'pdf_native' | 'ocr' | 'deterministic' {
  const normalized = textOrNull(value)?.toLowerCase()
  if (normalized === 'ocr') return 'ocr'
  if (normalized === 'pdf_native' || normalized === 'native') return 'pdf_native'
  return 'deterministic'
}

function confidenceFromScore(score: number | null | undefined): 'high' | 'medium' | 'low' {
  const value = Number(score ?? 0)
  if (value >= 80) return 'high'
  if (value >= 50) return 'medium'
  return 'low'
}

function scoreToPercent(score: number | null | undefined, fallback: number): number {
  const numeric = Number(score ?? NaN)
  if (!Number.isFinite(numeric)) return fallback
  return numeric <= 1 ? Math.round(numeric * 100) : Math.round(numeric)
}

function buildTextSegments(text: string, maxSegments = 40) {
  const normalized = text.replace(/\s+/g, ' ').trim()
  const segments: Array<{ text: string; start: number; end: number; index: number }> = []
  let start = 0
  let index = 0

  while (start < normalized.length && segments.length < maxSegments) {
    const hardEnd = Math.min(start + 1500, normalized.length)
    const softEnd =
      hardEnd < normalized.length ? normalized.lastIndexOf(' ', hardEnd) : normalized.length
    const end = softEnd > start + 800 ? softEnd : hardEnd
    const textChunk = normalized.slice(start, end).trim()
    if (textChunk) {
      segments.push({ text: textChunk, start, end, index })
      index += 1
    }
    start = end + 1
  }

  return segments
}

function buildExactTextSegments(text: string, maxSegments = 40) {
  const segments: Array<{ text: string; start: number; end: number; index: number }> = []
  const targetLength = Math.max(1500, Math.ceil(text.length / maxSegments))
  let start = 0

  while (start < text.length && segments.length < maxSegments) {
    const end = Math.min(start + targetLength, text.length)
    segments.push({
      text: text.slice(start, end),
      start,
      end,
      index: segments.length,
    })
    start = end
  }

  return segments
}

export interface ObjectContextPackInput {
  objectRefId: string
  recipeKey?: string
  runtime?: 'chat' | 'task' | 'prompt_1' | 'prompt_2' | 'ui' | 'search'
  fieldKeys?: string[]
  includeSourceText?: boolean
  sourceSelector?: {
    sourceTextTable?: string
    sourceTextId?: string
    segmentId?: string
    pageNumber?: number
    fieldKey?: string
  }
  limit?: number
  /** The acting user's mailbox access for a model-facing read; see `PreparedObjectReadOptions`. */
  mailboxAccess?: PreparedObjectMailboxAccess
}

export class ObjectContextPackService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly preparedReadService: PreparedObjectReadService = new PreparedObjectReadService(
      db
    ),
    /** For SARA: no relation leads to a private calendar event. */
    private readonly forAi = false
  ) {}

  async getContextPack(tenantId: string, input: ObjectContextPackInput) {
    const object = await this.preparedReadService.lookupOne(
      tenantId,
      { objectRefId: input.objectRefId },
      {
        projectionKey: 'agent_context_v1',
        includeQuestions: true,
        includeItems: true,
        includeEvidence: false,
        limit: input.limit ?? 20,
        mailboxAccess: input.mailboxAccess,
      }
    )
    if (!object) return null

    const recipeKey = input.recipeKey || 'object_overview_pack'
    const recipe = await this.loadRecipe(recipeKey)
    const safeLimit = clampLimit(input.limit, 20, 100)
    const objectRefId = object.object_ref.id
    const includeFullSourceText = Boolean(
      recipe?.include_full_source_text && input.includeSourceText
    )
    const [
      sources,
      sourceSegments,
      verifiedSnippets,
      fields,
      evidence,
      relationships,
      relationCandidates,
      memoryCandidates,
    ] = await Promise.all([
      recipe?.include_source_map ? this.listSources(tenantId, objectRefId, safeLimit) : [],
      recipe?.include_source_map ? this.listSourceSegments(tenantId, objectRefId, safeLimit) : [],
      recipe?.include_verified_snippets
        ? this.listVerifiedSnippets(tenantId, objectRefId, recipe.max_snippets ?? safeLimit)
        : [],
      recipe?.include_fields
        ? this.listFields(tenantId, objectRefId, safeLimit, input.fieldKeys)
        : [],
      recipe?.include_evidence ? this.listEvidenceRefs(tenantId, objectRefId, safeLimit) : [],
      recipe?.include_relationships
        ? this.listRelationships(
            tenantId,
            objectRefId,
            recipe.max_related_objects || safeLimit,
            input.mailboxAccess
          )
        : [],
      recipe?.include_relation_candidates
        ? this.listRelationCandidates(tenantId, objectRefId, safeLimit, input.mailboxAccess)
        : [],
      recipe?.include_memory_candidates
        ? this.listMemoryCandidates(tenantId, objectRefId, safeLimit)
        : [],
    ])
    const sourceText = await this.buildSourceTextPayload(tenantId, object.object_ref, {
      requested: Boolean(input.includeSourceText),
      allowed: includeFullSourceText,
      sourceSelector: input.sourceSelector,
    })
    const sourceTextIncluded = sourceText?.included === true
    const sourceTextToolCalls = sourceText?.recommended_next_tool_calls ?? []
    const recommendedNextToolCalls = this.dedupeRecommendedToolCalls([
      ...(Array.isArray(object.recommended_next_tool_calls)
        ? object.recommended_next_tool_calls
        : []),
      ...sourceTextToolCalls,
    ])

    return {
      schema_version: 'object_context_pack.v1',
      recipe_key: recipeKey,
      runtime: input.runtime || 'chat',
      generated_at: new Date().toISOString(),
      object_ref: object.object_ref,
      projection: recipe?.include_projection ? object.projection : null,
      fields,
      items: recipe?.include_items ? object.items : [],
      verified_snippets: verifiedSnippets,
      evidence,
      relationships,
      relation_candidates: relationCandidates,
      memory_candidates: memoryCandidates,
      source_map: recipe?.include_source_map
        ? {
            sources,
            segments: sourceSegments,
            full_source_text_included: sourceTextIncluded,
            full_source_text_requested: Boolean(input.includeSourceText),
            full_source_text_available: sourceText?.available ?? null,
          }
        : null,
      source_text: sourceText,
      source_policy: {
        ...(recipe?.source_policy ?? {}),
        source_text_requested: Boolean(input.includeSourceText),
        source_text_allowed_by_recipe: Boolean(recipe?.include_full_source_text),
        full_source_included: sourceTextIncluded,
        raw_source_required_before_pack: object.answerability.raw_source_required,
        raw_source_required: Boolean(
          object.answerability.raw_source_required && !sourceTextIncluded
        ),
        source_text_omitted_reason:
          sourceText && !sourceText.included ? sourceText.omitted_reason : null,
        included_source_layers: [
          ...(sources.length ? ['object_source'] : []),
          ...(sourceSegments.length ? ['source_text_segment_preview'] : []),
          ...(sourceTextIncluded ? ['asset_text_full'] : []),
          ...(verifiedSnippets.length ? ['verified_snippet'] : []),
          ...(fields.length ? ['prepared_object_field'] : []),
          ...(relationships.length ? ['object_relationship'] : []),
          ...(relationCandidates.length ? ['prepared_object_relation_candidate'] : []),
        ],
      },
      answerability: object.answerability,
      recommended_next_tool_calls: recommendedNextToolCalls,
    }
  }

  async getRelationshipGraph(
    tenantId: string,
    selector: PreparedObjectSelector,
    limit = 50,
    mailboxAccess?: PreparedObjectMailboxAccess
  ) {
    const objectRef = await this.preparedReadService.resolveObjectRef(
      tenantId,
      selector,
      mailboxAccess
    )
    if (!objectRef) return null

    const safeLimit = clampLimit(limit, 50, 200)
    const [relationships, relationCandidates] = await Promise.all([
      this.listRelationships(tenantId, objectRef.id, safeLimit, mailboxAccess),
      this.listRelationCandidates(tenantId, objectRef.id, safeLimit, mailboxAccess),
    ])
    const nodeMap = new Map<string, any>()
    nodeMap.set(objectRef.id, {
      id: objectRef.id,
      object_type: objectRef.object_type,
      object_id: objectRef.object_id,
      role: 'root',
    })

    for (const edge of relationships) {
      nodeMap.set(edge.source_object_ref_id, {
        id: edge.source_object_ref_id,
        object_type: edge.source_object_type,
        object_id: edge.source_object_id,
        role: edge.source_object_ref_id === objectRef.id ? 'root' : 'confirmed',
      })
      nodeMap.set(edge.target_object_ref_id, {
        id: edge.target_object_ref_id,
        object_type: edge.target_object_type,
        object_id: edge.target_object_id,
        role: edge.target_object_ref_id === objectRef.id ? 'root' : 'confirmed',
      })
    }

    for (const candidate of relationCandidates) {
      if (candidate.target_object_ref_id) {
        nodeMap.set(candidate.target_object_ref_id, {
          id: candidate.target_object_ref_id,
          object_type: candidate.target_object_type,
          object_id: candidate.target_object_id,
          label: candidate.target_label,
          role: 'candidate',
        })
      }
    }

    return {
      status: 'ok',
      schema_version: 'object_relationship_graph.v1',
      object_ref: objectRef,
      nodes: Array.from(nodeMap.values()),
      edges: relationships.map((edge) => ({ ...edge, status: 'confirmed' })),
      candidates: relationCandidates,
      source_policy: {
        raw_source_inspected: false,
        raw_bodies_included: false,
        prompt_1_executed: false,
        prompt_2_executed: false,
      },
      generated_at: new Date().toISOString(),
    }
  }

  async acceptRelationCandidate(
    tenantId: string,
    candidateId: string,
    reviewedBy?: string | null,
    resolvedTargetObjectRefId?: string | null
  ) {
    if (!reviewedBy) {
      throw new Error('AUTH_REQUIRED: relation candidate review requires an authenticated user.')
    }
    return new MemoryFirewallService(this.db).reviewRelationCandidate({
      tenantId,
      candidateId,
      actorUserId: reviewedBy,
      action: 'accept',
      resolvedTargetObjectRefId,
    })
  }

  async rejectRelationCandidate(
    tenantId: string,
    candidateId: string,
    input: { reviewedBy?: string | null; reason?: string | null } = {}
  ) {
    if (!input.reviewedBy) {
      throw new Error('AUTH_REQUIRED: relation candidate review requires an authenticated user.')
    }
    return new MemoryFirewallService(this.db).reviewRelationCandidate({
      tenantId,
      candidateId,
      actorUserId: input.reviewedBy,
      action: 'reject',
      reason: input.reason,
    })
  }

  async listFields(tenantId: string, objectRefId: string, limit = 50, fieldKeys?: string[] | null) {
    const safeLimit = clampLimit(limit, 50, 200)
    let query = this.db
      .selectFrom('prepared_object_field as field')
      .leftJoin('object_field_definition as definition', 'definition.field_key', 'field.field_key')
      .select([
        'field.id',
        'field.field_key',
        'field.field_label',
        'field.source_label',
        'field.value_text',
        'field.value_number',
        'field.value_boolean',
        'field.value_date',
        'field.value_datetime',
        'field.value_json',
        'field.unit',
        'field.currency',
        'field.source_method',
        'field.confidence',
        'field.confidence_score',
        'field.evidence_refs',
        'field.verified_snippet_ids',
        'field.source_path',
        'field.source_page',
        'field.source_segment_id',
        'field.is_verified',
        'field.verification_method',
        'definition.value_type',
        'definition.field_group',
        'definition.is_sensitive',
        'definition.is_agent_visible',
        'field.created_at',
        'field.updated_at',
      ])
      .where('field.tenant_id', '=', tenantId)
      .where('field.object_ref_id', '=', objectRefId)

    if (fieldKeys?.length) {
      query = query.where('field.field_key', 'in', fieldKeys)
    }

    const rows = await query.orderBy('field.field_key', 'asc').limit(safeLimit).execute()
    return rows.map((row) => {
      const display = objectFieldDisplay({
        fieldKey: row.field_key,
        fieldLabel: row.field_label,
        sourceLabel: row.source_label,
      })
      return {
        id: row.id,
        field_key: row.field_key,
        field_label: row.field_label,
        field_label_key: display.field_label_key,
        field_label_params: display.field_label_params,
        source_label: row.source_label,
        source_label_key: display.source_label_key,
        source_label_params: display.source_label_params,
        value: fieldValue(row),
        value_type: row.value_type ?? null,
        field_group: row.field_group ?? null,
        unit: row.unit,
        currency: row.currency,
        source_method: row.source_method,
        confidence: row.confidence,
        confidence_score: row.confidence_score,
        evidence_refs: row.evidence_refs,
        verified_snippet_ids: row.verified_snippet_ids,
        source_path: row.source_path,
        source_page: row.source_page,
        source_segment_id: row.source_segment_id,
        is_verified: row.is_verified,
        verification_method: row.verification_method,
        is_sensitive: row.is_sensitive ?? false,
        is_agent_visible: row.is_agent_visible ?? true,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }
    })
  }

  async listSources(tenantId: string, objectRefId: string, limit = 50) {
    return this.db
      .selectFrom('object_source')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .where('is_current', '=', true)
      .orderBy('is_primary', 'desc')
      .orderBy('source_type', 'asc')
      .limit(clampLimit(limit, 50, 200))
      .execute()
  }

  async listSourceSegments(tenantId: string, objectRefId: string, limit = 50) {
    const rows = await this.db
      .selectFrom('source_text_segment')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .orderBy('page_number', 'asc')
      .orderBy('segment_index', 'asc')
      .limit(clampLimit(limit, 50, 200))
      .execute()

    return rows.map((row) => ({
      id: row.id,
      object_source_id: row.object_source_id,
      source_text_table: row.source_text_table,
      source_text_id: row.source_text_id,
      segment_type: row.segment_type,
      segment_index: row.segment_index,
      page_number: row.page_number,
      section_label: row.section_label,
      start_char: row.start_char,
      end_char: row.end_char,
      text_preview: wordPreview(row.text, 1000),
      text_hash: row.text_hash,
      language: row.language,
      extraction_method: row.extraction_method,
      quality_state: row.quality_state,
      created_at: row.created_at,
    }))
  }

  async listVerifiedSnippets(tenantId: string, objectRefId: string, limit = 20) {
    return this.db
      .selectFrom('verified_snippet')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .orderBy('confidence_score', 'desc')
      .orderBy('created_at', 'desc')
      .limit(clampLimit(limit, 20, 100))
      .execute()
  }

  async listRelationships(
    tenantId: string,
    objectRefId: string,
    limit = 50,
    mailboxAccess?: PreparedObjectMailboxAccess
  ) {
    let query = this.db
      .selectFrom('object_relationship as rel')
      .innerJoin('object_ref as source', 'source.id', 'rel.source_object_ref_id')
      .innerJoin('object_ref as target', 'target.id', 'rel.target_object_ref_id')
      .select([
        'rel.id',
        'rel.source_object_ref_id',
        'rel.target_object_ref_id',
        'rel.relationship_type',
        'rel.relationship_label',
        'rel.direction',
        'rel.source_method',
        'rel.confidence',
        'rel.confidence_score',
        'rel.evidence_refs',
        'rel.verified_snippet_ids',
        'rel.is_active',
        'rel.valid_from',
        'rel.valid_to',
        'rel.created_at',
        'rel.updated_at',
        'source.object_type as source_object_type',
        'source.object_id as source_object_id',
        'target.object_type as target_object_type',
        'target.object_id as target_object_id',
      ])
      .where('rel.tenant_id', '=', tenantId)
      .where('rel.is_active', '=', true)
      .where((eb) =>
        eb.or([
          eb('rel.source_object_ref_id', '=', objectRefId),
          eb('rel.target_object_ref_id', '=', objectRefId),
        ])
      )
    if (this.forAi) for (const end of ['source', 'target'] as const)
      query = query.where(openObjectReference({ tenantId: `${end}.tenant_id`, objectType: `${end}.object_type`, objectId: `${end}.object_id` }))
    if (mailboxAccess) {
      // Either end of an edge may be another user's email; naming it would disclose that it exists.
      for (const end of ['source', 'target'] as const) {
        query = query.where(
          preparedObjectMailboxAccessPredicate(
            {
              tenantId: `${end}.tenant_id`,
              objectType: `${end}.object_type`,
              objectId: `${end}.object_id`,
            },
            mailboxAccess
          )
        )
      }
    }
    const rows = await query
      .orderBy('rel.updated_at', 'desc')
      .limit(clampLimit(limit, 50, 200))
      .execute()

    return rows
  }

  async listRelationCandidates(
    tenantId: string,
    objectRefId: string,
    limit = 50,
    mailboxAccess?: PreparedObjectMailboxAccess
  ) {
    let query = this.db
      .selectFrom('prepared_object_relation_candidate')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('source_object_ref_id', '=', objectRefId)
      .where('candidate_status', 'in', ['pending', 'candidate', 'accepted', 'promoted'])
    if (this.forAi) query = query.where(openObjectReference({ tenantId: 'prepared_object_relation_candidate.tenant_id',
      objectType: 'prepared_object_relation_candidate.target_object_type', objectId: 'prepared_object_relation_candidate.target_object_id' }))
    if (mailboxAccess) {
      query = query.where(
        preparedRelationCandidateTargetAccessPredicate(
          'prepared_object_relation_candidate',
          mailboxAccess
        )
      )
    }
    return query
      .orderBy('confidence_score', 'desc')
      .orderBy('created_at', 'desc')
      .limit(clampLimit(limit, 50, 200))
      .execute()
  }

  async listMemoryCandidates(tenantId: string, objectRefId: string, limit = 50) {
    const rows = await this.db
      .selectFrom('prepared_memory_candidate')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .orderBy('confidence_score', 'desc')
      .orderBy('created_at', 'desc')
      .limit(clampLimit(limit, 50, 200))
      .execute()
    return rows.map((row) => ({
      ...row,
      memory_text: wordPreview(row.memory_text, 500),
    }))
  }

  async listEvidenceRefs(tenantId: string, objectRefId: string, limit = 50) {
    return this.db
      .selectFrom('prepared_object_evidence')
      .select([
        'id',
        'evidence_type',
        'source_field',
        'source_ref',
        'field_key',
        'verified_snippet_id',
        'source_text_segment_id',
        'confidence_score',
        'created_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .orderBy('created_at', 'desc')
      .limit(clampLimit(limit, 50, 200))
      .execute()
  }

  private async buildSourceTextPayload(
    tenantId: string,
    objectRef: { id: string; object_type: string; object_id: string },
    input: {
      requested: boolean
      allowed: boolean
      sourceSelector?: ObjectContextPackInput['sourceSelector']
    }
  ): Promise<null | {
    included: boolean
    available: boolean
    omitted_reason: string | null
    total_char_count: number
    sources: Array<{
      object_source_id: string
      source_text_table: string
      source_text_id: string
      source_type: string
      source_role: string
      text_source: string
      confidence: number | null
      char_count: number
      text_hash: string
      text_plain: string
      updated_at: Date
    }>
    recommended_next_tool_calls: Array<{
      tool: string
      reason: string
      payload_preview: Record<string, unknown>
    }>
  }> {
    if (!input.requested) return null

    const recommendedNextToolCalls = this.buildSourceTextRecommendedToolCalls(objectRef)
    if (!input.allowed) {
      return {
        included: false,
        available: false,
        omitted_reason: 'recipe_disallows_full_source_text',
        total_char_count: 0,
        sources: [],
        recommended_next_tool_calls: recommendedNextToolCalls,
      }
    }

    let query = this.db
      .selectFrom('object_source as source')
      .innerJoin('asset_text as text', 'text.asset_version_id', 'source.source_id')
      .select([
        'source.id as object_source_id',
        'source.source_type',
        'source.source_role',
        'source.source_table',
        'source.source_id',
        'text.text_plain',
        'text.text_source',
        'text.confidence',
        'text.updated_at',
      ])
      .where('source.tenant_id', '=', tenantId)
      .where('source.object_ref_id', '=', objectRef.id)
      .where('source.is_current', '=', true)
      .where('source.source_table', '=', 'asset_text')

    if (input.sourceSelector?.sourceTextId) {
      query = query.where('source.source_id', '=', input.sourceSelector.sourceTextId)
    }

    const rows = await query.orderBy('source.created_at', 'asc').limit(5).execute()
    const sources = rows
      .map((row) => {
        const text = typeof row.text_plain === 'string' ? row.text_plain : ''
        const normalized = text.trim()
        if (!normalized) return null
        return {
          object_source_id: row.object_source_id,
          source_text_table: row.source_table ?? 'asset_text',
          source_text_id: row.source_id ?? '',
          source_type: row.source_type,
          source_role: row.source_role,
          text_source: row.text_source,
          confidence: row.confidence,
          char_count: normalized.length,
          text_hash: hashText(normalized),
          text_plain: text,
          updated_at: row.updated_at,
        }
      })
      .filter((row): row is NonNullable<typeof row> => Boolean(row?.source_text_id))

    const totalCharCount = sources.reduce((sum, source) => sum + source.char_count, 0)
    if (!sources.length) {
      return {
        included: false,
        available: false,
        omitted_reason: 'no_full_source_text_available',
        total_char_count: 0,
        sources: [],
        recommended_next_tool_calls: recommendedNextToolCalls,
      }
    }

    if (totalCharCount > MAX_CONTEXT_PACK_FULL_SOURCE_CHARS) {
      return {
        included: false,
        available: true,
        omitted_reason: 'source_too_large_for_context_pack',
        total_char_count: totalCharCount,
        sources: [],
        recommended_next_tool_calls: recommendedNextToolCalls,
      }
    }

    return {
      included: true,
      available: true,
      omitted_reason: null,
      total_char_count: totalCharCount,
      sources,
      recommended_next_tool_calls: [],
    }
  }

  private buildSourceTextRecommendedToolCalls(objectRef: {
    id: string
    object_type: string
    object_id: string
  }) {
    if (objectRef.object_type === 'asset') {
      return [
        {
          tool: 'document_text_read',
          reason:
            'Full source text was not included in this context pack. Use the bounded asset text detail tool for exact document reading.',
          payload_preview: {
            object_ref_id: objectRef.id,
            asset_id: objectRef.object_id,
          },
        },
      ]
    }

    return [
      {
        tool: 'item_facts_read',
        reason:
          'Full source text was not included in this context pack. Request a source-map recipe or object-specific detail tool before making source-content claims.',
        payload_preview: {
          object_ref_id: objectRef.id,
          object_type: objectRef.object_type,
          object_id: objectRef.object_id,
        },
      },
    ]
  }

  private dedupeRecommendedToolCalls(
    calls: Array<{
      tool: string
      reason: string
      payload_preview: Record<string, unknown>
    }>
  ) {
    const result: typeof calls = []
    const seen = new Set<string>()
    for (const call of calls) {
      const key = `${call.tool}:${JSON.stringify(call.payload_preview ?? {})}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push(call)
    }
    return result
  }

  private async loadRecipe(recipeKey: string) {
    return this.db
      .selectFrom('context_pack_recipe')
      .selectAll()
      .where('recipe_key', '=', recipeKey)
      .where('is_active', '=', true)
      .executeTakeFirst()
  }
}

type AssetDocumentFieldValue =
  | {
      value_text: string
      value_number?: null
      value_boolean?: null
      value_json?: null
      value_datetime?: null
      value_date?: null
    }
  | {
      value_text?: null
      value_number: number
      value_boolean?: null
      value_json?: null
      value_datetime?: null
      value_date?: null
    }
  | {
      value_text?: null
      value_number?: null
      value_boolean: boolean
      value_json?: null
      value_datetime?: null
      value_date?: null
    }
  | {
      value_text?: null
      value_number?: null
      value_boolean?: null
      value_json: Record<string, any>
      value_datetime?: null
      value_date?: null
    }
  | {
      value_text?: null
      value_number?: null
      value_boolean?: null
      value_json?: null
      value_datetime: Date
      value_date?: null
    }
  | {
      value_text?: null
      value_number?: null
      value_boolean?: null
      value_json?: null
      value_datetime?: null
      value_date: Date
    }

interface AssetDocumentFieldInput extends AssetDocumentFieldValue {
  field_key: string
  field_label: string
  source_label: string
  source_method: 'deterministic' | 'native_metadata' | 'pdf_native' | 'ocr'
  confidence_score: number
  evidence_refs: unknown[]
  verified_snippet_ids?: string[]
  source_segment_id?: string | null
  unit?: string | null
  currency?: string | null
}

interface ExactRelationshipInput {
  tenantId: string
  sourceObjectRefId: string
  targetObjectRefId: string
  relationshipType: string
  relationshipLabel: string
  sourceMethod: 'deterministic'
  confidenceScore: number
  evidenceRefs: unknown[]
}

interface PendingRelationship {
  targetObjectRefId: string
  relationshipType: string
  relationshipLabel: string
  confidenceScore: number
  evidenceRefs: unknown[]
}

interface ManagedRelationCandidateInput {
  relationType: string
  relationLabel: string
  targetObjectType: string
  targetObjectId?: string | null
  targetObjectRefId?: string | null
  targetLabel?: string | null
  confidenceScore: number
  evidence: Record<string, any>
}

function textField(
  field_key: string,
  field_label: string,
  source_label: string,
  value: string | null | undefined,
  objectSourceId: string | null
): AssetDocumentFieldInput | null {
  const text = textOrNull(value)
  if (!text) return null
  return {
    field_key,
    field_label,
    source_label,
    source_method: 'deterministic',
    value_text: text,
    confidence_score: 95,
    evidence_refs: [{ object_source_id: objectSourceId }],
  }
}

function numberField(
  field_key: string,
  field_label: string,
  source_label: string,
  value: number | null | undefined,
  objectSourceId: string | null
): AssetDocumentFieldInput | null {
  if (!Number.isFinite(Number(value))) return null
  return {
    field_key,
    field_label,
    source_label,
    source_method: 'deterministic',
    value_number: Number(value),
    confidence_score: 95,
    evidence_refs: [{ object_source_id: objectSourceId }],
  }
}

function booleanField(
  field_key: string,
  field_label: string,
  source_label: string,
  value: boolean,
  objectSourceId: string | null
): AssetDocumentFieldInput {
  return {
    field_key,
    field_label,
    source_label,
    source_method: 'deterministic',
    value_boolean: value,
    confidence_score: 95,
    evidence_refs: [{ object_source_id: objectSourceId }],
  }
}

function datetimeField(
  field_key: string,
  field_label: string,
  source_label: string,
  value: Date | null | undefined,
  objectSourceId: string | null
): AssetDocumentFieldInput | null {
  if (!(value instanceof Date)) return null
  return {
    field_key,
    field_label,
    source_label,
    source_method: 'deterministic',
    value_datetime: value,
    confidence_score: 95,
    evidence_refs: [{ object_source_id: objectSourceId }],
  }
}

function jsonField(
  field_key: string,
  field_label: string,
  source_label: string,
  value: Record<string, any> | unknown[] | null | undefined,
  objectSourceId: string | null
): AssetDocumentFieldInput | null {
  if (value == null) return null
  if (Array.isArray(value) && value.length === 0) return null
  if (!Array.isArray(value) && Object.keys(value).length === 0) return null
  return {
    field_key,
    field_label,
    source_label,
    source_method: 'deterministic',
    value_json: Array.isArray(value) ? { values: value } : value,
    confidence_score: 90,
    evidence_refs: [{ object_source_id: objectSourceId }],
  }
}

function normalizeArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.filter((item) => item != null)
  return []
}

function dateField(
  field_key: string,
  field_label: string,
  source_label: string,
  value: Date | null | undefined,
  objectSourceId: string | null
): AssetDocumentFieldInput | null {
  if (!(value instanceof Date)) return null
  return {
    field_key,
    field_label,
    source_label,
    source_method: 'deterministic',
    value_date: value,
    confidence_score: 80,
    evidence_refs: [{ object_source_id: objectSourceId }],
  }
}

function dateLikeField(
  field_key: string,
  field_label: string,
  source_label: string,
  value: Date | string | null | undefined,
  objectSourceId: string | null
): AssetDocumentFieldInput | null {
  if (value instanceof Date)
    return dateField(field_key, field_label, source_label, value, objectSourceId)
  const text = textOrNull(value)
  if (!text) return null
  const parsed = new Date(text)
  if (Number.isNaN(parsed.getTime())) return null
  return dateField(field_key, field_label, source_label, parsed, objectSourceId)
}

function compactLabeledText(parts: Array<[string, string | null | undefined]>): string {
  return parts
    .map(([label, value]) => {
      const text = textOrNull(value)
      return text ? `${label}: ${text}` : null
    })
    .filter((value): value is string => Boolean(value))
    .join('\n\n')
}

function firstRegexGroup(text: string, regex: RegExp): string | null {
  const match = regex.exec(text)
  return textOrNull(match?.[1])
}

function parseLooseDate(value: string | null): Date | null {
  if (!value) return null
  const normalized = value.trim()
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(normalized)
  if (iso) {
    const parsed = new Date(
      Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), 0, 0, 0, 0)
    )
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  const eu = /^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/.exec(normalized)
  if (eu) {
    const year = Number(eu[3].length === 2 ? `20${eu[3]}` : eu[3])
    const parsed = new Date(Date.UTC(year, Number(eu[2]) - 1, Number(eu[1]), 0, 0, 0, 0))
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  return null
}

function detectDocumentType(text: string, filename: string | null | undefined): string | null {
  const haystack = `${filename ?? ''}\n${text}`.toLowerCase()
  if (/\b(rechnung|invoice|amount due|betrag|ust-id|vat)\b/.test(haystack)) return 'invoice'
  if (/\b(refund|erstattung|rückerstattung|reimbursement)\b/.test(haystack)) return 'refund_request'
  if (/\b(contract|vertrag|agreement)\b/.test(haystack)) return 'contract'
  if (/\b(receipt|quittung|payment received)\b/.test(haystack)) return 'receipt'
  if (/\b(form|formular|submission|antrag)\b/.test(haystack)) return 'form'
  return null
}

function extractCurrency(text: string): string | null {
  if (/[€]|\bEUR\b/i.test(text)) return 'EUR'
  if (/[$]|\bUSD\b/i.test(text)) return 'USD'
  if (/\bCHF\b/i.test(text)) return 'CHF'
  if (/[£]|\bGBP\b/i.test(text)) return 'GBP'
  return null
}

function parseMoneyNumber(value: string | null): number | null {
  if (!value) return null
  const normalized = value.replace(/\s/g, '')
  const decimal =
    normalized.includes(',') && normalized.includes('.')
      ? normalized.replace(/\./g, '').replace(',', '.')
      : normalized.replace(',', '.')
  const parsed = Number(decimal.replace(/[^0-9.-]/g, ''))
  return Number.isFinite(parsed) ? parsed : null
}

function extractAmountNearKeyword(text: string): number | null {
  const match =
    /(?:amount due|total due|grand total|invoice total|gesamtbetrag|betrag|summe|refund amount|erstattungsbetrag)\D{0,60}([€$£]?\s?\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{2})?)/i.exec(
      text
    )
  return parseMoneyNumber(match?.[1] ?? null)
}

function buildDocumentExtraction(text: string, filename: string | null | undefined) {
  const normalized = text.replace(/\s+/g, ' ').trim()
  const documentType = detectDocumentType(normalized, filename)
  const currency = extractCurrency(normalized)
  const invoiceNumber = firstRegexGroup(
    normalized,
    /(?:invoice|rechnung|rechnungsnummer|invoice no\.?|rechnung nr\.?)\s*[:#.-]?\s*([A-Z0-9][A-Z0-9\-/_.]{2,})/i
  )
  const issueDate = parseLooseDate(
    firstRegexGroup(
      normalized,
      /(?:invoice date|rechnungsdatum|issued on|date)\s*[:.-]?\s*(\d{1,4}[./-]\d{1,2}[./-]\d{1,4})/i
    )
  )
  const dueDate = parseLooseDate(
    firstRegexGroup(
      normalized,
      /(?:due date|fälligkeitsdatum|zahlbar bis|payment due)\s*[:.-]?\s*(\d{1,4}[./-]\d{1,2}[./-]\d{1,4})/i
    )
  )
  const iban = firstRegexGroup(normalized, /\b([A-Z]{2}\d{2}(?:\s?[A-Z0-9]){11,30})\b/i)
  const bic = firstRegexGroup(normalized, /\b([A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?)\b/)
  const submissionNumber = firstRegexGroup(
    normalized,
    /(?:submission|reference|referenz|antrag|vorgang)\s*(?:no\.?|number|nr\.?)?\s*[:#.-]?\s*([A-Z0-9][A-Z0-9\-/_.]{2,})/i
  )
  const signer = firstRegexGroup(
    normalized,
    /(?:signed by|unterzeichnet von|signature)\s*[:.-]?\s*([A-ZÄÖÜ][A-Za-zÄÖÜäöüß ,.'-]{2,80})/
  )
  const hasSignature = /\b(signature|signed|unterschrift|unterzeichnet)\b/i.test(normalized)

  return {
    documentType,
    invoiceNumber,
    issueDate,
    dueDate,
    amount: extractAmountNearKeyword(normalized),
    currency,
    iban: iban ? iban.replace(/\s+/g, '').toUpperCase() : null,
    bic: bic ? bic.toUpperCase() : null,
    submissionNumber,
    hasSignature,
    signer,
    refundRequested: /\b(refund|erstattung|rückerstattung|reimbursement)\b/i.test(normalized),
    customerEmail: firstRegexGroup(normalized, /\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/i),
  }
}

function withTextEvidence<T extends AssetDocumentFieldInput | null>(
  field: T,
  evidence: { snippetIds: string[]; firstSegmentId: string | null }
): T {
  if (!field || !evidence.snippetIds.length) return field
  return {
    ...field,
    verified_snippet_ids: evidence.snippetIds,
    source_segment_id: evidence.firstSegmentId,
  } as T
}

export class AssetDocumentObjectIntelligenceWriteService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async syncObject(job: PreparedObjectMetadataJob): Promise<void> {
    switch (job.object_type) {
      case 'asset':
        await this.syncAssetDocument(job)
        break
      case 'task':
        await this.syncTask(job)
        break
      case 'note':
        await this.syncNote(job)
        break
      case 'calendar_event':
        await this.syncCalendarEvent(job)
        break
      case 'email_message':
        await this.syncEmailMessage(job)
        break
      case 'email_thread':
        await this.syncEmailThread(job)
        break
      case 'contact':
        await this.syncContact(job)
        break
      case 'company':
        await this.syncCompany(job)
        break
      case 'initiative':
        await this.syncInitiative(job)
        break
      case 'initiative_goal':
        await this.syncInitiativeGoal(job)
        break
      case 'initiative_deliverable':
        await this.syncInitiativeDeliverable(job)
        break
      case 'ai_proposal':
        await this.syncAIProposal(job)
        break
      case 'agent_todo':
        await this.syncAgentTodo(job)
        break
      default:
        return
    }
  }

  private async syncTask(job: PreparedObjectMetadataJob): Promise<void> {
    const task = await this.db
      .selectFrom('task')
      .select((eb) => [
        'id',
        'title',
        'status',
        'control_state',
        'priority',
        'due_date',
        'description',
        'definition_of_done',
        'next_action',
        'parent_task_id',
        'company_id',
        sql<string | null>`task.person_id`.as('person_id'),
        'assignee_user_profile_id',
        'assigned_agent_id',
        'created_by_user_profile_id',
        'created_by_agent_id',
        'waiting_for_object_type',
        'waiting_for_object_id',
        'created_at',
        'updated_at',
        sql<boolean>`task.description IS NOT NULL AND btrim(task.description) <> ''`.as(
          'description_present'
        ),
        sql<boolean>`task.definition_of_done IS NOT NULL AND btrim(task.definition_of_done) <> ''`.as(
          'definition_of_done_present'
        ),
        sql<boolean>`task.next_action IS NOT NULL AND btrim(task.next_action) <> ''`.as(
          'next_action_present'
        ),
        eb
          .selectFrom('task_subtask as subtask')
          .select(sql<number>`count(*)`.as('count'))
          .whereRef('subtask.task_id', '=', 'task.id')
          .as('subtask_count'),
      ])
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.object_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!task) return

    const metadataId = await this.loadMetadataId(job)
    const source = await this.upsertSource(job, {
      source_type: 'domain_row',
      source_role: 'primary',
      source_table: 'task',
      source_id: task.id,
      source_hash: hashValue({
        title: task.title,
        status: task.status,
        priority: task.priority,
        due_date: task.due_date,
        updated_at: task.updated_at,
      }),
      source_version: 1,
      is_primary: true,
      metadata_json: {
        title: task.title,
        status: task.status,
        priority: task.priority,
        due_date: task.due_date,
        parent_task_id: task.parent_task_id,
        subtask_count: Number(task.subtask_count ?? 0),
      },
    })

    const taskTextEvidence = await this.replaceSourceTextEvidence(job, {
      objectSourceId: source.id,
      sourceTextTable: 'task',
      sourceTextId: task.id,
      text: compactLabeledText([
        ['Description', task.description],
        ['Definition of done', task.definition_of_done],
        ['Next action', task.next_action],
      ]),
      snippetKey: 'task.execution_text.preview',
      supportsFieldKeys: [
        'task.has_description',
        'task.has_definition_of_done',
        'task.has_next_action',
      ],
      extractionMethod: 'domain_row',
      qualityState: 'usable',
    })

    await this.replaceManagedFields(job, [
      'object.title',
      'object.source_kind',
      'object.created_at',
      'object.updated_at',
      'task.status',
      'task.priority',
      'task.control_state',
      'task.due_at',
      'task.parent_task_id',
      'task.company_id',
      'task.contact_id',
      'task.assignee_user_profile_id',
      'task.assigned_agent_id',
      'task.created_by_user_profile_id',
      'task.created_by_agent_id',
      'task.waiting_for_object',
      'task.has_description',
      'task.has_definition_of_done',
      'task.has_next_action',
    ])

    await this.upsertFields(job, metadataId, [
      textField('object.title', 'Title', 'Task row', task.title, source.id),
      textField('object.source_kind', 'Source kind', 'Object ref', job.source_kind, source.id),
      datetimeField('object.created_at', 'Created at', 'Task row', task.created_at, source.id),
      datetimeField('object.updated_at', 'Updated at', 'Task row', task.updated_at, source.id),
      textField('task.status', 'Task status', 'Task row', task.status, source.id),
      textField('task.priority', 'Task priority', 'Task row', task.priority, source.id),
      textField(
        'task.control_state',
        'Task control state',
        'Task row',
        task.control_state,
        source.id
      ),
      task.due_date
        ? datetimeField('task.due_at', 'Task due at', 'Task row', task.due_date, source.id)
        : null,
      textField(
        'task.parent_task_id',
        'Parent task ID',
        'Task row',
        task.parent_task_id,
        source.id
      ),
      textField('task.company_id', 'Task company ID', 'Task row', task.company_id, source.id),
      textField('task.contact_id', 'Task contact ID', 'Task row', task.person_id, source.id),
      textField(
        'task.assignee_user_profile_id',
        'Assignee user profile ID',
        'Task row',
        task.assignee_user_profile_id,
        source.id
      ),
      textField(
        'task.assigned_agent_id',
        'Assigned agent ID',
        'Task row',
        task.assigned_agent_id,
        source.id
      ),
      textField(
        'task.created_by_user_profile_id',
        'Created by user profile ID',
        'Task row',
        task.created_by_user_profile_id,
        source.id
      ),
      textField(
        'task.created_by_agent_id',
        'Created by agent ID',
        'Task row',
        task.created_by_agent_id,
        source.id
      ),
      task.waiting_for_object_type && task.waiting_for_object_id
        ? jsonField(
            'task.waiting_for_object',
            'Waiting for object',
            'Task row',
            {
              object_type: task.waiting_for_object_type,
              object_id: task.waiting_for_object_id,
            },
            source.id
          )
        : null,
      withTextEvidence(
        booleanField(
          'task.has_description',
          'Has description',
          'Task row',
          Boolean(task.description_present),
          source.id
        ),
        taskTextEvidence
      ),
      withTextEvidence(
        booleanField(
          'task.has_definition_of_done',
          'Has definition of done',
          'Task row',
          Boolean(task.definition_of_done_present),
          source.id
        ),
        taskTextEvidence
      ),
      withTextEvidence(
        booleanField(
          'task.has_next_action',
          'Has next action',
          'Task row',
          Boolean(task.next_action_present),
          source.id
        ),
        taskTextEvidence
      ),
    ])

    await this.upsertExactRelationships(job, [
      task.parent_task_id
        ? await this.buildRelationship(
            job,
            'task',
            task.parent_task_id,
            'belongs_to',
            'Parent task',
            source.id
          )
        : null,
      task.company_id
        ? await this.buildRelationship(
            job,
            'company',
            task.company_id,
            'concerns_company',
            'Task concerns company',
            source.id
          )
        : null,
      task.person_id
        ? await this.buildRelationship(
            job,
            'contact',
            task.person_id,
            'concerns_person',
            'Task concerns contact',
            source.id
          )
        : null,
    ])
  }

  private async syncNote(job: PreparedObjectMetadataJob): Promise<void> {
    const note = await this.db
      .selectFrom('notes as note')
      .leftJoin('note_folder as folder', 'folder.id', 'note.note_folder_id')
      .select((eb) => [
        'note.id',
        'note.title',
        'note.status',
        'note.pinned',
        'note.current_asset_id',
        'note.word_count',
        'note.preview_text',
        'note.created_at',
        'note.updated_at',
        'folder.name as folder_name',
        sql<boolean>`note.preview_text IS NOT NULL AND btrim(note.preview_text) <> ''`.as(
          'preview_text_present'
        ),
        eb
          .selectFrom('note_links as link')
          .select(sql<number>`count(*)`.as('count'))
          .whereRef('link.note_id', '=', 'note.id')
          .as('link_count'),
      ])
      .where('note.tenant_id', '=', job.tenant_id)
      .where('note.id', '=', job.object_id)
      .where('note.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!note) return

    const metadataId = await this.loadMetadataId(job)
    const source = await this.upsertSource(job, {
      source_type: 'domain_row',
      source_role: 'primary',
      source_table: 'notes',
      source_id: note.id,
      source_hash: hashValue({
        title: note.title,
        status: note.status,
        word_count: note.word_count,
        updated_at: note.updated_at,
      }),
      source_version: 1,
      is_primary: true,
      metadata_json: {
        title: note.title,
        status: note.status,
        pinned: note.pinned,
        word_count: note.word_count,
        folder_name: note.folder_name,
      },
    })

    const noteTextEvidence = await this.replaceSourceTextEvidence(job, {
      objectSourceId: source.id,
      sourceTextTable: 'notes',
      sourceTextId: note.id,
      text: compactLabeledText([
        ['Title', note.title],
        ['Preview', note.preview_text],
      ]),
      snippetKey: 'note.preview_text.preview',
      supportsFieldKeys: ['object.title', 'note.has_preview'],
      extractionMethod: 'domain_row',
      qualityState: note.preview_text_present ? 'usable' : 'unknown',
    })

    await this.replaceManagedFields(job, [
      'object.title',
      'object.source_kind',
      'object.created_at',
      'object.updated_at',
      'note.status',
      'note.pinned',
      'note.word_count',
      'note.folder_name',
      'note.has_preview',
      'note.link_count',
      'note.current_asset_id',
    ])
    await this.upsertFields(job, metadataId, [
      textField('object.title', 'Title', 'Note row', note.title, source.id),
      textField('object.source_kind', 'Source kind', 'Object ref', job.source_kind, source.id),
      datetimeField('object.created_at', 'Created at', 'Note row', note.created_at, source.id),
      datetimeField('object.updated_at', 'Updated at', 'Note row', note.updated_at, source.id),
      textField('note.status', 'Note status', 'Note row', note.status, source.id),
      booleanField('note.pinned', 'Pinned', 'Note row', Boolean(note.pinned), source.id),
      numberField(
        'note.word_count',
        'Word count',
        'Note row',
        Number(note.word_count ?? 0),
        source.id
      ),
      textField('note.folder_name', 'Folder name', 'Note folder', note.folder_name, source.id),
      withTextEvidence(
        booleanField(
          'note.has_preview',
          'Has preview',
          'Note row',
          Boolean(note.preview_text_present),
          source.id
        ),
        noteTextEvidence
      ),
      numberField(
        'note.link_count',
        'Link count',
        'Note links',
        Number(note.link_count ?? 0),
        source.id
      ),
      textField(
        'note.current_asset_id',
        'Current asset ID',
        'Note row',
        note.current_asset_id,
        source.id
      ),
    ])

    const links = await this.db
      .selectFrom('note_links')
      .select(['entity_type', 'entity_id', 'link_type', 'confidence_score'])
      .where('tenant_id', '=', job.tenant_id)
      .where('note_id', '=', job.object_id)
      .execute()
    await this.upsertExactRelationships(
      job,
      await Promise.all(
        links.map((link) =>
          this.buildRelationship(
            job,
            link.entity_type,
            link.entity_id,
            'linked_to',
            `Note ${link.link_type}`,
            source.id,
            scoreToPercent(link.confidence_score, 75)
          )
        )
      )
    )
  }

  private async syncCalendarEvent(job: PreparedObjectMetadataJob): Promise<void> {
    const event = await this.db
      .selectFrom('calendar_event as event')
      .select((eb) => [
        'event.id',
        'event.source_provider',
        'event.source_account_id',
        'event.source_object_id',
        'event.calendar_container_id',
        'event.title',
        'event.description',
        'event.status',
        'event.is_all_day',
        'event.start_time',
        'event.end_time',
        'event.start_date',
        'event.end_date',
        'event.created_at',
        'event.updated_at',
        sql<boolean>`event.description IS NOT NULL AND btrim(event.description) <> ''`.as(
          'description_present'
        ),
        sql<boolean>`event.location IS NOT NULL AND btrim(event.location) <> ''`.as(
          'location_present'
        ),
        sql<boolean>`event.conference IS NOT NULL AND event.conference <> '{}'::jsonb`.as(
          'conference_present'
        ),
        eb
          .selectFrom('calendar_attendee as attendee')
          .select(sql<number>`count(*)`.as('count'))
          .whereRef('attendee.calendar_event_id', '=', 'event.id')
          .as('attendee_count'),
        eb
          .selectFrom('calendar_attendee as attendee')
          .select(sql<number>`count(*)`.as('count'))
          .whereRef('attendee.calendar_event_id', '=', 'event.id')
          .where('attendee.is_organizer', '=', true)
          .as('organizer_count'),
      ])
      .where('event.tenant_id', '=', job.tenant_id)
      .where('event.id', '=', job.object_id)
      .where('event.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!event) return

    const metadataId = await this.loadMetadataId(job)
    const source = await this.upsertSource(job, {
      source_type: 'calendar_provider_event',
      source_role: 'primary',
      source_table: 'calendar_event',
      source_id: event.id,
      source_provider: event.source_provider,
      source_external_id: event.source_object_id,
      source_hash: hashValue({
        source_object_id: event.source_object_id,
        title: event.title,
        start_time: event.start_time,
        start_date: event.start_date,
        updated_at: event.updated_at,
      }),
      source_version: 1,
      is_primary: true,
      metadata_json: {
        title: event.title,
        status: event.status,
        source_provider: event.source_provider,
        calendar_container_id: event.calendar_container_id,
      },
    })
    const startDate = event.start_time ?? (event.start_date ? new Date(event.start_date) : null)
    const endDate = event.end_time ?? (event.end_date ? new Date(event.end_date) : null)
    const calendarTextEvidence = await this.replaceSourceTextEvidence(job, {
      objectSourceId: source.id,
      sourceTextTable: 'calendar_event',
      sourceTextId: event.id,
      text: compactLabeledText([
        ['Title', event.title],
        ['Description', event.description],
      ]),
      snippetKey: 'calendar.description.preview',
      supportsFieldKeys: ['object.title', 'calendar.description_present'],
      extractionMethod: 'calendar_provider',
      qualityState: event.description_present ? 'usable' : 'unknown',
    })

    await this.replaceManagedFields(job, [
      'object.title',
      'object.source_kind',
      'object.created_at',
      'object.updated_at',
      'calendar.start_at',
      'calendar.end_at',
      'calendar.status',
      'calendar.is_all_day',
      'calendar.location_present',
      'calendar.description_present',
      'calendar.conference_present',
      'calendar.attendee_count',
      'calendar.organizer_present',
      'calendar.source_provider',
      'calendar.calendar_id',
    ])
    await this.upsertFields(job, metadataId, [
      textField('object.title', 'Title', 'Calendar event', event.title, source.id),
      textField('object.source_kind', 'Source kind', 'Object ref', job.source_kind, source.id),
      datetimeField(
        'object.created_at',
        'Created at',
        'Calendar event',
        event.created_at,
        source.id
      ),
      datetimeField(
        'object.updated_at',
        'Updated at',
        'Calendar event',
        event.updated_at,
        source.id
      ),
      startDate
        ? datetimeField('calendar.start_at', 'Starts at', 'Calendar event', startDate, source.id)
        : null,
      endDate
        ? datetimeField('calendar.end_at', 'Ends at', 'Calendar event', endDate, source.id)
        : null,
      textField('calendar.status', 'Calendar status', 'Calendar event', event.status, source.id),
      booleanField(
        'calendar.is_all_day',
        'All day',
        'Calendar event',
        Boolean(event.is_all_day),
        source.id
      ),
      booleanField(
        'calendar.location_present',
        'Location present',
        'Calendar event',
        Boolean(event.location_present),
        source.id
      ),
      withTextEvidence(
        booleanField(
          'calendar.description_present',
          'Description present',
          'Calendar event',
          Boolean(event.description_present),
          source.id
        ),
        calendarTextEvidence
      ),
      booleanField(
        'calendar.conference_present',
        'Conference present',
        'Calendar event',
        Boolean(event.conference_present),
        source.id
      ),
      numberField(
        'calendar.attendee_count',
        'Attendee count',
        'Calendar attendee',
        Number(event.attendee_count ?? 0),
        source.id
      ),
      booleanField(
        'calendar.organizer_present',
        'Organizer present',
        'Calendar attendee',
        Number(event.organizer_count ?? 0) > 0,
        source.id
      ),
      textField(
        'calendar.source_provider',
        'Calendar source provider',
        'Calendar event',
        event.source_provider,
        source.id
      ),
      textField(
        'calendar.calendar_id',
        'Calendar ID',
        'Calendar event',
        event.calendar_container_id,
        source.id
      ),
    ])

    const attendees = await this.db
      .selectFrom('calendar_attendee')
      .select(['name', 'email', 'role', 'is_organizer'])
      .where('calendar_event_id', '=', job.object_id)
      .limit(25)
      .execute()
    await this.replaceManagedRelationCandidates(
      job,
      attendees
        .filter((attendee) => attendee.email || attendee.name)
        .map((attendee) => ({
          relationType: attendee.is_organizer ? 'owned_by' : 'has_attendee',
          relationLabel: attendee.is_organizer ? 'Organizer candidate' : 'Attendee candidate',
          targetObjectType: 'contact',
          targetLabel: attendee.email || attendee.name || 'Unknown attendee',
          confidenceScore: attendee.email ? 70 : 45,
          evidence: {
            managed_by: 'db_int_08',
            source: 'calendar_attendee',
            email: attendee.email,
            name: attendee.name,
            role: attendee.role,
          },
        }))
    )
  }

  private async syncEmailMessage(job: PreparedObjectMetadataJob): Promise<void> {
    const message = await this.db
      .selectFrom('email_message')
      .select([
        'id',
        'thread_id',
        'source_provider',
        'source_account_id',
        'source_object_id',
        'provider_message_id',
        'provider_thread_id',
        'subject',
        'subject_normalized',
        'snippet',
        'body_clean_text',
        'body_hash',
        'body_text',
        'from_name',
        'from_email_norm',
        'to_emails_norm',
        'cc_emails_norm',
        'direction',
        'received_at',
        'sent_at',
        'has_attachments',
        'importance',
        'language',
        'is_auto_generated',
        'ingested_at as created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.object_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!message) return

    const metadataId = await this.loadMetadataId(job)
    const source = await this.upsertSource(job, {
      source_type: 'email_message',
      source_role: 'primary',
      source_table: 'email_message',
      source_id: message.id,
      source_provider: message.source_provider,
      source_external_id: message.source_object_id,
      source_hash: hashValue({
        provider_message_id: message.provider_message_id,
        subject: message.subject,
        received_at: message.received_at,
        updated_at: message.updated_at,
      }),
      source_version: 1,
      is_primary: true,
      metadata_json: {
        subject: message.subject,
        source_provider: message.source_provider,
        source_account_id: message.source_account_id,
        provider_thread_id: message.provider_thread_id,
        has_attachments: message.has_attachments,
      },
    })

    const emailTextEvidence = await this.replaceSourceTextEvidence(job, {
      objectSourceId: source.id,
      sourceTextTable: 'email_message',
      sourceTextId: message.id,
      text: compactLabeledText([
        ['Subject', message.subject],
        ['Snippet', message.snippet],
        ['Body', message.body_clean_text ?? message.body_text],
      ]),
      snippetKey: 'email.body.preview',
      supportsFieldKeys: ['email.subject'],
      extractionMethod: 'email_message',
      qualityState:
        message.body_clean_text || message.body_text || message.snippet ? 'usable' : 'unknown',
    })
    await this.replaceEmailCleanBodySegments(job, {
      objectSourceId: source.id,
      sourceTextId: message.id,
      text: message.body_clean_text,
      bodyHash: message.body_hash,
    })

    await this.replaceManagedFields(job, [
      'object.title',
      'object.source_kind',
      'object.created_at',
      'object.updated_at',
      'email.subject',
      'email.thread_subject',
      'email.direction',
      'email.received_at',
      'email.sent_at',
      'email.has_attachments',
      'email.importance',
      'email.language',
      'email.from_name',
      'email.from_email',
      'email.to_emails',
      'email.cc_emails',
      'email.is_auto_generated',
    ])
    await this.upsertFields(job, metadataId, [
      textField('object.title', 'Title', 'Email message', message.subject, source.id),
      textField('object.source_kind', 'Source kind', 'Object ref', job.source_kind, source.id),
      datetimeField(
        'object.created_at',
        'Created at',
        'Email message',
        message.created_at,
        source.id
      ),
      datetimeField(
        'object.updated_at',
        'Updated at',
        'Email message',
        message.updated_at,
        source.id
      ),
      withTextEvidence(
        textField('email.subject', 'Email subject', 'Email message', message.subject, source.id),
        emailTextEvidence
      ),
      textField(
        'email.thread_subject',
        'Thread subject',
        'Email message',
        message.subject_normalized,
        source.id
      ),
      textField(
        'email.direction',
        'Email direction',
        'Email message',
        message.direction,
        source.id
      ),
      message.received_at
        ? datetimeField(
            'email.received_at',
            'Email received at',
            'Email message',
            message.received_at,
            source.id
          )
        : null,
      message.sent_at
        ? datetimeField(
            'email.sent_at',
            'Email sent at',
            'Email message',
            message.sent_at,
            source.id
          )
        : null,
      booleanField(
        'email.has_attachments',
        'Has attachments',
        'Email message',
        Boolean(message.has_attachments),
        source.id
      ),
      textField(
        'email.importance',
        'Email importance',
        'Email message',
        message.importance,
        source.id
      ),
      textField('email.language', 'Email language', 'Email message', message.language, source.id),
      textField('email.from_name', 'Sender name', 'Email message', message.from_name, source.id),
      textField(
        'email.from_email',
        'Sender email',
        'Email message',
        message.from_email_norm,
        source.id
      ),
      jsonField(
        'email.to_emails',
        'Recipient emails',
        'Email message',
        normalizeArray(message.to_emails_norm),
        source.id
      ),
      jsonField(
        'email.cc_emails',
        'CC emails',
        'Email message',
        normalizeArray(message.cc_emails_norm),
        source.id
      ),
      booleanField(
        'email.is_auto_generated',
        'Auto-generated email',
        'Email message',
        Boolean(message.is_auto_generated),
        source.id
      ),
    ])

    await this.upsertExactRelationships(job, [
      message.thread_id
        ? await this.buildRelationship(
            job,
            'email_thread',
            message.thread_id,
            'belongs_to',
            'Email belongs to thread',
            source.id
          )
        : null,
    ])

    const attachments = await this.db
      .selectFrom('email_attachment')
      .select(['id', 'asset_id', 'asset_version_id', 'filename'])
      .where('tenant_id', '=', job.tenant_id)
      .where('email_message_id', '=', job.object_id)
      .where('deleted_at', 'is', null)
      .execute()
    const attachmentRelationships: Array<Awaited<ReturnType<typeof this.buildRelationship>>> = []
    for (const attachment of attachments) {
      if (!attachment.asset_id) continue
      const assetEdge = await this.buildRelationship(
        job,
        'asset',
        attachment.asset_id,
        'attached_to',
        'Email attached to asset',
        source.id,
        95,
        {
          email_attachment_id: attachment.id,
          asset_version_id: attachment.asset_version_id,
          filename: attachment.filename,
        }
      )
      attachmentRelationships.push(assetEdge)
      if (assetEdge) {
        await this.proposeExactRelationship({
          tenantId: job.tenant_id,
          sourceObjectRefId: assetEdge.targetObjectRefId,
          targetObjectRefId: job.object_ref_id,
          relationshipType: 'attachment_of',
          relationshipLabel: 'Asset attachment of email',
          sourceMethod: 'deterministic',
          confidenceScore: 95,
          evidenceRefs: [
            {
              managed_by: 'db_int_08',
              object_source_id: source.id,
              email_attachment_id: attachment.id,
              source_object_ref_id: assetEdge.targetObjectRefId,
              target_object_ref_id: job.object_ref_id,
            },
          ],
        })
      }
    }
    await this.upsertExactRelationships(job, attachmentRelationships)
  }

  private async syncEmailThread(job: PreparedObjectMetadataJob): Promise<void> {
    const thread = await this.db
      .selectFrom('email_thread')
      .select([
        'id',
        'source_provider',
        'source_account_id',
        'source_object_id',
        'provider_thread_id',
        'subject_norm',
        'subject_canonical',
        'first_message_id',
        'last_message_id',
        'last_message_at',
        'message_count',
        'participant_count',
        'thread_status',
        'waiting_on',
        'primary_counterparty_domain',
        'last_direction',
        'created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.object_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!thread) return

    const metadataId = await this.loadMetadataId(job)
    const source = await this.upsertSource(job, {
      source_type: 'email_thread',
      source_role: 'primary',
      source_table: 'email_thread',
      source_id: thread.id,
      source_provider: thread.source_provider,
      source_external_id: thread.source_object_id,
      source_hash: hashValue({
        provider_thread_id: thread.provider_thread_id,
        subject: thread.subject_canonical ?? thread.subject_norm,
        last_message_at: thread.last_message_at,
        updated_at: thread.updated_at,
      }),
      source_version: 1,
      is_primary: true,
      metadata_json: {
        subject: thread.subject_canonical ?? thread.subject_norm,
        source_provider: thread.source_provider,
        source_account_id: thread.source_account_id,
        provider_thread_id: thread.provider_thread_id,
        first_message_id: thread.first_message_id,
        last_message_id: thread.last_message_id,
      },
    })

    await this.replaceManagedFields(job, [
      'object.title',
      'object.source_kind',
      'object.created_at',
      'object.updated_at',
      'email_thread.subject',
      'email_thread.message_count',
      'email_thread.status',
      'email_thread.waiting_on',
      'email_thread.last_message_at',
      'email_thread.participant_count',
      'email_thread.primary_counterparty_domain',
      'email_thread.last_direction',
    ])
    await this.upsertFields(job, metadataId, [
      textField(
        'object.title',
        'Title',
        'Email thread',
        thread.subject_canonical ?? thread.subject_norm,
        source.id
      ),
      textField('object.source_kind', 'Source kind', 'Object ref', job.source_kind, source.id),
      datetimeField(
        'object.created_at',
        'Created at',
        'Email thread',
        thread.created_at,
        source.id
      ),
      datetimeField(
        'object.updated_at',
        'Updated at',
        'Email thread',
        thread.updated_at,
        source.id
      ),
      textField(
        'email_thread.subject',
        'Thread subject',
        'Email thread',
        thread.subject_canonical ?? thread.subject_norm,
        source.id
      ),
      numberField(
        'email_thread.message_count',
        'Thread message count',
        'Email thread',
        Number(thread.message_count ?? 0),
        source.id
      ),
      textField(
        'email_thread.status',
        'Thread status',
        'Email thread',
        thread.thread_status,
        source.id
      ),
      textField(
        'email_thread.waiting_on',
        'Thread waiting on',
        'Email thread',
        thread.waiting_on,
        source.id
      ),
      datetimeField(
        'email_thread.last_message_at',
        'Last message at',
        'Email thread',
        thread.last_message_at,
        source.id
      ),
      numberField(
        'email_thread.participant_count',
        'Participant count',
        'Email thread',
        Number(thread.participant_count ?? 0),
        source.id
      ),
      textField(
        'email_thread.primary_counterparty_domain',
        'Primary counterparty domain',
        'Email thread',
        thread.primary_counterparty_domain,
        source.id
      ),
      textField(
        'email_thread.last_direction',
        'Last direction',
        'Email thread',
        thread.last_direction,
        source.id
      ),
    ])
  }

  private async syncContact(job: PreparedObjectMetadataJob): Promise<void> {
    const contact = await this.db
      .selectFrom('contact')
      .select([
        'id',
        'title_before',
        'first_name',
        'last_name',
        'title_after',
        'nickname',
        'formality',
        'preferred_language',
        'gender',
        'linkedin_url',
        'contacts',
        'tags',
        'notes',
        'created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.object_id)
      .executeTakeFirst()
    if (!contact) return

    const fullName = compactName([
      contact.title_before,
      contact.first_name,
      contact.last_name,
      contact.title_after,
    ])
    const email = objectTextValue(contact.contacts, 'email')
    const phone = objectTextValue(contact.contacts, 'phone')
    const metadataId = await this.loadMetadataId(job)
    const source = await this.upsertSource(job, {
      source_type: 'domain_row',
      source_role: 'primary',
      source_table: 'contact',
      source_id: contact.id,
      source_hash: hashValue({
        first_name: contact.first_name,
        last_name: contact.last_name,
        nickname: contact.nickname,
        contacts: contact.contacts,
        updated_at: contact.updated_at,
      }),
      source_version: 1,
      is_primary: true,
      metadata_json: {
        full_name: fullName,
        email_present: Boolean(email),
        phone_present: Boolean(phone),
        formality: contact.formality,
        preferred_language: contact.preferred_language,
        tag_count: objectKeyCount(contact.tags),
        notes_present: Boolean(textOrNull(contact.notes)),
      },
    })
    const identityEvidence = await this.replaceSourceTextEvidence(job, {
      objectSourceId: source.id,
      sourceTextTable: 'contact',
      sourceTextId: contact.id,
      text: compactLabeledText([
        ['Name', fullName],
        ['Email', email],
        ['Phone', phone],
        ['Nickname', contact.nickname],
      ]),
      snippetKey: 'contact.identity.preview',
      supportsFieldKeys: ['person.full_name', 'person.email', 'person.phone'],
      extractionMethod: 'domain_row',
      qualityState: fullName || email ? 'usable' : 'unknown',
    })

    const managedFields = [
      'object.title',
      'object.source_kind',
      'object.created_at',
      'object.updated_at',
      'person.full_name',
      'person.first_name',
      'person.last_name',
      'person.email',
      'person.phone',
      'person.formality',
      'person.preferred_language',
      'person.nickname',
      'person.linkedin_url',
      'contact.company_count',
    ]
    await this.replaceManagedFields(job, managedFields)

    const companyLinks = await this.db
      .selectFrom('contact_company')
      .select(['company_id', 'role_title', 'department', 'is_primary', 'is_current'])
      .where('tenant_id', '=', job.tenant_id)
      .where('contact_id', '=', job.object_id)
      .execute()
    await this.upsertFields(job, metadataId, [
      textField('object.title', 'Title', 'Contact row', fullName ?? contact.nickname, source.id),
      textField('object.source_kind', 'Source kind', 'Object ref', job.source_kind, source.id),
      datetimeField(
        'object.created_at',
        'Created at',
        'Contact row',
        contact.created_at,
        source.id
      ),
      datetimeField(
        'object.updated_at',
        'Updated at',
        'Contact row',
        contact.updated_at,
        source.id
      ),
      withTextEvidence(
        textField('person.full_name', 'Full name', 'Contact row', fullName, source.id),
        identityEvidence
      ),
      textField('person.first_name', 'First name', 'Contact row', contact.first_name, source.id),
      textField('person.last_name', 'Last name', 'Contact row', contact.last_name, source.id),
      withTextEvidence(
        textField('person.email', 'Email', 'Contact contacts', email, source.id),
        identityEvidence
      ),
      withTextEvidence(
        textField('person.phone', 'Phone', 'Contact contacts', phone, source.id),
        identityEvidence
      ),
      textField('person.formality', 'Formality', 'Contact row', contact.formality, source.id),
      textField(
        'person.preferred_language',
        'Preferred language',
        'Contact row',
        contact.preferred_language,
        source.id
      ),
      textField('person.nickname', 'Nickname', 'Contact row', contact.nickname, source.id),
      textField(
        'person.linkedin_url',
        'LinkedIn URL',
        'Contact row',
        contact.linkedin_url,
        source.id
      ),
      numberField(
        'contact.company_count',
        'Linked company count',
        'Contact-company links',
        companyLinks.length,
        source.id
      ),
    ])

    await this.upsertExactRelationships(
      job,
      await Promise.all(
        companyLinks
          .filter((link) => link.company_id && link.is_current !== false)
          .map((link) =>
            this.buildRelationship(
              job,
              'company',
              link.company_id,
              'belongs_to',
              link.is_primary ? 'Primary company' : 'Company affiliation',
              source.id,
              link.is_primary ? 95 : 85,
              {
                source_table: 'contact_company',
                role_title: link.role_title,
                department: link.department,
                is_primary: link.is_primary,
              }
            )
          )
      )
    )
  }

  private async syncCompany(job: PreparedObjectMetadataJob): Promise<void> {
    const company = await this.db
      .selectFrom('company')
      .select([
        'id',
        'name',
        'industry',
        'website',
        'size',
        'contacts',
        'metadata',
        'created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.object_id)
      .executeTakeFirst()
    if (!company) return

    const domain = domainFromUrl(company.website)
    const metadataId = await this.loadMetadataId(job)
    const source = await this.upsertSource(job, {
      source_type: 'domain_row',
      source_role: 'primary',
      source_table: 'company',
      source_id: company.id,
      source_hash: hashValue({
        name: company.name,
        industry: company.industry,
        website: company.website,
        size: company.size,
        contacts: company.contacts,
        updated_at: company.updated_at,
      }),
      source_version: 1,
      is_primary: true,
      metadata_json: {
        name: company.name,
        industry: company.industry,
        domain,
        size: company.size,
        contact_metadata_keys: Object.keys((company.contacts ?? {}) as Record<string, unknown>),
        metadata_key_count: objectKeyCount(company.metadata),
      },
    })
    const identityEvidence = await this.replaceSourceTextEvidence(job, {
      objectSourceId: source.id,
      sourceTextTable: 'company',
      sourceTextId: company.id,
      text: compactLabeledText([
        ['Name', company.name],
        ['Website', company.website],
        ['Industry', company.industry],
        ['Size', company.size],
      ]),
      snippetKey: 'company.identity.preview',
      supportsFieldKeys: ['company.name', 'company.domain', 'company.website'],
      extractionMethod: 'domain_row',
      qualityState: company.name ? 'usable' : 'unknown',
    })
    const contactLinks = await this.db
      .selectFrom('contact_company')
      .select(['contact_id', 'role_title', 'department', 'is_primary', 'is_current'])
      .where('tenant_id', '=', job.tenant_id)
      .where('company_id', '=', job.object_id)
      .execute()

    await this.replaceManagedFields(job, [
      'object.title',
      'object.source_kind',
      'object.created_at',
      'object.updated_at',
      'company.name',
      'company.domain',
      'company.website',
      'company.industry',
      'company.size',
      'company.contact_count',
    ])
    await this.upsertFields(job, metadataId, [
      withTextEvidence(
        textField('object.title', 'Title', 'Company row', company.name, source.id),
        identityEvidence
      ),
      textField('object.source_kind', 'Source kind', 'Object ref', job.source_kind, source.id),
      datetimeField(
        'object.created_at',
        'Created at',
        'Company row',
        company.created_at,
        source.id
      ),
      datetimeField(
        'object.updated_at',
        'Updated at',
        'Company row',
        company.updated_at,
        source.id
      ),
      withTextEvidence(
        textField('company.name', 'Company name', 'Company row', company.name, source.id),
        identityEvidence
      ),
      withTextEvidence(
        textField('company.domain', 'Company domain', 'Company website', domain, source.id),
        identityEvidence
      ),
      textField('company.website', 'Company website', 'Company row', company.website, source.id),
      textField('company.industry', 'Company industry', 'Company row', company.industry, source.id),
      textField('company.size', 'Company size', 'Company row', company.size, source.id),
      numberField(
        'company.contact_count',
        'Linked contact count',
        'Contact-company links',
        contactLinks.length,
        source.id
      ),
    ])

    await this.replaceManagedRelationCandidates(
      job,
      contactLinks
        .filter((link) => link.contact_id && link.is_current !== false)
        .map((link) => ({
          relationType: 'concerns_person',
          relationLabel: link.is_primary
            ? 'Primary contact candidate'
            : 'Company contact candidate',
          targetObjectType: 'contact',
          targetObjectId: link.contact_id,
          targetLabel: link.role_title ?? link.department ?? 'Company contact',
          confidenceScore: link.is_primary ? 80 : 70,
          evidence: {
            source_table: 'contact_company',
            contact_id: link.contact_id,
            role_title: link.role_title,
            department: link.department,
            is_primary: link.is_primary,
          },
        }))
    )
  }

  private async syncInitiative(job: PreparedObjectMetadataJob): Promise<void> {
    const initiative = await this.db
      .selectFrom('initiative')
      .select([
        'id',
        'hat_id',
        'name',
        'code',
        'definition',
        'status',
        'type',
        'owner_person_id',
        'lead_agent_id',
        'strategic_theme_id',
        'start_date',
        'target_date',
        'estimated_weeks',
        'notes',
        'mission_title',
        'mission_statement',
        'mission_success_criteria',
        'mission_support_mode',
        'mission_energy_profile',
        'budget_planned',
        'resource_alloc_pct',
        'risk_level',
        'priority',
        'created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.object_id)
      .executeTakeFirst()
    if (!initiative) return

    const [metadataId, counts] = await Promise.all([
      this.loadMetadataId(job),
      Promise.all([
        this.db
          .selectFrom('initiative_goal')
          .select(({ fn }) => fn.countAll<number>().as('count'))
          .where('tenant_id', '=', job.tenant_id)
          .where('initiative_id', '=', job.object_id)
          .executeTakeFirst(),
        this.db
          .selectFrom('initiative_deliverable')
          .select(({ fn }) => fn.countAll<number>().as('count'))
          .where('tenant_id', '=', job.tenant_id)
          .where('initiative_id', '=', job.object_id)
          .executeTakeFirst(),
      ]),
    ])
    const goalCount = Number(counts[0]?.count ?? 0)
    const deliverableCount = Number(counts[1]?.count ?? 0)
    const source = await this.upsertSource(job, {
      source_type: 'domain_row',
      source_role: 'primary',
      source_table: 'initiative',
      source_id: initiative.id,
      source_hash: hashValue({
        name: initiative.name,
        code: initiative.code,
        status: initiative.status,
        owner_person_id: initiative.owner_person_id,
        target_date: initiative.target_date,
        updated_at: initiative.updated_at,
      }),
      source_version: 1,
      is_primary: true,
      metadata_json: {
        name: initiative.name,
        code: initiative.code,
        status: initiative.status,
        type: initiative.type,
        owner_person_id: initiative.owner_person_id,
        lead_agent_id: initiative.lead_agent_id,
        goal_count: goalCount,
        deliverable_count: deliverableCount,
        definition_present: Boolean(textOrNull(initiative.definition)),
        mission_present: Boolean(textOrNull(initiative.mission_statement)),
        notes_present: Boolean(textOrNull(initiative.notes)),
      },
    })
    const initiativeEvidence = await this.replaceSourceTextEvidence(job, {
      objectSourceId: source.id,
      sourceTextTable: 'initiative',
      sourceTextId: initiative.id,
      text: compactLabeledText([
        ['Name', initiative.name],
        ['Code', initiative.code],
        ['Mission title', initiative.mission_title],
        ['Status', initiative.status],
        ['Type', initiative.type],
      ]),
      snippetKey: 'initiative.identity.preview',
      supportsFieldKeys: ['initiative.name', 'initiative.code', 'initiative.status'],
      extractionMethod: 'domain_row',
      qualityState: initiative.name ? 'usable' : 'unknown',
    })

    await this.replaceManagedFields(job, [
      'object.title',
      'object.source_kind',
      'object.created_at',
      'object.updated_at',
      'initiative.name',
      'initiative.code',
      'initiative.status',
      'initiative.type',
      'initiative.owner_person_id',
      'initiative.lead_agent_id',
      'initiative.start_date',
      'initiative.target_date',
      'initiative.priority',
      'initiative.risk_level',
      'initiative.goal_count',
      'initiative.deliverable_count',
      'initiative.has_definition',
      'initiative.has_mission',
    ])
    await this.upsertFields(job, metadataId, [
      withTextEvidence(
        textField('object.title', 'Title', 'Initiative row', initiative.name, source.id),
        initiativeEvidence
      ),
      textField('object.source_kind', 'Source kind', 'Object ref', job.source_kind, source.id),
      datetimeField(
        'object.created_at',
        'Created at',
        'Initiative row',
        initiative.created_at,
        source.id
      ),
      datetimeField(
        'object.updated_at',
        'Updated at',
        'Initiative row',
        initiative.updated_at,
        source.id
      ),
      withTextEvidence(
        textField(
          'initiative.name',
          'Initiative name',
          'Initiative row',
          initiative.name,
          source.id
        ),
        initiativeEvidence
      ),
      withTextEvidence(
        textField(
          'initiative.code',
          'Initiative code',
          'Initiative row',
          initiative.code,
          source.id
        ),
        initiativeEvidence
      ),
      textField(
        'initiative.status',
        'Initiative status',
        'Initiative row',
        initiative.status,
        source.id
      ),
      textField('initiative.type', 'Initiative type', 'Initiative row', initiative.type, source.id),
      textField(
        'initiative.owner_person_id',
        'Owner person ID',
        'Initiative row',
        initiative.owner_person_id,
        source.id
      ),
      textField(
        'initiative.lead_agent_id',
        'Lead agent ID',
        'Initiative row',
        initiative.lead_agent_id,
        source.id
      ),
      dateLikeField(
        'initiative.start_date',
        'Start date',
        'Initiative row',
        initiative.start_date,
        source.id
      ),
      dateLikeField(
        'initiative.target_date',
        'Target date',
        'Initiative row',
        initiative.target_date,
        source.id
      ),
      numberField(
        'initiative.priority',
        'Initiative priority',
        'Initiative row',
        Number(initiative.priority ?? NaN),
        source.id
      ),
      textField(
        'initiative.risk_level',
        'Risk level',
        'Initiative row',
        initiative.risk_level,
        source.id
      ),
      numberField('initiative.goal_count', 'Goal count', 'Initiative goals', goalCount, source.id),
      numberField(
        'initiative.deliverable_count',
        'Deliverable count',
        'Initiative deliverables',
        deliverableCount,
        source.id
      ),
      booleanField(
        'initiative.has_definition',
        'Has definition',
        'Initiative row',
        Boolean(textOrNull(initiative.definition)),
        source.id
      ),
      booleanField(
        'initiative.has_mission',
        'Has mission',
        'Initiative row',
        Boolean(textOrNull(initiative.mission_statement)),
        source.id
      ),
    ])

    await this.upsertExactRelationships(job, [
      initiative.owner_person_id
        ? await this.buildRelationship(
            job,
            'contact',
            initiative.owner_person_id,
            'owned_by',
            'Initiative owner',
            source.id
          )
        : null,
    ])
    await this.replaceManagedRelationCandidates(
      job,
      [
        initiative.lead_agent_id
          ? {
              relationType: 'handled_by',
              relationLabel: 'Lead agent candidate',
              targetObjectType: 'agent',
              targetObjectId: initiative.lead_agent_id,
              targetLabel: `Agent ${initiative.lead_agent_id}`,
              confidenceScore: 70,
              evidence: { source_table: 'initiative', field_key: 'initiative.lead_agent_id' },
            }
          : null,
      ].filter((item): item is ManagedRelationCandidateInput => Boolean(item))
    )
  }

  private async syncInitiativeGoal(job: PreparedObjectMetadataJob): Promise<void> {
    const goal = await this.db
      .selectFrom('initiative_goal as goal')
      .leftJoin('initiative_goal_current as current', 'current.goal_id', 'goal.id')
      .select([
        'goal.id',
        'goal.hat_id',
        'goal.initiative_id',
        'goal.title',
        'goal.status',
        'goal.priority',
        'goal.start_date',
        'goal.end_date',
        'goal.metric_id',
        'goal.target_value',
        'goal.notes',
        'goal.mission_title',
        'goal.mission_statement',
        'goal.mission_next_move',
        'goal.created_at',
        'goal.updated_at',
        'current.current_value',
      ])
      .where('goal.tenant_id', '=', job.tenant_id)
      .where('goal.id', '=', job.object_id)
      .executeTakeFirst()
    if (!goal) return

    const metadataId = await this.loadMetadataId(job)
    const source = await this.upsertSource(job, {
      source_type: 'domain_row',
      source_role: 'primary',
      source_table: 'initiative_goal',
      source_id: goal.id,
      source_hash: hashValue({
        title: goal.title,
        status: goal.status,
        priority: goal.priority,
        current_value: goal.current_value,
        updated_at: goal.updated_at,
      }),
      source_version: 1,
      is_primary: true,
      metadata_json: {
        title: goal.title,
        initiative_id: goal.initiative_id,
        status: goal.status,
        priority: goal.priority,
        metric_id: goal.metric_id,
        notes_present: Boolean(textOrNull(goal.notes)),
        mission_present: Boolean(textOrNull(goal.mission_statement)),
      },
    })
    const goalEvidence = await this.replaceSourceTextEvidence(job, {
      objectSourceId: source.id,
      sourceTextTable: 'initiative_goal',
      sourceTextId: goal.id,
      text: compactLabeledText([
        ['Title', goal.title],
        ['Mission title', goal.mission_title],
        ['Next move', goal.mission_next_move],
        ['Status', goal.status],
      ]),
      snippetKey: 'initiative_goal.identity.preview',
      supportsFieldKeys: ['initiative_goal.title', 'initiative_goal.status'],
      extractionMethod: 'domain_row',
      qualityState: goal.title ? 'usable' : 'unknown',
    })

    await this.replaceManagedFields(job, [
      'object.title',
      'object.source_kind',
      'object.created_at',
      'object.updated_at',
      'initiative_goal.title',
      'initiative_goal.status',
      'initiative_goal.priority',
      'initiative_goal.start_date',
      'initiative_goal.end_date',
      'initiative_goal.metric_id',
      'initiative_goal.target_value',
      'initiative_goal.current_value',
      'initiative_goal.has_next_move',
    ])
    await this.upsertFields(job, metadataId, [
      withTextEvidence(
        textField('object.title', 'Title', 'Initiative goal row', goal.title, source.id),
        goalEvidence
      ),
      textField('object.source_kind', 'Source kind', 'Object ref', job.source_kind, source.id),
      datetimeField(
        'object.created_at',
        'Created at',
        'Initiative goal row',
        goal.created_at,
        source.id
      ),
      datetimeField(
        'object.updated_at',
        'Updated at',
        'Initiative goal row',
        goal.updated_at,
        source.id
      ),
      withTextEvidence(
        textField(
          'initiative_goal.title',
          'Goal title',
          'Initiative goal row',
          goal.title,
          source.id
        ),
        goalEvidence
      ),
      textField(
        'initiative_goal.status',
        'Goal status',
        'Initiative goal row',
        goal.status,
        source.id
      ),
      numberField(
        'initiative_goal.priority',
        'Goal priority',
        'Initiative goal row',
        Number(goal.priority ?? NaN),
        source.id
      ),
      dateLikeField(
        'initiative_goal.start_date',
        'Goal start date',
        'Initiative goal row',
        goal.start_date,
        source.id
      ),
      dateLikeField(
        'initiative_goal.end_date',
        'Goal end date',
        'Initiative goal row',
        goal.end_date,
        source.id
      ),
      textField(
        'initiative_goal.metric_id',
        'Metric ID',
        'Initiative goal row',
        goal.metric_id,
        source.id
      ),
      textField(
        'initiative_goal.target_value',
        'Target value',
        'Initiative goal row',
        goal.target_value,
        source.id
      ),
      textField(
        'initiative_goal.current_value',
        'Current value',
        'Initiative goal current',
        goal.current_value,
        source.id
      ),
      booleanField(
        'initiative_goal.has_next_move',
        'Has next move',
        'Initiative goal row',
        Boolean(textOrNull(goal.mission_next_move)),
        source.id
      ),
    ])

    await this.upsertExactRelationships(job, [
      await this.buildRelationship(
        job,
        'initiative',
        goal.initiative_id,
        'belongs_to',
        'Goal belongs to initiative',
        source.id
      ),
    ])
  }

  private async syncInitiativeDeliverable(job: PreparedObjectMetadataJob): Promise<void> {
    const deliverable = await this.db
      .selectFrom('initiative_deliverable')
      .select([
        'id',
        'initiative_id',
        'title',
        'description',
        'status',
        'due_date',
        'owner_person_id',
        'owner_agent_id',
        'sort_order',
        'created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.object_id)
      .executeTakeFirst()
    if (!deliverable) return

    const metadataId = await this.loadMetadataId(job)
    const source = await this.upsertSource(job, {
      source_type: 'domain_row',
      source_role: 'primary',
      source_table: 'initiative_deliverable',
      source_id: deliverable.id,
      source_hash: hashValue({
        title: deliverable.title,
        status: deliverable.status,
        due_date: deliverable.due_date,
        owner_person_id: deliverable.owner_person_id,
        updated_at: deliverable.updated_at,
      }),
      source_version: 1,
      is_primary: true,
      metadata_json: {
        title: deliverable.title,
        initiative_id: deliverable.initiative_id,
        status: deliverable.status,
        due_date: deliverable.due_date,
        owner_person_id: deliverable.owner_person_id,
        owner_agent_id: deliverable.owner_agent_id,
        description_present: Boolean(textOrNull(deliverable.description)),
      },
    })
    const deliverableEvidence = await this.replaceSourceTextEvidence(job, {
      objectSourceId: source.id,
      sourceTextTable: 'initiative_deliverable',
      sourceTextId: deliverable.id,
      text: compactLabeledText([
        ['Title', deliverable.title],
        ['Description', deliverable.description],
        ['Status', deliverable.status],
      ]),
      snippetKey: 'initiative_deliverable.identity.preview',
      supportsFieldKeys: [
        'initiative_deliverable.title',
        'initiative_deliverable.description_present',
      ],
      extractionMethod: 'domain_row',
      qualityState: deliverable.title ? 'usable' : 'unknown',
    })

    await this.replaceManagedFields(job, [
      'object.title',
      'object.source_kind',
      'object.created_at',
      'object.updated_at',
      'initiative_deliverable.title',
      'initiative_deliverable.status',
      'initiative_deliverable.due_date',
      'initiative_deliverable.owner_person_id',
      'initiative_deliverable.owner_agent_id',
      'initiative_deliverable.description_present',
    ])
    await this.upsertFields(job, metadataId, [
      withTextEvidence(
        textField(
          'object.title',
          'Title',
          'Initiative deliverable row',
          deliverable.title,
          source.id
        ),
        deliverableEvidence
      ),
      textField('object.source_kind', 'Source kind', 'Object ref', job.source_kind, source.id),
      datetimeField(
        'object.created_at',
        'Created at',
        'Initiative deliverable row',
        deliverable.created_at,
        source.id
      ),
      datetimeField(
        'object.updated_at',
        'Updated at',
        'Initiative deliverable row',
        deliverable.updated_at,
        source.id
      ),
      withTextEvidence(
        textField(
          'initiative_deliverable.title',
          'Deliverable title',
          'Initiative deliverable row',
          deliverable.title,
          source.id
        ),
        deliverableEvidence
      ),
      textField(
        'initiative_deliverable.status',
        'Deliverable status',
        'Initiative deliverable row',
        deliverable.status,
        source.id
      ),
      dateLikeField(
        'initiative_deliverable.due_date',
        'Due date',
        'Initiative deliverable row',
        deliverable.due_date,
        source.id
      ),
      textField(
        'initiative_deliverable.owner_person_id',
        'Owner person ID',
        'Initiative deliverable row',
        deliverable.owner_person_id,
        source.id
      ),
      textField(
        'initiative_deliverable.owner_agent_id',
        'Owner agent ID',
        'Initiative deliverable row',
        deliverable.owner_agent_id,
        source.id
      ),
      withTextEvidence(
        booleanField(
          'initiative_deliverable.description_present',
          'Description present',
          'Initiative deliverable row',
          Boolean(textOrNull(deliverable.description)),
          source.id
        ),
        deliverableEvidence
      ),
    ])

    await this.upsertExactRelationships(job, [
      await this.buildRelationship(
        job,
        'initiative',
        deliverable.initiative_id,
        'belongs_to',
        'Deliverable belongs to initiative',
        source.id
      ),
      deliverable.owner_person_id
        ? await this.buildRelationship(
            job,
            'contact',
            deliverable.owner_person_id,
            'owned_by',
            'Deliverable owner',
            source.id
          )
        : null,
    ])
    await this.replaceManagedRelationCandidates(
      job,
      [
        deliverable.owner_agent_id
          ? {
              relationType: 'assigned_to',
              relationLabel: 'Owner agent candidate',
              targetObjectType: 'agent',
              targetObjectId: deliverable.owner_agent_id,
              targetLabel: `Agent ${deliverable.owner_agent_id}`,
              confidenceScore: 70,
              evidence: {
                source_table: 'initiative_deliverable',
                field_key: 'initiative_deliverable.owner_agent_id',
              },
            }
          : null,
      ].filter((item): item is ManagedRelationCandidateInput => Boolean(item))
    )
  }

  private async syncAIProposal(job: PreparedObjectMetadataJob): Promise<void> {
    const proposal = await this.db
      .selectFrom('ai_proposal')
      .select([
        'id',
        'interaction_id',
        'agent_id',
        'hat_id',
        'person_id',
        'project_id',
        'type',
        'status',
        'title',
        'summary',
        'final_text',
        'actions',
        'plan',
        'source_automation_run_id',
        'auto_execute',
        'was_edited',
        'feedback_notes',
        'accepted_at',
        'executed_at',
        'cost_tokens',
        'created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.object_id)
      .executeTakeFirst()
    if (!proposal) return

    const contactId = proposal.person_id ?? null
    const metadataId = await this.loadMetadataId(job)
    const source = await this.upsertSource(job, {
      source_type: 'domain_row',
      source_role: 'primary',
      source_table: 'ai_proposal',
      source_id: proposal.id,
      source_hash: hashValue({
        title: proposal.title,
        status: proposal.status,
        type: proposal.type,
        actions: proposal.actions,
        plan: proposal.plan,
        updated_at: proposal.updated_at,
      }),
      source_version: 1,
      is_primary: true,
      metadata_json: {
        title: proposal.title,
        type: proposal.type,
        status: proposal.status,
        interaction_id: proposal.interaction_id,
        agent_id: proposal.agent_id,
        contact_id: contactId,
        project_id: proposal.project_id,
        auto_execute: proposal.auto_execute,
        was_edited: proposal.was_edited,
        summary_present: Boolean(textOrNull(proposal.summary)),
        final_text_present: Boolean(textOrNull(proposal.final_text)),
        feedback_notes_present: Boolean(textOrNull(proposal.feedback_notes)),
        actions_count: arrayCount(proposal.actions),
        plan_key_count: objectKeyCount(proposal.plan),
      },
    })
    const proposalEvidence = await this.replaceSourceTextEvidence(job, {
      objectSourceId: source.id,
      sourceTextTable: 'ai_proposal',
      sourceTextId: proposal.id,
      text: compactLabeledText([
        ['Title', proposal.title],
        ['Summary', proposal.summary],
        ['Status', proposal.status],
        ['Type', proposal.type],
      ]),
      snippetKey: 'proposal.review.preview',
      supportsFieldKeys: ['proposal.title', 'proposal.status', 'proposal.summary_present'],
      extractionMethod: 'domain_row',
      qualityState: proposal.title ? 'usable' : 'unknown',
    })

    await this.replaceManagedFields(job, [
      'object.title',
      'object.source_kind',
      'object.created_at',
      'object.updated_at',
      'proposal.title',
      'proposal.type',
      'proposal.status',
      'proposal.contact_id',
      'proposal.project_id',
      'proposal.agent_id',
      'proposal.auto_execute',
      'proposal.was_edited',
      'proposal.summary_present',
      'proposal.final_text_present',
      'proposal.actions_count',
      'proposal.accepted_at',
      'proposal.executed_at',
    ])
    await this.upsertFields(job, metadataId, [
      withTextEvidence(
        textField('object.title', 'Title', 'AI proposal row', proposal.title, source.id),
        proposalEvidence
      ),
      textField('object.source_kind', 'Source kind', 'Object ref', job.source_kind, source.id),
      datetimeField(
        'object.created_at',
        'Created at',
        'AI proposal row',
        proposal.created_at,
        source.id
      ),
      datetimeField(
        'object.updated_at',
        'Updated at',
        'AI proposal row',
        proposal.updated_at,
        source.id
      ),
      withTextEvidence(
        textField('proposal.title', 'Proposal title', 'AI proposal row', proposal.title, source.id),
        proposalEvidence
      ),
      textField('proposal.type', 'Proposal type', 'AI proposal row', proposal.type, source.id),
      textField(
        'proposal.status',
        'Proposal status',
        'AI proposal row',
        proposal.status,
        source.id
      ),
      textField(
        'proposal.contact_id',
        'Proposal contact ID',
        'AI proposal row',
        contactId,
        source.id
      ),
      textField(
        'proposal.project_id',
        'Proposal project ID',
        'AI proposal row',
        proposal.project_id,
        source.id
      ),
      textField(
        'proposal.agent_id',
        'Proposal agent ID',
        'AI proposal row',
        proposal.agent_id,
        source.id
      ),
      booleanField(
        'proposal.auto_execute',
        'Auto execute',
        'AI proposal row',
        Boolean(proposal.auto_execute),
        source.id
      ),
      booleanField(
        'proposal.was_edited',
        'Was edited',
        'AI proposal row',
        Boolean(proposal.was_edited),
        source.id
      ),
      withTextEvidence(
        booleanField(
          'proposal.summary_present',
          'Summary present',
          'AI proposal row',
          Boolean(textOrNull(proposal.summary)),
          source.id
        ),
        proposalEvidence
      ),
      booleanField(
        'proposal.final_text_present',
        'Final text present',
        'AI proposal row',
        Boolean(textOrNull(proposal.final_text)),
        source.id
      ),
      numberField(
        'proposal.actions_count',
        'Actions count',
        'AI proposal row',
        arrayCount(proposal.actions),
        source.id
      ),
      datetimeField(
        'proposal.accepted_at',
        'Accepted at',
        'AI proposal row',
        proposal.accepted_at,
        source.id
      ),
      datetimeField(
        'proposal.executed_at',
        'Executed at',
        'AI proposal row',
        proposal.executed_at,
        source.id
      ),
    ])

    await this.upsertExactRelationships(job, [
      contactId
        ? await this.buildRelationship(
            job,
            'contact',
            contactId,
            'concerns_person',
            'Proposal concerns contact',
            source.id
          )
        : null,
      proposal.project_id
        ? await this.buildRelationship(
            job,
            'project',
            proposal.project_id,
            'concerns_project',
            'Proposal concerns project',
            source.id
          )
        : null,
    ])
    await this.replaceManagedRelationCandidates(
      job,
      [
        proposal.agent_id
          ? {
              relationType: 'created_by',
              relationLabel: 'Proposal agent candidate',
              targetObjectType: 'agent',
              targetObjectId: proposal.agent_id,
              targetLabel: `Agent ${proposal.agent_id}`,
              confidenceScore: 75,
              evidence: { source_table: 'ai_proposal', field_key: 'proposal.agent_id' },
            }
          : null,
      ].filter((item): item is ManagedRelationCandidateInput => Boolean(item))
    )
  }

  private async syncAgentTodo(job: PreparedObjectMetadataJob): Promise<void> {
    const todo = await this.db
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
        'run.created_by',
        'run.status as run_status',
        'run.hat_id',
        'run.acting_agent_id',
        'run.current_step',
        'run.max_steps',
      ])
      .select(() => [
        sql<boolean>`run.goal IS NOT NULL AND btrim(run.goal) <> ''`.as('run_goal_present'),
      ])
      .where('run.tenant_id', '=', job.tenant_id)
      .where('todo.id', '=', job.object_id)
      .executeTakeFirst()
    if (!todo) return

    const metadataId = await this.loadMetadataId(job)
    const source = await this.upsertSource(job, {
      source_type: 'domain_row',
      source_role: 'primary',
      source_table: 'agent_todos',
      source_id: todo.id,
      source_hash: hashValue({
        description: todo.description,
        status: todo.status,
        dependency_ids: todo.dependency_ids,
        assigned_agent_id: todo.assigned_agent_id,
        updated_at: todo.updated_at,
      }),
      source_version: 1,
      is_primary: true,
      metadata_json: {
        run_id: todo.run_id,
        status: todo.status,
        run_status: todo.run_status,
        dependency_count: arrayCount(todo.dependency_ids),
        assigned_agent_id: todo.assigned_agent_id,
        description_present: Boolean(textOrNull(todo.description)),
        run_goal_present: Boolean(todo.run_goal_present),
      },
    })
    const todoEvidence = await this.replaceSourceTextEvidence(job, {
      objectSourceId: source.id,
      sourceTextTable: 'agent_todos',
      sourceTextId: todo.id,
      text: compactLabeledText([
        ['Description', todo.description],
        ['Status', todo.status],
        ['Run status', todo.run_status],
      ]),
      snippetKey: 'agent_todo.execution.preview',
      supportsFieldKeys: ['agent_todo.description_present', 'agent_todo.status'],
      extractionMethod: 'domain_row',
      qualityState: todo.description ? 'usable' : 'unknown',
    })

    await this.replaceManagedFields(job, [
      'object.title',
      'object.source_kind',
      'object.created_at',
      'object.updated_at',
      'agent_todo.run_id',
      'agent_todo.status',
      'agent_todo.run_status',
      'agent_todo.dependency_count',
      'agent_todo.assigned_agent_id',
      'agent_todo.description_present',
    ])
    await this.upsertFields(job, metadataId, [
      withTextEvidence(
        textField('object.title', 'Title', 'Agent todo row', todo.description, source.id),
        todoEvidence
      ),
      textField('object.source_kind', 'Source kind', 'Object ref', job.source_kind, source.id),
      datetimeField(
        'object.created_at',
        'Created at',
        'Agent todo row',
        todo.created_at,
        source.id
      ),
      datetimeField(
        'object.updated_at',
        'Updated at',
        'Agent todo row',
        todo.updated_at,
        source.id
      ),
      textField('agent_todo.run_id', 'Agent run ID', 'Agent todo row', todo.run_id, source.id),
      textField('agent_todo.status', 'Agent todo status', 'Agent todo row', todo.status, source.id),
      textField(
        'agent_todo.run_status',
        'Agent run status',
        'Agent run row',
        todo.run_status,
        source.id
      ),
      numberField(
        'agent_todo.dependency_count',
        'Dependency count',
        'Agent todo row',
        arrayCount(todo.dependency_ids),
        source.id
      ),
      textField(
        'agent_todo.assigned_agent_id',
        'Assigned agent ID',
        'Agent todo row',
        todo.assigned_agent_id,
        source.id
      ),
      withTextEvidence(
        booleanField(
          'agent_todo.description_present',
          'Description present',
          'Agent todo row',
          Boolean(textOrNull(todo.description)),
          source.id
        ),
        todoEvidence
      ),
    ])

    await this.replaceManagedRelationCandidates(
      job,
      [
        todo.assigned_agent_id
          ? {
              relationType: 'assigned_to',
              relationLabel: 'Assigned agent candidate',
              targetObjectType: 'agent',
              targetObjectId: todo.assigned_agent_id,
              targetLabel: `Agent ${todo.assigned_agent_id}`,
              confidenceScore: 75,
              evidence: { source_table: 'agent_todos', field_key: 'agent_todo.assigned_agent_id' },
            }
          : null,
      ].filter((item): item is ManagedRelationCandidateInput => Boolean(item))
    )
  }

  async syncAssetDocument(job: PreparedObjectMetadataJob): Promise<void> {
    if (job.object_type !== 'asset') return

    const asset = await this.db
      .selectFrom('assets as asset')
      .where('asset.work_capture_id', 'is', null)
      .leftJoin('asset_versions as version', (join) =>
        join
          .onRef('version.asset_id', '=', 'asset.id')
          .onRef('version.version_number', '=', 'asset.current_version')
          .on('version.deleted_at', 'is', null)
      )
      .leftJoin('asset_text as text', 'text.asset_version_id', 'version.id')
      .select([
        'asset.id',
        'asset.title',
        'asset.original_filename',
        'asset.mime as asset_mime',
        'asset.size_bytes as asset_size_bytes',
        'asset.no_ai_usage',
        'asset.current_version',
        'version.id as asset_version_id',
        'version.filename',
        'version.mime',
        'version.size_bytes',
        'version.checksum',
        'version.status as version_status',
        'version.storage_bucket',
        'version.storage_path',
        'text.text_plain',
        'text.text_source',
        'text.confidence',
        'text.updated_at as text_updated_at',
      ])
      .where('asset.tenant_id', '=', job.tenant_id)
      .where('asset.id', '=', job.object_id)
      .where('asset.deleted_at', 'is', null)
      .executeTakeFirst()

    await this.clearManagedRows(job)
    if (!asset?.asset_version_id) return

    const [metadata, latestAttempt, attachment] = await Promise.all([
      this.db
        .selectFrom('prepared_object_metadata')
        .select(['id'])
        .where('tenant_id', '=', job.tenant_id)
        .where('object_ref_id', '=', job.object_ref_id)
        .executeTakeFirst(),
      this.db
        .selectFrom('asset_text_extraction_attempt')
        .selectAll()
        .where('tenant_id', '=', job.tenant_id)
        .where('asset_version_id', '=', asset.asset_version_id)
        .orderBy('created_at', 'desc')
        .executeTakeFirst(),
      this.db
        .selectFrom('email_attachment as attachment')
        .leftJoin(
          'email_message as parent_message',
          'parent_message.id',
          'attachment.email_message_id'
        )
        .select([
          'attachment.id',
          'attachment.email_message_id',
          'attachment.filename',
          'attachment.mime_type',
          'attachment.size_bytes',
          'attachment.source_provider',
          'attachment.source_object_id',
          'attachment.provider_part_id',
          'parent_message.thread_id as parent_thread_id',
          'parent_message.provider_thread_id as parent_provider_thread_id',
        ])
        .where('attachment.tenant_id', '=', job.tenant_id)
        .where((eb) =>
          eb.or([
            eb('attachment.asset_id', '=', job.object_id),
            eb('attachment.asset_version_id', '=', asset.asset_version_id),
          ])
        )
        .where('attachment.deleted_at', 'is', null)
        .orderBy('attachment.created_at', 'desc')
        .executeTakeFirst(),
    ])

    const domainSource = await this.upsertSource(job, {
      source_type: 'domain_row',
      source_role: 'primary',
      source_table: 'assets',
      source_id: asset.id,
      source_hash: hashValue({
        id: asset.id,
        current_version: asset.current_version,
        updated_source_hash: job.source_hash,
      }),
      source_version: asset.current_version,
      is_primary: true,
      metadata_json: {
        title: asset.title,
        original_filename: asset.original_filename,
        mime: asset.asset_mime,
        size_bytes: asset.asset_size_bytes,
        no_ai_usage: asset.no_ai_usage,
      },
    })

    const fileSource = await this.upsertSource(job, {
      source_type: 'asset_file',
      source_role: 'primary',
      source_table: 'asset_versions',
      source_id: asset.asset_version_id,
      source_hash: asset.checksum || hashValue({ asset_version_id: asset.asset_version_id }),
      source_version: asset.current_version,
      is_primary: true,
      metadata_json: {
        filename: asset.filename,
        mime: asset.mime,
        size_bytes: asset.size_bytes,
        status: asset.version_status,
        storage_bucket: asset.storage_bucket,
        storage_path: asset.storage_path,
      },
    })

    if (attachment) {
      await this.upsertSource(job, {
        source_type: 'email_attachment',
        source_role: 'attachment',
        source_table: 'email_attachment',
        source_id: attachment.id,
        source_provider: attachment.source_provider,
        source_external_id: attachment.source_object_id,
        source_hash: hashValue({
          id: attachment.id,
          provider_part_id: attachment.provider_part_id,
          filename: attachment.filename,
          size_bytes: attachment.size_bytes,
        }),
        source_version: 1,
        is_primary: false,
        metadata_json: attachment,
      })
      await this.upsertSource(job, {
        source_type: 'email_message',
        source_role: 'parent_email',
        source_table: 'email_message',
        source_id: attachment.email_message_id,
        source_provider: attachment.source_provider,
        source_hash: hashValue({ email_message_id: attachment.email_message_id }),
        source_version: 1,
        is_primary: false,
        metadata_json: {
          email_message_id: attachment.email_message_id,
          email_attachment_id: attachment.id,
        },
      })
      if (attachment.parent_thread_id) {
        await this.upsertSource(job, {
          source_type: 'email_thread',
          source_role: 'parent_thread',
          source_table: 'email_thread',
          source_id: attachment.parent_thread_id,
          source_provider: attachment.source_provider,
          source_external_id: attachment.parent_provider_thread_id,
          source_hash: hashValue({ email_thread_id: attachment.parent_thread_id }),
          source_version: 1,
          is_primary: false,
          metadata_json: {
            email_thread_id: attachment.parent_thread_id,
            provider_thread_id: attachment.parent_provider_thread_id,
            parent_email_message_id: attachment.email_message_id,
            email_attachment_id: attachment.id,
          },
        })
      }
    }

    const rawText = typeof asset.text_plain === 'string' ? asset.text_plain : ''
    const normalizedText = rawText.replace(/\s+/g, ' ').trim()
    const textExists = normalizedText.length > 0
    const readableForAi = textExists && !asset.no_ai_usage
    const confidenceScore = scoreToPercent(asset.confidence, readableForAi ? 88 : 45)
    const textQuality = qualityState(latestAttempt?.quality_state ?? (textExists ? 'usable' : null))
    const pageCount = Number(latestAttempt?.page_count ?? NaN)
    let textSourceId: string | null = null
    let firstSegmentId: string | null = null
    let snippetId: string | null = null

    if (textExists) {
      const source = await this.upsertSource(job, {
        source_type: 'asset_text',
        source_role: 'derived_text',
        source_table: 'asset_text',
        source_id: asset.asset_version_id,
        source_hash: hashText(normalizedText),
        source_version: asset.current_version,
        is_primary: false,
        metadata_json: {
          text_source: asset.text_source,
          confidence: asset.confidence,
          text_updated_at: asset.text_updated_at,
          normalized_char_count: normalizedText.length,
          readable_for_ai: readableForAi,
        },
      })
      textSourceId = source.id
    }

    if (readableForAi && textSourceId) {
      const segments = await this.replaceSourceSegments(job, {
        objectSourceId: textSourceId,
        sourceTextId: asset.asset_version_id,
        text: normalizedText,
        extractionMethod: asset.text_source,
        qualityState: textQuality,
      })
      firstSegmentId = segments[0]?.id ?? null
      snippetId = await this.upsertPreviewSnippet(job, {
        objectSourceId: textSourceId,
        sourceTextSegmentId: firstSegmentId,
        snippetText: normalizePreviewText(normalizedText, 900),
        sourceHash: hashText(normalizedText),
        confidenceScore,
      })
    }

    const textSourceMethod = sourceMethodFromTextSource(asset.text_source)
    const verifiedSnippetIds = snippetId ? [snippetId] : []
    const documentFacts = textExists
      ? buildDocumentExtraction(normalizedText, asset.filename ?? asset.original_filename)
      : null
    const fields: AssetDocumentFieldInput[] = [
      {
        field_key: 'object.title',
        field_label: 'Title',
        source_label: 'Asset row',
        source_method: 'native_metadata',
        value_text: asset.title || asset.filename || asset.original_filename,
        confidence_score: 92,
        evidence_refs: [{ object_source_id: domainSource.id }],
      },
      {
        field_key: 'asset.filename',
        field_label: 'Filename',
        source_label: 'Asset version',
        source_method: 'native_metadata',
        value_text: asset.filename,
        confidence_score: 96,
        evidence_refs: [{ object_source_id: fileSource.id }],
      },
      {
        field_key: 'asset.mime_type',
        field_label: 'MIME type',
        source_label: 'Asset version',
        source_method: 'native_metadata',
        value_text: asset.mime,
        confidence_score: 96,
        evidence_refs: [{ object_source_id: fileSource.id }],
      },
      {
        field_key: 'asset.size_bytes',
        field_label: 'Size bytes',
        source_label: 'Asset version',
        source_method: 'native_metadata',
        value_number: Number(asset.size_bytes ?? asset.asset_size_bytes ?? 0),
        confidence_score: 96,
        evidence_refs: [{ object_source_id: fileSource.id }],
      },
      {
        field_key: 'asset.text_exists',
        field_label: 'Text exists',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_boolean: textExists,
        confidence_score: textExists ? confidenceScore : 88,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      },
      {
        field_key: 'asset.text_quality',
        field_label: 'Text quality',
        source_label: 'Latest extraction attempt',
        source_method: textSourceMethod,
        value_text: textQuality,
        confidence_score: confidenceScore,
        evidence_refs: [{ object_source_id: textSourceId, attempt_id: latestAttempt?.id ?? null }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      },
      {
        field_key: 'document.has_native_text',
        field_label: 'Has native text',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_boolean: textExists && textSourceMethod === 'pdf_native',
        confidence_score: confidenceScore,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      },
      {
        field_key: 'document.has_ocr_text',
        field_label: 'Has OCR text',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_boolean: textExists && textSourceMethod === 'ocr',
        confidence_score: confidenceScore,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      },
      {
        field_key: 'document.has_noisy_hidden_text',
        field_label: 'Has noisy hidden text',
        source_label: 'Latest extraction attempt',
        source_method: 'deterministic',
        value_boolean: textQuality === 'noisy' || textQuality === 'weak',
        confidence_score: 70,
        evidence_refs: [{ attempt_id: latestAttempt?.id ?? null }],
      },
    ]

    if (documentFacts?.documentType) {
      fields.push({
        field_key: 'document.type',
        field_label: 'Document type',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_text: documentFacts.documentType,
        confidence_score: 70,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }
    if (documentFacts?.invoiceNumber) {
      fields.push({
        field_key: 'invoice.number',
        field_label: 'Invoice number',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_text: documentFacts.invoiceNumber,
        confidence_score: 72,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }
    const issueDateField = dateField(
      'invoice.issue_date',
      'Invoice issue date',
      'Asset text',
      documentFacts?.issueDate ?? null,
      textSourceId
    )
    if (issueDateField) {
      fields.push({
        ...issueDateField,
        source_method: textSourceMethod,
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }
    const dueDateField = dateField(
      'invoice.due_date',
      'Invoice due date',
      'Asset text',
      documentFacts?.dueDate ?? null,
      textSourceId
    )
    if (dueDateField) {
      fields.push({
        ...dueDateField,
        source_method: textSourceMethod,
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }
    if (documentFacts?.amount != null) {
      fields.push({
        field_key:
          documentFacts.documentType === 'refund_request' ? 'refund.amount' : 'invoice.amount_due',
        field_label:
          documentFacts.documentType === 'refund_request' ? 'Refund amount' : 'Amount due',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_number: documentFacts.amount,
        currency: documentFacts.currency,
        confidence_score: 68,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }
    if (documentFacts?.currency) {
      fields.push({
        field_key:
          documentFacts.documentType === 'refund_request' ? 'refund.currency' : 'invoice.currency',
        field_label:
          documentFacts.documentType === 'refund_request' ? 'Refund currency' : 'Invoice currency',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_text: documentFacts.currency,
        confidence_score: 82,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }
    if (documentFacts?.refundRequested) {
      fields.push({
        field_key: 'refund.requested',
        field_label: 'Refund requested',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_boolean: true,
        confidence_score: 78,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }
    if (documentFacts?.submissionNumber) {
      fields.push({
        field_key: 'submission.number',
        field_label: 'Submission number',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_text: documentFacts.submissionNumber,
        confidence_score: 68,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }
    if (documentFacts?.iban) {
      fields.push({
        field_key: 'bank.iban',
        field_label: 'IBAN',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_text: documentFacts.iban,
        confidence_score: 88,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }
    if (documentFacts?.bic) {
      fields.push({
        field_key: 'bank.bic',
        field_label: 'BIC',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_text: documentFacts.bic,
        confidence_score: 82,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }
    if (documentFacts?.hasSignature) {
      fields.push({
        field_key: 'signature.present',
        field_label: 'Signature present',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_boolean: true,
        confidence_score: 70,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }
    if (documentFacts?.signer) {
      fields.push({
        field_key: 'signature.signer',
        field_label: 'Signer',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_text: documentFacts.signer,
        confidence_score: 60,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }
    if (documentFacts?.customerEmail) {
      fields.push({
        field_key: 'invoice.customer_email',
        field_label: 'Customer email',
        source_label: 'Asset text',
        source_method: textSourceMethod,
        value_text: documentFacts.customerEmail,
        confidence_score: 65,
        evidence_refs: [{ object_source_id: textSourceId }],
        verified_snippet_ids: verifiedSnippetIds,
        source_segment_id: firstSegmentId,
      })
    }

    if (Number.isFinite(pageCount)) {
      fields.push({
        field_key: 'document.page_count',
        field_label: 'Page count',
        source_label: 'Latest extraction attempt',
        source_method: textSourceMethod,
        value_number: pageCount,
        confidence_score: 90,
        evidence_refs: [{ attempt_id: latestAttempt?.id ?? null }],
      })
    }

    await this.upsertFields(job, metadata?.id ?? null, fields)
    await this.replaceManagedRelationCandidates(job, [
      ...(documentFacts?.customerEmail
        ? [
            {
              relationType: 'billed_to',
              relationLabel: 'Invoice customer email candidate',
              targetObjectType: 'contact',
              targetLabel: documentFacts.customerEmail,
              confidenceScore: 65,
              evidence: {
                managed_by: 'db_int_08',
                source: 'document_field',
                field_key: 'invoice.customer_email',
                email: documentFacts.customerEmail,
              },
            },
          ]
        : []),
      ...(documentFacts?.signer
        ? [
            {
              relationType: 'signed_by',
              relationLabel: 'Document signer candidate',
              targetObjectType: 'contact',
              targetLabel: documentFacts.signer,
              confidenceScore: 60,
              evidence: {
                managed_by: 'db_int_08',
                source: 'document_field',
                field_key: 'signature.signer',
                name: documentFacts.signer,
              },
            },
          ]
        : []),
    ])
    await this.db
      .updateTable('prepared_object_metadata')
      .set({
        schema_profile_key: asset.mime === 'application/pdf' ? 'asset.pdf.v1' : null,
        updated_at: new Date(),
      } as any)
      .where('tenant_id', '=', job.tenant_id)
      .where('object_ref_id', '=', job.object_ref_id)
      .execute()
  }

  private async loadMetadataId(job: PreparedObjectMetadataJob): Promise<string | null> {
    const row = await this.db
      .selectFrom('prepared_object_metadata')
      .select(['id'])
      .where('tenant_id', '=', job.tenant_id)
      .where('object_ref_id', '=', job.object_ref_id)
      .executeTakeFirst()
    return row?.id ?? null
  }

  private async replaceManagedFields(
    job: PreparedObjectMetadataJob,
    fieldKeys: string[]
  ): Promise<void> {
    if (!fieldKeys.length) return
    await this.db
      .deleteFrom('prepared_object_field')
      .where('tenant_id', '=', job.tenant_id)
      .where('object_ref_id', '=', job.object_ref_id)
      .where('field_key', 'in', fieldKeys)
      .where('source_method', 'in', [
        'deterministic',
        'native_metadata',
        'pdf_native',
        'ocr',
        'email_header',
        'email_gate',
        'calendar_provider',
      ])
      .execute()
  }

  private async buildRelationship(
    job: PreparedObjectMetadataJob,
    targetObjectType: string,
    targetObjectId: string,
    relationshipType: string,
    relationshipLabel: string,
    objectSourceId: string | null,
    confidenceScore = 95,
    extraEvidence: Record<string, any> = {}
  ): Promise<PendingRelationship | null> {
    const target = await this.db
      .selectFrom('object_ref')
      .select(['id'])
      .where('tenant_id', '=', job.tenant_id)
      .where('object_type', '=', targetObjectType)
      .where('object_id', '=', targetObjectId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!target?.id || target.id === job.object_ref_id) return null
    return {
      targetObjectRefId: target.id,
      relationshipType,
      relationshipLabel,
      confidenceScore,
      evidenceRefs: [
        {
          managed_by: 'db_int_08',
          object_source_id: objectSourceId,
          source_object_ref_id: job.object_ref_id,
          target_object_ref_id: target.id,
          target_object_type: targetObjectType,
          target_object_id: targetObjectId,
          ...extraEvidence,
        },
      ],
    }
  }

  private async upsertExactRelationships(
    job: PreparedObjectMetadataJob,
    relationships: Array<PendingRelationship | null>
  ): Promise<void> {
    for (const relationship of relationships) {
      if (!relationship) continue
      await this.proposeExactRelationship({
        tenantId: job.tenant_id,
        sourceObjectRefId: job.object_ref_id,
        targetObjectRefId: relationship.targetObjectRefId,
        relationshipType: relationship.relationshipType,
        relationshipLabel: relationship.relationshipLabel,
        sourceMethod: 'deterministic',
        confidenceScore: relationship.confidenceScore,
        evidenceRefs: relationship.evidenceRefs,
      })
    }
  }

  private async proposeExactRelationship(input: ExactRelationshipInput): Promise<void> {
    await new MemoryFirewallService(this.db).proposeIdentityCandidate({
      tenantId: input.tenantId,
      sourceObjectRefId: input.sourceObjectRefId,
      targetObjectRefId: input.targetObjectRefId,
      relationType: input.relationshipType,
      relationLabel: input.relationshipLabel,
      resolutionTier: 'deterministic',
      deterministicKey: [
        'prepared-exact',
        input.sourceObjectRefId,
        input.targetObjectRefId,
        input.relationshipType,
      ].join(':'),
      confidenceScore: input.confidenceScore,
      evidenceRefs: [
        `object_ref:${input.sourceObjectRefId}`,
        `object_ref:${input.targetObjectRefId}`,
      ],
      candidateSource: 'deterministic',
      reasoningSummary: 'Exact deterministic relationship prepared from source-owned metadata.',
      evidenceMetadata: {
        managed_by: 'db_int_08_exact',
        exact_relationship_evidence: input.evidenceRefs,
      },
    })
  }

  private async replaceManagedRelationCandidates(
    job: PreparedObjectMetadataJob,
    candidates: ManagedRelationCandidateInput[]
  ): Promise<void> {
    const retainedIds = new Set<string>()
    const firewall = new MemoryFirewallService(this.db)
    for (const candidate of candidates) {
      if (candidate.targetObjectRefId) {
        const proposed = await firewall.proposeIdentityCandidate({
          tenantId: job.tenant_id,
          sourceObjectRefId: job.object_ref_id,
          targetObjectRefId: candidate.targetObjectRefId,
          relationType: candidate.relationType,
          relationLabel: candidate.relationLabel,
          resolutionTier: 'deterministic',
          deterministicKey: `${candidate.relationType}:${job.object_ref_id}:${candidate.targetObjectRefId}`,
          confidenceScore: candidate.confidenceScore,
          evidenceRefs: [
            `object_ref:${job.object_ref_id}`,
            `object_ref:${candidate.targetObjectRefId}`,
          ],
          candidateSource: 'deterministic',
          reasoningSummary: 'Exact deterministic candidate with resolved target.',
          evidenceMetadata: { ...candidate.evidence, managed_by: 'db_int_08' },
        })
        if (proposed.candidate) retainedIds.add(proposed.candidate.id)
        continue
      }

      const proposed = await firewall.proposeUnresolvedIdentityCandidate({
        tenantId: job.tenant_id,
        sourceObjectRefId: job.object_ref_id,
        targetObjectType: candidate.targetObjectType,
        targetObjectId: candidate.targetObjectId ?? null,
        targetLabel: candidate.targetLabel ?? null,
        relationType: candidate.relationType,
        relationLabel: candidate.relationLabel,
        resolutionTier: 'deterministic',
        evidenceRefs: [`object_ref:${job.object_ref_id}`],
        confidenceScore: candidate.confidenceScore,
        candidateSource: 'deterministic',
        conflictFlags: ['target_not_resolved'],
        reasoningSummary: 'Deterministic candidate requires identity review before promotion.',
        evidenceMetadata: { ...candidate.evidence, managed_by: 'db_int_08' },
      })
      retainedIds.add(proposed.candidate.id)
    }

    let staleQuery = this.db
      .updateTable('prepared_object_relation_candidate')
      .set({
        candidate_status: 'stale',
        policy_state: 'stale',
        invalidated_at: new Date(),
        updated_at: new Date(),
      } as any)
      .where('tenant_id', '=', job.tenant_id)
      .where('source_object_ref_id', '=', job.object_ref_id)
      .where('candidate_source', '=', 'deterministic')
      .where(sql<boolean>`evidence->>'managed_by' = 'db_int_08'`)
      .where('candidate_status', 'in', ['pending', 'candidate', 'accepted'])
    if (retainedIds.size) staleQuery = staleQuery.where('id', 'not in', [...retainedIds])
    await staleQuery.execute()
  }

  private async clearManagedRows(job: PreparedObjectMetadataJob): Promise<void> {
    const fieldKeys = [
      'object.title',
      'asset.filename',
      'asset.mime_type',
      'asset.size_bytes',
      'asset.text_exists',
      'asset.text_quality',
      'document.has_native_text',
      'document.has_ocr_text',
      'document.has_noisy_hidden_text',
      'document.page_count',
      'document.type',
      'invoice.number',
      'invoice.issue_date',
      'invoice.due_date',
      'invoice.amount_due',
      'invoice.currency',
      'invoice.customer_email',
      'refund.amount',
      'refund.currency',
      'refund.requested',
      'submission.number',
      'bank.iban',
      'bank.bic',
      'signature.present',
      'signature.signer',
    ]

    await Promise.all([
      this.db
        .deleteFrom('prepared_object_field')
        .where('tenant_id', '=', job.tenant_id)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('field_key', 'in', fieldKeys)
        .execute(),
      this.db
        .deleteFrom('verified_snippet')
        .where('tenant_id', '=', job.tenant_id)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('snippet_key', 'like', 'asset_document.%')
        .execute(),
      this.db
        .deleteFrom('source_text_segment')
        .where('tenant_id', '=', job.tenant_id)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('source_text_table', '=', 'asset_text')
        .execute(),
    ])
  }

  private async upsertSource(
    job: PreparedObjectMetadataJob,
    source: {
      source_type: Database['object_source']['source_type']
      source_role: Database['object_source']['source_role']
      source_table: string
      source_id: string
      source_provider?: string | null
      source_external_id?: string | null
      source_hash: string
      source_version: number
      is_primary: boolean
      metadata_json: Record<string, any>
    }
  ) {
    return this.db
      .insertInto('object_source')
      .values({
        tenant_id: job.tenant_id,
        object_ref_id: job.object_ref_id,
        source_type: source.source_type,
        source_role: source.source_role,
        source_table: source.source_table,
        source_id: source.source_id,
        source_provider: source.source_provider ?? null,
        source_external_id: source.source_external_id ?? null,
        source_hash: source.source_hash,
        source_version: source.source_version,
        is_primary: source.is_primary,
        is_current: true,
        metadata_json: jsonb(source.metadata_json),
      } as any)
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'object_ref_id', 'source_type', 'source_role', 'source_id'])
          .doUpdateSet({
            source_provider: source.source_provider ?? null,
            source_external_id: source.source_external_id ?? null,
            source_hash: source.source_hash,
            source_version: source.source_version,
            is_primary: source.is_primary,
            is_current: true,
            metadata_json: jsonb(source.metadata_json),
            updated_at: new Date(),
          } as any)
      )
      .returning(['id'])
      .executeTakeFirstOrThrow()
  }

  private async replaceSourceTextEvidence(
    job: PreparedObjectMetadataJob,
    input: {
      objectSourceId: string
      sourceTextTable: string
      sourceTextId: string
      text: string
      snippetKey: string
      supportsFieldKeys: string[]
      extractionMethod: string | null
      qualityState: 'usable' | 'weak' | 'noisy' | 'failed' | 'unknown'
    }
  ): Promise<{ firstSegmentId: string | null; snippetIds: string[] }> {
    const normalizedText = input.text.replace(/\s+/g, ' ').trim()
    await Promise.all([
      this.db
        .deleteFrom('verified_snippet')
        .where('tenant_id', '=', job.tenant_id)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('snippet_key', '=', input.snippetKey)
        .execute(),
      this.db
        .deleteFrom('source_text_segment')
        .where('tenant_id', '=', job.tenant_id)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('source_text_table', '=', input.sourceTextTable)
        .where('source_text_id', '=', input.sourceTextId)
        .execute(),
    ])

    if (!normalizedText) return { firstSegmentId: null, snippetIds: [] }

    const segments = buildTextSegments(normalizedText, 20)
    const segmentRows = await this.db
      .insertInto('source_text_segment')
      .values(
        segments.map((segment) => ({
          tenant_id: job.tenant_id,
          object_ref_id: job.object_ref_id,
          object_source_id: input.objectSourceId,
          source_text_table: input.sourceTextTable,
          source_text_id: input.sourceTextId,
          segment_type: 'paragraph',
          segment_index: segment.index,
          page_number: null,
          section_label: null,
          start_char: segment.start,
          end_char: segment.end,
          text: segment.text,
          text_hash: hashText(segment.text),
          language: null,
          extraction_method: input.extractionMethod,
          quality_state: input.qualityState,
        })) as any
      )
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'source_text_table', 'source_text_id', 'segment_index'])
          .doUpdateSet((eb) => ({
            object_ref_id: job.object_ref_id,
            object_source_id: input.objectSourceId,
            segment_type: 'paragraph',
            page_number: null,
            section_label: null,
            start_char: eb.ref('excluded.start_char'),
            end_char: eb.ref('excluded.end_char'),
            text: eb.ref('excluded.text'),
            text_hash: eb.ref('excluded.text_hash'),
            language: null,
            extraction_method: input.extractionMethod,
            quality_state: input.qualityState,
          }))
      )
      .returning(['id'])
      .execute()

    const firstSegmentId = segmentRows[0]?.id ?? null
    const snippetText = normalizePreviewText(normalizedText, 900)
    if (!snippetText) return { firstSegmentId, snippetIds: [] }

    const snippet = await this.db
      .insertInto('verified_snippet')
      .values({
        tenant_id: job.tenant_id,
        object_ref_id: job.object_ref_id,
        object_source_id: input.objectSourceId,
        source_text_segment_id: firstSegmentId,
        snippet_key: input.snippetKey,
        snippet_text: snippetText,
        supports_field_keys: input.supportsFieldKeys,
        supports_item_ids: [],
        supports_relation_candidate_ids: [],
        locator_json: jsonb({
          source_text_table: input.sourceTextTable,
          source_text_id: input.sourceTextId,
          segment_id: firstSegmentId,
        }),
        page_number: null,
        start_char: 0,
        end_char: snippetText.length,
        verification_method: 'deterministic',
        confidence: 'high',
        confidence_score: 90,
        source_hash: hashText(normalizedText),
      } as any)
      .returning(['id'])
      .executeTakeFirst()

    return { firstSegmentId, snippetIds: snippet?.id ? [snippet.id] : [] }
  }

  private async replaceEmailCleanBodySegments(
    job: PreparedObjectMetadataJob,
    input: {
      objectSourceId: string
      sourceTextId: string
      text: string | null
      bodyHash: string | null
    }
  ): Promise<void> {
    await this.db
      .deleteFrom('source_text_segment')
      .where('tenant_id', '=', job.tenant_id)
      .where('object_ref_id', '=', job.object_ref_id)
      .where('source_text_table', '=', 'email_message_clean_body')
      .where('source_text_id', '=', input.sourceTextId)
      .execute()

    if (
      input.text === null ||
      !/^[0-9a-f]{64}$/i.test(input.bodyHash ?? '') ||
      hashText(input.text) !== input.bodyHash!.toLowerCase()
    ) {
      return
    }

    const segments = buildExactTextSegments(input.text)
    if (!segments.length) return

    await this.db
      .insertInto('source_text_segment')
      .values(
        segments.map((segment) => ({
          tenant_id: job.tenant_id,
          object_ref_id: job.object_ref_id,
          object_source_id: input.objectSourceId,
          source_text_table: 'email_message_clean_body',
          source_text_id: input.sourceTextId,
          segment_type: 'paragraph',
          segment_index: segment.index,
          page_number: null,
          section_label: null,
          start_char: segment.start,
          end_char: segment.end,
          text: segment.text,
          text_hash: hashText(segment.text),
          language: null,
          extraction_method: 'email_message_clean_body',
          quality_state: 'usable',
        })) as any
      )
      .execute()
  }

  private async replaceSourceSegments(
    job: PreparedObjectMetadataJob,
    input: {
      objectSourceId: string
      sourceTextId: string
      text: string
      extractionMethod: string | null
      qualityState: 'usable' | 'weak' | 'noisy' | 'failed' | 'unknown'
    }
  ) {
    const segments = buildTextSegments(input.text)
    if (!segments.length) return []

    return this.db
      .insertInto('source_text_segment')
      .values(
        segments.map((segment) => ({
          tenant_id: job.tenant_id,
          object_ref_id: job.object_ref_id,
          object_source_id: input.objectSourceId,
          source_text_table: 'asset_text',
          source_text_id: input.sourceTextId,
          segment_type: 'paragraph',
          segment_index: segment.index,
          page_number: null,
          section_label: null,
          start_char: segment.start,
          end_char: segment.end,
          text: segment.text,
          text_hash: hashText(segment.text),
          language: null,
          extraction_method: input.extractionMethod,
          quality_state: input.qualityState,
        })) as any
      )
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'source_text_table', 'source_text_id', 'segment_index'])
          .doUpdateSet((eb) => ({
            object_ref_id: job.object_ref_id,
            object_source_id: input.objectSourceId,
            segment_type: 'paragraph',
            page_number: null,
            section_label: null,
            start_char: eb.ref('excluded.start_char'),
            end_char: eb.ref('excluded.end_char'),
            text: eb.ref('excluded.text'),
            text_hash: eb.ref('excluded.text_hash'),
            language: null,
            extraction_method: input.extractionMethod,
            quality_state: input.qualityState,
          }))
      )
      .returning(['id'])
      .execute()
  }

  private async upsertPreviewSnippet(
    job: PreparedObjectMetadataJob,
    input: {
      objectSourceId: string
      sourceTextSegmentId: string | null
      snippetText: string
      sourceHash: string
      confidenceScore: number
    }
  ): Promise<string | null> {
    if (!input.snippetText) return null

    const row = await this.db
      .insertInto('verified_snippet')
      .values({
        tenant_id: job.tenant_id,
        object_ref_id: job.object_ref_id,
        object_source_id: input.objectSourceId,
        source_text_segment_id: input.sourceTextSegmentId,
        snippet_key: 'asset_document.text_preview',
        snippet_text: input.snippetText,
        supports_field_keys: [
          'asset.text_exists',
          'asset.text_quality',
          'document.has_native_text',
          'document.has_ocr_text',
        ],
        supports_item_ids: [],
        supports_relation_candidate_ids: [],
        locator_json: jsonb({
          source_text_table: 'asset_text',
          segment_id: input.sourceTextSegmentId,
        }),
        page_number: null,
        start_char: 0,
        end_char: input.snippetText.length,
        verification_method: 'deterministic',
        confidence: confidenceFromScore(input.confidenceScore),
        confidence_score: input.confidenceScore,
        source_hash: input.sourceHash,
      } as any)
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'object_ref_id', 'snippet_key', 'source_hash']).doUpdateSet({
          object_source_id: input.objectSourceId,
          source_text_segment_id: input.sourceTextSegmentId,
          snippet_text: input.snippetText,
          confidence: confidenceFromScore(input.confidenceScore),
          confidence_score: input.confidenceScore,
          updated_at: new Date(),
        } as any)
      )
      .returning(['id'])
      .executeTakeFirst()

    return row?.id ?? null
  }

  private async upsertFields(
    job: PreparedObjectMetadataJob,
    metadataId: string | null,
    fields: Array<AssetDocumentFieldInput | null>
  ): Promise<void> {
    const rows = fields.filter((field): field is AssetDocumentFieldInput => {
      if (!field) return false
      return (
        field.value_text != null ||
        field.value_number != null ||
        field.value_boolean != null ||
        field.value_date != null ||
        field.value_datetime != null ||
        field.value_json != null
      )
    })
    if (!rows.length) return

    await this.db
      .insertInto('prepared_object_field')
      .values(
        rows.map((field) => ({
          tenant_id: job.tenant_id,
          object_ref_id: job.object_ref_id,
          metadata_id: metadataId,
          field_key: field.field_key,
          field_label: field.field_label,
          source_label: field.source_label,
          value_text: field.value_text ?? null,
          value_number: field.value_number ?? null,
          value_boolean: field.value_boolean ?? null,
          value_date: field.value_date ?? null,
          value_datetime: field.value_datetime ?? null,
          value_json: field.value_json ? jsonb(field.value_json) : null,
          unit: field.unit ?? (field.field_key === 'asset.size_bytes' ? 'bytes' : null),
          currency: field.currency ?? null,
          source_method: field.source_method,
          confidence: confidenceFromScore(field.confidence_score),
          confidence_score: field.confidence_score,
          evidence_refs: jsonbArray(field.evidence_refs),
          verified_snippet_ids: field.verified_snippet_ids ?? [],
          source_path: null,
          source_page: null,
          source_segment_id: field.source_segment_id ?? null,
          is_verified: Boolean(field.verified_snippet_ids?.length),
          verification_method: field.verified_snippet_ids?.length ? 'deterministic' : null,
        })) as any
      )
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'object_ref_id', 'field_key', 'source_method']).doUpdateSet({
          metadata_id: metadataId,
          source_label: (eb: PreparedObjectFieldUpsertEb) => eb.ref('excluded.source_label'),
          value_text: (eb: PreparedObjectFieldUpsertEb) => eb.ref('excluded.value_text'),
          value_number: (eb: PreparedObjectFieldUpsertEb) => eb.ref('excluded.value_number'),
          value_boolean: (eb: PreparedObjectFieldUpsertEb) => eb.ref('excluded.value_boolean'),
          value_date: (eb: PreparedObjectFieldUpsertEb) => eb.ref('excluded.value_date'),
          value_datetime: (eb: PreparedObjectFieldUpsertEb) => eb.ref('excluded.value_datetime'),
          value_json: (eb: PreparedObjectFieldUpsertEb) => eb.ref('excluded.value_json'),
          unit: (eb: PreparedObjectFieldUpsertEb) => eb.ref('excluded.unit'),
          confidence: (eb: PreparedObjectFieldUpsertEb) => eb.ref('excluded.confidence'),
          confidence_score: (eb: PreparedObjectFieldUpsertEb) =>
            eb.ref('excluded.confidence_score'),
          evidence_refs: (eb: PreparedObjectFieldUpsertEb) => eb.ref('excluded.evidence_refs'),
          verified_snippet_ids: (eb: PreparedObjectFieldUpsertEb) =>
            eb.ref('excluded.verified_snippet_ids'),
          source_segment_id: (eb: PreparedObjectFieldUpsertEb) =>
            eb.ref('excluded.source_segment_id'),
          is_verified: (eb: PreparedObjectFieldUpsertEb) => eb.ref('excluded.is_verified'),
          verification_method: (eb: PreparedObjectFieldUpsertEb) =>
            eb.ref('excluded.verification_method'),
          updated_at: new Date(),
        } as any)
      )
      .execute()
  }
}

export const objectContextPackService = new ObjectContextPackService()
export const assetDocumentObjectIntelligenceWriteService =
  new AssetDocumentObjectIntelligenceWriteService()
export const objectIntelligenceWriteService = assetDocumentObjectIntelligenceWriteService

export function contextPackSelectorPayload(payload: {
  object_ref_id?: string
  object_type?: string
  object_id?: string
}) {
  return {
    objectRefId: textOrNull(payload.object_ref_id),
    objectType: textOrNull(payload.object_type),
    objectId: textOrNull(payload.object_id),
  }
}
