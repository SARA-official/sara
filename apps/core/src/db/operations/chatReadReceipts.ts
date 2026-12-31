// Lookup by the committed assistant message, never by model text, titles or a guest program's return.
// A broker receipt supplies addresses and the scope of a past measurement, never today's authority.
import { CHAT_OWNER_FEEDBACK_MESSAGE_KEY } from '@sara/contracts'
import { sql, type RawBuilder, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { withKeptPlan } from './keptPlan'
import { countsAsExchange, withheldChatSource, type ChatSourceKey } from './chatSource'
import { UNPROVEN_COPY, broughtExchange, hasSources, provenAnswers, provenCopy } from './copiedMessages'

export type MailObservation = {
  fetchedAt: string | null
  coverage: { returned_count: number | null; examined_count: number | null; omitted_count: number | null; lower_bound?: boolean }
  mailboxes: { active: number; inactive: number; sync_unavailable: number; no_recorded_sync: number } | null
  index: import('../../services/read-adapters/indexLag').ReadIndexLag | null
  opened: number | null
}

export type PriorRead = {
  carriedFrom?: string | null
  ref: string
  receipt: string | null
  /** The run behind the answer, and the receipt its source card was handed on with. */
  run?: string | null
  cardReceipt?: string | null
  /** The sessions whose pages belong to this answer. In a copy those are the sessions of the original. */
  sessions?: string[] | null
  area: string | null
  title: string | null
  knowledgeMessage?: boolean
  measuredAnswer?: { thread: string; question: string; at: string; completed: string; serverMs?: number; browserMs?: number | null } | null
  mailHeader?: Record<string, unknown> | null
  mailObservation?: MailObservation | null
  measured: string | null
  partial: boolean
  jobs: number | null
  inactive: number | null
  unsynced: number | null
  excerpt: string | null
  excerptComplete: boolean
  cited: boolean
  /** Read from the chat the answer was given in. Checked like any source, never shown as one. */
  own?: boolean
  // Stored on a source card of an earlier answer. Null when absent or ambiguous.
  citationNumber?: number | null
  // Highest stored number on those cards, including cards that yield no row here.
  numberCeiling?: number | null
  transcript?: Array<{ ref: string; role: string; speaker?: string; content: string; truncated?: boolean;
    test_material?: boolean; chunk_start?: number; chunk_end?: number }>
}

// A plain answer is not a new observation. Walk consecutive eligible turns by
// thread order and stop at the most recent read. Select the neighbour before
// checking access so a hidden, deleted or different-session turn is a boundary.
// Only the two endpoints supply source cards. Never replay older answer text.
// Before the first turn the walk goes on over the answers the chat was copied with. Each leads to the run it came from.
type Reader = Pick<ChatSourceKey, 'tenantId' | 'actorId'>

function singleAnswer(key: ChatSourceKey, answerId: string) {
  return sql`SELECT ${answerId}::uuid AS answer, ${key.threadId}::uuid AS thread, ${key.sessionId}::uuid AS session,
    ${key.agentId}::uuid AS agent, ${key.turnId}::uuid AS turn, ${key.messageId}::uuid AS question`
}

// Each path starts at its own bound answer. Keep that identity through every step, even when paths meet.
function observationPath(key: Reader, measuredTurn = false, batch = false) {
  // For a history batch the anchor is the observed turn itself. The binding
  // already joined the question, answer, turn and run under this exact reader.
  const first = batch ? sql`
      SELECT answer AS root, turn AS id, created_at, tenant_id, thread AS thread_id, session AS agent_session_id,
        agent AS agent_id, requested_by_user_id, answer, run, origin_kind, since, question AS since_id
      FROM bound WHERE valid AND turn IS NOT NULL AND agent IS NOT NULL AND visible` : sql`
      SELECT bound.answer AS root, t.id, t.created_at, t.tenant_id, t.thread_id, t.agent_session_id, t.agent_id,
        t.requested_by_user_id, m.id AS answer, r.id AS run, r.run_type AS origin_kind,
        asked.created_at AS since, asked.id AS since_id
      FROM bound JOIN public.chat_messages m ON m.id=bound.answer
      JOIN public.chat_turn t ON t.id=m.chat_turn_id AND t.final_message_id=m.id
        AND t.thread_id=m.thread_id AND t.status='completed'
      JOIN public.chat_messages asked ON asked.id=t.user_message_id
      JOIN public.agent_session_run r ON r.id=m.agent_session_run_id AND r.tenant_id=t.tenant_id
        AND r.chat_turn_id=t.id AND r.session_id=t.agent_session_id
      WHERE t.tenant_id=${key.tenantId}::uuid AND t.thread_id=bound.thread
        AND t.requested_by_user_id=${key.actorId}::uuid
        AND t.agent_id=bound.agent
        AND EXISTS (SELECT FROM public.chat_turn active WHERE active.id=bound.turn
          AND active.tenant_id=t.tenant_id AND active.thread_id=t.thread_id
          AND active.agent_session_id=bound.session AND active.agent_id=t.agent_id
          AND active.requested_by_user_id=t.requested_by_user_id AND active.user_message_id=bound.question
          AND active.cancel_requested_at IS NULL
          -- Generation fences the live reader. A history check binds the measured answer to its own turn.
          ${measuredTurn ? sql`` : sql`AND active.demo_hot_generation=public.demo_hot_chat_generation()`}
          AND (active.agent_session_id=t.agent_session_id OR EXISTS (
              SELECT FROM public.chat_messages click WHERE click.id=active.user_message_id AND click.thread_id=t.thread_id
                AND click.role='user' AND click.message_key=${CHAT_OWNER_FEEDBACK_MESSAGE_KEY}
                AND click.ai_context_enabled AND click.deleted_at IS NULL AND click.superseded_by_message_id IS NULL
                AND click.message_params#>>'{sender,user_id}'=active.requested_by_user_id::text
                AND click.message_params#>>'{owner_feedback,target_message_id}'=m.id::text))
          AND ${measuredTurn ? sql`active.id=t.id AND active.final_message_id=m.id AND active.status='completed'`
            : sql`(active.created_at,active.id)>(t.created_at,t.id)`})
        AND m.role='assistant' AND m.ai_context_enabled AND m.deleted_at IS NULL AND m.superseded_by_message_id IS NULL
        AND t.requested_by_user_id=public.app_current_user_id() AND t.tenant_id=public.app_current_tenant_id()`
  return sql`
    WITH RECURSIVE path AS (
      ${first}
      UNION ALL
      SELECT bound.answer, m.id, m.created_at, copy.tenant_id, m.thread_id, proof.session, NULL, copy.owner_user_id, m.id, proof.run, proof.run_type,
        coalesce(brought.since, m.created_at), coalesce(brought.since_id, m.id)
      FROM bound JOIN public.chat_messages m ON m.id=bound.answer
      JOIN public.chat_threads copy ON copy.id=m.thread_id AND copy.tenant_id=${key.tenantId}::uuid AND copy.owner_user_id=${key.actorId}::uuid
        AND copy.owner_user_id=public.app_current_user_id() AND copy.tenant_id=public.app_current_tenant_id()
      CROSS JOIN LATERAL (${provenCopy(sql`m`, sql`copy.tenant_id`, sql`copy.owner_user_id`)}) proof
      LEFT JOIN LATERAL (${broughtExchange(sql`m.thread_id`, sql`('infinity'::timestamptz, m.id)`, sql`m.id`)}) brought ON true
      WHERE m.thread_id=bound.thread AND m.chat_turn_id IS NULL AND proof.run IS NOT NULL
        AND m.role='assistant' AND m.ai_context_enabled AND m.deleted_at IS NULL AND m.superseded_by_message_id IS NULL
      UNION ALL
      SELECT p.root, prior.* FROM path p CROSS JOIN LATERAL (
      SELECT t.id, t.created_at, t.tenant_id, t.thread_id, t.agent_session_id, t.agent_id,
        t.requested_by_user_id, a.id, r.id, r.run_type, q.created_at, q.id
      FROM (
        SELECT h.id, h.created_at, h.tenant_id, h.thread_id, h.agent_session_id, h.agent_id, h.requested_by_user_id,
          h.status, h.user_message_id, h.final_message_id
        FROM public.chat_turn h
        WHERE h.thread_id=p.thread_id AND h.tenant_id=p.tenant_id AND ${countsAsExchange('h')} AND (h.created_at,h.id)<(p.created_at,p.id)
        ORDER BY h.created_at DESC, h.id DESC LIMIT 1
      ) t
      JOIN public.chat_messages a ON a.id=t.final_message_id AND a.thread_id=t.thread_id AND a.chat_turn_id=t.id
      JOIN public.chat_messages q ON q.id=t.user_message_id AND q.thread_id=t.thread_id
      JOIN public.agent_session_run r ON r.id=a.agent_session_run_id AND r.tenant_id=t.tenant_id
        AND r.chat_turn_id=t.id AND r.session_id=t.agent_session_id AND r.run_type='manual'
      -- A background answer owns its evidence. Never borrow a human turn's receipts for it.
      WHERE t.status='completed' AND t.requested_by_user_id=p.requested_by_user_id AND t.agent_id=p.agent_id
        AND t.agent_session_id=p.agent_session_id
        AND q.role='user' AND a.role='assistant' AND q.semantic_type='plain' AND a.semantic_type='plain'
        AND q.message_key IS NULL AND a.message_key IS NULL AND q.ai_context_enabled AND a.ai_context_enabled
        AND q.deleted_at IS NULL AND a.deleted_at IS NULL
        AND q.superseded_by_message_id IS NULL AND a.superseded_by_message_id IS NULL
        AND (q.message_params #>> '{sender,user_id}' IS NULL
          OR q.message_params #>> '{sender,user_id}' = p.requested_by_user_id::text)
        AND NOT EXISTS (SELECT FROM public.object_ref withheld WHERE withheld.tenant_id=t.tenant_id AND withheld.object_type='chat_message'
          AND withheld.object_id IN (a.id,q.id) AND ${withheldChatSource(key.actorId)})
      UNION ALL
      SELECT a.id, a.created_at, p.tenant_id, p.thread_id, proof.session, NULL, p.requested_by_user_id, a.id, proof.run, proof.run_type,
        brought.since, brought.since_id
      FROM (${broughtExchange(sql`p.thread_id`, sql`(p.since, p.since_id)`)}) brought
      JOIN public.chat_messages a ON a.id=brought.answer
      JOIN public.chat_messages q ON q.id=brought.question
      CROSS JOIN LATERAL (${provenCopy(sql`a`, sql`p.tenant_id`, sql`p.requested_by_user_id`)}) proof
      WHERE proof.run_type='manual' AND q.ai_context_enabled AND a.ai_context_enabled AND q.deleted_at IS NULL AND a.deleted_at IS NULL
        AND NOT EXISTS (SELECT FROM public.chat_turn h WHERE h.thread_id=p.thread_id AND h.tenant_id=p.tenant_id
          AND ${countsAsExchange('h')} AND (h.created_at,h.id)<(p.created_at,p.id))
        AND NOT EXISTS (SELECT FROM public.object_ref withheld WHERE withheld.tenant_id=p.tenant_id AND withheld.object_type='chat_message'
          AND withheld.object_id IN (a.id,q.id) AND ${withheldChatSource(key.actorId)})
      ) prior
      WHERE p.origin_kind='manual' AND NOT EXISTS (SELECT FROM public.tool_broker_run b WHERE b.tenant_id=p.tenant_id
          AND b.agent_session_run_id=p.run AND b.capability_id='workspace.read')
    )
    SELECT DISTINCT ON (root) root, tenant_id, run, answer, agent_session_id AS session FROM path ORDER BY root, created_at, id
  `
}

export async function assertObservationPath(tx: Transaction<Database>, key: ChatSourceKey, answerId: string, origin: string) {
  const { rows } = await sql<{ answer: string }>`WITH bound AS (${singleAnswer(key, answerId)}) SELECT answer FROM (${observationPath(key)}) selected`.execute(tx)
  if (rows[0]?.answer !== origin) throw new Error('CHAT_PREVIOUS_EVIDENCE_CHANGED')
}

export async function readChatReadReceipts(tx: Transaction<Database>, key: ChatSourceKey, answerId: string, measuredTurn = false) {
  return (await withKeptPlan(tx, () => sql<PriorRead>`/* named_plan:chat_answer_receipts_v1 */ WITH bound AS (${singleAnswer(key, answerId)})
    SELECT * FROM (${receiptQuery(key, measuredTurn)}) proof ORDER BY cited DESC, ref`.execute(tx))).rows
}

function receiptQuery(key: Reader, measuredTurn: boolean, batch = false) {
  // The conversation itself never has a source card. What was read from it underlies the answer all the same.
  // It is the chat of the run that answered: for a copied answer that is the original, not the copy.
  return sql`
    WITH reply AS MATERIALIZED (
      SELECT p.root, bound.thread, bound.agent, bound.session AS active_session, p.tenant_id, p.run, p.session,
        'chat_thread:' || answered.source_entity_id::text AS this_chat,
        a.sources, m.sources AS direct_sources, coalesce(t.created_at, m.created_at) AS created_at, NULLIF(p.answer,m.id) AS origin
      FROM (${observationPath(key, measuredTurn, batch)}) p JOIN bound ON bound.answer=p.root
      LEFT JOIN public.agent_session answered ON answered.id=p.session AND answered.tenant_id=p.tenant_id
      JOIN public.chat_messages a ON a.id=p.answer
      JOIN public.chat_messages m ON m.id=p.root
      LEFT JOIN public.chat_turn t ON t.id=m.chat_turn_id AND t.tenant_id=p.tenant_id
    ), cited AS (
      SELECT reply.root, s->>'entity_id' AS ref, s->>'title' AS title,
        CASE WHEN s->>'read_receipt' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          THEN (s->>'read_receipt')::uuid END AS receipt
      FROM reply CROSS JOIN LATERAL (
        SELECT value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(sources)='array' THEN sources ELSE '[]' END)
        UNION
        SELECT value FROM jsonb_array_elements(CASE WHEN origin IS NOT NULL AND jsonb_typeof(direct_sources)='array' THEN direct_sources ELSE '[]' END)
      ) AS cards(s)
      WHERE s->>'tool'='workspace_read' AND s->>'entity_type'=split_part(s->>'entity_id',':',1)
        AND s->'evidence_ids' ? (s->>'entity_id')
      UNION ALL
      SELECT bound.answer, ${UNPROVEN_COPY}, NULL, NULL FROM bound JOIN public.chat_messages m ON m.id=bound.answer JOIN public.chat_threads copy ON copy.id=m.thread_id
      LEFT JOIN LATERAL (SELECT true AS holds, proof.run FROM (${provenCopy(sql`m`, sql`copy.tenant_id`, sql`copy.owner_user_id`)}) proof) link ON true
      WHERE m.chat_turn_id IS NULL AND link.run IS NULL
        AND (${hasSources(sql`m`)} OR m.created_at<copy.created_at AND link.holds IS NULL)
    ), brought AS MATERIALIZED (
      -- The answers this chat was copied with behind a card that was handed on from one of them.
      SELECT DISTINCT c.root, proven.run, proven.session, proven.answered_at FROM cited c JOIN public.tool_broker_run b ON b.id=c.receipt
      JOIN reply ON reply.root=c.root AND reply.tenant_id=b.tenant_id AND reply.run<>b.agent_session_run_id
      CROSS JOIN LATERAL (${provenAnswers(sql`reply.thread`, sql`${key.tenantId}::uuid`, sql`${key.actorId}::uuid`, sql`b.agent_session_run_id`)}) proven
    ), card_numbers AS (
      SELECT reply.root, v.direct, s->>'entity_id' AS ref,
        CASE WHEN jsonb_typeof(s->'citation_number')='number' AND s->>'citation_number' ~ '^[1-9][0-9]{0,5}$'
          THEN (s->>'citation_number')::int END AS number
      FROM reply CROSS JOIN LATERAL (VALUES (true, reply.direct_sources), (false, reply.sources)) v(direct, list)
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(v.list)='array' THEN v.list ELSE '[]' END) s
      WHERE s->>'tool'='workspace_read' AND s->>'entity_id' IS NOT NULL
    ), claims AS (
      -- The directly preceding answer wins. The last read answer only fills numbers it does not contradict.
      SELECT DISTINCT c.root, c.ref, c.number FROM card_numbers c
      WHERE c.number IS NOT NULL AND (c.direct OR NOT EXISTS (SELECT FROM card_numbers d
        WHERE d.root=c.root AND d.direct AND d.number IS NOT NULL AND (d.ref=c.ref OR d.number=c.number)))
    ), numbers AS (
      SELECT root, ref, number FROM (SELECT root, ref, number, count(*) OVER (PARTITION BY root, ref) AS refs,
        count(*) OVER (PARTITION BY root, number) AS owners FROM claims) counted
      WHERE refs=1 AND owners=1
    ), pages AS MATERIALIZED (
      SELECT reply.root, reply.this_chat, b.id, b.completed_at, b.result_json->'result' AS page, b.status='partial' AS partial, NULL::text AS inherited
      FROM reply JOIN public.tool_broker_run b ON b.tenant_id=reply.tenant_id AND b.agent_session_run_id=reply.run
      WHERE b.capability_id='workspace.read' AND b.status IN ('completed','partial')
      UNION ALL
      -- A later opinion may quote the last observation without performing a new measurement.
      -- Reopen exactly that original page, never all older turns or unrelated records on the page.
      SELECT reply.root, reply.this_chat, b.id, b.completed_at, b.result_json->'result', b.status='partial', c.ref
      FROM cited c JOIN public.tool_broker_run b ON b.id=c.receipt
      JOIN reply ON reply.root=c.root AND reply.tenant_id=b.tenant_id
      JOIN public.agent_session_run r ON r.id=b.agent_session_run_id AND r.tenant_id=b.tenant_id
        AND r.session_id=reply.active_session AND r.run_type='manual'
      JOIN public.chat_turn t ON t.id=r.chat_turn_id AND t.tenant_id=r.tenant_id AND t.agent_session_id=r.session_id
        AND t.agent_id=reply.agent AND t.thread_id=reply.thread AND t.requested_by_user_id=${key.actorId}::uuid
        AND t.status='completed' AND t.created_at<reply.created_at AND b.agent_session_run_id<>reply.run
      JOIN public.chat_messages a ON a.id=t.final_message_id AND a.agent_session_run_id=r.id AND a.thread_id=t.thread_id
      JOIN public.chat_messages q ON q.id=t.user_message_id AND q.thread_id=t.thread_id
      WHERE b.capability_id='workspace.read' AND b.status IN ('completed','partial')
        AND a.ai_context_enabled AND q.ai_context_enabled AND a.deleted_at IS NULL AND q.deleted_at IS NULL
        AND a.superseded_by_message_id IS NULL AND q.superseded_by_message_id IS NULL
        AND NOT EXISTS (SELECT FROM public.object_ref withheld WHERE withheld.tenant_id=t.tenant_id AND withheld.object_type='chat_message'
          AND withheld.object_id IN (a.id,q.id) AND ${withheldChatSource(key.actorId)})
      UNION ALL
      -- The same for a page behind an answer this chat was copied with.
      SELECT reply.root, reply.this_chat, b.id, b.completed_at, b.result_json->'result', b.status='partial', c.ref
      FROM cited c JOIN public.tool_broker_run b ON b.id=c.receipt
      JOIN reply ON reply.root=c.root AND reply.tenant_id=b.tenant_id
      WHERE b.capability_id='workspace.read' AND b.status IN ('completed','partial') AND b.agent_session_run_id<>reply.run
        AND EXISTS (SELECT FROM brought WHERE brought.root=c.root AND brought.run=b.agent_session_run_id AND brought.answered_at<reply.created_at)
    ), knowledge_messages AS (
      -- An atomic window names its originals through page-local labels, not as records of their own.
      SELECT DISTINCT b.root, source.value->>'source_ref' AS ref
      FROM pages b
      CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(b.page#>'{read_adapter_meta,atomic_window,sources}')='object'
        THEN b.page#>'{read_adapter_meta,atomic_window,sources}' ELSE '{}' END) source
      WHERE source.value->>'source_ref' LIKE 'chat_message:%' AND b.inherited IS NULL
        AND b.page#>'{read_adapter_meta,source_refs}' ? (source.value->>'source_ref')
        AND EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(b.page->'records')='array'
          THEN b.page->'records' ELSE '[]' END) unit
          WHERE unit->>'ref' LIKE 'atomic_unit:%' AND unit->'source_refs' ? source.key)
    ), transcripts AS MATERIALIZED (
      SELECT b.root, entry->>'ref' AS ref,
        jsonb_agg(part - 'content_token' ORDER BY part->>'created_at', part->>'ref', b.completed_at) AS transcript
      FROM pages b
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(b.page->'records')='array'
        THEN b.page->'records' ELSE '[]' END) entry
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(entry->'messages')='array'
        THEN entry->'messages' ELSE '[]' END) part
      WHERE b.page#>>'{read_adapter_meta,query_shape}'='chat.transcript' AND b.inherited IS NULL
        AND (entry->>'ref' IN (SELECT ref FROM cited WHERE root=b.root) OR entry->>'ref'=b.this_chat)
        AND (b.page#>'{read_adapter_meta,source_refs}' ? (entry->>'ref') OR
             b.page#>'{provenance,source_refs}' ? (entry->>'ref'))
      GROUP BY b.root, entry->>'ref'
    ), items AS (
      SELECT DISTINCT ON (root, item->>'ref') root, id AS receipt, item->>'ref' AS ref, item->>'title' AS title,
        (page#>>'{read_adapter_meta,query_shape}'='email.sender_recency'
          AND jsonb_array_length(page->'records')=1 AND item->>'ref' LIKE 'email_message:%') AS single_mail,
        page->'read_adapter_meta' AS meta, page->'coverage' AS coverage,
        page#>>'{freshness,fetched_at}' AS fetched, item,
        partial OR CASE WHEN page#>>'{read_adapter_meta,query_shape}'='email.sender_recency' THEN
          page#>>'{coverage,status}' IS DISTINCT FROM 'complete_for_request'
          OR page#>>'{coverage,has_more}' IS DISTINCT FROM 'false'
          OR page#>>'{read_adapter_meta,mailbox_status,inactive}' IS DISTINCT FROM '0'
          OR page#>>'{read_adapter_meta,mailbox_status,sync_unavailable}' IS DISTINCT FROM '0'
          OR page->>'complete' IS NOT DISTINCT FROM 'false'
        ELSE (page->>'complete') IS DISTINCT FROM 'true' END AS partial,
        coalesce(page#>>'{read_adapter_meta,query_shape}'='chat.transcript' AND item->>'ref'=this_chat
          OR page#>>'{read_adapter_meta,query_shape}'='chat.run_summary' AND item->>'thread_ref'=this_chat, false) AS own
      FROM pages CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(page->'records')='array' THEN page->'records' ELSE '[]' END
      ) item
      WHERE item->>'ref' IS NOT NULL AND (inherited IS NULL OR inherited=item->>'ref') AND (
        page#>'{read_adapter_meta,source_refs}' ? (item->>'ref') OR page#>'{provenance,source_refs}' ? (item->>'ref'))
      -- A later header-only read of the same mail is not the selected observation.
      -- Prefer the exact cited page among the authorized candidates, including on equal timestamps.
      ORDER BY root, item->>'ref',
        EXISTS (SELECT FROM cited card WHERE card.root=pages.root AND card.ref=item->>'ref' AND card.receipt=pages.id) DESC,
        completed_at DESC, id DESC
    ), sessions AS (
      SELECT root, array_agg(session ORDER BY session) AS ids FROM (
        SELECT root, session FROM reply UNION SELECT root, session FROM brought
      ) shown GROUP BY root
    ), ceilings AS (
      SELECT root, max(number) AS ceiling FROM card_numbers GROUP BY root
    )
    SELECT coalesce(c.root,i.root) AS root, reply.origin AS "carriedFrom", coalesce(c.ref,i.ref) AS ref, i.receipt,
      reply.run, sessions.ids AS sessions, c.receipt AS "cardReceipt", coalesce(c.title,i.title) AS title,
      -- Plain-text replies on earlier releases have no card. A single observed
      -- mail still underlies their text and must be withheld on revocation.
      c.ref IS NOT NULL OR coalesce(i.single_mail,false) OR coalesce(i.own,false) AS cited, coalesce(i.own,false) AS own,
      n.number AS "citationNumber", ceilings.ceiling AS "numberCeiling",
      CASE WHEN i.ref LIKE 'chat_message:%' AND (c.receipt=i.receipt OR i.own AND c.ref IS NULL)
        AND i.meta->>'query_shape'='chat.run_summary' AND i.item->>'answer_ref'=i.ref
        AND i.meta->'source_refs' ? (i.item->>'thread_ref') AND i.meta->'source_refs' ? (i.item->>'question_ref')
        THEN jsonb_build_object('thread',i.item->>'thread_ref','question',i.item->>'question_ref',
          'at',i.item->>'started_at','completed',i.item->>'completed_at',
          'serverMs',i.item->'server_ms','browserMs',i.item->'browser_first_text_ms') END AS "measuredAnswer",
      -- A source card supplies a citation title. The matched broker row still owns both times.
      CASE WHEN i.ref LIKE 'email_message:%' THEN jsonb_build_object(
        'ref',i.ref,'subject',i.item->'subject','from_name',i.item->'from_name',
        'from_email_norm',i.item->'from_email_norm','received_at',i.item->'received_at','sent_at',i.item->'sent_at',
        'effective_at',i.item->'effective_at','direction',i.item->'direction') END AS "mailHeader",
      CASE WHEN i.ref LIKE 'email_message:%' THEN jsonb_build_object(
        'fetchedAt',i.fetched,'mailboxes',i.meta->'mailbox_status','index',i.meta->'index_lag',
        'coverage',jsonb_build_object('returned_count',i.coverage->'returned_count',
          'examined_count',i.coverage->'examined_count','omitted_count',i.coverage->'omitted_count',
          'lower_bound',i.meta->>'limitations' LIKE '%the reported match total is a floor, not an exact count.%'),
        'opened',CASE WHEN i.item#>>'{latest_message_detail,records,0,ref}'=i.ref
          AND jsonb_typeof(i.item#>'{latest_message_detail,records,0,speaker_text}')='string' THEN 1
          WHEN i.meta->>'query_shape'='email.sender_recency' AND NOT (i.item ? 'latest_message_detail') THEN 0
          ELSE NULL END) END AS "mailObservation",
      i.meta#>>'{knowledge_view,area}' AS area, coalesce(i.partial,true) AS partial,
      i.meta#>>'{index_lag,measured_at}' AS measured, i.meta#>'{index_lag,pending_job_count}' AS jobs,
      i.meta#>'{mailbox_status,inactive}' AS inactive, i.meta#>'{mailbox_status,no_recorded_sync}' AS unsynced,
      CASE WHEN i.item#>>'{latest_message_detail,records,0,ref}'=i.ref
        THEN i.item#>>'{latest_message_detail,records,0,speaker_text}' END AS excerpt,
      coalesce(i.item#>>'{latest_message_detail,records,0,ref}'=i.ref
        AND i.item#>'{latest_message_detail,records,0,speaker_source_coverage,complete}'='true'::jsonb
        AND i.item#>'{latest_message_detail,read_adapter_meta,coverage,complete_for_request}'='true'::jsonb
        AND i.item#>'{latest_message_detail,read_adapter_meta,coverage,has_more}'='false'::jsonb,
        false) AS "excerptComplete",
      km.ref IS NOT NULL AS "knowledgeMessage", tr.transcript
    FROM cited c FULL JOIN items i ON i.root=c.root AND i.ref=c.ref
    LEFT JOIN reply ON reply.root=coalesce(c.root,i.root)
    LEFT JOIN sessions ON sessions.root=coalesce(c.root,i.root)
    LEFT JOIN ceilings ON ceilings.root=coalesce(c.root,i.root)
    LEFT JOIN numbers n ON n.root=coalesce(c.root,i.root) AND n.ref=coalesce(c.ref,i.ref)
    LEFT JOIN knowledge_messages km ON km.root=c.root AND km.ref=c.ref AND c.receipt IS NULL
    LEFT JOIN transcripts tr ON tr.root=coalesce(c.root,i.root) AND tr.ref=coalesce(c.ref,i.ref)
    WHERE c.ref IS NOT NULL OR i.single_mail OR i.own OR i.meta#>>'{knowledge_view,area}' IN ('development','knowledge')
  `
}

// Bind only the assistant messages on the requested page. The receipt query is
// the same one used at turn start, including inherited observations and single
// mail results without a card. Never authorize a card by its text or title.
export async function historyAnswerReceipts(tx: Transaction<Database>, tenantId: string, userId: string,
  ids: readonly string[]) {
  return (await sql<{ answer: string; thread: string; turn: string; session: string; agent: string; question: string;
    valid: boolean; receipts: PriorRead[] }>`
    /* named_plan:chat_history_receipts_v1 */
    WITH bound AS MATERIALIZED (
      SELECT m.id AS answer, m.thread_id AS thread, t.id AS turn, coalesce(t.agent_session_id, link.session) AS session,
        t.created_at, t.tenant_id, t.requested_by_user_id, r.id AS run, r.run_type AS origin_kind, q.created_at AS since,
        m.ai_context_enabled AND m.deleted_at IS NULL AND m.superseded_by_message_id IS NULL AS visible,
        t.agent_id AS agent, t.user_message_id AS question, CASE WHEN m.chat_turn_id IS NULL
          -- Without a turn: a copy whose link holds, or words that never rested on anything.
          THEN link.run IS NOT NULL OR NOT ${hasSources(sql`m`)} AND (link.holds OR m.created_at>=h.created_at) IS TRUE
          ELSE (r.id IS NOT NULL AND q.id IS NOT NULL
          AND t.cancel_requested_at IS NULL AND t.status='completed'
          AND h.tenant_id=public.app_current_tenant_id() AND h.owner_user_id=public.app_current_user_id()
          AND NOT EXISTS (SELECT FROM public.object_ref withheld WHERE withheld.tenant_id=h.tenant_id
            AND withheld.object_type='chat_message' AND withheld.object_id=q.id AND ${withheldChatSource(userId)})) END AS valid
      FROM public.chat_messages m
      JOIN public.chat_threads h ON h.id=m.thread_id AND h.tenant_id=${tenantId}::uuid
        AND h.owner_user_id=${userId}::uuid AND h.visibility='private'
      LEFT JOIN public.chat_turn t ON t.id=m.chat_turn_id AND t.final_message_id=m.id
        -- Both thread IDs are non-null. Keep the lookup on the turn key: a thread scan per answer was quadratic.
        AND t.thread_id IS NOT DISTINCT FROM h.id AND t.tenant_id=h.tenant_id AND t.requested_by_user_id=h.owner_user_id
      LEFT JOIN public.agent_session_run r ON r.id=m.agent_session_run_id AND r.tenant_id=t.tenant_id
        AND r.chat_turn_id=t.id AND r.session_id=t.agent_session_id
      LEFT JOIN public.chat_messages q ON q.id=t.user_message_id AND q.thread_id=h.id
        AND q.ai_context_enabled AND q.deleted_at IS NULL AND q.superseded_by_message_id IS NULL
      LEFT JOIN LATERAL (SELECT true AS holds, proof.run, proof.session
        FROM (${provenCopy(sql`m`, sql`h.tenant_id`, sql`h.owner_user_id`)}) proof WHERE m.chat_turn_id IS NULL) link ON true
      WHERE m.id=ANY(${ids}::uuid[]) AND m.role='assistant'
    ), proofs AS (
      SELECT root, jsonb_agg(to_jsonb(proof) - 'root' ORDER BY ref) AS receipts
      FROM (${receiptQuery({ tenantId, actorId: userId }, true, true)}) proof
      WHERE proof.cited GROUP BY root
    )
    SELECT bound.answer, bound.thread, bound.turn, bound.session, bound.agent, bound.question, bound.valid, coalesce(proofs.receipts, '[]'::jsonb) AS receipts
    FROM bound LEFT JOIN proofs ON proofs.root=bound.answer
    -- The caller already knows every requested ID. Only a refusal or a cited receipt adds information.
    WHERE bound.valid IS NOT TRUE OR proofs.root IS NOT NULL
  `.execute(tx)).rows
}
