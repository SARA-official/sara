import { CalendarPreparedSemanticsService } from '../CalendarPreparedSemanticsService'
import { createHash } from 'crypto'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import {
  PreparedObjectRouterService,
  preparedObjectRouterService,
} from './PreparedObjectRouterService'
import {
  PreparedEmailLaneBridgeService,
  type PreparedEmailLaneBridgeResult,
} from './PreparedEmailLaneBridgeService'
import {
  PreparedObjectSourceToolMappingService,
  type PreparedObjectRecommendedToolCall,
} from './PreparedObjectSourceToolMapping'
import { AssetDocumentObjectIntelligenceWriteService } from './ObjectIntelligenceServices'
import { PreparedSourceChainService } from './PreparedSourceChainService'
import { PreparedEmailSignalPipelineService } from '../prepared-work/PreparedEmailSignalPipelineService'

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? {})}::jsonb`
}

function jsonbArray(value: unknown[] = []) {
  return sql`${JSON.stringify(value)}::jsonb`
}

const SOURCE_POLICY = {
  raw_source_inspected: false,
  raw_bodies_included: false,
  prompt_1_executed: false,
  prompt_2_executed: false,
}

const OBJECT_LABELS: Record<string, string> = {
  task: 'Task',
  note: 'Note',
  calendar_event: 'Calendar event',
  email_message: 'Email message',
  email_thread: 'Email thread',
  asset: 'Asset',
  contact: 'Contact',
  company: 'Company',
  initiative: 'Initiative',
  initiative_goal: 'Initiative goal',
  initiative_deliverable: 'Initiative milestone',
  ai_proposal: 'AI proposal',
  agent_todo: 'Agent todo',
}

export interface PreparedObjectMetadataJob {
  tenant_id: string
  workspace_id: string | null
  object_ref_id: string
  object_type: string
  object_id: string
  source_hash: string
  source_kind: string
  full_enrichment_eligible?: boolean
}

interface DeterministicProjectionInput {
  title?: string | null
  summary_short?: string | null
  status_text?: string | null
  digest_text?: string | null
  projection_payload?: Record<string, unknown>
  processing_status: string
  enrichment_level: string
  detail_required: boolean
  detail_reason: string | null
  safe_to_answer_from_overview: boolean
  full_enrichment_eligible: boolean
  missing_context_flags: string[]
  ambiguity_flags: string[]
  risk_flags: string[]
  recommended_next_tool_calls: Array<{
    tool: string
    reason: string
    payload_preview: Record<string, unknown>
  }>
  agentic_reasoning_hints: string[]
  confidence_score: number
  urgency_score?: number | null
  importance_score?: number | null
}

interface DeterministicSourceProjection {
  title?: string | null
  summaryShort?: string | null
  statusText?: string | null
  digestText?: string | null
  projectionPayload?: Record<string, unknown>
  detailRequired?: boolean
  safeToAnswerFromOverview?: boolean
  fullEnrichmentEligible?: boolean
  confidenceScore?: number
  urgencyScore?: number | null
  importanceScore?: number | null
  intentLevel?: 'low' | 'medium' | 'high' | 'unknown'
  urgencyLevel?: 'low' | 'medium' | 'high' | 'unknown'
  importanceLevel?: 'low' | 'medium' | 'high' | 'unknown'
  semanticType?: string | null
  missingContextFlags?: string[]
  ambiguityFlags?: string[]
  riskFlags?: string[]
  reasoningHints?: string[]
  extractedPeople?: unknown[]
  extractedCompanies?: unknown[]
  extractedTopics?: unknown[]
  evidenceCount?: number
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const result: string[] = []
  for (const value of values) {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (trimmed && !result.includes(trimmed)) {
      result.push(trimmed)
    }
  }
  return result
}

function shortId(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 8)}...`
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function fullName(parts: Array<unknown>): string | null {
  return normalizeText(
    parts
      .map((part) => (typeof part === 'string' ? part.trim() : ''))
      .filter(Boolean)
      .join(' ')
  )
}

function contactValue(contacts: unknown, key: string): string | null {
  if (!contacts || typeof contacts !== 'object' || Array.isArray(contacts)) return null
  const value = (contacts as Record<string, unknown>)[key]
  return normalizeText(value)
}

