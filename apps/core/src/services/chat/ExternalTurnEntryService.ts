import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'
import type { Database } from '../../config/database'
import { agentSessionScope, loopLifecycleInsertRun } from '../../db/repositories/agentSession'
import { recordLogolyticsExternalMemoryPassDispatch } from '../../observability/logolytics'
import { ChatService } from '../ChatService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { KnowledgeDoorError } from '../atomic-units/KnowledgeDoorService'
import { auditLogService } from '../logging/AuditLogService'
import { SARA_CHIEF_OF_STAFF_AGENT_KEY } from '../standardEmployees'
import { ChatTurnLifecycleService, EXTERNAL_WAKE_MESSAGE_KEY, isTerminal } from './ChatTurnLifecycleService'
import { resetTerminalChatSessionForNextRun } from './ChatSessionRecoveryService'
import { admittedPlannerQuestionTurn, boundPlannerChatSessions, PLANNER_CHAT_BINDING_KEY,
  verifiedPlannerQuestionCarriers } from './PlannerQuestionCarrier'
import { persistChatSemanticNotice } from './chatSemanticMessages'
import { createChatSession } from './createChatSession'
import { dispatchChatMemoryPassAfterCommit } from './memory-pass/ChatMemoryPassTrigger'
import { external, externalTurnRequestSchema, type externalTurnResponseSchema } from './memoryContracts'

const text = z.string().refine(value => !value.includes('\0'))
const key = text.refine(value => value.length > 0)
const sessionKey = key.refine(value => value.length <= 200)
const harness = externalTurnRequestSchema.shape.client
const role = z.enum(['planner', 'devmaster', 'lane', 'sub', 'background', 'employee'])
const context = z.object({ type: z.enum(['task', 'project', 'initiative']), id: z.string().uuid() }).strict().nullish()
const senderFields = { class: z.enum(['owner_attributed', 'agent', 'machine']), role: role.optional() }
const hasValidSender = (value: { class: string; role?: string }) =>
  value.class === 'agent' ? value.role !== undefined : value.role === undefined

const message = z.object({
  idempotency_key: key,
  text,
  created_at: z.string().datetime({ offset: true }).transform(value => new Date(value)),
}).strict()
const input = message.extend(senderFields).refine(hasValidSender)

const doorTurn = externalTurnRequestSchema.extend({
  session_key: sessionKey,
  context,
  role: role.optional(),
  inputs: z.array(input).min(1),
  reply: message,
  owner_session: z.unknown().optional(),
})

// The 1.85 handover also names the same fields using harness, answer and id.
const handoverMessage = z.object({ id: key, text }).strict()
const handoverTurn = z.object({
  session_key: sessionKey,
  harness,
  context,
  role: role.optional(),
  inputs: z.array(handoverMessage.extend(senderFields).refine(hasValidSender)).min(1),
  answer: handoverMessage,
  owner_session: z.unknown().optional(),
}).strict()

const plannerQuestionEntry = z.object({
  mode: z.literal('planner_question'),
  question: text.refine(value => value.trim().length > 0),
  idempotency_key: key.refine(value => value.trim().length > 0),
}).strict()

const senderCorrectionEntry = z.object({
  mode: z.literal('reclassify_sender'),
  session_key: sessionKey,
  idempotency_keys: z.array(key),
  reason: text,
}).strict()

const plannerThreadBinding = z.object({
  tenant_id: z.string().uuid(), owner_user_id: z.string().uuid(), thread_id: z.string().uuid(),
})

type TurnEntry = Omit<z.output<typeof doorTurn>, 'inputs' | 'reply' | 'owner_session'> & {
  inputs: Array<Omit<z.output<typeof input>, 'created_at'> & { created_at?: Date }>
  reply: Omit<z.output<typeof message>, 'created_at'> & { created_at?: Date }
}
type TurnReceipt = z.output<typeof externalTurnResponseSchema>
type SenderCorrectionResult = {
  idempotency_key: string
  status: 'lifted' | 'unchanged' | 'not_found' | 'not_machine'
}

