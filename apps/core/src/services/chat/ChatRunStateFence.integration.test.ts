import { randomUUID } from 'node:crypto'

import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { pinSourceTurnOwnerPrompt } from '../../ai-employees/canonical/sharedVoice'
import { executeCanonicalAgentTool } from '../../ai-employees/canonical/tools/executor'
import { computeCanonicalCoreEngineIdempotencyKey } from '../../ai-employees/canonical/tools/executor/shared'
import { chatMessageCreateExecutionSchema } from '../../ai-employees/canonical/tools/schemas'
import {
  ActionLogStepReconciler,
  beginStepRecord,
  hasExactAuthoritySettledStep,
  recoverInterruptedAgentRunSteps,
  settleStepRecord,
} from '../../ai-employees/canonical/runtime/stepRecovery'
import {
  CANONICAL_CHAT_FINALIZER_SEED_KEY,
  CANONICAL_CHAT_FINALIZER_SEED_SCHEMA,
} from '../../coreengine/journal/writeActionLog'
import {
  CORE_ENGINE_SCHEMA_HASH,
  CORE_ENGINE_SCHEMA_VERSION,
} from '../../coreengine/schemaMetadata'
import { RunLeaseLostError, RunLeaseService } from '../../ai-employees/canonical/runtime/RunLeaseService'
import { ChatTurnLifecycleService } from './ChatTurnLifecycleService'
import { resetAgentRuntimeDurabilityReadyCache } from '../../ai-employees/canonical/runtime/schemaReadiness'
import { createDirectChatReplyPersistence } from '../../ai-employees/canonical/runtime/tool-execution/directChatReplyPersistence'
import { enforceRegisteredCanonicalAgentToolResultBudget } from '../../ai-employees/canonical/runtime/toolResultBudget'
import { commitAnswer, saveAnswer } from '../../ai-employees/canonical/session/delivery'
import { AnswerNeedsRound } from '../../ai-employees/canonical/session/replacedEntries'
import { createChatReplyFinalization } from '../../ai-employees/canonical/sources/chat/replyFinalization'
import { getDatabase, type Database } from '../../config/database'
import { coreEngine } from '../../coreengine/coreEngine'
import type { CanonicalChatRunCommitAuthority } from '../../coreengine/types'
import { createTenantContextTestDb, createTestDb } from '../../tests/heartbeat/test-fixtures'
import { AiEmployeeChatRunRecoveryService } from '../AiEmployeeChatRunRecoveryService'
import { chatService } from '../ChatService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { PreparedEmbeddingService } from '../prepared-work/PreparedEmbeddingService'
import { ChatReadGatewayService } from '../retrieval/ChatReadGatewayService'
import { chatTurnLifecycleService } from './ChatTurnLifecycleService'
import { updateAgentSessionForCurrentRun, updateChatThreadForCurrentRun } from './ChatRunStateFence'

const db = createTestDb()
const atomicDb = createTestDb()
const runtimeDb = createTenantContextTestDb()
const tenantId = randomUUID()
const agentId = randomUUID()
const sessionId = randomUUID()
const threadId = randomUUID()
const oldRunId = randomUUID()
const currentRunId = randomUUID()
const atomicFixtureTenantIds: string[] = []

interface AtomicReplyFixture {
  tenantId: string
  userId: string
  hatId: string
  agentId: string
  threadId: string
  userMessageId: string
  turnId: string
  sessionId: string
  runId: string
  leaseOwner: string
  leaseGeneration: number
}

