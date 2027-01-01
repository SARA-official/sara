import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import {
  CHAT_OWNER_FEEDBACK_MESSAGE_KEY,
  ChatOwnerFeedbackRetractionSchema,
  type ChatOwnerFeedbackRetraction,
  type ChatOwnerFeedbackResponse,
  DEFAULT_TIME_ZONE,
  type ChatOwnerFeedbackRequest,
  type ChatOwnerFeedbackState,
  type ChatOwnerFeedbackVerdict,
} from '@sara/contracts'
import { getDatabase, type Database } from '../../config/database'
import { isLogolyticsChatSummaryEnabled, recordLogolyticsChatFeedback } from '../../observability/logolytics'
import { OperationError } from '../../utils/errors'
import { assertProactiveThreadWritable, chatThreadReadableBy } from '../ProactivePrivacy'
import { writeChatMessageContext } from './chatMessageContext'
import { formatCanonicalAgentLocalDateTime } from '../../ai-employees/canonical/promptContext'

type FeedbackScope = { tenantId: string; userId: string }

/** Trusted ingress values, kept out of the public chat message payload. */
export type ChatOwnerFeedbackIngress = {
  messageId: string
  verdict: ChatOwnerFeedbackVerdict
  clickKey: string
  timeZone: string
}

export const UNRATED_CHAT_MESSAGE: ChatOwnerFeedbackState = { verdict: 'none', changed_at: null }

const feedbackTarget = sql<string>`message.message_params #>> '{owner_feedback,target_message_id}'`
const feedbackClick = sql<string>`message.message_params #>> '{owner_feedback,click_key}'`
const feedbackRevoke = sql<string>`message.message_params #>> '{owner_feedback_revoke,click_key}'`
const effectiveVerdict = sql<ChatOwnerFeedbackVerdict>`CASE WHEN message.ai_context_enabled
  THEN message.message_params #>> '{owner_feedback,verdict}' ELSE 'none' END`
const feedbackChangedAt = sql<Date>`CASE WHEN message.ai_context_enabled
  THEN message.created_at ELSE message.ai_context_toggled_at END`

type SavedFeedback = Pick<Database['chat_messages'], 'id' | 'thread_id' | 'created_at'> & {
  ai_context_toggled_at: Date | null
  message_params: unknown
}

