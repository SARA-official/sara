import { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { PreparedObjectMetadataJob } from './PreparedMetadataDeterministicService'

export interface PreparedEmailLaneBridgeToolCall {
  tool: string
  reason: string
  payload_preview: Record<string, unknown>
}

export interface PreparedEmailLaneBridgeItem {
  item_type: string
  item_status: string
  label: string
  payload: Record<string, unknown>
  confidence_score: number
}

export interface PreparedEmailLaneBridgeEvidence {
  evidence_type: string
  source_field: string | null
  source_ref: string | null
  excerpt: string | null
  payload: Record<string, unknown>
  confidence_score: number
}

export interface PreparedEmailLaneBridgeResult {
  title: string | null
  summaryShort: string
  statusText: string
  digestText: string
  semanticType: string
  intentLevel: 'low' | 'medium' | 'high' | 'unknown'
  urgencyLevel: 'low' | 'medium' | 'high' | 'unknown'
  importanceLevel: 'low' | 'medium' | 'high' | 'unknown'
  confidenceScore: number
  detailRequired: boolean
  detailReason: string | null
  safeToAnswerFromOverview: boolean
  fullEnrichmentEligible: boolean
  missingContextFlags: string[]
  ambiguityFlags: string[]
  riskFlags: string[]
  reasoningHints: string[]
  recommendedNextToolCalls: PreparedEmailLaneBridgeToolCall[]
  extractedPeople: Array<Record<string, unknown>>
  extractedCompanies: Array<Record<string, unknown>>
  extractedTopics: Array<Record<string, unknown>>
  projectionPayload: Record<string, unknown>
  items: PreparedEmailLaneBridgeItem[]
  evidence: PreparedEmailLaneBridgeEvidence[]
}

interface EmailLanePacket {
  message: Record<string, any>
  laneA: Record<string, any> | null
  laneB: Record<string, any> | null
  laneC: Record<string, any> | null
  laneD: Record<string, any> | null
  bestHat: Record<string, any> | null
  finalHat: Record<string, any> | null
}

function asRecord(value: unknown): Record<string, any> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {}
}

function asArray(value: unknown): any[] {
  if (Array.isArray(value)) return value
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const result: string[] = []
  for (const value of values) {
    const trimmed = normalizeText(value)
    if (trimmed && !result.includes(trimmed)) result.push(trimmed)
  }
  return result
}

function uniqueObjectsByLabel(
  values: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = []
  const seen = new Set<string>()
  for (const value of values) {
    const key = String(value.key || value.label || value.email || value.domain || '')
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(value)
  }
  return result
}

function numberOrNull(value: unknown): number | null {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function normalizeScore(value: unknown, fallback = 0.6): number {
  const parsed = numberOrNull(value)
  if (parsed == null) return fallback
  return Math.max(0, Math.min(1, parsed > 1 ? parsed / 100 : parsed))
}

function score100(value: unknown): number | null {
  const parsed = numberOrNull(value)
  if (parsed == null) return null
  return Math.max(0, Math.min(100, parsed > 1 ? parsed : parsed * 100))
}

function bandToLevel(value: unknown): 'low' | 'medium' | 'high' | 'unknown' {
  if (value === 'high') return 'high'
  if (value === 'normal') return 'medium'
  if (value === 'low') return 'low'
  return 'unknown'
}

function emailDomain(value: unknown): string | null {
  const text = normalizeText(value)
  if (!text) return null
  const at = text.lastIndexOf('@')
  if (at < 0 || at === text.length - 1) return null
  return text.slice(at + 1).toLowerCase()
}

function iso(value: unknown): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return null
}

function semanticTopicLabels(value: unknown): string[] {
  const record = asRecord(value)
  if (Object.keys(record).length) {
    return Object.entries(record)
      .filter(([, entry]) => entry !== false && entry != null)
      .map(([key]) => key)
  }

  return asArray(value)
    .map((entry) => {
      if (typeof entry === 'string') return entry
      const item = asRecord(entry)
      return normalizeText(item.label) || normalizeText(item.key) || normalizeText(item.topic)
    })
    .filter(Boolean) as string[]
}

function qualifiedMode(laneA: Record<string, any> | null, laneD: Record<string, any> | null) {
  const decision = String(laneA?.gate_decision || '')
  if (decision === 'drop' || decision === 'quarantine') return 'none'
  if (decision === 'keep_high' || decision === 'keep_normal') return 'full_enrichment_eligible'
  if (decision === 'keep_low') {
    return laneD?.importance_band === 'high' || laneD?.urgency_band === 'high'
      ? 'full_enrichment_eligible'
      : 'deterministic_only'
  }
  return 'none'
}

function likelyNeedsReplyOrAction(
  laneA: Record<string, any> | null,
  laneB: Record<string, any> | null,
  laneD: Record<string, any> | null
): boolean {
  return Boolean(
    laneA?.gate_decision === 'keep_high' ||
    laneA?.priority_hint === 'high' ||
    laneB?.route_decision === 'priority' ||
    laneB?.route_decision === 'manual_review' ||
    laneD?.takeover_status === 'suggested' ||
    laneD?.urgency_band === 'high' ||
    laneD?.importance_band === 'high'
  )
}

