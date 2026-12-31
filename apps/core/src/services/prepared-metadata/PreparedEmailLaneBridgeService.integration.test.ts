import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import {
  cleanupTenant,
  createEmailMessage,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  scopedFixtureWrite,
  id,
} from '../../tests/heartbeat/test-fixtures'
import { PreparedMetadataDeterministicService } from './PreparedMetadataDeterministicService'
import { PreparedEmailProjectionRefreshService } from './PreparedEmailProjectionRefreshService'
import { PreparedObjectBackfillService } from './PreparedObjectBackfillService'
import { PreparedObjectMetadataService } from './PreparedObjectMetadataService'
import { PreparedObjectReadService } from './PreparedObjectReadService'

// Integration runs carry no root-managed runtime identity (unit runs default it in
// test/unit-guard.ts). The prepared-work ledger resolves its runtime adapter from that identity,
// so select the Dev identity before the service modules capture it at import.
vi.hoisted(() => {
  process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev'
})

const tenantId = id()
const userId = id()
const accountId = id()
let db: Kysely<Database>

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

async function resetTenant() {
  await scopedFixtureWrite(db, tenantId, async (db) => {
    await db.deleteFrom('prepared_memory_candidate').where('tenant_id', '=', tenantId).execute()
    await db
      .deleteFrom('prepared_object_relation_candidate')
      .where('tenant_id', '=', tenantId)
      .execute()
    await db.deleteFrom('prepared_object_evidence').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('prepared_object_item').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('prepared_object_question').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('prepared_object_projection').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('prepared_object_metadata').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('object_enrichment_job').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('object_ref').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('email_lane_d_result').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('email_semantic').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('email_qualification').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('email_attachment').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('assets').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('email_message').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('email_thread').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('topic_cluster').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('topic_model_version').where('tenant_id', '=', tenantId).execute()
    await db
      .deleteFrom('hats')
      .where('tenant_id', '=', tenantId)
      .where('is_system', '=', false)
      .execute()
    await cleanupTenant(db, tenantId)
    await ensureTenant(db, tenantId)
    await createIntegrationAccount(db, {
      tenantId,
      userId,
      accountId,
      provider: 'imap',
    })
  })
}

async function ensureDeterministicRecipe() {
  await db
    .insertInto('object_enrichment_recipe')
    .values({
      recipe_key: 'deterministic.object_ref_v1',
      label: 'Deterministic object reference registration',
      prompt_layer: 'deterministic',
      object_types: ['email_message', 'email_thread', 'asset'],
      default_enabled: true,
      feature_flag: 'PREPARED_OBJECTS_DETERMINISTIC_ENABLED',
      model_profile_key: null,
      version: 1,
      description: 'Email bridge refresh test deterministic recipe',
      config: {},
      is_active: true,
    } as any)
    .onConflict((oc) =>
      oc.column('recipe_key').doUpdateSet({
        object_types: ['email_message', 'email_thread', 'asset'],
        prompt_layer: 'deterministic',
        is_active: true,
      } as any)
    )
    .execute()
}

