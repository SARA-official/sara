import { readKnowledge } from '../db/repositories/knowledgeRead'
import { randomBytes, randomUUID } from 'node:crypto'

import pg from 'pg'

import { closeDatabase, getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_ID,
  ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_VERSION,
  ATOMIC_UNIT_CHAT_EXPLICIT_PROFILE_ID,
} from '../services/atomic-units/AtomicUnitChatPilotService'
import {
  CHAT_ATOMIC_UNIT_SEMANTIC_PROPOSAL_BATCH_SCHEMA,
  type ChatAtomicUnitSemanticProposalBatchV1,
} from '../services/chat/ChatAtomicUnitShadowHookService'
import { createChatAtomicUnitShadowHook } from '../services/chat/ChatAtomicUnitShadowRuntime'
import { ChatTurnLifecycleService } from '../services/chat/ChatTurnLifecycleService'
import { ToolBrokerRolloutService } from '../toolbroker/rollout/ToolBrokerRolloutService'

const SMOKE_SCHEMA = 'sara.atomic-units.au2-chat-smoke.v1' as const

function numeric(value: unknown): number {
  return Number(typeof value === 'string' ? value : (value ?? 0))
}

async function main(): Promise<void> {
  const adminConnectionString =
    process.env.SARA_MIGRATION_DATABASE_URL?.trim() || process.env.ADMIN_DATABASE_URL?.trim()
  if (!adminConnectionString) {
    throw new Error('An explicit admin database URL is required for the AU2 chat smoke.')
  }
  if (!process.env.DATABASE_URL?.trim()) {
    throw new Error('DATABASE_URL is required for the AU2 chat smoke.')
  }

  const adminPool = new pg.Pool({ connectionString: adminConnectionString, max: 1 })
  const tenantId = randomUUID()
  const agentId = randomUUID()
  const sessionId = randomUUID()
  const runId = randomUUID()
  const threadId = randomUUID()
  const userMessageId = randomUUID()
  const turnId = randomUUID()
  const cancelledRunId = randomUUID()
  const cancelledUserMessageId = randomUUID()
  const cancelledTurnId = randomUUID()
  const nonce = randomUUID()
  const priorWrappingKey = process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
  if (!priorWrappingKey?.trim()) {
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = randomBytes(32).toString('base64url')
  }

  let output: Record<string, unknown> | null = null
  let cleanupVerified = false

  try {
    const authUser = await adminPool.query<{ id: string }>(
      'SELECT id::text AS id FROM auth.users ORDER BY created_at LIMIT 1'
    )
    const userId = authUser.rows[0]?.id
    if (!userId) throw new Error('The AU2 chat smoke requires one existing auth user.')
    const now = new Date()

    await adminPool.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
      tenantId,
      `atomic-unit-au2-chat-${nonce.slice(0, 8)}`,
    ])
    await adminPool.query(
      `
        INSERT INTO public.agent (
          id, tenant_id, name, agent_key, display_name, role, capabilities,
          active_projects, status, created_by, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, 'communicator', '{}', '{}', 'active', 'system', $6, $6)
      `,
      [
        agentId,
        tenantId,
        'AU2 chat shadow smoke',
        `au2-chat-${nonce}`,
        'AU2 Chat Shadow Smoke',
        now,
      ]
    )
    await adminPool.query(
      `
        INSERT INTO public.chat_threads (
          id, tenant_id, owner_user_id, visibility, context_type, context_id,
          detected_entities, assigned_agent_id, agent_loop_version,
          last_agent_session_id, last_agent_run_id, last_processed_user_message_id,
          agent_status, agent_status_updated_at, current_mode, title, is_archived,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, 'private', 'none', NULL, '[]'::jsonb, $4, 'E',
          NULL, NULL, NULL, 'processing', $5, 'standard', $6, FALSE, $5, $5
        )
      `,
      [threadId, tenantId, userId, agentId, now, 'AU2 chat shadow smoke']
    )
    await adminPool.query(
      `
        INSERT INTO public.agent_session (
          id, tenant_id, session_type, source_entity_type, source_entity_id,
          agent_id, agent_loop_version, status, awaiting_input, lock_status,
          session_version, active_run_id, lock_acquired_at,
          cumulative_prompt_tokens, cumulative_completion_tokens,
          compaction_generation, consecutive_failures, created_at, updated_at
        ) VALUES (
          $1, $2, 'chat', 'chat_thread', $3, $4, 'E', 'active', FALSE,
          'processing', 1, NULL, $5, 0, 0, 0, 0, $5, $5
        )
      `,
      [sessionId, tenantId, threadId, agentId, now]
    )
    await adminPool.query(
      `
        INSERT INTO public.chat_messages (
          id, thread_id, role, content, reasoning_content, used_snippets, sources,
          agent_session_id, agent_session_run_id, chat_turn_id,
          ai_context_enabled, created_at
        ) VALUES ($1, $2, 'user', $3, NULL, '[]'::jsonb, '[]'::jsonb, $4, NULL, NULL, TRUE, $5)
      `,
      [userMessageId, threadId, 'Prepare the launch and keep the deadline.', sessionId, now]
    )
    await adminPool.query(
      `
        INSERT INTO public.agent_session_run (
          id, session_id, tenant_id, run_type, execution_mode, agent_loop_version,
          tool_scope_snapshot_json, cumulative_prompt_tokens, cumulative_completion_tokens,
          executed_action_count, chat_turn_id, started_at, created_at, updated_at
        ) VALUES ($1, $2, $3, 'chat', 'live', 'E', '{}'::jsonb, 0, 0, 0, NULL, $4, $4, $4)
      `,
      [runId, sessionId, tenantId, now]
    )
    await adminPool.query(
      `
        INSERT INTO public.chat_turn (
          id, tenant_id, thread_id, user_message_id, requested_by_user_id,
          agent_id, agent_loop_version, agent_session_id, active_run_id,
          queue_job_id, final_message_id, status, terminal_reason,
          cancel_requested_at, completed_at, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, 'E', $7, $8, $9, NULL,
          'running', NULL, NULL, NULL, $10, $10
        )
      `,
      [
        turnId,
        tenantId,
        threadId,
        userMessageId,
        userId,
        agentId,
        sessionId,
        runId,
        `au2:${nonce}`,
        now,
      ]
    )
    await adminPool.query(
      'UPDATE public.agent_session_run SET chat_turn_id = $1 WHERE tenant_id = $2 AND id = $3',
      [turnId, tenantId, runId]
    )
    await adminPool.query(
      'UPDATE public.agent_session SET active_run_id = $1 WHERE tenant_id = $2 AND id = $3',
      [runId, tenantId, sessionId]
    )
    await adminPool.query(
      `
        UPDATE public.chat_threads
        SET last_agent_session_id = $1, last_agent_run_id = $2
        WHERE tenant_id = $3 AND id = $4
      `,
      [sessionId, runId, tenantId, threadId]
    )

    output = await runWithDatabaseTenantContext(
      { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false },
      async () => {
        const db = getDatabase()
        const rollout = await new ToolBrokerRolloutService(db).requestDecision({
          tenantId,
          capabilityId: ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_ID,
          capabilityVersion: ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_VERSION,
          idempotencyKey: `au2-chat-smoke-rollout:${nonce}`,
          toStage: 'shadow',
          reason: 'Tenant-isolated AU2 chat shadow canary.',
          executionRole: 'fixture',
        })
        if (rollout.decision.decision !== 'applied') {
          throw new Error('AU2 chat smoke shadow rollout decision was not applied.')
        }

        const payload: ChatAtomicUnitSemanticProposalBatchV1 = {
          schema: CHAT_ATOMIC_UNIT_SEMANTIC_PROPOSAL_BATCH_SCHEMA,
          proposals: [
            {
              profile_id: ATOMIC_UNIT_CHAT_EXPLICIT_PROFILE_ID,
              category: 'goal',
              producer: {
                kind: 'model',
                key: 'chat.semantic.extractor',
                version: '1',
                model_provider: 'canary',
                model_name: 'no-provider-call',
                prompt_version: 'au2-chat-smoke.v1',
              },
              source: { kind: 'explicit_user_message', message_id: userMessageId },
              meaning: {
                label: { key: 'chat.current_goal', version: 1 },
                unit_type: 'state',
                value: { type: 'string', value: 'Prepare the launch.' },
                qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
              },
              proposed_support: 'supported',
              confidence: { kind: 'model_self_assessment', value: 0.9 },
              limitations: [],
            },
          ],
        }
        const lifecycle = new ChatTurnLifecycleService(db, createChatAtomicUnitShadowHook(db))
        const created = await lifecycle.finalizeAssistantReply({
          tenantId,
          turnId,
          sessionId,
          runId,
          content: 'The launch plan is ready.',
          atomicUnitShadowPayload: payload,
        })
        const retried = await lifecycle.finalizeAssistantReply({
          tenantId,
          turnId,
          sessionId,
          runId,
          content: 'This retry must not create another candidate.',
          atomicUnitShadowPayload: payload,
        })

        await db
          .insertInto('chat_messages')
          .values({
            id: cancelledUserMessageId,
            thread_id: threadId,
            role: 'user',
            content: 'This cancelled turn must remain inert.',
            reasoning_content: null,
            used_snippets: [],
            sources: [],
            agent_session_id: sessionId,
            agent_session_run_id: null,
            chat_turn_id: null,
            ai_context_enabled: true,
            ai_context_toggled_at: null,
            ai_context_toggled_by: null,
            created_at: new Date(),
          })
          .execute()
        await db
          .insertInto('agent_session_run')
          .values({
            id: cancelledRunId,
            session_id: sessionId,
            tenant_id: tenantId,
            run_type: 'chat',
            execution_mode: 'live',
            agent_loop_version: 'E',
            decision_state_before: null,
            decision_state_after: null,
            stop_reason: 'cancelled',
            prompt_hash: null,
            policy_id: null,
            model_id: null,
            tool_scope_hash: null,
            tool_scope_snapshot_json: {},
            action_log_id: null,
            cumulative_prompt_tokens: 0,
            cumulative_completion_tokens: 0,
            executed_action_count: 0,
            error_json: null,
            chat_turn_id: null,
            started_at: new Date(),
            finished_at: new Date(),
            created_at: new Date(),
            updated_at: new Date(),
          })
          .execute()
        await db
          .insertInto('chat_turn')
          .values({
            id: cancelledTurnId,
            tenant_id: tenantId,
            thread_id: threadId,
            user_message_id: cancelledUserMessageId,
            requested_by_user_id: userId,
            agent_id: agentId,
            agent_loop_version: 'E',
            agent_session_id: sessionId,
            active_run_id: null,
            queue_job_id: null,
            final_message_id: null,
            status: 'cancelled',
            terminal_reason: 'cancel_requested',
            cancel_requested_at: new Date(),
            completed_at: new Date(),
            created_at: new Date(),
            updated_at: new Date(),
          })
          .execute()
        await db
          .updateTable('agent_session_run')
          .set({ chat_turn_id: cancelledTurnId, updated_at: new Date() })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', cancelledRunId)
          .execute()
        const cancelled = await lifecycle.finalizeAssistantReply({
          tenantId,
          turnId: cancelledTurnId,
          sessionId,
          runId: cancelledRunId,
          content: 'This message must not be created.',
          atomicUnitShadowPayload: {
            ...payload,
            proposals: [
              {
                ...payload.proposals[0],
                source: {
                  kind: 'explicit_user_message',
                  message_id: cancelledUserMessageId,
                },
              },
            ],
          },
        })

        const [candidateCount, unitCount, refs, candidates, cancelledMessageCount, shadowEvents] =
          await Promise.all([
            db
              .selectFrom('atomic_unit_candidate')
              .select(({ fn }) => fn.countAll<string>().as('count'))
              .where('tenant_id', '=', tenantId)
              .executeTakeFirstOrThrow(),
            readKnowledge('unit').select(db)
              .select(({ fn }) => fn.countAll<string>().as('count'))
              .where('tenant_id', '=', tenantId)
              .executeTakeFirstOrThrow(),
            db
              .selectFrom('object_ref')
              .select(['id', 'object_type', 'object_id'])
              .where('tenant_id', '=', tenantId)
              .orderBy('object_type', 'asc')
              .execute(),
            db
              .selectFrom('atomic_unit_candidate')
              .select(['id', 'origin_run_id', 'origin_turn_id', 'terminal_artifact_object_ref_id'])
              .where('tenant_id', '=', tenantId)
              .execute(),
            db
              .selectFrom('chat_messages')
              .select(({ fn }) => fn.countAll<string>().as('count'))
              .where('thread_id', '=', threadId)
              .where('chat_turn_id', '=', cancelledTurnId)
              .executeTakeFirstOrThrow(),
            db
              .selectFrom('agent_session_event')
              .select(['event_type', 'event_payload'])
              .where('tenant_id', '=', tenantId)
              .where('session_id', '=', sessionId)
              .where('event_type', '=', 'chat.atomic_unit_shadow.outcome')
              .execute(),
          ])
        const expectedRefs = new Set([
          `chat_message:${userMessageId}`,
          `chat_run:${runId}`,
          `chat_thread:${threadId}`,
          `chat_turn:${turnId}`,
        ])
        const actualRefs = new Set(refs.map((ref) => `${ref.object_type}:${ref.object_id}`))
        const terminalTurnRefId = refs.find(
          (ref) => ref.object_type === 'chat_turn' && ref.object_id === turnId
        )?.id
        const passed =
          created.kind === 'created' &&
          retried.kind === 'already_finalized' &&
          cancelled.kind === 'cancelled' &&
          numeric(candidateCount.count) === 1 &&
          numeric(unitCount.count) === 0 &&
          numeric(cancelledMessageCount.count) === 0 &&
          actualRefs.size === expectedRefs.size &&
          [...expectedRefs].every((ref) => actualRefs.has(ref)) &&
          candidates.length === 1 &&
          candidates[0]?.origin_run_id === runId &&
          candidates[0]?.origin_turn_id === turnId &&
          candidates[0]?.terminal_artifact_object_ref_id === terminalTurnRefId
        if (!passed) {
          throw new Error(
            `AU2 chat smoke invariants did not pass: ${JSON.stringify({
              created: created.kind,
              retried: retried.kind,
              cancelled: cancelled.kind,
              candidate_count: numeric(candidateCount.count),
              unit_count: numeric(unitCount.count),
              cancelled_message_count: numeric(cancelledMessageCount.count),
              refs: [...actualRefs],
              candidate_origins: candidates,
              shadow_events: shadowEvents,
            })}`
          )
        }

        return {
          schema: SMOKE_SCHEMA,
          passed: true,
          rollout_stage: rollout.decision.to_stage,
          created_kind: created.kind,
          retry_kind: retried.kind,
          cancelled_kind: cancelled.kind,
          selected_object_ref_count: actualRefs.size,
          candidate_count: numeric(candidateCount.count),
          canonical_unit_count: numeric(unitCount.count),
          cancelled_message_count: numeric(cancelledMessageCount.count),
          model_calls: 0,
          provider_calls: 0,
          consumer_reads_enabled: false,
        }
      }
    )
  } finally {
    await closeDatabase().catch(() => undefined)
    await adminPool
      .query('DELETE FROM public.tenant WHERE id = $1', [tenantId])
      .catch(() => undefined)
    const residual = await adminPool
      .query<{
        tenant_count: string
        object_ref_count: string
        candidate_count: string
        unit_count: string
        turn_count: string
      }>(
        `
          SELECT
            (SELECT count(*)::text FROM public.tenant WHERE id = $1) AS tenant_count,
            (SELECT count(*)::text FROM public.object_ref WHERE tenant_id = $1) AS object_ref_count,
            (SELECT count(*)::text FROM public.atomic_unit_candidate WHERE tenant_id = $1) AS candidate_count,
            (SELECT count(*)::text FROM ${readKnowledge('unit').qualified} WHERE tenant_id = $1) AS unit_count,
            (SELECT count(*)::text FROM public.chat_turn WHERE tenant_id = $1) AS turn_count
        `,
        [tenantId]
      )
      .catch(() => null)
    cleanupVerified = Boolean(
      residual?.rows[0] && Object.values(residual.rows[0]).every((value) => numeric(value) === 0)
    )
    await adminPool.end().catch(() => undefined)
    if (priorWrappingKey === undefined) delete process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
    else process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = priorWrappingKey
  }

  if (!output) throw new Error('AU2 chat smoke completed without an output.')
  if (!cleanupVerified) throw new Error('AU2 chat smoke tenant cleanup could not be verified.')
  output.cleanup_verified = true
  process.stdout.write(`${JSON.stringify(output)}\n`)
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
