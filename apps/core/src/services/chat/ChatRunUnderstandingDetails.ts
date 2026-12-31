import { materializeChatSentTranscript } from '../../ai-employees/canonical/runtime/chatSentTranscriptStore'
import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import type { Database } from '../../config/database'

const object = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}

/** Public understanding text only; never publish the Utility prompt or reasoning envelope. */
export async function readChatRunUnderstandingDetails(db: Kysely<Database>, input: {
  tenantId: string; userId: string; threadId: string; sessionId: string; turnId: string; runId: string
}) {
  const source = await db.selectFrom('chat_turn as turn')
    .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'turn.thread_id')
      .onRef('thread.tenant_id', '=', 'turn.tenant_id'))
    .innerJoin('chat_messages as question', join => join.onRef('question.id', '=', 'turn.user_message_id')
      .onRef('question.thread_id', '=', 'turn.thread_id'))
    .leftJoin('agent_session_pending_event as receipt', join => join.onRef('receipt.tenant_id', '=', 'turn.tenant_id')
      .onRef('receipt.session_id', '=', 'turn.agent_session_id').on('receipt.event_type', '=', 'chat.message.created')
      .on('receipt.dedupe_key', '=', sql<string>`'chat:user_message:' || turn.thread_id::text || ':' || turn.user_message_id::text`))
    .select(['turn.user_message_id', 'receipt.event_payload', sql<string | null>`(
      SELECT message.content FROM chat_messages message
      WHERE message.thread_id = turn.thread_id AND message.chat_turn_id = turn.id
        AND message.role = 'assistant' AND message.semantic_type = 'understanding'
        AND message.ai_context_enabled = true
        AND message.deleted_at IS NULL
      ORDER BY message.created_at, message.id LIMIT 1
    )`.as('visible_text')])
    .where('turn.tenant_id', '=', input.tenantId).where('turn.id', '=', input.turnId)
    .where('turn.thread_id', '=', input.threadId).where('turn.agent_session_id', '=', input.sessionId)
    .where('turn.requested_by_user_id', '=', input.userId).where('thread.owner_user_id', '=', input.userId)
    .where('question.role', '=', 'user').where('question.ai_context_enabled', '=', true)
    .where(sql<boolean>`question.deleted_at IS NULL`).executeTakeFirst()
  if (!source) return null
  const receipt = object(object(source.event_payload).chat_feedback)
  const feedback = object(receipt.feedback)
  const text = receipt.state === 'complete' && feedback.kind === 'action' && typeof feedback.text === 'string'
    ? feedback.text : source.visible_text
  if (!text) return { text: null, delivery: ['lean', 'social', 'skip'].includes(feedback.kind)
    ? 'not_applicable' as const : 'not_recorded' as const }
  // Exact persisted wire provenance, not timestamps or an assumption that the Utility completed.
  // Verify one matching proof through the canonical materializer; no private transcript
  // messages leave this reader. The small proof index only selects candidates.
  const proof = await db.selectFrom('agent_session_context_block')
    .select(['id', 'metadata']).where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
    .where('block_type', '=', 'chat_sent_transcript')
    .where('metadata', '@>', JSON.stringify({ schema: 'sara.chat-sent-transcript.v1',
      thread_id: input.threadId, actor_user_id: input.userId, source_message_id: source.user_message_id, run_ids: [input.runId] }))
    .where(sql<boolean>`(metadata -> 'message_metadata' @> ${JSON.stringify([{
      source_identity: `chat_feedback_late:${source.user_message_id}`,
      source_run_ref: `agent_session_run:${input.runId}`,
    }])}::jsonb OR metadata #> '{transcript_storage,late_feedback_proofs}' @> ${JSON.stringify([{
      source_identity: `chat_feedback_late:${source.user_message_id}`,
      source_run_ref: `agent_session_run:${input.runId}`,
    }])}::jsonb)`).orderBy('created_at', 'desc').limit(1).executeTakeFirst()
  const logical = proof ? await materializeChatSentTranscript(db,
    { tenantId: input.tenantId, sessionId: input.sessionId }, proof) : null
  const delivered = Array.isArray(logical?.message_metadata) && logical.message_metadata.some((entry: any) =>
    entry?.source_identity === `chat_feedback_late:${source.user_message_id}` &&
    entry?.source_run_ref === `agent_session_run:${input.runId}`)
  return { text, delivery: delivered ? 'next_call' as const : 'not_recorded' as const }
}
