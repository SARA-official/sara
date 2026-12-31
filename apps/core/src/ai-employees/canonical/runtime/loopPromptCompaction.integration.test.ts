import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { createTenantContextTestDb, createTestDb } from '../../../tests/heartbeat/test-fixtures'
import { loadCanonicalAgentChatContext } from '../sources/chat/context'

import {
  CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
  serializeReferenceStore,
} from '../tools/executor/references'
import { createCanonicalAgentToolReferenceStore } from './loopPromptCompaction'

import { chatMessageReplayFingerprint } from './loopToolSupport'

const db = createTestDb()
const tenantDb = createTenantContextTestDb()
const tenantId = randomUUID()
const agentId = randomUUID()
const threadId = randomUUID()
const sessionId = randomUUID()
const loopRunId = randomUUID()
const targetMessageId = randomUUID()
const followupMessageId = randomUUID()
const researchRunId = randomUUID()
const oldThreadId = randomUUID()
const oldSessionId = randomUUID()
const oldTargetMessageId = randomUUID()
const oldBlockId = randomUUID()
let userId = ''

const completeBody = 'Original retained evidence: exact bytes, revision, and hash.'
const emptyRuntimeReferenceSnapshot = serializeReferenceStore(
  createCanonicalAgentToolReferenceStore()
)
const unchangedRuntimeReferences = {
  schema: CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
  snapshot_kind: 'unchanged',
  canonical_snapshot_hash: createHash('sha256')
    .update(JSON.stringify(emptyRuntimeReferenceSnapshot))
    .digest('hex'),
}

function agentRow(now: Date) {
  return {
    id: agentId,
    tenant_id: tenantId,
    name: 'ar05-compaction-proof',
    agent_key: `ar05-compaction-proof-${agentId}`,
    display_name: 'AR05 Compaction Proof',
    role: 'communicator',
    capabilities: [],
    active_projects: [],
    status: 'active' as const,
    default_role_id: null,
    policy_id: null,
    personality_profile_id: null,
    llm_profile_id: null,
    created_by: 'system' as const,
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
    created_at: now,
    updated_at: now,
  }
}

