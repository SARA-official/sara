import { loopLifecycleInsertSession, agentSessionScope } from '../../db/repositories/agentSession'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'

/** Shared canonical Chat session creation; caller owns transaction and source admission. */
export async function createChatSession(
  db: Kysely<Database>,
  tenantId: string,
  threadId: string,
  assignedAgentId: string,
  agentLoopVersion: string,
  sessionType: 'chat' | 'external' = 'chat'
) {
  const now = new Date()
  return loopLifecycleInsertSession(agentSessionScope(tenantId, db), {
      id: crypto.randomUUID(),
      session_type: sessionType,
      source_entity_type: 'chat_thread',
      source_entity_id: threadId,
      agent_id: assignedAgentId,
      agent_loop_version: agentLoopVersion,
      policy_id: null,
      model_id: null,
      status: 'active',
      decision_state: null,
      awaiting_input: false,
      last_prompt_hash: null,
      last_action_log_id: null,
      next_recheck_at: null,
      lock_status: 'idle',
      session_version: 1,
      active_run_id: null,
      lock_acquired_at: null,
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
}
