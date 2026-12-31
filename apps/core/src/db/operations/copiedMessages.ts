// What a chat brought along: messages that never had a turn in it. A copied chat consists of them, and so does the greeting
// of the onboarding. A copied message names what it was copied from. Only the copy writes that, and it proves no right:
// it leads to the run whose sources are then checked for this very reader, like those of any other answer.
import { createHash } from 'node:crypto'
import { sql, type RawBuilder } from 'kysely'

type Sql = RawBuilder<unknown>
/** `text` is the hash of the copied words. A copy whose words were changed no longer rests on that run. */
export type CopiedFrom = { thread: string; message: string; run: string | null; text: string }

/** A copy of a copy names the original. A copy made before the link existed has none, and neither has a copy of it. */
export function copiedFrom(message: { id: string; role: string; thread_id: string; content: string | null; created_at: Date; agent_session_run_id: string | null; chat_turn_id: string | null; message_params: unknown },
  thread: { created_at: Date }): CopiedFrom | undefined {
  const known = (message.message_params as { copied_from?: CopiedFrom } | null)?.copied_from
  if (known) return known
  // A message without a turn is older than its chat only when it was copied into it.
  if (!message.chat_turn_id && message.created_at < thread.created_at) return
  // An answer that has lost its run is not shown in the original either.
  if (message.role === 'assistant' && message.chat_turn_id && !message.agent_session_run_id) return
  return { thread: message.thread_id, message: message.id, run: message.agent_session_run_id,
    text: createHash('md5').update(message.content ?? '').digest('hex') }
}

/** Stands among the sources of a copied answer whose link is missing or proves nothing. No gate opens it. */
export const UNPROVEN_COPY = 'copied_answer:unproven'
export const UNPROVEN_COPY_REASON = 'it was copied from another chat, and what it rested on cannot be checked'

export const hasSources = (m: Sql) => sql<boolean>`coalesce(jsonb_typeof(${m}.sources) = 'array' AND ${m}.sources <> '[]'::jsonb, false)`

const conversation = (m: Sql) => sql<boolean>`(${m}.role IN ('user', 'assistant') AND ${m}.semantic_type = 'plain'
  AND ${m}.message_key IS NULL AND ${m}.superseded_by_message_id IS NULL)`

/** One message of the conversation that never had a turn in this chat. */
export const broughtAlong = (m: Sql) => sql<boolean>`(${conversation(m)} AND ${m}.chat_turn_id IS NULL)`

/** A copy or a branch brought this message: it names its original, or it has no turn and is older than its chat (copies made
 * before the link existed). The greeting of the onboarding is neither. Holds after the original chat is gone. */
export const copiedIn = (m: Sql, chatCreatedAt: Sql) => sql<boolean>`(${m}.message_params->'copied_from' IS NOT NULL
  OR (${m}.chat_turn_id IS NULL AND ${m}.created_at < ${chatCreatedAt}))`

/** The message this one was copied from, or its chat, was closed to AI, before or after the copy. */
export const originalClosed = (m: Sql, tenantId: Sql) => sql<boolean>`EXISTS (SELECT FROM public.object_ref closed
  WHERE closed.tenant_id = ${tenantId} AND closed.no_ai_usage
    AND (closed.object_type, closed.object_id) IN (('chat_message', (${m}.message_params #>> '{copied_from,message}')::uuid),
      ('chat_thread', (${m}.message_params #>> '{copied_from,thread}')::uuid)))`

/**
 * One row (run, run_type, session, turn) if the link of this copied answer holds: its words are unchanged, the original was
 * this reader's own chat, the run belongs to that chat and ended with this answer, and nobody closed the original to AI.
 * `run` is null if the original had none. The run and the registered chat outlive a deleted chat. If they are gone, the link no longer holds.
 */
