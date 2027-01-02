// Read a complete exchange from the private thread on the admitted source snapshot.
// The next boundary is a turn ID, never a body or an untrusted timestamp. Rebind every boundary.
// Before the first turn stands what the chat brought along: the messages of a copy, or a greeting. They never had a turn here.
// A gap is explicit. No deactivated source or answer to a withheld question enters the input.
import { CHAT_OWNER_FEEDBACK_MESSAGE_KEY } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { chatTurnOwnership, countsAsExchange, withheldChatSource, type readChatSource } from './chatSource'
import { broughtAlong, broughtExchange, originalClosed } from './copiedMessages'
import { runEndNotice } from './runEndNotice'

type Source = Awaited<ReturnType<typeof readChatSource>>
type Exchange = {
  /** Null for an exchange the chat brought along. */
  id: string | null
  /** An answer nobody asked for, like a greeting. */
  unasked: boolean
  hasOlder: boolean
  requestAt: Date | null
  answerAt: Date | null
  requestId: string | null
  answerId: string | null
  answerVersion: string | null
  request: string | null
  answer: string | null
  sender: string | null
  answerOmissions: string | null
}

/** Older answers carry a line about unlinked sources that she did not write. She is not given it as her words. */
export function asWritten(text: string, stored: string | null) {
  let notice: { start?: unknown; end?: unknown } | null | undefined
  try { notice = JSON.parse(stored ?? 'null')?.notice } catch { return text }
  const start = notice?.start, end = notice?.end
  if (typeof start !== 'number' || typeof end !== 'number' || start >= end || end > text.length) return text
  return (text.slice(0, start).trimEnd() + text.slice(end)).trimEnd()
}

