import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadCanonicalAgentChatContext } from '../../ai-employees/canonical/sources/chat/context'
import { buildChatCompactionCheckpointMetadata } from '../../ai-employees/canonical/sources/chat/compaction'
import { CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA } from '../../ai-employees/canonical/tools/executor/references'
import { createTestDb } from '../../tests/heartbeat/test-fixtures'
import {
  buildCanonicalAgentContextDeliveryManifest,
  renderCanonicalAgentContextDeliverySummary,
} from '../../toolbroker/harness/CanonicalAgentContextBuilder'
import { resetTerminalChatSessionForNextRun } from './ChatSessionRecoveryService'

const tenantId = randomUUID()
const agentId = randomUUID()
const sessionId = randomUUID()
const threadId = randomUUID()
const oldUserMessageId = randomUUID()
const oldAssistantMessageId = randomUUID()
const targetMessageId = randomUUID()
const blockId = randomUUID()
const oldUserAt = new Date('2026-07-11T12:00:00.000Z')
const oldAssistantAt = new Date('2026-07-11T12:00:01.000Z')
const cutoffAt = new Date('2026-07-11T12:00:02.000Z')
const targetAt = new Date('2026-07-11T12:00:03.000Z')
const db = createTestDb()
const checkpointDeliveryManifest = buildCanonicalAgentContextDeliveryManifest({
  generation: 1,
  items: [
    {
      id: 'context-item:recovery-source',
      generation: 1,
      layer: 'source_population',
      delivery: 'partial',
      refs: [`chat_message:${oldUserMessageId}`],
      reason_code: 'COMPACTED_TO_SUMMARY',
      recovery: {
        kind: 'unavailable',
        code: 'REOPEN_DESCRIPTOR_UNAVAILABLE',
      },
    },
  ],
})
const checkpointSummary = '[System Summary of Prior Evidence]\nInvoice evidence remains available.'
const checkpointContent = `${checkpointSummary}\n\n${renderCanonicalAgentContextDeliverySummary(
  checkpointDeliveryManifest
)}`