export const provenCopy = (m: Sql, tenantId: Sql, actorId: Sql) => sql`
  SELECT r.id AS run, r.run_type, s.id AS session, r.chat_turn_id AS turn
  FROM (SELECT (l.link->>'thread')::uuid AS thread, (l.link->>'message')::uuid AS message, (l.link->>'run')::uuid AS run
    FROM (SELECT ${m}.message_params->'copied_from' AS link) l WHERE l.link->>'text' = md5(${m}.content)) link
  LEFT JOIN public.agent_session_run r ON r.id = link.run AND r.tenant_id = ${tenantId}
  LEFT JOIN public.agent_session s ON s.id = r.session_id AND s.tenant_id = r.tenant_id
    AND s.source_entity_type = 'chat_thread' AND s.source_entity_id = link.thread
  LEFT JOIN public.chat_turn asked ON asked.id = r.chat_turn_id AND asked.tenant_id = r.tenant_id
  WHERE (link.run IS NULL OR s.id IS NOT NULL)
    AND (asked.id IS NULL OR asked.status = 'completed' AND asked.cancel_requested_at IS NULL AND asked.final_message_id = link.message)
    AND coalesce((SELECT original.owner_user_id FROM public.chat_threads original WHERE original.id = link.thread AND original.tenant_id = ${tenantId}),
      (SELECT kept.owner_user_id FROM public.object_ref kept WHERE kept.tenant_id = ${tenantId} AND kept.object_type = 'chat_thread'
        AND kept.object_id = link.thread)) = ${actorId}
    AND NOT ${originalClosed(m, tenantId)}
    AND NOT EXISTS (SELECT FROM public.object_ref closed WHERE closed.tenant_id = ${tenantId} AND closed.no_ai_usage
      AND closed.object_type = 'chat_message' AND closed.object_id = asked.user_message_id)`

/**
 * The exchange a chat brought along that stands last before this position: (answer, question, since, since_id). An answer
 * without any question before it, like a greeting, has no question. A question nobody answered has no answer.
 */
export const broughtExchange = (threadId: Sql, before: Sql, selected?: Sql, rated = false) => sql`
  SELECT CASE WHEN l.role = 'assistant' THEN l.id END AS answer, CASE WHEN l.role = 'user' THEN l.id ELSE u.id END AS question,
    coalesce(u.created_at, l.created_at) AS since, coalesce(u.id, l.id) AS since_id
  FROM (SELECT last.id, last.role, last.created_at FROM public.chat_messages last
    WHERE last.thread_id = ${threadId} AND (${broughtAlong(sql`last`)}
      ${rated && selected ? sql`OR (last.chat_turn_id IS NULL AND last.role = 'assistant'
        AND last.message_params->'copied_from' IS NULL
        AND last.created_at >= (SELECT created_at FROM public.chat_threads WHERE id = ${threadId}))` : sql``})
      AND (last.created_at, last.id) < ${before}
      ${selected ? sql`AND last.id = ${selected} AND last.role = 'assistant'` : sql``}
    ORDER BY last.created_at DESC, last.id DESC LIMIT 1) l
  LEFT JOIN LATERAL (SELECT asked.id, asked.created_at FROM public.chat_messages asked
    WHERE l.role = 'assistant' ${rated && selected ? sql`AND l.created_at < (SELECT created_at FROM public.chat_threads WHERE id = ${threadId})` : sql``}
      AND asked.thread_id = ${threadId} AND asked.role = 'user' AND ${conversation(sql`asked`)}
      AND (asked.created_at, asked.id) < (l.created_at, l.id)
    ORDER BY asked.created_at DESC, asked.id DESC LIMIT 1) u ON true`

/** The answers a chat was copied with whose link holds, all or those of one run: (answer, answered_at, run, session, turn). */
export const provenAnswers = (threadId: Sql, tenantId: Sql, actorId: Sql, run?: Sql) => sql`
  SELECT a.id AS answer, a.created_at AS answered_at, proof.run, proof.session, proof.turn
  FROM public.chat_threads copy JOIN public.chat_messages a ON a.thread_id = copy.id AND a.created_at < copy.created_at
    ${run ? sql`AND a.message_params #>> '{copied_from,run}' = ${run}::text` : sql``}
  CROSS JOIN LATERAL (${provenCopy(sql`a`, tenantId, actorId)}) proof
  WHERE copy.id = ${threadId} AND copy.tenant_id = ${tenantId} AND copy.owner_user_id = ${actorId}
    AND a.role = 'assistant' AND ${broughtAlong(sql`a`)} AND a.ai_context_enabled AND a.deleted_at IS NULL AND proof.run IS NOT NULL
    AND NOT EXISTS (SELECT FROM public.object_ref closed WHERE closed.tenant_id = ${tenantId} AND closed.object_type = 'chat_message'
      AND closed.object_id = a.id AND (closed.no_ai_usage OR closed.deleted_at IS NOT NULL))`
