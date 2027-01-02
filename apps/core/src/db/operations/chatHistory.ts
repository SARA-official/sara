// Every message of the user and of SARA that stands before this one in the reader's own private thread, in order. One
// statement over the thread index. A closed message keeps its place without its words. Nothing here formats text.
import { CHAT_OWNER_FEEDBACK_MESSAGE_KEY } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { agentSessionScope, compactionOriginalQuery, type getCompactionLookupStepDetails } from '../repositories/agentSession'
import { asWritten } from './chatContinuity'
import { withheldChatSource, type ChatSourceKey } from './chatSource'
import { originalClosed } from './copiedMessages'
import { runEndNotice } from './runEndNotice'

export type StoredSteps = Awaited<ReturnType<typeof getCompactionLookupStepDetails>>
export type StoredConversation = { steps: StoredSteps; checkpoints: Record<string, any>[]; held?: HeldHistory }
/** The bodies one start has loaded, each under the version or digest it was read with. A later read of the same start
 * asks for all rows again, with their present state and rights, and gets a body only for a row that is new or changed.
 * Nothing leaves from here by itself: only the rows of the present read are used. */
export type HeldHistory = {
  words: Map<string, string | null>
  steps: Map<string, { input_json: any; result_json: any }>
  checkpoints: Map<string, Record<string, any>>
  parts: Map<string, unknown>
}
export const heldHistory = (): HeldHistory => ({ words: new Map(), steps: new Map(), checkpoints: new Map(), parts: new Map() })

export type ChatHistoryRow = {
  id: string
  role: 'user' | 'assistant'
  at: Date
  sender: string | null
  copied?: boolean
  bound?: boolean
  partial?: boolean
  /** The text a stopped turn left: its question, and the sources the text names. */
  stopped?: { question: string; own: boolean; cites: string[] } | null
  /** What the server says about an answer. It stands in the parameters of the message, never in its words. */
  said?: { server_notes?: string; retained_cause?: string; missing_choices?: string; proactive_topic_title?: string } | null
  feedback?: boolean
  attachments?: number
  /** False: deleted, closed to AI or somebody else's. The words are not read then. */
  open: boolean
  content: string | null
  digest: string | null
  /** How long the turn of an answer took, from its message to its end. Unknown for an answer that was brought along. */
  tookMs: number | null
}

/**
 * A replaced version is no part of the conversation. An answer counts once its turn ended with it, and it stands behind
 * the question it answers, also when it was written after a later message had arrived.
 */