function confidenceFromLanes(packet: {
  laneA: Record<string, any> | null
  laneB: Record<string, any> | null
  laneD: Record<string, any> | null
}): number {
  const scores = [
    normalizeScore(packet.laneA?.trust_score, 0),
    normalizeScore(packet.laneA?.relevance_hint_score, 0),
    normalizeScore(packet.laneB?.semantic_relevance_score, 0),
    normalizeScore(packet.laneB?.best_hat_score, 0),
    normalizeScore(packet.laneD?.final_hat_score, 0),
    normalizeScore(packet.laneD?.takeover_confidence, 0),
  ].filter((score) => score > 0)

  if (!scores.length) return 0.62
  return Math.max(
    0.45,
    Math.min(0.95, scores.reduce((sum, score) => sum + score, 0) / scores.length)
  )
}

function buildLaneAProjection(laneA: Record<string, any> | null, message: Record<string, any>) {
  if (!laneA) return null
  const senderDomain = emailDomain(message.from_email_norm)
  return {
    row_ref: `email_qualification:${laneA.id}`,
    gate_decision: laneA.gate_decision,
    trust_status: laneA.trust_status,
    trust_score: score100(laneA.trust_score),
    relevance_hint_score: score100(laneA.relevance_hint_score),
    priority_hint: laneA.priority_hint,
    extraction_status: laneA.extraction_status,
    dedup_status: laneA.dedup_status,
    language: laneA.language,
    sender: {
      email: normalizeText(message.from_email_norm),
      domain: senderDomain,
      classification: laneA.trust_status,
      source_provider: message.source_provider ?? laneA.source_provider ?? null,
    },
    domain_classification:
      normalizeText(asRecord(laneA.trust_components_json).domain_classification) ||
      normalizeText(asRecord(laneA.mailbox_context_json).sender_domain_classification) ||
      laneA.trust_status,
    qualification_reason: asArray(laneA.reason_codes_json),
    processed_at: iso(laneA.processed_at),
  }
}

function buildLaneBProjection(
  laneB: Record<string, any> | null,
  laneC: Record<string, any> | null,
  bestHat: Record<string, any> | null
) {
  if (!laneB) return null
  return {
    row_ref: `email_semantic:${laneB.id}`,
    semantic_status: laneB.semantic_status,
    semantic_route_score: score100(laneB.semantic_relevance_score),
    route_decision: laneB.route_decision,
    best_hat_id: laneB.best_hat_id,
    best_hat_name: bestHat?.name ?? null,
    best_hat_score: score100(laneB.best_hat_score),
    hat_ranking: asArray(laneB.hat_scores_json),
    semantic_topics: semanticTopicLabels(laneB.semantic_tags_json),
    cluster_status: laneB.cluster_status,
    assigned_cluster_uuid: laneB.assigned_cluster_uuid,
    cluster_similarity: laneB.cluster_similarity,
    topic_model_version_id: laneB.topic_model_version_id,
    stable_topic_cluster: laneC,
    processed_at: iso(laneB.processed_at),
  }
}

function buildLaneDProjection(
  laneD: Record<string, any> | null,
  finalHat: Record<string, any> | null
) {
  if (!laneD) return null
  return {
    row_ref: `email_lane_d_result:${laneD.id}`,
    decision_status: laneD.decision_status,
    final_recommended_hat_id: laneD.final_hat_id,
    final_recommended_hat_name: finalHat?.name ?? null,
    final_hat_score: score100(laneD.final_hat_score),
    urgency_score: score100(laneD.urgency_score),
    urgency_band: laneD.urgency_band,
    importance_score: score100(laneD.importance_score),
    importance_band: laneD.importance_band,
    recommended_agent_id: laneD.recommended_agent_id,
    takeover_recommendation: laneD.takeover_status,
    takeover_confidence: score100(laneD.takeover_confidence),
    takeover_reasons: asArray(laneD.takeover_reasons_json),
    relationship_signals: asRecord(laneD.relationship_signals_json),
    final_routing_recommendation: {
      hat_id: laneD.final_hat_id,
      hat_name: finalHat?.name ?? null,
      score: score100(laneD.final_hat_score),
      urgency_band: laneD.urgency_band,
      importance_band: laneD.importance_band,
      takeover_status: laneD.takeover_status,
    },
    top_hat_candidates: asArray(laneD.top_hat_candidates_json),
    processed_at: iso(laneD.processed_at),
  }
}