async function seedAtomicReplyFixture(
  options: { leaseDurationMs?: number; leaseExpiryExtraMicroseconds?: number } = {}
): Promise<AtomicReplyFixture> {
  const user = await sql<{ id: string }>`SELECT id FROM auth.users ORDER BY created_at LIMIT 1`
    .execute(atomicDb)
    .then((result) => result.rows[0])
  if (!user) throw new Error('The atomic Chat reply test requires one existing auth user.')

  const fixture: AtomicReplyFixture = {
    tenantId: randomUUID(),
    userId: user.id,
    hatId: randomUUID(),
    agentId: randomUUID(),
    threadId: randomUUID(),
    userMessageId: randomUUID(),
    turnId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
    leaseOwner: `ar01-finalizer-${randomUUID()}`,
    leaseGeneration: 1,
  }
  const now = new Date()

  await atomicDb
    .insertInto('tenant')
    .values({ id: fixture.tenantId, name: `ar01-final-${fixture.tenantId.slice(0, 8)}` })
    .execute()
  atomicFixtureTenantIds.push(fixture.tenantId)
  // The runtime finalizer uses sara_app under this user context. Tenant visibility is
  // membership-derived, so grant the existing test auth user membership in
  // this fresh isolated tenant rather than relying on a platform/admin bypass.
  await sql`
    INSERT INTO public.user_roles (id, user_id, tenant_id, role, assigned_by, assigned_at)
    VALUES (${randomUUID()}, ${fixture.userId}, ${fixture.tenantId}, 'user', NULL, ${now})
  `.execute(atomicDb)
  await atomicDb
    .insertInto('hats')
    .values({
      id: fixture.hatId,
      tenant_id: fixture.tenantId,
      name: 'AR01 finalizer test hat',
      description: 'Disposable Schema V1 fixture for atomic Chat reply persistence.',
      links: {},
      icon: 'test',
      color: '#005f5b',
      sort_order: 1,
      prompt_fragment: null,
      is_default: false,
      is_system: false,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await atomicDb
    .insertInto('agent')
    .values({
      id: fixture.agentId,
      tenant_id: fixture.tenantId,
      name: 'AR01 finalizer canary',
      agent_key: `ar01-final-${fixture.agentId}`,
      display_name: 'AR01 finalizer canary',
      role: 'communicator',
      capabilities: [],
      active_projects: [],
      status: 'active',
      created_by: 'system',
      hat_id: fixture.hatId,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await atomicDb
    .insertInto('chat_threads')
    .values({
      id: fixture.threadId,
      tenant_id: fixture.tenantId,
      owner_user_id: fixture.userId,
      visibility: 'private',
      context_type: 'none',
      context_id: null,
      detected_entities: [],
      hat_id: fixture.hatId,
      assigned_agent_id: fixture.agentId,
      agent_loop_version: 'canonical',
      last_agent_session_id: null,
      last_agent_run_id: null,
      last_processed_user_message_id: null,
      agent_status: 'processing',
      agent_status_updated_at: now,
      current_mode: 'standard',
      title: 'AR01 atomic Chat reply test',
      is_archived: false,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await atomicDb
    .insertInto('chat_messages')
    .values({
      id: fixture.userMessageId,
      thread_id: fixture.threadId,
      role: 'user',
      content: 'Please complete this bounded test request.',
      reasoning_content: null,
      used_snippets: [],
      sources: [],
      created_at: now,
      agent_session_id: null,
      agent_session_run_id: null,
      chat_turn_id: null,
    } as never)
    .execute()
  await atomicDb
    .insertInto('agent_session')
    .values({
      id: fixture.sessionId,
      tenant_id: fixture.tenantId,
      session_type: 'chat',
      source_entity_type: 'chat_thread',
      source_entity_id: fixture.threadId,
      agent_id: fixture.agentId,
      agent_loop_version: 'canonical',
      policy_id: null,
      model_id: null,
      status: 'active',
      decision_state: null,
      awaiting_input: false,
      last_prompt_hash: null,
      last_action_log_id: null,
      next_recheck_at: null,
      lock_status: 'processing',
      session_version: 1,
      active_run_id: null,
      lock_acquired_at: now,
      lock_expires_at: null,
      last_task_snapshot_hash: null,
      last_task_snapshot_at: null,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      last_compacted_at: null,
      failure_fingerprint: null,
      consecutive_failures: 0,
      last_forced_yield_reason: null,
      active_tool_scope_hash: null,
      focus_subtask_id: null,
      focus_subtask_title: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await atomicDb
    .insertInto('agent_session_run')
    .values({
      id: fixture.runId,
      session_id: fixture.sessionId,
      tenant_id: fixture.tenantId,
      run_type: 'chat',
      execution_mode: 'live',
      agent_loop_version: 'canonical',
      decision_state_before: null,
      decision_state_after: null,
      stop_reason: null,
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
      started_at: now,
      finished_at: null,
      lease_owner: fixture.leaseOwner,
      lease_expires_at: new Date(now.getTime() + (options.leaseDurationMs ?? 60_000)),
      lease_generation: fixture.leaseGeneration,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await atomicDb
    .insertInto('chat_turn')
    .values({
      id: fixture.turnId,
      tenant_id: fixture.tenantId,
      thread_id: fixture.threadId,
      user_message_id: fixture.userMessageId,
      requested_by_user_id: fixture.userId,
      agent_id: fixture.agentId,
      agent_loop_version: 'canonical',
      agent_session_id: fixture.sessionId,
      active_run_id: fixture.runId,
      queue_job_id: null,
      final_message_id: null,
      status: 'running',
      terminal_reason: null,
      cancel_requested_at: null,
      completed_at: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await atomicDb
    .updateTable('agent_session_run')
    .set({ chat_turn_id: fixture.turnId })
    .where('tenant_id', '=', fixture.tenantId)
    .where('id', '=', fixture.runId)
    .execute()
  await atomicDb
    .updateTable('agent_session')
    .set({ active_run_id: fixture.runId })
    .where('tenant_id', '=', fixture.tenantId)
    .where('id', '=', fixture.sessionId)
    .execute()
  await atomicDb
    .updateTable('chat_threads')
    .set({
      last_agent_session_id: fixture.sessionId,
      last_agent_run_id: fixture.runId,
      last_processed_user_message_id: fixture.userMessageId,
    })
    .where('tenant_id', '=', fixture.tenantId)
    .where('id', '=', fixture.threadId)
    .execute()

  if (options.leaseExpiryExtraMicroseconds) {
    await sql`
      UPDATE public.agent_session_run
      SET lease_expires_at = lease_expires_at +
        (${options.leaseExpiryExtraMicroseconds} * interval '1 microsecond')
      WHERE tenant_id = ${fixture.tenantId}::uuid AND id = ${fixture.runId}::uuid
    `.execute(atomicDb)
  }

  return fixture
}

function replyPayload(fixture: AtomicReplyFixture, content: string): Record<string, unknown> {
  return {
    thread_id: fixture.threadId,
    content,
    reasoning_content: null,
    used_snippets: [],
    sources: [],
    reply_to_user_message_ids: [fixture.userMessageId],
    agent_session_id: fixture.sessionId,
    agent_session_run_id: fixture.runId,
    chat_turn_id: fixture.turnId,
  }
}

function withRuntimeTenant<T>(
  fixture: AtomicReplyFixture,
  operation: () => Promise<T>
): Promise<T> {
  return runWithDatabaseTenantContext(
    {
      tenantId: fixture.tenantId,
      userId: fixture.userId,
      tenantRole: 'user',
      isPlatformAdmin: false,
    },
    operation
  )
}

function withRuntimeWorkerTenant<T>(
  fixture: AtomicReplyFixture,
  operation: () => Promise<T>
): Promise<T> {
  return runWithDatabaseTenantContext(
    {
      tenantId: fixture.tenantId,
      userId: fixture.userId,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    },
    operation
  )
}

async function waitForRunLeaseToExpireNaturally(fixture: AtomicReplyFixture): Promise<void> {
  const run = await withRuntimeTenant(fixture, () =>
    runtimeDb
      .selectFrom('agent_session_run')
      .select([
        'lease_expires_at',
        sql<string>`lease_expires_at::text`.as('lease_expires_at_token'),
      ])
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.runId)
      .executeTakeFirstOrThrow()
  )
  if (!(run.lease_expires_at instanceof Date)) {
    throw new Error('The canonical Chat finalizer did not retain its original run lease expiry.')
  }
  if (!/\.\d{6}/.test(run.lease_expires_at_token)) {
    throw new Error('The recovery fixture did not retain microsecond lease-expiry precision.')
  }
  const delayMs = Math.max(0, run.lease_expires_at.getTime() - Date.now() + 100)
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
}

async function beginReplyStep(
  fixture: AtomicReplyFixture,
  payload: Record<string, unknown>,
  toolCallId: string,
  stepIndex = 1,
  toolKey = 'chat_message_create'
): Promise<string> {
  return withRuntimeTenant(fixture, () =>
    beginStepRecord(
      {
        db: runtimeDb,
        sessionId: fixture.sessionId,
        tenantId: fixture.tenantId,
        runId: fixture.runId,
        runLeaseOwner: fixture.leaseOwner,
        runLeaseGeneration: fixture.leaseGeneration,
        stepIndex,
        toolCallId,
        toolKey,
        inputJson: payload,
        normalizedInputJson: payload,
      },
      { startedAt: new Date() }
    )
  )
}

function replyAuthority(
  fixture: AtomicReplyFixture,
  stepId: string,
  toolCallId: string,
  providerTurnUsage?: { prompt_tokens?: number; completion_tokens?: number } | null,
  leaseOwner = fixture.leaseOwner,
  leaseGeneration = fixture.leaseGeneration
): CanonicalChatRunCommitAuthority {
  return {
    tenantId: fixture.tenantId,
    turnId: fixture.turnId,
    sessionId: fixture.sessionId,
    runId: fixture.runId,
    stepId,
    toolCallId,
    leaseOwner,
    leaseGeneration,
    providerTurnUsage: providerTurnUsage ?? null,
  }
}

async function assertRuntimeIdentity(fixture: AtomicReplyFixture): Promise<void> {
  const identity = await sql<{ current_user: string; tenant_id: string | null }>`
    SELECT current_user::text, app_current_tenant_id()::text AS tenant_id
  `.execute(getDatabase())
  expect(identity.rows[0]).toEqual({ current_user: 'sara_app', tenant_id: fixture.tenantId })
  const visibleTenant = await sql<{ id: string }>`
    SELECT id::text FROM public.tenant WHERE id = ${fixture.tenantId}::uuid
  `.execute(getDatabase())
  expect(visibleTenant.rows).toEqual([{ id: fixture.tenantId }])
}

function buildReplyRuntimeState(fixture: AtomicReplyFixture) {
  return {
    session: {
      id: fixture.sessionId,
      consecutive_failures: 0,
      compaction_generation: 0,
      last_compacted_at: null,
    },
    run: {
      id: fixture.runId,
      lease_owner: fixture.leaseOwner,
      lease_generation: fixture.leaseGeneration,
    },
    systemPrompt: 'AR01 finalizer integration fixture',
    toolCallsExecuted: 0,
    chatMessagesCreated: 0,
    attemptedToolNames: [] as string[],
    consecutiveNoopTurns: 0,
    successfulToolCallsExecuted: 0,
    successfulToolNames: [] as string[],
    verifiedFactsBundle: [] as Array<{ content: string; ref: string }>,
    context: { pending_user_message_ids: [fixture.userMessageId] },
  }
}

function buildPostCommitFinalization(
  fixture: AtomicReplyFixture,
  state: ReturnType<typeof buildReplyRuntimeState>
) {
  return createChatReplyFinalization({
    db: getDatabase(),
    tenantId: fixture.tenantId,
    sourceType: 'chat',
    sourceEntityId: fixture.threadId,
    chatTurnId: fixture.turnId,
    state,
    invokeHarnessHooks: async () => undefined,
    resultStatus: async (status) => ({
      sessionId: fixture.sessionId,
      runId: fixture.runId,
      versionId: 'canonical',
      status,
      actionLogId: null,
    }),
  })
}

async function finishPostCommitClosure(
  fixture: AtomicReplyFixture,
  state: ReturnType<typeof buildReplyRuntimeState>,
  usage: { prompt_tokens?: number; completion_tokens?: number } | null | undefined
): Promise<void> {
  const dispatch = vi
    .spyOn(chatTurnLifecycleService, 'dispatchNext')
    .mockResolvedValue(null as never)
  try {
    await withRuntimeTenant(fixture, async () => {
      await assertRuntimeIdentity(fixture)
      await buildPostCommitFinalization(fixture, state).completeChatRunAfterVisibleReply(usage)
    })
  } finally {
    dispatch.mockRestore()
  }
}

async function callCanonicalChatReply(
  fixture: AtomicReplyFixture,
  content: string,
  providerTurnUsage: { prompt_tokens?: number; completion_tokens?: number } | null,
  options: {
    leaseOwner?: string
    leaseGeneration?: number
    stepId?: string
    toolCallId?: string
    stepIndex?: number
  } = {}
): Promise<{ raw: string; payload: Record<string, unknown>; stepId: string; toolCallId: string }> {
  const payload = chatMessageCreateExecutionSchema.parse(replyPayload(fixture, content)) as Record<
    string,
    unknown
  >
  const toolCallId = options.toolCallId ?? `reply-${randomUUID()}`
  const stepId =
    options.stepId ??
    (await beginReplyStep(
      fixture,
      payload,
      toolCallId,
      options.stepIndex ?? 1,
      'chat_message_create'
    ))
  const raw = await withRuntimeTenant(fixture, async () => {
    await assertRuntimeIdentity(fixture)
    return executeCanonicalAgentTool(
      {
        tenantId: fixture.tenantId,
        agentId: fixture.agentId,
        userId: fixture.userId,
        toolName: 'chat_message_create',
        payload,
        runtime: {
          sessionId: fixture.sessionId,
          runId: fixture.runId,
          stepId,
          toolCallId,
          runLeaseOwner: options.leaseOwner ?? fixture.leaseOwner,
          runLeaseGeneration: options.leaseGeneration ?? fixture.leaseGeneration,
          chatThreadId: fixture.threadId,
          chatTurnId: fixture.turnId,
          providerTurnUsage,
        },
      },
      runtimeDb
    )
  })
  return { raw, payload, stepId, toolCallId }
}

async function seedManualActionLog(
  fixture: AtomicReplyFixture,
  payload: Record<string, unknown>
): Promise<{ id: string; idempotencyKey: string }> {
  const id = randomUUID()
  const idempotencyKey = computeCanonicalCoreEngineIdempotencyKey('chat_message_create', payload)
  if (!idempotencyKey) throw new Error('The canonical Chat reply payload did not produce a key.')
  const now = new Date()
  await atomicDb
    .insertInto('action_log')
    .values({
      id,
      tenant_id: fixture.tenantId,
      hat_id: fixture.hatId,
      agent_id: fixture.agentId,
      agent_loop_version: 'canonical',
      trace_id: randomUUID(),
      source: 'chat',
      actor_type: 'agent',
      actor_id: fixture.agentId,
      injection_hash: null,
      tool_schema_hash: null,
      idempotency_key: idempotencyKey,
      intent_json: { intent: 'chat.message.create', payload },
      plan_json: null,
      result_json: { status: 'success' },
      status: 'success',
      approval_state: 'none',
      approved_by: null,
      approved_at: null,
      approval_comment: null,
      error: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  return { id, idempotencyKey }
}

async function seedQueuedCanonicalChatActionLog(
  fixture: AtomicReplyFixture,
  payload: Record<string, unknown>,
  toolCallId: string
): Promise<{ id: string; idempotencyKey: string }> {
  const id = randomUUID()
  const idempotencyKey = computeCanonicalCoreEngineIdempotencyKey('chat_message_create', payload)
  if (!idempotencyKey) throw new Error('The canonical Chat reply payload did not produce a key.')
  const now = new Date()
  const seed = {
    schema: CANONICAL_CHAT_FINALIZER_SEED_SCHEMA,
    tenant_id: fixture.tenantId,
    turn_id: fixture.turnId,
    session_id: fixture.sessionId,
    run_id: fixture.runId,
    tool_call_id: toolCallId,
    agent_id: fixture.agentId,
    idempotency_key: idempotencyKey,
    gate: 'instant',
    schema_version: CORE_ENGINE_SCHEMA_VERSION,
    schema_hash: CORE_ENGINE_SCHEMA_HASH,
    intent: 'chat.message.create',
    actions: [{ type: 'chat.message.create', payload }],
    policy_reason: 'Test-only valid typed finalizer seed without a finalizer receipt.',
  }
  await atomicDb
    .insertInto('action_log')
    .values({
      id,
      tenant_id: fixture.tenantId,
      hat_id: fixture.hatId,
      agent_id: fixture.agentId,
      agent_loop_version: 'canonical',
      trace_id: randomUUID(),
      source: 'chat',
      actor_type: 'agent',
      actor_id: fixture.agentId,
      injection_hash: null,
      tool_schema_hash: null,
      idempotency_key: idempotencyKey,
      intent_json: { intent: 'chat.message.create', payload },
      plan_json: {
        actions: [{ type: 'chat.message.create', payload }],
        policy_reason: seed.policy_reason,
        [CANONICAL_CHAT_FINALIZER_SEED_KEY]: seed,
      },
      result_json: null,
      status: 'queued',
      approval_state: 'none',
      approved_by: null,
      approved_at: null,
      approval_comment: null,
      error: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  return { id, idempotencyKey }
}

async function loadAtomicReplyState(fixture: AtomicReplyFixture) {
  return withRuntimeTenant(fixture, async () => {
    const [turn, run, session, thread, steps, messages, deliveredEvents] = await Promise.all([
      runtimeDb
        .selectFrom('chat_turn')
        .select(['status', 'final_message_id', 'terminal_reason', 'active_run_id'])
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', fixture.turnId)
        .executeTakeFirstOrThrow(),
      runtimeDb
        .selectFrom('agent_session_run')
        .select([
          'finished_at',
          'stop_reason',
          'decision_state_after',
          'cumulative_prompt_tokens',
          'cumulative_completion_tokens',
          'executed_action_count',
        ])
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', fixture.runId)
        .executeTakeFirstOrThrow(),
      runtimeDb
        .selectFrom('agent_session')
        .select(['status', 'active_run_id', 'decision_state'])
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', fixture.sessionId)
        .executeTakeFirstOrThrow(),
      runtimeDb
        .selectFrom('chat_threads')
        .select(['agent_status', 'last_agent_run_id', 'last_processed_user_message_id'])
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', fixture.threadId)
        .executeTakeFirstOrThrow(),
      runtimeDb
        .selectFrom('agent_session_step')
        .select(['id', 'status', 'result_status', 'action_log_id', 'result_json'])
        .where('tenant_id', '=', fixture.tenantId)
        .where('run_id', '=', fixture.runId)
        .where('tool_key', '=', 'chat_message_create')
        .execute(),
      runtimeDb
        .selectFrom('chat_messages')
        .select(['id', 'content'])
        .where('chat_turn_id', '=', fixture.turnId)
        .where('role', '=', 'assistant')
        .execute(),
      runtimeDb
        .selectFrom('agent_session_pending_event')
        .select('id')
        .where('tenant_id', '=', fixture.tenantId)
        .where('session_id', '=', fixture.sessionId)
        .where('event_type', '=', 'chat.progress')
        .where(sql<boolean>`event_payload ->> 'tool_name' = 'chat_reply_delivered'`)
        .execute(),
    ])
    return { turn, run, session, thread, steps, messages, deliveredEvents }
  })
}

async function loadCanonicalJournalTailState(fixture: AtomicReplyFixture, actionLogId: string) {
  return withRuntimeTenant(fixture, async () => {
    const [action, timelineEvents, auditEvents] = await Promise.all([
      runtimeDb
        .selectFrom('action_log')
        .select(['status', 'result_json', 'plan_json', 'trace_id', 'hat_id'])
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', actionLogId)
        .executeTakeFirstOrThrow(),
      runtimeDb
        .selectFrom('timeline_event')
        .select('id')
        .where('tenant_id', '=', fixture.tenantId)
        .where('event_type', '=', 'coreengine.command.executed')
        .where(sql<boolean>`payload ->> 'action_log_id' = ${actionLogId}`)
        .execute(),
      runtimeDb
        .selectFrom('audit_activity')
        .select('entity_id')
        .where('tenant_id', '=', fixture.tenantId)
        .where('entity_type', '=', 'coreengine_command')
        .where('entity_id', '=', actionLogId)
        .where('source', '=', 'coreengine:chat')
        .where('action', '=', 'create')
        .execute(),
    ])
    return { action, timelineEvents, auditEvents }
  })
}

describe('ChatRunStateFence DB ownership', () => {
  beforeAll(async () => {
    const authUser = await sql<{ id: string }>`
      SELECT id FROM auth.users ORDER BY created_at LIMIT 1
    `
      .execute(db)
      .then((result) => result.rows[0])
    if (!authUser) throw new Error('The chat run fence test requires one existing auth user.')

    const now = new Date()
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `chat-run-fence-${tenantId.slice(0, 8)}` })
      .execute()
    await db
      .insertInto('agent')
      .values({
        id: agentId,
        tenant_id: tenantId,
        name: 'chat-run-fence-canary',
        agent_key: `chat-run-fence-${agentId}`,
        display_name: 'Chat Run Fence Canary',
        role: 'communicator',
        capabilities: [],
        active_projects: [],
        status: 'active',
        default_role_id: null,
        policy_id: null,
        personality_profile_id: null,
        llm_profile_id: null,
        created_by: 'system',
        hat_id: null,
        avatar_url: null,
        avatar_storage_bucket: null,
        avatar_storage_path: null,
        avatar_content_type: null,
        avatar_uploaded_at: null,
        prompt_fragment: null,
        department: null,
        role_name: null,
        reports_to_role_name: null,
        presence: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .insertInto('chat_threads')
      .values({
        id: threadId,
        tenant_id: tenantId,
        owner_user_id: authUser.id,
        visibility: 'private',
        context_type: 'none',
        context_id: null,
        detected_entities: [],
        hat_id: null,
        assigned_agent_id: agentId,
        agent_loop_version: 'E',
        last_agent_session_id: null,
        last_agent_run_id: null,
        last_processed_user_message_id: null,
        agent_status: 'processing',
        agent_status_updated_at: now,
        current_mode: 'standard',
        title: 'Chat run fence fixture',
        is_archived: false,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .insertInto('agent_session')
      .values({
        id: sessionId,
        tenant_id: tenantId,
        session_type: 'chat',
        source_entity_type: 'chat_thread',
        source_entity_id: threadId,
        agent_id: agentId,
        agent_loop_version: 'E',
        policy_id: null,
        model_id: null,
        status: 'active',
        decision_state: null,
        awaiting_input: false,
        last_prompt_hash: null,
        last_action_log_id: null,
        next_recheck_at: null,
        lock_status: 'processing',
        session_version: 1,
        active_run_id: null,
        lock_acquired_at: now,
        lock_expires_at: null,
        last_task_snapshot_hash: null,
        last_task_snapshot_at: null,
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        compaction_generation: 0,
        last_compacted_at: null,
        failure_fingerprint: null,
        consecutive_failures: 0,
        last_forced_yield_reason: null,
        active_tool_scope_hash: null,
        focus_subtask_id: null,
        focus_subtask_title: null,
        created_at: now,
        updated_at: now,
      })
      .execute()

    await db
      .insertInto('agent_session_run')
      .values(
        [oldRunId, currentRunId].map((runId) => ({
          id: runId,
          session_id: sessionId,
          tenant_id: tenantId,
          run_type: 'chat',
          execution_mode: 'live',
          agent_loop_version: 'E',
          decision_state_before: null,
          decision_state_after: null,
          stop_reason: null,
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
          started_at: now,
          finished_at: null,
          created_at: now,
          updated_at: now,
        }))
      )
      .execute()

    await db
      .updateTable('agent_session')
      .set({ active_run_id: currentRunId })
      .where('id', '=', sessionId)
      .execute()
    await db
      .updateTable('chat_threads')
      .set({ last_agent_session_id: sessionId, last_agent_run_id: currentRunId })
      .where('id', '=', threadId)
      .execute()
  })

  afterAll(async () => {
    await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    await db.destroy()
  })

  it('rejects a stale terminal writer and allows only the current run owner', async () => {
    const staleSessionUpdate = await updateAgentSessionForCurrentRun({
      db,
      tenantId,
      sessionId,
      runId: oldRunId,
      patch: { status: 'failed', active_run_id: null },
    })
    const staleThreadUpdate = await updateChatThreadForCurrentRun({
      db,
      tenantId,
      threadId,
      runId: oldRunId,
      patch: { agent_status: 'idle', last_agent_run_id: oldRunId },
    })

    expect(staleSessionUpdate).toBe(false)
    expect(staleThreadUpdate).toBe(false)
    await expect(
      db
        .selectFrom('agent_session')
        .select(['status', 'active_run_id'])
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow()
    ).resolves.toMatchObject({ status: 'active', active_run_id: currentRunId })
    await expect(
      db
        .selectFrom('chat_threads')
        .select(['agent_status', 'last_agent_run_id'])
        .where('id', '=', threadId)
        .executeTakeFirstOrThrow()
    ).resolves.toMatchObject({ agent_status: 'processing', last_agent_run_id: currentRunId })

    const currentSessionUpdate = await updateAgentSessionForCurrentRun({
      db,
      tenantId,
      sessionId,
      runId: currentRunId,
      patch: { status: 'completed', active_run_id: null },
    })
    const currentThreadUpdate = await updateChatThreadForCurrentRun({
      db,
      tenantId,
      threadId,
      runId: currentRunId,
      patch: { agent_status: 'idle' },
    })

    expect(currentSessionUpdate).toBe(true)
    expect(currentThreadUpdate).toBe(true)
  })
})

const atomicFinalizerFaultSetupStatements = [
  `CREATE TABLE IF NOT EXISTS public.ar01_chat_finalizer_fault (
    run_id uuid PRIMARY KEY,
    session_id uuid NOT NULL,
    stage text NOT NULL,
    tenant_id uuid
  )`,
  'GRANT SELECT ON public.ar01_chat_finalizer_fault TO sara_app',
  `CREATE OR REPLACE FUNCTION public.ar01_chat_finalizer_fault_injector()
  RETURNS trigger
  LANGUAGE plpgsql
  AS $function$
  DECLARE
    candidate_run_id uuid;
    candidate_session_id uuid;
    target_action_log_id text;
    target_tenant_id uuid;
    active_stage text;
  BEGIN
    -- PostgreSQL runs the inherited audit trigger on the physical monthly partition.
    IF TG_TABLE_NAME = 'chat_messages' THEN
      candidate_run_id := NEW.agent_session_run_id;
    ELSIF TG_TABLE_NAME = 'chat_turn' THEN
      candidate_run_id := COALESCE(NEW.active_run_id, OLD.active_run_id);
    ELSIF TG_TABLE_NAME = 'agent_session_run' THEN
      candidate_run_id := NEW.id;
    ELSIF TG_TABLE_NAME = 'agent_session_step' THEN
      candidate_run_id := NEW.run_id;
    ELSIF TG_TABLE_NAME = 'agent_session_pending_event' THEN
      candidate_session_id := NEW.session_id;
      candidate_run_id := NULLIF(NEW.event_payload ->> 'run_id', '')::uuid;
    ELSIF TG_TABLE_NAME = 'timeline_event' THEN
      target_action_log_id := NEW.payload ->> 'action_log_id';
      target_tenant_id := NEW.tenant_id;
      SELECT step.run_id INTO candidate_run_id
      FROM public.agent_session_step step
      WHERE step.tenant_id = NEW.tenant_id
        AND step.action_log_id::text = target_action_log_id
      LIMIT 1;
    ELSIF TG_TABLE_NAME = 'audit_activity' OR TG_TABLE_NAME LIKE 'audit_activity_y%' THEN
      target_action_log_id := NEW.entity_id::text;
      target_tenant_id := NEW.tenant_id;
      SELECT step.run_id INTO candidate_run_id
      FROM public.agent_session_step step
      WHERE step.tenant_id = NEW.tenant_id
        AND step.action_log_id::text = target_action_log_id
      LIMIT 1;
    END IF;

    SELECT stage INTO active_stage
    FROM public.ar01_chat_finalizer_fault
    WHERE (candidate_run_id IS NOT NULL AND run_id = candidate_run_id)
       OR (candidate_session_id IS NOT NULL AND session_id = candidate_session_id)
       OR (target_action_log_id IS NOT NULL AND tenant_id = target_tenant_id
         AND stage IN ('tenant_timeline', 'tenant_audit'))
    LIMIT 1;
    IF active_stage IS NULL THEN
      RETURN NEW;
    END IF;

    IF TG_TABLE_NAME = 'chat_messages' THEN
      IF active_stage = 'message' AND NEW.role = 'assistant' THEN
        RAISE EXCEPTION 'AR01_FINALIZER_FAULT:message';
      END IF;
    ELSIF TG_TABLE_NAME = 'chat_turn' THEN
      IF active_stage = 'turn' AND NEW.status = 'completed' THEN
        RAISE EXCEPTION 'AR01_FINALIZER_FAULT:turn';
      END IF;
    ELSIF TG_TABLE_NAME = 'agent_session_run' THEN
      IF active_stage = 'usage'
         AND NEW.finished_at IS NOT DISTINCT FROM OLD.finished_at
         AND (NEW.cumulative_prompt_tokens IS DISTINCT FROM OLD.cumulative_prompt_tokens
           OR NEW.cumulative_completion_tokens IS DISTINCT FROM OLD.cumulative_completion_tokens) THEN
        RAISE EXCEPTION 'AR01_FINALIZER_FAULT:usage';
      ELSIF active_stage = 'run_finish'
         AND OLD.finished_at IS NULL
         AND NEW.finished_at IS NOT NULL
         AND NEW.stop_reason = 'chat_message_create' THEN
        RAISE EXCEPTION 'AR01_FINALIZER_FAULT:run_finish';
      END IF;
    ELSIF TG_TABLE_NAME = 'agent_session_step' THEN
      IF active_stage = 'step'
         AND NEW.tool_key = 'chat_message_create'
         AND NEW.status = 'completed' THEN
        RAISE EXCEPTION 'AR01_FINALIZER_FAULT:step';
      END IF;
    ELSIF TG_TABLE_NAME = 'agent_session_pending_event' THEN
      IF active_stage = 'delivered_event'
         AND NEW.event_payload ->> 'tool_name' = 'chat_reply_delivered' THEN
        RAISE EXCEPTION 'AR01_FINALIZER_FAULT:delivered_event';
      END IF;
    ELSIF TG_TABLE_NAME = 'timeline_event' THEN
      IF active_stage IN ('timeline', 'tenant_timeline')
         AND NEW.event_type = 'coreengine.command.executed' THEN
        RAISE EXCEPTION 'AR01_FINALIZER_FAULT:timeline';
      END IF;
    ELSIF TG_TABLE_NAME = 'audit_activity' OR TG_TABLE_NAME LIKE 'audit_activity_y%' THEN
      IF active_stage = 'audit'
         AND NEW.entity_type = 'coreengine_command'
         AND NEW.source = 'coreengine:chat' THEN
        RAISE EXCEPTION 'AR01_FINALIZER_FAULT:audit';
      END IF;
    END IF;
    RETURN NEW;
  END;
  $function$`,
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_messages ON public.chat_messages',
  `CREATE TRIGGER ar01_chat_finalizer_fault_messages
    BEFORE INSERT ON public.chat_messages
    FOR EACH ROW EXECUTE FUNCTION public.ar01_chat_finalizer_fault_injector()`,
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_turn ON public.chat_turn',
  `CREATE TRIGGER ar01_chat_finalizer_fault_turn
    BEFORE UPDATE ON public.chat_turn
    FOR EACH ROW EXECUTE FUNCTION public.ar01_chat_finalizer_fault_injector()`,
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_run ON public.agent_session_run',
  `CREATE TRIGGER ar01_chat_finalizer_fault_run
    BEFORE UPDATE ON public.agent_session_run
    FOR EACH ROW EXECUTE FUNCTION public.ar01_chat_finalizer_fault_injector()`,
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_step ON public.agent_session_step',
  `CREATE TRIGGER ar01_chat_finalizer_fault_step
    BEFORE UPDATE ON public.agent_session_step
    FOR EACH ROW EXECUTE FUNCTION public.ar01_chat_finalizer_fault_injector()`,
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_event ON public.agent_session_pending_event',
  `CREATE TRIGGER ar01_chat_finalizer_fault_event
    BEFORE INSERT ON public.agent_session_pending_event
    FOR EACH ROW EXECUTE FUNCTION public.ar01_chat_finalizer_fault_injector()`,
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_timeline ON public.timeline_event',
  `CREATE TRIGGER ar01_chat_finalizer_fault_timeline
    BEFORE INSERT ON public.timeline_event
    FOR EACH ROW EXECUTE FUNCTION public.ar01_chat_finalizer_fault_injector()`,
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_audit ON public.audit_activity',
  `CREATE TRIGGER ar01_chat_finalizer_fault_audit
    BEFORE INSERT ON public.audit_activity
    FOR EACH ROW EXECUTE FUNCTION public.ar01_chat_finalizer_fault_injector()`,
]

const atomicFinalizerFaultCleanupStatements = [
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_messages ON public.chat_messages',
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_turn ON public.chat_turn',
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_run ON public.agent_session_run',
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_step ON public.agent_session_step',
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_event ON public.agent_session_pending_event',
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_timeline ON public.timeline_event',
  'DROP TRIGGER IF EXISTS ar01_chat_finalizer_fault_audit ON public.audit_activity',
  'DROP FUNCTION IF EXISTS public.ar01_chat_finalizer_fault_injector()',
  'DROP TABLE IF EXISTS public.ar01_chat_finalizer_fault',
]

const previousDurabilityActivation = process.env.AGENT_RUNTIME_DURABILITY_ENABLED

describe('canonical Chat reply finalizer atomic transaction', () => {
  beforeAll(async () => {
    process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
    resetAgentRuntimeDurabilityReadyCache()
    for (const statement of atomicFinalizerFaultSetupStatements) {
      await sql.raw(statement).execute(atomicDb)
    }
  })

  afterAll(async () => {
    for (const statement of atomicFinalizerFaultCleanupStatements) {
      await sql.raw(statement).execute(atomicDb)
    }
    await atomicDb.transaction().execute(async (trx) => {
      // Fixture teardown uses the established isolated-admin cleanup convention so append-only
      // guards cannot block deleting these disposable rows. Runtime assertions above still ran
      // through sara_app with RLS and triggers enabled.
      await sql`SET LOCAL session_replication_role = replica`.execute(trx)
      for (const fixtureTenantId of atomicFixtureTenantIds) {
        await trx
          .deleteFrom('agent_session_pending_event')
          .where('tenant_id', '=', fixtureTenantId)
          .execute()
        await trx
          .deleteFrom('agent_session_step')
          .where('tenant_id', '=', fixtureTenantId)
          .execute()
        await trx.deleteFrom('chat_turn').where('tenant_id', '=', fixtureTenantId).execute()
        await trx
          .deleteFrom('chat_messages')
          .where('thread_id', 'in', (eb) =>
            eb.selectFrom('chat_threads').select('id').where('tenant_id', '=', fixtureTenantId)
          )
          .execute()
        await trx.deleteFrom('chat_threads').where('tenant_id', '=', fixtureTenantId).execute()
        await trx.deleteFrom('agent_session_run').where('tenant_id', '=', fixtureTenantId).execute()
        await trx.deleteFrom('agent_session').where('tenant_id', '=', fixtureTenantId).execute()
        await trx.deleteFrom('action_log').where('tenant_id', '=', fixtureTenantId).execute()
        await trx.deleteFrom('agent').where('tenant_id', '=', fixtureTenantId).execute()
        await trx.deleteFrom('hats').where('tenant_id', '=', fixtureTenantId).execute()
        await sql`DELETE FROM public.user_roles WHERE tenant_id = ${fixtureTenantId}`.execute(trx)
        await trx.deleteFrom('tenant').where('id', '=', fixtureTenantId).execute()
      }
    })
    await atomicDb.destroy()
    await runtimeDb.destroy()
    if (previousDurabilityActivation === undefined) {
      delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    } else {
      process.env.AGENT_RUNTIME_DURABILITY_ENABLED = previousDurabilityActivation
    }
    resetAgentRuntimeDurabilityReadyCache()
  })

  it('drains three rapid user turns FIFO through atomic replies and a concurrent terminal renewal', async () => {
    const fixture = await seedAtomicReplyFixture()
    const service = new ChatTurnLifecycleService(runtimeDb)
    const originalTurn = await atomicDb.selectFrom('chat_turn').selectAll().where('id', '=', fixture.turnId).executeTakeFirstOrThrow()
    const originalRun = await atomicDb.selectFrom('agent_session_run').selectAll().where('id', '=', fixture.runId).executeTakeFirstOrThrow()
    const turns = [fixture]
    for (let i = 1; i < 3; i++) {
      const next = { ...fixture, turnId: randomUUID(), userMessageId: randomUUID(), runId: randomUUID(), leaseOwner: `fifo-${randomUUID()}` }
      turns.push(next)
      const createdAt = new Date(new Date(originalTurn.created_at).getTime() + i)
      await atomicDb.insertInto('chat_messages').values({ id: next.userMessageId, thread_id: fixture.threadId, role: 'user', content: `Rapid FIFO message ${i + 1}`, created_at: createdAt }).execute()
      await atomicDb.insertInto('chat_turn').values({ ...originalTurn, id: next.turnId, user_message_id: next.userMessageId, active_run_id: null, status: 'queued', created_at: createdAt }).execute()
    }
    const picked: string[] = []
    const dispatch = vi.spyOn(chatTurnLifecycleService, 'dispatchNext').mockImplementation(async (params) => {
      const turn = await (service as any).reserveNextDispatch(params)
      if (turn) picked.push(turn.id)
      return turn ? { turn } as any : null
    })
    try {
      for (let i = 0; i < 3; i++) {
        const current = turns[i]!
        if (i > 0) {
          // Two competing completion/ingress dispatches see the already reserved next turn.
          await withRuntimeTenant(fixture, async () => {
            const results = await Promise.all([0, 1].map(() => (service as any).reserveNextDispatch({ tenantId: fixture.tenantId, threadId: fixture.threadId, sessionId: fixture.sessionId })))
            expect(results).toEqual([null, null])
          })
          await atomicDb.insertInto('agent_session_run').values({ ...originalRun, id: current.runId, chat_turn_id: current.turnId, lease_owner: current.leaseOwner, lease_expires_at: new Date(Date.now() + 60_000), started_at: new Date(), created_at: new Date(), updated_at: new Date() } as never).execute()
          await withRuntimeTenant(fixture, async () => {
            await expect((service as any).claimRunTransaction({ tenantId: fixture.tenantId, turnId: current.turnId, sessionId: fixture.sessionId, runId: current.runId })).resolves.toMatchObject({ kind: 'claimed' })
          })
        }
        const reply = await callCanonicalChatReply(current, `FIFO answer ${i + 1}`, null)
        expect(JSON.parse(reply.raw)).not.toHaveProperty('error_code')
        // Exactly the timer race: the run has just terminalized before renewal observes it.
        const lease = { runId: current.runId, owner: current.leaseOwner, generation: current.leaseGeneration, expiresAt: new Date(Date.now() + 60_000) }
        await withRuntimeTenant(fixture, async () => {
          const renewal = new RunLeaseService(runtimeDb)
          await expect(renewal.renew(lease, undefined, fixture.tenantId)).resolves.toMatchObject({ runId: current.runId, owner: current.leaseOwner })
          await expect(renewal.renew({ ...lease, owner: 'different-owner' }, undefined, fixture.tenantId)).rejects.toBeInstanceOf(RunLeaseLostError)
          await expect(renewal.renew(lease, new Date(Date.now() + 120_000), fixture.tenantId)).rejects.toBeInstanceOf(RunLeaseLostError)
        })
      }
      expect(picked).toEqual([turns[1]!.turnId, turns[2]!.turnId])
      const messages = await atomicDb.selectFrom('chat_messages').select(['content', 'chat_turn_id']).where('thread_id', '=', fixture.threadId).where('role', '=', 'assistant').orderBy('created_at', 'asc').execute()
      expect(messages.map((message) => message.content)).toEqual(['FIFO answer 1', 'FIFO answer 2', 'FIFO answer 3'])
      expect(messages.map((message) => message.chat_turn_id)).toEqual(turns.map((turn) => turn.turnId))
    } finally { dispatch.mockRestore() }
  })

  it('books the same provider turn once across a sibling tool and the visible reply', async () => {
    const fixture = await seedAtomicReplyFixture()
    const usage = { prompt_tokens: 43, completion_tokens: 19 }
    const siblingPayload = {
      include_connectors: false,
      include_schemas: false,
      include_unavailable: false,
    }
    const siblingToolCallId = `capabilities-${randomUUID()}`
    const siblingStepId = await beginReplyStep(
      fixture,
      siblingPayload,
      siblingToolCallId,
      1,
      'get_my_capabilities'
    )

    await withRuntimeTenant(fixture, async () => {
      await assertRuntimeIdentity(fixture)
      const siblingResult = await executeCanonicalAgentTool(
        {
          tenantId: fixture.tenantId,
          agentId: fixture.agentId,
          userId: fixture.userId,
          toolName: 'get_my_capabilities',
          payload: siblingPayload,
          runtime: {
            sessionId: fixture.sessionId,
            runId: fixture.runId,
            stepId: siblingStepId,
            toolCallId: siblingToolCallId,
            runLeaseOwner: fixture.leaseOwner,
            runLeaseGeneration: fixture.leaseGeneration,
            chatThreadId: fixture.threadId,
            chatTurnId: fixture.turnId,
            providerTurnUsage: usage,
          },
        },
        runtimeDb
      )
      await settleStepRecord({
        db: runtimeDb,
        tenantId: fixture.tenantId,
        runId: fixture.runId,
        runLeaseOwner: fixture.leaseOwner,
        runLeaseGeneration: fixture.leaseGeneration,
        stepId: siblingStepId,
        toolKey: 'get_my_capabilities',
        resultStatus: 'success',
        resultJson: { tool_result: siblingResult },
        latencyMs: 0,
        actionLogId: null,
      })
    })

    const largeReply =
      'The successful final answer exceeds the visible tool-result budget. '.repeat(1400)
    const reply = await callCanonicalChatReply(fixture, largeReply, usage, {
      stepIndex: 2,
    })
    expect(JSON.parse(reply.raw)).toMatchObject({
      status: 'success',
      runtime_wait: { stepSettled: true, stepId: reply.stepId },
    })
    const projectedReply = enforceRegisteredCanonicalAgentToolResultBudget(
      'chat_message_create',
      reply.raw
    )
    expect(Buffer.byteLength(reply.raw)).toBeGreaterThan(65_536)
    const parsedProjection = JSON.parse(projectedReply) as Record<string, unknown>
    expect(parsedProjection.runtime_wait).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(parsedProjection, 'runtime_wait')).toBe(false)
    expect(
      (parsedProjection.truncation as { top_level_fields?: unknown[] } | undefined)
        ?.top_level_fields
    ).toContain('runtime_wait')
    await expect(
      withRuntimeTenant(fixture, () =>
        hasExactAuthoritySettledStep({
          db: runtimeDb,
          tenantId: fixture.tenantId,
          runId: fixture.runId,
          stepId: reply.stepId,
          toolCallId: reply.toolCallId,
          toolResult: projectedReply,
        })
      )
    ).resolves.toBe(true)
    const state = buildReplyRuntimeState(fixture)
    state.toolCallsExecuted = 2
    const committed = await loadAtomicReplyState(fixture)
    expect(committed).toMatchObject({
      turn: {
        status: 'completed',
        final_message_id: committed.messages[0]?.id,
        terminal_reason: 'assistant_reply_persisted',
      },
      run: {
        finished_at: expect.any(Date),
        stop_reason: 'chat_message_create',
        decision_state_after: 'done_candidate',
        cumulative_prompt_tokens: usage.prompt_tokens,
        cumulative_completion_tokens: usage.completion_tokens,
        executed_action_count: 2,
      },
      messages: [{ content: reply.payload.content }],
      deliveredEvents: [{ id: expect.any(String) }],
    })
    expect(committed.steps).toHaveLength(1)
    expect(committed.steps[0]).toMatchObject({
      id: reply.stepId,
      status: 'completed',
      result_status: 'success',
      action_log_id: JSON.parse(reply.raw).action_log_id,
    })
    expect(committed.deliveredEvents).toHaveLength(1)

    await finishPostCommitClosure(fixture, state, usage)
    expect(await loadAtomicReplyState(fixture)).toEqual(committed)
  })

  it('keeps durable settlement across a >65KiB direct-text result projection', async () => {
    const fixture = await seedAtomicReplyFixture()
    const usage = { prompt_tokens: 29, completion_tokens: 11 }
    const state = buildReplyRuntimeState(fixture)
    let observedUsage: { prompt_tokens?: number; completion_tokens?: number } | null = null
    let rawSuccessfulResult: string | null = null
    let exactStepId: string | null = null
    let exactToolCallId: string | null = null
    let forgedMarkerAccepted: boolean | null = null
    const largeReply = 'Direct final answer with durable delivery. '.repeat(1800)
    const dispatch = vi
      .spyOn(chatTurnLifecycleService, 'dispatchNext')
      .mockResolvedValue(null as never)
    try {
      const postCommit = buildPostCommitFinalization(fixture, state)
      const directReply = createDirectChatReplyPersistence({
        db: runtimeDb,
        tenantId: fixture.tenantId,
        sourceType: 'chat',
        sourceEntityId: fixture.threadId,
        selectedRequiredToolKeys: new Set(['chat_message_create']),
        state,
        prepareToolExecutionPayload: async (_toolName, payload) => ({
          ...payload,
          thread_id: fixture.threadId,
          reply_to_user_message_ids: [fixture.userMessageId],
          agent_session_id: fixture.sessionId,
          agent_session_run_id: fixture.runId,
          chat_turn_id: fixture.turnId,
        }),
        invokeHarnessHooks: async () => null,
        executeTool: async (payload, toolCallId, providerTurnUsage) => {
          observedUsage = providerTurnUsage ?? null
          exactToolCallId = toolCallId
          const step = await runtimeDb
            .selectFrom('agent_session_step')
            .select('id')
            .where('tenant_id', '=', fixture.tenantId)
            .where('run_id', '=', fixture.runId)
            .where('tool_call_id', '=', toolCallId)
            .executeTakeFirstOrThrow()
          exactStepId = step.id
          forgedMarkerAccepted = await hasExactAuthoritySettledStep({
            db: runtimeDb,
            tenantId: fixture.tenantId,
            runId: fixture.runId,
            stepId: step.id,
            toolCallId,
            toolResult: JSON.stringify({
              runtime_wait: {
                stepSettled: true,
                stepId: step.id,
                actionLogId: randomUUID(),
              },
            }),
          })
          const rawResult = await executeCanonicalAgentTool(
            {
              tenantId: fixture.tenantId,
              agentId: fixture.agentId,
              userId: fixture.userId,
              toolName: 'chat_message_create',
              payload,
              runtime: {
                sessionId: fixture.sessionId,
                runId: fixture.runId,
                stepId: step.id,
                toolCallId,
                runLeaseOwner: fixture.leaseOwner,
                runLeaseGeneration: fixture.leaseGeneration,
                chatThreadId: fixture.threadId,
                chatTurnId: fixture.turnId,
                providerTurnUsage,
              },
            },
            runtimeDb
          )
          rawSuccessfulResult = rawResult
          return rawResult
        },
        emitToolStarted: async () => undefined,
        emitToolFinished: async () => undefined,
        runtimeReferenceEntryForStep: () => ({}),
        completeChatRunAfterVisibleReply: (turnUsage) =>
          postCommit.completeChatRunAfterVisibleReply(turnUsage),
      })
      const outcome = await withRuntimeTenant(fixture, async () => {
        await assertRuntimeIdentity(fixture)
        return directReply.persistDirectChatTextReply(largeReply, usage)
      })
      expect(outcome.kind).toBe('persisted')
      expect(observedUsage).toEqual(usage)
      expect(forgedMarkerAccepted).toBe(false)
      expect(state.toolCallsExecuted).toBe(1)
      expect(state.chatMessagesCreated).toBe(1)
    } finally {
      dispatch.mockRestore()
    }

    const committed = await loadAtomicReplyState(fixture)
    expect(committed).toMatchObject({
      turn: { status: 'completed', terminal_reason: 'assistant_reply_persisted' },
      run: {
        cumulative_prompt_tokens: usage.prompt_tokens,
        cumulative_completion_tokens: usage.completion_tokens,
        executed_action_count: 1,
      },
    })
    expect(committed.messages[0]?.content).toBe(largeReply.trim())
    expect(committed.deliveredEvents).toHaveLength(1)
    if (!rawSuccessfulResult || !exactStepId || !exactToolCallId) {
      throw new Error('The direct-text helper did not capture its successful durable reply result.')
    }
    const committedStepId = exactStepId
    const committedToolCallId = exactToolCallId
    const projectedReply = enforceRegisteredCanonicalAgentToolResultBudget(
      'chat_message_create',
      rawSuccessfulResult
    )
    expect(Buffer.byteLength(rawSuccessfulResult)).toBeGreaterThan(65_536)
    const parsedProjection = JSON.parse(projectedReply) as Record<string, unknown>
    expect(parsedProjection.runtime_wait).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(parsedProjection, 'runtime_wait')).toBe(false)
    expect(
      (parsedProjection.truncation as { top_level_fields?: unknown[] } | undefined)
        ?.top_level_fields
    ).toContain('runtime_wait')
    await expect(
      withRuntimeTenant(fixture, () =>
        hasExactAuthoritySettledStep({
          db: runtimeDb,
          tenantId: fixture.tenantId,
          runId: fixture.runId,
          stepId: committedStepId,
          toolCallId: committedToolCallId,
          toolResult: projectedReply,
        })
      )
    ).resolves.toBe(true)
  })

  it.each(['timeline', 'audit'] as const)(
    'keeps the committed Chat reply intact and recovers one queued %s journal tail',
    async (stage) => {
      const fixture = await seedAtomicReplyFixture({
        leaseDurationMs: 15_000,
        leaseExpiryExtraMicroseconds: 123,
      })
      const usage = { prompt_tokens: 41, completion_tokens: 17 }
      await sql`
        INSERT INTO public.ar01_chat_finalizer_fault (run_id, session_id, stage)
        VALUES (${fixture.runId}, ${fixture.sessionId}, ${stage})
      `.execute(atomicDb)

      const reply = await callCanonicalChatReply(fixture, `Tail repair after ${stage}.`, usage)
      const rawResult = JSON.parse(reply.raw) as Record<string, unknown>
      expect(rawResult.status).toBe('success')
      expect(typeof rawResult.action_log_id).toBe('string')
      const actionLogId = rawResult.action_log_id as string
      const committedBeforeRepair = await loadAtomicReplyState(fixture)
      const tailBeforeRepair = await loadCanonicalJournalTailState(fixture, actionLogId)
      expect(committedBeforeRepair).toMatchObject({
        turn: {
          status: 'completed',
          terminal_reason: 'assistant_reply_persisted',
          final_message_id: committedBeforeRepair.messages[0]?.id,
        },
        session: { status: 'completed', active_run_id: null },
        run: {
          finished_at: expect.any(Date),
          stop_reason: 'chat_message_create',
          cumulative_prompt_tokens: usage.prompt_tokens,
          cumulative_completion_tokens: usage.completion_tokens,
        },
        steps: [
          {
            id: reply.stepId,
            status: 'completed',
            result_status: 'success',
            action_log_id: actionLogId,
          },
        ],
        messages: [{ content: reply.payload.content }],
        deliveredEvents: [{ id: expect.any(String) }],
      })
      expect(tailBeforeRepair.action).toMatchObject({ status: 'queued', result_json: null })
      expect(tailBeforeRepair.timelineEvents).toHaveLength(0)
      expect(tailBeforeRepair.auditEvents).toHaveLength(0)

      // Let the exact finalizer lease expire naturally. Recovery must use the existing public
      // runtime-reentry path and must not claim or reopen this finished run.
      await waitForRunLeaseToExpireNaturally(fixture)
      await sql`DELETE FROM public.ar01_chat_finalizer_fault WHERE run_id = ${fixture.runId}`.execute(
        atomicDb
      )

      if (stage === 'audit') {
        const plan = tailBeforeRepair.action.plan_json as Record<string, unknown> | null
        const seed = plan?.canonical_chat_finalizer_seed as Record<string, unknown> | undefined
        if (typeof seed?.gate !== 'string') {
          throw new Error('The new finalizer reservation did not persist its typed gate seed.')
        }
        await atomicDb
          .insertInto('timeline_event')
          .values({
            id: randomUUID(),
            tenant_id: fixture.tenantId,
            hat_id: tailBeforeRepair.action.hat_id,
            occurred_at: new Date(),
            event_type: 'coreengine.command.executed',
            actor_contact_id: null,
            contact_id: null,
            company_id: null,
            project_id: null,
            task_id: null,
            interaction_id: null,
            calendar_event_id: null,
            payload: {
              trace_id: tailBeforeRepair.action.trace_id,
              action_log_id: actionLogId,
              source: 'chat',
              intent: 'chat.message.create',
              gate: seed.gate,
              mutation_count: 1,
            } as never,
            created_at: new Date(),
          } as never)
          .execute()
        expect(
          (await loadCanonicalJournalTailState(fixture, actionLogId)).timelineEvents
        ).toHaveLength(1)
      }

      const sweep = await withRuntimeWorkerTenant(fixture, async () => {
        await assertRuntimeIdentity(fixture)
        return recoverInterruptedAgentRunSteps({ db: runtimeDb, tenantId: fixture.tenantId })
      })
      expect(sweep.recoveredSteps).toBe(1)
      const afterRepair = await loadAtomicReplyState(fixture)
      const repairedTail = await loadCanonicalJournalTailState(fixture, actionLogId)
      expect(afterRepair).toMatchObject(committedBeforeRepair)
      expect(repairedTail.action.status).toBe('success')
      expect(repairedTail.action.result_json).toMatchObject({
        runtime_authority: { step_settled: true, step_id: reply.stepId },
      })
      expect(repairedTail.timelineEvents).toHaveLength(1)
      expect(repairedTail.auditEvents).toHaveLength(1)

      const replay = await withRuntimeWorkerTenant(fixture, () =>
        recoverInterruptedAgentRunSteps({ db: runtimeDb, tenantId: fixture.tenantId })
      )
      expect(replay.recoveredSteps).toBe(0)
      const afterReplay = await loadCanonicalJournalTailState(fixture, actionLogId)
      expect(afterReplay.timelineEvents).toHaveLength(1)
      expect(afterReplay.auditEvents).toHaveLength(1)
      expect(afterReplay.action).toEqual(repairedTail.action)
    },
    30_000
  )

  it('uses the durable queued finalizer receipt after a >65KiB direct result loses runtime_wait', async () => {
    const fixture = await seedAtomicReplyFixture({
      leaseDurationMs: 15_000,
      leaseExpiryExtraMicroseconds: 123,
    })
    const usage = { prompt_tokens: 31, completion_tokens: 13 }
    const state = buildReplyRuntimeState(fixture)
    const largeReply = 'Queued journal tail still has a durable reply receipt. '.repeat(1800)
    let rawSuccessfulResult: string | null = null
    let exactStepId: string | null = null
    let exactToolCallId: string | null = null
    let exactActionLogId: string | null = null
    const newerRunId = randomUUID()
    const newerRunLeaseOwner = `ar01-finalizer-newer-${randomUUID()}`
    const newerRunLeaseGeneration = 1
    const dispatch = vi
      .spyOn(chatTurnLifecycleService, 'dispatchNext')
      .mockResolvedValue(null as never)
    await sql`
      INSERT INTO public.ar01_chat_finalizer_fault (run_id, session_id, stage)
      VALUES (${fixture.runId}, ${fixture.sessionId}, 'audit')
    `.execute(atomicDb)
    try {
      const postCommit = buildPostCommitFinalization(fixture, state)
      const directReply = createDirectChatReplyPersistence({
        db: runtimeDb,
        tenantId: fixture.tenantId,
        sourceType: 'chat',
        sourceEntityId: fixture.threadId,
        selectedRequiredToolKeys: new Set(['chat_message_create']),
        state,
        prepareToolExecutionPayload: async (_toolName, payload) => ({
          ...payload,
          thread_id: fixture.threadId,
          reply_to_user_message_ids: [fixture.userMessageId],
          agent_session_id: fixture.sessionId,
          agent_session_run_id: fixture.runId,
          chat_turn_id: fixture.turnId,
        }),
        invokeHarnessHooks: async () => null,
        executeTool: async (payload, toolCallId, providerTurnUsage) => {
          exactToolCallId = toolCallId
          const step = await runtimeDb
            .selectFrom('agent_session_step')
            .select('id')
            .where('tenant_id', '=', fixture.tenantId)
            .where('run_id', '=', fixture.runId)
            .where('tool_call_id', '=', toolCallId)
            .executeTakeFirstOrThrow()
          exactStepId = step.id
          const rawResult = await executeCanonicalAgentTool(
            {
              tenantId: fixture.tenantId,
              agentId: fixture.agentId,
              userId: fixture.userId,
              toolName: 'chat_message_create',
              payload,
              runtime: {
                sessionId: fixture.sessionId,
                runId: fixture.runId,
                stepId: step.id,
                toolCallId,
                runLeaseOwner: fixture.leaseOwner,
                runLeaseGeneration: fixture.leaseGeneration,
                chatThreadId: fixture.threadId,
                chatTurnId: fixture.turnId,
                providerTurnUsage,
              },
            },
            runtimeDb
          )
          rawSuccessfulResult = rawResult
          const parsed = JSON.parse(rawResult) as Record<string, unknown>
          exactActionLogId = typeof parsed.action_log_id === 'string' ? parsed.action_log_id : null
          return rawResult
        },
        emitToolStarted: async () => undefined,
        emitToolFinished: async () => undefined,
        runtimeReferenceEntryForStep: () => ({}),
        completeChatRunAfterVisibleReply: (turnUsage) =>
          postCommit.completeChatRunAfterVisibleReply(turnUsage),
      })
      const outcome = await withRuntimeTenant(fixture, async () => {
        await assertRuntimeIdentity(fixture)
        return directReply.persistDirectChatTextReply(largeReply, usage)
      })
      expect(outcome.kind).toBe('persisted')
    } finally {
      dispatch.mockRestore()
    }

    if (!rawSuccessfulResult || !exactStepId || !exactToolCallId || !exactActionLogId) {
      throw new Error('The direct-text helper did not capture its queued finalizer receipt.')
    }
    const committedStepId = exactStepId
    const committedToolCallId = exactToolCallId
    const projectedReply = enforceRegisteredCanonicalAgentToolResultBudget(
      'chat_message_create',
      rawSuccessfulResult
    )
    const parsedProjection = JSON.parse(projectedReply) as Record<string, unknown>
    expect(Buffer.byteLength(rawSuccessfulResult)).toBeGreaterThan(65_536)
    expect(parsedProjection.runtime_wait).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(parsedProjection, 'runtime_wait')).toBe(false)
    expect(
      (parsedProjection.truncation as { top_level_fields?: unknown[] } | undefined)
        ?.top_level_fields
    ).toContain('runtime_wait')
    await expect(
      withRuntimeTenant(fixture, () =>
        hasExactAuthoritySettledStep({
          db: runtimeDb,
          tenantId: fixture.tenantId,
          runId: fixture.runId,
          stepId: committedStepId,
          toolCallId: committedToolCallId,
          toolResult: projectedReply,
        })
      )
    ).resolves.toBe(true)

    const queuedTail = await loadCanonicalJournalTailState(fixture, exactActionLogId)
    expect(queuedTail.action).toMatchObject({ status: 'queued', result_json: null })
    expect(queuedTail.timelineEvents).toHaveLength(0)
    expect(queuedTail.auditEvents).toHaveLength(0)

    const newerUserMessageId = randomUUID()
    const newerRunStartedAt = new Date()
    await atomicDb
      .insertInto('chat_messages')
      .values({
        id: newerUserMessageId,
        thread_id: fixture.threadId,
        role: 'user',
        content: 'Please continue with the next turn.',
        reasoning_content: null,
        used_snippets: [],
        sources: [],
        created_at: newerRunStartedAt,
        agent_session_id: null,
        agent_session_run_id: null,
        chat_turn_id: null,
      } as never)
      .execute()
    const newerTurn = await withRuntimeTenant(fixture, () =>
      chatTurnLifecycleService.createOrGet({
        tenantId: fixture.tenantId,
        threadId: fixture.threadId,
        userMessageId: newerUserMessageId,
        requestedByUserId: fixture.userId,
        agentId: fixture.agentId,
        agentLoopVersion: 'canonical',
        agentSessionId: fixture.sessionId,
      })
    )
    await atomicDb
      .insertInto('agent_session_run')
      .values({
        id: newerRunId,
        session_id: fixture.sessionId,
        tenant_id: fixture.tenantId,
        run_type: 'chat',
        execution_mode: 'live',
        agent_loop_version: 'canonical',
        started_at: newerRunStartedAt,
        lease_owner: newerRunLeaseOwner,
        lease_expires_at: new Date(Date.now() + 300_000),
        lease_generation: newerRunLeaseGeneration,
      } as never)
      .execute()
    const newerClaim = await withRuntimeTenant(fixture, () =>
      chatTurnLifecycleService.claimRun({
        tenantId: fixture.tenantId,
        turnId: newerTurn.id,
        sessionId: fixture.sessionId,
        runId: newerRunId,
      })
    )
    expect(newerClaim.kind).toBe('claimed')
    const newerToolCallId = `ar01-newer-${randomUUID()}`
    const newerStepId = await withRuntimeTenant(fixture, () =>
      beginStepRecord(
        {
          db: runtimeDb,
          sessionId: fixture.sessionId,
          tenantId: fixture.tenantId,
          runId: newerRunId,
          runLeaseOwner: newerRunLeaseOwner,
          runLeaseGeneration: newerRunLeaseGeneration,
          stepIndex: 1,
          toolCallId: newerToolCallId,
          toolKey: 'get_my_capabilities',
          inputJson: {},
          normalizedInputJson: {},
        },
        { startedAt: new Date() }
      )
    )
    const snapshotNewerRun = () =>
      withRuntimeTenant(fixture, async () => {
        const [session, run, step] = await Promise.all([
          runtimeDb
            .selectFrom('agent_session')
            .selectAll()
            .where('tenant_id', '=', fixture.tenantId)
            .where('id', '=', fixture.sessionId)
            .executeTakeFirstOrThrow(),
          runtimeDb
            .selectFrom('agent_session_run')
            .selectAll()
            .where('tenant_id', '=', fixture.tenantId)
            .where('id', '=', newerRunId)
            .executeTakeFirstOrThrow(),
          runtimeDb
            .selectFrom('agent_session_step')
            .selectAll()
            .where('tenant_id', '=', fixture.tenantId)
            .where('id', '=', newerStepId)
            .executeTakeFirstOrThrow(),
        ])
        return { session, run, step }
      })
    const newerStateBeforeRecovery = await snapshotNewerRun()
    expect(newerStateBeforeRecovery.session).toMatchObject({
      status: 'active',
      active_run_id: newerRunId,
    })
    expect(newerStateBeforeRecovery.step).toMatchObject({ id: newerStepId, status: 'running' })
    await expect(
      withRuntimeTenant(fixture, () =>
        hasExactAuthoritySettledStep({
          db: runtimeDb,
          tenantId: fixture.tenantId,
          runId: fixture.runId,
          stepId: exactStepId!,
          toolCallId: exactToolCallId!,
          toolResult: projectedReply,
        })
      )
    ).resolves.toBe(true)

    await waitForRunLeaseToExpireNaturally(fixture)
    const blockedSweep = await withRuntimeWorkerTenant(fixture, () =>
      recoverInterruptedAgentRunSteps({ db: runtimeDb, tenantId: fixture.tenantId })
    )
    expect(blockedSweep.recoveredSteps).toBe(0)
    const stillQueuedTail = await loadCanonicalJournalTailState(fixture, exactActionLogId)
    expect(stillQueuedTail.action).toMatchObject({ status: 'queued', result_json: null })
    expect(stillQueuedTail.timelineEvents).toHaveLength(0)
    expect(stillQueuedTail.auditEvents).toHaveLength(0)
    await sql`DELETE FROM public.ar01_chat_finalizer_fault WHERE run_id = ${fixture.runId}`.execute(
      atomicDb
    )

    const sweep = await withRuntimeWorkerTenant(fixture, () =>
      recoverInterruptedAgentRunSteps({ db: runtimeDb, tenantId: fixture.tenantId })
    )
    expect(sweep.recoveredSteps).toBe(1)
    const repaired = await loadAtomicReplyState(fixture)
    const repairedTail = await loadCanonicalJournalTailState(fixture, exactActionLogId)
    expect(repaired.turn.status).toBe('completed')
    expect(repaired.run.finished_at).toBeInstanceOf(Date)
    expect(repaired.messages).toHaveLength(1)
    expect(repaired.steps).toHaveLength(1)
    expect(repairedTail.action.status).toBe('success')
    expect(repairedTail.timelineEvents).toHaveLength(1)
    expect(repairedTail.auditEvents).toHaveLength(1)
    expect(repaired.session).toMatchObject({ status: 'active', active_run_id: newerRunId })
    const afterRecovery = await snapshotNewerRun()
    expect(afterRecovery).toEqual(newerStateBeforeRecovery)

    const replay = await withRuntimeWorkerTenant(fixture, () =>
      recoverInterruptedAgentRunSteps({ db: runtimeDb, tenantId: fixture.tenantId })
    )
    expect(replay.recoveredSteps).toBe(0)
    const afterReplayTail = await loadCanonicalJournalTailState(fixture, exactActionLogId)
    expect(afterReplayTail.action).toEqual(repairedTail.action)
    expect(afterReplayTail.timelineEvents).toHaveLength(1)
    expect(afterReplayTail.auditEvents).toHaveLength(1)
    expect(await snapshotNewerRun()).toEqual(newerStateBeforeRecovery)
  }, 30_000)

  it('leaves a queued reservation in_progress when its finalizer receipt is absent', async () => {
    const fixture = await seedAtomicReplyFixture()
    const payload = chatMessageCreateExecutionSchema.parse(
      replyPayload(fixture, 'No finalizer receipt exists yet.')
    ) as Record<string, unknown>
    const toolCallId = `no-finalizer-receipt-${randomUUID()}`
    const stepId = await beginReplyStep(fixture, payload, toolCallId)
    const action = await seedQueuedCanonicalChatActionLog(fixture, payload, toolCallId)
    await atomicDb
      .updateTable('agent_session_step')
      .set({ action_log_id: action.id })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', stepId)
      .execute()

    const lease = await withRuntimeTenant(fixture, () =>
      runtimeDb
        .selectFrom('agent_session_run')
        .select([
          'lease_owner',
          'lease_generation',
          sql<string>`lease_expires_at::text`.as('lease_expires_at_token'),
        ])
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', fixture.runId)
        .executeTakeFirstOrThrow()
    )
    const outcome = await withRuntimeTenant(fixture, () =>
      new ActionLogStepReconciler({ db: runtimeDb, agentId: fixture.agentId }).reconcile({
        tenantId: fixture.tenantId,
        step: {
          id: stepId,
          runId: fixture.runId,
          stepIndex: 1,
          toolCallId,
          toolKey: 'chat_message_create',
          attempt: 1,
          status: 'running',
          inputHash: null,
          checkpointJson: null,
          startedAt: new Date(),
          completedAt: null,
          errorJson: null,
          normalizedInputJson: payload,
          actionLogId: action.id,
          coreEngineIdempotencyKey: action.idempotencyKey,
        },
        expiredLeaseSnapshot: {
          owner: lease.lease_owner!,
          generation: lease.lease_generation!,
          expiresAtToken: lease.lease_expires_at_token,
        },
      })
    )
    expect(outcome).toEqual({ kind: 'in_progress', actionLogId: action.id })
    const unchanged = await loadCanonicalJournalTailState(fixture, action.id)
    expect(unchanged.action).toMatchObject({ status: 'queued', result_json: null })
    expect(unchanged.timelineEvents).toHaveLength(0)
    expect(unchanged.auditEvents).toHaveLength(0)
    expect(await loadAtomicReplyState(fixture)).toMatchObject({
      turn: { status: 'running', terminal_reason: null, final_message_id: null },
      run: { finished_at: null },
      messages: [],
    })
  })

  it('leaves a completed legacy queued reply untouched when its typed seed is absent', async () => {
    const fixture = await seedAtomicReplyFixture({
      leaseDurationMs: 15_000,
      leaseExpiryExtraMicroseconds: 123,
    })
    await sql`
      INSERT INTO public.ar01_chat_finalizer_fault (run_id, session_id, stage)
      VALUES (${fixture.runId}, ${fixture.sessionId}, 'timeline')
    `.execute(atomicDb)

    try {
      const reply = await callCanonicalChatReply(
        fixture,
        'A completed reply without a typed seed must stay queued.',
        { prompt_tokens: 19, completion_tokens: 7 }
      )
      const rawResult = JSON.parse(reply.raw) as Record<string, unknown>
      const actionLogId = rawResult.action_log_id
      if (typeof actionLogId !== 'string') {
        throw new Error('The finalizer did not return its exact queued action-log id.')
      }
      const queuedTail = await loadCanonicalJournalTailState(fixture, actionLogId)
      expect(queuedTail.action).toMatchObject({ status: 'queued', result_json: null })
      expect(queuedTail.timelineEvents).toHaveLength(0)
      expect(queuedTail.auditEvents).toHaveLength(0)
      expect(await loadAtomicReplyState(fixture)).toMatchObject({
        turn: { status: 'completed', terminal_reason: 'assistant_reply_persisted' },
        session: { status: 'completed', active_run_id: null },
        run: { finished_at: expect.any(Date) },
        messages: [{ content: reply.payload.content }],
      })

      const seedless = await sql<{ id: string }>`
        UPDATE public.action_log
        SET plan_json = plan_json - ${CANONICAL_CHAT_FINALIZER_SEED_KEY}
        WHERE tenant_id = ${fixture.tenantId}::uuid
          AND id = ${actionLogId}::uuid
          AND status = 'queued'
          AND result_json IS NULL
        RETURNING id::text
      `.execute(atomicDb)
      expect(seedless.rows).toEqual([{ id: actionLogId }])

      await waitForRunLeaseToExpireNaturally(fixture)
      await sql`DELETE FROM public.ar01_chat_finalizer_fault WHERE run_id = ${fixture.runId}`.execute(
        atomicDb
      )

      const recovery = await withRuntimeWorkerTenant(fixture, () =>
        recoverInterruptedAgentRunSteps({ db: runtimeDb, tenantId: fixture.tenantId })
      )
      expect(recovery.recoveredSteps).toBe(0)
      const afterRecovery = await loadCanonicalJournalTailState(fixture, actionLogId)
      expect(afterRecovery.action).toMatchObject({ status: 'queued', result_json: null })
      expect(afterRecovery.action.plan_json).not.toHaveProperty(CANONICAL_CHAT_FINALIZER_SEED_KEY)
      expect(afterRecovery.timelineEvents).toHaveLength(0)
      expect(afterRecovery.auditEvents).toHaveLength(0)
      expect(await loadAtomicReplyState(fixture)).toMatchObject({
        turn: { status: 'completed', terminal_reason: 'assistant_reply_persisted' },
        session: { status: 'completed', active_run_id: null },
        run: { finished_at: expect.any(Date) },
        messages: [{ content: reply.payload.content }],
      })
    } finally {
      await sql`DELETE FROM public.ar01_chat_finalizer_fault WHERE run_id = ${fixture.runId}`.execute(
        atomicDb
      )
    }
  }, 30_000)

  it('preserves best-effort journal writes for a non-chat CoreEngine intent', async () => {
    const fixture = await seedAtomicReplyFixture()
    await sql`
      INSERT INTO public.ar01_chat_finalizer_fault (run_id, session_id, stage, tenant_id)
      VALUES (${randomUUID()}::uuid, ${randomUUID()}::uuid, 'tenant_timeline', ${fixture.tenantId}::uuid)
    `.execute(atomicDb)

    try {
      const result = await withRuntimeTenant(fixture, async () => {
        await assertRuntimeIdentity(fixture)
        return coreEngine.execute(
          {
            source: 'chat',
            lane: 'execution',
            tenant_id: fixture.tenantId,
            actor: { type: 'user', id: fixture.userId },
            principal_type: 'human',
            principal_id: fixture.userId,
            active_hat_id: fixture.hatId,
            idempotency_key: `ar01-nonchat-${randomUUID()}`,
            raw_intent: { intent: 'tasks.search', payload: { query: 'No matching fixture task.' } },
          },
          {
            traceId: randomUUID(),
            authenticatedTenantId: fixture.tenantId,
            authenticatedUserId: fixture.userId,
          }
        )
      })

      expect(result.status).toBe('success')
      expect(result.action_log_id).toEqual(expect.any(String))
      const action = await withRuntimeTenant(fixture, () =>
        runtimeDb
          .selectFrom('action_log')
          .select(['status', 'intent_json'])
          .where('tenant_id', '=', fixture.tenantId)
          .where('id', '=', result.action_log_id!)
          .executeTakeFirstOrThrow()
      )
      expect(action.status).toBe('success')
      expect(action.intent_json).toMatchObject({ intent: 'tasks.search' })
      const tail = await loadCanonicalJournalTailState(fixture, result.action_log_id!)
      expect(tail.timelineEvents).toHaveLength(0)
      expect(tail.auditEvents).toHaveLength(1)
    } finally {
      await sql`DELETE FROM public.ar01_chat_finalizer_fault WHERE tenant_id = ${fixture.tenantId}::uuid`.execute(
        atomicDb
      )
    }
  })

  it('keeps unknown usage untouched and lets the existing terminal fallback fill it idempotently', async () => {
    const fixture = await seedAtomicReplyFixture()
    const previousCounters = { cumulative_prompt_tokens: 71, cumulative_completion_tokens: 23 }
    await atomicDb
      .updateTable('agent_session_run')
      .set(previousCounters)
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.runId)
      .execute()

    const payload = replyPayload(fixture, 'Usage is initially unknown.')
    const toolCallId = `manual-${randomUUID()}`
    const stepId = await beginReplyStep(fixture, payload, toolCallId)
    const action = await seedManualActionLog(fixture, payload)
    const authority = replyAuthority(fixture, stepId, toolCallId, null)
    const finalized = await withRuntimeTenant(fixture, async () => {
      await assertRuntimeIdentity(fixture)
      return chatTurnLifecycleService.finalizeAssistantReply({
        tenantId: fixture.tenantId,
        turnId: fixture.turnId,
        sessionId: fixture.sessionId,
        runId: fixture.runId,
        content: 'Usage is initially unknown.',
        commitAuthority: authority,
        actionLogId: action.id,
        idempotencyKey: action.idempotencyKey,
      })
    })
    expect(finalized.kind).toBe('created')
    expect(await loadAtomicReplyState(fixture)).toMatchObject({
      run: previousCounters,
      messages: [{ content: 'Usage is initially unknown.' }],
      deliveredEvents: [{ id: expect.any(String) }],
    })

    const state = buildReplyRuntimeState(fixture)
    state.toolCallsExecuted = 1
    const recoveredUsage = { prompt_tokens: 31, completion_tokens: 9 }
    await finishPostCommitClosure(fixture, state, recoveredUsage)
    const afterFallback = await loadAtomicReplyState(fixture)
    expect(afterFallback.run).toMatchObject({
      cumulative_prompt_tokens: recoveredUsage.prompt_tokens,
      cumulative_completion_tokens: recoveredUsage.completion_tokens,
    })
    expect(afterFallback.deliveredEvents).toHaveLength(1)

    await finishPostCommitClosure(fixture, state, recoveredUsage)
    expect(await loadAtomicReplyState(fixture)).toEqual(afterFallback)
  })

  it.each(['message', 'turn', 'usage', 'step', 'delivered_event', 'run_finish'] as const)(
    'rolls back every finalizer write if the database faults at %s, then permits retry',
    async (stage) => {
      const fixture = await seedAtomicReplyFixture()
      const payload = replyPayload(fixture, `Retry after ${stage}.`)
      const toolCallId = `fault-${stage}-${randomUUID()}`
      const stepId = await beginReplyStep(fixture, payload, toolCallId)
      const action = await seedManualActionLog(fixture, payload)
      const before = await loadAtomicReplyState(fixture)
      await sql`
        INSERT INTO public.ar01_chat_finalizer_fault (run_id, session_id, stage)
        VALUES (${fixture.runId}, ${fixture.sessionId}, ${stage})
      `.execute(atomicDb)

      await expect(
        withRuntimeTenant(fixture, async () => {
          await assertRuntimeIdentity(fixture)
          return chatTurnLifecycleService.finalizeAssistantReply({
            tenantId: fixture.tenantId,
            turnId: fixture.turnId,
            sessionId: fixture.sessionId,
            runId: fixture.runId,
            content: `Retry after ${stage}.`,
            commitAuthority: replyAuthority(fixture, stepId, toolCallId, {
              prompt_tokens: 37,
              completion_tokens: 12,
            }),
            actionLogId: action.id,
            idempotencyKey: action.idempotencyKey,
          })
        })
      ).rejects.toThrow(`AR01_FINALIZER_FAULT:${stage}`)

      expect(await loadAtomicReplyState(fixture)).toEqual(before)
      await sql`DELETE FROM public.ar01_chat_finalizer_fault WHERE run_id = ${fixture.runId}`.execute(
        atomicDb
      )

      const retry = await withRuntimeTenant(fixture, async () => {
        await assertRuntimeIdentity(fixture)
        return chatTurnLifecycleService.finalizeAssistantReply({
          tenantId: fixture.tenantId,
          turnId: fixture.turnId,
          sessionId: fixture.sessionId,
          runId: fixture.runId,
          content: `Retry after ${stage}.`,
          commitAuthority: replyAuthority(fixture, stepId, toolCallId, {
            prompt_tokens: 37,
            completion_tokens: 12,
          }),
          actionLogId: action.id,
          idempotencyKey: action.idempotencyKey,
        })
      })
      expect(retry.kind).toBe('created')
      expect(await loadAtomicReplyState(fixture)).toMatchObject({
        turn: { status: 'completed' },
        run: {
          cumulative_prompt_tokens: 37,
          cumulative_completion_tokens: 12,
          stop_reason: 'chat_message_create',
        },
        messages: [{ content: `Retry after ${stage}.` }],
        deliveredEvents: [{ id: expect.any(String) }],
      })
    }
  )

  it('replays only under the current lease generation and refuses the prior owner', async () => {
    const fixture = await seedAtomicReplyFixture()
    const usage = { prompt_tokens: 53, completion_tokens: 21 }
    const first = await callCanonicalChatReply(fixture, 'Exactly once.', usage)
    expect(JSON.parse(first.raw).status).toBe('success')
    const committed = await loadAtomicReplyState(fixture)
    const newOwner = `ar01-takeover-${randomUUID()}`
    const newGeneration = fixture.leaseGeneration + 1
    await atomicDb
      .updateTable('agent_session_run')
      .set({
        lease_owner: newOwner,
        lease_generation: newGeneration,
        lease_expires_at: new Date(Date.now() + 60_000),
      })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.runId)
      .execute()

    const currentOwnerReplay = await callCanonicalChatReply(fixture, 'Exactly once.', usage, {
      leaseOwner: newOwner,
      leaseGeneration: newGeneration,
      stepId: first.stepId,
      toolCallId: first.toolCallId,
    })
    expect(JSON.parse(currentOwnerReplay.raw)).toMatchObject({
      status: 'success',
      runtime_wait: { stepSettled: true, stepId: first.stepId },
    })
    const staleOwnerReplay = await callCanonicalChatReply(fixture, 'Exactly once.', usage, {
      leaseOwner: fixture.leaseOwner,
      leaseGeneration: fixture.leaseGeneration,
      stepId: first.stepId,
      toolCallId: first.toolCallId,
    })
    expect(staleOwnerReplay.raw).toContain('CHAT_RUN_COMMIT_REPLAY_REFUSED')
    const after = await loadAtomicReplyState(fixture)
    expect(after.messages).toEqual(committed.messages)
    expect(after.deliveredEvents).toEqual(committed.deliveredEvents)
    expect(after.run.cumulative_prompt_tokens).toBe(usage.prompt_tokens)
    expect(after.run.cumulative_completion_tokens).toBe(usage.completion_tokens)
    expect(after.steps[0]?.status).toBe('completed')
  })

  it('stores shown thinking on the reply row alone, and no model-facing reader returns it', async () => {
    const ms: Record<string, number> = {}
    // The path of the new chat, from its own delivery down to the committed row.
    const reply = async (name: string, content: string, thinking?: string) => {
      const fixture = await seedAtomicReplyFixture()
      const run = await atomicDb.updateTable('agent_session_run').set({ tool_scope_snapshot_json: {
        schema: 'canonical_agent_tool_scope_snapshot.v1', source_type: 'chat', chat_tool_surface: 'two_rail',
        withheld_tools: [], tools: [{ name: 'chat_message_create', status: 'available' }],
      } }).where('id', '=', fixture.runId).returningAll().executeTakeFirstOrThrow()
      const owner = { db: runtimeDb, ...fixture, sessionVersion: 1, run, session: {}, input: { agentId: fixture.agentId } }
      const started = performance.now()
      const committed = await withRuntimeTenant(fixture, () =>
        commitAnswer(owner as never, async () => undefined, content, { thinking }))
      ms[name] = Math.round(performance.now() - started)
      return { fixture, committed }
    }
    // The longest thinking stored so far had 169,524 characters. Nothing is cut.
    const long = 'Quarzwortgedanke ' + 'Der Beleg nennt den Termin. '.repeat(6_100)
    await reply('warm', 'Warm-up reply.')
    await reply('without', 'Zirkonwort in the visible reply.')
    const { fixture, committed } = await reply('with', 'Zirkonwort in the visible reply.', long)
    await reply('without_again', 'Zirkonwort in the visible reply.')
    console.log('reply commit ms', ms)

    const rows = async (query: ReturnType<typeof sql>) => JSON.stringify((await query.execute(atomicDb)).rows)
    const stored = await atomicDb.selectFrom('chat_messages').select(['id', 'reasoning_content'])
      .where('chat_turn_id', '=', fixture.turnId).where('role', '=', 'assistant').executeTakeFirstOrThrow()
    expect(stored.reasoning_content).toBe(long)
    expect(committed).toMatchObject({ text: 'Zirkonwort in the visible reply.', actionLogId: expect.any(String) })
    for (const table of ['agent_session_step', 'action_log', 'agent_session_event', 'agent_session_pending_event',
      'agent_session_progress_event', 'agent_session_context_block'])
      expect([table, (await rows(sql`SELECT to_jsonb(t) FROM ${sql.table(table)} t WHERE tenant_id = ${fixture.tenantId}::uuid`))
        .includes('Quarzwortgedanke')]).toEqual([table, false])

    const embed = vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockRejectedValue(new Error('no provider in this test'))
    try {
      await runWithDatabaseTenantContext({ tenantId: fixture.tenantId, userId: fixture.userId, tenantRole: 'user', isPlatformAdmin: false }, async () => {
        const reader = new ChatReadGatewayService(runtimeDb)
        const search = (question: string) => reader.topicSearch({ tenantId: fixture.tenantId, ownerUserId: fixture.userId, question })
        const visible = await search('Zirkonwort')
        expect(visible.threads).toHaveLength(1)
        expect(JSON.stringify(visible)).not.toContain('Quarzwortgedanke')
        expect((await search('Quarzwortgedanke')).threads).toHaveLength(0)
        // The owner's own reload still carries it.
        const reloaded = await chatService.listMessages(fixture.threadId, fixture.tenantId, fixture.userId)
        expect(reloaded.find(message => message.id === stored.id)?.reasoning_content).toBe(long)
      })
    } finally { embed.mockRestore() }
  })

  describe('a finished answer whose delivery fails', () => {
    const text = 'The finished answer of this turn.'
    const read = (...sourceRefs: string[]) => ({ sourceRefs, wikiReads: [], noteBodies: [], dealReceipts: [] })
    /** Another private chat of the same owner, as a source the turn really read. */
    async function readChat(fixture: AtomicReplyFixture) {
      const id = randomUUID()
      await sql`INSERT INTO public.chat_threads SELECT (jsonb_populate_record(t, jsonb_build_object('id', ${id}::uuid,
        'title', 'Read chat', 'last_agent_session_id', NULL, 'last_agent_run_id', NULL, 'last_processed_user_message_id', NULL))).*
        FROM public.chat_threads t WHERE t.id = ${fixture.threadId}::uuid`.execute(atomicDb)
      return { id, ref: 'chat_thread:' + id }
    }
    async function finished() {
      const fixture = await seedAtomicReplyFixture()
      const run = await atomicDb.updateTable('agent_session_run').set({ tool_scope_snapshot_json: {
        schema: 'canonical_agent_tool_scope_snapshot.v1', source_type: 'chat', chat_tool_surface: 'two_rail',
        withheld_tools: [], tools: [{ name: 'chat_message_create', status: 'available' }],
      } }).where('id', '=', fixture.runId).returningAll().executeTakeFirstOrThrow()
      // The chat start pins the owner prompt to the turn before the first model call. Without it nothing is recovered.
      await withRuntimeTenant(fixture, () => pinSourceTurnOwnerPrompt(runtimeDb, { tenantId: fixture.tenantId, threadId: fixture.threadId,
        turnId: fixture.turnId, sessionId: fixture.sessionId, actorUserId: fixture.userId, sourceMessageId: fixture.userMessageId }, 'Owner prompt'))
      return { fixture, owner: { db: runtimeDb, ...fixture, sessionVersion: 1, run, session: {}, input: { agentId: fixture.agentId } } as never }
    }
    const recover = (fixture: AtomicReplyFixture, error: unknown, reason: 'worker_failed' | 'stale_progress_timeout' = 'worker_failed') =>
      withRuntimeTenant(fixture, () => new AiEmployeeChatRunRecoveryService(runtimeDb).finalizeChatRun({
        tenantId: fixture.tenantId, threadId: fixture.threadId, turnId: fixture.turnId, sessionId: fixture.sessionId,
        runId: fixture.runId, reason, runtimeFailure: { original_error: { name: 'Error', message: error instanceof Error ? error.message : '' } },
      }))

    /** What the server says about the recovered answer stands beside it, never in its words. */
    const serverNotes = async (fixture: AtomicReplyFixture) => (await sql<{ notes: string | null }>`SELECT message_params->>'server_notes' AS notes
      FROM public.chat_messages WHERE chat_turn_id = ${fixture.turnId} AND role = 'assistant'`.execute(atomicDb)).rows[0]?.notes

    it.each(['source check', 'lease check', 'message', 'turn', 'step', 'run_finish', 'restart'] as const)(
      'still arrives once, without another model call, after a failure at: %s', async stage => {
        const { fixture, owner } = await finished()
        const evidence = read((await readChat(fixture)).ref)
        const fault = ['message', 'turn', 'step', 'run_finish'].includes(stage)
        if (fault) await sql`INSERT INTO public.ar01_chat_finalizer_fault (run_id, session_id, stage)
          VALUES (${fixture.runId}, ${fixture.sessionId}, ${stage})`.execute(atomicDb)
        const broken = (at: string) => async () => { if (stage === at) throw new Error('connection lost') }
        if (stage === 'restart') {
          await withRuntimeTenant(fixture, () => saveAnswer(owner, text, { evidence }))
          await atomicDb.updateTable('agent_session_run').set({ lease_expires_at: new Date(Date.now() - 1_000) })
            .where('id', '=', fixture.runId).execute()
          await runWithDatabaseTenantContext({ tenantId: fixture.tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
            () => recoverInterruptedAgentRunSteps({ db: runtimeDb, tenantId: fixture.tenantId }))
          await recover(fixture, undefined, 'stale_progress_timeout')
        } else {
          const error = await withRuntimeTenant(fixture, () => commitAnswer(owner, broken('lease check'), text,
            { evidence, beforeCommit: broken('source check') })).then(() => undefined, reason => reason)
          expect(error).toBeInstanceOf(Error)
          expect((await loadAtomicReplyState(fixture)).messages).toEqual([])
          if (fault) await sql`DELETE FROM public.ar01_chat_finalizer_fault WHERE run_id = ${fixture.runId}`.execute(atomicDb)
          await recover(fixture, error)
        }
        const state = await loadAtomicReplyState(fixture)
        expect(state.messages).toEqual([{ id: expect.any(String), content: expect.stringContaining(text) }])
        expect(state.turn).toMatchObject({ status: 'completed', final_message_id: state.messages[0]!.id })
        // A late writer or a second recovery cannot add another answer.
        await withRuntimeTenant(fixture, () => commitAnswer(owner, async () => undefined, 'Another answer.', {})).catch(() => undefined)
        await recover(fixture, undefined)
        expect((await loadAtomicReplyState(fixture)).messages).toEqual(state.messages)
      })

    // An entry it cites had been replaced, so the answer waited for one more round that never came.
    it.each([['the provider failed', new Error('provider down'), true], ['the process ended', undefined, true],
      ['a source was blocked meanwhile', new Error('provider down'), false]] as const)(
      'arrives once after waiting for a round, when %s', async (_, failure, delivered) => {
        const { fixture, owner } = await finished()
        const chat = await readChat(fixture)
        await expect(withRuntimeTenant(fixture, () => commitAnswer(owner, async () => undefined, text,
          { evidence: read(chat.ref), beforeCommit: async () => { throw new AnswerNeedsRound() } }))).rejects.toThrow('CHAT_ANSWER_NEEDS_ROUND')
        expect((await loadAtomicReplyState(fixture)).messages).toEqual([])
        if (!delivered) await atomicDb.insertInto('object_ref').values({ tenant_id: fixture.tenantId, object_type: 'chat_thread',
          object_id: chat.id, source_kind: 'user_created', source_hash: 'b'.repeat(64), visibility_scope: 'tenant', no_ai_usage: true } as never).execute()
        await recover(fixture, failure)
        const state = await loadAtomicReplyState(fixture)
        // Where nothing of it may be shown, the server's sentence is a line of the system and no answer of hers.
        expect(state.messages.map(message => message.content)).toEqual(delivered ? [text] : [])
        expect(await serverNotes(fixture)).toBe(delivered ? '["newer_version"]' : undefined)
        // Neither the round that comes late nor a second recovery adds another answer.
        await withRuntimeTenant(fixture, () => commitAnswer(owner, async () => undefined, 'The answer of the late round.', {})).catch(() => undefined)
        await recover(fixture, failure)
        expect((await loadAtomicReplyState(fixture)).messages).toEqual(state.messages)
      })

    it.each([['the turn itself', true], ['someone else', false]] as const)(
      'arrives without the card of a task that was deleted meanwhile by %s: %s', async (_, own) => {
        const { fixture, owner } = await finished()
        const [gone, kept] = [randomUUID(), randomUUID()]
        for (const id of [gone, kept]) {
          await sql`INSERT INTO public.task (id, tenant_id, hat_id, title) VALUES (${id}, ${fixture.tenantId}, ${fixture.hatId}, 'Read task')`.execute(atomicDb)
          await sql`INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_kind, source_hash, visibility_scope)
            VALUES (${fixture.tenantId}, 'task', ${id}, 'user_created', ${'c'.repeat(64)}, 'tenant') ON CONFLICT DO NOTHING`.execute(atomicDb)
        }
        const card = (id: string) => ({ tool: 'workspace_read', entity_type: 'task', entity_id: 'task:' + id, ref: 'task:' + id, evidence_ids: ['task:' + id], title: 'Read task' })
        await expect(withRuntimeTenant(fixture, () => commitAnswer(owner, async () => undefined, text,
          { evidence: read('task:' + gone, 'task:' + kept), beforeCommit: async () => { throw new AnswerNeedsRound() } }))).rejects.toThrow('CHAT_ANSWER_NEEDS_ROUND')
        await sql`UPDATE public.agent_session_step SET normalized_input_json = normalized_input_json || ${JSON.stringify({ sources: [card(gone), card(kept)] })}::jsonb
          WHERE run_id = ${fixture.runId} AND tool_key = 'chat_message_create'`.execute(atomicDb)
        await withRuntimeTenant(fixture, async () => {
          const call = { db: runtimeDb, sessionId: fixture.sessionId, runId: fixture.runId, tenantId: fixture.tenantId,
            runLeaseOwner: fixture.leaseOwner, runLeaseGeneration: fixture.leaseGeneration, toolCallId: 'delete', toolKey: 'task_delete' }
          const stepId = await beginStepRecord({ ...call, stepIndex: 2, inputJson: {}, normalizedInputJson: {} }, { startedAt: new Date() })
          await sql`UPDATE public.task SET deleted_at = clock_timestamp() WHERE id = ${gone}`.execute(atomicDb)
          await sql`UPDATE public.object_ref SET deleted_at = clock_timestamp() WHERE object_type = 'task' AND object_id = ${gone}`.execute(atomicDb)
          await settleStepRecord({ ...call, stepId, resultStatus: 'success', latencyMs: 1, actionLogId: null, errorJson: null,
            resultJson: { tool_result: JSON.stringify({ status: 'deleted', task_id: own ? gone : kept }) } })
        })
        await recover(fixture, new Error('provider down'))
        const { rows: [message] } = await sql<{ content: string; sources: unknown }>`SELECT content, sources FROM public.chat_messages
          WHERE chat_turn_id = ${fixture.turnId} AND role = 'assistant'`.execute(atomicDb)
        expect(message?.content === text).toBe(own)
        expect(JSON.stringify(message?.sources ?? [])).not.toContain(gone)
        expect(JSON.stringify(message?.sources ?? []).includes(kept)).toBe(own)
      })

    it.each(['refused by the last check', 'source gone before the recovery', 'source blocked for AI before the recovery'])('stays hidden when it is %s', async reason => {
      const { fixture, owner } = await finished()
      const refused = reason.startsWith('refused')
      const chat = await readChat(fixture)
      const evidence = reason.startsWith('source gone') ? read('task:' + randomUUID()) : read(chat.ref)
      const failure = new Error(refused ? 'SDK_SOURCE_NOT_AUTHORIZED' : 'connection lost')
      await expect(withRuntimeTenant(fixture, () => commitAnswer(owner, async () => undefined, text,
        { evidence, beforeCommit: async () => { throw failure } }))).rejects.toBe(failure)
      if (reason.startsWith('source blocked')) await atomicDb.insertInto('object_ref').values({ tenant_id: fixture.tenantId,
        object_type: 'chat_thread', object_id: chat.id, source_kind: 'user_created', source_hash: 'a'.repeat(64),
        visibility_scope: 'tenant', no_ai_usage: true } as never).execute()
      await recover(fixture, failure)
      const { messages, turn } = await loadAtomicReplyState(fixture)
      // The refusal is said by the system alone.
      expect(messages).toEqual([])
      expect(turn).toMatchObject({ status: 'failed', final_message_id: expect.any(String) })
    })

    it.each([['succeeded', false], ['failed', true], ['never started', true]] as const)(
      'arrives although the memory save beside it %s, its claim is corrected: %s', async (state, corrected) => {
        const { fixture, owner } = await finished()
        const saved = await withRuntimeTenant(fixture, () => saveAnswer(owner, text, { evidence: read(), beside: ['memory'] }))
        if (state !== 'never started') await withRuntimeTenant(fixture, async () => {
          const call = { db: runtimeDb, sessionId: fixture.sessionId, runId: fixture.runId, tenantId: fixture.tenantId,
            runLeaseOwner: fixture.leaseOwner, runLeaseGeneration: fixture.leaseGeneration, toolCallId: 'memory', toolKey: 'knowledge_remember' }
          const stepId = await beginStepRecord({ ...call, stepIndex: 2, inputJson: {}, normalizedInputJson: {} }, { startedAt: new Date() })
          await settleStepRecord({ ...call, stepId, resultStatus: corrected ? 'error' : 'success', resultJson: {}, latencyMs: 1, actionLogId: null, errorJson: null })
        })
        await withRuntimeTenant(fixture, () => saved.close(corrected ? 'CHAT_REPLY_PENDING' : 'CHAT_ANSWER_UNCHECKED'))
        await recover(fixture, new Error('connection lost'))
        const { messages } = await loadAtomicReplyState(fixture)
        expect(messages.map(message => message.content)).toEqual([text])
        expect(Boolean((await serverNotes(fixture))?.includes('save_unconfirmed'))).toBe(corrected)
      })
  })

  it('lets a previously committed cancellation beat a pending assistant finalization', async () => {
    const fixture = await seedAtomicReplyFixture()
    const payload = replyPayload(fixture, 'This must not become visible.')
    const toolCallId = `cancel-${randomUUID()}`
    const stepId = await beginReplyStep(fixture, payload, toolCallId)
    const action = await seedManualActionLog(fixture, payload)
    await atomicDb
      .updateTable('chat_turn')
      .set({
        status: 'cancelled',
        terminal_reason: 'cancelled_by_user',
        cancel_requested_at: new Date(),
        completed_at: new Date(),
        active_run_id: null,
      })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.turnId)
      .execute()
    const before = await loadAtomicReplyState(fixture)
    const result = await withRuntimeTenant(fixture, async () => {
      await assertRuntimeIdentity(fixture)
      return chatTurnLifecycleService.finalizeAssistantReply({
        tenantId: fixture.tenantId,
        turnId: fixture.turnId,
        sessionId: fixture.sessionId,
        runId: fixture.runId,
        content: 'This must not become visible.',
        commitAuthority: replyAuthority(fixture, stepId, toolCallId, {
          prompt_tokens: 17,
          completion_tokens: 5,
        }),
        actionLogId: action.id,
        idempotencyKey: action.idempotencyKey,
      })
    })
    expect(result).toMatchObject({ kind: 'cancelled', message: null })
    expect(await loadAtomicReplyState(fixture)).toEqual(before)
  })

  it('refuses a stale lease before any reply write', async () => {
    const fixture = await seedAtomicReplyFixture()
    const payload = replyPayload(fixture, 'A stale owner cannot finalize.')
    const toolCallId = `stale-${randomUUID()}`
    const stepId = await beginReplyStep(fixture, payload, toolCallId)
    const action = await seedManualActionLog(fixture, payload)
    await atomicDb
      .updateTable('agent_session_run')
      .set({
        lease_owner: `ar01-current-${randomUUID()}`,
        lease_generation: fixture.leaseGeneration,
        lease_expires_at: new Date(Date.now() + 60_000),
      })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.runId)
      .execute()
    const before = await loadAtomicReplyState(fixture)

    await expect(
      withRuntimeTenant(fixture, async () => {
        await assertRuntimeIdentity(fixture)
        return chatTurnLifecycleService.finalizeAssistantReply({
          tenantId: fixture.tenantId,
          turnId: fixture.turnId,
          sessionId: fixture.sessionId,
          runId: fixture.runId,
          content: 'A stale owner cannot finalize.',
          commitAuthority: replyAuthority(fixture, stepId, toolCallId, {
            prompt_tokens: 17,
            completion_tokens: 5,
          }),
          actionLogId: action.id,
          idempotencyKey: action.idempotencyKey,
        })
      })
    ).rejects.toThrow()
    expect(await loadAtomicReplyState(fixture)).toEqual(before)
  })

  it('refuses a stale generation before any reply write', async () => {
    const fixture = await seedAtomicReplyFixture()
    const payload = replyPayload(fixture, 'A stale generation cannot finalize.')
    const toolCallId = `stale-generation-${randomUUID()}`
    const stepId = await beginReplyStep(fixture, payload, toolCallId)
    const action = await seedManualActionLog(fixture, payload)
    await atomicDb
      .updateTable('agent_session_run')
      .set({ lease_generation: fixture.leaseGeneration + 1 })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.runId)
      .execute()
    const before = await loadAtomicReplyState(fixture)

    await expect(
      withRuntimeTenant(fixture, async () => {
        await assertRuntimeIdentity(fixture)
        return chatTurnLifecycleService.finalizeAssistantReply({
          tenantId: fixture.tenantId,
          turnId: fixture.turnId,
          sessionId: fixture.sessionId,
          runId: fixture.runId,
          content: 'A stale generation cannot finalize.',
          commitAuthority: replyAuthority(fixture, stepId, toolCallId, {
            prompt_tokens: 17,
            completion_tokens: 5,
          }),
          actionLogId: action.id,
          idempotencyKey: action.idempotencyKey,
        })
      })
    ).rejects.toThrow()
    expect(await loadAtomicReplyState(fixture)).toEqual(before)
  })

  it('refuses an expired lease before any reply write', async () => {
    const fixture = await seedAtomicReplyFixture()
    const payload = replyPayload(fixture, 'An expired owner cannot finalize.')
    const toolCallId = `expired-${randomUUID()}`
    const stepId = await beginReplyStep(fixture, payload, toolCallId)
    const action = await seedManualActionLog(fixture, payload)
    await atomicDb
      .updateTable('agent_session_run')
      .set({ lease_expires_at: new Date(Date.now() - 60_000) })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.runId)
      .execute()
    const before = await loadAtomicReplyState(fixture)

    await expect(
      withRuntimeTenant(fixture, async () => {
        await assertRuntimeIdentity(fixture)
        return chatTurnLifecycleService.finalizeAssistantReply({
          tenantId: fixture.tenantId,
          turnId: fixture.turnId,
          sessionId: fixture.sessionId,
          runId: fixture.runId,
          content: 'An expired owner cannot finalize.',
          commitAuthority: replyAuthority(fixture, stepId, toolCallId, {
            prompt_tokens: 17,
            completion_tokens: 5,
          }),
          actionLogId: action.id,
          idempotencyKey: action.idempotencyKey,
        })
      })
    ).rejects.toThrow()
    expect(await loadAtomicReplyState(fixture)).toEqual(before)
  })
})
