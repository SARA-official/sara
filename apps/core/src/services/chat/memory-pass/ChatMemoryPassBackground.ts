import { getMemoryPassBackgroundBinding, agentSessionScope } from '../../../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { ChatMemoryPassSource } from './ChatMemoryPassTrigger'

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export function validMemoryPassCheckpointMode(source: ChatMemoryPassSource): boolean {
  return source.backgroundCheckpointId === undefined ||
    UUID.test(source.backgroundCheckpointId) && source.replyMessageId === source.backgroundCheckpointId &&
    source.compactionId === undefined && source.recoveryAttempt === undefined
}

/** A real persisted handoff is a source boundary, never a delivered final reply or owner evidence.
 * The exact original keyed handoff/run/turn/user lineage remains admissible after actual delivery,
 * so a keeper-protected early pass need not race the independent final pass.
 */
export async function readMemoryPassBackgroundCheckpoint(db: Kysely<Database>, source: ChatMemoryPassSource) {
  if (!source.backgroundCheckpointId || !validMemoryPassCheckpointMode(source)) return null
  return getMemoryPassBackgroundBinding(agentSessionScope(source.tenantId, db), source)
}

/** Discover only the canonical handoff for this exact background transition. */
export async function backgroundMemoryPassSource(db: Kysely<Database>, input: {
  tenantId: string; turnId: string; sessionId: string; originRunId: string;
  dependencyRunId: string; brokerRunId: string | null;
}): Promise<ChatMemoryPassSource | null> {
  const row = await db.selectFrom('chat_turn as turn')
    .innerJoin('chat_messages as checkpoint', join => join.onRef('checkpoint.chat_turn_id', '=', 'turn.id')
      .onRef('checkpoint.thread_id', '=', 'turn.thread_id'))
    .select(['checkpoint.id as checkpoint_id', 'turn.thread_id', 'turn.requested_by_user_id', 'turn.user_message_id'])
    .where('turn.tenant_id', '=', input.tenantId).where('turn.id', '=', input.turnId)
    .where('turn.agent_session_id', '=', input.sessionId).where('turn.active_run_id', '=', input.originRunId)
    .where('checkpoint.agent_session_run_id', '=', input.originRunId)
    .where('checkpoint.semantic_type', '=', 'background_handoff')
    .where('checkpoint.message_key', '=', 'chat.runtime.backgroundHandoff')
    .where('turn.status', '=', 'background').executeTakeFirst()
  if (!row?.checkpoint_id || !row.requested_by_user_id) return null
  const source: ChatMemoryPassSource = { tenantId: input.tenantId, turnId: input.turnId,
    sessionId: input.sessionId, sourceRunId: input.originRunId, threadId: row.thread_id,
    requestedByUserId: row.requested_by_user_id, userMessageId: row.user_message_id,
    replyMessageId: row.checkpoint_id, backgroundCheckpointId: row.checkpoint_id }
  return await readMemoryPassBackgroundCheckpoint(db, source) ? source : null
}

/** Fresh native owner text only; the machine checkpoint's body is deliberately never read. */
export async function readBackgroundMemoryPassOwnerMessage(db: Kysely<Database>, source: ChatMemoryPassSource) {
  if (!await readMemoryPassBackgroundCheckpoint(db, source)) throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  const message = await db.selectFrom('chat_messages').select(['id', 'thread_id', 'role', 'semantic_type',
    'content', 'message_params']).where('thread_id', '=', source.threadId).where('id', '=', source.userMessageId)
    .where('role', '=', 'user').where('semantic_type', '=', 'plain').where('deleted_at', 'is', null)
    .where('ai_context_enabled', '=', true).where('superseded_by_message_id', 'is', null).executeTakeFirst()
  if (!message || typeof message.content !== 'string') throw new Error('MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE')
  return { ...message, tenant_id: source.tenantId, content: message.content }
}
