import { sql, type Kysely, type Selectable, type Transaction } from 'kysely'
import { jsonArrayFrom } from 'kysely/helpers/postgres'
import type { z } from 'zod'
import type { PreparedApproval, PreparedApprovalDecision, TodayBriefPage } from '@sara/contracts'
import type { LagebildScope } from '../lagebild/types'
import {
  getDatabase,
  type ChatRoutineDeletionEffect,
  type ChatUserApprovalResult,
  type ChatUserApprovalState,
  type ChatUserApprovalTable,
  type ChatUserApprovalToolResult,
  type Database,
} from '../../config/database'
import type { CanonicalAgentExecutorInput } from '../../ai-employees/canonical/tools/executor/shared'
import type { requestUserApprovalSchema } from '../../ai-employees/canonical/tools/schemas'
import { readCurrentOwnerStatement } from '../../ai-employees/canonical/runtime/dataChangeOwnerStatement'
import { OperationError } from '../../utils/errors'
import { AutomationService } from '../AutomationService'
import { ChatService } from '../ChatService'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { readProactiveOperationBindings } from '../ProactivePolicy'
import { ROUTINE_TRASH_RESTORATION, routineService } from '../workflow/RoutineService'

type ApprovalScope = { tenantId: string; userId: string; threadId: string }
type ApprovalRow = Selectable<ChatUserApprovalTable>
type ApprovalRequest = z.infer<typeof requestUserApprovalSchema> | import('../calendarDecisionTypes').GoogleGuestChange
type ReceiptTurn = ApprovalScope & { turnId: string; sourceMessageId: string; sessionId: string }
export type ChatUserApprovalDecision =
  | { decision: 'accept'; routine_ids: readonly string[] }
  | { decision: 'decline' }

export type ChatUserApproval = {
  id: string
  kind: ApprovalRow['effect_kind']
  effects: Array<ChatRoutineDeletionEffect & {
    state: ChatUserApprovalState
    decided_by: string | null
    decided_at: string | null
  }>
  state: ApprovalRow['state']
  result: ChatUserApprovalResult | null
  decided_by: string | null
  decided_at: string | null
  restoration: typeof ROUTINE_TRASH_RESTORATION
}

export type ChatUserApprovalContextState = Omit<ChatUserApproval, 'id'> & {
  approval_id: string
  thread_id: string
  created_at: string
}

export type ChatUserApprovalDecisionReceipt = Pick<ChatUserApproval, 'kind' | 'effects' | 'decided_by' | 'decided_at'> & {
  approval_id: string
  decision: ChatUserApprovalResult['decision']
  result: ChatUserApprovalResult
}

const projectionColumns = ['id', 'effect_kind', 'effects', 'state', 'result', 'decided_by', 'decided_at'] as const
type ApprovalProjectionRow = Pick<ApprovalRow, Exclude<typeof projectionColumns[number], 'decided_at'>> & {
  decided_at: Date | string | null
}
const notFound = () => new OperationError('Chat approval not found.', 'CHAT_APPROVAL_NOT_FOUND', 404)
const ownerTurnRequired = () => new OperationError(
  'Creating an approval requires a verified owner Chat turn.', 'PERMISSION_DENIED', 403,
)

function project(row: ApprovalProjectionRow): ChatUserApproval {
  const entryStates = new Map(row.result?.entries.map(entry => [entry.routine_id, entry.state]))
  const decidedAt = row.decided_at === null ? null : new Date(row.decided_at).toISOString()
  return {
    id: row.id,
    kind: row.effect_kind,
    effects: row.effects.map(effect => {
      const state = entryStates.get(effect.routine_id) ?? 'pending'
      return { ...effect, state, decided_by: state === 'pending' ? null : row.decided_by,
        decided_at: state === 'pending' ? null : decidedAt }
    }),
    state: row.state,
    result: row.result,
    decided_by: row.decided_by,
    decided_at: decidedAt,
    restoration: ROUTINE_TRASH_RESTORATION,
  }
}

async function readPendingEffects(trx: Transaction<Database>, scope: ApprovalScope, routineIds?: string[]): Promise<ChatRoutineDeletionEffect[]> {
  const rows = await new AutomationService(trx).readOwnedRoutineDeletionRequests(scope.tenantId, scope.userId, routineIds)
  const byId = new Map(rows.map(row => [row.id, row]))
  return (routineIds ?? rows.map(row => row.id)).map(id => {
    const row = byId.get(id)
    if (!row?.request || row.request.reason == null || row.cadence === null) {
      throw new OperationError(
        `routine:${id} does not have an accessible pending deletion request.`,
        'REFERENCE_NOT_ACCESSIBLE', 404,
      )
    }
    return { routine_id: row.id, request_id: row.request.id, name: row.name, reason: row.request.reason, cadence: row.cadence }
  })
}

