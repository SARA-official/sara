// What happened in this chat that no answer of SARA tells: turns after her last answer that ended without one, what
// they had written, other notices since then, and how long the previous turn took. One statement, only the reader's
// own private thread. Nothing here formats text.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { COMPANION_CONTEXT_KEY } from '../../services/chat/ChatContextNoticeKeys'
import { runEndNotice } from './runEndNotice'
import { withheldChatSource, withdrawnFeedback, type ChatSourceKey } from './chatSource'

export type TurnWrite = { tool: string; status: string; result: string; receipt: string | null; input: unknown; retracted?: boolean }
export type UnansweredTurn = { messageId: string; askedAt: string; endedAt: string | null; status: string; reason: string | null
  noticeKey: string | null; noticeReason: string | null; notice: string | null; code: string | null; writes: TurnWrite[] | null }
export type TurnTiming = { startedAt: string; endedAt: string | null; status: string; totalMs: number | null
  modelMs: number | null; modelRequests: number; readMs: number | null; reads: number; writeMs: number | null; writes: number }
export type SinceAnswer = { omitted?: { notices: number; writes: number }; turns: UnansweredTurn[]; notices: { id: string; at: string; text: string }[]; previous: TurnTiming | null }

const openMessage = (message: 'q' | 'f' | 'm', tenantId: string, userId: string) => sql`${sql.raw(message)}.deleted_at IS NULL
  AND (${sql.raw(message)}.ai_context_enabled IS TRUE${message === 'q' ? sql` OR ${withdrawnFeedback('p')}` : sql``})
  AND ${sql.raw(message)}.superseded_by_message_id IS NULL
  AND NOT EXISTS (SELECT FROM public.object_ref withheld WHERE withheld.tenant_id = ${tenantId}::uuid
    AND withheld.object_type = 'chat_message' AND withheld.object_id = ${sql.raw(message)}.id AND ${withheldChatSource(userId)})`

// The start and the in-context history bind the very same message and notice for each unanswered turn.
const unansweredFields = sql`SELECT p.id, q.id AS message_id, q.created_at AS asked_at, p.completed_at, p.status,
             CASE WHEN ${withdrawnFeedback('p')} THEN 'owner_feedback_withdrawn' ELSE p.terminal_reason END AS terminal_reason,
             p.requested_by_user_id, p.final_message_id,
             f.id AS notice_id, f.message_key, f.message_params, CASE WHEN f.semantic_type = 'error_notice' THEN f.content END AS content`
const unansweredMessages = (tenantId: string, actorId: string) => sql`
      JOIN public.chat_messages q ON q.id = p.user_message_id AND q.thread_id = p.thread_id AND ${openMessage('q', tenantId, actorId)}
      -- The line that ended the turn, else the message the turn ended with.
      LEFT JOIN public.chat_messages f ON f.id = coalesce((SELECT n.id FROM public.chat_messages n
          WHERE n.chat_turn_id = p.id AND n.thread_id = p.thread_id AND ${runEndNotice('n')} ORDER BY n.created_at DESC LIMIT 1), p.final_message_id)
        AND f.thread_id = p.thread_id AND ${openMessage('f', tenantId, actorId)}`

// The click's count cannot say which save was withdrawn. Bind the exact AU7 request and its completed transition.
const retractedSave = sql`CASE WHEN u.terminal_reason = 'owner_feedback_withdrawn'
    AND (s.tool_key = 'knowledge_remember' OR (s.tool_key = 'execute' AND s.input_json->>'operation' = 'knowledge_remember'))
  THEN EXISTS (
    SELECT FROM (SELECT CASE WHEN pg_input_is_valid(s.result_json->>'tool_result', 'jsonb')
      THEN (s.result_json->>'tool_result')::jsonb #>> '{entries,0,unit_id}' END AS unit) saved
    JOIN public.atomic_unit_governed_action a ON a.tenant_id = s.tenant_id
      AND a.request_id = 'owner-feedback-revoke:' || u.message_id::text || ':' || saved.unit
      AND a.actor_user_id = u.requested_by_user_id AND a.action = 'retract'
      AND a.target_kind = 'unit' AND a.target_id::text = saved.unit
    JOIN public.atomic_unit_governed_action_transition done ON done.tenant_id = a.tenant_id
      AND done.action_id = a.id AND done.state = 'completed'
  ) ELSE false END`