async function insertChatShell(input: {
  threadId: string
  sessionId: string
  runId?: string
  title: string
  now: Date
}) {
  await db
    .insertInto('chat_threads')
    .values({
      id: input.threadId,
      tenant_id: tenantId,
      context_type: 'none',
      context_id: null,
      detected_entities: [],
      hat_id: null,
      current_mode: 'research',
      title: input.title,
      is_archived: false,
      assigned_agent_id: agentId,
      agent_loop_version: 'canonical',
      last_agent_session_id: null,
      last_agent_run_id: null,
      last_processed_user_message_id: null,
      agent_status: 'processing',
      agent_status_updated_at: input.now,
      owner_user_id: userId,
      visibility: 'private',
      created_at: input.now,
      updated_at: input.now,
    })
    .execute()
  await db
    .insertInto('agent_session')
    .values({
      id: input.sessionId,
      tenant_id: tenantId,
      session_type: 'chat',
      source_entity_type: 'chat_thread',
      source_entity_id: input.threadId,
      agent_id: agentId,
      agent_loop_version: 'canonical',
      policy_id: null,
      model_id: null,
      status: 'active',
      decision_state: 'waiting_for_ai',
      awaiting_input: false,
      last_prompt_hash: null,
      last_action_log_id: null,
      next_recheck_at: null,
      lock_status: 'processing',
      session_version: 1,
      active_run_id: null,
      lock_acquired_at: input.now,
      lock_expires_at: new Date(input.now.getTime() + 60_000),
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
      created_at: input.now,
      updated_at: input.now,
    })
    .execute()
  await db
    .updateTable('chat_threads')
    .set({ last_agent_session_id: input.sessionId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', input.threadId)
    .execute()
  if (input.runId) {
    await db
      .insertInto('agent_session_run')
      .values({
        id: input.runId,
        session_id: input.sessionId,
        tenant_id: tenantId,
        run_type: 'manual',
        execution_mode: 'native',
        agent_loop_version: 'canonical',
        decision_state_before: null,
        decision_state_after: 'waiting_for_ai',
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
        lease_owner: null,
        lease_expires_at: null,
        lease_generation: 0,
        started_at: input.now,
        finished_at: null,
        created_at: input.now,
        updated_at: input.now,
      })
      .execute()
    await db
      .updateTable('agent_session')
      .set({ active_run_id: input.runId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', input.sessionId)
      .execute()
    await db
      .updateTable('chat_threads')
      .set({ last_agent_run_id: input.runId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', input.threadId)
      .execute()
  }
}

async function insertChatMessage(input: {
  id: string
  threadId: string
  sessionId: string
  runId?: string | null
  content: string
  createdAt: Date
}) {
  await db
    .insertInto('chat_messages')
    .values({
      id: input.id,
      thread_id: input.threadId,
      role: 'user',
      content: input.content,
      reasoning_content: null,
      used_snippets: [],
      sources: [],
      agent_session_id: input.sessionId,
      agent_session_run_id: input.runId ?? null,
      chat_turn_id: null,
      ai_context_enabled: true,
      ai_context_toggled_at: null,
      ai_context_toggled_by: null,
      created_at: input.createdAt,
    })
    .execute()
}

describe('Evidence Research compaction and exact-source reopen on Schema V1', () => {
  beforeAll(async () => {
    const authUser = await sql<{
      id: string
    }>`SELECT id FROM auth.users ORDER BY created_at LIMIT 1`
      .execute(db)
      .then((result) => result.rows[0])
    if (!authUser) throw new Error('The V1 compaction integration requires one auth user fixture.')
    userId = authUser.id
    const now = new Date()
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `ar05-compaction-${tenantId.slice(0, 8)}` })
      .execute()
    await db.insertInto('agent').values(agentRow(now)).execute()
    await insertChatShell({
      threadId,
      sessionId,
      runId: loopRunId,
      title: 'AR05 exact source compaction proof',
      now,
    })
    await insertChatShell({
      threadId: oldThreadId,
      sessionId: oldSessionId,
      title: 'AR05 generation-one compatibility fixture',
      now,
    })
  })

  afterAll(async () => {
    try {
      await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    } finally {
      await tenantDb.destroy()
      await db.destroy()
    }
  })

  it('authorizes a late continuation covered answer without widening its source history cutoff', async () => {
    const now = new Date()
    const sourceAt = new Date(now.getTime() - 30_000)
    const answerAt = new Date(now.getTime() - 20_000)
    const localThreadId = randomUUID(), localSessionId = randomUUID(), originalRunId = randomUUID()
    const humanId = randomUUID(), answerId = randomUUID(), turnId = randomUUID(), pendingId = randomUUID()
    const checkpointId = randomUUID(), retainedId = randomUUID(), foreignId = randomUUID()
    await sql`INSERT INTO public.user_roles (id, user_id, tenant_id, role, assigned_by, assigned_at)
      VALUES (${randomUUID()}, ${userId}, ${tenantId}, 'user', NULL, ${now})
      ON CONFLICT DO NOTHING`.execute(db)
    await insertChatShell({ threadId: localThreadId, sessionId: localSessionId, runId: originalRunId,
      title: 'Late continuation replay authorization', now: sourceAt })
    for (const [id, localThread, content, createdAt] of [
      [humanId, localThreadId, 'Original human request', sourceAt],
      [retainedId, localThreadId, 'Earlier covered answer', new Date(answerAt.getTime() - 1_000)],
      [answerId, localThreadId, 'The original completed answer', answerAt],
      [foreignId, oldThreadId, 'Foreign thread covered reference', answerAt],
    ] as const) {
      await insertChatMessage({ id, threadId: localThread, sessionId: localSessionId,
        runId: id === humanId ? null : originalRunId, content, createdAt })
      if (id !== humanId) await db.updateTable('chat_messages').set({ role: 'assistant' })
        .where('id', '=', id).execute()
    }
    await db.insertInto('chat_turn').values({ id: turnId, tenant_id: tenantId, thread_id: localThreadId,
      user_message_id: humanId, requested_by_user_id: userId, agent_id: agentId, agent_loop_version: 'canonical',
      agent_session_id: localSessionId, active_run_id: originalRunId, final_message_id: answerId,
      queue_job_id: null, status: 'completed', terminal_reason: 'chat_message_create', cancel_requested_at: null,
      completed_at: answerAt, created_at: sourceAt, updated_at: answerAt }).execute()
    await db.insertInto('agent_session_pending_event').values({ id: pendingId, tenant_id: tenantId,
      session_id: localSessionId, event_type: 'chat.knowledge.pending', dedupe_key: pendingId, merge_key: null,
      event_payload: { thread_id: localThreadId, chat_turn_id: turnId, origin_run_id: originalRunId,
        user_message_id: humanId, requested_by_user_id: userId, cohort: 'control',
        deadline_at: new Date(now.getTime() + 300_000).toISOString() }, created_at: now, processed_at: null }).execute()
    const savedRows = await db.selectFrom('chat_messages').selectAll().where('thread_id', '=', localThreadId)
      .orderBy('created_at', 'asc').execute()
    const tape = savedRows.map(message => ({ role: message.role, content: message.content! }))
    const metadata = { schema: 'sara.chat-sent-transcript.v1', thread_id: localThreadId, actor_user_id: userId,
      source_message_id: humanId, system_prompt: 'Stable original system prompt', owner_prefix: '', tools: [],
      messages: tape, message_metadata: savedRows.map(message => ({
        provenance: message.role === 'user' ? 'user_authored' : 'assistant_output',
        source_origin: 'persisted_chat_message', source_identity: `chat_message:${message.id}`,
        ...(message.role === 'assistant' ? { source_run_ref: `agent_session_run:${originalRunId}` } : {}),
      })), covered_messages: savedRows.map(message => ({ id: message.id, fingerprint: chatMessageReplayFingerprint(message) })),
      run_ids: [originalRunId], covered_step_ids: [], compaction_generation: 0, source_resolution_boundary: false }
    await db.insertInto('agent_session_context_block').values({ id: checkpointId, tenant_id: tenantId,
      session_id: localSessionId, block_type: 'chat_sent_transcript', generation: 0,
      content: '[Exact canonical sent transcript]', metadata, created_at: new Date(answerAt.getTime() + 1_000) }).execute()
    const prefixHash = createHash('sha256').update(JSON.stringify(tape)).digest('hex')
    const loadInput = { tenantId, chatThreadId: localThreadId, chatSourceMessageId: humanId,
      agentSessionId: localSessionId, agentId, requestedByUserId: userId }
    await runWithDatabaseTenantContext({ tenantId, userId, isPlatformAdmin: false }, async () => {
      const identity = await sql<{ current_user: string; tenant_id: string }>`
        SELECT current_user, app_current_tenant_id()::text AS tenant_id`.execute(tenantDb)
      expect(identity.rows[0]).toEqual({ current_user: 'sara_app', tenant_id: tenantId })
      const continuationInput = { ...loadInput,
        scheduledWakeClaim: { causeId: pendingId, sessionId: localSessionId } as never }
      const loaded = await loadCanonicalAgentChatContext(continuationInput, tenantDb)
      expect(loaded.knowledge_continuation?.source_message_id).toBe(humanId)
      expect(loaded.chat_source_message_id).toBe(humanId)
      // Authorization dependencies do not become new model-history/delta rows.
      expect(loaded.messages.map(message => message.id)).toEqual([humanId])
      expect(loaded.sent_transcript_checkpoint?.messages).toEqual(tape)
      expect(createHash('sha256').update(JSON.stringify(loaded.sent_transcript_checkpoint?.messages)).digest('hex')).toBe(prefixHash)
      expect(loaded.transcript_messages.filter(message => message.content === 'The original completed answer')).toHaveLength(1)
      // An ordinary foreground load retains its original cutoff and rejection behavior.
      const foreground = await loadCanonicalAgentChatContext({ ...loadInput, chatTurnId: turnId }, tenantDb)
      expect(foreground.messages.map(message => message.id)).toEqual([humanId])
      expect(foreground.sent_transcript_checkpoint).toBeNull()

      // This valid-looking dependency belongs to another thread: never resolve it as authority.
      const foreign = await db.selectFrom('chat_messages').selectAll().where('id', '=', foreignId).executeTakeFirstOrThrow()
      await db.updateTable('agent_session_context_block').set({ metadata: { ...metadata,
        covered_messages: [...metadata.covered_messages, { id: foreignId, fingerprint: chatMessageReplayFingerprint(foreign) }] } })
        .where('id', '=', checkpointId).execute()
      expect((await loadCanonicalAgentChatContext(continuationInput, tenantDb)).sent_transcript_checkpoint).toBeNull()
      await db.updateTable('agent_session_context_block').set({ metadata }).where('id', '=', checkpointId).execute()

      await db.updateTable('chat_messages').set({ content: 'Edited answer' }).where('id', '=', answerId).execute()
      expect((await loadCanonicalAgentChatContext(continuationInput, tenantDb)).sent_transcript_checkpoint).toBeNull()
      await db.updateTable('chat_messages').set({ content: 'The original completed answer', ai_context_enabled: false })
        .where('id', '=', answerId).execute()
      await expect(loadCanonicalAgentChatContext(continuationInput, tenantDb)).rejects.toThrow('KNOWLEDGE_CONTINUATION_CONTEXT_UNAVAILABLE')
      await db.updateTable('chat_messages').set({ ai_context_enabled: true }).where('id', '=', answerId).execute()
      // A missing non-final covered row reaches the checkpoint validator, not just admission.
      await db.deleteFrom('chat_messages').where('id', '=', retainedId).execute()
      expect((await loadCanonicalAgentChatContext(continuationInput, tenantDb)).sent_transcript_checkpoint).toBeNull()
    })
  })
})