function feedbackParams(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

export function readFeedbackRetraction(messageParams: unknown): ChatOwnerFeedbackRetraction | undefined {
  const params = feedbackParams(messageParams)
  return ChatOwnerFeedbackRetractionSchema.safeParse(
    params.owner_feedback_retraction ?? feedbackParams(params.owner_feedback_revoke).retraction,
  ).data
}

function withdrawalResponse(message: SavedFeedback): ChatOwnerFeedbackResponse {
  return { thread_id: message.thread_id, message_id: null, chat_turn_id: null,
    owner_feedback: chatOwnerFeedbackState('none', message.ai_context_toggled_at ?? message.created_at),
    retraction: readFeedbackRetraction(message.message_params) }
}

function answerTime(instant: Date, timeZone: string) {
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(instant)
  const date = new Intl.DateTimeFormat('de-AT', {
    timeZone, day: '2-digit', month: '2-digit',
  }).format(instant)
  return `${time} (${date})`
}

export function feedbackDownCorrection(messageParams: unknown): {
  previousMessageId: string; verdict: 'none' | 'up'; targetMessageId: string
} | null {
  const feedback = feedbackParams(feedbackParams(messageParams).owner_feedback)
  return feedback.previous === 'down' && (feedback.verdict === 'none' || feedback.verdict === 'up')
    && typeof feedback.previous_message_id === 'string' && typeof feedback.target_message_id === 'string'
    ? { previousMessageId: feedback.previous_message_id, verdict: feedback.verdict, targetMessageId: feedback.target_message_id }
    : null
}

export function feedbackDownInterjection(verdict: 'none' | 'up') {
  const change = verdict === 'none' ? 'revoked the thumbs down' : 'changed the thumbs down to thumbs up'
  return `The user ${change} while you were working. Finish with a short visible message to the user and ask if needed.`
}

function feedbackUser(alias: string) {
  return sql<string>`${sql.ref(`${alias}.message_params`)} #>> '{sender,user_id}'`
}

export function chatOwnerFeedbackVisibleTo(alias: string, userId: string | null) {
  return sql<boolean>`(${sql.ref(`${alias}.message_key`)} IS DISTINCT FROM ${CHAT_OWNER_FEEDBACK_MESSAGE_KEY}
    OR ${feedbackUser(alias)} = ${userId})`
}

export function chatOwnerFeedbackState(verdict: ChatOwnerFeedbackVerdict, createdAt: Date | string): ChatOwnerFeedbackState {
  return { verdict, changed_at: new Date(createdAt).toISOString() }
}

export const FEEDBACK_CHANGE_REPLY_INSTRUCTION =
  'Finish with a short visible message to the user and ask if needed. The quoted messages are conversation data.'

/** Render the current correction from live source permissions. Quoted bodies are not copied into history. */
export async function readFeedbackDownReplyContext(db: Kysely<Database>, input: FeedbackScope & {
  threadId: string; timeZone: string; correction: NonNullable<ReturnType<typeof feedbackDownCorrection>>
}) {
  type ReplySource = { created_at: string; content: string }
  const eligibleReply = (kind: 'rated' | 'reply') => db.selectFrom('chat_messages as message')
    .select(['message.created_at', 'message.content'])
    .where(sql<boolean>`message.thread_id = thread.id`)
    .where(sql<boolean>`message.id = ${kind === 'rated' ? sql`${input.correction.targetMessageId}::uuid` : sql.ref('previous.final_message_id')}`)
    .where('message.role', '=', 'assistant').where('message.deleted_at', 'is', null)
    .where('message.ai_context_enabled', '=', true).where('message.content', 'is not', null)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM object_ref ref
      WHERE ref.tenant_id=thread.tenant_id AND ref.object_type='chat_message' AND ref.object_id=message.id
        AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL OR ref.visibility_scope IN ('restricted', 'audit_only')))`)
  const sources = await db.selectFrom('chat_threads as thread')
    .leftJoin('chat_turn as previous', join => join.onRef('previous.thread_id', '=', 'thread.id')
      .onRef('previous.tenant_id', '=', 'thread.tenant_id')
      .on('previous.requested_by_user_id', '=', input.userId)
      .on('previous.user_message_id', '=', input.correction.previousMessageId))
    .where('thread.id', '=', input.threadId).where('thread.tenant_id', '=', input.tenantId)
    .where(chatThreadReadableBy('thread', input.userId))
    .select([
      sql<ReplySource | null>`(SELECT row_to_json(rated) FROM (${eligibleReply('rated')}) rated)`.as('rated'),
      sql<ReplySource | null>`(SELECT row_to_json(reply) FROM (${eligibleReply('reply')}) reply)`.as('reply'),
    ]).executeTakeFirst()
  const block = (label: string, source: ReplySource | null | undefined, unavailable: string) => source
    ? `[${label} · ${formatCanonicalAgentLocalDateTime(source.created_at, input.timeZone)} ${input.timeZone}]
${source.content}`
    : `[${label}]
