import { sql, type Kysely } from 'kysely'
import type { ThinkingProfileFields } from '../../ai-runtime/capabilities/thinkingLevel'
import type { ChatOverrides, ChatResolvedEvent } from '../../ai-runtime/profiles/chatSettings'
import type { Database } from '../../config/database'
import { agentSessionScope, lifecycleFindUnfinishedTurnRun, lifecycleLockChatSession } from '../../db/repositories/agentSession'
import { runEndNotice } from '../../db/operations/runEndNotice'
import { resolveOnboardingChatContext } from '../../onboarding/onboardingChatContext'

export interface OnboardingGreetingRetry {
  tenantId: string
  threadId: string
  userId: string
  turnId: string
  override: ChatOverrides
  thinking: ThinkingProfileFields
  settings: ChatResolvedEvent
}

/** Reuse the opening user message and existing Chat wake after a failed onboarding greeting. */
export function reopenOnboardingGreeting(db: Kysely<Database>, input: OnboardingGreetingRetry) {
  return db.transaction().execute(async trx => {
    const { tenantId, threadId, userId } = input
    if (!await resolveOnboardingChatContext(trx, { tenantId, userId }, threadId)) return null
    const turn = await trx.selectFrom('chat_turn').selectAll()
      .where('tenant_id', '=', tenantId).where('thread_id', '=', threadId)
      .where('requested_by_user_id', '=', userId)
      .orderBy('created_at', 'desc').orderBy('id', 'desc').limit(1).forNoKeyUpdate().executeTakeFirst()
    if (!turn || turn.id !== input.turnId || !turn.agent_session_id || turn.cancel_requested_at) return null
    if (['queued', 'dispatching', 'running', 'background'].includes(turn.status)) return turn
    if (turn.status !== 'failed' || turn.active_run_id) return null

    const sessionId = turn.agent_session_id
    const scope = agentSessionScope(tenantId, trx)
    const session = await lifecycleLockChatSession(scope, sessionId, threadId)
    if (!session || session.status === 'cancelled' || session.active_run_id) return null
    const unfinishedRun = await lifecycleFindUnfinishedTurnRun(scope, sessionId, turn.id)
    if (unfinishedRun) return null
    const source = await trx.selectFrom('chat_messages').select('id')
      .where('id', '=', turn.user_message_id).where('thread_id', '=', threadId)
      .where('role', '=', 'user').where('deleted_at', 'is', null).where('ai_context_enabled', 'is not', false)
      .executeTakeFirst()
    if (!source) return null

    if (turn.final_message_id) {
      // Failure notices are historical receipts. Their run and original turn remain attributable without
      // occupying the turn's sole final-answer slot, and so does a beginning of an answer under such a notice.
      const notice = await trx.selectFrom('chat_messages').select('id').where('thread_id', '=', threadId)
        .where('chat_turn_id', '=', turn.id).where('semantic_type', '=', 'error_notice')
        .where(eb => eb.or([eb('role', '=', 'assistant'), runEndNotice('chat_messages')])).executeTakeFirst()
      if (!notice) return null
      await trx.updateTable('chat_messages').set({
        chat_turn_id: null,
        message_params: sql`message_params || jsonb_build_object('onboarding_failed_turn_id', ${turn.id}::text)`,
      }).where('id', 'in', [notice.id, turn.final_message_id]).where('thread_id', '=', threadId)
        .where('chat_turn_id', '=', turn.id).execute()
    }

    const event = await trx.updateTable('agent_session_pending_event')
      .set({
        processed_at: null, disposition: null,
        event_payload: sql`event_payload || ${JSON.stringify({
          chat_model: input.override.model, chat_thinking: 'default',
          chat_preset_thinking: input.thinking, chat_settings: input.settings,
        })}::jsonb`,
      }).where('tenant_id', '=', tenantId).where('session_id', '=', sessionId)
      .where('event_type', '=', 'chat.message.created')
      .where('dedupe_key', '=', `chat:user_message:${threadId}:${turn.user_message_id}`)
      .where(sql<boolean>`event_payload ->> 'chat_turn_id' = ${turn.id}`)
      .where(sql<boolean>`event_payload ->> 'message_id' = ${turn.user_message_id}`)
      .returning('id').executeTakeFirstOrThrow()
    const now = new Date()
    await trx.updateTable('chat_threads').set({
      ai_settings: sql`coalesce(ai_settings, '{}'::jsonb) || ${JSON.stringify(input.override)}::jsonb`,
      updated_at: now,
    }).where('id', '=', threadId).where('tenant_id', '=', tenantId)
      .where('owner_user_id', '=', userId).where('visibility', '=', 'private').returning('id').executeTakeFirstOrThrow()
    return trx.updateTable('chat_turn').set({
      status: 'queued', final_message_id: null, terminal_reason: null, completed_at: null,
      queue_job_id: `ai_employee_chat_turn_${turn.id}_retry_${now.getTime()}_${event.id}`, updated_at: now,
    }).where('tenant_id', '=', tenantId).where('id', '=', turn.id).returningAll().executeTakeFirstOrThrow()
  })
}