function entriesFor(effects: readonly ChatRoutineDeletionEffect[], stateFor: (routineId: string) =>
  ChatUserApprovalResult['entries'][number]['state']): ChatUserApprovalResult['entries'] {
  return effects.map(({ routine_id, request_id }) => ({ routine_id, request_id, state: stateFor(routine_id) }))
}

function activeOrdinaryOwnerTurn(db: Kysely<Database>, scope: ReceiptTurn) {
  const { tenantId, userId, threadId, turnId, sessionId, sourceMessageId } = scope
  return db.selectFrom('chat_turn as turn')
    .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'turn.thread_id')
      .onRef('thread.tenant_id', '=', 'turn.tenant_id'))
    .innerJoin('chat_messages as message', join => join.onRef('message.id', '=', 'turn.user_message_id')
      .onRef('message.thread_id', '=', 'turn.thread_id'))
    .select('turn.id').where('turn.id', '=', turnId).where('turn.thread_id', '=', threadId)
    .where('turn.tenant_id', '=', tenantId).where('turn.requested_by_user_id', '=', userId)
    .where('turn.user_message_id', '=', sourceMessageId).where('turn.agent_session_id', '=', sessionId)
    .where('turn.status', 'in', ['dispatching', 'running']).where('turn.cancel_requested_at', 'is', null)
    .where('thread.owner_user_id', '=', userId).where('thread.is_archived', '=', false)
    .where('message.role', '=', 'user').where('message.semantic_type', '=', 'plain')
    .where('message.ai_context_enabled', '=', true).where('message.deleted_at', 'is', null)
    .where('message.superseded_by_message_id', 'is', null)
    .where(sql<boolean>`message.message_params #>> '{sender,class}' = 'owner'`)
    .where(sql<boolean>`not exists (select 1 from object_ref ref
      where ref.tenant_id = turn.tenant_id and (ref.no_ai_usage or ref.deleted_at is not null)
        and ((ref.object_type = 'chat_thread' and ref.object_id = thread.id)
          or (ref.object_type = 'chat_turn' and ref.object_id = turn.id)
          or (ref.object_type = 'chat_message' and ref.object_id = message.id)))`)
}

function admittedApprovalSource() {
  return sql<boolean>`exists (
    select 1 from chat_turn source_turn
    join chat_threads source_thread on source_thread.id = source_turn.thread_id
      and source_thread.tenant_id = source_turn.tenant_id
    join chat_messages source_message on source_message.id = source_turn.user_message_id
      and source_message.thread_id = source_turn.thread_id
    where source_turn.id = chat_user_approval.turn_id and source_turn.tenant_id = chat_user_approval.tenant_id
      and source_turn.thread_id = chat_user_approval.thread_id
      and source_turn.requested_by_user_id = chat_user_approval.user_id
      and source_thread.owner_user_id = chat_user_approval.user_id
      and source_message.ai_context_enabled and source_message.deleted_at is null
      and source_message.superseded_by_message_id is null
      and not exists (select 1 from object_ref ref
        where ref.tenant_id = chat_user_approval.tenant_id and (ref.no_ai_usage or ref.deleted_at is not null)
          and ((ref.object_type = 'chat_thread' and ref.object_id = source_turn.thread_id)
            or (ref.object_type = 'chat_turn' and ref.object_id = source_turn.id)
            or (ref.object_type = 'chat_message' and ref.object_id in (source_message.id, source_turn.final_message_id))))
  )`
}

