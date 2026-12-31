import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Kysely, sql, type ControlledTransaction } from 'kysely'
import type { Database } from '../../config/database'
import {
  cleanupTenant,
  createEmailMessage,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  id,
} from '../../tests/heartbeat/test-fixtures'
import { executeCanonicalAgentTool } from '../../ai-employees/canonical/tools/executor'
import { PreparedMetadataDeterministicService } from './PreparedMetadataDeterministicService'
import { MAILBOX_READ_GRANTS_SETTING_KEY } from '../MailboxReadAccess'
import { PreparedObjectReadService, preparedObjectMailboxAccessPredicate } from './PreparedObjectReadService'

const tenantId = id()
const otherTenantId = id()
const objectRefId = id()
const objectId = id()
let db: Kysely<Database>

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

async function cleanupPreparedRows(tenant: string) {
  await db.deleteFrom('prepared_memory_candidate').where('tenant_id', '=', tenant).execute()
  await db
    .deleteFrom('prepared_object_relation_candidate')
    .where('tenant_id', '=', tenant)
    .execute()
  await db.deleteFrom('prepared_object_evidence').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('prepared_object_item').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('prepared_object_question').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('prepared_object_projection').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('prepared_object_metadata').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('object_ref').where('tenant_id', '=', tenant).execute()
}

async function seedPreparedObject() {
  await db
    .insertInto('object_ref')
    .values({
      id: objectRefId,
      tenant_id: tenantId,
      workspace_id: null,
      object_type: 'task',
      object_id: objectId,
      source_kind: 'user_created',
      source_provider: null,
      source_external_id: null,
      source_account_id: null,
      owner_user_id: null,
      creator_user_id: null,
      active_hat_id: null,
      source_hash: 'hash-read-test',
      source_version: 1,
      visibility_scope: 'tenant',
      privacy_flags: jsonb({}),
      no_ai_usage: false,
      ai_enrichment_state: 'partial',
      enrichment_error: null,
    } as any)
    .execute()

  await db
    .insertInto('prepared_object_metadata')
    .values({
      tenant_id: tenantId,
      workspace_id: null,
      object_ref_id: objectRefId,
      object_type: 'task',
      object_id: objectId,
      source_hash: 'hash-read-test',
      processing_status: 'partial',
      enrichment_level: 'deterministic',
      intent_level: 'high',
      urgency_level: 'unknown',
      importance_level: 'medium',
      missing_context_flags: jsonb(['full_enrichment_required_for_ranking_or_final_answer']),
      ambiguity_flags: jsonb(['needs_raw_source_review']),
      risk_flags: jsonb([]),
      recommended_next_tool_calls: jsonb([
        {
          tool: 'missing_tool',
          reason:
            'Raw task details are needed before final answer, but task_lookup_one is not exposed in Canonical agent runtime yet.',
          payload_preview: {
            missing_tool: 'task_lookup_one',
            reason_code: 'canonical_agent_tool_missing',
            object_type: 'task',
            object_id: objectId,
          },
        },
      ]),
      agentic_reasoning_hints: jsonb(['prompt_1_not_default_for_this_object_class']),
      confidence_score: 0.55,
      detail_required: true,
      detail_reason: 'Deterministic metadata only; full semantic enrichment is required.',
      safe_to_answer_from_overview: false,
      full_enrichment_eligible: true,
    } as any)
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
        object_ref_id: objectRefId,
        object_type: 'task',
        object_id: objectId,
        title: 'Task metadata-only projection',
        summary_short:
          'Task registered from user_created; deterministic metadata status is incomplete.',
        status_text:
          'Task metadata is incomplete: deterministic fields are available, but full semantic enrichment has not run.',
        digest_text:
          'Task digest stays metadata-only and does not include raw task or message bodies.',
        metadata_status: 'incomplete',
        source_policy: {
          raw_source_inspected: false,
          raw_bodies_included: false,
          prompt_1_executed: false,
          prompt_2_executed: false,
        },
        answerability: {
          safe_to_answer_from_metadata: false,
          detail_required: true,
          raw_source_required: true,
          blocking_unknowns: ['full_agentic_enrichment_not_run', 'raw_source_required'],
          confidence_score: 0.55,
          metadata_status: 'incomplete',
        },
        detail_required: true,
        raw_source_required: true,
        safe_to_answer_from_overview: false,
        missing_context_flags: ['full_agentic_enrichment_not_run', 'raw_source_required'],
        blocking_note: 'metadata-only test projection',
      }),
      source_hash: 'hash-read-test',
      status: 'active',
    } as any)
    .execute()

  await db
    .insertInto('prepared_object_question')
    .values({
      tenant_id: tenantId,
      object_ref_id: objectRefId,
      question_text: 'What is the actual task detail?',
      question_type: 'missing_context',
      answer_status: 'unanswered',
      confidence_score: 0.9,
      evidence: jsonb({}),
    } as any)
    .execute()

  await db
    .insertInto('prepared_object_item')
    .values({
      tenant_id: tenantId,
      object_ref_id: objectRefId,
      item_type: 'next_check',
      item_status: 'open',
      label: 'Inspect raw source only when explicitly requested',
      payload: jsonb({ raw_source_required: true }),
      confidence_score: 0.8,
    } as any)
    .execute()

  await db
    .insertInto('prepared_object_evidence')
    .values({
      tenant_id: tenantId,
      object_ref_id: objectRefId,
      evidence_type: 'prepared_signal',
      source_field: 'projection',
      source_ref: 'agent_context_v1',
      excerpt: 'Prepared deterministic projection says raw source is required.',
      payload: jsonb({ signal: 'raw_source_required' }),
      confidence_score: 0.8,
    } as any)
    .execute()

  await db
    .insertInto('prepared_object_relation_candidate')
    .values({
      tenant_id: tenantId,
      source_object_ref_id: objectRefId,
      target_object_ref_id: null,
      target_object_type: 'contact',
      target_object_id: id(),
      relation_type: 'mentions',
      relation_label: 'Possible related contact',
      confidence_score: 0.72,
      candidate_status: 'pending',
      candidate_source: 'system_rule',
      evidence: jsonb({ source: 'test_candidate' }),
    } as any)
    .execute()

  await db
    .insertInto('prepared_memory_candidate')
    .values({
      tenant_id: tenantId,
      object_ref_id: objectRefId,
      memory_type: 'preference',
      memory_text: 'Prepared memory candidate preview only.',
      confidence_score: 0.68,
      candidate_status: 'pending',
      candidate_source: 'sara_inferred',
      evidence: jsonb({ source: 'test_candidate' }),
      ai_knowledge_record_id: null,
    } as any)
    .execute()
}

