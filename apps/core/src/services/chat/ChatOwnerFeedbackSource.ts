import { CHAT_OWNER_FEEDBACK_MESSAGE_KEY } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { findRunSourceVisibility, findWithheldKnowledgeSources } from '../../db/repositories/objectRef'
import { chatThreadReadableBy } from '../ProactivePrivacy'

export const OWNER_FEEDBACK_NO_REPLY = 'owner_feedback_no_reply'
export const OWNER_FEEDBACK_SILENT_OUTPUT = '[OWNER_FEEDBACK_NO_REPLY]'

// A control response occupies the entire field. Quoting it inside an explanation is ordinary text.
export function containsPrivateFeedback(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() === OWNER_FEEDBACK_SILENT_OUTPUT
  return !!value && typeof value === 'object' && Object.values(value).some(containsPrivateFeedback)
}

const UP = 'Thumbs up means the user accepts that answer and found it good, the same as a written "Passt". If that answer proposed something or asked the user something, continue visibly now with what was accepted. Otherwise write no visible reply and end the turn; your memory step keeps what was good.'
const DOWN = 'Thumbs down means: check your own run for that answer (tools, sources, model) first, name in a short visible reply what you think went wrong, then ask exactly one concrete question.'
const CLICK = 'A thumbs up never approves an approval block, never sends mail and never deletes anything; those stay separate clicks by the user.'
const SILENT = `For a thumbs up that calls for silence, end MAIN with only ${OWNER_FEEDBACK_SILENT_OUTPUT} as private output and no tool calls. Do not put that marker in a chat_message_create body.`
const QUESTION = `For thumbs down, use one question mark, at the end of the one concrete question, and put nothing after it. You may name the rated run's recorded tool or model in this feedback reply.`
export const OWNER_FEEDBACK_INSTRUCTION = `[OWNER FEEDBACK] lines are the user's clicks on one of your earlier answers. ${UP} ${DOWN} ${CLICK}`
export const OWNER_FEEDBACK_SILENCE_RULE = `${SILENT} ${QUESTION}`

type Click = { verdict: string; previous?: unknown }
export const mayEndSilently = (click: Click | null | undefined) => click?.verdict === 'up' && click.previous !== 'down'

export function feedbackInstruction(click: Click, available: boolean) {
  if (click.previous === 'down' || click.verdict === 'none')
    return 'A changed or revoked thumbs down always gets a short visible reply. Ask if needed. ' + CLICK
  if (mayEndSilently(click)) return available ? [UP, CLICK, SILENT].join(' ')
    : 'The rated answer is unavailable. Give a brief visible reply explaining what cannot be checked. ' + CLICK
  return [DOWN, QUESTION, CLICK].join(' ')
}

type FeedbackMessage = { role: string; message_key?: string | null; message_params?: unknown; ai_context_enabled?: boolean | null }

export function readChatOwnerFeedback(message: FeedbackMessage | null | undefined) {
  if (message?.role !== 'user' || message.message_key !== CHAT_OWNER_FEEDBACK_MESSAGE_KEY ||
      message.ai_context_enabled === false) return null
  const { owner_feedback: feedback } = (message.message_params ?? {}) as {
    owner_feedback?: { verdict?: unknown; target_message_id?: unknown; previous?: unknown }
  }
  if (!feedback || (feedback.verdict !== 'up' && feedback.verdict !== 'down' && feedback.verdict !== 'none') ||
      typeof feedback.target_message_id !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(feedback.target_message_id)) return null
  return { verdict: feedback.verdict, targetMessageId: feedback.target_message_id, previous: feedback.previous }
}