function domainFromUrl(value: unknown): string | null {
  const text = normalizeText(value)
  if (!text) return null
  try {
    const candidate = text.includes('://') ? text : `https://${text}`
    return normalizeText(new URL(candidate).hostname.replace(/^www\./, '').toLowerCase())
  } catch {
    return normalizeText(
      text
        .replace(/^https?:\/\//, '')
        .replace(/^www\./, '')
        .split('/')[0]
    )
  }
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

function toIso(value: unknown): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return null
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

function priorityToImportanceScore(priority: unknown): number {
  const normalized = normalizeText(priority)?.toLowerCase()
  if (['urgent', 'critical', 'high'].includes(normalized ?? '')) return 80
  if (['medium', 'normal'].includes(normalized ?? '')) return 55
  if (['low'].includes(normalized ?? '')) return 35
  return 45
}

function scoreToLevel(score: number): 'low' | 'medium' | 'high' | 'unknown' {
  if (score >= 70) return 'high'
  if (score >= 40) return 'medium'
  if (score > 0) return 'low'
  return 'unknown'
}

function dueDateUrgencyScore(value: unknown): number {
  const iso = toIso(value)
  if (!iso) return 30
  const due = new Date(iso).getTime()
  if (!Number.isFinite(due)) return 30
  const days = Math.ceil((due - Date.now()) / 86_400_000)
  if (days < 0) return 90
  if (days <= 1) return 80
  if (days <= 3) return 65
  if (days <= 7) return 50
  return 35
}

function calendarUrgencyScore(value: unknown): number {
  const iso = toIso(value)
  if (!iso) return 35
  const start = new Date(iso).getTime()
  if (!Number.isFinite(start)) return 35
  const days = Math.ceil((start - Date.now()) / 86_400_000)
  if (days < 0) return 25
  if (days <= 1) return 85
  if (days <= 3) return 70
  if (days <= 7) return 55
  if (days <= 30) return 40
  return 25
}

function objectLabel(objectType: string): string {
  return OBJECT_LABELS[objectType] ?? objectType.replace(/_/g, ' ')
}

function requiresRawSourceForFinalAnswer(objectType: string): boolean {
  return [
    'task',
    'note',
    'calendar_event',
    'email_message',
    'email_thread',
    'asset',
    'ai_proposal',
    'agent_todo',
  ].includes(objectType)
}

function dedupeToolCalls(calls: PreparedObjectRecommendedToolCall[]) {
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

const EMAIL_BRIDGE_ITEM_TYPES = [
  'email_lane_a_gate',
  'email_lane_b_route',
  'email_lane_d_recommendation',
  'email_thread_lane_aggregate',
  'email_derived_asset_link',
]

const EMAIL_BRIDGE_EVIDENCE_TYPES = [
  'email_lane_a',
  'email_lane_b',
  'email_lane_c_topic_cluster',
  'email_lane_d',
  'email_derived_asset_link',
]

const ASSET_DOCUMENT_ITEM_TYPES = [
  'asset_document_text_state',
  'asset_document_excerpt',
  'asset_document_identifier',
]

const ASSET_DOCUMENT_EVIDENCE_TYPES = ['asset_document_text', 'asset_extraction_attempt']

const MAX_PREPARED_DOCUMENT_EXCERPT_CHARS = 1_500

function boundedExcerpt(value: string, maxChars = MAX_PREPARED_DOCUMENT_EXCERPT_CHARS): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars - 3)}...` : normalized
}

function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function extractDocumentIdentifiers(text: string): string[] {
  const normalized = text.replace(/\s+/g, ' ')
  const candidates = new Set<string>()
  const patterns = [
    /\b[A-Z0-9]{6,24}\b/g,
    /\b(?:invoice|rechnung|ref|reference|beleg|auftrag)[\s:#-]*([A-Z0-9][A-Z0-9-]{4,40})\b/gi,
  ]

  for (const pattern of patterns) {
    for (const match of normalized.matchAll(pattern)) {
      const value = (match[1] || match[0]).replace(/^[\s:#-]+|[\s:#-]+$/g, '')
      if (/[A-Z]/i.test(value) && /\d/.test(value)) {
        candidates.add(value)
      }
      if (candidates.size >= 12) break
    }
  }

  return Array.from(candidates).slice(0, 12)
}

export class PreparedMetadataDeterministicService {
  constructor(
    private db: Kysely<Database>,
    private router: PreparedObjectRouterService = preparedObjectRouterService,
    private emailLaneBridge: PreparedEmailLaneBridgeService = new PreparedEmailLaneBridgeService(
      db
    ),
    private sourceToolMapping: PreparedObjectSourceToolMappingService = new PreparedObjectSourceToolMappingService(
      db
    ),
    private objectIntelligenceWriteService = new AssetDocumentObjectIntelligenceWriteService(db),
    private emailSignalPipeline: PreparedEmailSignalPipelineService = new PreparedEmailSignalPipelineService(
      db
    ),
    private sourceChainService: PreparedSourceChainService = new PreparedSourceChainService(db)
  ) {}

  async upsertDeterministicMetadata(job: PreparedObjectMetadataJob) {
    const route = this.router.route({
      objectType: job.object_type,
      sourceKind: job.source_kind,
      fullEnrichmentEligible: job.full_enrichment_eligible,
    })
    const bridge = await this.emailLaneBridge.buildForJob(job)
    const sourceProjection = bridge ? null : await this.buildSourceProjection(job)
    const fullEnrichmentEligible =
      bridge?.fullEnrichmentEligible ??
      sourceProjection?.fullEnrichmentEligible ??
      route.fullEnrichmentEligible
    const detailRequired =
      bridge?.detailRequired ?? sourceProjection?.detailRequired ?? route.detailRequired
    const safeToAnswerFromOverview =
      bridge?.safeToAnswerFromOverview ??
      sourceProjection?.safeToAnswerFromOverview ??
      route.safeToAnswerFromOverview
    const confidenceScore =
      bridge?.confidenceScore ?? sourceProjection?.confidenceScore ?? route.confidenceScore
    const urgencyScore = sourceProjection?.urgencyScore ?? null
    const importanceScore = sourceProjection?.importanceScore ?? null
    const intentLevel = bridge?.intentLevel ?? sourceProjection?.intentLevel ?? route.intentLevel
    const urgencyLevel =
      bridge?.urgencyLevel ?? sourceProjection?.urgencyLevel ?? scoreToLevel(urgencyScore ?? 0)
    const importanceLevel =
      bridge?.importanceLevel ??
      sourceProjection?.importanceLevel ??
      scoreToLevel(importanceScore ?? 0) ??
      route.importanceLevel
    const routeMissingFlags =
      bridge && fullEnrichmentEligible !== route.fullEnrichmentEligible
        ? []
        : route.missingContextFlags
    const routeReasoningHints =
      bridge && fullEnrichmentEligible !== route.fullEnrichmentEligible ? [] : route.reasoningHints
    const detailReason =
      bridge?.detailReason ??
      (detailRequired ? 'Deterministic metadata only; full semantic enrichment is required.' : null)
    const missingContextFlags = this.buildMissingContextFlags(
      job,
      uniqueStrings([
        ...routeMissingFlags,
        ...(bridge?.missingContextFlags ?? []),
        ...(sourceProjection?.missingContextFlags ?? []),
      ]),
      fullEnrichmentEligible
    )
    const sourceDetailToolCall = detailRequired
      ? await this.sourceToolMapping.buildDetailToolCall(job)
      : null
    const recommendedNextToolCalls = this.buildRecommendedNextToolCalls(
      [
        ...(fullEnrichmentEligible
          ? route.recommendedNextToolCalls.map((call) => ({
              ...call,
              payload_preview: { object_ref_id: job.object_ref_id },
            }))
          : []),
        ...(bridge?.recommendedNextToolCalls ?? []),
      ],
      sourceDetailToolCall
    )
    const ambiguityFlags = uniqueStrings([
      ...(bridge?.ambiguityFlags ?? []),
      ...(sourceProjection?.ambiguityFlags ?? []),
    ])
    const riskFlags = uniqueStrings([
      ...(bridge?.riskFlags ?? []),
      ...(sourceProjection?.riskFlags ?? []),
    ])
    const reasoningHints = uniqueStrings([
      ...routeReasoningHints,
      ...(bridge?.reasoningHints ?? []),
      ...(sourceProjection?.reasoningHints ?? []),
    ])
    const projection = this.buildAgentContextProjection(job, {
      title: bridge?.title ?? sourceProjection?.title,
      summary_short: bridge?.summaryShort ?? sourceProjection?.summaryShort,
      status_text: bridge?.statusText ?? sourceProjection?.statusText,
      digest_text: bridge?.digestText ?? sourceProjection?.digestText,
      projection_payload: {
        ...(sourceProjection?.projectionPayload ?? {}),
        ...(bridge?.projectionPayload ?? {}),
      },
      processing_status: 'partial',
      enrichment_level: 'deterministic',
      detail_required: detailRequired,
      detail_reason: detailReason,
      safe_to_answer_from_overview: safeToAnswerFromOverview,
      full_enrichment_eligible: fullEnrichmentEligible,
      missing_context_flags: missingContextFlags,
      ambiguity_flags: ambiguityFlags,
      risk_flags: riskFlags,
      recommended_next_tool_calls: recommendedNextToolCalls,
      agentic_reasoning_hints: reasoningHints,
      confidence_score: confidenceScore,
      urgency_score: urgencyScore,
      importance_score: importanceScore,
    })

    await this.db
      .insertInto('prepared_object_metadata')
      .values({
        tenant_id: job.tenant_id,
        workspace_id: job.workspace_id,
        object_ref_id: job.object_ref_id,
        object_type: job.object_type,
        object_id: job.object_id,
        source_hash: job.source_hash,
        processing_status: 'partial',
        enrichment_level: 'deterministic',
        title: projection.title,
        short_summary: projection.summary_short,
        agentic_summary: projection.digest_text,
        semantic_type: bridge?.semanticType ?? sourceProjection?.semanticType ?? null,
        intent_level: intentLevel,
        urgency_level: urgencyLevel,
        importance_level: importanceLevel,
        extracted_people: jsonbArray(
          bridge?.extractedPeople ?? sourceProjection?.extractedPeople ?? []
        ),
        extracted_companies: jsonbArray(
          bridge?.extractedCompanies ?? sourceProjection?.extractedCompanies ?? []
        ),
        extracted_topics: jsonbArray(
          bridge?.extractedTopics ?? sourceProjection?.extractedTopics ?? []
        ),
        extracted_dates: jsonbArray([]),
        extracted_locations: jsonbArray([]),
        missing_context_flags: jsonbArray(missingContextFlags),
        ambiguity_flags: jsonbArray(ambiguityFlags),
        risk_flags: jsonbArray(riskFlags),
        recommended_next_tool_calls: jsonbArray(recommendedNextToolCalls),
        agentic_reasoning_hints: jsonbArray(reasoningHints),
        confidence_score: confidenceScore,
        detail_required: detailRequired,
        detail_reason: detailReason,
        safe_to_answer_from_overview: safeToAnswerFromOverview,
        full_enrichment_eligible: fullEnrichmentEligible,
        evidence_count: bridge?.evidence.length ?? sourceProjection?.evidenceCount ?? 0,
      } as any)
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'object_ref_id']).doUpdateSet({
          workspace_id: job.workspace_id,
          source_hash: job.source_hash,
          processing_status: 'partial',
          enrichment_level: 'deterministic',
          title: projection.title,
          short_summary: projection.summary_short,
          agentic_summary: projection.digest_text,
          semantic_type: bridge?.semanticType ?? sourceProjection?.semanticType ?? null,
          intent_level: intentLevel,
          urgency_level: urgencyLevel,
          importance_level: importanceLevel,
          extracted_people: jsonbArray(
            bridge?.extractedPeople ?? sourceProjection?.extractedPeople ?? []
          ),
          extracted_companies: jsonbArray(
            bridge?.extractedCompanies ?? sourceProjection?.extractedCompanies ?? []
          ),
          extracted_topics: jsonbArray(
            bridge?.extractedTopics ?? sourceProjection?.extractedTopics ?? []
          ),
          ambiguity_flags: jsonbArray(ambiguityFlags),
          risk_flags: jsonbArray(riskFlags),
          missing_context_flags: jsonbArray(missingContextFlags),
          recommended_next_tool_calls: jsonbArray(recommendedNextToolCalls),
          agentic_reasoning_hints: jsonbArray(reasoningHints),
          confidence_score: confidenceScore,
          detail_required: detailRequired,
          detail_reason: detailReason,
          safe_to_answer_from_overview: safeToAnswerFromOverview,
          full_enrichment_eligible: fullEnrichmentEligible,
          evidence_count: bridge?.evidence.length ?? sourceProjection?.evidenceCount ?? 0,
          prepared_at: new Date(),
          updated_at: new Date(),
        } as any)
      )
      .execute()

    await this.upsertAgentContextProjection(job, projection)
    await this.replaceEmailBridgeSidecars(job, bridge)
    await this.replaceAssetDocumentSidecars(job)
    await this.objectIntelligenceWriteService.syncObject(job)
    await this.emailSignalPipeline.ensureForObject({
      tenantId: job.tenant_id,
      objectRefId: job.object_ref_id,
      priorityClass: 'p3',
    })
    await this.sourceChainService.materializeForPreparedObject(job)

    await this.db
      .updateTable('object_ref')
      .set({
        ai_enrichment_state: fullEnrichmentEligible ? 'partial' : 'completed',
        last_enriched_at: new Date(),
        enrichment_error: null,
        updated_at: new Date(),
      } as any)
      .where('id', '=', job.object_ref_id)
      .where('tenant_id', '=', job.tenant_id)
      .execute()
  }

  async upsertSkippedFullEnrichmentMetadata(
    job: PreparedObjectMetadataJob,
    reason: string
  ): Promise<void> {
    const route = this.router.route({
      objectType: job.object_type,
      sourceKind: job.source_kind,
      fullEnrichmentEligible: job.full_enrichment_eligible,
    })
    const missingContextFlags = this.buildMissingContextFlags(
      job,
      Array.from(new Set([...route.missingContextFlags, 'full_enrichment_skipped'])),
      true
    )
    const reasoningHints = Array.from(new Set([...route.reasoningHints, reason]))
    const recommendedNextToolCalls = this.buildRecommendedNextToolCalls(
      [],
      await this.sourceToolMapping.buildDetailToolCall(job)
    )
    const projection = this.buildAgentContextProjection(job, {
      processing_status: 'partial',
      enrichment_level: 'deterministic',
      detail_required: true,
      detail_reason: 'Full enrichment is eligible but was skipped.',
      safe_to_answer_from_overview: false,
      full_enrichment_eligible: true,
      missing_context_flags: missingContextFlags,
      ambiguity_flags: [],
      risk_flags: [],
      recommended_next_tool_calls: recommendedNextToolCalls,
      agentic_reasoning_hints: reasoningHints,
      confidence_score: 0.5,
    })

    await this.db
      .insertInto('prepared_object_metadata')
      .values({
        tenant_id: job.tenant_id,
        workspace_id: job.workspace_id,
        object_ref_id: job.object_ref_id,
        object_type: job.object_type,
        object_id: job.object_id,
        source_hash: job.source_hash,
        processing_status: 'partial',
        enrichment_level: 'deterministic',
        title: projection.title,
        short_summary: projection.summary_short,
        agentic_summary: projection.digest_text,
        intent_level: 'high',
        urgency_level: 'unknown',
        importance_level: 'medium',
        extracted_people: jsonbArray([]),
        extracted_companies: jsonbArray([]),
        extracted_topics: jsonbArray([]),
        extracted_dates: jsonbArray([]),
        extracted_locations: jsonbArray([]),
        missing_context_flags: jsonbArray(missingContextFlags),
        ambiguity_flags: jsonbArray([]),
        risk_flags: jsonbArray([]),
        recommended_next_tool_calls: jsonbArray(recommendedNextToolCalls),
        agentic_reasoning_hints: jsonbArray(reasoningHints),
        confidence_score: 0.5,
        detail_required: true,
        detail_reason: 'Full enrichment is eligible but was skipped.',
        safe_to_answer_from_overview: false,
        full_enrichment_eligible: true,
      } as any)
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'object_ref_id']).doUpdateSet({
          processing_status: 'partial',
          enrichment_level: 'deterministic',
          title: projection.title,
          short_summary: projection.summary_short,
          agentic_summary: projection.digest_text,
          missing_context_flags: jsonbArray(missingContextFlags),
          recommended_next_tool_calls: jsonbArray(recommendedNextToolCalls),
          agentic_reasoning_hints: jsonbArray(reasoningHints),
          confidence_score: 0.5,
          detail_required: true,
          detail_reason: 'Full enrichment is eligible but was skipped.',
          safe_to_answer_from_overview: false,
          full_enrichment_eligible: true,
          prepared_at: new Date(),
          updated_at: new Date(),
        } as any)
      )
      .execute()

    await this.upsertAgentContextProjection(job, projection)

    await this.db
      .updateTable('object_ref')
      .set({
        ai_enrichment_state: 'partial',
        last_enriched_at: new Date(),
        enrichment_error: jsonb({ skipped: true, reason }),
        updated_at: new Date(),
      } as any)
      .where('id', '=', job.object_ref_id)
      .where('tenant_id', '=', job.tenant_id)
      .execute()
  }

  private buildMissingContextFlags(
    job: PreparedObjectMetadataJob,
    flags: string[],
    fullEnrichmentEligible: boolean
  ): string[] {
    return uniqueStrings([
      ...flags,
      ...(flags.includes('full_enrichment_skipped') || fullEnrichmentEligible
        ? ['full_agentic_enrichment_not_run']
        : []),
      ...(requiresRawSourceForFinalAnswer(job.object_type) && fullEnrichmentEligible
        ? ['raw_source_required']
        : []),
    ])
  }

  private buildRecommendedNextToolCalls(
    routeCalls: PreparedObjectRecommendedToolCall[],
    sourceDetailToolCall: PreparedObjectRecommendedToolCall | null
  ) {
    return dedupeToolCalls([...routeCalls, ...(sourceDetailToolCall ? [sourceDetailToolCall] : [])])
  }

  private buildAgentContextProjection(
    job: PreparedObjectMetadataJob,
    input: DeterministicProjectionInput
  ): Record<string, unknown> {
    const {
      title: titleOverride,
      summary_short: summaryOverride,
      status_text: statusOverride,
      digest_text: digestOverride,
      projection_payload: extraPayload = {},
      ...serializableInput
    } = input
    const label = objectLabel(job.object_type)
    const rawSourceRequired =
      input.detail_required && requiresRawSourceForFinalAnswer(job.object_type)
    const rawSourceRecommended = input.detail_required && !rawSourceRequired
    const blockingUnknowns = uniqueStrings([
      ...(input.detail_required ? input.missing_context_flags : []),
      ...(rawSourceRequired ? ['raw_source_required'] : []),
      ...(rawSourceRecommended ? ['source_detail_recommended'] : []),
      ...input.ambiguity_flags,
      ...input.risk_flags,
    ])
    const metadataStatus =
      input.detail_required || blockingUnknowns.length > 0 ? 'incomplete' : 'deterministic_ready'
    const safeToAnswerFromMetadata = Boolean(
      input.safe_to_answer_from_overview &&
      !input.detail_required &&
      !rawSourceRequired &&
      blockingUnknowns.length === 0
    )
    const title = titleOverride || `${label} ${shortId(job.object_id)}`
    const summaryShort = summaryOverride || this.buildSummaryShort(job, label, metadataStatus)
    const statusText = statusOverride || this.buildStatusText(label, input, metadataStatus)
    const digestText =
      digestOverride ||
      this.buildDigestText(job, label, {
        metadataStatus,
        rawSourceRequired,
        rawSourceRecommended,
      })

    return {
      title,
      summary_short: summaryShort,
      status_text: statusText,
      digest_text: digestText,
      ...extraPayload,
      metadata_status: metadataStatus,
      source_policy: SOURCE_POLICY,
      safe_to_answer_from_metadata: safeToAnswerFromMetadata,
      raw_source_required: rawSourceRequired,
      raw_source_recommended: rawSourceRecommended,
      blocking_unknowns: blockingUnknowns,
      answerability: {
        safe_to_answer_from_metadata: safeToAnswerFromMetadata,
        detail_required: input.detail_required,
        raw_source_required: rawSourceRequired,
        blocking_unknowns: blockingUnknowns,
        confidence_score: input.confidence_score,
        metadata_status: metadataStatus,
      },
      ...serializableInput,
      safe_to_answer_from_overview: serializableInput.safe_to_answer_from_overview,
      recommended_next_tool_calls: serializableInput.recommended_next_tool_calls,
    }
  }

  private async buildSourceProjection(
    job: PreparedObjectMetadataJob
  ): Promise<DeterministicSourceProjection | null> {
    switch (job.object_type) {
      case 'task':
        return this.buildTaskProjection(job)
      case 'note':
        return this.buildNoteProjection(job)
      case 'calendar_event':
        return this.buildCalendarEventProjection(job)
      case 'asset':
        return this.buildAssetProjection(job)
      case 'contact':
        return this.buildContactProjection(job)
      case 'company':
        return this.buildCompanyProjection(job)
      case 'initiative':
        return this.buildInitiativeProjection(job)
      case 'initiative_goal':
        return this.buildInitiativeGoalProjection(job)
      case 'initiative_deliverable':
        return this.buildInitiativeDeliverableProjection(job)
      case 'ai_proposal':
        return this.buildAIProposalProjection(job)
      case 'agent_todo':
        return this.buildAgentTodoProjection(job)
      default:
        return null
    }
  }

  private async buildTaskProjection(
    job: PreparedObjectMetadataJob
  ): Promise<DeterministicSourceProjection | null> {
    const task = await this.db
      .selectFrom('task')
      .select((_eb) => [
        'id',
        'tenant_id',
        'title',
        'status',
        'priority',
        'due_date',
        'completed_at',
        'board_id',
        'goal_id',
        'project_id',
        'initiative_id',
        'company_id',
        'hat_id',
        'assignee_user_profile_id',
        'assigned_agent_id',
        'created_by_user_profile_id',
        'created_by_agent_id',
        'support_level',
        'energy_required',
        'cognitive_load',
        'emotional_friction',
        'waiting_for_object_type',
        'waiting_for_object_id',
        'waiting_for_person_name',
        'waiting_since',
        'follow_up_at',
        sql<string | null>`task.person_id`.as('person_id'),
        sql<boolean>`task.description IS NOT NULL AND btrim(task.description) <> ''`.as(
          'description_present'
        ),
        sql<boolean>`task.definition_of_done IS NOT NULL AND btrim(task.definition_of_done) <> ''`.as(
          'definition_of_done_present'
        ),
        sql<boolean>`task.next_action IS NOT NULL AND btrim(task.next_action) <> ''`.as(
          'next_action_present'
        ),
      ])
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.object_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!task) return null

    const urgencyScore = clampScore(dueDateUrgencyScore(task.due_date))
    const importanceScore = clampScore(priorityToImportanceScore(task.priority))
    const title = normalizeText(task.title) || `Task ${shortId(job.object_id)}`
    const dueLabel = toIso(task.due_date) ? ` due ${toIso(task.due_date)}` : ''
    const summaryShort = `Task "${title}" is ${task.status || 'unknown'}${dueLabel}.`

    return {
      title,
      summaryShort,
      statusText: `Task status: ${task.status || 'unknown'}; priority: ${
        task.priority || 'unknown'
      }.`,
      digestText: `${summaryShort} Metadata includes task routing/status fields only; description and execution body are not included.`,
      projectionPayload: {
        deterministic_result: {
          object_type: 'task',
          title,
          status: task.status ?? null,
          priority: task.priority ?? null,
          due_at: toIso(task.due_date),
          completed_at: toIso(task.completed_at),
          assignee_user_profile_id: task.assignee_user_profile_id ?? null,
          assigned_agent_id: task.assigned_agent_id ?? null,
          created_by_user_profile_id: task.created_by_user_profile_id ?? null,
          created_by_agent_id: task.created_by_agent_id ?? null,
          contact_id: task.person_id ?? null,
          company_id: task.company_id ?? null,
          board_id: task.board_id ?? null,
          goal_id: task.goal_id ?? null,
          project_id: task.project_id ?? null,
          initiative_id: task.initiative_id ?? null,
          hat_id: task.hat_id ?? null,
          support_level: task.support_level ?? null,
          energy_required: task.energy_required ?? null,
          cognitive_load: task.cognitive_load ?? null,
          emotional_friction: task.emotional_friction ?? null,
          waiting_for_object_type: task.waiting_for_object_type ?? null,
          waiting_for_object_id: task.waiting_for_object_id ?? null,
          waiting_for_person_name: task.waiting_for_person_name ?? null,
          waiting_since: toIso(task.waiting_since),
          follow_up_at: toIso(task.follow_up_at),
          description_present: Boolean(task.description_present),
          definition_of_done_present: Boolean(task.definition_of_done_present),
          next_action_present: Boolean(task.next_action_present),
        },
      },
      detailRequired: true,
      safeToAnswerFromOverview: false,
      fullEnrichmentEligible: true,
      confidenceScore: 0.62,
      urgencyScore,
      importanceScore,
      intentLevel: 'high',
      urgencyLevel: scoreToLevel(urgencyScore),
      importanceLevel: scoreToLevel(importanceScore),
      semanticType: 'task_metadata',
      missingContextFlags: ['task_detail_required_for_final_answer'],
      reasoningHints: ['task_projection_metadata_only', 'task_description_not_included'],
    }
  }

  private async buildNoteProjection(
    job: PreparedObjectMetadataJob
  ): Promise<DeterministicSourceProjection | null> {
    const note = await this.db
      .selectFrom('notes as note')
      .leftJoin('note_folder as folder', 'folder.id', 'note.note_folder_id')
      .select([
        'note.id',
        'note.tenant_id',
        'note.owner_id',
        'note.title',
        'note.status',
        'note.pinned',
        'note.note_folder_id',
        'note.current_asset_id',
        'note.current_asset_version_id',
        'note.word_count',
        'folder.name as folder_name',
      ])
      .select((eb) => [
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

    if (!note) return null

    const linkRows = await this.db
      .selectFrom('note_links')
      .select(['entity_type', 'link_type'])
      .where('tenant_id', '=', job.tenant_id)
      .where('note_id', '=', job.object_id)
      .orderBy('entity_type', 'asc')
      .orderBy('link_type', 'asc')
      .execute()
    const linkHints = linkRows.slice(0, 12).map((link) => ({
      entity_type: link.entity_type,
      link_type: link.link_type,
    }))
    const title = normalizeText(note.title) || `Note ${shortId(job.object_id)}`
    const importanceScore = note.pinned ? 50 : 35

    return {
      title,
      summaryShort: `Note "${title}" is ${note.status || 'unknown'}; body content is not included.`,
      statusText: `Note status: ${note.status || 'unknown'}; pinned: ${Boolean(note.pinned)}.`,
      digestText: `Note "${title}" has metadata-only context with author/link hints. Inspect the note source before using its body meaning.`,
      projectionPayload: {
        deterministic_result: {
          object_type: 'note',
          title,
          status: note.status ?? null,
          owner_id: note.owner_id ?? null,
          pinned: Boolean(note.pinned),
          note_folder_id: note.note_folder_id ?? null,
          folder_name: note.folder_name ?? null,
          current_asset_id: note.current_asset_id ?? null,
          current_asset_version_id: note.current_asset_version_id ?? null,
          word_count: note.word_count ?? null,
          preview_text_present: Boolean(note.preview_text_present),
          link_count: Number(note.link_count ?? 0),
          link_hints: linkHints,
        },
      },
      detailRequired: true,
      safeToAnswerFromOverview: false,
      fullEnrichmentEligible: true,
      confidenceScore: 0.58,
      urgencyScore: 20,
      importanceScore,
      intentLevel: 'high',
      urgencyLevel: 'low',
      importanceLevel: scoreToLevel(importanceScore),
      semanticType: 'note_metadata',
      missingContextFlags: ['note_detail_required_for_final_answer'],
      reasoningHints: ['note_projection_metadata_only', 'note_body_not_included'],
    }
  }

  private async buildCalendarEventProjection(
    job: PreparedObjectMetadataJob
  ): Promise<DeterministicSourceProjection | null> {
    const event = await this.db
      .selectFrom('calendar_event as event')
      .select((eb) => [
        'event.id',
        'event.tenant_id',
        'event.user_id',
        'event.source_provider',
        'event.source_account_id',
        'event.calendar_container_id',
        'event.title',
        'event.status',
        'event.visibility',
        'event.is_all_day',
        'event.start_time',
        'event.end_time',
        'event.start_date',
        'event.end_date',
        'event.recurrence_rule',
        'event.series_master_source_object_id',
        'event.recurrence_id',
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

    if (!event) return null

    await new CalendarPreparedSemanticsService(this.db).prepareEventById(
      job.tenant_id,
      event.user_id,
      event.id
    )

    const attendeeCount = Number(event.attendee_count ?? 0)
    const organizerPresent = Number(event.organizer_count ?? 0) > 0
    const title = normalizeText(event.title) || `Calendar event ${shortId(job.object_id)}`
    const start = toIso(event.start_time) || event.start_date || null
    const end = toIso(event.end_time) || event.end_date || null
    const urgencyScore = clampScore(calendarUrgencyScore(event.start_time ?? event.start_date))
    const importanceScore = clampScore(
      attendeeCount > 0 || organizerPresent || event.conference_present ? 65 : 45
    )

    return {
      title,
      summaryShort: `Calendar event "${title}" starts ${start || 'at an unknown time'}.`,
      statusText: `Calendar status: ${event.status || 'unknown'}; attendees: ${attendeeCount}.`,
      digestText: `Calendar event "${title}" has timing and participation metadata only. Description and location text are not included.`,
      projectionPayload: {
        deterministic_result: {
          object_type: 'calendar_event',
          title,
          starts_at: start,
          ends_at: end,
          is_all_day: Boolean(event.is_all_day),
          status: event.status ?? null,
          visibility: event.visibility ?? null,
          source_provider: event.source_provider ?? null,
          source_account_id: event.source_account_id ?? null,
          calendar_container_id: event.calendar_container_id ?? null,
          attendee_count: attendeeCount,
          organizer_present: organizerPresent,
          location_present: Boolean(event.location_present),
          description_present: Boolean(event.description_present),
          conference_present: Boolean(event.conference_present),
          recurring: Boolean(event.recurrence_rule || event.series_master_source_object_id),
          series_master_source_object_id: event.series_master_source_object_id ?? null,
          recurrence_id: event.recurrence_id ?? null,
        },
      },
      detailRequired: true,
      safeToAnswerFromOverview: false,
      fullEnrichmentEligible: job.full_enrichment_eligible ?? true,
      confidenceScore: 0.63,
      urgencyScore,
      importanceScore,
      intentLevel: 'high',
      urgencyLevel: scoreToLevel(urgencyScore),
      importanceLevel: scoreToLevel(importanceScore),
      semanticType: 'calendar_event_metadata',
      missingContextFlags: ['calendar_event_detail_required_for_preparation_or_ranking'],
      reasoningHints: ['calendar_projection_metadata_only', 'calendar_description_not_included'],
    }
  }

  private async buildAssetProjection(
    job: PreparedObjectMetadataJob
  ): Promise<DeterministicSourceProjection | null> {
    const asset = await this.db
      .selectFrom('assets as asset')
      .where('asset.work_capture_id', 'is', null)
      .leftJoin('asset_versions as version', (join) =>
        join
          .onRef('version.asset_id', '=', 'asset.id')
          .onRef('version.version_number', '=', 'asset.current_version')
          .on('version.deleted_at', 'is', null)
      )
      .select((eb) => [
        'asset.id',
        'asset.tenant_id',
        'asset.owner_id',
        'asset.title',
        'asset.original_filename',
        'asset.mime',
        'asset.size_bytes',
        'asset.current_version',
        'asset.status',
        'asset.read_only',
        'asset.no_ai_usage',
        'version.id as current_asset_version_id',
        'version.filename as current_filename',
        'version.mime as current_mime',
        'version.size_bytes as current_size_bytes',
        'version.status as current_version_status',
        sql<boolean>`asset.description IS NOT NULL AND btrim(asset.description) <> ''`.as(
          'description_present'
        ),
        eb
          .selectFrom('asset_text as text')
          .select(sql<number>`count(*)`.as('count'))
          .whereRef('text.asset_version_id', '=', 'version.id')
          .as('text_row_count'),
        sql<number>`COALESCE((
          SELECT length(btrim(text.text_plain))
          FROM asset_text text
          WHERE text.asset_version_id = version.id
          LIMIT 1
        ), 0)`.as('text_normalized_char_count'),
        sql<string | null>`(
          SELECT attempt.quality_state
          FROM asset_text_extraction_attempt attempt
          WHERE attempt.asset_version_id = version.id
          ORDER BY attempt.created_at DESC
          LIMIT 1
        )`.as('latest_extraction_quality'),
        sql<any>`(
          SELECT attempt.warnings_json
          FROM asset_text_extraction_attempt attempt
          WHERE attempt.asset_version_id = version.id
          ORDER BY attempt.created_at DESC
          LIMIT 1
        )`.as('latest_extraction_warnings'),
      ])
      .where('asset.tenant_id', '=', job.tenant_id)
      .where('asset.id', '=', job.object_id)
      .where('asset.deleted_at', 'is', null)
      .executeTakeFirst()

    if (!asset) return null

    const title =
      normalizeText(asset.title) ||
      normalizeText(asset.original_filename) ||
      `Asset ${shortId(job.object_id)}`
    const filename = normalizeText(asset.current_filename) || asset.original_filename || null
    const mime = normalizeText(asset.current_mime) || asset.mime || null
    const sizeBytes = Number(asset.current_size_bytes ?? asset.size_bytes ?? 0) || null
    const textRowCount = Number((asset as any).text_row_count ?? 0)
    const textNormalizedCharCount = Number((asset as any).text_normalized_char_count ?? 0)
    const textExists = textNormalizedCharCount > 0
    const latestExtractionQuality = normalizeText((asset as any).latest_extraction_quality)
    const latestExtractionWarnings = Array.isArray((asset as any).latest_extraction_warnings)
      ? ((asset as any).latest_extraction_warnings as unknown[])
          .map((warning) => normalizeText(warning))
          .filter(Boolean)
      : []
    const textEmpty =
      !textExists && (textRowCount > 0 || latestExtractionQuality === 'completed_empty')
    const readableForAi = textExists && !asset.no_ai_usage
    const extractionQuality =
      latestExtractionQuality || (textExists ? 'usable' : textEmpty ? 'completed_empty' : 'missing')
    const isDocumentLike = Boolean(
      textExists ||
      (mime &&
        !mime.startsWith('image/') &&
        !mime.startsWith('audio/') &&
        !mime.startsWith('video/'))
    )
    const importanceScore = isDocumentLike ? 50 : 35

    return {
      title,
      summaryShort: `Asset "${title}" is ${asset.status || 'unknown'} (${mime || 'unknown MIME'}).`,
      statusText: `Asset status: ${asset.status || 'unknown'}; current version: ${
        asset.current_version ?? 'unknown'
      }.`,
      digestText: textExists
        ? `Asset "${title}" has extracted document text metadata and bounded excerpts available as prepared sidecars; full file text and binary content are not included.`
        : `Asset "${title}" has metadata-only context. File text, description, and binary content are not included.`,
      projectionPayload: {
        deterministic_result: {
          object_type: 'asset',
          title,
          filename,
          original_filename: asset.original_filename ?? null,
          mime,
          size_bytes: sizeBytes,
          status: asset.status ?? null,
          current_version: asset.current_version ?? null,
          current_asset_version_id: asset.current_asset_version_id ?? null,
          current_version_status: asset.current_version_status ?? null,
          owner_id: asset.owner_id ?? null,
          read_only: Boolean(asset.read_only),
          no_ai_usage: Boolean(asset.no_ai_usage),
          description_present: Boolean(asset.description_present),
          text_exists: textExists,
          text_empty: textEmpty,
          readable_for_ai: readableForAi,
          extraction_quality: extractionQuality,
          extraction_warnings: latestExtractionWarnings,
          normalized_char_count: textNormalizedCharCount,
          document_like: isDocumentLike,
        },
      },
      detailRequired: true,
      safeToAnswerFromOverview: false,
      fullEnrichmentEligible: isDocumentLike,
      confidenceScore: 0.6,
      urgencyScore: 20,
      importanceScore,
      intentLevel: isDocumentLike ? 'high' : 'medium',
      urgencyLevel: 'low',
      importanceLevel: scoreToLevel(importanceScore),
      semanticType: 'asset_metadata',
      missingContextFlags: ['asset_detail_required_for_content_questions'],
      reasoningHints: textExists
        ? ['asset_projection_metadata_only', 'asset_text_bounded_excerpt_only']
        : ['asset_projection_metadata_only', 'asset_text_not_included'],
    }
  }

  private async buildContactProjection(
    job: PreparedObjectMetadataJob
  ): Promise<DeterministicSourceProjection | null> {
    const contact = await this.db
      .selectFrom('contact as contact')
      .select((eb) => [
        'contact.id',
        'contact.first_name',
        'contact.last_name',
        'contact.title_before',
        'contact.title_after',
        'contact.nickname',
        'contact.formality',
        'contact.preferred_language',
        'contact.gender',
        'contact.linkedin_url',
        'contact.contacts',
        'contact.tags',
        'contact.created_at',
        'contact.updated_at',
        sql<boolean>`contact.notes IS NOT NULL AND btrim(contact.notes) <> ''`.as('notes_present'),
        eb
          .selectFrom('contact_company as link')
          .select(sql<number>`count(*)`.as('count'))
          .whereRef('link.contact_id', '=', 'contact.id')
          .where('link.tenant_id', '=', job.tenant_id)
          .as('company_count'),
      ])
      .where('contact.tenant_id', '=', job.tenant_id)
      .where('contact.id', '=', job.object_id)
      .executeTakeFirst()

    if (!contact) return null

    const name = fullName([
      contact.title_before,
      contact.first_name,
      contact.last_name,
      contact.title_after,
    ])
    const title = name || contact.nickname || `Contact ${shortId(job.object_id)}`
    const email = contactValue(contact.contacts, 'email')
    const phone = contactValue(contact.contacts, 'phone')
    const companyCount = Number(contact.company_count ?? 0)
    const tags = Object.keys((contact.tags ?? {}) as Record<string, unknown>)

    return {
      title,
      summaryShort: `Contact "${title}" has deterministic CRM identity metadata.`,
      statusText: `Contact identity: ${email ? 'email present' : 'email missing'}; linked companies: ${companyCount}.`,
      digestText: `Contact "${title}" has structured CRM identity fields only. Notes and relationship meaning require contact detail or graph review.`,
      projectionPayload: {
        deterministic_result: {
          object_type: 'contact',
          full_name: name,
          first_name: contact.first_name ?? null,
          last_name: contact.last_name ?? null,
          nickname: contact.nickname ?? null,
          email,
          phone_present: Boolean(phone),
          formality: contact.formality ?? null,
          preferred_language: contact.preferred_language ?? null,
          gender: contact.gender ?? null,
          linkedin_url_present: Boolean(contact.linkedin_url),
          notes_present: Boolean(contact.notes_present),
          company_count: companyCount,
          tag_keys: tags.slice(0, 20),
        },
      },
      detailRequired: true,
      safeToAnswerFromOverview: false,
      fullEnrichmentEligible: true,
      confidenceScore: email ? 0.76 : 0.66,
      urgencyScore: 20,
      importanceScore: companyCount > 0 ? 55 : 45,
      intentLevel: 'high',
      urgencyLevel: 'low',
      importanceLevel: companyCount > 0 ? 'medium' : 'medium',
      semanticType: 'contact_identity',
      missingContextFlags: ['contact_detail_required_for_identity_or_relationship_claims'],
      reasoningHints: ['contact_projection_structured_identity_only', 'contact_notes_not_included'],
    }
  }

  private async buildCompanyProjection(
    job: PreparedObjectMetadataJob
  ): Promise<DeterministicSourceProjection | null> {
    const company = await this.db
      .selectFrom('company as company')
      .select((eb) => [
        'company.id',
        'company.name',
        'company.industry',
        'company.website',
        'company.size',
        'company.contacts',
        'company.metadata',
        'company.created_at',
        'company.updated_at',
        eb
          .selectFrom('contact_company as link')
          .select(sql<number>`count(*)`.as('count'))
          .whereRef('link.company_id', '=', 'company.id')
          .where('link.tenant_id', '=', job.tenant_id)
          .as('contact_count'),
      ])
      .where('company.tenant_id', '=', job.tenant_id)
      .where('company.id', '=', job.object_id)
      .executeTakeFirst()

    if (!company) return null

    const title = normalizeText(company.name) || `Company ${shortId(job.object_id)}`
    const domain = domainFromUrl(company.website)
    const contactCount = Number(company.contact_count ?? 0)

    return {
      title,
      summaryShort: `Company "${title}" has deterministic CRM company metadata.`,
      statusText: `Company profile: ${domain || 'no domain'}; linked contacts: ${contactCount}.`,
      digestText: `Company "${title}" has structured CRM fields only. Relationship strength and business priority require source/detail or graph review.`,
      projectionPayload: {
        deterministic_result: {
          object_type: 'company',
          name: title,
          industry: company.industry ?? null,
          website_present: Boolean(company.website),
          domain,
          size: company.size ?? null,
          contact_count: contactCount,
          contact_metadata_keys: Object.keys(
            (company.contacts ?? {}) as Record<string, unknown>
          ).slice(0, 20),
          metadata_key_count: objectKeyCount(company.metadata),
        },
      },
      detailRequired: true,
      safeToAnswerFromOverview: false,
      fullEnrichmentEligible: true,
      confidenceScore: domain ? 0.76 : 0.68,
      urgencyScore: 20,
      importanceScore: contactCount > 0 ? 60 : 45,
      intentLevel: 'high',
      urgencyLevel: 'low',
      importanceLevel: contactCount > 0 ? 'medium' : 'medium',
      semanticType: 'company_identity',
      missingContextFlags: ['company_detail_required_for_identity_or_relationship_claims'],
      reasoningHints: ['company_projection_structured_identity_only'],
    }
  }

  private async buildInitiativeProjection(
    job: PreparedObjectMetadataJob
  ): Promise<DeterministicSourceProjection | null> {
    const initiative = await this.db
      .selectFrom('initiative as initiative')
      .select((eb) => [
        'initiative.id',
        'initiative.hat_id',
        'initiative.name',
        'initiative.code',
        'initiative.status',
        'initiative.type',
        'initiative.owner_person_id',
        'initiative.lead_agent_id',
        'initiative.strategic_theme_id',
        'initiative.start_date',
        'initiative.target_date',
        'initiative.estimated_weeks',
        'initiative.risk_level',
        'initiative.priority',
        'initiative.budget_planned',
        'initiative.resource_alloc_pct',
        'initiative.created_at',
        'initiative.updated_at',
        sql<boolean>`initiative.definition IS NOT NULL AND btrim(initiative.definition) <> ''`.as(
          'definition_present'
        ),
        sql<boolean>`initiative.notes IS NOT NULL AND btrim(initiative.notes) <> ''`.as(
          'notes_present'
        ),
        sql<boolean>`initiative.mission_statement IS NOT NULL AND btrim(initiative.mission_statement) <> ''`.as(
          'mission_present'
        ),
        eb
          .selectFrom('initiative_goal as goal')
          .select(sql<number>`count(*)`.as('count'))
          .whereRef('goal.initiative_id', '=', 'initiative.id')
          .where('goal.tenant_id', '=', job.tenant_id)
          .as('goal_count'),
        eb
          .selectFrom('initiative_deliverable as deliverable')
          .select(sql<number>`count(*)`.as('count'))
          .whereRef('deliverable.initiative_id', '=', 'initiative.id')
          .where('deliverable.tenant_id', '=', job.tenant_id)
          .as('deliverable_count'),
      ])
      .where('initiative.tenant_id', '=', job.tenant_id)
      .where('initiative.id', '=', job.object_id)
      .executeTakeFirst()

    if (!initiative) return null

    const title = normalizeText(initiative.name) || `Initiative ${shortId(job.object_id)}`
    const goalCount = Number(initiative.goal_count ?? 0)
    const deliverableCount = Number(initiative.deliverable_count ?? 0)
    const priorityScore =
      Number(initiative.priority ?? 0) > 0 ? Number(initiative.priority) * 10 : 55
    const importanceScore = clampScore(priorityScore + (goalCount || deliverableCount ? 10 : 0))
    const urgencyScore = clampScore(dueDateUrgencyScore(initiative.target_date))

    return {
      title,
      summaryShort: `Initiative "${title}" is ${initiative.status || 'unknown'}.`,
      statusText: `Initiative status: ${initiative.status || 'unknown'}; goals: ${goalCount}; deliverables: ${deliverableCount}.`,
      digestText: `Initiative "${title}" has planning metadata only. Strategy meaning, notes, and mission details require initiative detail review.`,
      projectionPayload: {
        deterministic_result: {
          object_type: 'initiative',
          name: title,
          code: initiative.code ?? null,
          status: initiative.status ?? null,
          type: initiative.type ?? null,
          hat_id: initiative.hat_id ?? null,
          owner_person_id: initiative.owner_person_id ?? null,
          lead_agent_id: initiative.lead_agent_id ?? null,
          strategic_theme_id: initiative.strategic_theme_id ?? null,
          start_date: initiative.start_date ?? null,
          target_date: initiative.target_date ?? null,
          estimated_weeks: initiative.estimated_weeks ?? null,
          risk_level: initiative.risk_level ?? null,
          priority: initiative.priority ?? null,
          budget_planned_present: Boolean(initiative.budget_planned),
          resource_alloc_pct: initiative.resource_alloc_pct ?? null,
          definition_present: Boolean(initiative.definition_present),
          notes_present: Boolean(initiative.notes_present),
          mission_present: Boolean(initiative.mission_present),
          goal_count: goalCount,
          deliverable_count: deliverableCount,
        },
      },
      detailRequired: true,
      safeToAnswerFromOverview: false,
      fullEnrichmentEligible: true,
      confidenceScore: 0.72,
      urgencyScore,
      importanceScore,
      intentLevel: 'high',
      urgencyLevel: scoreToLevel(urgencyScore),
      importanceLevel: scoreToLevel(importanceScore),
      semanticType: 'initiative_execution',
      missingContextFlags: ['initiative_detail_required_for_strategy_or_priority_claims'],
      reasoningHints: ['initiative_projection_structured_planning_only'],
    }
  }

  private async buildInitiativeGoalProjection(
    job: PreparedObjectMetadataJob
  ): Promise<DeterministicSourceProjection | null> {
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
        'goal.mission_next_move',
        'goal.created_at',
        'goal.updated_at',
        'current.current_value',
      ])
      .select(() => [
        sql<boolean>`goal.notes IS NOT NULL AND btrim(goal.notes) <> ''`.as('notes_present'),
        sql<boolean>`goal.mission_statement IS NOT NULL AND btrim(goal.mission_statement) <> ''`.as(
          'mission_present'
        ),
      ])
      .where('goal.tenant_id', '=', job.tenant_id)
      .where('goal.id', '=', job.object_id)
      .executeTakeFirst()

    if (!goal) return null

    const title = normalizeText(goal.title) || `Initiative goal ${shortId(job.object_id)}`
    const urgencyScore = clampScore(dueDateUrgencyScore(goal.end_date))
    const importanceScore = clampScore((Number(goal.priority ?? 0) || 5) * 10)

    return {
      title,
      summaryShort: `Initiative goal "${title}" is ${goal.status || 'unknown'}.`,
      statusText: `Goal status: ${goal.status || 'unknown'}; priority: ${goal.priority ?? 'unknown'}.`,
      digestText: `Initiative goal "${title}" has metric/status metadata only. Progress meaning requires goal detail review.`,
      projectionPayload: {
        deterministic_result: {
          object_type: 'initiative_goal',
          title,
          initiative_id: goal.initiative_id,
          hat_id: goal.hat_id ?? null,
          status: goal.status ?? null,
          priority: goal.priority ?? null,
          start_date: goal.start_date ?? null,
          end_date: goal.end_date ?? null,
          metric_id: goal.metric_id ?? null,
          target_value: goal.target_value ?? null,
          current_value: goal.current_value ?? null,
          next_move_present: Boolean(goal.mission_next_move),
          notes_present: Boolean(goal.notes_present),
          mission_present: Boolean(goal.mission_present),
        },
      },
      detailRequired: true,
      safeToAnswerFromOverview: false,
      fullEnrichmentEligible: true,
      confidenceScore: 0.72,
      urgencyScore,
      importanceScore,
      intentLevel: 'high',
      urgencyLevel: scoreToLevel(urgencyScore),
      importanceLevel: scoreToLevel(importanceScore),
      semanticType: 'initiative_goal_execution',
      missingContextFlags: ['initiative_goal_detail_required_for_progress_claims'],
      reasoningHints: ['initiative_goal_projection_structured_metric_only'],
    }
  }

  private async buildInitiativeDeliverableProjection(
    job: PreparedObjectMetadataJob
  ): Promise<DeterministicSourceProjection | null> {
    const deliverable = await this.db
      .selectFrom('initiative_deliverable')
      .select(() => [
        'id',
        'initiative_id',
        'title',
        'status',
        'due_date',
        'owner_person_id',
        'owner_agent_id',
        'sort_order',
        'created_at',
        'updated_at',
        sql<boolean>`description IS NOT NULL AND btrim(description) <> ''`.as(
          'description_present'
        ),
      ])
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.object_id)
      .executeTakeFirst()

    if (!deliverable) return null

    const title = normalizeText(deliverable.title) || `Deliverable ${shortId(job.object_id)}`
    const urgencyScore = clampScore(dueDateUrgencyScore(deliverable.due_date))
    const importanceScore = deliverable.status === 'blocked' ? 75 : 55

    return {
      title,
      summaryShort: `Deliverable "${title}" is ${deliverable.status || 'unknown'}.`,
      statusText: `Deliverable status: ${deliverable.status || 'unknown'}; due: ${deliverable.due_date || 'unset'}.`,
      digestText: `Deliverable "${title}" has status/owner metadata only. Description and delivery meaning require deliverable detail review.`,
      projectionPayload: {
        deterministic_result: {
          object_type: 'initiative_deliverable',
          title,
          initiative_id: deliverable.initiative_id,
          status: deliverable.status ?? null,
          due_date: deliverable.due_date ?? null,
          owner_person_id: deliverable.owner_person_id ?? null,
          owner_agent_id: deliverable.owner_agent_id ?? null,
          sort_order: deliverable.sort_order ?? null,
          description_present: Boolean(deliverable.description_present),
        },
      },
      detailRequired: true,
      safeToAnswerFromOverview: false,
      fullEnrichmentEligible: true,
      confidenceScore: 0.72,
      urgencyScore,
      importanceScore,
      intentLevel: 'high',
      urgencyLevel: scoreToLevel(urgencyScore),
      importanceLevel: scoreToLevel(importanceScore),
      semanticType: 'initiative_deliverable_execution',
      missingContextFlags: ['initiative_deliverable_detail_required_for_delivery_claims'],
      reasoningHints: ['initiative_deliverable_projection_status_only'],
    }
  }

  private async buildAIProposalProjection(
    job: PreparedObjectMetadataJob
  ): Promise<DeterministicSourceProjection | null> {
    const proposal = await this.db
      .selectFrom('ai_proposal')
      .select(() => [
        'id',
        'interaction_id',
        'agent_id',
        'hat_id',
        'person_id',
        'project_id',
        'type',
        'status',
        'title',
        'actions',
        'plan',
        'source_automation_run_id',
        'auto_execute',
        'was_edited',
        'accepted_at',
        'executed_at',
        'cost_tokens',
        'created_at',
        'updated_at',
        sql<boolean>`summary IS NOT NULL AND btrim(summary) <> ''`.as('summary_present'),
        sql<boolean>`final_text IS NOT NULL AND btrim(final_text) <> ''`.as('final_text_present'),
        sql<boolean>`feedback_notes IS NOT NULL AND btrim(feedback_notes) <> ''`.as(
          'feedback_notes_present'
        ),
      ])
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.object_id)
      .executeTakeFirst()

    if (!proposal) return null

    const title = normalizeText(proposal.title) || `AI proposal ${shortId(job.object_id)}`
    const actionsCount = arrayCount(proposal.actions)
    const planKeyCount = objectKeyCount(proposal.plan)
    const completed = Boolean(proposal.accepted_at || proposal.executed_at)

    return {
      title,
      summaryShort: `AI proposal "${title}" is ${proposal.status || 'unknown'}.`,
      statusText: `Proposal status: ${proposal.status || 'unknown'}; type: ${proposal.type || 'unknown'}.`,
      digestText: `AI proposal "${title}" has metadata-only review context. Proposal text, plan details, and actions require proposal detail before acceptance or execution.`,
      projectionPayload: {
        deterministic_result: {
          object_type: 'ai_proposal',
          title,
          type: proposal.type ?? null,
          status: proposal.status ?? null,
          interaction_id: proposal.interaction_id ?? null,
          agent_id: proposal.agent_id ?? null,
          contact_id: proposal.person_id ?? null,
          project_id: proposal.project_id ?? null,
          hat_id: proposal.hat_id ?? null,
          source_automation_run_id: proposal.source_automation_run_id ?? null,
          auto_execute: Boolean(proposal.auto_execute),
          was_edited: Boolean(proposal.was_edited),
          summary_present: Boolean(proposal.summary_present),
          final_text_present: Boolean(proposal.final_text_present),
          feedback_notes_present: Boolean(proposal.feedback_notes_present),
          actions_count: actionsCount,
          plan_key_count: planKeyCount,
          accepted_at: toIso(proposal.accepted_at),
          executed_at: toIso(proposal.executed_at),
          cost_tokens: proposal.cost_tokens ?? null,
        },
      },
      detailRequired: true,
      safeToAnswerFromOverview: false,
      fullEnrichmentEligible: true,
      confidenceScore: 0.68,
      urgencyScore: completed ? 25 : 60,
      importanceScore: proposal.auto_execute ? 80 : 65,
      intentLevel: 'high',
      urgencyLevel: completed ? 'low' : 'medium',
      importanceLevel: proposal.auto_execute ? 'high' : 'medium',
      semanticType: 'proposal_review',
      missingContextFlags: ['proposal_detail_required_before_acceptance_or_execution'],
      riskFlags: proposal.auto_execute ? ['proposal_auto_execute_enabled'] : [],
      reasoningHints: ['proposal_projection_metadata_only', 'proposal_text_not_included'],
    }
  }

  private async buildAgentTodoProjection(
    job: PreparedObjectMetadataJob
  ): Promise<DeterministicSourceProjection | null> {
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
        'run.status as run_status',
        'run.created_by',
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

    if (!todo) return null

    const title = normalizeText(todo.description)
      ? `Agent todo: ${normalizeText(todo.description)!.slice(0, 80)}`
      : `Agent todo ${shortId(job.object_id)}`
    const dependencyCount = arrayCount(todo.dependency_ids)
    const blocked = dependencyCount > 0 && todo.status !== 'done'

    return {
      title,
      summaryShort: `Agent todo is ${todo.status || 'unknown'} in run ${shortId(todo.run_id)}.`,
      statusText: `Todo status: ${todo.status || 'unknown'}; run status: ${todo.run_status || 'unknown'}.`,
      digestText: `Agent todo ${job.object_id} has execution metadata only. Todo description, run goal, and dependency meaning require agent-todo/run detail before execution guidance.`,
      projectionPayload: {
        deterministic_result: {
          object_type: 'agent_todo',
          run_id: todo.run_id,
          status: todo.status ?? null,
          run_status: todo.run_status ?? null,
          dependency_count: dependencyCount,
          assigned_agent_id: todo.assigned_agent_id ?? null,
          acting_agent_id: todo.acting_agent_id ?? null,
          created_by: todo.created_by ?? null,
          hat_id: todo.hat_id ?? null,
          current_step: todo.current_step ?? null,
          max_steps: todo.max_steps ?? null,
          description_present: Boolean(normalizeText(todo.description)),
          run_goal_present: Boolean(todo.run_goal_present),
        },
      },
      detailRequired: true,
      safeToAnswerFromOverview: false,
      fullEnrichmentEligible: true,
      confidenceScore: 0.66,
      urgencyScore: todo.status === 'pending' || todo.status === 'in_progress' ? 65 : 25,
      importanceScore: blocked ? 70 : 55,
      intentLevel: 'high',
      urgencyLevel: todo.status === 'pending' || todo.status === 'in_progress' ? 'medium' : 'low',
      importanceLevel: blocked ? 'high' : 'medium',
      semanticType: 'agent_todo_execution',
      missingContextFlags: ['agent_todo_detail_required_before_execution_guidance'],
      riskFlags: blocked ? ['agent_todo_has_dependencies'] : [],
      reasoningHints: [
        'agent_todo_projection_metadata_only',
        'agent_todo_description_not_included',
      ],
    }
  }

  private async replaceEmailBridgeSidecars(
    job: PreparedObjectMetadataJob,
    bridge: PreparedEmailLaneBridgeResult | null
  ): Promise<void> {
    if (!['email_message', 'email_thread', 'asset'].includes(job.object_type)) return

    await Promise.all([
      this.db
        .deleteFrom('prepared_object_item')
        .where('tenant_id', '=', job.tenant_id)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('item_type', 'in', EMAIL_BRIDGE_ITEM_TYPES)
        .execute(),
      this.db
        .deleteFrom('prepared_object_evidence')
        .where('tenant_id', '=', job.tenant_id)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('evidence_type', 'in', EMAIL_BRIDGE_EVIDENCE_TYPES)
        .execute(),
    ])

    if (!bridge) return

    if (bridge.items.length) {
      await this.db
        .insertInto('prepared_object_item')
        .values(
          bridge.items.map((item) => ({
            tenant_id: job.tenant_id,
            object_ref_id: job.object_ref_id,
            item_type: item.item_type,
            item_status: item.item_status,
            label: item.label,
            payload: jsonb(item.payload),
            confidence_score: item.confidence_score,
          })) as any
        )
        .execute()
    }

    if (bridge.evidence.length) {
      await this.db
        .insertInto('prepared_object_evidence')
        .values(
          bridge.evidence.map((evidence) => ({
            tenant_id: job.tenant_id,
            object_ref_id: job.object_ref_id,
            evidence_type: evidence.evidence_type,
            source_field: evidence.source_field,
            source_ref: evidence.source_ref,
            excerpt: evidence.excerpt,
            payload: jsonb(evidence.payload),
            confidence_score: evidence.confidence_score,
          })) as any
        )
        .execute()
    }
  }

  private async replaceAssetDocumentSidecars(job: PreparedObjectMetadataJob): Promise<void> {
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
        'asset.no_ai_usage',
        'version.id as asset_version_id',
        'version.filename',
        'version.mime',
        'version.status as version_status',
        'text.text_plain',
        'text.text_source',
        'text.confidence',
        'text.updated_at as text_updated_at',
      ])
      .where('asset.tenant_id', '=', job.tenant_id)
      .where('asset.id', '=', job.object_id)
      .where('asset.deleted_at', 'is', null)
      .executeTakeFirst()

    await Promise.all([
      this.db
        .deleteFrom('prepared_object_item')
        .where('tenant_id', '=', job.tenant_id)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('item_type', 'in', ASSET_DOCUMENT_ITEM_TYPES)
        .execute(),
      this.db
        .deleteFrom('prepared_object_evidence')
        .where('tenant_id', '=', job.tenant_id)
        .where('object_ref_id', '=', job.object_ref_id)
        .where('evidence_type', 'in', ASSET_DOCUMENT_EVIDENCE_TYPES)
        .execute(),
    ])

    if (!asset?.asset_version_id) return

    const attempts = await this.db
      .selectFrom('asset_text_extraction_attempt')
      .select([
        'id',
        'source',
        'status',
        'quality_state',
        'normalized_char_count',
        'page_count',
        'warnings_json',
        'errors_json',
        'metadata',
        'created_at',
      ])
      .where('tenant_id', '=', job.tenant_id)
      .where('asset_version_id', '=', asset.asset_version_id)
      .orderBy('created_at', 'desc')
      .limit(3)
      .execute()

    const rawText = typeof asset.text_plain === 'string' ? asset.text_plain : ''
    const normalizedText = rawText.replace(/\s+/g, ' ').trim()
    const normalizedCharCount = normalizedText.length
    const textExists = normalizedCharCount > 0
    const readableForAi = textExists && !asset.no_ai_usage
    const latestAttempt = attempts[0] ?? null
    const extractionQuality =
      normalizeText(latestAttempt?.quality_state) ||
      (textExists ? 'usable' : latestAttempt ? 'completed_empty' : 'missing')
    const extractionWarnings = Array.isArray(latestAttempt?.warnings_json)
      ? latestAttempt.warnings_json
      : []

    const items: Array<{
      item_type: string
      item_status: string
      label: string
      payload: Record<string, unknown>
      confidence_score: number
    }> = [
      {
        item_type: 'asset_document_text_state',
        item_status: readableForAi ? 'ready' : textExists ? 'blocked_by_policy' : 'missing',
        label: readableForAi
          ? 'Document text is available for AI'
          : textExists
            ? 'Document text exists but AI use is blocked'
            : 'Document text is missing or empty',
        payload: {
          asset_version_id: asset.asset_version_id,
          filename: asset.filename ?? null,
          mime: asset.mime ?? null,
          version_status: asset.version_status ?? null,
          text_exists: textExists,
          readable_for_ai: readableForAi,
          text_source: asset.text_source ?? null,
          normalized_char_count: normalizedCharCount,
          extraction_quality: extractionQuality,
          extraction_warnings: extractionWarnings,
          latest_attempt_id: latestAttempt?.id ?? null,
          text_updated_at: toIso(asset.text_updated_at),
        },
        confidence_score: latestAttempt?.status === 'completed' || textExists ? 0.9 : 0.45,
      },
    ]

    const evidence: Array<{
      evidence_type: string
      source_field: string | null
      source_ref: string | null
      excerpt: string | null
      payload: Record<string, unknown>
      confidence_score: number
    }> = attempts.map((attempt) => ({
      evidence_type: 'asset_extraction_attempt',
      source_field: 'asset_text_extraction_attempt',
      source_ref: `asset_text_extraction_attempt:${attempt.id}`,
      excerpt: null,
      payload: {
        asset_version_id: asset.asset_version_id,
        source: attempt.source,
        status: attempt.status,
        quality_state: attempt.quality_state,
        normalized_char_count: attempt.normalized_char_count,
        page_count: attempt.page_count,
        warnings: attempt.warnings_json,
        errors: attempt.errors_json,
        metadata: attempt.metadata,
        created_at: toIso(attempt.created_at),
      },
      confidence_score: attempt.status === 'completed' ? 0.9 : 0.55,
    }))

    if (readableForAi) {
      const excerpt = boundedExcerpt(normalizedText)
      const identifiers = extractDocumentIdentifiers(normalizedText)

      items.push({
        item_type: 'asset_document_excerpt',
        item_status: 'ready',
        label: 'Bounded document text excerpt',
        payload: {
          asset_version_id: asset.asset_version_id,
          text_source: asset.text_source ?? null,
          normalized_char_count: normalizedCharCount,
          excerpt_char_count: excerpt.length,
          excerpt,
          content_hash: hashText(normalizedText),
        },
        confidence_score: 0.88,
      })

      if (identifiers.length > 0) {
        items.push({
          item_type: 'asset_document_identifier',
          item_status: 'ready',
          label: 'Deterministic document identifier candidates',
          payload: {
            asset_version_id: asset.asset_version_id,
            identifiers,
            extraction_method: 'regex',
          },
          confidence_score: 0.62,
        })
      }

      evidence.unshift({
        evidence_type: 'asset_document_text',
        source_field: 'asset_text.text_plain',
        source_ref: `asset_text:${asset.asset_version_id}`,
        excerpt,
        payload: {
          asset_version_id: asset.asset_version_id,
          text_source: asset.text_source ?? null,
          confidence: asset.confidence ?? null,
          normalized_char_count: normalizedCharCount,
          content_hash: hashText(normalizedText),
          excerpt_char_count: excerpt.length,
          text_updated_at: toIso(asset.text_updated_at),
        },
        confidence_score: 0.88,
      })
    }

    if (items.length > 0) {
      await this.db
        .insertInto('prepared_object_item')
        .values(
          items.map((item) => ({
            tenant_id: job.tenant_id,
            object_ref_id: job.object_ref_id,
            item_type: item.item_type,
            item_status: item.item_status,
            label: item.label,
            payload: jsonb(item.payload),
            confidence_score: item.confidence_score,
          })) as any
        )
        .execute()
    }

    if (evidence.length > 0) {
      await this.db
        .insertInto('prepared_object_evidence')
        .values(
          evidence.map((item) => ({
            tenant_id: job.tenant_id,
            object_ref_id: job.object_ref_id,
            evidence_type: item.evidence_type,
            source_field: item.source_field,
            source_ref: item.source_ref,
            excerpt: item.excerpt,
            payload: jsonb(item.payload),
            confidence_score: item.confidence_score,
          })) as any
        )
        .execute()
    }

    const evidenceCount = await this.db
      .selectFrom('prepared_object_evidence')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', job.tenant_id)
      .where('object_ref_id', '=', job.object_ref_id)
      .executeTakeFirst()

    await this.db
      .updateTable('prepared_object_metadata')
      .set({
        evidence_count: Number(evidenceCount?.count ?? 0),
        updated_at: new Date(),
      } as any)
      .where('tenant_id', '=', job.tenant_id)
      .where('object_ref_id', '=', job.object_ref_id)
      .execute()
  }

  private buildSummaryShort(
    job: PreparedObjectMetadataJob,
    label: string,
    metadataStatus: string
  ): string {
    return `${label} registered from ${job.source_kind}; deterministic metadata status is ${metadataStatus}.`
  }

  private buildStatusText(
    label: string,
    input: DeterministicProjectionInput,
    metadataStatus: string
  ): string {
    if (input.detail_required) {
      return `${label} metadata is incomplete: deterministic fields are available, but full semantic enrichment has not run.`
    }
    return `${label} metadata is ${metadataStatus}; overview answers can use the prepared metadata without raw-source inspection.`
  }

  private buildDigestText(
    job: PreparedObjectMetadataJob,
    label: string,
    state: {
      metadataStatus: string
      rawSourceRequired: boolean
      rawSourceRecommended: boolean
    }
  ): string {
    const base = `${label} ${job.object_id} is available as prepared object ${job.object_ref_id} from ${job.source_kind}.`
    const suffix = state.rawSourceRequired
      ? 'Raw/source detail is required before a final answer.'
      : state.rawSourceRecommended
        ? 'Source detail is recommended before a final answer.'
        : 'Deterministic metadata is enough for overview-level answers.'

    switch (job.object_type) {
      case 'task':
        return `${base} Treat it as a task execution object; use status, links, questions, and source detail before ranking or deciding next action. ${suffix}`
      case 'note':
        return `${base} Treat it as a note/context object; do not infer note meaning beyond prepared metadata. ${suffix}`
      case 'calendar_event':
        return `${base} Treat it as a calendar object; use calendar detail/linked context before preparation ranking. ${suffix}`
      case 'email_message':
        return `${base} Treat it as a single email message; do not draft or rank from metadata alone when detail is required. ${suffix}`
      case 'email_thread':
        return `${base} Treat it as an email thread; inspect thread context before decisions, scheduling, or reply guidance. ${suffix}`
      case 'asset':
        return `${base} Treat it as a DAM-linked asset; only metadata-safe asset context is present. ${suffix}`
      case 'contact':
        return `${base} Treat it as a CRM contact; verify current contact context before personal or business conclusions. ${suffix}`
      case 'company':
        return `${base} Treat it as a CRM company; verify current company context before relationship or priority conclusions. ${suffix}`
      case 'initiative':
        return `${base} Treat it as an initiative; use project/initiative detail before strategy recommendations. ${suffix}`
      case 'initiative_goal':
        return `${base} Treat it as an initiative goal; use goal detail before progress or priority conclusions. ${suffix}`
      case 'initiative_deliverable':
        return `${base} Treat it as an initiative milestone; use milestone detail before delivery conclusions. ${suffix}`
      case 'ai_proposal':
        return `${base} Treat it as an AI proposal; inspect proposal status/actions before accepting, rejecting, or summarizing intent. ${suffix}`
      case 'agent_todo':
        return `${base} Treat it as an agent todo; inspect todo dependencies/run context before execution guidance. ${suffix}`
      default:
        return `${base} Treat it as a prepared object with object-type ${job.object_type}. ${suffix}`
    }
  }

  private async upsertAgentContextProjection(
    job: PreparedObjectMetadataJob,
    payload: Record<string, unknown>
  ) {
    await this.db
      .insertInto('prepared_object_projection')
      .values({
        tenant_id: job.tenant_id,
        workspace_id: job.workspace_id,
        object_ref_id: job.object_ref_id,
        projection_key: 'agent_context_v1',
        projection_payload: jsonb({
          schema_version: 'agent_context_v1',
          object_ref_id: job.object_ref_id,
          object_type: job.object_type,
          object_id: job.object_id,
          source_hash: job.source_hash,
          ...payload,
        }),
        source_hash: job.source_hash,
        status: 'active',
      } as any)
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'object_ref_id', 'projection_key']).doUpdateSet({
          workspace_id: job.workspace_id,
          projection_payload: jsonb({
            schema_version: 'agent_context_v1',
            object_ref_id: job.object_ref_id,
            object_type: job.object_type,
            object_id: job.object_id,
            source_hash: job.source_hash,
            ...payload,
          }),
          source_hash: job.source_hash,
          status: 'active',
          updated_at: new Date(),
        } as any)
      )
      .execute()
  }
}
