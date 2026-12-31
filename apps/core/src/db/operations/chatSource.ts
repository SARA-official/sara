// Read a private text source for the new chat start. Use the existing tenant-bound connection.
// A source is data, never a lease. Recheck cancellation, permissions and lease at dispatch and commit.
// chatDispatch.ts owns queue admission. This read has no authority to claim, resume or deliver.
import { CHAT_OWNER_FEEDBACK_MESSAGE_KEY } from '@sara/contracts'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import { COMPANION_CONTEXT_KEY } from '../../services/chat/ChatContextNoticeKeys'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { isOwnWork } from '../../services/MailboxReadAccess'
import { broughtAlong } from './copiedMessages'

/**
 * SARA answers exactly the chats that her own installation has accepted. The database login decides, never an
 * environment or a process name: the activated Hot release has its generation, a replaced or dormant Hot
 * release has none, and every other installation (Stable, self-hosted, production) has zero.
 * Which of its processes answers is the business of dispatch and lease. Every caller binds t to the exact
 * tenant, user, session, turn and message.
 */
export const chatTurnOwnership = sql<boolean>`t.demo_hot_generation = public.demo_hot_chat_generation()`

// A silent or withdrawn click is not an exchange and cannot break the chain of earlier results.
export const countsAsExchange = (alias: 'p' | 'older' | 'h') => sql<boolean>`(
  ${sql.ref(alias + '.terminal_reason')} IS DISTINCT FROM 'owner_feedback_no_reply'
  AND ${sql.ref(alias + '.terminal_reason')} IS DISTINCT FROM 'owner_feedback_withdrawn')`

// Withdrawal disables the click itself. Its run's write receipts remain separate evidence.
export const withdrawnFeedback = (turn: 't' | 'p') => sql<boolean>`(
  ((${sql.ref(turn + '.status')} = 'cancelled' AND ${sql.ref(turn + '.terminal_reason')} = 'owner_feedback_withdrawn')
    OR (${sql.ref(turn + '.status')} = 'completed' AND ${sql.ref(turn + '.terminal_reason')} = 'owner_feedback_no_reply'))
  AND q.role = 'user' AND q.message_key = ${CHAT_OWNER_FEEDBACK_MESSAGE_KEY}
  AND q.message_params #>> '{sender,user_id}' = ${sql.ref(turn + '.requested_by_user_id')}::text
  AND q.message_params #>> '{owner_feedback,verdict}' = 'up' AND q.message_params ? 'owner_feedback_revoke')`

/** A thread's owner cannot override a private source reassigned to another user. */
export function withheldChatSource(owner: string | RawBuilder<unknown>) {
  return sql<boolean>`(withheld.no_ai_usage OR withheld.deleted_at IS NOT NULL
    OR (withheld.visibility_scope != 'tenant' AND withheld.owner_user_id IS DISTINCT FROM ${owner}::uuid))`
}

export type ChatSourceKey = Readonly<{
  tenantId: string
  actorId: string
  threadId: string
  turnId: string
  messageId: string
  sessionId: string
  agentId: string
}>

// The same cutoff applies at discovery and claim. A click after the message belongs to a later turn.
export function preparedReceiptCandidate(message: Pick<ChatSourceKey, 'threadId' | 'messageId'>) {
  // The event key of the message `m`, built here: built from the columns of `m` it cannot be asked of the key index
  // below row security, and every created-message event of the workspace is read instead.
  const eventKey = `chat:user_message:${message.threadId.toLowerCase()}:${message.messageId.toLowerCase()}`
  return sql<boolean>`a.decided_at <= m.created_at
    and coalesce(m.message_params->>'origin','') not in ('acceptance','lane_test')
    and not exists (select from public.agent_session_pending_event e
      where e.tenant_id=a.tenant_id and e.event_type='chat.message.created'
        and e.dedupe_key=${eventKey}
        and (e.event_payload ? 'test_actor' or e.event_payload ? 'run_origin' or e.event_payload ? 'comparison_test'))
    and (
    a.context_turn_id is null or exists (select from public.chat_turn previous
      where previous.tenant_id=a.tenant_id and previous.requested_by_user_id=a.user_id
      and previous.id=a.context_turn_id and previous.status in ('failed','cancelled') and previous.final_message_id is null))
    and not exists (select from jsonb_array_elements(a.results) entry
      where entry->>'reason'='DISPATCH_STARTED' or (entry->>'state'='unattempted' and entry->>'reason' is null))`
}

