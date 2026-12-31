import * as agentSessionRepository from '../db/repositories/agentSession'
import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { snapshotProactiveSourceDisclosure, type ProactiveSourceProof } from './ProactiveDelta'

/** Owner-only delta since the later of the rolling window and this B session's checkpoint. */
export async function captureProactiveOwnerMessages(db: Kysely<Database>, scope: {
  tenantId: string; userId: string; threadId: string; sessionId: string
}, through: Date) {
  let from = new Date(through.getTime() - 24 * 3600000)
  const window = { from: from.toISOString(), through: through.toISOString(),
    scope: 'own_background_thread', thread_ref: `chat_thread:${scope.threadId}` }
  try {
    const marker = await agentSessionRepository.readProactiveOwnerCompactionCheckpoint(db, { ...scope, through })
    if (marker && marker.created_at > from) from = marker.created_at
    window.from = from.toISOString()
    const query = db.selectFrom('chat_messages as message')
      .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
      .select(['message.id', 'message.content', 'message.created_at', 'message.thread_id'])
      .where('thread.tenant_id', '=', scope.tenantId)
      .where('thread.owner_user_id', '=', scope.userId)
      .where('thread.id', '=', scope.threadId)
      .where('thread.visibility', '=', 'private')
      .where('message.role', '=', 'user').where('message.semantic_type', '=', 'plain')
      .where('message.deleted_at', 'is', null).where('message.superseded_by_message_id', 'is', null)
      .where('message.ai_context_enabled', '=', true).where('message.content', 'is not', null)
      .where('message.created_at', '>', from).where('message.created_at', '<=', through)
      // Older wake carriers were persisted as user/plain. Durable origin, never header text,
      // distinguishes them from genuine owner messages (including a user quoting a wake).
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM agent_session_pending_event wake
        WHERE wake.tenant_id = thread.tenant_id AND wake.event_type = 'proactive.wakeup'
          AND wake.event_payload->>'message_id' = message.id::text)`)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM object_ref withheld
        WHERE withheld.tenant_id = ${scope.tenantId}::uuid
          AND ((withheld.object_type = 'chat_thread' AND withheld.object_id = thread.id)
            OR (withheld.object_type = 'chat_message' AND withheld.object_id = message.id))
          AND (withheld.no_ai_usage OR withheld.deleted_at IS NOT NULL))`)
    const rows = await query.orderBy('message.created_at', 'desc').orderBy('message.id', 'desc').execute()
    const refs = rows.map(row => `chat_message:${row.id}`)
    const current = refs.length ? await snapshotProactiveSourceDisclosure(db, scope, refs) : new Map()
    const proofs: ProactiveSourceProof[] = []
    for (const row of rows) {
      const ref = `chat_message:${row.id}`, proof = current.get(ref)
      // Never pin an earlier body under a later source revision. Provider admission rechecks it.
      if (!proof || proof.content_hash !== createHash('sha256').update(row.content ?? '').digest('hex'))
        throw new Error('PROACTIVE_OWNER_MESSAGE_CHANGED')
      proofs.push({ ref, snapshot: proof })
    }
    return { ...window, status: 'complete' as const, messages: rows.map(row => ({
      source_ref: `chat_message:${row.id}`, thread_ref: `chat_thread:${row.thread_id}`,
      at: row.created_at.toISOString(), content: row.content,
    })), source_proofs: proofs }
  } catch {
    return { ...window, status: 'unavailable' as const, messages: [], source_proofs: [] }
  }
}