async function createHat(name = 'Client Work'): Promise<string> {
  const hatId = id()
  await db
    .insertInto('hats')
    .values({
      id: hatId,
      tenant_id: tenantId,
      name,
      description: 'Email lane test hat',
      links: {},
      icon: 'mail',
      color: '#005f5b',
      sort_order: 1,
      prompt_fragment: null,
      is_default: false,
      is_system: false,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()
  return hatId
}

async function createThread(subject = 'Qualified customer thread'): Promise<string> {
  const threadId = id()
  await scopedFixtureWrite(db, tenantId, (trx) =>
    trx
      .insertInto('email_thread')
      .values({
        id: threadId,
        tenant_id: tenantId,
        user_id: userId,
        source_provider: 'imap',
        source_account_id: accountId,
        source_object_id: `thread-${threadId.slice(0, 8)}`,
        subject_norm: subject.toLowerCase(),
        subject_canonical: subject,
        last_message_at: new Date(),
        thread_kind: 'single_message',
        message_count: 1,
        inbound_count: 1,
        outbound_count: 0,
        external_domains: jsonb(['example.com']),
        participant_count: 2,
        primary_counterparty_domain: 'example.com',
        thread_confidence: 'provider',
        waiting_on: 'us',
        thread_state: 'active',
        raw: jsonb({}),
        ai_action_items: jsonb([]),
      } as any)
      .execute()
  )
  return threadId
}

async function createMessage(input: {
  threadId: string
  subject: string
  fromEmail?: string
}): Promise<string> {
  const messageId = await createEmailMessage(db, {
    tenantId,
    userId,
    accountId,
    spamState: 'done',
    aiProcessingState: 'pending',
  })
  await scopedFixtureWrite(db, tenantId, (trx) =>
    trx
      .updateTable('email_message')
      .set({
        thread_id: input.threadId,
        gate_state: 'done',
        subject: input.subject,
        from_email_norm: input.fromEmail ?? 'customer@example.com',
        from_name: 'Customer Example',
        direction: 'inbound',
        body_text: 'RAW_PRIVATE_EMAIL_BODY_SHOULD_NOT_APPEAR',
        body_html: '<p>RAW_PRIVATE_EMAIL_BODY_SHOULD_NOT_APPEAR</p>',
        snippet: 'RAW_PRIVATE_EMAIL_SNIPPET_SHOULD_NOT_APPEAR',
        has_attachments: false,
      } as any)
      .where('id', '=', messageId)
      .execute()
  )
  return messageId
}

async function createSafeTopicCluster(): Promise<{
  modelId: string
  clusterUuid: string
}> {
  const modelId = id()
  const clusterUuid = id()
  await db
    .insertInto('topic_model_version')
    .values({
      id: modelId,
      tenant_id: tenantId,
      version_key: 'test-topic-model',
      provider: null,
      model_name: null,
      config_json: jsonb({}),
      readiness_json: jsonb({}),
      validation_json: jsonb({}),
      corpus_stats_json: jsonb({}),
      thresholds_json: jsonb({}),
      status: 'published',
      inspection_safe: true,
      routing_safe: true,
      validation_result_json: jsonb({}),
      critical_fail_count: 0,
      warning_count: 0,
      stopword_fail_count: 0,
      compared_previous_version_id: null,
      operator_review_required: false,
      operator_review_completed_at: null,
      operator_review_completed_by: null,
      published_at: new Date(),
      archived_at: null,
      last_job_id: null,
      error_json: null,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('topic_cluster')
    .values({
      id: id(),
      tenant_id: tenantId,
      topic_model_version_id: modelId,
      cluster_key: 'customer-billing',
      cluster_uuid: clusterUuid,
      label: 'Customer Billing',
      cluster_status: 'published',
      keywords_json: jsonb(['billing', 'customer']),
      thresholds_json: jsonb({}),
      similarity_p10: 0.3,
      similarity_p50: 0.6,
      similarity_p90: 0.9,
      published_at: new Date(),
      metadata: jsonb({}),
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  return { modelId, clusterUuid }
}

async function addLaneRows(input: {
  messageId: string
  gateDecision: 'drop' | 'quarantine' | 'keep_low' | 'keep_normal' | 'keep_high'
  hatId?: string
  urgencyBand?: 'low' | 'normal' | 'high'
  importanceBand?: 'low' | 'normal' | 'high'
  routeDecision?: 'suppress' | 'hold' | 'normal' | 'priority' | 'manual_review'
  topicModelVersionId?: string | null
  clusterUuid?: string | null
}) {
  await db
    .insertInto('email_qualification')
    .values({
      tenant_id: tenantId,
      email_id: input.messageId,
      lane_version: 'lane_a.test',
      config_version: 'test',
      config_hash: 'hash-a',
      source_provider: 'imap',
      source_account_id: accountId,
      extraction_status: 'complete',
      dedup_status: 'unique',
      trust_score: 91,
      trust_status: 'trusted',
      relevance_hint_score: 88,
      gate_decision: input.gateDecision,
      priority_hint: input.urgencyBand === 'high' ? 'high' : 'normal',
      language: 'en',
      salvage_candidate_flag: false,
      rspamd_score: null,
      rspamd_action: null,
      auth_summary_json: jsonb({}),
      reason_codes_json: jsonb(['customer_context', input.gateDecision]),
      trust_components_json: jsonb({ domain_classification: 'trusted_external_domain' }),
      relevance_components_json: jsonb({ subject_signal: true }),
      mailbox_context_json: jsonb({ sender_domain_classification: 'customer_domain' }),
      body_new_only: 'RAW_PRIVATE_LANE_A_BODY_SHOULD_NOT_APPEAR',
      body_excerpt: 'RAW_PRIVATE_LANE_A_EXCERPT_SHOULD_NOT_APPEAR',
      processed_at: new Date(),
      error_json: null,
    } as any)
    .execute()

  await db
    .insertInto('email_semantic')
    .values({
      tenant_id: tenantId,
      email_id: input.messageId,
      lane_version: 'lane_b.test',
      semantic_status: 'complete',
      semantic_relevance_score: 82,
      semantic_relevance_formula_version: 'test',
      semantic_relevance_components_json: jsonb({ lane_a_gate_decision: input.gateDecision }),
      best_hat_id: input.hatId ?? null,
      best_hat_score: input.hatId ? 77 : null,
      hat_scores_json: jsonb(input.hatId ? [{ hat_id: input.hatId, score: 77 }] : []),
      semantic_tags_json: jsonb({ customer: true, billing: true }),
      cluster_status: input.clusterUuid ? 'assigned' : 'unknown',
      assigned_cluster_uuid: input.clusterUuid ?? null,
      cluster_similarity: input.clusterUuid ? 0.74 : null,
      threshold_used: input.clusterUuid ? 0.6 : null,
      topic_model_version_id: input.topicModelVersionId ?? null,
      embedding_provider: 'stored_lane_b_metadata_only',
      embedding_model: 'stored_lane_b_metadata_only',
      embedding_version: 'metadata-only',
      embedding_dimensions: null,
      embedding_tier: 'primary',
      route_decision: input.routeDecision ?? 'normal',
      promoted_to_knowledge: false,
      config_version: 'test',
      config_hash: 'hash-b',
      metadata: jsonb({}),
      error_json: null,
      processed_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('email_lane_d_result')
    .values({
      tenant_id: tenantId,
      email_id: input.messageId,
      lane_version: 'lane_d.test',
      config_version: 'test',
      config_hash: 'hash-d',
      decision_status: 'complete',
      final_hat_id: input.hatId ?? null,
      final_hat_score: input.hatId ? 86 : null,
      top_hat_candidates_json: jsonb(input.hatId ? [{ hat_id: input.hatId, score: 86 }] : []),
      urgency_score: input.urgencyBand === 'high' ? 94 : 45,
      urgency_band: input.urgencyBand ?? 'normal',
      importance_score: input.importanceBand === 'high' ? 89 : 50,
      importance_band: input.importanceBand ?? 'normal',
      recommended_agent_id: null,
      takeover_status: input.urgencyBand === 'high' ? 'suggested' : 'none',
      takeover_confidence: input.urgencyBand === 'high' ? 88 : 40,
      takeover_reasons_json: jsonb(input.urgencyBand === 'high' ? ['high_urgency'] : []),
      relationship_signals_json: jsonb({ sender_known: true, reciprocal_thread_count: 2 }),
      decision_trace_json: jsonb({ deterministic: true }),
      metadata_json: jsonb({}),
      error_json: null,
      processed_at: new Date(),
    } as any)
    .execute()
}

async function insertObjectRef(input: {
  objectRefId: string
  objectType: string
  objectId: string
  sourceHash?: string
}) {
  await db
    .insertInto('object_ref')
    .values({
      id: input.objectRefId,
      tenant_id: tenantId,
      workspace_id: null,
      object_type: input.objectType,
      object_id: input.objectId,
      source_kind: 'provider_synced',
      source_provider: 'imap',
      source_external_id: `source-${input.objectId.slice(0, 8)}`,
      source_account_id: accountId,
      owner_user_id: userId,
      creator_user_id: null,
      active_hat_id: null,
      source_hash: input.sourceHash ?? `hash-${input.objectType}-${input.objectId}`,
      source_version: 1,
      visibility_scope: 'tenant',
      privacy_flags: jsonb({}),
      no_ai_usage: false,
      ai_enrichment_state: 'pending',
      enrichment_error: null,
    } as any)
    .execute()
}

async function runDeterministic(input: {
  objectRefId: string
  objectType: string
  objectId: string
  fullEnrichmentEligible?: boolean
}) {
  await new PreparedMetadataDeterministicService(db).upsertDeterministicMetadata({
    tenant_id: tenantId,
    workspace_id: null,
    object_ref_id: input.objectRefId,
    object_type: input.objectType,
    object_id: input.objectId,
    source_hash: `hash-${input.objectType}-${input.objectId}`,
    source_kind: 'provider_synced',
    full_enrichment_eligible: input.fullEnrichmentEligible,
  })
}

describe('Prepared Email Lane A-D bridge', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureDeterministicRecipe()
  })

  beforeEach(async () => {
    await resetTenant()
  })

  afterAll(async () => {
    await resetTenant()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('maps keep_high Lane A-D data into email_message metadata, projection, items, and evidence', async () => {
    const hatId = await createHat('Customer Ops')
    const { modelId, clusterUuid } = await createSafeTopicCluster()
    const threadId = await createThread('Important customer invoice')
    const messageId = await createMessage({
      threadId,
      subject: 'Important customer invoice question',
    })
    await addLaneRows({
      messageId,
      gateDecision: 'keep_high',
      hatId,
      urgencyBand: 'high',
      importanceBand: 'high',
      routeDecision: 'priority',
      topicModelVersionId: modelId,
      clusterUuid,
    })
    const objectRefId = id()
    await insertObjectRef({ objectRefId, objectType: 'email_message', objectId: messageId })

    await runDeterministic({
      objectRefId,
      objectType: 'email_message',
      objectId: messageId,
      fullEnrichmentEligible: true,
    })

    const result = await new PreparedObjectReadService(db).lookupOne(
      tenantId,
      { objectRefId },
      { includeItems: true, includeEvidence: true }
    )
    const payload = result?.projection?.projection_payload as Record<string, any>

    expect(result?.metadata).toMatchObject({
      title: 'Important customer invoice question',
      urgency_level: 'high',
      importance_level: 'high',
      full_enrichment_eligible: true,
    })
    expect(result?.answerability).toMatchObject({
      safe_to_answer_from_metadata: false,
      detail_required: true,
      raw_source_required: true,
      metadata_status: 'incomplete',
    })
    expect(payload.deterministic_result.lane_a).toMatchObject({
      gate_decision: 'keep_high',
      trust_status: 'trusted',
      domain_classification: 'trusted_external_domain',
      qualification_reason: expect.arrayContaining(['customer_context']),
    })
    expect(payload.deterministic_result.lane_b).toMatchObject({
      route_decision: 'priority',
      semantic_route_score: 82,
      stable_topic_cluster: expect.objectContaining({
        label: 'Customer Billing',
        model_inspection_safe: true,
      }),
    })
    expect(payload.deterministic_result.lane_d).toMatchObject({
      urgency_band: 'high',
      importance_band: 'high',
      takeover_recommendation: 'suggested',
      final_recommended_hat_name: 'Customer Ops',
    })
    expect(payload.reply_enablement).toMatchObject({
      reply_or_action_likely: true,
      requires_prompt_2_before_reply: true,
      prompt_2_executed: false,
    })
    expect(result?.items.map((item) => item.item_type)).toEqual(
      expect.arrayContaining([
        'email_lane_a_gate',
        'email_lane_b_route',
        'email_lane_d_recommendation',
      ])
    )
    expect(result?.evidence_refs.map((evidence) => evidence.evidence_type)).toEqual(
      expect.arrayContaining([
        'email_lane_a',
        'email_lane_b',
        'email_lane_c_topic_cluster',
        'email_lane_d',
      ])
    )
    expect(JSON.stringify(result)).not.toContain('RAW_PRIVATE_EMAIL_BODY_SHOULD_NOT_APPEAR')
    expect(JSON.stringify(result)).not.toContain('RAW_PRIVATE_EMAIL_SNIPPET_SHOULD_NOT_APPEAR')
    expect(JSON.stringify(result)).not.toContain('RAW_PRIVATE_LANE_A_BODY_SHOULD_NOT_APPEAR')

    const bundle = await new PreparedObjectReadService(db).contextBundle(
      tenantId,
      [{ objectRefId }],
      { includeItems: true, includeEvidence: true }
    )
    expect(bundle.answerability).toMatchObject({
      safe_to_answer_from_metadata: false,
      detail_required: true,
      raw_source_required: true,
    })
    expect(
      (bundle.objects[0].projection?.projection_payload as Record<string, any>).deterministic_result
        .source
    ).toBe('email_gate_lanes_a_d')

    const jobs = await db
      .selectFrom('object_enrichment_job')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
    expect(Number(jobs?.count ?? 0)).toBe(0)
  })

  it('keeps keep_normal and keep_low+LaneD-high metadata unsafe until detail or Prompt 2 exists', async () => {
    const hatId = await createHat('Inbox Ops')
    const threadId = await createThread('Lane D upgrade thread')
    const cases = [
      {
        decision: 'keep_normal' as const,
        urgency: 'normal' as const,
        importance: 'normal' as const,
      },
      {
        decision: 'keep_low' as const,
        urgency: 'high' as const,
        importance: 'normal' as const,
      },
    ]

    for (const item of cases) {
      const messageId = await createMessage({
        threadId,
        subject: `${item.decision} deterministic message`,
      })
      await addLaneRows({
        messageId,
        gateDecision: item.decision,
        hatId,
        urgencyBand: item.urgency,
        importanceBand: item.importance,
        routeDecision: item.urgency === 'high' ? 'priority' : 'normal',
      })
      const objectRefId = id()
      await insertObjectRef({ objectRefId, objectType: 'email_message', objectId: messageId })

      await runDeterministic({
        objectRefId,
        objectType: 'email_message',
        objectId: messageId,
        fullEnrichmentEligible: true,
      })

      const result = await new PreparedObjectReadService(db).lookupOne(tenantId, {
        objectRefId,
      })
      const payload = result?.projection?.projection_payload as Record<string, any>

      expect(payload.deterministic_result.lane_a.gate_decision).toBe(item.decision)
      expect(payload.source_policy).toMatchObject({
        raw_source_inspected: false,
        raw_bodies_included: false,
        prompt_1_executed: false,
        prompt_2_executed: false,
      })
      expect(result?.answerability.safe_to_answer_from_metadata).toBe(false)
      expect(result?.answerability.detail_required).toBe(true)
      expect(result?.answerability.raw_source_required).toBe(true)
    }
  })

  it('aggregates qualified message signals into email_thread projections', async () => {
    const hatId = await createHat('Thread Ops')
    const threadId = await createThread('Thread aggregate route')
    const highMessageId = await createMessage({
      threadId,
      subject: 'High thread message',
    })
    const normalMessageId = await createMessage({
      threadId,
      subject: 'Normal thread message',
      fromEmail: 'partner@example.com',
    })
    await addLaneRows({
      messageId: highMessageId,
      gateDecision: 'keep_high',
      hatId,
      urgencyBand: 'high',
      importanceBand: 'high',
      routeDecision: 'priority',
    })
    await addLaneRows({
      messageId: normalMessageId,
      gateDecision: 'keep_normal',
      hatId,
      urgencyBand: 'normal',
      importanceBand: 'normal',
      routeDecision: 'normal',
    })
    const objectRefId = id()
    await insertObjectRef({ objectRefId, objectType: 'email_thread', objectId: threadId })

    await runDeterministic({
      objectRefId,
      objectType: 'email_thread',
      objectId: threadId,
      fullEnrichmentEligible: true,
    })

    const result = await new PreparedObjectReadService(db).lookupOne(tenantId, {
      objectRefId,
    })
    const payload = result?.projection?.projection_payload as Record<string, any>

    expect(result?.metadata?.title).toBe('Thread aggregate route')
    expect(payload.deterministic_result.thread_aggregate).toMatchObject({
      max_urgency_band: 'high',
      max_importance_band: 'high',
      final_recommended_hat_name: 'Thread Ops',
      takeover_recommended_count: 1,
    })
    expect(payload.deterministic_result.gate_counts).toMatchObject({
      keep_high: 1,
      keep_normal: 1,
    })
    expect(result?.answerability).toMatchObject({
      safe_to_answer_from_metadata: false,
      detail_required: true,
      raw_source_required: true,
    })
  })

  it('enriches email-derived asset projections only through qualified linked email metadata', async () => {
    const hatId = await createHat('Asset Ops')
    const threadId = await createThread('Asset link thread')
    const messageId = await createMessage({
      threadId,
      subject: 'Attachment for review',
    })
    await addLaneRows({
      messageId,
      gateDecision: 'keep_high',
      hatId,
      urgencyBand: 'high',
      importanceBand: 'high',
      routeDecision: 'priority',
    })
    const assetId = id()
    const attachmentId = id()
    await scopedFixtureWrite(db, tenantId, (trx) =>
      trx
        .insertInto('assets')
        .values({
          id: assetId,
          tenant_id: tenantId,
          owner_id: userId,
          title: 'Contract attachment',
          description: 'RAW_PRIVATE_ASSET_DESCRIPTION_SHOULD_NOT_APPEAR',
          original_filename: 'contract.pdf',
          mime: 'application/pdf',
          size_bytes: 12345,
          read_only: true,
          no_ai_usage: false,
          current_version: 1,
          status: 'ready',
          deleted_at: null,
          created_at: new Date(),
          updated_at: new Date(),
        } as any)
        .execute()
    )
    await scopedFixtureWrite(db, tenantId, (trx) =>
      trx
        .insertInto('email_attachment')
        .values({
          id: attachmentId,
          tenant_id: tenantId,
          user_id: userId,
          email_message_id: messageId,
          source_provider: 'imap',
          source_account_id: accountId,
          source_object_id: `attachment-${attachmentId.slice(0, 8)}`,
          filename: 'contract.pdf',
          mime_type: 'application/pdf',
          size_bytes: 12345,
          asset_id: assetId,
          asset_version_id: null,
          dam_ingest_status: 'ready',
          dam_error: null,
          is_inline: false,
          content_id: null,
          disposition: 'attachment',
          provider_part_id: null,
          source_etag: null,
          source_last_modified_at: null,
          created_at: new Date(),
          ingested_at: new Date(),
          updated_at: new Date(),
          deleted_at: null,
          sync_state: 'active',
          raw: jsonb({}),
        } as any)
        .execute()
    )
    const objectRefId = id()
    await insertObjectRef({ objectRefId, objectType: 'asset', objectId: assetId })

    await runDeterministic({
      objectRefId,
      objectType: 'asset',
      objectId: assetId,
      fullEnrichmentEligible: true,
    })

    const result = await new PreparedObjectReadService(db).lookupOne(
      tenantId,
      { objectRefId },
      { includeItems: true, includeEvidence: true }
    )
    const payload = result?.projection?.projection_payload as Record<string, any>

    expect(result?.metadata?.semantic_type).toBe('email_derived_asset')
    expect(payload.deterministic_result).toMatchObject({
      object_kind: 'email_derived_asset',
      email_attachment_id: attachmentId,
      email_message_id: messageId,
      linked_email: {
        lane_a: expect.objectContaining({ gate_decision: 'keep_high' }),
        lane_d: expect.objectContaining({ urgency_band: 'high' }),
      },
    })
    expect(result?.answerability.raw_source_required).toBe(true)
    expect(result?.evidence_refs.map((evidence) => evidence.evidence_type)).toContain(
      'email_derived_asset_link'
    )
    expect(JSON.stringify(result)).not.toContain('RAW_PRIVATE_ASSET_DESCRIPTION_SHOULD_NOT_APPEAR')
    expect(JSON.stringify(result)).not.toContain('RAW_PRIVATE_EMAIL_BODY_SHOULD_NOT_APPEAR')
  })

  it('keeps drop and quarantine messages out of object-ref backfill candidates', async () => {
    const threadId = await createThread('Excluded thread')
    for (const decision of ['drop', 'quarantine'] as const) {
      const messageId = await createMessage({
        threadId,
        subject: `${decision} message`,
      })
      await addLaneRows({
        messageId,
        gateDecision: decision,
        urgencyBand: 'high',
        importanceBand: 'high',
        routeDecision: 'manual_review',
      })
    }

    const result = await new PreparedObjectBackfillService(db).backfill({
      tenantId,
      objectType: 'email_message',
      dryRun: true,
      limit: 10,
      allowAllTenants: false,
    })

    expect(result.scanned).toBe(0)
    expect(result.created_refs).toBe(0)
  })

  it('force-refreshes existing deterministic email projections after bridge changes', async () => {
    const hatId = await createHat('Refresh Ops')
    const threadId = await createThread('Refresh projection thread')
    const messageId = await createMessage({
      threadId,
      subject: 'Refresh projection message',
    })
    await addLaneRows({
      messageId,
      gateDecision: 'keep_high',
      hatId,
      urgencyBand: 'high',
      importanceBand: 'high',
      routeDecision: 'priority',
    })
    const objectRefId = id()
    await insertObjectRef({ objectRefId, objectType: 'email_message', objectId: messageId })

    const metadataService = new PreparedObjectMetadataService(db)
    const originalJob = await metadataService.enqueueObjectEnrichmentDetailed({
      tenantId,
      objectRefId,
      recipeKey: 'deterministic.object_ref_v1',
      jobKind: 'backfill',
      fullEnrichmentEligible: true,
    })
    await db
      .updateTable('object_enrichment_job')
      .set({
        status: 'completed',
        completed_at: new Date(),
        output_summary: jsonb({ simulated_old_projection: true }),
        updated_at: new Date(),
      } as any)
      .where('id', '=', originalJob.jobId!)
      .execute()
    await db
      .insertInto('prepared_object_projection')
      .values({
        tenant_id: tenantId,
        workspace_id: null,
        object_ref_id: objectRefId,
        projection_key: 'agent_context_v1',
        projection_payload: jsonb({
          schema_version: 'agent_context_v1',
          object_type: 'email_message',
          object_id: messageId,
          title: 'Old deterministic projection',
        }),
        source_hash: `hash-email_message-${messageId}`,
        status: 'active',
      } as any)
      .execute()

    const firstRefresh = await new PreparedEmailProjectionRefreshService(db).refresh({
      tenantId,
      objectType: 'email_message',
      dryRun: false,
      execute: true,
      forceRefresh: true,
      refreshKey: 'email_lane_bridge_refresh_test',
      limit: 10,
      allowAllTenants: false,
    })

    expect(firstRefresh).toMatchObject({
      scanned: 1,
      created_jobs: 1,
      existing_jobs: 0,
      completed: 1,
      failed: 0,
    })

    const refreshed = await new PreparedObjectReadService(db).lookupOne(tenantId, {
      objectRefId,
    })
    const payload = refreshed?.projection?.projection_payload as Record<string, any>
    expect(payload.deterministic_result).toMatchObject({
      source: 'email_gate_lanes_a_d',
      lane_a: expect.objectContaining({ gate_decision: 'keep_high' }),
      lane_d: expect.objectContaining({
        urgency_band: 'high',
        importance_band: 'high',
      }),
    })
    expect(payload.routing).toMatchObject({
      lane_d_recommendation_only: true,
      final_recommended_hat_name: 'Refresh Ops',
    })
    expect(payload.source_policy).toMatchObject({
      raw_source_inspected: false,
      raw_bodies_included: false,
      prompt_1_executed: false,
      prompt_2_executed: false,
    })
    expect(refreshed?.answerability).toMatchObject({
      safe_to_answer_from_metadata: false,
      detail_required: true,
      raw_source_required: true,
    })

    await db
      .updateTable('prepared_object_projection')
      .set({
        projection_payload: jsonb({
          schema_version: 'agent_context_v1',
          object_type: 'email_message',
          object_id: messageId,
          title: 'Stale email projection',
          recommended_next_tool_calls: [
            {
              tool: 'object_enrichment',
              reason: 'stale disabled runtime recommendation',
              payload_preview: { object_ref_id: objectRefId },
            },
          ],
        }),
        updated_at: new Date(),
      } as any)
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .where('projection_key', '=', 'agent_context_v1')
      .execute()

    const secondRefresh = await new PreparedEmailProjectionRefreshService(db).refresh({
      tenantId,
      objectType: 'email_message',
      dryRun: false,
      execute: true,
      forceRefresh: true,
      refreshKey: 'email_lane_bridge_refresh_test',
      limit: 10,
      allowAllTenants: false,
    })
    expect(secondRefresh).toMatchObject({
      scanned: 1,
      created_jobs: 0,
      existing_jobs: 1,
      completed: 1,
      failed: 0,
    })

    const refreshedAgain = await new PreparedObjectReadService(db).lookupOne(tenantId, {
      objectRefId,
    })
    const refreshedAgainPayload = refreshedAgain?.projection?.projection_payload as Record<
      string,
      any
    >
    expect(refreshedAgainPayload.title).toBe('Refresh projection message')
    expect(refreshedAgainPayload.recommended_next_tool_calls).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ tool: 'object_enrichment' })])
    )

    const jobs = await db
      .selectFrom('object_enrichment_job')
      .select(['input_hash', 'status'])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .orderBy('created_at', 'asc')
      .execute()
    expect(new Set(jobs.map((job) => job.input_hash)).size).toBe(2)
    expect(jobs.every((job) => job.status === 'completed')).toBe(true)
    expect(JSON.stringify(refreshed)).not.toContain('RAW_PRIVATE_EMAIL_BODY_SHOULD_NOT_APPEAR')
  })
})