type Source = {
  preparedPending?: boolean
  preparedBound?: boolean
  preparedReceipts?: Awaited<ReturnType<typeof import('../../services/chat/PreparedApproval').readPreparedReceipts>>
  content: string
  sender: string | null
  testSender?: boolean
  displayName: string | null
  primaryLanguage: string | null
  timeZone: string | null
  hasEarlierMessages: boolean
  sentAt: Date
  selectedAnswerId?: string | null
  /** Set when the message is the user's click on an earlier answer. */
  feedback?: { verdict: 'up' | 'down' | 'none'; previous: string | null } | null
  companion?: { page: string; card: string | null } | null
}

/** No list of prior messages is hydrated. An existing conversation needs a bound continuity input. */
export async function readChatSource(db: Kysely<Database>, key: ChatSourceKey) {
  const { rows } = await sql<Source & { comparable: boolean }>`
    SELECT pg_current_xact_id_if_assigned() IS NULL AND current_user='sara_app' AS comparable,
      m.content, m.message_params #>> '{sender,class}' AS sender,
      coalesce(m.message_params->>'origin' IN ('acceptance','lane_test'), false) AS "testSender", m.created_at AS "sentAt", u.display_name AS "displayName",
      (exists (select from public.prepared_user_approval a where a.tenant_id=t.tenant_id
        and a.user_id=t.requested_by_user_id and ${preparedReceiptCandidate(key)}) or
      exists (select from public.prepared_chat_approval a where a.tenant_id=t.tenant_id
        and a.thread_id=t.thread_id and a.user_id=t.requested_by_user_id and ${preparedReceiptCandidate(key)})) as "preparedPending",
      (exists (select from public.prepared_user_approval a where a.tenant_id=t.tenant_id
        and a.user_id=t.requested_by_user_id and a.context_turn_id=t.id) or
      exists (select from public.prepared_chat_approval a where a.tenant_id=t.tenant_id
        and a.thread_id=t.thread_id and a.user_id=t.requested_by_user_id and a.context_turn_id=t.id)) as "preparedBound",
      u.language AS "primaryLanguage",
      -- The rated answer of a click is the selected one and is checked the same way.
      coalesce(m.message_params->>'selected_answer_id', CASE WHEN m.message_key = ${CHAT_OWNER_FEEDBACK_MESSAGE_KEY}
        THEN m.message_params #>> '{owner_feedback,target_message_id}' END) AS "selectedAnswerId",
      CASE WHEN m.message_key = ${CHAT_OWNER_FEEDBACK_MESSAGE_KEY} THEN jsonb_build_object(
        'verdict', m.message_params #>> '{owner_feedback,verdict}', 'previous', m.message_params #>> '{owner_feedback,previous}') END AS feedback,
      prefs.additional_preferences #>> '{locale,time_zone}' AS "timeZone",
      CASE WHEN page.id IS NOT NULL THEN jsonb_build_object(
        'page', page.content, 'card', CASE WHEN page.message_params #>> '{companion_context,path}' = '/today'
          THEN m.message_params->>'companion_today_card_text' END
      ) END AS companion,
      -- What chatContinuity.ts then reads: an earlier turn, or what this chat brought along.
      (EXISTS (SELECT FROM public.chat_turn older WHERE older.tenant_id = t.tenant_id AND older.thread_id = t.thread_id
          AND older.requested_by_user_id = t.requested_by_user_id AND ${countsAsExchange('older')} AND (older.created_at, older.id) < (t.created_at, t.id))
        OR EXISTS (SELECT FROM public.chat_messages prev WHERE prev.thread_id = h.id AND ${broughtAlong(sql`prev`)}
          AND (prev.created_at, prev.id) < (m.created_at, m.id))) AS "hasEarlierMessages"
    FROM public.chat_turn t
    JOIN public.chat_threads h ON h.id = t.thread_id AND h.tenant_id = t.tenant_id
      AND h.owner_user_id = t.requested_by_user_id AND h.visibility = 'private' AND NOT h.is_archived
    JOIN public.agent_session s ON s.id = t.agent_session_id AND s.tenant_id = t.tenant_id
      AND s.source_entity_type = 'chat_thread' AND s.source_entity_id = h.id AND s.session_type = 'chat'
      AND s.agent_id = t.agent_id AND s.agent_loop_version = t.agent_loop_version
    JOIN public.chat_messages m ON m.id = t.user_message_id AND m.thread_id = h.id
    LEFT JOIN public.chat_messages page ON page.id = (m.message_params->>'companion_page_id')::uuid
      AND page.thread_id = h.id AND page.created_at <= m.created_at AND page.role = 'system'
      AND page.message_key = ${COMPANION_CONTEXT_KEY} AND page.semantic_type = 'system_notice'
      AND page.message_params #>> '{companion_context,send_bound}' = 'true'
      AND page.ai_context_enabled IS TRUE AND page.deleted_at IS NULL AND page.superseded_by_message_id IS NULL
      AND EXISTS (SELECT FROM public.user_settings binding WHERE binding.tenant_id = t.tenant_id
        AND binding.user_id = t.requested_by_user_id AND binding.key = 'sara.companion'
        AND binding.value->>'thread_id' = h.id::text)
      AND NOT EXISTS (SELECT FROM public.object_ref ref WHERE ref.tenant_id = t.tenant_id
        AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL) AND (
          (ref.object_type = 'chat_message' AND ref.object_id = page.id) OR
          (ref.object_type = page.message_params #>> '{companion_context,object,type}'
            AND ref.object_id = (page.message_params #>> '{companion_context,object,id}')::uuid)))
    JOIN public.user_profiles u ON u.tenant_id = t.tenant_id AND u.user_id = t.requested_by_user_id AND u.is_active
    LEFT JOIN public.user_preferences prefs ON prefs.user_id = u.user_id
    WHERE t.id = ${key.turnId}::uuid AND t.tenant_id = ${key.tenantId}::uuid
      AND t.thread_id = ${key.threadId}::uuid AND t.requested_by_user_id = ${key.actorId}::uuid
      AND t.user_message_id = ${key.messageId}::uuid AND t.agent_session_id = ${key.sessionId}::uuid
      AND t.agent_id = ${key.agentId}::uuid AND t.cancel_requested_at IS NULL
      AND t.tenant_id = public.app_current_tenant_id() AND t.requested_by_user_id = public.app_current_user_id()
      AND ${chatTurnOwnership}
      AND EXISTS (SELECT FROM public.user_roles member WHERE member.tenant_id = t.tenant_id
        AND member.user_id = t.requested_by_user_id AND member.role IN ('user', 'admin'))
      AND m.role = 'user' AND m.semantic_type = 'plain' AND (m.message_key IS NULL OR
        (m.message_key = ${CHAT_OWNER_FEEDBACK_MESSAGE_KEY} AND m.message_params #>> '{owner_feedback,verdict}' IN ('up', 'down', 'none')))
      AND m.ai_context_enabled IS TRUE AND m.deleted_at IS NULL
      AND m.superseded_by_message_id IS NULL AND m.content IS NOT NULL
      AND (m.message_params #>> '{sender,user_id}' IS NULL
        OR m.message_params #>> '{sender,user_id}' = t.requested_by_user_id::text)
      AND NOT EXISTS (SELECT FROM public.object_ref withheld WHERE withheld.tenant_id = t.tenant_id
        AND ${withheldChatSource(key.actorId)}
        AND ((withheld.object_type = 'chat_message' AND withheld.object_id = m.id)
          OR (withheld.object_type = 'chat_thread' AND withheld.object_id = h.id)
          OR (withheld.object_type = 'user' AND withheld.object_id = u.user_id)))
  `.execute(db)
  const source = rows[0]
  if (rows.length !== 1 || !source) throw new Error('CHAT_START_SOURCE_UNAVAILABLE')
  if (source.preparedBound && source.sender === 'owner') {
    const { readPreparedReceipts } = await import('../../services/chat/PreparedApproval')
    source.preparedReceipts = await readPreparedReceipts(db, { tenantId: key.tenantId, userId: key.actorId, turnId: key.turnId })
  }
  // The pending hint controls only the initial claim. It is not evidence in the disclosure comparison.
  const { preparedPending, preparedBound, comparable, ...evidence } = source
  // The row check must use the same principal and mailbox purpose. Bound approvals
  // have a separate reader and keep their live source read.
  const view = comparable && !preparedBound ? disclosureReader(key) : undefined
  const value = { ...evidence, sentAt: source.sentAt.toISOString(), key: Object.freeze({ ...key }) }
  return Object.freeze(Object.defineProperties(value, { preparedPending: { value: preparedPending }, view: { value: view } }) as typeof value & { preparedPending?: boolean; view?: string })
}

export function disclosureReader(key: ChatSourceKey) {
  const context = getDatabaseTenantContext()
  return context?.tenantId === key.tenantId && context.userId === key.actorId &&
    !context.isPlatformAdmin && !context.login?.guest && !context.aiReader
    ? JSON.stringify([key, context, isOwnWork()]) : undefined
}