/** One row of `u` as an UnansweredTurn. */
const turnRecord = (tenantId: string, reads: ReturnType<typeof sql>) => sql`jsonb_build_object('messageId', u.message_id, 'askedAt', u.asked_at, 'endedAt', u.completed_at, 'status', u.status,
          'reason', u.terminal_reason, 'noticeKey', u.message_key, 'noticeReason', u.message_params->>'reason', 'notice', u.content,
          'code', coalesce(u.message_params->>'failure_code', (SELECT r.error_json#>>'{cause,original_error,code}'
            FROM public.agent_session_run r WHERE r.tenant_id = ${tenantId}::uuid AND r.chat_turn_id = u.id AND r.error_json IS NOT NULL
            ORDER BY r.started_at DESC LIMIT 1)),
          'writes', (SELECT jsonb_agg(jsonb_build_object('tool', s.tool_key, 'status', s.status, 'result', s.result_status, 'receipt', s.result_json->>'tool_result',
              'retracted', ${retractedSave}, 'input', CASE WHEN s.tool_key = 'request_user_approval' AND jsonb_typeof(s.normalized_input_json->'effects') = 'array'
                THEN s.normalized_input_json ELSE s.input_json END) ORDER BY r.started_at, s.step_index, s.created_at)
            FROM public.agent_session_run r JOIN public.agent_session_step s ON s.tenant_id = r.tenant_id AND s.run_id = r.id
            WHERE r.tenant_id = ${tenantId}::uuid AND r.chat_turn_id = u.id AND NOT s.tool_key = ANY(${reads}))
        )`