async function insertObjectRef(params: {
  objectRefId: string
  objectId: string
  objectType: string
  sourceKind?: string
  sourceHash?: string
}) {
  await db
    .insertInto('object_ref')
    .values({
      id: params.objectRefId,
      tenant_id: tenantId,
      workspace_id: null,
      object_type: params.objectType,
      object_id: params.objectId,
      source_kind: params.sourceKind ?? 'user_created',
      source_provider: null,
      source_external_id: null,
      source_account_id: null,
      owner_user_id: null,
      creator_user_id: null,
      active_hat_id: null,
      source_hash: params.sourceHash ?? `hash-${params.objectType}`,
      source_version: 1,
      visibility_scope: 'tenant',
      privacy_flags: jsonb({}),
      no_ai_usage: false,
      ai_enrichment_state: 'pending',
      enrichment_error: null,
    } as any)
    .execute()
}

describe('PreparedObjectReadService', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await ensureTenant(db, otherTenantId)
  })

  beforeEach(async () => {
    await cleanupPreparedRows(tenantId)
    await cleanupPreparedRows(otherTenantId)
    await seedPreparedObject()
  })

  afterAll(async () => {
    await cleanupPreparedRows(tenantId)
    await cleanupPreparedRows(otherTenantId)
    await cleanupTenant(db, tenantId)
    await cleanupTenant(db, otherTenantId)
    await db.destroy()
  })

  it('returns projection/status and exposes safety gates without raw source reads', async () => {
    const result = await new PreparedObjectReadService(db).lookupOne(
      tenantId,
      { objectRefId },
      {
        includeQuestions: true,
        includeItems: true,
        includeEvidence: true,
      }
    )

    expect(result?.object_ref.id).toBe(objectRefId)
    expect(result?.source_policy).toMatchObject({
      raw_source_inspected: false,
      raw_bodies_included: false,
      prompt_1_executed: false,
      prompt_2_executed: false,
    })
    expect(result?.status.metadata_present).toBe(true)
    expect(result?.status.projection_present).toBe(true)
    expect(result?.status.metadata_status).toBe('incomplete')
    expect(result?.answerability).toMatchObject({
      safe_to_answer_from_metadata: false,
      detail_required: true,
      raw_source_required: true,
      confidence_score: 0.55,
      metadata_status: 'incomplete',
    })
    expect(result?.safety.safe_to_answer_from_metadata).toBe(false)
    expect(result?.safety.detail_required).toBe(true)
    expect(result?.safety.raw_source_required).toBe(true)
    expect(result?.safety.blocking_unknowns).toEqual(
      expect.arrayContaining(['raw_source_required', 'needs_raw_source_review'])
    )
    expect(result?.projection?.projection_payload).toMatchObject({
      schema_version: 'agent_context_v1',
      raw_source_required: true,
      source_policy: {
        raw_source_inspected: false,
        raw_bodies_included: false,
        prompt_1_executed: false,
        prompt_2_executed: false,
      },
    })
    expect(result?.questions).toHaveLength(1)
    expect(result?.items).toHaveLength(1)
    expect(result?.evidence).toHaveLength(1)
    expect(result?.evidence_refs).toHaveLength(1)
    expect(result?.relation_candidates).toHaveLength(1)
    expect(result?.memory_candidates).toHaveLength(1)
    expect(JSON.stringify(result)).not.toContain('body_text')
    expect(JSON.stringify(result)).not.toContain('body_html')
  })

  it('returns prepared context bundles with projection, metadata, answerability, source policy, and candidates', async () => {
    const bundle = await new PreparedObjectReadService(db).contextBundle(
      tenantId,
      [{ objectRefId }],
      {
        includeQuestions: true,
        includeItems: true,
        includeEvidence: true,
      }
    )

    expect(bundle.source_policy).toMatchObject({
      raw_source_inspected: false,
      raw_bodies_included: false,
      prompt_1_executed: false,
      prompt_2_executed: false,
    })
    expect(bundle.safe_to_answer_from_metadata).toBe(false)
    expect(bundle.detail_required).toBe(true)
    expect(bundle.raw_source_required).toBe(true)
    expect(bundle.metadata_status).toBe('incomplete')
    expect(bundle.answerability.blocking_unknowns).toEqual(
      expect.arrayContaining(['full_agentic_enrichment_not_run', 'raw_source_required'])
    )
    expect(bundle.objects[0].metadata?.processing_status).toBe('partial')
    expect(bundle.objects[0].projection?.projection_payload).toMatchObject({
      metadata_status: 'incomplete',
      source_policy: {
        prompt_1_executed: false,
        prompt_2_executed: false,
      },
    })
    expect(bundle.objects[0].questions).toHaveLength(1)
    expect(bundle.objects[0].items).toHaveLength(1)
    expect(bundle.objects[0].evidence_refs).toHaveLength(1)
    expect(bundle.objects[0].relation_candidates).toHaveLength(1)
    expect(bundle.objects[0].memory_candidates).toHaveLength(1)
    expect(JSON.stringify(bundle)).not.toContain('body_text')
    expect(JSON.stringify(bundle)).not.toContain('body_html')
  })

  it('writes incomplete skipped-Prompt-2 projections with deterministic object-type digests', async () => {
    const objectTypes = [
      'task',
      'note',
      'calendar_event',
      'email_message',
      'email_thread',
      'asset',
      'contact',
      'company',
      'initiative',
      'initiative_goal',
      'initiative_deliverable',
      'ai_proposal',
      'agent_todo',
    ]
    const service = new PreparedMetadataDeterministicService(db)

    for (const objectType of objectTypes) {
      const refId = id()
      const sourceObjectId = id()
      const sourceKind =
        objectType === 'calendar_event' || objectType.startsWith('email_')
          ? 'provider_synced'
          : objectType === 'asset'
            ? 'imported'
            : 'user_created'

      await insertObjectRef({
        objectRefId: refId,
        objectId: sourceObjectId,
        objectType,
        sourceKind,
        sourceHash: `hash-${objectType}`,
      })

      await service.upsertSkippedFullEnrichmentMetadata(
        {
          tenant_id: tenantId,
          workspace_id: null,
          object_ref_id: refId,
          object_type: objectType,
          object_id: sourceObjectId,
          source_hash: `hash-${objectType}`,
          source_kind: sourceKind,
          full_enrichment_eligible: true,
        },
        'feature_flag_disabled'
      )

      const projection = await db
        .selectFrom('prepared_object_projection')
        .select('projection_payload')
        .where('tenant_id', '=', tenantId)
        .where('object_ref_id', '=', refId)
        .where('projection_key', '=', 'agent_context_v1')
        .executeTakeFirstOrThrow()
      const payload = projection.projection_payload as Record<string, any>

      expect(payload.title).toEqual(expect.any(String))
      expect(payload.summary_short).toContain('deterministic metadata status is incomplete')
      expect(payload.status_text).toContain('full semantic enrichment has not run')
      expect(payload.digest_text).toContain(sourceObjectId)
      expect(payload.metadata_status).toBe('incomplete')
      expect(payload.answerability).toMatchObject({
        safe_to_answer_from_metadata: false,
        detail_required: true,
        confidence_score: 0.5,
        metadata_status: 'incomplete',
      })
      expect(payload.answerability.blocking_unknowns).toContain('full_agentic_enrichment_not_run')
      expect(payload.source_policy).toMatchObject({
        raw_source_inspected: false,
        raw_bodies_included: false,
        prompt_1_executed: false,
        prompt_2_executed: false,
      })
      expect(payload.recommended_next_tool_calls.length).toBeGreaterThan(0)
      expect(JSON.stringify(payload)).not.toContain('body_text')
      expect(JSON.stringify(payload)).not.toContain('body_html')
    }
  })

  it('lists a type only when an authorized live object of that type exists', async () => {
    await db
      .insertInto('object_ref')
      .values(
        ['task', 'company'].map((objectType) => ({
          id: id(),
          tenant_id: tenantId,
          object_type: objectType,
          object_id: id(),
          source_kind: 'imported',
          source_provider: 'uconnector',
          source_hash: 'unavailable-connector-source',
          source_version: 1,
          visibility_scope: 'tenant',
          privacy_flags: jsonb({}),
          no_ai_usage: false,
          ai_enrichment_state: 'pending',
        })) as any
      )
      .execute()
    const service = new PreparedObjectReadService(db)
    // A hidden task does not remove the type established by the existing ordinary task;
    // the company type whose only source is unavailable must not be disclosed.
    expect((await service.listWorkbenchObjectTypes(tenantId)).object_types).toEqual(['task'])
    expect((await service.listWorkbenchObjectTypes(otherTenantId)).object_types).toEqual([])
  })

  it('enforces tenant isolation by returning no object for another tenant', async () => {
    const result = await new PreparedObjectReadService(db).lookupOne(otherTenantId, {
      objectRefId,
    })

    expect(result).toBeNull()
  })

  it('does not expose prepared content after no_ai_usage is enabled', async () => {
    await db
      .updateTable('object_ref')
      .set({ no_ai_usage: true, ai_enrichment_state: 'blocked_by_policy' })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRefId)
      .execute()

    const result = await new PreparedObjectReadService(db).lookupOne(
      tenantId,
      { objectRefId },
      { includeQuestions: true, includeItems: true, includeEvidence: true }
    )

    expect(result?.status.metadata_status).toBe('blocked_by_policy')
    expect(result?.answerability.safe_to_answer_from_metadata).toBe(false)
    expect(result?.metadata).toBeNull()
    expect(result?.projection).toBeNull()
    expect(result?.questions).toEqual([])
    expect(result?.items).toEqual([])
    expect(result?.evidence).toEqual([])
  })

  it('does not allow a projection payload status to mask a source-hash mismatch', async () => {
    await db
      .updateTable('prepared_object_metadata')
      .set({ source_hash: 'stale-source-hash' })
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .execute()

    const result = await new PreparedObjectReadService(db).lookupOne(
      tenantId,
      { objectRefId },
      { includeQuestions: true, includeItems: true, includeEvidence: true }
    )

    expect(result?.status.metadata_stale).toBe(true)
    expect(result?.status.metadata_status).toBe('stale')
    expect(result?.answerability.safe_to_answer_from_metadata).toBe(false)
    expect(result?.metadata).toBeNull()
    expect(result?.projection).toBeNull()
    expect(result?.questions).toEqual([])
    expect(result?.items).toEqual([])
    expect(result?.evidence).toEqual([])
  })

  it('serves the canonical agent runtime prepared object tool with metadata-only safety output', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: id(),
        toolName: 'known_item_lookup_one',
        payload: {
          selector: { object_ref_id: objectRefId },
          include_questions: true,
          include_items: true,
          include_evidence: true,
        },
      },
      db
    )

    const result = JSON.parse(raw)
    expect(result.source_policy).toMatchObject({
      raw_source_inspected: false,
      raw_bodies_included: false,
      prompt_1_executed: false,
      prompt_2_executed: false,
    })
    expect(result.prepared_object.safety).toMatchObject({
      safe_to_answer_from_metadata: false,
      detail_required: true,
      raw_source_required: true,
    })
    expect(result.prepared_object.recommended_next_tool_calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool: 'missing_tool',
          payload_preview: expect.objectContaining({ missing_tool: 'task_lookup_one' }),
        }),
      ])
    )
    expect(result.prepared_object.missing_tool_mappings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          missing_tool: 'task_lookup_one',
          object_type: 'task',
        }),
      ])
    )
    expect(result.prepared_object.safety.blocking_unknowns).toContain('raw_source_required')
  })
})