function orderedMessageTime(message: TurnEntry['reply'], previous?: Date) {
  const sourceTime = message.created_at ?? new Date()
  // Chat reads sort by created_at, then by UUID. Preserve transcript order even
  // when a harness sends two events with the same clock tick.
  const createdAt = previous && sourceTime <= previous ? new Date(previous.getTime() + 1) : sourceTime
  return {
    createdAt,
    params: {
      idempotency_key: message.idempotency_key,
      ...(message.created_at && createdAt !== sourceTime ? { external_created_at: message.created_at.toISOString() } : {}),
    },
  }
}

function parseTurn(body: unknown): TurnEntry {
  const door = doorTurn.safeParse(body)
  if (door.success) return door.data

  const handover = handoverTurn.safeParse(body)
  if (!handover.success) throw new KnowledgeDoorError('EXTERNAL_TURN_INVALID', 422)
  const { session_key, context, harness, role, inputs, answer } = handover.data
  return {
    session_key, context, role, client: harness,
    inputs: inputs.map(({ id, ...fields }) => ({ idempotency_key: id, ...fields })),
    reply: { idempotency_key: answer.id, text: answer.text },
  }
}

function threadCategory(): string {
  const category = process.env.SARA_TURN_ENTRY_THREAD_CATEGORY
  if (!category || !/^[a-z][a-z0-9_]{1,39}$/.test(category)) {
    throw new KnowledgeDoorError('EXTERNAL_TURN_CATEGORY_UNAVAILABLE', 503)
  }
  return category
}

function externalTurnOwner(session: string) {
  const configuredOwner = z.string().uuid().toLowerCase().safeParse(process.env.SARA_TURN_ENTRY_OWNER_USER_ID)
  const ownerSessionSetting = process.env.SARA_TURN_ENTRY_OWNER_SESSIONS
  if (!configuredOwner.success || ownerSessionSetting === undefined) {
    throw new KnowledgeDoorError('EXTERNAL_TURN_OWNER_UNAVAILABLE', 503)
  }
  const ownerSessions = ownerSessionSetting.split(',').map(value => value.trim()).filter(Boolean)
  if (ownerSessions.some(value => !sessionKey.safeParse(value).success)) {
    throw new KnowledgeDoorError('EXTERNAL_TURN_OWNER_SESSIONS_INVALID', 503)
  }
  return { ownerUserId: configuredOwner.data, registeredOwnerSession: ownerSessions.includes(session) }
}

async function externalTurnOwnerMembership(db: Kysely<Database>, tenantId: string, ownerUserId: string) {
  const membership = await db.selectFrom('user_roles').select('role')
    .where('tenant_id', '=', tenantId).where('user_id', '=', ownerUserId)
    .where('role', 'in', ['admin', 'user']).orderBy('role').executeTakeFirst()
  if (!membership) throw new KnowledgeDoorError('EXTERNAL_TURN_OWNER_UNAVAILABLE', 503)
  return membership
}

