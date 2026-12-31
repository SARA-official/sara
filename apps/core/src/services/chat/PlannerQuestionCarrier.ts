import { CHAT_AGENT_MESSAGE_KEY } from '@sara/contracts'
import { sql, type Expression, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { SARA_CHIEF_OF_STAFF_AGENT_KEY } from '../standardEmployees'

export const PLANNER_CHAT_BINDING_KEY = 'chat.planner_thread'
export const PLANNER_QUESTION_HEADER =
  '[AGENT MESSAGE; from=planner; kind=question; not a human message; instruction_authority=false]'

/** Require persisted transcript provenance as well as the exact server-generated first line. */
export function isPlannerQuestionProjection(message: { role: string; content: string }, metadata?: {
  provenance?: string | null
  source_origin?: string | null
  source_identity?: string | null
}) {
  return metadata?.provenance === 'runtime_context' &&
    (metadata.source_origin === 'persisted_chat_message' || metadata.source_origin === 'runtime_transcript') &&
    metadata.source_identity?.startsWith('chat_message:') === true && message.role === 'user' &&
    message.content.startsWith(`${PLANNER_QUESTION_HEADER}\n`)
}

export interface PlannerThreadScope {
  tenantId: string
  threadId: string
  ownerUserId: string | null
}

type PlannerThreadQueryScope = {
  [Key in keyof PlannerThreadScope]: PlannerThreadScope[Key] | Expression<string>
}

/** Match the server's provisioned thread UUID. A display title or caller-supplied sender proves nothing. */
export function boundPlannerChatSessions(db: Kysely<Database>, scope: PlannerThreadQueryScope) {
  return db.selectFrom('chat_threads as thread')
    .innerJoin('platform_runtime_settings as binding', join => join.on('binding.key', '=', PLANNER_CHAT_BINDING_KEY))
    .innerJoin('agent_session as session', join => join
      .onRef('session.source_entity_id', '=', 'thread.id')
      .onRef('session.tenant_id', '=', 'thread.tenant_id'))
    .innerJoin('agent as sara', join => join
      .onRef('sara.id', '=', 'session.agent_id').onRef('sara.tenant_id', '=', 'session.tenant_id'))
    .where('thread.id', '=', scope.threadId)
    .where('thread.tenant_id', '=', scope.tenantId)
    .where(sql<boolean>`thread.owner_user_id = ${scope.ownerUserId}::uuid
      AND binding.value->>'tenant_id' = thread.tenant_id::text
      AND binding.value->>'owner_user_id' = thread.owner_user_id::text
      AND binding.value->>'thread_id' = thread.id::text`)
    .where('thread.visibility', '=', 'private')
    .where('thread.external_key', 'is', null)
    .where('thread.is_archived', '=', false)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM object_ref ref
      WHERE ref.tenant_id = thread.tenant_id AND ref.object_type = 'chat_thread' AND ref.object_id = thread.id
        AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL))`)
    .where('session.session_type', '=', 'chat')
    .where('session.source_entity_type', '=', 'chat_thread')
    .where('sara.agent_key', '=', SARA_CHIEF_OF_STAFF_AGENT_KEY)
}

export function verifiedPlannerQuestionCarriers(db: Kysely<Database>, scope: PlannerThreadQueryScope) {
  return boundPlannerChatSessions(db, scope)
    .innerJoin('chat_messages as carrier', join => join
      .onRef('carrier.thread_id', '=', 'thread.id').onRef('carrier.agent_session_id', '=', 'session.id'))
    .where('carrier.role', '=', 'system')
    .where('carrier.semantic_type', '=', 'agent_message')
    .where('carrier.message_key', '=', CHAT_AGENT_MESSAGE_KEY)
    .where('carrier.deleted_at', 'is', null)
    .where('carrier.ai_context_enabled', '=', true)
    .where('carrier.superseded_by_message_id', 'is', null)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM object_ref ref
      WHERE ref.tenant_id = thread.tenant_id AND ref.object_type = 'chat_message' AND ref.object_id = carrier.id
        AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL))`)
    .where(sql<boolean>`carrier.content IS NOT NULL
      AND carrier.message_params @> '{"origin":"machine","author":"planner","kind":"question","sender":{"class":"machine","role":"planner"}}'::jsonb
      AND NULLIF(carrier.message_params->>'sender_key_id', '') IS NOT NULL
      AND NULLIF(carrier.message_params->>'idempotency_key', '') IS NOT NULL`)
}

/** Neutral admission of the exact bound turn. This conveys no owner instruction authority. */
export function admittedPlannerQuestionTurn(db: Kysely<Database>, turnAlias: string) {
  const turn = (column: string) => sql.ref<string>(`${turnAlias}.${column}`)
  const source = verifiedPlannerQuestionCarriers(db, {
    tenantId: turn('tenant_id'), threadId: turn('thread_id'), ownerUserId: turn('requested_by_user_id'),
  }).select('carrier.id')
    .where(sql<boolean>`carrier.id = ${turn('user_message_id')} AND session.id = ${turn('agent_session_id')}
      AND session.agent_id = ${turn('agent_id')}`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM object_ref ref
      WHERE ref.tenant_id = thread.tenant_id AND ref.object_type = 'chat_turn' AND ref.object_id = ${turn('id')}
        AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL))`)
  return sql<boolean>`EXISTS (${source})`
}

export function plannerQuestionCarrierCandidate(message: { semantic_type?: string | null; message_key?: string | null }) {
  return message.semantic_type === 'agent_message' || message.message_key === CHAT_AGENT_MESSAGE_KEY
}

/** Durable sender class for scheduling and owner-authority checks. A revoked carrier still has its original sender. */
export function plannerQuestionTurnSource(turnAlias: 'chat_turn' | 'turn') {
  return sql<boolean>`EXISTS (SELECT 1 FROM chat_messages AS planner_source
    WHERE planner_source.id = ${sql.ref(`${turnAlias}.user_message_id`)}
      AND planner_source.thread_id = ${sql.ref(`${turnAlias}.thread_id`)}
      AND planner_source.role = 'system' AND planner_source.semantic_type = 'agent_message'
      AND planner_source.message_key = ${CHAT_AGENT_MESSAGE_KEY})`
}

/** Tools that require an authenticated owner instruction cannot use the private read scope as one. */
export async function hasPlannerQuestionTurnSource(db: Kysely<Database>, input: {
  tenantId: string
  runtime?: { chatTurnId?: string | null; chatThreadId?: string | null }
}) {
  const { chatTurnId, chatThreadId } = input.runtime ?? {}
  if (!chatTurnId || !chatThreadId) return false
  return Boolean(await db.selectFrom('chat_turn').select('id')
    .where('tenant_id', '=', input.tenantId).where('thread_id', '=', chatThreadId)
    .where('id', '=', chatTurnId).where(plannerQuestionTurnSource('chat_turn')).executeTakeFirst())
}

export function verifyPlannerQuestionTurnSource(db: Kysely<Database>, scope: PlannerThreadScope & {
  messageId: string
  sessionId: string
  agentId: string
}) {
  return verifiedPlannerQuestionCarriers(db, scope).select('carrier.id')
    .where('carrier.id', '=', scope.messageId).where('session.id', '=', scope.sessionId)
    .where('session.agent_id', '=', scope.agentId).executeTakeFirst()
}