export function ratedChatAnswer(db: Kysely<Database>, scope: { tenantId: string; threadId: string; userId: string }, targetId: string) {
  return db.selectFrom('chat_messages as answer')
    .innerJoin('chat_threads as thread', 'thread.id', 'answer.thread_id')
    .where('thread.tenant_id', '=', scope.tenantId).where('thread.id', '=', scope.threadId)
    .where(chatThreadReadableBy('thread', scope.userId))
    .where('answer.id', '=', targetId).where('answer.role', '=', 'assistant')
    .where('answer.deleted_at', 'is', null).where('answer.superseded_by_message_id', 'is', null)
    .where('answer.ai_context_enabled', '=', true)
    .where(sql<boolean>`not exists (select 1 from public.object_ref ref
      where ref.tenant_id = thread.tenant_id and (ref.no_ai_usage or ref.deleted_at is not null)
      and ((ref.object_type = 'chat_thread' and ref.object_id = thread.id)
        or (ref.object_type = 'chat_message' and ref.object_id = answer.id)
        or (ref.object_type = 'chat_run' and ref.object_id = answer.agent_session_run_id)
        or (ref.object_type = 'chat_turn' and ref.object_id = answer.chat_turn_id)))`)
}

/** Supply only the actual rated run's model and tool receipt names. Source bodies still use the chat's authorized reads. */
export async function readRatedChatFeedbackContext(
  db: Kysely<Database>, scope: { tenantId: string; threadId: string; userId: string },
  feedback: NonNullable<ReturnType<typeof readChatOwnerFeedback>>, source: { id: string; turnId?: string | null },
) {
  const withheld = await findWithheldKnowledgeSources(db, scope.tenantId, {
    threadId: scope.threadId, turnId: source.turnId, sourceMessageId: source.id, userId: scope.userId,
  }, 'user')
  if (withheld.rows[0]?.withheld !== false) return undefined
  const answer = await ratedChatAnswer(db, scope, feedback.targetMessageId)
    .select(['answer.content', 'answer.created_at', 'answer.agent_session_run_id']).executeTakeFirst()
  if (!answer) return { verdict: feedback.verdict, status: 'rated_answer_unavailable' } as const
  const base = { verdict: feedback.verdict, answer: answer.content, sent_at: answer.created_at }
  if (feedback.verdict !== 'down' || feedback.previous === 'down') return base
  const run = answer.agent_session_run_id && await db.selectFrom('agent_session_run as run')
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'run.session_id')
      .onRef('session.tenant_id', '=', 'run.tenant_id'))
    .select(['run.id', 'run.chat_turn_id']).where('run.tenant_id', '=', scope.tenantId)
    .where('run.id', '=', answer.agent_session_run_id)
    .where('session.source_entity_type', '=', 'chat_thread').where('session.source_entity_id', '=', scope.threadId)
    .executeTakeFirst()
  if (!run) return { ...base, run_status: 'unavailable' } as const
  const visibility = await findRunSourceVisibility(db, scope.tenantId, run.id)
  if (visibility?.no_ai_usage || visibility?.deleted_at ||
      (visibility && ['restricted', 'audit_only'].includes(visibility.visibility_scope)))
    return { ...base, run_status: 'unavailable' } as const
  const [attempts, steps] = await Promise.all([
    db.selectFrom('ai_provider_attempt as attempt')
      .leftJoin('ai_provider_attempt_outcome as outcome', join => join.onRef('outcome.attempt_id', '=', 'attempt.id')
        .onRef('outcome.tenant_id', '=', 'attempt.tenant_id'))
      .select(['attempt.resolved_model', 'outcome.reported_model'])
      .where('attempt.tenant_id', '=', scope.tenantId).where(eb => eb.or([
        eb('attempt.run_id', '=', run.id),
        ...(run.chat_turn_id ? [eb.and([eb('attempt.run_id', 'is', null), eb('attempt.thread_id', '=', scope.threadId),
          eb('attempt.logical_request_id', '=', run.chat_turn_id)])] : []),
      ])).orderBy('attempt.started_at').orderBy('attempt.id').execute(),
    db.selectFrom('agent_session_step').select(['tool_key', 'result_status'])
      .where('tenant_id', '=', scope.tenantId).where('run_id', '=', run.id)
      .where('tool_key', 'is not', null).orderBy('step_index').orderBy('id').execute(),
  ])
  return { ...base, run_status: 'available', models: [...new Set(attempts.map(row => row.reported_model ?? row.resolved_model))],
    tools: steps.map(row => ({ name: row.tool_key, status: row.result_status })) } as const
}