describe('prepared object tools under the acting user mailbox scope', () => {
  const mailboxTenantId = id()
  const ownerUserId = id()
  const otherUserId = id()
  const mailboxlessUserId = id()
  const ownMessageRefId = id()
  const foreignMessageRefId = id()
  const taskRefId = id()
  let scopeDb: Kysely<Database>
  let scopeAdminDb: Kysely<Database>
  let scopeTransaction: ControlledTransaction<Database>
  let ownMessageId: string
  let foreignMessageId: string

  async function insertRef(
    refId: string,
    objectType: string,
    objectId: string,
    owner: string | null,
    db: Kysely<Database> = scopeDb
  ) {
    await db
      .insertInto('object_ref')
      .values({
        id: refId,
        tenant_id: mailboxTenantId,
        object_type: objectType,
        object_id: objectId,
        source_kind: objectType === 'task' ? 'user_created' : 'provider_synced',
        owner_user_id: owner,
        source_hash: `hash-${refId}`,
        source_version: 1,
        visibility_scope: 'tenant',
        privacy_flags: jsonb({}),
        no_ai_usage: false,
        ai_enrichment_state: 'partial',
      } as any)
      .execute()
  }

  async function insertEdge(targetRefId: string) {
    await scopeDb
      .insertInto('object_relationship')
      .values({
        tenant_id: mailboxTenantId,
        source_object_ref_id: taskRefId,
        target_object_ref_id: targetRefId,
        relationship_type: 'linked_to',
        source_method: 'deterministic',
        confidence: 'high',
      } as any)
      .execute()
  }

  async function runTool(
    userId: string | null,
    toolName: string,
    payload: Record<string, unknown>
  ) {
    return JSON.parse(
      await executeCanonicalAgentTool(
        { tenantId: mailboxTenantId, agentId: id(), userId, toolName, payload } as any,
        scopeDb as any
      )
    )
  }

  beforeAll(async () => {
    scopeAdminDb = createTestDb()
    scopeTransaction = await scopeAdminDb.startTransaction().execute()
    scopeDb = scopeTransaction
    // Source invalidation triggers require a tenant-scoped transaction even for administrator
    // fixture writes. Keep every service/tool read on this same injected connection.
    await sql`SELECT set_config('app.tenant_id', ${mailboxTenantId}, true)`.execute(scopeDb)
    await ensureTenant(scopeDb, mailboxTenantId)
    const ownAccountId = await createIntegrationAccount(scopeDb, {
      tenantId: mailboxTenantId,
      userId: ownerUserId,
    })
    const otherAccountId = await createIntegrationAccount(scopeDb, {
      tenantId: mailboxTenantId,
      userId: otherUserId,
    })
    ownMessageId = await createEmailMessage(scopeDb, {
      tenantId: mailboxTenantId,
      userId: ownerUserId,
      accountId: ownAccountId,
    })
    foreignMessageId = await createEmailMessage(scopeDb, {
      tenantId: mailboxTenantId,
      userId: otherUserId,
      accountId: otherAccountId,
    })
    await insertRef(ownMessageRefId, 'email_message', ownMessageId, ownerUserId)
    await insertRef(foreignMessageRefId, 'email_message', foreignMessageId, otherUserId)
    await insertRef(taskRefId, 'task', id(), null)
    await insertEdge(ownMessageRefId)
    await insertEdge(foreignMessageRefId)
  })

  afterAll(async () => {
    try {
      // Rolling back fixtures avoids synthetic tenant cascades invoking admission-epoch writers
      // after their parent tenant has already been deleted.
      if (scopeTransaction && !scopeTransaction.isRolledBack) {
        await scopeTransaction.rollback().execute()
      }
    } finally {
      if (scopeAdminDb) await scopeAdminDb.destroy()
    }
  })

  it('reads the acting user own email object and answers another user email as NOT_FOUND', async () => {
    const own = await runTool(ownerUserId, 'known_item_lookup_one', {
      selector: { object_ref_id: ownMessageRefId },
    })
    expect(own.prepared_object.object_ref.id).toBe(ownMessageRefId)

    for (const selector of [
      { object_ref_id: foreignMessageRefId },
      { object_type: 'email_message', object_id: foreignMessageId },
    ]) {
      const foreign = await runTool(ownerUserId, 'item_facts_read', { selector })
      expect(foreign.error_code).toBe('NOT_FOUND')
    }
  })

  it('keeps exact mailbox reads equivalent across a thread grant, revocation and source loss', async () => {
    const trx = await scopeTransaction.savepoint('mailbox_point_read').execute()
    try {
      const threadId = id()
      const threadRefId = id()
      await sql`
        INSERT INTO public.email_thread (
          id, tenant_id, user_id, source_provider, source_account_id, source_object_id, last_message_at
        )
        SELECT ${threadId}::uuid, tenant_id, user_id, source_provider, source_account_id, ${threadId}::text, now()
        FROM public.email_message WHERE tenant_id = ${mailboxTenantId} AND id = ${foreignMessageId}
      `.execute(trx)
      await trx.updateTable('email_message').set({ thread_id: threadId })
        .where('tenant_id', '=', mailboxTenantId).where('id', '=', foreignMessageId).execute()
      await insertRef(threadRefId, 'email_thread', threadId, otherUserId, trx)

      const access = { tenantId: mailboxTenantId, mailboxOwnerUserId: ownerUserId, hasActiveMailbox: true }
      const refs = {
        tenantId: 'ref.tenant_id', objectType: 'ref.object_type', objectId: 'ref.object_id',
        objectRefId: 'ref.id', sourceProvider: 'ref.source_provider',
      }
      const read = (pointRead: boolean) => trx.selectFrom('object_ref as ref').select('ref.id')
        .where('ref.tenant_id', '=', mailboxTenantId)
        .where('ref.id', 'in', [ownMessageRefId, foreignMessageRefId, threadRefId])
        .where('ref.no_ai_usage', '=', false)
        .where(preparedObjectMailboxAccessPredicate(refs, access, undefined, { pointRead }))
        .orderBy('ref.id').execute()
      const expectVisible = async (...ids: string[]) => {
        const expected = ids.sort().map(refId => ({ id: refId }))
        expect(await read(false)).toEqual(expected)
        expect(await read(true)).toEqual(expected)
      }
      await expectVisible(ownMessageRefId)

      for (const userId of [ownerUserId, otherUserId]) {
        const email = `mailbox-point-read-${userId}@example.test`
        const metadata = jsonb({ tenant_id: mailboxTenantId })
        await sql`
          INSERT INTO auth.users (id, aud, role, email, raw_app_meta_data, raw_user_meta_data)
          VALUES (${userId}, 'authenticated', 'authenticated', ${email}, ${metadata}, ${metadata})
        `.execute(trx)
        await sql`INSERT INTO public.user_profiles (id, user_id, tenant_id, email)
          VALUES (${userId}, ${userId}, ${mailboxTenantId}, ${email})
          ON CONFLICT (user_id) DO NOTHING`.execute(trx)
      }
      await sql`INSERT INTO public.tenant_settings (tenant_id, key, value)
        VALUES (${mailboxTenantId}, ${MAILBOX_READ_GRANTS_SETTING_KEY},
          ${jsonb({ owners: { [otherUserId]: [ownerUserId] } })})`.execute(trx)
      await expectVisible(ownMessageRefId, foreignMessageRefId, threadRefId)

      await trx.updateTable('email_message').set({ thread_id: null })
        .where('tenant_id', '=', mailboxTenantId).where('id', '=', foreignMessageId).execute()
      await expectVisible(ownMessageRefId, foreignMessageRefId)

      await sql`DELETE FROM public.tenant_settings
        WHERE tenant_id = ${mailboxTenantId} AND key = ${MAILBOX_READ_GRANTS_SETTING_KEY}`.execute(trx)
      await expectVisible(ownMessageRefId)

      await trx.updateTable('object_ref').set({ no_ai_usage: true })
        .where('tenant_id', '=', mailboxTenantId).where('id', '=', ownMessageRefId).execute()
      await expectVisible()
    } finally {
      await trx.rollbackToSavepoint('mailbox_point_read').execute()
    }
  })

  it('pages authorized workbench objects past a newer foreign mailbox candidate', async () => {
    for (const [refId, updatedAt] of [
      [foreignMessageRefId, '2030-01-03T00:00:00.000Z'],
      [ownMessageRefId, '2030-01-02T00:00:00.000Z'],
      [taskRefId, '2030-01-01T00:00:00.000Z'],
    ]) {
      await scopeDb
        .updateTable('object_ref')
        .set({ updated_at: new Date(updatedAt!) })
        .where('tenant_id', '=', mailboxTenantId)
        .where('id', '=', refId!)
        .execute()
    }
    const service = new PreparedObjectReadService(scopeDb)
    const access = {
      tenantId: mailboxTenantId,
      mailboxOwnerUserId: ownerUserId,
      hasActiveMailbox: true,
    }
    const first = await service.listWorkbenchObjects(mailboxTenantId, { limit: 1 }, access)
    expect(first.objects.map((row) => row.object_ref_id)).toEqual([ownMessageRefId])
    expect(first.paging.has_more).toBe(true)
    const second = await service.listWorkbenchObjects(
      mailboxTenantId,
      { limit: 1, offset: 1 },
      access
    )
    expect(second.objects.map((row) => row.object_ref_id)).toEqual([taskRefId])
    expect(second.paging.has_more).toBe(false)
    const denied = await service.listWorkbenchObjects(
      mailboxTenantId,
      { query: foreignMessageRefId },
      access
    )
    expect(denied.objects).toEqual([])
    const otherTenant = await service.listWorkbenchObjects(
      otherTenantId,
      { query: ownMessageRefId },
      { ...access, tenantId: otherTenantId }
    )
    expect(otherTenant.objects).toEqual([])
  })

  it('stops reading an email object once the mail of its mailbox was removed', async () => {
    await scopeDb
      .updateTable('integration_account')
      .set({ status: 'revoked', capabilities: { mail_archive: {} } } as any)
      .where('tenant_id', '=', mailboxTenantId)
      .where('user_id', '=', ownerUserId)
      .execute()
    try {
      const revoked = await runTool(ownerUserId, 'known_item_lookup_one', {
        selector: { object_type: 'email_message', object_id: ownMessageId },
      })
      expect(revoked).toMatchObject({
        status: 'insufficient',
        insufficient_reason: 'no_active_mailbox',
      })
    } finally {
      await scopeDb
        .updateTable('integration_account')
        .set({ status: 'active', capabilities: {} } as any)
        .where('tenant_id', '=', mailboxTenantId)
        .where('user_id', '=', ownerUserId)
        .execute()
    }
  })

  it('refuses email objects without an acting user and keeps non-email objects readable', async () => {
    const refused = await runTool(null, 'known_item_lookup_one', {
      selector: { object_type: 'email_message', object_id: ownMessageId },
    })
    expect(refused.error_code).toBe('POLICY_DENIED')

    for (const userId of [null, mailboxlessUserId, ownerUserId]) {
      const task = await runTool(userId, 'known_item_lookup_one', {
        selector: { object_ref_id: taskRefId },
      })
      expect(task.prepared_object.object_ref.id).toBe(taskRefId)
    }
  })

  it('names only the acting user own email objects in a relationship graph', async () => {
    const graph = await runTool(ownerUserId, 'item_relationships_read', {
      selector: { object_ref_id: taskRefId },
    })
    const nodeIds = graph.relationship_graph.nodes.map((node: { id: string }) => node.id)
    expect(nodeIds).toContain(ownMessageRefId)
    expect(nodeIds).not.toContain(foreignMessageRefId)

    const noActor = await runTool(null, 'item_relationships_read', {
      selector: { object_ref_id: taskRefId },
    })
    expect(noActor.relationship_graph.edges).toEqual([])
  })
})