/** `readTools` are the tools that change nothing. Every other step of an unanswered turn may have written. */
export async function readSinceAnswer(db: Kysely<Database>, key: ChatSourceKey, readTools: readonly string[], inPlace = false): Promise<SinceAnswer> {
  const reads = sql`${[...readTools]}::text[]`
  const { rows } = await sql<SinceAnswer>`
    WITH anchor AS MATERIALIZED (
      SELECT t.tenant_id, t.thread_id, t.requested_by_user_id, t.created_at, t.id, asked.created_at AS asked_at
      FROM public.chat_turn t
      JOIN public.chat_threads h ON h.id = t.thread_id AND h.tenant_id = t.tenant_id
        AND h.owner_user_id = t.requested_by_user_id AND h.visibility = 'private'
      JOIN public.chat_messages asked ON asked.id = t.user_message_id AND asked.thread_id = t.thread_id
      WHERE t.id = ${key.turnId}::uuid AND t.thread_id = ${key.threadId}::uuid AND t.tenant_id = ${key.tenantId}::uuid
        AND t.requested_by_user_id = ${key.actorId}::uuid
        AND t.requested_by_user_id = public.app_current_user_id() AND t.tenant_id = public.app_current_tenant_id()
    ), answered AS MATERIALIZED (
      SELECT p.created_at, p.id, coalesce(f.created_at, p.completed_at) AS at,
             coalesce(r.started_at, p.created_at) AS started_at FROM anchor a
      JOIN public.chat_turn p ON p.tenant_id = a.tenant_id AND p.thread_id = a.thread_id
        AND p.requested_by_user_id = a.requested_by_user_id AND (p.created_at, p.id) < (a.created_at, a.id)
      LEFT JOIN public.chat_messages f ON f.id = p.final_message_id AND f.thread_id = p.thread_id
      LEFT JOIN public.agent_session_run r ON r.id = f.agent_session_run_id AND r.tenant_id = p.tenant_id AND r.chat_turn_id = p.id
      WHERE p.status = 'completed' AND f.semantic_type = 'plain'
        -- Under a failure the words are only a beginning, no answer.
        AND NOT EXISTS (SELECT FROM public.chat_messages n WHERE n.chat_turn_id = p.id AND n.thread_id = p.thread_id AND ${runEndNotice('n')})
      ORDER BY p.created_at DESC, p.id DESC LIMIT 1
    ), border AS MATERIALIZED (
      SELECT coalesce(greatest((SELECT at FROM answered), max(b.created_at)), '-infinity') AS at
      FROM anchor a JOIN public.chat_messages b ON b.thread_id = a.thread_id
      WHERE b.role = 'assistant' AND b.semantic_type = 'plain' AND b.chat_turn_id IS NULL AND b.created_at <= a.asked_at
    ), earlier AS (
      SELECT p.id, p.tenant_id, NOT (${openMessage('q', key.tenantId, key.actorId)}
        AND (q.message_params #>> '{sender,user_id}' IS NULL OR q.message_params #>> '{sender,user_id}' = a.requested_by_user_id::text)) AS closed
      FROM anchor a JOIN public.chat_turn p ON p.tenant_id = a.tenant_id AND p.thread_id = a.thread_id
        AND p.requested_by_user_id = a.requested_by_user_id AND (p.created_at, p.id) < (a.created_at, a.id)
      JOIN public.chat_messages q ON q.thread_id = p.thread_id AND q.id = p.user_message_id
    ), unanswered AS MATERIALIZED (
      ${unansweredFields}
      FROM anchor a
      JOIN public.chat_turn p ON p.tenant_id = a.tenant_id AND p.thread_id = a.thread_id
        AND p.requested_by_user_id = a.requested_by_user_id AND (p.created_at, p.id) < (a.created_at, a.id)
        AND (p.terminal_reason IN ('owner_feedback_withdrawn', 'owner_feedback_no_reply')
          OR NOT EXISTS (SELECT FROM answered n WHERE (p.created_at, p.id) <= (n.created_at, n.id)))
      ${unansweredMessages(key.tenantId, key.actorId)}
      -- The withdrawal can postdate the click by several exchanges. An answer already running could not see it.
      WHERE CASE WHEN ${withdrawnFeedback('p')}
        THEN NOT EXISTS (SELECT FROM answered n WHERE n.started_at >= coalesce(q.ai_context_toggled_at, p.completed_at))
        ELSE p.status <> 'completed' OR f.semantic_type = 'error_notice' END
    ), previous AS (
      SELECT p.tenant_id, p.id, p.created_at, p.completed_at, p.status FROM anchor a
      JOIN public.chat_turn p ON p.tenant_id = a.tenant_id AND p.thread_id = a.thread_id
        AND p.requested_by_user_id = a.requested_by_user_id AND (p.created_at, p.id) < (a.created_at, a.id)
      ORDER BY p.created_at DESC, p.id DESC LIMIT 1
    )
    SELECT
      (SELECT jsonb_build_object(
        'writes', count(*) FILTER (WHERE NOT s.tool_key = ANY(${reads})),
        'notices', (SELECT count(*) FROM anchor a JOIN public.chat_messages m ON m.thread_id = a.thread_id
          WHERE m.created_at <= a.asked_at AND m.superseded_by_message_id IS NULL
            AND m.role = 'system' AND m.semantic_type NOT IN ('error_notice', 'understanding')
            AND m.created_at <= (SELECT at FROM border)))
        FROM earlier e JOIN public.agent_session_run r ON r.tenant_id = e.tenant_id AND r.chat_turn_id = e.id
        JOIN public.agent_session_step s ON s.tenant_id = r.tenant_id AND s.run_id = r.id
        WHERE e.closed AND s.tool_key NOT IN ('chat_message_create','memory_commit')) AS omitted,
      (SELECT coalesce(jsonb_agg(${turnRecord(key.tenantId, reads)} ORDER BY u.asked_at), '[]') FROM unanswered u
        ${inPlace ? sql`WHERE u.terminal_reason = 'owner_feedback_withdrawn'` : sql``}) AS turns,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'at', m.created_at, 'text', m.content) ORDER BY m.created_at, m.id), '[]')
        FROM anchor a JOIN public.chat_messages m ON m.thread_id = a.thread_id
          -- A copy or a branch brought its answers along without a turn. The last of them is the border as well.
          -- Compute the boundary once, independently of the notices being scanned.
          AND m.created_at > (SELECT at FROM border) AND m.created_at <= a.asked_at
        WHERE (m.role = 'system' OR m.semantic_type = 'error_notice') AND m.content <> '' AND ${openMessage('m', key.tenantId, key.actorId)}
          -- The page a message was written on is shown with that message, and a wake is the message of its own turn.
          AND NOT (m.message_key IS NOT DISTINCT FROM ${COMPANION_CONTEXT_KEY} AND m.message_params #>> '{companion_context,send_bound}' IS NOT DISTINCT FROM 'true')
          AND NOT EXISTS (SELECT FROM public.chat_turn x WHERE x.tenant_id = a.tenant_id AND x.user_message_id = m.id)
          AND NOT EXISTS (SELECT FROM unanswered u WHERE u.final_message_id = m.id OR u.notice_id = m.id)) AS notices,
      (SELECT jsonb_build_object('startedAt', p.created_at, 'endedAt', p.completed_at, 'status', p.status,
          'totalMs', round(extract(epoch FROM p.completed_at - p.created_at) * 1000),
          'modelMs', model.ms, 'modelRequests', model.requests, 'readMs', steps.read_ms, 'reads', steps.reads,
          'writeMs', (SELECT round(sum(extract(epoch FROM upper(span) - lower(span))) * 1000)
            FROM unnest(steps.storing) span), 'writes', steps.writes)
        FROM previous p
        CROSS JOIN LATERAL (SELECT sum(o.latency_ms) AS ms, count(o.attempt_id) AS requests
          FROM public.agent_session_run r
          JOIN public.ai_provider_attempt x ON x.tenant_id = r.tenant_id AND x.run_id = r.id::text
            AND x.runtime_key = 'canonical_agent.chat' AND x.workload = 'canonical_agent.chat'
          JOIN public.ai_provider_attempt_outcome o ON o.tenant_id = x.tenant_id AND o.attempt_id = x.id
          WHERE r.tenant_id = p.tenant_id AND r.chat_turn_id = p.id) model
        CROSS JOIN LATERAL (SELECT
            sum(s.latency_ms) FILTER (WHERE s.tool_key = ANY(${reads}) AND s.tool_key <> 'chat_message_create') AS read_ms,
            count(*) FILTER (WHERE s.tool_key = ANY(${reads}) AND s.tool_key <> 'chat_message_create') AS reads,
            -- The reply step spans its draft and commit. Work between them occupies the same wall time.
            range_agg(tstzrange(coalesce(s.started_at, s.created_at),
              coalesce(s.started_at, s.created_at) + s.latency_ms * interval '1 millisecond'))
              FILTER (WHERE (NOT s.tool_key = ANY(${reads}) OR s.tool_key = 'chat_message_create')
                AND s.latency_ms IS NOT NULL) AS storing,
            count(*) FILTER (WHERE NOT s.tool_key = ANY(${reads}) OR s.tool_key = 'chat_message_create') AS writes
          FROM public.agent_session_run r JOIN public.agent_session_step s ON s.tenant_id = r.tenant_id AND s.run_id = r.id
          -- A program is the sum of its own calls, and the memory pass runs after the answer.
          WHERE r.tenant_id = p.tenant_id AND r.chat_turn_id = p.id AND s.tool_key NOT IN ('code.run', 'memory_commit')) steps
      ) AS previous
  `.execute(db)
  return rows[0]!
}

