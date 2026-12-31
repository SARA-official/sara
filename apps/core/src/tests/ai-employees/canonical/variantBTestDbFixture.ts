import { randomBytes, randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../../config/database'
import { PreparedObjectMetadataService } from '../../../services/prepared-metadata/PreparedObjectMetadataService'
import { getAtomicContextProfileContract } from '../../../services/atomic-units/AtomicContextProfileContract'
import { TENANT_WORKSPACE_KEY } from '../../../services/atomic-units/AtomicUnitStoreDomain'
import {
  bytes,
  emptyJsonObject,
  insertAtomicUnitAssessment,
  jsonText,
} from '../../../services/atomic-units/__tests__/atomicObjectContextIntegrationFixtures'
import { ensureTenant } from '../../heartbeat/test-fixtures'

/**
 * Test-only Schema V1 fixture for the two Variant B database seams.
 *
 * Every row is synthetic and lives only in the isolated test database created by `pnpm test-db`.
 * No Demo/Owner data, credentials or provider calls are used.
 */
export type VariantBRuleVariant = 'visible' | 's83' | 'noai' | 'deleted' | 'trash' | 'source'

export interface VariantBRuleSpec {
  variant: VariantBRuleVariant
  marker: string
}

export interface SeededVariantBRule {
  variant: VariantBRuleVariant
  marker: string
  unitId: string
  sourceObjectRefId: string
}

export interface VariantBChatFixture {
  tenantId: string
  userId: string
  agentId: string
  threadId: string
  sessionId: string
  runId: string
  turnId: string
  messageId: string
  question: string
  contextMode: 'legacy' | 'package_dynamic' | 'package_top10'
  rules: SeededVariantBRule[]
}

export interface VariantBChatFixtureOptions {
  contextMode?: VariantBChatFixture['contextMode']
  /** Default true. A false value reproduces the missing capability-rollout guard. */
  includeRolloutDecision?: boolean
  rules?: readonly VariantBRuleSpec[]
}

function authEmail(userId: string): string {
  return `variant-b-${userId.slice(0, 8)}@example.test`
}

async function seedRule(
  trx: Transaction<Database>,
  fixture: Pick<VariantBChatFixture, 'tenantId' | 'userId' | 'question'>,
  userSubjectRefId: string,
  spec: VariantBRuleSpec,
  index: number,
): Promise<SeededVariantBRule> {
  const now = new Date()
  const observedAt = new Date(now.getTime() - 60_000 - index * 1_000)
  const refs = new PreparedObjectMetadataService(trx as unknown as Kysely<Database>)
  const source = await refs.registerObjectRef({
    tenantId: fixture.tenantId,
    objectType: 'document',
    objectId: randomUUID(),
    sourceKind: 'user_created',
    ownerUserId: fixture.userId,
    creatorUserId: fixture.userId,
    sourcePayload: { fixture: 'variant-b-rule-source', marker: spec.marker, variant: spec.variant },
    noAiUsage: spec.variant === 'noai',
  })
  if (spec.variant === 'deleted') {
    await sql`UPDATE public.object_ref SET deleted_at = ${now} WHERE tenant_id = ${fixture.tenantId}::uuid AND id = ${source.id}::uuid`
      .execute(trx)
  }
  // The "source" variant keeps a visible source row but stores a mismatched source hash on the
  // immutable lineage row, which is the canonical source-policy barrier (stale source version).
  const sourceHash = spec.variant === 'source'
    ? randomBytes(32)
    : Buffer.from(source.source_hash, 'hex')

  const unitId = randomUUID()
  await trx
    .insertInto('atomic_unit')
    .values({
      id: unitId,
      tenant_id: fixture.tenantId,
      workspace_key: TENANT_WORKSPACE_KEY,
      subject_object_ref_id: userSubjectRefId,
      primary_scope_object_ref_id: userSubjectRefId,
      unit_type: 'constraint',
      label_key: 'chat.stable_constraint',
      label_schema_version: 1,
      value_type: 'string',
      value_json: jsonText({ type: 'string', value: spec.marker }) as never,
      qualifier_schema_version: 1,
      qualifiers_json: emptyJsonObject as never,
      observed_at: observedAt,
      semantic_fingerprint: bytes(),
      canonical_meaning_hash: bytes(),
      fingerprint_contract_version: 1,
      creation_origin_kind: 'candidate',
      creation_origin_ref: randomUUID(),
      creation_operation_id: randomUUID(),
      sensitivity: 'internal',
      retention_class: 'tenant_memory',
    } as never)
    .execute()
  const assessmentId = await insertAtomicUnitAssessment(
    trx as unknown as Kysely<Database>,
    { tenantId: fixture.tenantId, unitId },
  )
  await trx
    .insertInto('atomic_unit_derivation_source')
    .values({
      tenant_id: fixture.tenantId,
      workspace_key: TENANT_WORKSPACE_KEY,
      unit_id: unitId,
      source_object_ref_id: source.id,
      source_version: String(source.source_version),
      source_hash: sourceHash,
      canonical_address_hash: bytes(),
      consumption_role: 'origin',
      observed_at: observedAt,
      policy_snapshot_json: jsonText({ no_ai_usage: spec.variant === 'noai' }) as never,
      sensitivity: 'internal',
      origin_operation_id: randomUUID(),
    } as never)
    .execute()
  await trx
    .insertInto('atomic_unit_evidence')
    .values({
      tenant_id: fixture.tenantId,
      workspace_key: TENANT_WORKSPACE_KEY,
      unit_id: unitId,
      evidence_object_ref_id: source.id,
      source_version: String(source.source_version),
      source_hash: sourceHash,
      canonical_address_hash: bytes(),
      locator_type: 'whole_object',
      locator_json: emptyJsonObject as never,
      evidence_role: 'supporting',
      visibility_scope: 'tenant',
      sensitivity: 'internal',
      trust_tier: 'source_explicit',
      observed_at: observedAt,
      policy_snapshot_json: jsonText({ no_ai_usage: spec.variant === 'noai' }) as never,
      origin_operation_id: randomUUID(),
    } as never)
    .execute()
  await trx
    .insertInto('atomic_unit_transition')
    .values({
      tenant_id: fixture.tenantId,
      workspace_key: TENANT_WORKSPACE_KEY,
      unit_id: unitId,
      unit_sequence: 1,
      next_state: 'inactive',
      transition_type: 'created',
      reason_code: 'VARIANT_B_DB_FIXTURE',
      actor_type: 'system',
      transition_operation_id: randomUUID(),
      effective_at: observedAt,
    } as never)
    .execute()
  const headKey = bytes()
  const operationId = randomUUID()
  await trx
    .insertInto('atomic_unit_transition')
    .values({
      tenant_id: fixture.tenantId,
      workspace_key: TENANT_WORKSPACE_KEY,
      unit_id: unitId,
      unit_sequence: 2,
      previous_state: 'inactive',
      next_state: 'active',
      transition_type: 'head_activated',
      reason_code: 'VARIANT_B_DB_FIXTURE',
      actor_type: 'system',
      transition_operation_id: operationId,
      affected_head_key: headKey,
      expected_head_version: 0,
      resulting_head_version: 1,
      new_head_unit_id: unitId,
      new_head_assessment_id: assessmentId,
      new_head_exposure_state: 'active',
      effective_at: observedAt,
    } as never)
    .execute()
  await trx
    .insertInto('atomic_unit_head')
    .values({
      tenant_id: fixture.tenantId,
      workspace_key: TENANT_WORKSPACE_KEY,
      subject_object_ref_id: userSubjectRefId,
      primary_scope_object_ref_id: userSubjectRefId,
      label_key: 'chat.stable_constraint',
      label_semantic_major_version: 1,
      cardinality_key: unitId,
      head_key_hash: headKey,
      current_unit_id: unitId,
      current_assessment_id: assessmentId,
      contradiction_group_id: null,
      exposure_state: 'active',
      head_version: 1,
      winning_operation_id: operationId,
    } as never)
    .execute()

  if (spec.variant === 's83') {
    await sql`INSERT INTO public.atomic_unit_sara_hidden_v1 (tenant_id, workspace_key, unit_id, reason)
      VALUES (${fixture.tenantId}::uuid, ${TENANT_WORKSPACE_KEY}::uuid, ${unitId}::uuid,
        'variant-b isolated S83 fixture')`.execute(trx)
  }
  if (spec.variant === 'trash') {
    await trx
      .insertInto('atomic_unit_trash')
      .values({
        tenant_id: fixture.tenantId,
        workspace_key: TENANT_WORKSPACE_KEY,
        unit_id: unitId,
        deleted_at: now,
        deleted_by: fixture.userId,
        purge_at: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1_000),
        operation_id: randomUUID(),
        heads_json: jsonText([]) as never,
        lifecycle_changed: true,
      } as never)
      .execute()
  }
  return { variant: spec.variant, marker: spec.marker, unitId, sourceObjectRefId: source.id }
}