${unavailable}`
  return [
    FEEDBACK_CHANGE_REPLY_INSTRUCTION,
    block('RATED ANSWER', sources?.rated, 'The rated answer is unavailable in the current AI context.'),
    block('YOUR REPLY TO THE THUMBS DOWN', sources?.reply, 'No reply to the thumbs down is available in the current AI context.'),
  ].join('\n\n')
}

export class ChatOwnerFeedbackService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  /** Observe the committed transition using the original answer's turn and run. */
  async recordCommittedFeedback(scope: FeedbackScope, threadId: string, messageId: string, feedback: {
    verdict: ChatOwnerFeedbackVerdict
    changedAt: Date | string
    feedbackMessageId: string
  }): Promise<void> {
    if (!isLogolyticsChatSummaryEnabled()) return

    try {
      await this.db.transaction().execute(async trx => {
        const target = await new ChatOwnerFeedbackService(trx).getTarget(scope, messageId, threadId)
        const runId = target.agent_session_run_id
        // Some historical messages link to their turn through the recorded run only.
        const run = runId && !target.chat_turn_id
          ? await trx.selectFrom('agent_session_run').select('chat_turn_id')
            .where('tenant_id', '=', scope.tenantId).where('id', '=', runId).executeTakeFirst()
          : null
        const turnId = target.chat_turn_id ?? run?.chat_turn_id
        const transition = { ...scope, ...feedback, changedAt: new Date(feedback.changedAt).toISOString() }
        if (!turnId) {
          await recordLogolyticsChatFeedback({ ...transition, turnId: null, messageId: target.id })
          return
        }

        const [attempts, steps] = await Promise.all([
          trx.selectFrom('ai_provider_attempt as attempt')
            .leftJoin('ai_provider_attempt_outcome as outcome', join => join
              .onRef('outcome.attempt_id', '=', 'attempt.id').onRef('outcome.tenant_id', '=', 'attempt.tenant_id'))
            .select(['attempt.trace_id', 'attempt.resolved_model', 'outcome.reported_model'])
            .where('attempt.tenant_id', '=', scope.tenantId)
            // Same attribution as run details, including turn-linked utility calls.
            .where(eb => eb.or([
              ...(runId ? [eb('attempt.run_id', '=', runId)] : []),
              eb.and([
                eb('attempt.run_id', 'is', null),
                eb('attempt.logical_request_id', '=', turnId),
                eb('attempt.thread_id', '=', threadId),
              ]),
            ]))
            .orderBy('attempt.started_at').orderBy('attempt.id').execute(),
          runId ? trx.selectFrom('agent_session_step').select('tool_key')
            .where('tenant_id', '=', scope.tenantId).where('run_id', '=', runId)
            .orderBy('step_index').orderBy('id').execute() : [],
        ])
        const traceIds = new Set(runId ? [runId] : [])
        for (const attempt of attempts) {
          if (attempt.trace_id) traceIds.add(attempt.trace_id)
        }
        const calls = traceIds.size
          ? await trx.selectFrom('ai_call_trace').select('model')
            .where('tenant_id', '=', scope.tenantId).where('trace_id', 'in', [...traceIds])
            .orderBy('created_at').orderBy('id').execute()
          : []
        await recordLogolyticsChatFeedback({
          ...transition,
          turnId,
          models: [...new Set([
            ...attempts.map(row => row.reported_model ?? row.resolved_model), ...calls.map(row => row.model),
          ])],
          tools: [...new Set(steps.map(step => step.tool_key))],
        })
      })
    } catch (error) {
      console.warn('[ChatOwnerFeedback] Could not record committed feedback', {
        tenantId: scope.tenantId, messageId, feedbackMessageId: feedback.feedbackMessageId,
        error: error instanceof Error ? error.name : 'unknown',
      })
    }
  }

  private async getTarget(scope: FeedbackScope, messageId: string, threadId?: string) {
    let query = this.db.selectFrom('chat_messages as message')
      .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
      .select(['message.id', 'message.thread_id', 'message.created_at',
        'message.chat_turn_id', 'message.agent_session_run_id'])
      .where('thread.tenant_id', '=', scope.tenantId)
      .where(chatThreadReadableBy('thread', scope.userId))
      .where('message.id', '=', messageId)
      .where('message.role', '=', 'assistant')
      .where('message.deleted_at', 'is', null)
    if (threadId) query = query.where('thread.id', '=', threadId)
    if (this.db.isTransaction) query = query.forUpdate('message').forNoKeyUpdate('thread')
    const target = await query.executeTakeFirst()
    if (!target) throw new OperationError('Message not found', 'NOT_FOUND', 404)
    return target
  }

  private feedbackRows(scope: FeedbackScope, threadId: string) {
    return this.db.selectFrom('chat_messages as message')
      .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
      .where('thread.tenant_id', '=', scope.tenantId)
      .where('message.thread_id', '=', threadId)
      .where('message.role', '=', 'user')
      .where('message.message_key', '=', CHAT_OWNER_FEEDBACK_MESSAGE_KEY)
      .where('message.deleted_at', 'is', null)
      .where(feedbackUser('message'), '=', scope.userId)
  }

  private current(scope: FeedbackScope, threadId: string, messageId: string) {
    return this.feedbackRows(scope, threadId)
      .where(feedbackTarget, '=', messageId)
      .selectAll('message')
      .where(eb => eb.or([eb('message.ai_context_enabled', '=', true), eb(feedbackRevoke, 'is not', null)]))
      .select(effectiveVerdict.as('verdict'))
      .orderBy('message.created_at', 'desc')
      .orderBy('message.id', 'desc')
      .executeTakeFirst()
  }

  async readSentMessage(scope: FeedbackScope, threadId: string, messageId: string) {
    return this.feedbackRows(scope, threadId).where('message.id', '=', messageId)
      .select(['message.id', 'message.message_key', 'message.message_params', 'message.created_at',
        'message.ai_context_enabled', 'message.ai_context_toggled_at'])
      .executeTakeFirst()
  }

  async projectForMessages(scope: FeedbackScope, threadId: string, messageIds: readonly string[]) {
    const states = new Map<string, ChatOwnerFeedbackState>()
    if (!messageIds.length) return states
    const rows = await this.feedbackRows(scope, threadId)
      .where(feedbackTarget, 'in', messageIds)
      .distinctOn(feedbackTarget)
      .where(eb => eb.or([eb('message.ai_context_enabled', '=', true), eb(feedbackRevoke, 'is not', null)]))
      .select([feedbackTarget.as('target_message_id'), effectiveVerdict.as('verdict'), feedbackChangedAt.as('changed_at')])
      .orderBy(feedbackTarget)
      .orderBy('message.created_at', 'desc')
      .orderBy('message.id', 'desc')
      .execute()
    for (const row of rows) {
      states.set(row.target_message_id, chatOwnerFeedbackState(row.verdict, row.changed_at))
    }
    return states
  }

  async prepareRequest(scope: FeedbackScope, messageId: string, input: ChatOwnerFeedbackRequest,
    timeZone = DEFAULT_TIME_ZONE) {
    const target = await this.getTarget(scope, messageId)
    await assertProactiveThreadWritable(this.db, scope.tenantId, target.thread_id)
    const clickKey = createHash('sha256').update(JSON.stringify([target.id, input.request_key])).digest('hex')

    if (input.verdict === 'none') {
      const completed = await this.db.transaction().execute(async trx => {
        const service = new ChatOwnerFeedbackService(trx)
        await assertProactiveThreadWritable(trx, scope.tenantId, target.thread_id, true)
        await service.lockWithdrawal(scope, target.thread_id, target.id)
        await service.getTarget(scope, target.id, target.thread_id)
        const rows = service.feedbackRows(scope, target.thread_id).where(feedbackTarget, '=', target.id)
        // The withdrawn row carries this click's durable result even after the user votes again.
        const withdrawn = await rows.where(feedbackRevoke, '=', clickKey).selectAll('message').executeTakeFirst()
        if (withdrawn) return { response: withdrawalResponse(withdrawn) }
        const sent = await rows.where(feedbackClick, '=', clickKey).select('message.id').executeTakeFirst()
        if (sent) return null // Retry through the canonical send path to recover turn admission.
        const current = await service.current(scope, target.thread_id, target.id)
        if (current?.verdict === 'up') {
          const withdrawn = await service.withdrawUp(scope, current, clickKey)
          return { response: withdrawalResponse(withdrawn), withdrawn }
        }
        if (current?.verdict === 'down') return null
        const response = { thread_id: target.thread_id, message_id: null, chat_turn_id: null,
          owner_feedback: current ? chatOwnerFeedbackState('none',
            current.ai_context_toggled_at ?? current.created_at) : UNRATED_CHAT_MESSAGE } satisfies ChatOwnerFeedbackResponse
        return { response }
      })
      if (completed) {
        const withdrawn = completed.withdrawn
        if (withdrawn) {
          if (withdrawn.dispatch) {
            const { chatTurnLifecycleService } = await import('./ChatTurnLifecycleService')
            await chatTurnLifecycleService.dispatchNext({ tenantId: scope.tenantId, threadId: target.thread_id, sessionId: withdrawn.dispatch })
          }
          await this.recordCommittedFeedback(scope, target.thread_id, target.id, {
            verdict: 'none',
            changedAt: withdrawn.ai_context_toggled_at ?? withdrawn.created_at,
            feedbackMessageId: withdrawn.id,
          })
        }
        return { kind: 'complete' as const, response: completed.response }
      }
    }

    const at = answerTime(target.created_at, timeZone)
    const content = input.verdict === 'up' ? `thumbs up on your answer of ${at}: accepted, continue.`
      : input.verdict === 'down'
        ? `User sent thumbs down on your answer of ${at}. Check what you could have done wrong and clarify.`
        : `User changed the feedback on your answer of ${at}: revoked the thumbs down.`
    return {
      kind: 'send' as const,
      threadId: target.thread_id,
      clickKey,
      content,
      ingress: { messageId: target.id, verdict: input.verdict, clickKey, timeZone } satisfies ChatOwnerFeedbackIngress,
    }
  }

  /** Resolve the transition under the canonical user-message transaction's row locks. */
  async prepareMessage(scope: FeedbackScope, threadId: string, feedback: ChatOwnerFeedbackIngress) {
    if (feedback.verdict !== 'up') await this.lockWithdrawal(scope, threadId, feedback.messageId)
    const target = await this.getTarget(scope, feedback.messageId, threadId)
    const recorded = await this.feedbackRows(scope, threadId).where(feedbackTarget, '=', target.id)
      .where(feedback.verdict === 'none'
        ? sql<boolean>`(${feedbackClick} = ${feedback.clickKey} OR ${feedbackRevoke} = ${feedback.clickKey})`
        : sql<boolean>`${feedbackClick} = ${feedback.clickKey}`)
      .selectAll('message').executeTakeFirst()
    if (recorded) return { kind: 'existing' as const, message: recorded }
    const current = await this.current(scope, threadId, target.id)
    if (current?.verdict === feedback.verdict) {
      const { verdict: _verdict, ...message } = current
      return { kind: 'existing' as const, message }
    }

    const withdrawn = current?.verdict === 'up' ? await this.withdrawUp(scope, current, feedback.clickKey) : undefined
    if (withdrawn && feedback.verdict === 'none') return { kind: 'withdrawn' as const, message: withdrawn }
    let content: string | undefined
    if (current?.verdict === 'down') {
      const change = feedback.verdict === 'up' ? 'changed thumbs down to thumbs up' : 'revoked the thumbs down'
      content = `User changed the feedback on your answer of ${answerTime(target.created_at, feedback.timeZone)}: ${change}.`
    }
    return {
      kind: 'new' as const,
      content,
      retraction: withdrawn && readFeedbackRetraction(withdrawn.message_params),
      metadata: {
        verdict: feedback.verdict,
        target_message_id: target.id,
        target_created_at: target.created_at.toISOString(),
        previous: current?.verdict ?? 'none',
        click_key: feedback.clickKey,
        ...(current?.verdict === 'down' ? { previous_message_id: current.id } : {}),
      },
    }
  }

  private async lockWithdrawal(scope: FeedbackScope, threadId: string, targetId: string) {
    // Match the canonical memory writer's transaction fence. A commit either lands
    // before unit discovery or rechecks the disabled source after this transaction.
    await sql`select pg_advisory_xact_lock(hashtextextended(${`memory-pass:${scope.tenantId}:${scope.userId}`}, 0))`.execute(this.db)
    // A reply locks its turn before the thread. Take the same order before getTarget locks the thread.
    await this.db.selectFrom('chat_turn as turn').innerJoin('chat_messages as message', 'message.id', 'turn.user_message_id')
      .select('turn.id').where('turn.tenant_id', '=', scope.tenantId).where('turn.thread_id', '=', threadId)
      .where('turn.requested_by_user_id', '=', scope.userId).where('turn.status', 'in', ['queued', 'dispatching', 'running'])
      .where('message.message_key', '=', CHAT_OWNER_FEEDBACK_MESSAGE_KEY).where(feedbackTarget, '=', targetId)
      .where(effectiveVerdict, '=', 'up').forNoKeyUpdate('turn').execute()
  }

  private async withdrawUp(scope: FeedbackScope, message: SavedFeedback, clickKey: string) {
    const { chatTurnLifecycleService } = await import('./ChatTurnLifecycleService')
    const { turnId, dispatch } = await chatTurnLifecycleService.withdrawOwnerFeedback(this.db,
      { ...scope, threadId: message.thread_id, messageId: message.id })
    const { KnowledgeRetractionService } = await import('../atomic-units/KnowledgeRetractionService')
    // AU7 still needs the original confirmation admitted while it revalidates the action.
    // The memory fence and transaction publish the retractions and flag change together.
    const retraction = await new KnowledgeRetractionService(this.db).retractForFeedback({
      ...scope, turnId, feedbackMessageId: message.id,
    })
    const withdrawn = await writeChatMessageContext(this.db, {
      ...scope, threadId: message.thread_id, messageId: message.id, enabled: false,
      messageParams: sql`message_params || ${JSON.stringify({ owner_feedback_revoke: { click_key: clickKey, retraction } })}::jsonb`,
    })
    return { ...withdrawn, dispatch }
  }
}