export async function readChatContinuity(db: Kysely<Database>, source: Source, before = source.key.turnId,
  selected?: string, verified?: { id: string | null; version?: string; text: string } | null) {
  const { key } = source
  const rated = !!source.feedback && !!selected && source.selectedAnswerId === selected
  if (!source.hasEarlierMessages && before === key.turnId && !rated) return null
  const { rows } = await sql<Exchange>`
    WITH anchor AS (
      SELECT t.tenant_id, t.thread_id, t.requested_by_user_id,
             b.created_at, b.id, asked.created_at AS asked_at, asked.id AS asked_id
      FROM public.chat_turn t
      JOIN public.chat_turn b ON b.tenant_id = t.tenant_id AND b.thread_id = t.thread_id
        AND b.requested_by_user_id = t.requested_by_user_id
        AND b.id = ${before}::uuid AND (b.created_at, b.id) <= (t.created_at, t.id)
      JOIN public.chat_messages asked ON asked.id = b.user_message_id AND asked.thread_id = b.thread_id
      WHERE t.id = ${key.turnId}::uuid AND t.thread_id = ${key.threadId}::uuid
        AND t.tenant_id = ${key.tenantId}::uuid AND t.requested_by_user_id = ${key.actorId}::uuid
        AND t.agent_session_id = ${key.sessionId}::uuid AND t.agent_id = ${key.agentId}::uuid
        AND t.user_message_id = ${key.messageId}::uuid AND t.cancel_requested_at IS NULL
        AND ${chatTurnOwnership}
        AND t.requested_by_user_id = public.app_current_user_id() AND t.tenant_id = public.app_current_tenant_id()
    ), turn AS (
      SELECT prior.* FROM anchor a
      CROSS JOIN LATERAL (
        SELECT p.tenant_id, p.thread_id, p.id, p.created_at,
               p.user_message_id, p.final_message_id, p.requested_by_user_id, p.status, p.agent_session_id, p.agent_id
        FROM public.chat_turn p
        WHERE p.tenant_id = a.tenant_id AND p.thread_id = a.thread_id
          AND p.requested_by_user_id = a.requested_by_user_id
          AND (p.created_at, p.id) < (a.created_at, a.id) AND ${countsAsExchange('p')}
          ${selected ? sql`AND p.final_message_id = ${selected}::uuid` : sql``}
        ORDER BY p.created_at DESC, p.id DESC FETCH FIRST ROW ONLY
      ) prior
    ), previous AS (
      SELECT * FROM turn
      UNION ALL
      SELECT a.tenant_id, a.thread_id, NULL, NULL, brought.question, brought.answer, a.requested_by_user_id,
             'completed', ${key.sessionId}::uuid, ${key.agentId}::uuid
      FROM anchor a CROSS JOIN LATERAL (${broughtExchange(sql`a.thread_id`, sql`(a.asked_at, a.asked_id)`, selected ? sql`${selected}::uuid` : undefined, rated)}) brought
      WHERE NOT EXISTS (SELECT FROM turn)
    )
    SELECT p.id, p.user_message_id IS NULL AS unasked, q.id AS "requestId", r.id AS "answerId",
           q.created_at AS "requestAt", r.created_at AS "answerAt",
           q.content AS request, r.xmin::text AS "answerVersion", r.message_params->>'source_omissions' AS "answerOmissions",
           ${verified?.version ? sql`CASE WHEN r.id = ${verified.id}::uuid AND r.xmin::text = ${verified.version}
             THEN NULL ELSE r.content END` : sql`r.content`} AS answer, q.message_params #>> '{sender,class}' AS sender,
           (EXISTS (SELECT FROM public.chat_turn older WHERE older.tenant_id = p.tenant_id
             AND older.thread_id = p.thread_id AND ${countsAsExchange('older')} AND older.requested_by_user_id = p.requested_by_user_id
             AND (older.created_at, older.id) < (p.created_at, p.id))
           OR EXISTS (SELECT FROM public.chat_messages older WHERE older.thread_id = p.thread_id AND ${broughtAlong(sql`older`)}
             AND (older.created_at, older.id) < (SELECT first.created_at, first.id FROM public.chat_messages first
               WHERE first.id = coalesce(p.user_message_id, p.final_message_id)))) AS "hasOlder"
    FROM previous p
    LEFT JOIN public.chat_messages q ON p.user_message_id = q.id AND q.thread_id = p.thread_id
      AND p.agent_id = ${key.agentId}::uuid
      AND (p.agent_session_id = ${key.sessionId}::uuid ${rated ? sql`OR EXISTS (SELECT FROM public.agent_session prior
        WHERE prior.id = p.agent_session_id AND prior.tenant_id = p.tenant_id AND prior.agent_id = p.agent_id
          AND prior.source_entity_type = 'chat_thread' AND prior.source_entity_id = p.thread_id)` : sql``})
      AND q.role = 'user' AND q.semantic_type = 'plain'
      AND (q.message_key IS NULL OR q.message_key = ${CHAT_OWNER_FEEDBACK_MESSAGE_KEY}) AND q.deleted_at IS NULL AND q.superseded_by_message_id IS NULL
      AND q.ai_context_enabled IS TRUE
      AND (q.message_params #>> '{sender,user_id}' IS NULL
        OR q.message_params #>> '{sender,user_id}' = p.requested_by_user_id::text)
      AND NOT EXISTS (SELECT FROM public.object_ref withheld WHERE withheld.tenant_id = p.tenant_id
        AND withheld.object_type = 'chat_message' AND withheld.object_id = q.id AND ${withheldChatSource(key.actorId)})
      AND (p.id IS NOT NULL OR NOT ${originalClosed(sql`q`, sql`p.tenant_id`)})
    LEFT JOIN public.chat_messages r ON (q.id IS NOT NULL OR p.user_message_id IS NULL) AND p.status = 'completed'
      AND r.id = p.final_message_id AND r.thread_id = p.thread_id AND r.chat_turn_id IS NOT DISTINCT FROM p.id
      AND r.role = 'assistant'
      ${rated ? sql`` : sql`AND r.semantic_type = 'plain' AND r.message_key IS NULL AND NOT EXISTS (SELECT FROM public.chat_messages n
        WHERE n.chat_turn_id = p.id AND n.thread_id = p.thread_id AND ${runEndNotice('n')})`}
      AND r.deleted_at IS NULL AND r.superseded_by_message_id IS NULL
      AND r.ai_context_enabled IS TRUE
      AND NOT EXISTS (SELECT FROM public.object_ref withheld WHERE withheld.tenant_id = p.tenant_id
        AND ${withheldChatSource(key.actorId)}
        AND ((withheld.object_type = 'chat_message' AND withheld.object_id = r.id)
          ${source.feedback ? sql`OR (withheld.object_type = 'chat_run' AND withheld.object_id = r.agent_session_run_id)
            OR (withheld.object_type = 'chat_turn' AND withheld.object_id = r.chat_turn_id)` : sql``}))
  `.execute(db)
  const exchange = rows[0]
  if (selected && !exchange) return null
  if (rows.length !== 1 || !exchange) throw new Error('CHAT_START_HISTORY_BOUNDARY_UNAVAILABLE')
  // Recheck identity, source visibility and the row version on every disclosure. An unchanged
  // selected body need not cross the database boundary a second time.
  if (verified?.version && verified.id === exchange.answerId && verified.version === exchange.answerVersion)
    exchange.answer = verified.text
  else if (exchange.answer !== null) exchange.answer = asWritten(exchange.answer, exchange.answerOmissions)
  const complete = (exchange.request !== null || exchange.unasked) && exchange.answer !== null
  return Object.freeze({
    scope: 'preceding_text_exchange' as const,
    status: complete ? 'available' as const : 'incomplete' as const,
    olderBeforeTurn: exchange.hasOlder ? exchange.id : null,
    earlierTurnsUnread: exchange.hasOlder,
    ...(exchange.unasked ? { unasked: true as const } : {}),
    request: exchange.request === null ? null : {
      ...(source.companion && exchange.requestAt ? { sentAt: exchange.requestAt.toISOString() } : {}),
      id: exchange.requestId, sender: exchange.sender ?? 'unclassified', text: exchange.request,
    },
    answer: exchange.answer === null ? null : {
      ...((source.companion || source.selectedAnswerId) && exchange.answerAt ? { sentAt: exchange.answerAt.toISOString() } : {}),
      id: exchange.answerId, text: exchange.answer,
      ...(source.selectedAnswerId === exchange.answerId && exchange.answerVersion ? { version: exchange.answerVersion } : {}),
    },
  })
}