/** The in-context history needs the message key of every unanswered turn, including work still in progress. */
export async function readUnansweredTurns(db: Kysely<Database>, reader: { tenantId: string; userId: string }, threadId: string,
  page: { from: string | null; until: string | null }, readTools: readonly string[], running = false): Promise<UnansweredTurn[]> {
  const reads = sql`${[...readTools]}::text[]`
  const { rows } = await sql<{ turns: UnansweredTurn[] }>`
    WITH unanswered AS MATERIALIZED (
      ${unansweredFields}
      FROM public.chat_turn p
      JOIN public.chat_threads h ON h.id = p.thread_id AND h.tenant_id = p.tenant_id
        AND h.owner_user_id = p.requested_by_user_id AND h.visibility = 'private'
      ${unansweredMessages(reader.tenantId, reader.userId)}
      WHERE p.tenant_id = ${reader.tenantId}::uuid AND p.thread_id = ${threadId}::uuid AND p.tenant_id = public.app_current_tenant_id()
        AND p.requested_by_user_id = ${reader.userId}::uuid AND p.requested_by_user_id = public.app_current_user_id()
        AND (${running ? sql`p.status <> 'completed'` : sql`p.status IN ('failed', 'cancelled')`}
          OR p.status = 'completed' AND f.semantic_type = 'error_notice')
        AND (${page.from}::timestamptz IS NULL OR q.created_at >= ${page.from}::timestamptz)
        AND (${page.until}::timestamptz IS NULL OR q.created_at <= ${page.until}::timestamptz)
    )
    SELECT coalesce(jsonb_agg(${turnRecord(reader.tenantId, reads)} ORDER BY u.asked_at), '[]') AS turns FROM unanswered u
  `.execute(db)
  return rows[0]!.turns
}
