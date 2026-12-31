import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { withdrawnFeedback, type ChatSourceKey } from './chatSource'
import { provenAnswers } from './copiedMessages'

export type ChatOfStep = Pick<ChatSourceKey, 'tenantId' | 'actorId' | 'agentId' | 'threadId' | 'turnId'>

/** The earlier turns of this chat (id, tenant_id, final_message_id, created_at) that the user has neither taken back nor closed to AI.
 * An answer it was copied with counts under the turn it came from, which is null once the original chat is gone. */
export const earlierTurns = (key: ChatOfStep, scope: 'writes' | 'history' = 'history') => sql`
  SELECT t.id, t.tenant_id, t.final_message_id, t.created_at
    ${scope === 'writes' ? sql`, q.ai_context_enabled IS TRUE AS nameable` : sql``} FROM public.chat_turn t
  JOIN public.chat_turn active ON active.id = ${key.turnId}::uuid AND active.tenant_id = t.tenant_id AND active.thread_id = t.thread_id
    AND (t.created_at, t.id) < (active.created_at, active.id)
  JOIN public.chat_messages q ON q.id = t.user_message_id AND q.thread_id = t.thread_id
  WHERE t.tenant_id = ${key.tenantId}::uuid AND t.thread_id = ${key.threadId}::uuid AND t.agent_id = ${key.agentId}::uuid
    AND t.requested_by_user_id = ${key.actorId}::uuid AND t.requested_by_user_id = public.app_current_user_id()
    AND (q.message_params #>> '{sender,user_id}' IS NULL OR q.message_params #>> '{sender,user_id}' = t.requested_by_user_id::text)
    AND NOT EXISTS (SELECT FROM public.chat_messages m WHERE m.id IN (t.user_message_id, t.final_message_id)
      AND ((m.ai_context_enabled IS NOT TRUE${scope === 'writes' ? sql` AND (m.id = q.id AND ${withdrawnFeedback('t')}) IS NOT TRUE` : sql``}) OR m.deleted_at IS NOT NULL OR m.superseded_by_message_id IS NOT NULL
        OR EXISTS (SELECT FROM public.object_ref o WHERE o.tenant_id = t.tenant_id AND o.object_type = 'chat_message'
          AND o.object_id = m.id AND (o.no_ai_usage OR o.deleted_at IS NOT NULL))))
  UNION ALL
  SELECT brought.turn, ${key.tenantId}::uuid, brought.answer, brought.answered_at
    ${scope === 'writes' ? sql`, true` : sql``}
  FROM (${provenAnswers(sql`${key.threadId}::uuid`, sql`${key.tenantId}::uuid`, sql`public.app_current_user_id()`)}) brought
  WHERE public.app_current_user_id() = ${key.actorId}::uuid`

// Artifact references are public text keys. Their ownership is on the instance, not the UUID object index.
export const openChatArtifacts = (tenantId: string, actorId: string, files: string[]) => sql`
  SELECT 'artifact:' || f.public_id AS ref FROM public.artifact_instance f
  WHERE f.tenant_id = ${tenantId}::uuid AND f.public_id = ANY(${files}::text[])
    AND f.owner_user_id = ${actorId}::uuid AND f.deleted_at IS NULL`

export function closedChatObjects(tenantId: string, actorId: string, asked: readonly { ref: string; type: string; id: string }[]) {
  return sql`
    SELECT asked.ref FROM unnest(${asked.map(row => row.ref)}::text[], ${asked.map(row => row.type)}::text[], ${asked.map(row => row.id)}::uuid[]) asked(ref, kind, id)
    JOIN public.object_ref o ON o.tenant_id = ${tenantId}::uuid AND o.object_type = asked.kind AND o.object_id = asked.id
    WHERE o.no_ai_usage OR o.deleted_at IS NOT NULL OR (o.visibility_scope <> 'tenant' AND o.owner_user_id IS DISTINCT FROM ${actorId}::uuid)`
}