describe('ChatSessionRecoveryService DB lifecycle', () => {
  beforeAll(async () => {
    const now = new Date()
    const authUser = await sql<{
      id: string
    }>`SELECT id FROM auth.users ORDER BY created_at LIMIT 1`
      .execute(db)
      .then((result) => result.rows[0])
    if (!authUser) throw new Error('The DB-backed chat canary requires one existing auth user.')
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `chat-recovery-${tenantId.slice(0, 8)}` })
      .execute()
    await db
      .insertInto('agent')
      .values({
        id: agentId,
        tenant_id: tenantId,
        name: 'chat-recovery-canary',
        agent_key: `chat-recovery-${agentId}`,
        display_name: 'Chat Recovery Canary',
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
        last_processed_user_message_id: oldUserMessageId,
        agent_status: 'idle',
        agent_status_updated_at: now,
        current_mode: 'standard',
        title: 'Chat recovery canary',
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
        status: 'failed',
        decision_state: 'worker_failed',
        awaiting_input: true,
        last_prompt_hash: 'stale-prompt',
        last_action_log_id: null,
        next_recheck_at: new Date(Date.now() + 60_000),
        lock_status: 'processing',
        session_version: 1,
        active_run_id: null,
        lock_acquired_at: now,
        lock_expires_at: new Date(Date.now() + 60_000),
        last_task_snapshot_hash: null,
        last_task_snapshot_at: null,
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        compaction_generation: 1,
        last_compacted_at: null,
        failure_fingerprint: 'stale-failure',
        consecutive_failures: 3,
        last_forced_yield_reason: 'worker_failed',
        active_tool_scope_hash: null,
        focus_subtask_id: null,
        focus_subtask_title: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .insertInto('chat_messages')
      .values([
        {
          id: oldUserMessageId,
          thread_id: threadId,
          role: 'user',
          content: 'Old request that is represented by the durable summary.',
          reasoning_content: null,
          used_snippets: [],
          sources: [],
          agent_session_id: sessionId,
          agent_session_run_id: null,
          chat_turn_id: null,
          ai_context_enabled: true,
          ai_context_toggled_at: null,
          ai_context_toggled_by: null,
          created_at: oldUserAt,
        },
        {
          id: oldAssistantMessageId,
          thread_id: threadId,
          role: 'assistant',
          content: 'Old answer with invoice evidence.',
          reasoning_content: null,
          used_snippets: [],
          sources: [],
          agent_session_id: sessionId,
          agent_session_run_id: null,
          chat_turn_id: null,
          ai_context_enabled: true,
          ai_context_toggled_at: null,
          ai_context_toggled_by: null,
          created_at: oldAssistantAt,
        },
        {
          id: targetMessageId,
          thread_id: threadId,
          role: 'user',
          content: 'Continue from the compacted evidence.',
          reasoning_content: null,
          used_snippets: [],
          sources: [],
          agent_session_id: sessionId,
          agent_session_run_id: null,
          chat_turn_id: null,
          ai_context_enabled: true,
          ai_context_toggled_at: null,
          ai_context_toggled_by: null,
          created_at: targetAt,
        },
      ])
      .execute()
    const checkpointMessages = [
      {
        id: oldUserMessageId,
        role: 'user',
        content: 'Old request that is represented by the durable summary.',
        ai_context_enabled: true,
        agent_session_run_id: null,
        created_at: oldUserAt,
      },
      {
        id: oldAssistantMessageId,
        role: 'assistant',
        content: 'Old answer with invoice evidence.',
        ai_context_enabled: true,
        agent_session_run_id: null,
        created_at: oldAssistantAt,
      },
    ]
    await db
      .insertInto('agent_session_context_block')
      .values({
        id: blockId,
        session_id: sessionId,
        tenant_id: tenantId,
        block_type: 'transcript_summary',
        generation: 1,
        content: checkpointContent,
        metadata: buildChatCompactionCheckpointMetadata({
          messages: checkpointMessages,
          cutoffAt,
          runtimeReferences: {
            schema: CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
            snapshot_kind: 'canonical',
            workspace_sources: [{ entity_id: 'invoice-1', kind: 'invoice' }],
          },
          contextDeliveryManifest: checkpointDeliveryManifest,
          preservedTail: [
            {
              message: { role: 'assistant', content: 'Old answer with invoice evidence.' },
              source_identity: `chat_message:${oldAssistantMessageId}`,
              source_origin: 'persisted_chat_message',
              provenance: 'assistant_output',
            },
          ],
        }),
        created_at: cutoffAt,
      })
      .execute()
  })

  afterAll(async () => {
    await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    await db.destroy()
  })

  it('resets the existing terminal chat session in place for the next run', async () => {
    const terminal = await db
      .selectFrom('agent_session')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()

    const recovered = await resetTerminalChatSessionForNextRun({
      db: db as any,
      tenantId,
      session: terminal,
    })
    const sessions = await db
      .selectFrom('agent_session')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('source_entity_type', '=', 'chat_thread')
      .where('source_entity_id', '=', threadId)
      .execute()

    expect(recovered).toMatchObject({
      id: sessionId,
      status: 'active',
      decision_state: null,
      awaiting_input: false,
      lock_status: 'idle',
      active_run_id: null,
      failure_fingerprint: null,
      consecutive_failures: 0,
      last_forced_yield_reason: null,
      last_prompt_hash: null,
    })
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.id).toBe(sessionId)
  })

  it('reuses a valid DB checkpoint and invalidates it after a historical context toggle', async () => {
    const resumed = await loadCanonicalAgentChatContext(
      {
        tenantId,
        chatThreadId: threadId,
        chatSourceMessageId: targetMessageId,
        agentSessionId: sessionId,
        agentId,
      },
      db as any
    )

    expect(resumed.transcript_messages).toEqual([
      {
        role: 'system',
        content: checkpointContent,
      },
      { role: 'assistant', content: 'Old answer with invoice evidence.' },
      { role: 'user', content: 'Continue from the compacted evidence.' },
    ])
    expect(resumed.runtime_reference_entries).toEqual([
      expect.objectContaining({
        schema: CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
        snapshot_kind: 'canonical',
      }),
    ])
    expect(resumed.context_delivery_manifest).toMatchObject({
      generation: 1,
      source_item_count: 1,
      partial_count: 1,
    })
    expect(resumed.context_delivery_manifest?.items[0]).toMatchObject({
      delivery: 'partial',
      recovery: {
        kind: 'unavailable',
        code: 'REOPEN_DESCRIPTOR_UNAVAILABLE',
      },
    })
    expect(resumed.verified_facts_bundle).toContainEqual({
      content: checkpointSummary,
      ref: null,
      trust: 'system_derived',
    })
    expect(resumed.transcript_compaction_sources).toEqual([
      expect.objectContaining({
        origin: 'persisted_compaction_summary',
      }),
      expect.objectContaining({
        source_identity: `chat_message:${oldAssistantMessageId}`,
        origin: 'persisted_chat_message',
        provenance: 'assistant_output',
      }),
      expect.objectContaining({
        source_identity: `chat_message:${targetMessageId}`,
      }),
    ])
    expect(JSON.stringify(resumed.verified_facts_bundle)).not.toContain(
      '[CONTEXT DELIVERY RECEIPT;'
    )

    await db
      .updateTable('chat_messages')
      .set({ ai_context_enabled: false })
      .where('id', '=', oldUserMessageId)
      .execute()
    const invalidated = await loadCanonicalAgentChatContext(
      {
        tenantId,
        chatThreadId: threadId,
        chatSourceMessageId: targetMessageId,
        agentSessionId: sessionId,
        agentId,
      },
      db as any
    )

    expect(invalidated.transcript_messages).not.toContainEqual(
      expect.objectContaining({
        role: 'system',
        content: expect.stringContaining('Prior Evidence'),
      })
    )
    expect(invalidated.transcript_messages).toContainEqual({
      role: 'assistant',
      content: 'Old answer with invoice evidence.',
    })
    expect(invalidated.context_delivery_manifest).toBeNull()
  })
})