function laneEvidence(
  objectRefId: string,
  laneA: Record<string, any> | null,
  laneB: Record<string, any> | null,
  laneC: Record<string, any> | null,
  laneD: Record<string, any> | null
): PreparedEmailLaneBridgeEvidence[] {
  const rows: PreparedEmailLaneBridgeEvidence[] = []
  if (laneA) {
    rows.push({
      evidence_type: 'email_lane_a',
      source_field: 'email_qualification',
      source_ref: `email_qualification:${laneA.id}`,
      excerpt: null,
      payload: {
        object_ref_id: objectRefId,
        gate_decision: laneA.gate_decision,
        trust_status: laneA.trust_status,
        reason_codes: asArray(laneA.reason_codes_json),
      },
      confidence_score: normalizeScore(laneA.trust_score, 0.7),
    })
  }
  if (laneB) {
    rows.push({
      evidence_type: 'email_lane_b',
      source_field: 'email_semantic',
      source_ref: `email_semantic:${laneB.id}`,
      excerpt: null,
      payload: {
        object_ref_id: objectRefId,
        route_decision: laneB.route_decision,
        best_hat_id: laneB.best_hat_id,
        cluster_uuid: laneB.assigned_cluster_uuid,
      },
      confidence_score: normalizeScore(laneB.semantic_relevance_score, 0.65),
    })
  }
  if (laneC) {
    rows.push({
      evidence_type: 'email_lane_c_topic_cluster',
      source_field: 'topic_cluster',
      source_ref: `topic_cluster:${laneC.cluster_id}`,
      excerpt: null,
      payload: {
        object_ref_id: objectRefId,
        cluster_uuid: laneC.cluster_uuid,
        label: laneC.label,
        topic_model_version_id: laneC.topic_model_version_id,
      },
      confidence_score: normalizeScore(laneC.cluster_similarity, 0.7),
    })
  }
  if (laneD) {
    rows.push({
      evidence_type: 'email_lane_d',
      source_field: 'email_lane_d_result',
      source_ref: `email_lane_d_result:${laneD.id}`,
      excerpt: null,
      payload: {
        object_ref_id: objectRefId,
        urgency_band: laneD.urgency_band,
        importance_band: laneD.importance_band,
        takeover_status: laneD.takeover_status,
        final_hat_id: laneD.final_hat_id,
      },
      confidence_score: normalizeScore(laneD.final_hat_score, 0.65),
    })
  }
  return rows
}

export class PreparedEmailLaneBridgeService {
  constructor(private db: Kysely<Database>) {}

  async buildForJob(job: PreparedObjectMetadataJob): Promise<PreparedEmailLaneBridgeResult | null> {
    if (job.object_type === 'email_message') return this.buildMessage(job)
    if (job.object_type === 'email_thread') return this.buildThread(job)
    if (job.object_type === 'asset') return this.buildEmailDerivedAsset(job)
    return null
  }

  private async buildMessage(
    job: PreparedObjectMetadataJob
  ): Promise<PreparedEmailLaneBridgeResult | null> {
    const packet = await this.loadMessagePacket(job.tenant_id, job.object_id)
    if (!packet) return null
    return this.projectMessage(job, packet)
  }

  private async buildThread(
    job: PreparedObjectMetadataJob
  ): Promise<PreparedEmailLaneBridgeResult | null> {
    const thread = await this.db
      .selectFrom('email_thread')
      .selectAll()
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.object_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!thread) return null

    const messages = await this.db
      .selectFrom('email_message')
      .selectAll()
      .where('tenant_id', '=', job.tenant_id)
      .where('thread_id', '=', job.object_id)
      .where('deleted_at', 'is', null)
      .orderBy('received_at', 'desc')
      .orderBy('sent_at', 'desc')
      .orderBy('ingested_at', 'desc')
      .limit(50)
      .execute()

    const packets = (
      await Promise.all(
        messages.map((message) => this.loadMessagePacket(job.tenant_id, message.id))
      )
    ).filter((packet): packet is EmailLanePacket => Boolean(packet))
    const qualifiedPackets = packets.filter(
      (packet) => qualifiedMode(packet.laneA, packet.laneD) !== 'none'
    )

    if (!qualifiedPackets.length) return null