export class ChatUserApprovalService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async stagePreparedApprovals(scope: LagebildScope, layer: import('../today/SystemCResolve').SystemCLayer) {
    const { stagePreparedApprovals } = await import('./PreparedApproval')
    return stagePreparedApprovals(this.db, scope, layer)
  }

  async prepareForToday(scope: LagebildScope, page: TodayBriefPage) {
    const { prepareForToday } = await import('./PreparedApproval')
    return prepareForToday(this.db, scope, page)
  }

  async decidePrepared(scope: LagebildScope, approvalId: string, decision: PreparedApprovalDecision) {
    const { decidePrepared } = await import('./PreparedApproval')
    return decidePrepared(this.db, scope, approvalId, decision)
  }

  /** Called after the ordinary owner prompt is pinned, outside its read-only source snapshot.
   * True when a decision was bound to this turn now. */
  async bindPreparedDecisionReceipts(scope: ReceiptTurn) {
    const { preparedReceiptCandidate } = await import('../../db/operations/chatSource')
    return this.db.transaction().execute(async trx => {
      const turn = await activeOrdinaryOwnerTurn(trx, scope).forNoKeyUpdate('turn').executeTakeFirst()
      if (!turn) return false
      // The turn check above holds that the source message is the one of this thread.
      const candidate = preparedReceiptCandidate({ threadId: scope.threadId, messageId: scope.sourceMessageId })
      const user = await sql`update public.prepared_user_approval a set context_turn_id = ${scope.turnId}::uuid
        from public.chat_messages m where m.id = ${scope.sourceMessageId}::uuid
        and a.tenant_id = ${scope.tenantId}::uuid and a.user_id = ${scope.userId}::uuid
        and ${candidate}`.execute(trx)
      const chat = await sql`update public.prepared_chat_approval a set context_turn_id = ${scope.turnId}::uuid
        from public.chat_messages m where m.id = ${scope.sourceMessageId}::uuid
        and a.tenant_id = ${scope.tenantId}::uuid and a.user_id = ${scope.userId}::uuid
        and a.thread_id=m.thread_id and ${candidate}`.execute(trx)
      return Boolean(user.numAffectedRows || chat.numAffectedRows)
    })
  }

  async create(input: CanonicalAgentExecutorInput, request: ApprovalRequest): Promise<ChatUserApprovalToolResult | { count: 0 } |
    Awaited<ReturnType<typeof import('./PreparedApproval').publishChatApproval>>> {
    const { tenantId, userId, agentId, runtime } = input
    const dbContext = getDatabaseTenantContext()
    const operation = dbContext?.canonicalAgentOperation
    if (!userId || runtime?.readSurface !== 'chat' || !runtime.chatThreadId || !runtime.chatTurnId ||
        !runtime.stepId || !runtime.toolCallId || !runtime.runLeaseOwner || runtime.runLeaseGeneration == null ||
        operation?.tenantId !== tenantId || operation.userId !== userId || operation.agentId !== agentId ||
        operation.threadId !== runtime.chatThreadId || operation.turnId !== runtime.chatTurnId ||
        operation.sessionId !== runtime.sessionId || operation.runId !== runtime.runId ||
        operation.leaseOwner !== runtime.runLeaseOwner || operation.leaseGeneration !== runtime.runLeaseGeneration) {
      throw ownerTurnRequired()
    }
    const { sessionId, runId, stepId, toolCallId, chatThreadId, chatTurnId, runLeaseOwner, runLeaseGeneration } = runtime
    // Owner RLS must also see the principal when the Chat worker began with a tenant-only context.
    return runWithDatabaseTenantContext({ ...dbContext, tenantId, userId, isPlatformAdmin: false }, () =>
      this.db.transaction().execute(async trx => {
        const source = await readCurrentOwnerStatement(input, trx, 'lock_direct_owner')
        const sender: unknown = source?.message_params?.sender
        if (!source || !sender || typeof sender !== 'object' || !('class' in sender) || sender.class !== 'owner' ||
            source.message_params?.test_actor != null ||
            ['acceptance', 'lane_test'].includes(String(source.message_params?.origin))) {
          throw ownerTurnRequired()
        }

        const run = await trx.selectFrom('agent_session_run as run')
          .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'run.session_id')
            .onRef('session.tenant_id', '=', 'run.tenant_id'))
          .select('run.tool_scope_snapshot_json')
          .where('run.tenant_id', '=', tenantId).where('run.id', '=', runId)
          .where('run.session_id', '=', sessionId).where('run.chat_turn_id', '=', chatTurnId)
          .where('run.run_type', '=', 'manual').where('run.finished_at', 'is', null)
          .where('run.lease_owner', '=', runLeaseOwner).where('run.lease_generation', '=', runLeaseGeneration)
          .where('run.lease_expires_at', '>', sql<Date>`clock_timestamp()`)
          .where('session.active_run_id', '=', runId).where('session.agent_id', '=', agentId)
          .where('session.session_type', '=', 'chat').where('session.source_entity_type', '=', 'chat_thread')
          .where('session.source_entity_id', '=', chatThreadId)
          .forNoKeyUpdate('run').executeTakeFirst()
        const snapshot = run?.tool_scope_snapshot_json
        if (!snapshot || snapshot.test_actor != null || ['acceptance', 'lane_test'].includes(snapshot.origin) ||
            (await readProactiveOperationBindings(trx, input)).length) {
          throw ownerTurnRequired()
        }

        const toolKey = request.kind !== 'google_guest' ? 'request_user_approval'
          : request.changes === null ? 'calendar_event_cancel' : 'calendar_event_update'
        if (input.toolName !== toolKey) throw ownerTurnRequired()
        const step = await trx.selectFrom('agent_session_step').select(['status', 'checkpoint_json'])
          .where('tenant_id', '=', tenantId).where('session_id', '=', sessionId).where('run_id', '=', runId)
          .where('id', '=', stepId).where('tool_key', '=', toolKey)
          .where('tool_call_id', '=', toolCallId).forNoKeyUpdate().executeTakeFirst()
        if (!step) throw ownerTurnRequired()

        const scope = { tenantId, userId, threadId: chatThreadId }
        const key = { tenant_id: tenantId, user_id: userId, thread_id: chatThreadId, turn_id: chatTurnId, tool_call_id: toolCallId }
        const replayKey = JSON.stringify([chatThreadId, chatTurnId, toolCallId])
        // Different Chat threads can propose the same routine. Serialize proposal and withdrawal
        // for the owner before matching open boxes, independent of order or selection overlap.
        await sql`select pg_advisory_xact_lock(hashtextextended(${`chat_user_approval:${tenantId}:${userId}`}, 0))`.execute(trx)
        if (request.kind === 'prepared' || request.kind === 'google_guest') {
          const { publishChatApproval, withdrawChatApproval } = await import('./PreparedApproval')
          const origin = { ...scope, turnId: chatTurnId, agentId, runId, toolCallId }
          if (request.kind === 'google_guest') return publishChatApproval(trx, origin, input, request, step.status === 'running')
          if ('withdraw_approval_id' in request) {
            if (step.status !== 'running') throw ownerTurnRequired()
            return withdrawChatApproval(trx, origin, request.withdraw_approval_id)
          }
          return publishChatApproval(trx, origin, input, request.effects.map(effect => ({ ...effect, before: null, updated_at: null })),
            step.status === 'running')
        }
        const replay = await trx.selectFrom('chat_user_approval')
          .select(sql<ChatUserApprovalToolResult>`tool_replays -> ${replayKey}::text`.as('receipt'))
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where(sql<boolean>`tool_replays ? ${replayKey}`).executeTakeFirst()
        if (replay) return replay.receipt
        const previous = await trx.selectFrom('chat_user_approval').select(['id', 'effects'])
          .where(eb => eb.and(key)).executeTakeFirst()
        if (previous) return { approval_id: previous.id, count: previous.effects.length, state: 'pending' }
        if (step.checkpoint_json?.routine_approval_empty === true) return { count: 0 }
        if (step.status !== 'running') throw ownerTurnRequired()

        if ('withdraw_approval_id' in request) {
          const receipt = await this.withdraw(trx, scope, agentId, request.withdraw_approval_id)
          await this.rememberToolResult(trx, scope, replayKey, receipt)
          return receipt
        }

        const requestedIds = 'routine_refs' in request
          ? [...new Set(request.routine_refs.map(ref => ref.slice('routine:'.length).toLowerCase()))]
          : undefined
        if (requestedIds?.length === 0) {
          throw new OperationError('Select at least one pending routine deletion request.', 'VALIDATION_ERROR', 400)
        }
        const grouped = 'selection' in request ? await readPendingEffects(trx, scope) : undefined
        const routineIds = requestedIds ?? grouped?.map(effect => effect.routine_id) ?? []
        if (routineIds.length === 0) {
          await trx.updateTable('agent_session_step')
            .set({ checkpoint_json: sql`coalesce(checkpoint_json, '{}'::jsonb) || '{"routine_approval_empty":true}'::jsonb` })
            .where('tenant_id', '=', tenantId).where('session_id', '=', sessionId).where('run_id', '=', runId)
            .where('id', '=', stepId).execute()
          return { count: 0 }
        }
        const open = await trx.selectFrom('chat_user_approval').select(['id', 'effects'])
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('effect_kind', '=', request.kind).where('state', '=', 'pending')
          .where(sql<boolean>`exists (
            select 1 from jsonb_to_recordset(effects) as entry(routine_id uuid)
            where entry.routine_id = any(${routineIds}::uuid[])
          )`).orderBy('created_at').orderBy('id').forNoKeyUpdate().execute()
        const linkedRoutines = new Set(open.flatMap(approval => approval.effects.map(effect => effect.routine_id)))
        const uncovered = routineIds.filter(id => !linkedRoutines.has(id))
        const approvalIds = open.map(approval => approval.id)
        if (uncovered.length) {
          const effects = grouped ? grouped.filter(effect => !linkedRoutines.has(effect.routine_id))
            : await readPendingEffects(trx, scope, uncovered)
          const approval = await trx.insertInto('chat_user_approval').values({
            ...key, effect_kind: request.kind, effects: JSON.stringify(effects),
          }).returning('id').executeTakeFirstOrThrow()
          approvalIds.unshift(approval.id)
        }
        const receipt: ChatUserApprovalToolResult = {
          approval_id: approvalIds[0]!,
          ...(approvalIds.length > 1 ? { approval_ids: approvalIds } : {}),
          count: routineIds.length,
          state: 'pending',
        }
        if (open.length) await this.rememberToolResult(trx, scope, replayKey, receipt)
        return receipt
      }),
    )
  }

  private async rememberToolResult(
    trx: Transaction<Database>, scope: ApprovalScope, replayKey: string, receipt: ChatUserApprovalToolResult,
  ) {
    await trx.updateTable('chat_user_approval')
      .set({ tool_replays: sql<string>`tool_replays || ${JSON.stringify({ [replayKey]: receipt })}::jsonb` })
      .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
      .where('id', '=', receipt.approval_id).executeTakeFirstOrThrow()
  }

  private async withdraw(trx: Transaction<Database>, scope: ApprovalScope, agentId: string, approvalId: string):
    Promise<ChatUserApprovalToolResult> {
    const approval = await trx.selectFrom('chat_user_approval as approval')
      .innerJoin('chat_turn as turn', join => join.onRef('turn.id', '=', 'approval.turn_id')
        .onRef('turn.tenant_id', '=', 'approval.tenant_id').onRef('turn.requested_by_user_id', '=', 'approval.user_id'))
      .select(['approval.effects', 'approval.state'])
      .where('approval.tenant_id', '=', scope.tenantId).where('approval.user_id', '=', scope.userId)
      .where('approval.id', '=', approvalId).where('turn.agent_id', '=', agentId)
      .forNoKeyUpdate('approval').executeTakeFirst()
    if (!approval) throw notFound()
    if (approval.state !== 'pending' && approval.state !== 'withdrawn') {
      throw new OperationError('This approval already has a user decision.', 'CHAT_APPROVAL_ALREADY_DECIDED',
        409, { state: approval.state })
    }

    const count = approval.effects.length
    if (approval.state === 'pending') {
      const result: ChatUserApprovalResult = {
        count, decision: 'withdraw', outcome: 'withdrawn', entries: entriesFor(approval.effects, () => 'withdrawn'),
      }
      await trx.updateTable('chat_user_approval')
        .set({ state: 'withdrawn', decided_by: agentId, decided_at: new Date(), result: JSON.stringify(result) })
        .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
        .where('id', '=', approvalId).executeTakeFirstOrThrow()
    }
    return { approval_id: approvalId, count, state: 'withdrawn' }
  }

  async decide(scope: ApprovalScope, approvalId: string, decision: ChatUserApprovalDecision): Promise<ChatUserApproval> {
    const { tenantId, userId, threadId } = scope
    return this.db.transaction().execute(async trx => {
      const thread = await new ChatService(trx).getThreadById(threadId, tenantId, userId)
      if (!thread) throw notFound()

      const approval = await trx.selectFrom('chat_user_approval').select(projectionColumns)
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('thread_id', '=', threadId)
        .where('id', '=', approvalId).forNoKeyUpdate().executeTakeFirst()
      if (!approval) throw notFound()

      const selected = new Set(decision.decision === 'accept'
        ? decision.routine_ids.map(id => id.toLowerCase()) : [])
      if (approval.state === 'withdrawn') {
        throw new OperationError('SARA withdrew this approval.', 'CHAT_APPROVAL_ALREADY_DECIDED',
          409, { state: approval.state })
      }
      const routineIds = new Set(approval.effects.map(effect => effect.routine_id))
      if ([...selected].some(id => !routineIds.has(id))) {
        throw new OperationError('The selected entry is not in this approval.', 'CHAT_APPROVAL_INVALID_SELECTION', 400)
      }
      const entries = entriesFor(approval.effects, routineId => selected.has(routineId) ? 'accepted' : 'declined')
      const state = selected.size ? 'accepted' : 'declined'
      if (approval.state !== 'pending') {
        if (approval.result?.decision === decision.decision &&
            approval.result.entries.every(entry => (entry.state === 'accepted') === selected.has(entry.routine_id))) {
          return project(approval)
        }
        throw new OperationError('This approval already has a different decision.', 'CHAT_APPROVAL_ALREADY_DECIDED',
          409, { state: approval.state })
      }

      // Overlapping approvals acquire routine locks in one order regardless of displayed order.
      const effects = [...approval.effects].sort((a, b) => a.routine_id.localeCompare(b.routine_id))
      for (const effect of effects) {
        try {
          await routineService.decideDeletion({
            tenantId, userId, routineId: effect.routine_id, requestId: effect.request_id,
            decision: selected.has(effect.routine_id) ? 'accept' : 'reject',
          }, trx, { pendingOnly: true })
        } catch (error) {
          if (!(error instanceof OperationError) || (error.statusCode !== 404 && error.statusCode !== 409)) throw error
          throw new OperationError(
            `The deletion request for ${effect.name} is no longer available as proposed.`,
            'CHAT_APPROVAL_STALE_REQUEST', 409,
            { state: approval.state, routine_id: effect.routine_id, reason_code: error.code },
          )
        }
      }

      const result: ChatUserApprovalResult = {
        count: effects.length, decision: decision.decision, entries,
        outcome: selected.size === effects.length ? 'trashed' : selected.size ? 'mixed' : 'paused',
      }
      const updated = await trx.updateTable('chat_user_approval')
        .set({ state, decided_by: userId, decided_at: new Date(), result: JSON.stringify(result) })
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('thread_id', '=', threadId)
        .where('id', '=', approval.id).returning(projectionColumns).executeTakeFirstOrThrow()
      return project(updated)
    })
  }

  async readOwnerApprovalStates(scope: ReceiptTurn): Promise<ChatUserApprovalContextState[] | null> {
    const { tenantId, userId } = scope
    return runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId, userId, isPlatformAdmin: false }, async () => {
      const approvals = this.db.selectFrom('chat_user_approval')
        .select([...projectionColumns, 'thread_id', 'created_at'])
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .where(admittedApprovalSource())
        .orderBy('created_at').orderBy('id')
      const row = await this.db.selectFrom(activeOrdinaryOwnerTurn(this.db, scope).as('owner_turn'))
        .select(jsonArrayFrom(approvals).as('approvals')).executeTakeFirst()
      return row?.approvals.map(approval => {
        const { id, ...projection } = project(approval)
        return { ...projection, approval_id: id, thread_id: approval.thread_id, created_at: approval.created_at }
      }) ?? null
    })
  }

  async bindDecisionReceipts(scope: ReceiptTurn): Promise<ChatUserApprovalDecisionReceipt[]> {
    const { tenantId, userId, threadId, turnId, sessionId, sourceMessageId } = scope
    return runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId, userId, isPlatformAdmin: false }, () =>
      this.db.transaction().execute(async trx => {
        const ownerApprovals = { tenant_id: tenantId, user_id: userId, thread_id: threadId }
        // A pending older proposal can be decided while this turn is in flight.
        // Freeze it out on replay, even when the first context contained zero receipts.
        const recoverable = trx.selectFrom('chat_turn as previous').select('previous.id')
          .where(sql<boolean>`previous.id = chat_user_approval.context_turn_id`)
          .where('previous.tenant_id', '=', tenantId).where('previous.thread_id', '=', threadId)
          .where('previous.requested_by_user_id', '=', userId)
          .where('previous.status', 'in', ['failed', 'cancelled'])
          .where('previous.final_message_id', 'is', null)
        const candidate = await trx.selectFrom('chat_user_approval').select('id')
          .where(eb => eb.and(ownerApprovals)).where('turn_id', '<>', turnId)
          .where(admittedApprovalSource())
          .where(eb => eb.or([
            eb('context_turn_id', 'is', null), eb('context_turn_id', '=', turnId), eb.exists(recoverable),
          ])).limit(1).executeTakeFirst()
        if (!candidate) return []

        const turn = await activeOrdinaryOwnerTurn(trx, scope).forNoKeyUpdate('turn').executeTakeFirst()
        if (!turn) return []

        // Use the existing per-turn owner prompt snapshot to remember that MAIN's
        // receipt set has been read. The actual receipts stay in chat_user_approval.
        const pin = trx.selectFrom('agent_session_context_block').select('id')
          .select(sql<boolean>`coalesce(metadata->'chat_approval_receipts_read' = 'true'::jsonb, false)`.as('receipts_read'))
          .where('tenant_id', '=', tenantId).where('session_id', '=', sessionId)
          .where('block_type', '=', 'chat_owner_prompt')
          .where(sql<boolean>`owner_source_message_id = ${sourceMessageId}
            AND metadata->>'turn_id' = ${turnId} AND metadata->>'thread_id' = ${threadId}
            AND metadata->>'actor_user_id' = ${userId}`)
        const context = await pin.executeTakeFirst()
        if (!context) throw new OperationError('The approval receipt turn snapshot is unavailable.',
          'CHAT_APPROVAL_CONTEXT_UNAVAILABLE', 409)

        if (!context.receipts_read) {
          await trx.updateTable('chat_user_approval').set({ context_turn_id: turnId })
            .where(eb => eb.and(ownerApprovals)).where('turn_id', '<>', turnId)
            .where(admittedApprovalSource())
            .where('state', '<>', 'pending')
            .where(eb => eb.or([eb('context_turn_id', 'is', null), eb.exists(recoverable)]))
            .execute()
          await trx.updateTable('agent_session_context_block')
            .set({ metadata: sql`metadata || '{"chat_approval_receipts_read":true}'::jsonb` })
            .where('id', '=', context.id).where('tenant_id', '=', tenantId).where('session_id', '=', sessionId)
            .execute()
        }
        const approvals = await trx.selectFrom('chat_user_approval')
          .select(projectionColumns)
          .where(eb => eb.and(ownerApprovals)).where('context_turn_id', '=', turnId)
          .where(admittedApprovalSource())
          .where('state', '<>', 'pending').orderBy('decided_at').orderBy('id').execute()
        return approvals.map((approval): ChatUserApprovalDecisionReceipt => {
          const { id, kind, effects, result, decided_by, decided_at } = project(approval)
          if (!result?.decision) throw new Error('CHAT_APPROVAL_RESULT_MISSING')
          return {
            approval_id: id, kind, decision: result.decision, result, effects, decided_by, decided_at,
          }
        })
      }),
    )
  }

  async projectForMessages(scope: ApprovalScope, messageIds: readonly string[]): Promise<Map<string, (ChatUserApproval | PreparedApproval)[]>> {
    const byMessage = new Map<string, (ChatUserApproval | PreparedApproval)[]>()
    if (!messageIds.length) return byMessage

    const rows = await this.db.selectFrom('chat_user_approval as approval')
      .innerJoin('chat_turn as turn', join => join.onRef('turn.id', '=', 'approval.turn_id')
        .onRef('turn.tenant_id', '=', 'approval.tenant_id').onRef('turn.thread_id', '=', 'approval.thread_id')
        .onRef('turn.requested_by_user_id', '=', 'approval.user_id'))
      .select(['turn.final_message_id', 'approval.id', 'approval.effect_kind', 'approval.effects', 'approval.state',
        'approval.result', 'approval.decided_by', 'approval.decided_at'])
      .where('approval.tenant_id', '=', scope.tenantId).where('approval.user_id', '=', scope.userId)
      .where('approval.thread_id', '=', scope.threadId)
      .where(sql<boolean>`turn.final_message_id = any(${messageIds}::uuid[])`)
      .orderBy('approval.created_at').orderBy('approval.id').execute()
    for (const row of rows) {
      if (!row.final_message_id) continue
      const approvals = byMessage.get(row.final_message_id)
      if (approvals) approvals.push(project(row))
      else byMessage.set(row.final_message_id, [project(row)])
    }
    const { projectPreparedMessages } = await import('./PreparedApproval')
    for (const [messageId, approval] of await projectPreparedMessages(this.db, scope, messageIds)) {
      byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), ...approval])
    }
    return byMessage
  }
}