/** Which of these records are now closed to AI, deleted or private to somebody else. */
export async function recordsClosedToChat(db: Kysely<Database>, { tenantId, actorId }: Pick<ChatOfStep, 'tenantId' | 'actorId'>, refs: readonly string[]): Promise<Set<string>> {
  if (!refs.length) return new Set()
  // Kind and identity apart, a person under both of its names: so the unique index answers. Without it one record reads the whole list of objects.
  const closed = new Set<string>(), files: string[] = []
  const asked = refs.flatMap(ref => {
    if (ref.startsWith('artifact:') && !ref.includes('\0')) {
      files.push(ref.slice('artifact:'.length))
      closed.add(ref)
      return []
    }
    const [, kind, id] = /^([a-z_]+):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(ref) ?? []
    if (!kind || !id) { closed.add(ref); return [] }
    return (kind === 'contact' || kind === 'person' ? ['contact', 'person'] : [kind]).map(type => ({ ref, type, id }))
  })
  if (!asked.length && !files.length) return closed
  const { rows } = await sql<{ ref: string }>`
    ${closedChatObjects(tenantId, actorId, asked)}
    ${files.length ? sql`UNION ALL ${openChatArtifacts(tenantId, actorId, files)}` : sql``}
  `.execute(db)
  for (const { ref } of rows) {
    if (ref.startsWith('artifact:')) closed.delete(ref)
    else closed.add(ref)
  }
  return closed
}

const CHUNK = 25
/** In the receipt of a change to a record that somebody else had changed unseen. That change did not show the record.
 * Only the server writes the field: inside a text its quotes are escaped. */
export const CHANGED_BY_OTHERS = 'changed_by_others'

/** When this chat last showed each of these records to SARA, in a turn of the same person. The stored steps are
 * asked, so it holds after the conversation was compacted. A record no step returned is missing from the answer.
 * A read counts from its start: what was changed while it ran may not be in it. A change counts from its end. */
export async function readRecordsSeenInChat(db: Kysely<Database>, chat: ChatOfStep, ids: readonly string[], isRead: (tool: string) => boolean): Promise<Map<string, Date>> {
  const seen = new Map<string, Date>()
  if (!ids.length) return seen
  const { rows: steps } = await sql<{ id: string }>`
    WITH turns AS MATERIALIZED (${earlierTurns(chat)})
    SELECT s.id FROM public.agent_session_run r
    JOIN public.agent_session_step s ON s.tenant_id = r.tenant_id AND s.run_id = r.id
    WHERE r.tenant_id = ${chat.tenantId}::uuid AND r.run_type = 'manual' AND (r.chat_turn_id = ${chat.turnId}::uuid OR r.chat_turn_id IN (SELECT id FROM turns))
      -- A refused step may only repeat an identity that was guessed.
      AND s.status = 'completed' AND s.result_status = 'success' AND s.completed_at IS NOT NULL
      AND s.tool_key NOT IN ('chat_message_create', 'get_my_capabilities')
    ORDER BY s.created_at DESC, s.id DESC
  `.execute(db)
  // Newest first and a few at a time: results are large, and mostly the last ones answer.
  for (let at = 0; at < steps.length && seen.size < ids.length; at += CHUNK) {
    const { rows } = await sql<{ record: string; tool: string; started_at: Date | null; created_at: Date; completed_at: Date }>`
      SELECT asked.record, s.tool_key AS tool, s.started_at, s.created_at, s.completed_at
      FROM public.agent_session_step s CROSS JOIN unnest(${ids.filter(id => !seen.has(id))}::text[]) asked(record)
      WHERE s.tenant_id = ${chat.tenantId}::uuid AND s.id = ANY(${steps.slice(at, at + CHUNK).map(step => step.id)}::uuid[])
        AND position(asked.record IN s.result_json::text) > 0
        AND position(${`"${CHANGED_BY_OTHERS}":`}::text IN coalesce(s.result_json->>'tool_result', '')) = 0
      ORDER BY s.created_at DESC, s.id DESC
    `.execute(db)
    for (const row of rows) if (!seen.has(row.record)) seen.set(row.record, isRead(row.tool) ? row.started_at ?? row.created_at : row.completed_at)
  }
  return seen
}