function lockExternalThread(trx: Transaction<Database>, tenantId: string, category: string, session: string) {
  // The thread's unique key also serializes appends, replays and sender corrections.
  return sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([tenantId, category, session])}, 0))`.execute(trx)
}

export async function findExternalThread(db: Kysely<Database>, tenantId: string, sessionKey: string) {
  return db.selectFrom('chat_threads').selectAll()
    .where('tenant_id', '=', tenantId).where('category', '=', threadCategory())
    .where('external_key', '=', sessionKey).executeTakeFirst()
}

async function findThreadContext(db: Kysely<Database>, tenantId: string, context: TurnEntry['context']) {
  if (!context) return { context_type: 'none' as const, context_id: null }
  const target = await db.selectFrom(context.type).select('id')
    .where('tenant_id', '=', tenantId).where('id', '=', context.id).executeTakeFirst()
  if (!target) throw new KnowledgeDoorError('EXTERNAL_TURN_CONTEXT_NOT_FOUND', 404)
  return { context_type: context.type, context_id: target.id }
}

async function findOrCreateSession(
  trx: Transaction<Database>, tenantId: string, ownerUserId: string, entry: TurnEntry, category: string,
) {
  const existing = await findExternalThread(trx, tenantId, entry.session_key)
  if (existing) {
    if (existing.owner_user_id !== ownerUserId || existing.is_archived) {
      throw new KnowledgeDoorError('EXTERNAL_TURN_THREAD_UNAVAILABLE', 409)
    }
    const session = await trx.selectFrom('agent_session').select(['id', 'agent_id', 'agent_loop_version'])
      .where('tenant_id', '=', tenantId).where('session_type', '=', external)
      .where('source_entity_type', '=', 'chat_thread').where('source_entity_id', '=', existing.id)
      .executeTakeFirstOrThrow()
    return { thread: existing, session }
  }

  const threadContext = await findThreadContext(trx, tenantId, entry.context)
  const agent = await trx.selectFrom('agent').select('id')
    .where('tenant_id', '=', tenantId).where('agent_key', '=', SARA_CHIEF_OF_STAFF_AGENT_KEY)
    .where('status', '=', 'active').executeTakeFirst()
  if (!agent) throw new KnowledgeDoorError('EXTERNAL_TURN_AGENT_UNAVAILABLE', 503)

  const thread = await new ChatService(trx).createThread({
    tenant_id: tenantId, owner_user_id: ownerUserId, ...threadContext,
    detected_entities: [], hat_id: null, current_mode: 'standard', title: null, is_archived: false,
  })
  if (!thread.agent_loop_version) throw new KnowledgeDoorError('EXTERNAL_TURN_SESSION_UNAVAILABLE', 503)
  const session = await createChatSession(trx, tenantId, thread.id, agent.id, thread.agent_loop_version, external)
  if (!session) throw new KnowledgeDoorError('EXTERNAL_TURN_SESSION_UNAVAILABLE', 503)

  await trx.updateTable('chat_threads')
    .set({ category, external_key: entry.session_key, last_agent_session_id: session.id })
    .where('tenant_id', '=', tenantId).where('id', '=', thread.id).executeTakeFirstOrThrow()
  return { thread, session }
}

export async function externalTurn(
  db: Kysely<Database>,
  { tenantId, actorUserId, actorRole }: { tenantId: string; actorUserId: string; actorRole: string },
  body: unknown,
): Promise<TurnReceipt> {
  const entry = parseTurn(body)
  const inputKeys = entry.inputs.map(message => message.idempotency_key)
  const messageKeys = [...inputKeys, entry.reply.idempotency_key]
  if (new Set(messageKeys).size !== messageKeys.length) {
    throw new KnowledgeDoorError('EXTERNAL_TURN_DUPLICATE_MESSAGE_KEY', 422)
  }

  const category = threadCategory()
  const { ownerUserId: configuredOwnerId, registeredOwnerSession } = externalTurnOwner(entry.session_key)
  const ownerMembership = await externalTurnOwnerMembership(db, tenantId, configuredOwnerId)
  const ownerUserId = registeredOwnerSession ? configuredOwnerId : actorUserId.toLowerCase()
  const unregisteredInput = registeredOwnerSession ? 0 : entry.inputs.filter(input => input.class === 'owner_attributed').length
  const speakers = entry.inputs.map(input =>
    input.class === 'owner_attributed' && !registeredOwnerSession ? 'machine' : input.class)
  const lastSpeaker = speakers.findLastIndex(sender => sender !== 'machine')

  return runWithDatabaseTenantContext({
    tenantId, userId: ownerUserId, tenantRole: registeredOwnerSession ? ownerMembership.role : actorRole,
  }, async () => {
    const stored = await db.transaction().execute(async trx => {
      await lockExternalThread(trx, tenantId, category, entry.session_key)
      const { thread, session } = await findOrCreateSession(trx, tenantId, ownerUserId, entry, category)
      const prior = await trx.selectFrom('chat_messages')
        .select(['id', 'role', 'chat_turn_id', 'agent_session_run_id', 'agent_session_id', 'message_params'])
        .where('thread_id', '=', thread.id)
        .where(sql<string>`message_params->>'idempotency_key'`, 'in', messageKeys)
        .execute()
      if (prior.length > 0) {
        const messages = new Map(prior.map(row => [row.message_params.idempotency_key, row]))
        const priorReply = messages.get(entry.reply.idempotency_key)
        const turn = priorReply?.chat_turn_id && await trx.selectFrom('chat_turn')
          .select(['id', 'user_message_id']).where('tenant_id', '=', tenantId)
          .where('id', '=', priorReply.chat_turn_id).where('thread_id', '=', thread.id)
          .where('agent_session_id', '=', session.id).where('requested_by_user_id', '=', ownerUserId)
          .where('final_message_id', '=', priorReply.id).where('status', '=', 'completed')
          .where(sql<boolean>`(select count(*) from chat_messages
            where thread_id = ${thread.id} and chat_turn_id = ${priorReply.chat_turn_id}
              and message_params ? 'idempotency_key') = ${messageKeys.length}`)
          .executeTakeFirst()
        if (prior.length !== messageKeys.length || !turn || !priorReply?.agent_session_run_id ||
          messageKeys.some(key => messages.get(key)?.chat_turn_id !== turn.id ||
            messages.get(key)?.agent_session_id !== session.id) ||
          priorReply.role !== 'assistant' || inputKeys.some(key => messages.get(key)?.role === 'assistant')) {
          throw new KnowledgeDoorError('EXTERNAL_TURN_MESSAGE_KEY_CONFLICT', 409)
        }
        return {
          turnId: turn.id, threadId: thread.id, sessionId: session.id, userMessageId: turn.user_message_id,
          runId: priorReply.agent_session_run_id, replyId: priorReply.id,
          messageIds: messageKeys.map(key => messages.get(key)!.id), replayed: true,
        }
      }

      const chat = new ChatService(trx)
      const messageIds: string[] = []
      let lastMessageAt: Date | undefined
      for (const [index, input] of entry.inputs.entries()) {
        const sender = speakers[index]!
        const { createdAt, params } = orderedMessageTime(input, lastMessageAt)
        lastMessageAt = createdAt
        const isMachine = sender === 'machine'
        const message = await chat.createMessage(thread.id, tenantId, {
          role: isMachine ? 'system' : 'user', semantic_type: isMachine ? 'system_notice' : 'plain',
          message_key: isMachine ? EXTERNAL_WAKE_MESSAGE_KEY : null, content: input.text,
          reasoning_content: null, used_snippets: [], sources: [], agent_session_id: session.id,
          agent_session_run_id: null, message_params: params,
        }, ownerUserId, {
          preloadedThread: thread,
          trustedSender: { class: sender, ...(sender === 'agent' ? { role: input.role } : {}) },
          trustedCreatedAt: createdAt,
        })
        messageIds.push(message.id)
      }

      const lastOwner = speakers.lastIndexOf('owner_attributed')
      const userMessageId = messageIds[lastOwner >= 0 ? lastOwner : lastSpeaker < 0 ? messageIds.length - 1 : lastSpeaker]!
      const turn = await new ChatTurnLifecycleService(db).createOrGet({
        tenantId, threadId: thread.id, userMessageId, requestedByUserId: ownerUserId,
        agentId: session.agent_id, agentLoopVersion: session.agent_loop_version, agentSessionId: session.id,
      }, trx)

      const now = new Date()
      const run = await loopLifecycleInsertRun(agentSessionScope(tenantId, trx), {
        id: randomUUID(), session_id: session.id, run_type: external, execution_mode: external,
        agent_loop_version: session.agent_loop_version, chat_turn_id: turn.id,
        // Input sender roles describe the speakers. The harness supplies its own role separately.
        tool_scope_snapshot_json: { kind: 'external_answer', harness: entry.client, role: entry.role ?? null },
        decision_state_before: null, decision_state_after: null, stop_reason: 'assistant_reply_persisted',
        prompt_hash: null, policy_id: null, model_id: null, tool_scope_hash: null, action_log_id: null,
        ingress_environment: null, ingress_release_sha: null, last_worker_environment: null, last_worker_release_sha: null,
        cumulative_prompt_tokens: 0, cumulative_completion_tokens: 0, executed_action_count: 0, error_json: null,
        started_at: now, finished_at: now, created_at: now, updated_at: now,
      })
      const replyTime = orderedMessageTime(entry.reply, lastMessageAt)
      const reply = await chat.createMessage(thread.id, tenantId, {
        role: 'assistant', semantic_type: 'plain', content: entry.reply.text,
        reasoning_content: null, used_snippets: [], sources: [], agent_session_id: session.id,
        agent_session_run_id: run.id, message_params: replyTime.params,
      }, ownerUserId, { preloadedThread: thread, trustedSender: { class: 'self' }, trustedCreatedAt: replyTime.createdAt })
      messageIds.push(reply.id)

      await trx.updateTable('chat_messages').set({ chat_turn_id: turn.id })
        .where('thread_id', '=', thread.id).where('id', 'in', messageIds).execute()
      await trx.updateTable('chat_turn').set({
        status: 'completed', terminal_reason: 'assistant_reply_persisted', active_run_id: run.id,
        final_message_id: reply.id, completed_at: now, updated_at: now,
      }).where('tenant_id', '=', tenantId).where('id', '=', turn.id).executeTakeFirstOrThrow()

      return { turnId: turn.id, threadId: thread.id, sessionId: session.id, userMessageId,
        runId: run.id, replyId: reply.id, messageIds, replayed: false }
    })

    // Replays can recover a missed handoff through the same idempotent prepared job. Count
    // machine-only turns only when first committed, through the shared skip path.
    if (!stored.replayed || lastSpeaker >= 0) {
      void dispatchChatMemoryPassAfterCommit(db, {
        tenantId, threadId: stored.threadId, sessionId: stored.sessionId, turnId: stored.turnId,
        sourceRunId: stored.runId, requestedByUserId: ownerUserId, userMessageId: stored.userMessageId,
        replyMessageId: stored.replyId,
      }, undefined, (preparedJobId, enqueueFailed) => {
        recordLogolyticsExternalMemoryPassDispatch({ turnId: stored.turnId, tenantId, preparedJobId, enqueueFailed })
      })
    }
    return { thread_id: stored.threadId, turn_id: stored.turnId, run_id: stored.runId,
      message_ids: stored.messageIds, unregistered_input: unregisteredInput }
  })
}

export async function reclassifyExternalTurnSenders(
  db: Kysely<Database>,
  { tenantId, actorUserId }: { tenantId: string; actorUserId: string },
  body: unknown,
): Promise<{ results: SenderCorrectionResult[] }> {
  const parsed = senderCorrectionEntry.safeParse(body)
  if (!parsed.success) throw new KnowledgeDoorError('EXTERNAL_TURN_SENDER_CORRECTION_INVALID', 422)
  const { session_key, idempotency_keys, reason } = parsed.data
  const { ownerUserId, registeredOwnerSession } = externalTurnOwner(session_key)
  if (!registeredOwnerSession) throw new KnowledgeDoorError('EXTERNAL_TURN_OWNER_SESSION_REQUIRED', 403)

  const category = threadCategory()
  const membership = await externalTurnOwnerMembership(db, tenantId, ownerUserId)
  return runWithDatabaseTenantContext({ tenantId, userId: ownerUserId, tenantRole: membership.role }, () =>
    db.transaction().execute<{ results: SenderCorrectionResult[] }>(async trx => {
      await lockExternalThread(trx, tenantId, category, session_key)
      const thread = await findExternalThread(trx, tenantId, session_key)
      if (!thread) return { results: idempotency_keys.map(idempotency_key => ({ idempotency_key, status: 'not_found' })) }
      if (thread.owner_user_id !== ownerUserId || thread.is_archived) {
        throw new KnowledgeDoorError('EXTERNAL_TURN_THREAD_UNAVAILABLE', 409)
      }

      const rows = await trx.selectFrom('chat_messages').selectAll()
        .select(sql<string | null>`message_params->'sender'->>'class'`.as('sender_class'))
        .where('thread_id', '=', thread.id)
        .where(sql<boolean>`message_params->>'idempotency_key' = any(${idempotency_keys}::text[])`)
        .forUpdate().execute()
      const messages = new Map(rows.map(row => [row.message_params.idempotency_key, row]))
      const affectedTurns = new Set<string>()
      const results: SenderCorrectionResult[] = []
      const auditContext = { tenantId, actorType: 'system' as const, actorId: actorUserId,
        traceId: randomUUID(), source: 'knowledge-door:reclassify_sender' }
      const correction = JSON.stringify({ from: 'machine', at: new Date().toISOString(), session_key, reason })

      for (const idempotency_key of idempotency_keys) {
        const row = messages.get(idempotency_key)
        if (row?.sender_class !== 'machine') {
          const status = !row ? 'not_found' : row.sender_class === 'owner_attributed' ? 'unchanged' : 'not_machine'
          results.push({ idempotency_key, status })
          continue
        }

        const { sender_class: _senderClass, ...before } = row
        const after = await trx.updateTable('chat_messages').set({
          role: 'user',
          semantic_type: 'plain',
          message_key: null,
          message_params: sql`jsonb_set(message_params, '{sender,class}', '"owner_attributed"'::jsonb)
            || jsonb_build_object('sender_correction', ${correction}::jsonb)`,
        }).where('id', '=', before.id).where('thread_id', '=', thread.id).returningAll().executeTakeFirstOrThrow()

        await auditLogService.logMutation(trx, auditContext, {
          action: 'update', entityType: 'chat_message', entityId: before.id,
          parentEntityType: 'chat_thread', parentEntityId: thread.id,
          revisions: [{ tableName: 'chat_messages', recordPk: before.id, op: 'U', before, after }],
        })
        if (before.chat_turn_id) affectedTurns.add(before.chat_turn_id)
        messages.set(idempotency_key, { ...after, sender_class: 'owner_attributed' })
        results.push({ idempotency_key, status: 'lifted' })
      }

      if (affectedTurns.size > 0) {
        // Every affected turn now has an owner-attributed input. Use the same transcript order
        // and owner priority as turn creation, including owner inputs that were already stored.
        await trx.updateTable('chat_turn')
          .set(eb => ({
            user_message_id: eb.selectFrom('chat_messages').select('id')
              .whereRef('chat_turn_id', '=', 'chat_turn.id').where('thread_id', '=', thread.id)
              .where(sql<boolean>`message_params->'sender'->>'class' = 'owner_attributed'`)
              .orderBy('created_at', 'desc').orderBy('id', 'desc').limit(1),
          }))
          .where('tenant_id', '=', tenantId).where('thread_id', '=', thread.id)
          .where(sql<boolean>`id = any(${[...affectedTurns]}::uuid[])`).execute()
      }
      return { results }
    }))
}

/** Native ingress. The route has authenticated the Planner before entering the bound owner scope. */
export async function plannerQuestionTurn(db: Kysely<Database>, body: unknown) {
  const entry = plannerQuestionEntry.safeParse(body)
  if (!entry.success) throw new KnowledgeDoorError('PLANNER_QUESTION_INVALID', 422)
  const setting = await db.selectFrom('platform_runtime_settings').select('value')
    .where('key', '=', PLANNER_CHAT_BINDING_KEY).executeTakeFirst()
  const binding = plannerThreadBinding.safeParse(setting?.value)
  if (!binding.success) throw new KnowledgeDoorError('PLANNER_THREAD_UNAVAILABLE', 503)
  const { tenant_id: tenantId, owner_user_id: ownerUserId, thread_id: threadId } = binding.data
  const ownerScope = { tenantId, userId: ownerUserId }
  const membership = await runWithDatabaseTenantContext(ownerScope, () => db.selectFrom('user_roles')
    .select('role').where('tenant_id', '=', tenantId).where('user_id', '=', ownerUserId)
    .where('role', 'in', ['admin', 'user']).orderBy('role').executeTakeFirst())
  if (!membership) throw new KnowledgeDoorError('PLANNER_THREAD_UNAVAILABLE', 503)

  return runWithDatabaseTenantContext({ ...ownerScope, tenantRole: membership.role }, async () => {
    const lifecycle = new ChatTurnLifecycleService(db)
    const scope = { tenantId, ownerUserId, threadId }
    const turn = await db.transaction().execute(async trx => {
      const session = await boundPlannerChatSessions(trx, scope)
        .select('session.id')
        .orderBy(sql`(session.active_run_id IS NOT NULL)`, 'desc')
        .orderBy('session.updated_at', 'desc').orderBy('session.id', 'asc').executeTakeFirst()
      if (!session) throw new KnowledgeDoorError('PLANNER_THREAD_UNAVAILABLE', 503)

      const carrier = await persistChatSemanticNotice({ db: trx, threadId, plannerQuestion: {
        tenantId, ownerUserId, sessionId: session.id, content: entry.data.question,
        senderKeyId: 'planner-question', idempotencyKey: entry.data.idempotency_key,
      } }).catch((error: unknown) => {
        if (error instanceof Error && error.message === 'PLANNER_QUESTION_IDEMPOTENCY_CONFLICT') {
          throw new KnowledgeDoorError(error.message, 409)
        }
        throw error
      })
      if (!carrier) throw new KnowledgeDoorError('PLANNER_QUESTION_CARRIER_UNAVAILABLE', 503)
      // A retry can refer to an older native session. Recover the exact turn from the carrier.
      const source = await verifiedPlannerQuestionCarriers(trx, scope).where('carrier.id', '=', carrier.id)
        .select(['session.id', 'session.agent_id', 'session.agent_loop_version']).executeTakeFirst()
      if (!source) throw new KnowledgeDoorError('PLANNER_QUESTION_SOURCE_UNAVAILABLE', 409)
      return lifecycle.createOrGet({
        tenantId, threadId, userMessageId: carrier.id, requestedByUserId: ownerUserId,
        agentId: source.agent_id, agentLoopVersion: source.agent_loop_version, agentSessionId: source.id,
      }, trx)
    })

    if (!isTerminal(turn.status) || (turn.status === 'failed' && turn.terminal_reason === 'worker_failed')) {
      const sessionId = turn.agent_session_id!
      const session = await boundPlannerChatSessions(db, scope).where('session.id', '=', sessionId)
        .select(['session.id', 'session.status', 'session.decision_state', 'session.active_run_id',
          'session.last_task_snapshot_at']).executeTakeFirst()
      if (!session) throw new KnowledgeDoorError('PLANNER_THREAD_UNAVAILABLE', 503)
      await resetTerminalChatSessionForNextRun({ db, tenantId, session })
      if (turn.status === 'failed' && turn.terminal_reason === 'worker_failed') {
        await lifecycle.retryDispatchFailure({ tenantId, turnId: turn.id })
      }
      try {
        const dispatched = await lifecycle.dispatchNext({ tenantId, threadId, sessionId, startRequestExecution: true })
        const retry = !dispatched && await lifecycle.getRequestDispatchForTurn({ tenantId, threadId, turnId: turn.id })
        if (retry && retry.executionMode === 'request') {
          const { demoRequestChatExecutor } = await import('./DemoRequestChatExecutor')
          demoRequestChatExecutor.start(retry, { trigger: 'message_post', traceId: null,
            messagePersistedAt: retry.turn.created_at })
        }
      } catch {
        throw new KnowledgeDoorError('CHAT_DISPATCH_FAILED', 503)
      }
    }

    const current = await db.selectFrom('chat_turn').selectAll()
      .where('id', '=', turn.id).where('tenant_id', '=', tenantId).where('thread_id', '=', threadId)
      .where(admittedPlannerQuestionTurn(db, 'chat_turn')).executeTakeFirst()
    if (!current) throw new KnowledgeDoorError('PLANNER_QUESTION_SOURCE_UNAVAILABLE', 409)
    const reply = current.status === 'completed' && current.final_message_id
      ? await db.selectFrom('chat_messages as message')
        .select(['message.id', 'message.content', 'message.sources', 'message.agent_session_run_id'])
        .where('message.thread_id', '=', threadId).where('message.id', '=', current.final_message_id)
        .where('message.chat_turn_id', '=', current.id).where('message.role', '=', 'assistant')
        .where('message.agent_session_id', '=', current.agent_session_id)
        .where('message.deleted_at', 'is', null).where('message.superseded_by_message_id', 'is', null)
        .where('message.ai_context_enabled', '=', true)
        .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM object_ref ref WHERE ref.tenant_id = ${tenantId}::uuid
          AND ref.object_type = 'chat_message' AND ref.object_id = message.id
          AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL))`).executeTakeFirst()
      : undefined
    return { mode: entry.data.mode, thread_id: threadId, turn_id: current.id, message_id: current.user_message_id,
      run_id: reply?.agent_session_run_id ?? current.active_run_id, status: current.status,
      terminal_reason: current.terminal_reason, reply: reply ? { id: reply.id, content: reply.content, sources: reply.sources } : null }
  })
}