    const actionLikely = qualifiedPackets.some((packet) =>
      likelyNeedsReplyOrAction(packet.laneA, packet.laneB, packet.laneD)
    )
    const fullEnrichmentEligible = qualifiedPackets.some(
      (packet) => qualifiedMode(packet.laneA, packet.laneD) === 'full_enrichment_eligible'
    )
    const maxUrgency = this.maxBand(qualifiedPackets.map((packet) => packet.laneD?.urgency_band))
    const maxImportance = this.maxBand(
      qualifiedPackets.map((packet) => packet.laneD?.importance_band)
    )
    const confidenceScore = Math.min(
      ...qualifiedPackets.map((packet) =>
        confidenceFromLanes({ laneA: packet.laneA, laneB: packet.laneB, laneD: packet.laneD })
      )
    )
    const gateCounts = this.countValues(
      qualifiedPackets.map((packet) => packet.laneA?.gate_decision)
    )
    const finalHat = this.bestFinalHat(qualifiedPackets)
    const safeToAnswerFromOverview = !fullEnrichmentEligible && !actionLikely
    const detailRequired = !safeToAnswerFromOverview
    const title =
      normalizeText(thread.subject_canonical) ||
      normalizeText(thread.subject_norm) ||
      `Email thread ${job.object_id.slice(0, 8)}`
    const summaryShort = this.buildThreadSummary({
      gateCounts,
      maxUrgency,
      maxImportance,
      finalHatName: finalHat?.hat?.name ?? null,
      qualifiedCount: qualifiedPackets.length,
    })
    const missingContextFlags = detailRequired
      ? uniqueStrings([
          ...(fullEnrichmentEligible ? ['full_agentic_enrichment_not_run'] : []),
          ...(actionLikely ? ['reply_or_action_likely_prompt_2_not_run'] : []),
          'raw_source_required',
        ])
      : []
    const projectionPayload = {
      deterministic_result: {
        source: 'email_gate_lanes_a_d',
        object_kind: 'email_thread',
        qualified_message_count: qualifiedPackets.length,
        gate_counts: gateCounts,
        lanes_present: {
          lane_a: qualifiedPackets.some((packet) => packet.laneA),
          lane_b: qualifiedPackets.some((packet) => packet.laneB),
          lane_c: qualifiedPackets.some((packet) => packet.laneC),
          lane_d: qualifiedPackets.some((packet) => packet.laneD),
        },
        thread_aggregate: {
          message_count: thread.message_count,
          inbound_count: thread.inbound_count,
          outbound_count: thread.outbound_count,
          participant_count: thread.participant_count,
          primary_counterparty_domain: thread.primary_counterparty_domain,
          waiting_on: thread.waiting_on,
          thread_state: thread.thread_state,
          max_urgency_band: maxUrgency,
          max_importance_band: maxImportance,
          final_recommended_hat_id: finalHat?.laneD?.final_hat_id ?? null,
          final_recommended_hat_name: finalHat?.hat?.name ?? null,
          takeover_recommended_count: qualifiedPackets.filter(
            (packet) => packet.laneD?.takeover_status === 'suggested'
          ).length,
        },
      },
      routing: {
        final_recommended_hat_id: finalHat?.laneD?.final_hat_id ?? null,
        final_recommended_hat_name: finalHat?.hat?.name ?? null,
        gate_decisions: gateCounts,
        lane_d_recommendation_only: true,
      },
      answerability: {
        safe_to_answer_from_metadata: safeToAnswerFromOverview,
        detail_required: detailRequired,
        raw_source_required: detailRequired,
        blocking_unknowns: missingContextFlags,
        confidence_score: confidenceScore,
        metadata_status: detailRequired ? 'incomplete' : 'deterministic_ready',
      },
      reply_enablement: {
        reply_or_action_likely: actionLikely,
        requires_prompt_2_before_reply: actionLikely,
        prompt_2_executed: false,
      },
    }

