import { sql, type RawBuilder } from 'kysely'

/** Delivery persists the expected IDs before the first queued write starts.
 * A terminal failure settles a call too, but never proves a successful save.
 * Stall recovery must still see pending work when it takes over a lease.
 */
export function hasPendingChatMemory(run: string, generation: 'any' | 'current', replyId?: RawBuilder<unknown>) {
  const column = (name: string) => sql.ref(`${run}.${name}`)
  return sql<boolean>`EXISTS (
    SELECT 1 FROM agent_session_step AS reply_step
    CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(reply_step.result_json -> 'queued_memory' -> 'call_ids') = 'array'
        THEN reply_step.result_json -> 'queued_memory' -> 'call_ids' ELSE '[]'::jsonb END
    ) AS queued(call_id)
    WHERE reply_step.tenant_id = ${column('tenant_id')}
      AND reply_step.run_id = ${column('id')}
      AND reply_step.tool_key = 'chat_message_create'
      ${replyId ? sql`AND (reply_step.result_json ->> 'message_id' IS NULL OR
        reply_step.result_json ->> 'message_id' = ${replyId})` : sql``}
      ${generation === 'current' ? sql`AND reply_step.session_id = ${column('session_id')}
        AND reply_step.result_json #>> '{queued_memory,lease_generation}' =
        ${column('lease_generation')}::text` : sql``}
      AND NOT EXISTS (
        SELECT 1 FROM agent_session_step AS memory_step
        WHERE memory_step.tenant_id = reply_step.tenant_id
          AND memory_step.run_id = reply_step.run_id
          ${generation === 'current' ? sql`AND memory_step.session_id = reply_step.session_id
            AND memory_step.tool_key IN ('knowledge_remember', 'knowledge_correct')
            AND memory_step.status IN ('completed', 'error', 'failed', 'cancelled')`
            : sql`AND memory_step.status IS DISTINCT FROM 'running'`}
          AND (memory_step.tool_call_id = queued.call_id
            OR memory_step.input_json ->> 'original_tool_call_id' = queued.call_id)
      )
  )`
}

/** A pass may be discovered between reply commit and queue drain. Only the
 * live source lease can still write. An interrupted queue is never replayed.
 * Use the bound run's primary key, not a scan of open runs or prior turns.
 */
export function chatMemoryPassReady(jobAlias = 'prepared_job') {
  const job = (name: string) => sql.ref(`${jobAlias}.${name}`)
  const pass = sql`${job('metrics_json')} -> 'memory_pass'`
  const source = sql`${pass} ->> 'source_run_id'`
  return sql<boolean>`CASE WHEN ${job('lane')} = 'prepared.atomic_unit'
    AND ${job('job_version')} = 'chat_memory_pass'
    AND ${job('source_job_table')} = 'chat_turn'
    AND NOT (${pass} ?| ARRAY['background_checkpoint_id', 'compaction_id', 'recovery_attempt', 'owner_feedback_no_reply'])
    AND ${pass} ->> 'purpose' IS NULL
    THEN NOT EXISTS (
      SELECT 1 FROM agent_session_run AS writing_run
      JOIN agent_session AS writing_session ON writing_session.tenant_id = writing_run.tenant_id
        AND writing_session.id = writing_run.session_id AND writing_session.active_run_id = writing_run.id
      WHERE writing_run.tenant_id = ${job('tenant_id')}
        AND writing_run.id = CASE WHEN ${source} ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          THEN (${source})::uuid END
        AND writing_run.session_id::text = ${pass} ->> 'session_id'
        AND writing_run.chat_turn_id::text = ${job('source_job_id')}
        AND writing_run.finished_at IS NULL
        AND writing_run.lease_owner IS NOT NULL
        AND writing_run.lease_expires_at > statement_timestamp()
        AND ${hasPendingChatMemory('writing_run', 'current', sql`${pass} ->> 'reply_message_id'`)}
    ) ELSE TRUE END`
}