export async function seedVariantBChatFixture(
  admin: Kysely<Database>,
  options: VariantBChatFixtureOptions = {},
): Promise<VariantBChatFixture> {
  const tenantId = randomUUID()
  const userId = randomUUID()
  const agentId = randomUUID()
  const threadId = randomUUID()
  const sessionId = randomUUID()
  const runId = randomUUID()
  const turnId = randomUUID()
  const messageId = randomUUID()
  const now = new Date()
  const question = 'Welche synthetische Variante-B-Regel gilt fuer diesen Fixture-Turn?'
  const contextMode = options.contextMode ?? 'legacy'

  await ensureTenant(admin, tenantId)
  const rules = await admin.transaction().execute(async trx => {
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`
      .execute(trx)
    const email = authEmail(userId)
    await sql`INSERT INTO auth.users (id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES (${userId},'authenticated','authenticated',${email},'',${JSON.stringify({ tenant_id: tenantId })}::jsonb,
        ${JSON.stringify({ tenant_id: tenantId, full_name: 'Variant B synthetic fixture' })}::jsonb,NOW(),NOW())`
      .execute(trx)
    await trx.insertInto('user_profiles').values({
      id: userId, user_id: userId, tenant_id: tenantId, email, full_name: 'Variant B synthetic fixture',
      role: 'user', display_name: 'Variant B synthetic fixture',
    } as never).execute()
    await trx.insertInto('user_roles').values({
      id: randomUUID(), user_id: userId, tenant_id: tenantId, role: 'user',
    } as never).execute()
    await trx.insertInto('agent').values({
      id: agentId, tenant_id: tenantId, name: 'variant-b-fixture', agent_key: `variant-b-fixture-${agentId}`,
      display_name: 'Variant B fixture', role: 'communicator', status: 'active',
      created_at: now, updated_at: now,
    } as never).execute()
    await trx.insertInto('chat_threads').values({
      id: threadId, tenant_id: tenantId, context_type: 'none', context_id: null, detected_entities: [],
      hat_id: null, current_mode: 'standard', title: 'Variant B synthetic fixture', is_archived: false,
      assigned_agent_id: agentId, agent_loop_version: 'canonical', last_agent_session_id: null,
      last_agent_run_id: null, last_processed_user_message_id: null, agent_status: 'processing',
      agent_status_updated_at: now, owner_user_id: userId, visibility: 'private',
      created_at: now, updated_at: now,
    } as never).execute()
    await trx.insertInto('agent_session').values({
      id: sessionId, tenant_id: tenantId, session_type: 'chat', source_entity_type: 'chat_thread',
      source_entity_id: threadId, agent_id: agentId, agent_loop_version: 'canonical', policy_id: null,
      model_id: null, status: 'active', decision_state: 'waiting_for_ai', awaiting_input: false,
      last_prompt_hash: null, last_action_log_id: null, next_recheck_at: null, lock_status: 'processing',
      session_version: 1, active_run_id: null, lock_acquired_at: now,
      lock_expires_at: new Date(now.getTime() + 60_000), last_task_snapshot_hash: null,
      last_task_snapshot_at: null, cumulative_prompt_tokens: 0, cumulative_completion_tokens: 0,
      compaction_generation: 0, last_compacted_at: null, failure_fingerprint: null,
      consecutive_failures: 0, last_forced_yield_reason: null, active_tool_scope_hash: null,
      focus_subtask_id: null, focus_subtask_title: null, created_at: now, updated_at: now,
    } as never).execute()
    await trx.insertInto('agent_session_run').values({
      id: runId, session_id: sessionId, tenant_id: tenantId, run_type: 'manual', execution_mode: 'native',
      agent_loop_version: 'canonical', decision_state_before: null, decision_state_after: 'waiting_for_ai',
      stop_reason: null, prompt_hash: null, policy_id: null, model_id: null, tool_scope_hash: null,
      tool_scope_snapshot_json: {}, action_log_id: null, cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0, executed_action_count: 0, error_json: null, chat_turn_id: null,
      lease_owner: null, lease_expires_at: null, lease_generation: 0, started_at: now, finished_at: null,
      created_at: now, updated_at: now,
    } as never).execute()
    await trx.updateTable('agent_session').set({ active_run_id: runId })
      .where('tenant_id', '=', tenantId).where('id', '=', sessionId).execute()
    await trx.updateTable('chat_threads').set({ last_agent_session_id: sessionId, last_agent_run_id: runId })
      .where('tenant_id', '=', tenantId).where('id', '=', threadId).execute()
    await trx.insertInto('chat_messages').values({
      id: messageId, thread_id: threadId, role: 'user', content: question, reasoning_content: null,
      used_snippets: [], sources: [], agent_session_id: sessionId, agent_session_run_id: runId,
      chat_turn_id: null, ai_context_enabled: true, message_params: { sender: { class: 'owner' } },
      created_at: now,
    } as never).execute()
    await trx.insertInto('chat_turn').values({
      id: turnId, tenant_id: tenantId, thread_id: threadId, user_message_id: messageId,
      requested_by_user_id: userId, agent_id: agentId, agent_loop_version: 'canonical',
      agent_session_id: sessionId, active_run_id: runId, queue_job_id: null, final_message_id: null,
      status: 'running', terminal_reason: null, cancel_requested_at: null, completed_at: null,
      created_at: now, updated_at: now,
    } as never).execute()
    await trx.insertInto('tenant_settings').values({
      id: randomUUID(), tenant_id: tenantId, key: 'chat.context_mode',
      value: { mode: contextMode }, created_by: userId, updated_by: userId,
      created_at: now, updated_at: now,
    } as never).execute()
    // Pin the owner prompt to the source turn so the loader uses the stored pin instead of
    // reading the active system prompt through the external Supabase service client.
    await trx.insertInto('agent_session_context_block').values({
      id: randomUUID(), tenant_id: tenantId, session_id: sessionId,
      block_type: 'chat_owner_prompt', generation: 0,
      content: '[Variant B synthetic owner prompt pin; metadata only]',
      metadata: {
        schema: 'sara.chat-owner-prompt.v1',
        thread_id: threadId,
        turn_id: turnId,
        actor_user_id: userId,
        source_message_id: messageId,
        owner_prefix: '',
      },
      created_at: now,
    } as never).execute()

    if (options.includeRolloutDecision !== false) {
      const profile = getAtomicContextProfileContract('current')
      const rolloutEvidence = {
        schema: 'sara.toolbroker.rollout-decision-evidence.v1',
        transition: {
          operator_activation_opt_in: true,
          operator_activation_allowed: true,
          operator_activation_scorecard_required: false,
          target_scorecard_required: false,
          legal_transition: true,
          operator_activation_target_stage: 'default',
        },
      }
      await sql`INSERT INTO public.tool_broker_capability_rollout_decision
        (tenant_id, capability_id, capability_version, idempotency_key, to_stage, decision, reason,
         evidence_json, decision_hash)
        VALUES (${tenantId}::uuid, ${profile.rolloutCapabilityId}, ${profile.rolloutCapabilityVersion},
          ${randomUUID()}, 'default', 'applied', 'Variant B isolated memory fixture',
          ${JSON.stringify(rolloutEvidence)}::jsonb, ${'d'.repeat(64)})`.execute(trx)
    }

    const refs = new PreparedObjectMetadataService(trx as unknown as Kysely<Database>)
    const userSubject = await refs.registerObjectRef({
      tenantId, objectType: 'user', objectId: userId, sourceKind: 'user_created',
      ownerUserId: userId, creatorUserId: userId, sourcePayload: { fixture: 'variant-b user subject' },
    })
    await refs.registerObjectRef({
      tenantId, objectType: 'chat_thread', objectId: threadId, sourceKind: 'user_created',
      ownerUserId: userId, creatorUserId: userId, sourcePayload: { fixture: 'variant-b thread subject' },
    })
    const seededRules: SeededVariantBRule[] = []
    for (const [index, spec] of (options.rules ?? []).entries()) {
      seededRules.push(await seedRule(trx, { tenantId, userId, question }, userSubject.id, spec, index))
    }
    return seededRules
  })

  return {
    tenantId, userId, agentId, threadId, sessionId, runId, turnId, messageId, question,
    contextMode, rules,
  }
}