    return {
      title,
      summaryShort,
      statusText: detailRequired
        ? 'Email thread has deterministic Lane A-D signals, but source/thread detail is required before final reply, ranking, or action.'
        : 'Email thread has deterministic Lane A-D signals and no action/reply risk was detected.',
      digestText: `${summaryShort} Lane D remains recommendation-only; no source email bodies were inspected or copied into prepared metadata.`,
      semanticType: 'email_thread',
      intentLevel: fullEnrichmentEligible || actionLikely ? 'high' : 'medium',
      urgencyLevel: bandToLevel(maxUrgency),
      importanceLevel: bandToLevel(maxImportance),
      confidenceScore,
      detailRequired,
      detailReason: detailRequired
        ? 'Email thread metadata is deterministic only; inspect thread detail before final answer or reply.'
        : null,
      safeToAnswerFromOverview,
      fullEnrichmentEligible,
      missingContextFlags,
      ambiguityFlags: [],
      riskFlags: actionLikely ? ['reply_or_action_requires_detail'] : [],
      reasoningHints: [
        'email_lane_a_deterministic_gate_available',
        'email_lane_d_recommendation_only',
      ],
      recommendedNextToolCalls: detailRequired
        ? [
            {
              tool: 'email_thread_lookup_one',
              reason: 'Thread detail is required before final reply, ranking, or action.',
              payload_preview: { selector_type: 'thread_id', thread_id: job.object_id },
            },
          ]
        : [],
      extractedPeople: [],
      extractedCompanies: uniqueObjectsByLabel([
        {
          type: 'email_domain',
          domain: thread.primary_counterparty_domain,
          label: thread.primary_counterparty_domain,
          source: 'email_thread.primary_counterparty_domain',
        },
      ]),
      extractedTopics: uniqueObjectsByLabel(
        qualifiedPackets.flatMap((packet) => this.topicObjects(packet.laneB, packet.laneC))
      ),
      projectionPayload,
      items: [
        {
          item_type: 'email_thread_lane_aggregate',
          item_status: detailRequired ? 'needs_detail' : 'ready',
          label: summaryShort,
          payload: projectionPayload.deterministic_result as Record<string, unknown>,
          confidence_score: confidenceScore,
        },
      ],
      evidence: qualifiedPackets.flatMap((packet) =>
        laneEvidence(job.object_ref_id, packet.laneA, packet.laneB, packet.laneC, packet.laneD)
      ),
    }
  }

  private async buildEmailDerivedAsset(
    job: PreparedObjectMetadataJob
  ): Promise<PreparedEmailLaneBridgeResult | null> {
    const asset = await this.db
      .selectFrom('assets as asset')
      .where('asset.work_capture_id', 'is', null)
      .innerJoin('email_attachment as attachment', (join) =>
        join
          .onRef('attachment.asset_id', '=', 'asset.id')
          .onRef('attachment.tenant_id', '=', 'asset.tenant_id')
      )
      .select([
        'asset.id',
        'asset.title',
        'asset.original_filename',
        'asset.mime',
        'asset.size_bytes',
        'asset.status',
        'attachment.id as email_attachment_id',
        'attachment.email_message_id',
        'attachment.filename as attachment_filename',
        'attachment.mime_type as attachment_mime',
        'attachment.dam_ingest_status',
      ])
      .where('asset.tenant_id', '=', job.tenant_id)
      .where('asset.id', '=', job.object_id)
      .where('asset.deleted_at', 'is', null)
      .where('attachment.deleted_at', 'is', null)
      .orderBy('attachment.updated_at', 'desc')
      .limit(1)
      .executeTakeFirst()

    if (!asset?.email_message_id) return null

    const packet = await this.loadMessagePacket(job.tenant_id, asset.email_message_id)
    if (!packet || qualifiedMode(packet.laneA, packet.laneD) === 'none') return null

    const fullEnrichmentEligible = asset.status === 'ready' && asset.dam_ingest_status === 'ready'
    const actionLikely = likelyNeedsReplyOrAction(packet.laneA, packet.laneB, packet.laneD)
    const confidenceScore = confidenceFromLanes({
      laneA: packet.laneA,
      laneB: packet.laneB,
      laneD: packet.laneD,
    })
    const title =
      normalizeText(asset.title) ||
      normalizeText(asset.attachment_filename) ||
      normalizeText(asset.original_filename) ||
      `Email asset ${job.object_id.slice(0, 8)}`
    const missingContextFlags = fullEnrichmentEligible
      ? ['full_agentic_enrichment_not_run', 'raw_source_required']
      : []
    const projectionPayload = {
      deterministic_result: {
        source: 'email_gate_lanes_a_d',
        object_kind: 'email_derived_asset',
        email_attachment_id: asset.email_attachment_id,
        email_message_id: asset.email_message_id,
        asset_status: asset.status,
        dam_ingest_status: asset.dam_ingest_status,
        linked_email: {
          lane_a: buildLaneAProjection(packet.laneA, packet.message),
          lane_b: buildLaneBProjection(packet.laneB, packet.laneC, packet.bestHat),
          lane_d: buildLaneDProjection(packet.laneD, packet.finalHat),
        },
      },
      routing: {
        final_recommended_hat_id: packet.laneD?.final_hat_id ?? packet.laneB?.best_hat_id ?? null,
        final_recommended_hat_name: packet.finalHat?.name ?? packet.bestHat?.name ?? null,
        lane_d_recommendation_only: true,
      },
      reply_enablement: {
        reply_or_action_likely: actionLikely,
        requires_prompt_2_before_reply: actionLikely,
        prompt_2_executed: false,
      },
    }

    return {
      title,
      summaryShort:
        'Email-derived asset is linked to a qualified email; prepared metadata includes Lane A-D routing signals and attachment metadata only.',
      statusText: fullEnrichmentEligible
        ? 'Email-derived asset is eligible for full enrichment, but Prompt 2 has not run.'
        : 'Email-derived asset has deterministic linked-email metadata only.',
      digestText:
        'This asset projection contains attachment metadata and Lane A-D row references only. File text, email body, and attachment content are not included.',
      semanticType: 'email_derived_asset',
      intentLevel: fullEnrichmentEligible || actionLikely ? 'high' : 'medium',
      urgencyLevel: bandToLevel(packet.laneD?.urgency_band),
      importanceLevel: bandToLevel(packet.laneD?.importance_band),
      confidenceScore,
      detailRequired: fullEnrichmentEligible || actionLikely,
      detailReason:
        fullEnrichmentEligible || actionLikely
          ? 'Linked email or asset detail is required before final answer or action.'
          : null,
      safeToAnswerFromOverview: !fullEnrichmentEligible && !actionLikely,
      fullEnrichmentEligible,
      missingContextFlags,
      ambiguityFlags: [],
      riskFlags: actionLikely ? ['reply_or_action_requires_detail'] : [],
      reasoningHints: ['email_derived_asset_metadata_only', 'email_lane_d_recommendation_only'],
      recommendedNextToolCalls:
        fullEnrichmentEligible || actionLikely
          ? [
              {
                tool: 'email_message_lookup_one',
                reason:
                  'The linked email needs message-level inspection before reply/action decisions.',
                payload_preview: {
                  selector_type: 'message_id',
                  message_id: asset.email_message_id,
                },
              },
            ]
          : [],
      extractedPeople: this.peopleObjects(packet.message),
      extractedCompanies: this.companyObjects(packet.message),
      extractedTopics: this.topicObjects(packet.laneB, packet.laneC),
      projectionPayload,
      items: [
        {
          item_type: 'email_derived_asset_link',
          item_status: fullEnrichmentEligible ? 'needs_detail' : 'ready',
          label: 'Qualified email-derived asset link',
          payload: {
            email_attachment_id: asset.email_attachment_id,
            email_message_id: asset.email_message_id,
            asset_status: asset.status,
            dam_ingest_status: asset.dam_ingest_status,
          },
          confidence_score: confidenceScore,
        },
      ],
      evidence: [
        {
          evidence_type: 'email_derived_asset_link',
          source_field: 'email_attachment',
          source_ref: `email_attachment:${asset.email_attachment_id}`,
          excerpt: null,
          payload: {
            asset_id: job.object_id,
            email_message_id: asset.email_message_id,
            dam_ingest_status: asset.dam_ingest_status,
          },
          confidence_score: 0.9,
        },
        ...laneEvidence(job.object_ref_id, packet.laneA, packet.laneB, packet.laneC, packet.laneD),
      ],
    }
  }

  private async projectMessage(
    job: PreparedObjectMetadataJob,
    packet: EmailLanePacket
  ): Promise<PreparedEmailLaneBridgeResult> {
    const mode = qualifiedMode(packet.laneA, packet.laneD)
    const actionLikely = likelyNeedsReplyOrAction(packet.laneA, packet.laneB, packet.laneD)
    const fullEnrichmentEligible = mode === 'full_enrichment_eligible'
    const excluded = mode === 'none'
    const detailRequired = !excluded && (fullEnrichmentEligible || actionLikely)
    const safeToAnswerFromOverview = !detailRequired && !excluded
    const confidenceScore = confidenceFromLanes({
      laneA: packet.laneA,
      laneB: packet.laneB,
      laneD: packet.laneD,
    })
    const missingContextFlags = detailRequired
      ? uniqueStrings([
          ...(fullEnrichmentEligible ? ['full_agentic_enrichment_not_run'] : []),
          ...(actionLikely ? ['reply_or_action_likely_prompt_2_not_run'] : []),
          'raw_source_required',
        ])
      : []
    const title =
      normalizeText(packet.message.subject) || `Email message ${job.object_id.slice(0, 8)}`
    const laneAProjection = buildLaneAProjection(packet.laneA, packet.message)
    const laneBProjection = buildLaneBProjection(packet.laneB, packet.laneC, packet.bestHat)
    const laneDProjection = buildLaneDProjection(packet.laneD, packet.finalHat)
    const projectionPayload = {
      deterministic_result: {
        source: 'email_gate_lanes_a_d',
        object_kind: 'email_message',
        qualified_for_prepared_object: !excluded,
        qualification_mode: mode,
        lanes_present: {
          lane_a: Boolean(packet.laneA),
          lane_b: Boolean(packet.laneB),
          lane_c: Boolean(packet.laneC),
          lane_d: Boolean(packet.laneD),
        },
        lane_a: laneAProjection,
        lane_b: laneBProjection,
        lane_c: packet.laneC,
        lane_d: laneDProjection,
      },
      routing: {
        gate_decision: packet.laneA?.gate_decision ?? null,
        route_decision: packet.laneB?.route_decision ?? null,
        final_recommended_hat_id: packet.laneD?.final_hat_id ?? packet.laneB?.best_hat_id ?? null,
        final_recommended_hat_name: packet.finalHat?.name ?? packet.bestHat?.name ?? null,
        takeover_recommendation: packet.laneD?.takeover_status ?? null,
        lane_d_recommendation_only: true,
      },
      answerability: {
        safe_to_answer_from_metadata: safeToAnswerFromOverview,
        detail_required: detailRequired,
        raw_source_required: detailRequired,
        blocking_unknowns: missingContextFlags,
        confidence_score: confidenceScore,
        metadata_status: detailRequired ? 'incomplete' : 'deterministic_ready',
      },
      reply_enablement: {
        reply_or_action_likely: actionLikely,
        requires_prompt_2_before_reply: actionLikely,
        prompt_2_executed: false,
      },
      top_entities: [
        ...this.peopleObjects(packet.message),
        ...this.companyObjects(packet.message),
        ...(packet.finalHat
          ? [{ type: 'hat', id: packet.finalHat.id, label: packet.finalHat.name, source: 'lane_d' }]
          : []),
      ],
      urgency_score: score100(packet.laneD?.urgency_score),
      importance_score: score100(packet.laneD?.importance_score),
    }
    const summaryShort = this.buildMessageSummary(packet)

    return {
      title,
      summaryShort,
      statusText: excluded
        ? 'Email was excluded by Lane A and should not be used as a prepared-object action candidate.'
        : detailRequired
          ? 'Email has deterministic Lane A-D signals, but source detail is required before final reply, ranking, or action.'
          : 'Email has deterministic Lane A-D signals and no action/reply risk was detected.',
      digestText: `${summaryShort} Lane D remains recommendation-only; no source email body was inspected or copied into prepared metadata.`,
      semanticType: 'email_message',
      intentLevel: fullEnrichmentEligible || actionLikely ? 'high' : 'medium',
      urgencyLevel: bandToLevel(packet.laneD?.urgency_band),
      importanceLevel: bandToLevel(packet.laneD?.importance_band),
      confidenceScore,
      detailRequired,
      detailReason: detailRequired
        ? 'Email metadata is deterministic only; inspect message/thread detail before final answer or reply.'
        : null,
      safeToAnswerFromOverview,
      fullEnrichmentEligible,
      missingContextFlags,
      ambiguityFlags: [],
      riskFlags: actionLikely ? ['reply_or_action_requires_detail'] : [],
      reasoningHints: [
        'email_lane_a_deterministic_gate_available',
        ...(packet.laneB ? ['email_lane_b_semantic_route_available'] : []),
        ...(packet.laneC ? ['email_lane_c_safe_topic_cluster_available'] : []),
        ...(packet.laneD ? ['email_lane_d_recommendation_only'] : []),
      ],
      recommendedNextToolCalls: detailRequired
        ? [
            {
              tool: 'email_message_lookup_one',
              reason: 'Message detail is required before final reply, ranking, or action.',
              payload_preview: { selector_type: 'message_id', message_id: job.object_id },
            },
          ]
        : [],
      extractedPeople: this.peopleObjects(packet.message),
      extractedCompanies: this.companyObjects(packet.message),
      extractedTopics: this.topicObjects(packet.laneB, packet.laneC),
      projectionPayload,
      items: this.messageItems(packet, summaryShort, detailRequired),
      evidence: laneEvidence(
        job.object_ref_id,
        packet.laneA,
        packet.laneB,
        packet.laneC,
        packet.laneD
      ),
    }
  }

  private async loadMessagePacket(
    tenantId: string,
    messageId: string
  ): Promise<EmailLanePacket | null> {
    const message = await this.db
      .selectFrom('email_message')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', messageId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!message) return null

    const [laneA, laneB, laneD] = await Promise.all([
      this.db
        .selectFrom('email_qualification')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('email_id', '=', messageId)
        .orderBy('processed_at', 'desc')
        .orderBy('created_at', 'desc')
        .executeTakeFirst(),
      this.db
        .selectFrom('email_semantic')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('email_id', '=', messageId)
        .orderBy('processed_at', 'desc')
        .orderBy('created_at', 'desc')
        .executeTakeFirst(),
      this.db
        .selectFrom('email_lane_d_result')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('email_id', '=', messageId)
        .orderBy('processed_at', 'desc')
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
    ])
    const [laneC, bestHat, finalHat] = await Promise.all([
      this.loadStableTopicCluster(tenantId, laneB ?? null),
      this.loadHat(tenantId, laneB?.best_hat_id ?? null),
      this.loadHat(tenantId, laneD?.final_hat_id ?? null),
    ])

    return {
      message,
      laneA: laneA ?? null,
      laneB: laneB ?? null,
      laneC,
      laneD: laneD ?? null,
      bestHat,
      finalHat,
    }
  }

  private async loadStableTopicCluster(
    tenantId: string,
    laneB: Record<string, any> | null
  ): Promise<Record<string, any> | null> {
    if (!laneB?.assigned_cluster_uuid || !laneB.topic_model_version_id) return null

    const row = await this.db
      .selectFrom('topic_cluster as cluster')
      .innerJoin('topic_model_version as model', 'model.id', 'cluster.topic_model_version_id')
      .select([
        'cluster.id as cluster_id',
        'cluster.cluster_uuid',
        'cluster.label',
        'cluster.cluster_status',
        'cluster.keywords_json',
        'cluster.topic_model_version_id',
        'model.version_key',
        'model.status as model_status',
        'model.inspection_safe',
        'model.routing_safe',
      ])
      .where('cluster.tenant_id', '=', tenantId)
      .where('cluster.cluster_uuid', '=', laneB.assigned_cluster_uuid)
      .where('cluster.topic_model_version_id', '=', laneB.topic_model_version_id)
      .where('cluster.cluster_status', '=', 'published')
      .where('model.status', '=', 'published')
      .where('model.inspection_safe', '=', true)
      .executeTakeFirst()

    if (!row) return null

    return {
      cluster_id: row.cluster_id,
      cluster_uuid: row.cluster_uuid,
      label: row.label,
      keywords: asArray(row.keywords_json),
      topic_model_version_id: row.topic_model_version_id,
      model_version_key: row.version_key,
      model_inspection_safe: row.inspection_safe,
      model_routing_safe: row.routing_safe,
      cluster_similarity: laneB.cluster_similarity,
    }
  }

  private async loadHat(
    tenantId: string,
    hatId: string | null
  ): Promise<Record<string, any> | null> {
    if (!hatId) return null
    const row = await this.db
      .selectFrom('hats')
      .select(['id', 'name'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', hatId)
      .executeTakeFirst()
    return row ?? null
  }

  private peopleObjects(message: Record<string, any>): Array<Record<string, unknown>> {
    return uniqueObjectsByLabel([
      {
        type: 'email_sender',
        email: normalizeText(message.from_email_norm),
        label: normalizeText(message.from_name) || normalizeText(message.from_email_norm),
        source: 'email_message.from',
      },
    ])
  }

  private companyObjects(message: Record<string, any>): Array<Record<string, unknown>> {
    const domain = emailDomain(message.from_email_norm)
    return uniqueObjectsByLabel([
      {
        type: 'email_domain',
        domain,
        label: domain,
        source: 'email_message.from_email_norm',
      },
    ])
  }

  private topicObjects(
    laneB: Record<string, any> | null,
    laneC: Record<string, any> | null
  ): Array<Record<string, unknown>> {
    return uniqueObjectsByLabel([
      ...semanticTopicLabels(laneB?.semantic_tags_json).map((label) => ({
        type: 'semantic_topic',
        key: label,
        label,
        source: 'email_semantic.semantic_tags_json',
      })),
      ...(laneC
        ? [
            {
              type: 'topic_cluster',
              key: laneC.cluster_uuid,
              label: laneC.label,
              source: 'topic_cluster',
              topic_model_version_id: laneC.topic_model_version_id,
            },
          ]
        : []),
    ])
  }

  private messageItems(
    packet: EmailLanePacket,
    summaryShort: string,
    detailRequired: boolean
  ): PreparedEmailLaneBridgeItem[] {
    const items: PreparedEmailLaneBridgeItem[] = []
    if (packet.laneA) {
      items.push({
        item_type: 'email_lane_a_gate',
        item_status: packet.laneA.gate_decision,
        label: `Lane A gate: ${packet.laneA.gate_decision}`,
        payload: buildLaneAProjection(packet.laneA, packet.message) ?? {},
        confidence_score: normalizeScore(packet.laneA.trust_score, 0.7),
      })
    }
    if (packet.laneB) {
      items.push({
        item_type: 'email_lane_b_route',
        item_status: packet.laneB.route_decision ?? 'unknown',
        label: `Lane B route: ${packet.laneB.route_decision ?? 'unknown'}`,
        payload: buildLaneBProjection(packet.laneB, packet.laneC, packet.bestHat) ?? {},
        confidence_score: normalizeScore(packet.laneB.semantic_relevance_score, 0.65),
      })
    }
    if (packet.laneD) {
      items.push({
        item_type: 'email_lane_d_recommendation',
        item_status: detailRequired ? 'needs_detail' : 'ready',
        label: summaryShort,
        payload: buildLaneDProjection(packet.laneD, packet.finalHat) ?? {},
        confidence_score: normalizeScore(packet.laneD.final_hat_score, 0.65),
      })
    }
    return items
  }

  private buildMessageSummary(packet: EmailLanePacket): string {
    const gate = packet.laneA?.gate_decision ?? 'no Lane A decision'
    const route = packet.laneB?.route_decision ?? 'no Lane B route'
    const urgency = packet.laneD?.urgency_band ?? 'unknown urgency'
    const importance = packet.laneD?.importance_band ?? 'unknown importance'
    const hat = packet.finalHat?.name || packet.bestHat?.name || 'no hat recommendation'
    return `Email metadata: Lane A ${gate}, Lane B ${route}, Lane D urgency ${urgency} / importance ${importance}, recommended hat ${hat}.`
  }

  private buildThreadSummary(input: {
    gateCounts: Record<string, number>
    maxUrgency: string | null
    maxImportance: string | null
    finalHatName: string | null
    qualifiedCount: number
  }): string {
    const gates = Object.entries(input.gateCounts)
      .map(([gate, count]) => `${gate}:${count}`)
      .join(', ')
    return `Email thread metadata: ${input.qualifiedCount} qualified messages (${gates || 'no gate counts'}), max urgency ${input.maxUrgency ?? 'unknown'} / importance ${input.maxImportance ?? 'unknown'}, recommended hat ${input.finalHatName ?? 'none'}.`
  }

  private maxBand(values: unknown[]): 'high' | 'normal' | 'low' | null {
    if (values.includes('high')) return 'high'
    if (values.includes('normal')) return 'normal'
    if (values.includes('low')) return 'low'
    return null
  }

  private countValues(values: unknown[]): Record<string, number> {
    return values.reduce<Record<string, number>>((acc, value) => {
      const key = normalizeText(value) || 'unknown'
      acc[key] = (acc[key] || 0) + 1
      return acc
    }, {})
  }

  private bestFinalHat(
    packets: EmailLanePacket[]
  ): { laneD: Record<string, any>; hat: Record<string, any> | null } | null {
    const sorted = packets
      .filter((packet) => packet.laneD?.final_hat_id)
      .sort(
        (a, b) =>
          normalizeScore(b.laneD?.final_hat_score, 0) - normalizeScore(a.laneD?.final_hat_score, 0)
      )
    const best = sorted[0]
    return best?.laneD ? { laneD: best.laneD, hat: best.finalHat } : null
  }
}