export async function readChatHistory(db: Kysely<Database>, key: ChatSourceKey, words = true, stored?: StoredConversation,
  /** Only the exchanges from this question on, or only these questions with their answers. */
  part?: { since: string } | { questions: readonly string[] }): Promise<ChatHistoryRow[]> {
  const open = sql`(m.deleted_at IS NULL AND m.ai_context_enabled IS TRUE
    AND (m.role <> 'user' OR m.message_params #>> '{sender,user_id}' IS NULL OR m.message_params #>> '{sender,user_id}' = a.requested_by_user_id::text)
    AND NOT EXISTS (SELECT FROM public.object_ref withheld WHERE withheld.tenant_id = a.tenant_id
      AND withheld.object_type = 'chat_message' AND withheld.object_id = m.id AND ${withheldChatSource(key.actorId)})
    AND (m.chat_turn_id IS NOT NULL OR NOT ${originalClosed(sql`m`, sql`a.tenant_id`)}))`
  // One indexed selection for the messages, their steps and the immutable per-turn projections.
  // Never read the current turn, a different branch or the detached memory job's journal.
  const steps = stored && compactionOriginalQuery(agentSessionScope(key.tenantId, db), {
    sessionId: key.sessionId, userId: key.actorId, sourceEntityType: 'chat_thread', conversationId: key.threadId,
    stepIds: [], runIds: [], messageIds: [], includeTurnSteps: true,
  }, true, [...stored.held?.steps.keys() ?? []])
  const heldWords = [...stored?.held?.words.keys() ?? []]
  const heldCheckpoints = [...stored?.held?.checkpoints.keys() ?? []]
  // Every operator on a stored checkpoint unpacks all of it, several MB in a long chat. It is taken out once, and only
  // after its own columns named it. Nothing below reads the stored value again.
  const projections = (archive: boolean) => sql`
    SELECT v.version, CASE WHEN v.version = ANY(${heldCheckpoints}::text[]) THEN NULL WHEN b.whole THEN
        -- A checkpoint stored in full is read for its messages, its sent turn and its source numbers only. A delta
        -- checkpoint stays whole: its digest is checked over all of it.
        CASE WHEN x.metadata ? 'transcript_storage' THEN x.metadata
          ELSE x.metadata - ARRAY['tools','system_prompt','owner_prefix','message_metadata'] END
      ELSE jsonb_build_object('reserved', x.metadata#>'{transcript_storage,values,chat_signs,numberCeiling}',
        'records', x.metadata#>'{transcript_storage,values,chat_signs,records}',
        'cursor', x.metadata#>'{transcript_storage,values,chat_signs,cursor}',
        'documents', (SELECT jsonb_agg(d->'ref') FROM jsonb_array_elements(x.metadata#>'{transcript_storage,values,chat_signs,documents}') d),
        'source_message_id', b.owner_source_message_id) END AS metadata, b.created_at, b.id
    FROM (SELECT c.id, c.created_at, c.metadata, c.xmin AS row_version, c.owner_source_message_id,
        c.owner_source_message_id IN (SELECT question::text FROM selected WHERE active AND question_open) AS whole
      FROM ${archive ? sql`agent_session_context_block_archive` : sql`agent_session_context_block`} c
      WHERE c.tenant_id = ${key.tenantId}::uuid AND c.session_id = ${key.sessionId}::uuid
        AND c.block_type = 'chat_sent_transcript' AND c.previous_block_id IS NULL
        AND c.owner_source_message_id IN (SELECT id::text FROM history WHERE role='user') OFFSET 0) b
    CROSS JOIN LATERAL (SELECT jsonb_path_query_first(b.metadata, '$') AS metadata OFFSET 0) x
    CROSS JOIN LATERAL (SELECT b.id::text || ':' || b.row_version::text || ':' || b.whole::text AS version OFFSET 0) v
    WHERE jsonb_array_length(x.metadata->'run_ids') = 1
      AND x.metadata->>'source_message_id' = b.owner_source_message_id
      AND x.metadata->>'schema' = 'sara.chat-sent-transcript.v1'
      AND x.metadata->>'thread_id' = ${key.threadId} AND x.metadata->>'actor_user_id' = ${key.actorId}
      AND coalesce(x.metadata->>'transcript_kind', x.metadata#>>'{transcript_storage,values,transcript_kind}') = 'logical_source_checkpoint'`
  // What a turn that runs or was stopped had sent so far. The checkpoint at its end takes the place of these.
  const pieces = sql`
    SELECT v.version, CASE WHEN v.version = ANY(${heldCheckpoints}::text[]) THEN NULL ELSE c.metadata END AS metadata, c.created_at, c.id
    FROM agent_session_context_block c
    CROSS JOIN LATERAL (SELECT c.id::text || ':' || c.xmin::text AS version OFFSET 0) v
    WHERE c.tenant_id = ${key.tenantId}::uuid AND c.session_id = ${key.sessionId}::uuid AND c.block_type = 'chat_sent_piece'
      AND c.metadata->>'thread_id' = ${key.threadId} AND c.metadata->>'actor_user_id' = ${key.actorId}
      AND c.metadata->>'source_message_id' IN (SELECT question::text FROM selected WHERE active AND question_open)`
  // ordering and parent only order the rows.
  const columns = sql`id, role, at, copied, bound, sender, partial, stopped, feedback, attachments, open, content, digest, omissions, said, "tookMs"`
  const { rows } = await sql<ChatHistoryRow & { omissions: string | null; steps?: (StoredSteps[number] & { version?: string })[]; checkpoints?: { version: string; metadata: Record<string, any> | null }[] }>`
    WITH anchor AS MATERIALIZED (
      SELECT t.tenant_id, t.thread_id, t.requested_by_user_id, asked.created_at AS asked_at, asked.id AS asked_id
      FROM public.chat_turn t
      JOIN public.chat_messages asked ON asked.id = t.user_message_id AND asked.thread_id = t.thread_id
      WHERE t.id = ${key.turnId}::uuid AND t.thread_id = ${key.threadId}::uuid AND t.tenant_id = ${key.tenantId}::uuid
        AND t.requested_by_user_id = ${key.actorId}::uuid AND t.user_message_id = ${key.messageId}::uuid
        AND t.requested_by_user_id = public.app_current_user_id() AND t.tenant_id = public.app_current_tenant_id()
    ), history AS MATERIALIZED (
    SELECT coalesce(q.created_at, m.created_at) AS ordering, coalesce(q.id, m.id) AS parent, m.id, m.role, m.created_at AS at, m.message_params ? 'copied_from' AS copied,
      p.id IS NOT NULL AND m.id IN (p.user_message_id,p.final_message_id) AS bound, CASE WHEN m.message_params #>> '{sender,user_id}' <> a.requested_by_user_id::text THEN 'other_member'
        WHEN m.message_params->>'origin' IN ('acceptance','lane_test') THEN 'test_sender'
        ELSE m.message_params #>> '{sender,class}' END AS sender,
      m.role = 'assistant' AND (p.status IN ('failed','cancelled') OR EXISTS (SELECT FROM public.chat_messages n
        WHERE n.chat_turn_id = p.id AND n.thread_id = m.thread_id AND ${runEndNotice('n')})) AS partial,
      CASE WHEN m.role = 'assistant' AND p.status = 'cancelled' THEN jsonb_build_object('question', p.user_message_id,
        -- What it was written from is the owner's to check. For anybody else there is no proof.
        'own', EXISTS (SELECT FROM public.chat_threads h WHERE h.id = m.thread_id AND h.owner_user_id = a.requested_by_user_id),
        'cites', jsonb_path_query_array(coalesce(to_jsonb(m.sources), '[]'), '$[*].entity_id')) END AS stopped,
      CASE WHEN m.role = 'assistant' AND permission.allowed THEN nullif(jsonb_strip_nulls(jsonb_build_object(
        'server_notes', m.message_params->>'server_notes', 'retained_cause', m.message_params->>'retained_cause',
        'missing_choices', m.message_params->>'missing_choices', 'proactive_topic_title', m.message_params->>'proactive_topic_title')), '{}') END AS said,
      m.message_key IS NOT NULL AS feedback,
      ${words ? sql`(SELECT count(*)::int FROM public.chat_message_attachments att
        WHERE att.tenant_id = a.tenant_id AND att.message_id = m.id)` : sql`0`} AS attachments, permission.allowed AS open,
      ${words ? sql`CASE WHEN permission.allowed AND NOT coalesce(m.id::text || ':' || body.digest = ANY(${heldWords}::text[]), false)
        THEN m.content END` : sql`NULL::text`} AS content,
      CASE WHEN permission.allowed THEN body.digest END AS digest,
      CASE WHEN m.role = 'assistant' THEN m.message_params->>'source_omissions' END AS omissions,
      CASE WHEN m.role = 'assistant' THEN round(extract(epoch FROM p.completed_at - p.created_at) * 1000)::int END AS "tookMs"
    FROM anchor a
    JOIN public.chat_messages m ON m.thread_id = a.thread_id
    -- Evaluate the same permission once for visibility, words and digest. Keep it per message.
    CROSS JOIN LATERAL (SELECT ${open} AS allowed OFFSET 0) permission
    CROSS JOIN LATERAL (SELECT md5(coalesce(m.content, '')) AS digest OFFSET 0) body
    LEFT JOIN public.chat_turn p ON p.tenant_id = a.tenant_id AND p.thread_id = m.thread_id AND p.id = m.chat_turn_id
    LEFT JOIN public.chat_messages q ON m.role = 'assistant' AND q.id = p.user_message_id AND q.thread_id = p.thread_id
    WHERE m.role IN ('user', 'assistant') AND m.semantic_type = 'plain' AND m.superseded_by_message_id IS NULL
      -- A withdrawn click is no message of the user any more.
      AND (m.message_key IS NULL OR (m.role = 'user' AND m.message_key = ${CHAT_OWNER_FEEDBACK_MESSAGE_KEY} AND m.ai_context_enabled))
      AND (m.role = 'user' OR m.chat_turn_id IS NULL OR (p.status IN ('completed','cancelled','failed') AND p.final_message_id = m.id))
      AND (coalesce(q.created_at, m.created_at), coalesce(q.id, m.id)) < (a.asked_at, a.asked_id)
      ${!part ? sql`` : 'since' in part ? sql`AND (coalesce(q.created_at, m.created_at), coalesce(q.id, m.id)) >= (SELECT first.created_at, first.id
        FROM public.chat_messages first WHERE first.id = ${part.since}::uuid AND first.thread_id = a.thread_id)`
        : sql`AND coalesce(q.id, m.id) = ANY(${[...part.questions]}::uuid[])`}
    )
    ${steps ? sql`, selected AS MATERIALIZED (SELECT * FROM (${steps}) step_rows WHERE NOT memory_pass),
      checkpoints AS (${projections(false)} UNION ALL ${projections(true)} UNION ALL ${pieces})
      SELECT ${columns},
        CASE WHEN row_number() OVER () = 1 THEN (SELECT json_agg(selected) FROM selected) END AS steps,
        CASE WHEN row_number() OVER () = 1 THEN (SELECT json_agg(json_build_object('version', version, 'metadata', metadata)
          ORDER BY created_at, id) FROM checkpoints) END AS checkpoints
      FROM history` : sql`SELECT ${columns} FROM history`}
    ORDER BY ordering, parent, role = 'assistant'
  `.execute(db)
  if (stored) {
    const held = stored.held
    for (const row of rows) {
      // The bodies of a row whose version is held were not sent again.
      if (row.steps) stored.steps = row.steps.map(({ version, ...step }) => {
        if (!held || !version) return step
        const body = held.steps.get(version) ?? { input_json: step.input_json, result_json: step.result_json }
        held.steps.set(version, body)
        return { ...step, ...body }
      })
      if (row.checkpoints) stored.checkpoints = row.checkpoints.map(({ version, metadata }) => {
        const body = held?.checkpoints.get(version) ?? metadata!
        held?.checkpoints.set(version, body)
        return body
      })
      if (held && words && row.open) {
        const version = row.id + ':' + row.digest
        if (held.words.has(version)) row.content = held.words.get(version)!
        else held.words.set(version, row.content)
      }
    }
    for (const step of stored.steps) {
      if (step.created_at) step.created_at = new Date(step.created_at)
      if (step.completed_at) step.completed_at = new Date(step.completed_at)
    }
  }
  // As in the preceding exchange: a line Core once added to an answer is not given to her as her words.
  return rows.map(({ omissions, steps: _steps, checkpoints: _checkpoints, ...row }) => row.role === 'assistant' && row.content !== null
    ? { ...row, content: asWritten(row.content, omissions) } : row)
}
