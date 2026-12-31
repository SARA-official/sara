import { sql } from 'kysely'

/** Recovery follows the source turn's arrival, never a refreshed job timestamp.
 * A committed pass may have to resume its neighbor review without a final
 * message. The executor revalidates the original source and checkpoint.
 */
export function chatMemoryPassSourceAfterCutoff(cutoff: Date, jobAlias = 'prepared_job') {
  const job = (column: string) => sql.ref(`${jobAlias}.${column}`)
  const pass = sql`${job('metrics_json')} -> 'memory_pass'`
  const uuidPattern = '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  const waiting = sql`${job('metrics_json')} #> '{neighbor_wait,jobs}'`
  return sql<boolean>`(
    ${job('lane')} = 'prepared.atomic_unit'
    AND ${job('job_version')} = 'chat_memory_pass'
    AND ${job('source_job_table')} = 'chat_turn'
    AND EXISTS (
      SELECT 1 FROM public.chat_turn AS memory_pass_turn
      WHERE memory_pass_turn.tenant_id = ${job('tenant_id')}
        AND memory_pass_turn.id::text = ${job('source_job_id')}
        AND memory_pass_turn.created_at > ${cutoff}
        AND (
          (memory_pass_turn.status = 'completed'
            AND memory_pass_turn.terminal_reason = 'assistant_reply_persisted'
            AND memory_pass_turn.final_message_id IS NOT NULL)
          OR (
            jsonb_typeof(${waiting}) = 'array' AND ${waiting} ->> 0 ~* ${uuidPattern}
            AND ${pass} ->> 'session_id' = memory_pass_turn.agent_session_id::text
            AND ${pass} ->> 'thread_id' = memory_pass_turn.thread_id::text
            AND ${pass} ->> 'requested_by_user_id' = memory_pass_turn.requested_by_user_id::text
            AND ${pass} ->> 'user_message_id' = memory_pass_turn.user_message_id::text
            AND memory_pass_turn.final_message_id IS NULL
            AND (
              (memory_pass_turn.status = 'completed'
                AND memory_pass_turn.terminal_reason = 'owner_feedback_no_reply'
                AND ${pass} -> 'background_checkpoint_id' IS NULL
                AND ${pass} -> 'owner_feedback_no_reply' = 'true'::jsonb
                AND ${pass} -> 'reply_message_id' = 'null'::jsonb)
              OR (memory_pass_turn.status = 'background'
                AND ${pass} -> 'owner_feedback_no_reply' IS NULL
                AND ${pass} ->> 'background_checkpoint_id' ~* ${uuidPattern}
                AND ${pass} ->> 'checkpoint_scope' = 'owner_statements_before_background'
                AND ${pass} ->> 'background_checkpoint_id' = ${pass} ->> 'reply_message_id')
            )
          )
        )
    )
  )`
}
