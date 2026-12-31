import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import type { CanonicalAgentExecutorInput, CanonicalAgentExecutorRuntime } from '../ai-employees/canonical/tools/executor/shared'
import type { ProactiveAutonomyResolution } from './ProactiveAutonomy'
import type { CoreEngineCommand, CoreEngineRequestContext } from '../coreengine/types'
import { OperationError } from '../utils/errors'
import { readUnassignedHatId } from './hat-context'
import { getDatabase, type Database } from '../config/database'
import { type Kysely, sql } from 'kysely'
import { coreEngine } from '../coreengine'
import { workflowRuntimeService } from './workflow/WorkflowRuntimeService'
import { agenticEngineService } from './AgenticEngineService'
import { activityEventService } from './ActivityEventService'
import {
  buildActionApprovalPredictionCapture,
  buildActionApprovalSourceHash,
  buildEditedActionApprovalChoiceCapture,
  decisionObservationService,
  type ActionApprovalPredictionCapture,
  type ActionApprovalPredictionSource,
  type DecisionObservationService,
} from './DecisionObservationService'
import {
  boardSchemaPayloadHash,
  isBoardSchemaApprovalBinding,
  isBoardSchemaApprovalIntent,
  isBoardSchemaConfirmExecutableIntent,
} from '../coreengine/policy/boardSchemaApproval'

export type ApprovalExecutionMode = 'execute_now' | 'resume_only' | 'record_only'
type ApprovalResumeResult = { resumed: boolean; [key: string]: unknown }

// Only approveAction enters this context, after the existing tenant/user/revision-bound claim.
// The exact call may satisfy "ask" once; current permissions, stop, freshness and "never" still win.
interface ApprovedProactiveCall {
  input: CanonicalAgentExecutorInput
  approvalId: string
  dispatching?: boolean
}
const approvedProactiveCall = new AsyncLocalStorage<ApprovedProactiveCall | null>()
export function isApprovedProactiveCall(input: CanonicalAgentExecutorInput): boolean {
  const approved = approvedProactiveCall.getStore()?.input
  return Boolean(approved && approved.tenantId === input.tenantId && approved.userId === input.userId &&
    approved.agentId === input.agentId && approved.toolName === input.toolName &&
    approved.runtime?.sessionId === input.runtime?.sessionId && approved.runtime?.runId === input.runtime?.runId &&
    approved.runtime?.stepId === input.runtime?.stepId && approved.runtime?.toolCallId === input.runtime?.toolCallId &&
    isDeepStrictEqual(approved.payload, input.payload))
}

export function approvedProactiveActionId(input: CanonicalAgentExecutorInput): string | undefined {
  return isApprovedProactiveCall(input) ? approvedProactiveCall.getStore()?.approvalId : undefined
}

/** A nested, different tool call cannot borrow the approval of its parent. */
export function withApprovedProactiveDispatch<T>(input: CanonicalAgentExecutorInput, work: () => T): T {
  const approval = approvedProactiveCall.getStore()
  return approvedProactiveCall.run(isApprovedProactiveCall(input) && approval
    ? { ...approval, dispatching: true } : null, work)
}

/** Project only the claimed canonical dispatch into Core's existing human authorization path. */
export function approvedProactiveCoreExecution(
  command: CoreEngineCommand, requestContext?: CoreEngineRequestContext
): { command: CoreEngineCommand; requestContext?: CoreEngineRequestContext } {
  const approval = approvedProactiveCall.getStore()
  if (!approval?.dispatching) return { command, requestContext }
  const owner = approval.input.userId!
  const principalType = command.principal_type ?? (command.actor?.type === 'user' ? 'human' : command.actor?.type)
  const principalId = command.principal_id ?? command.actor?.id
  if (command.tenant_id !== approval.input.tenantId ||
      !((principalType === 'agent' && principalId === approval.input.agentId) ||
        (principalType === 'human' && principalId === owner)))
    throw new OperationError('The approved call cannot act for another principal.', 'APPROVAL_PRINCIPAL_MISMATCH', 403)
  const key = createHash('sha256').update(JSON.stringify([
    command.idempotency_key ?? null, command.raw_intent,
  ])).digest('hex')
  return {
    command: { ...command, source: 'ui', lane: 'execution', thread_id: undefined,
      principal_type: 'human', principal_id: owner, actor: { type: 'user', id: owner },
      idempotency_key: `approval:${approval.approvalId}:${key}` },
    requestContext: { traceId: requestContext?.traceId, authenticatedTenantId: command.tenant_id,
      authenticatedUserId: owner,
      actorContext: { traceId: requestContext?.traceId ?? randomUUID(), actorType: 'user', actorId: owner,
        tenantId: command.tenant_id, source: 'background-action-approval' } },
  }
}

function proactiveReplayInput(row: Record<string, unknown>, tenantId: string, userId: string): CanonicalAgentExecutorInput {
  const plan = asObject(row.plan_json), call = asObject(plan.proactive_tool_call)
  const intent = asObject(row.intent_json)
  if (call.schema !== 'sara.proactive.tool-approval.v1' || call.tenant_id !== tenantId || call.user_id !== userId ||
      row.source !== 'agent' || row.agent_id !== call.agent_id || typeof call.agent_id !== 'string' || typeof call.tool_name !== 'string' ||
      typeof call.session_id !== 'string' || typeof call.run_id !== 'string' ||
      !isDeepStrictEqual(call, intent.payload) || !call.arguments || typeof call.arguments !== 'object')
    throw new OperationError('Background approval binding is incomplete. The request remains pending.', 'APPROVAL_BINDING_INVALID', 409)
  const referenceStore = plan.reference_snapshot == null ? undefined : JSON.parse(JSON.stringify(plan.reference_snapshot), (_key, value) =>
    value && typeof value === 'object' && Object.keys(value).length === 1 && Array.isArray(value.map_entries)
      ? new Map(value.map_entries) : value)
  return {
    tenantId, userId, agentId: call.agent_id, toolName: call.tool_name as CanonicalAgentExecutorInput['toolName'],
    payload: call.arguments, referenceStore,
    runtime: { sessionId: call.session_id, runId: call.run_id,
      stepId: typeof call.step_id === 'string' ? call.step_id : null,
      toolCallId: typeof call.tool_call_id === 'string' ? call.tool_call_id : null,
      // These IDs are source/provenance references only. No old turn, lease or stop callback
      // is execution authority for the accepting human. Core receives a direct human command.
      chatTurnId: typeof call.turn_id === 'string' ? call.turn_id : null,
      readSurface: 'chat',
      activeHatId: typeof row.hat_id === 'string' ? row.hat_id : null,
      dataChangeContract: asObject(plan.execution_runtime).dataChangeContract as CanonicalAgentExecutorRuntime['dataChangeContract'],
    },
  }
}

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value)} AS jsonb)`
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function approvalDestinationHref(actionLogId: string, status?: 'approved' | 'rejected'): string {
  const approvalId = encodeURIComponent(actionLogId)
  return status
    ? `/approvals?status=${status}&approval=${approvalId}`
    : `/approvals?approval=${approvalId}`
}

function approvalOutcomeMetadata(input: {
  actionLogId: string
  status: 'approved' | 'rejected'
  source: string
  intentKey: string
  [key: string]: unknown
}): Record<string, unknown> {
  const { actionLogId, source, intentKey, ...metadata } = input
  return {
    ...metadata,
    action_log_id: actionLogId,
    approval_id: actionLogId,
    destination_object_type: 'approval',
    destination_object_id: actionLogId,
    destination_href: approvalDestinationHref(actionLogId, input.status),
    source,
    intent_key: intentKey,
  }
}

export class ActionApprovalService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly decisionObservations: Pick<
      DecisionObservationService,
      'captureActionApprovalDecisionBestEffort'
    > | null = null
  ) {}

  /** An internal task already claimed this exact effect for its owner. CoreEngine owns policy,
   * the idempotent action_log record and the canonical domain write. No second pending action. */
  async executePreparedEffect(input: import('./chat/PreparedOperations').Effect & {
    tenantId: string; userId: string; approvalId: string
  }): Promise<Omit<import('./chat/PreparedOperations').Entry, 'effect_id'>> {
    const { tenantId, userId, approvalId, display, calendar, draft, routine } = input
    const idempotencyKey = `approval:${approvalId}:${display.id}`
    const scope = { tenantId, userId }
    const { saveRoutine, targetId, taskFields, verifiedResult, stale } = await import('./chat/PreparedOperations')
    if (input.decision && display.decision) {
      const { executeCalendarDecision } = await import('./calendarDecision')
      return executeCalendarDecision({ ...scope, db: this.db }, input.decision, idempotencyKey)
    }
    if (display.kind === 'calendar_remove' && calendar) {
      const { executeGoogleSeriesCleanup } = await import('../coreengine/executor/calendarProviderWrites')
      return executeGoogleSeriesCleanup({ db: this.db, ...scope, prepared: calendar, idempotencyKey })
    }
    if (display.kind === 'email_draft' && draft) {
      const { OutboundDraftService } = await import('./outbound/drafts/OutboundDraftService')
      await new OutboundDraftService().create(scope, { ...draft.input, request_id: draft.requestId }, draft)
    } else if (routine && (display.kind === 'routine_enabled' || display.kind === 'routine_delete')) {
      await saveRoutine(this.db, scope, input)
    } else {
      const create = display.kind === 'task_create'
      if (!create && (!display.updated_at || !Object.hasOwn(taskFields, display.kind))) throw stale()
      // CoreEngine also consults this service for proactive authority. Resolve
      // the executor after module initialization, as calendar decisions do.
      const { coreEngine } = await import('../coreengine/coreEngine')
      const traceId = randomUUID()
      const result = await coreEngine.execute({
        source: 'ui', lane: 'execution', tenant_id: tenantId, actor: { type: 'user', id: userId },
        principal_type: 'human', principal_id: userId, idempotency_key: idempotencyKey,
        raw_intent: create ? { intent: 'tasks.create', payload: { title: display.after } }
          : { intent: 'tasks.update', payload: {
            task_id: targetId(display.target_ref, 'task'), expected_updated_at: display.updated_at,
            [taskFields[display.kind as keyof typeof taskFields]]: display.after,
          } },
      }, {
        traceId, authenticatedTenantId: tenantId, authenticatedUserId: userId,
        actorContext: { traceId, actorType: 'user', actorId: userId, tenantId, source: 'prepared-action-approval' },
      })
      if (result.status !== 'success') {
        return { state: result.status === 'denied' ? 'unattempted' : 'failed', reason: result.errors[0]?.code ?? 'TASK_UPDATE_FAILED' }
      }
    }
    const verified = await verifiedResult(this.db, scope, input, idempotencyKey)
    return verified ? { ...verified, state: 'verified', reason: null } : { state: 'uncertain', reason: 'APPROVAL_RESULT_UNKNOWN' }
  }

  /** Store the exact validated canonical call, using the existing approval owner and table. */
  async requestProactiveToolApproval(request: {
    input: CanonicalAgentExecutorInput
    resolution: ProactiveAutonomyResolution
  }): Promise<{ id: string; approval_state: 'pending' | 'approved' | 'rejected' | 'none' }> {
    const { input, resolution } = request
    const runtime = input.runtime
    const stepIdentity = runtime?.stepId ?? runtime?.toolCallId
    if (!input.userId || !runtime || !stepIdentity || resolution.decision !== 'needs_approval')
      throw new Error('PROACTIVE_APPROVAL_BINDING_REQUIRED')
    const hatId = runtime.activeHatId ?? await readUnassignedHatId(this.db, input.tenantId)
    if (!hatId) throw new Error('PROACTIVE_APPROVAL_HAT_UNAVAILABLE')
    const call = {
      schema: 'sara.proactive.tool-approval.v1', tenant_id: input.tenantId,
      user_id: input.userId, agent_id: input.agentId, tool_name: input.toolName,
      arguments: input.payload,
      session_id: runtime.sessionId, run_id: runtime.runId,
      step_id: runtime.stepId ?? null, tool_call_id: runtime.toolCallId ?? null,
      thread_id: runtime.chatThreadId ?? null, turn_id: runtime.chatTurnId ?? null,
    }
    const idempotencyKey = `proactive-approval:${createHash('sha256').update(JSON.stringify(call)).digest('hex')}`
    const now = new Date()
    const inserted = await this.db.insertInto('action_log').values({
      id: randomUUID(), tenant_id: input.tenantId, hat_id: hatId, agent_id: input.agentId,
      trace_id: randomUUID(), source: 'agent', actor_type: 'agent', actor_id: input.agentId,
      idempotency_key: idempotencyKey,
      intent_json: jsonb({ intent: 'canonical.tool.call', payload: call }) as any,
      plan_json: jsonb({ proactive_tool_call: call, origin: 'SARA in the background',
        autonomy: resolution, policy_reason: resolution.reason,
        execution_runtime: { dataChangeContract: runtime.dataChangeContract,
          readSurface: runtime.readSurface, capabilityGraphSnapshotId: runtime.capabilityGraphSnapshotId },
        // Preserve the complete handle bindings for the saved call; no bounded context serializer.
        reference_snapshot: JSON.parse(JSON.stringify(input.referenceStore ?? null, (_key, value) =>
          value instanceof Map ? { map_entries: [...value.entries()] } : value)),
      }) as any,
      result_json: jsonb({ outcome: 'queued_for_approval', executed: false }) as any,
      status: 'queued', approval_state: 'pending', created_at: now, updated_at: now,
      agent_loop_version: 'canonical', injection_hash: null, tool_schema_hash: null,
      error: null, approved_by: null, approved_at: null, approval_comment: null,
    }).onConflict(conflict => conflict.columns(['tenant_id', 'source', 'idempotency_key'])
      .where('idempotency_key', 'is not', null).doNothing()).returning('id').executeTakeFirst()
    if (inserted) return { id: inserted.id, approval_state: 'pending' }
    const existing = await this.db.selectFrom('action_log').select(['id', 'approval_state'])
      .where('tenant_id', '=', input.tenantId).where('source', '=', 'agent')
      .where('idempotency_key', '=', idempotencyKey).executeTakeFirstOrThrow()
    return existing
  }

  private async hasBlockedWorkflowLink(input: {
    tenantId: string
    actionLogId: string
  }): Promise<boolean> {
    const row = await this.db
      .selectFrom('automation_run_item as item')
      .innerJoin('automation_run as run', 'run.id', 'item.automation_run_id')
      .select(['item.id'])
      .where('run.tenant_id', '=', input.tenantId)
      .where('item.approval_blocked_by_action_log_id', '=', input.actionLogId)
      .where('run.status', '=', 'blocked')
      .limit(1)
      .executeTakeFirst()
    return Boolean(row)
  }

  private async hasNeedsInputAgenticLink(input: {
    tenantId: string
    actionLogId: string
  }): Promise<boolean> {
    const row = await this.db
      .selectFrom('agent_steps as step')
      .innerJoin('agent_runs as run', 'run.id', 'step.run_id')
      .select(['run.id'])
      .where('run.tenant_id', '=', input.tenantId)
      .where('step.action_log_id', '=', input.actionLogId)
      .where('run.status', '=', 'needs_input')
      .limit(1)
      .executeTakeFirst()
    return Boolean(row)
  }

  private async claimApprovalChoice(input: {
    tenantId: string
    userId: string
    actionLogId: string
    choice: 'approved' | 'rejected'
    comment?: string
    expectedRevision?: string
    expectedSourceHash?: string
    validate?: (row: Record<string, unknown>, capture: ActionApprovalPredictionCapture) => void
  }) {
    if ((input.expectedRevision === undefined) !== (input.expectedSourceHash === undefined)) {
      throw new Error('Approval choices require both displayed revision and source hash.')
    }
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('action_log')
        .selectAll()
        .select(sql<string>`updated_at::text`.as('approval_revision_token'))
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.actionLogId)
        .where('approval_state', '=', 'pending')
        .forUpdate()
        .executeTakeFirst()
      if (!row) {
        throw new OperationError('Approval is no longer pending. Refresh before choosing.', 'APPROVAL_NOT_PENDING', 409)
      }

      const proactiveCall = asObject(asObject(row.plan_json).proactive_tool_call)
      if (proactiveCall.schema === 'sara.proactive.tool-approval.v1' &&
          (proactiveCall.tenant_id !== input.tenantId || proactiveCall.user_id !== input.userId))
        throw new OperationError('This background approval belongs to another user.', 'APPROVAL_OWNER_MISMATCH', 403)

      const capture = buildActionApprovalPredictionCapture({
        tenantId: input.tenantId,
        userId: input.userId,
        action: row as unknown as ActionApprovalPredictionSource,
      })
      if (
        (input.expectedRevision !== undefined &&
          capture.expectedRevision !== input.expectedRevision) ||
        (input.expectedSourceHash !== undefined &&
          capture.expectedSourceHash !== input.expectedSourceHash)
      ) {
        throw new OperationError('Approval source changed. Refresh before choosing.', 'APPROVAL_SOURCE_CHANGED', 409)
      }
      input.validate?.(row as unknown as Record<string, unknown>, capture)

      const claimedAt = new Date()
      const claimed = await trx
        .updateTable('action_log')
        .set({
          approval_state: input.choice,
          approved_by: input.userId,
          approved_at: input.choice === 'approved' ? claimedAt : null,
          approval_comment: input.comment ?? null,
          updated_at: claimedAt,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.actionLogId)
        .where('approval_state', '=', 'pending')
        .where(sql<string>`updated_at::text`, '=', capture.expectedRevision)
        .returning('id')
        .executeTakeFirst()
      if (!claimed) {
        throw new OperationError('Approval is no longer pending. Refresh before choosing.', 'APPROVAL_NOT_PENDING', 409)
      }

      return { row, capture }
    })
  }

  private async recordApprovalExecutionFailure(input: {
    tenantId: string
    actionLogId: string
    executionMode: ApprovalExecutionMode
    outcome?: Record<string, unknown>
    errorCode?: 'APPROVAL_EXECUTION_FAILED' | 'APPROVAL_RESULT_PERSIST_FAILED'
  }) {
    const errorCode = input.errorCode ?? 'APPROVAL_EXECUTION_FAILED'
    try {
      await this.db
        .updateTable('action_log')
        .set({
          status: 'error',
          result_json: jsonb({
            ...(input.outcome ?? {}),
            approval_execution_mode: input.executionMode,
            execution_status:
              input.outcome?.execution_status ??
              (input.executionMode === 'record_only' ? 'skipped_record_only' : 'unknown'),
            executed:
              input.outcome?.executed ?? (input.executionMode === 'record_only' ? false : null),
            recovery_state:
              errorCode === 'APPROVAL_RESULT_PERSIST_FAILED'
                ? 'result_persistence_failed'
                : 'approval_execution_failed',
            error_code: errorCode,
          }) as any,
          error: jsonb([
            {
              code: errorCode,
              message:
                errorCode === 'APPROVAL_RESULT_PERSIST_FAILED'
                  ? 'Approval execution outcome could not be persisted.'
                  : input.outcome?.execution_status === 'unknown'
                    ? 'Approval was recorded, but the action outcome is unknown.'
                    : 'Approval was recorded, but the action did not complete.',
            },
          ]) as any,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.actionLogId)
        .where('approval_state', '=', 'approved')
        .execute()
    } catch {
      // Keep the original execution failure visible; the durable approval claim still prevents replay.
    }
  }

  private async captureApprovalChoiceBestEffort(input: {
    tenantId: string
    userId: string
    actionLogId: string
    capture: ActionApprovalPredictionCapture
    choice: 'approved' | 'denied'
    comment?: string
  }) {
    try {
      await this.decisionObservations?.captureActionApprovalDecisionBestEffort({
        tenantId: input.tenantId,
        userId: input.userId,
        actionLogId: input.actionLogId,
        occurredAt: new Date(),
        situation: input.capture.situation,
        options: input.capture.options,
        actualChoice: input.choice,
        explicitRationale: input.comment ?? null,
        sourceRefs: input.capture.sourceRefs,
        objectRefs: input.capture.objectRefs,
        idempotencyKey: input.capture.idempotencyKey,
        decisionContextHash: input.capture.decisionContextHash,
      })
    } catch {
      // Prediction/observation storage is optional and must never invalidate the durable choice.
    }
  }

  private async resumeAgenticRunFromApproval(input: {
    tenantId: string
    userId: string
    actionLogId: string
    modifiedPayload?: Record<string, unknown>
    comment?: string
  }): Promise<{ resumed: boolean; reason?: string; run_id?: string }> {
    const runRow = await this.db
      .selectFrom('agent_steps as step')
      .innerJoin('agent_runs as run', 'run.id', 'step.run_id')
      .select(['run.id as run_id', 'run.status as run_status'])
      .where('run.tenant_id', '=', input.tenantId)
      .where('step.action_log_id', '=', input.actionLogId)
      .orderBy('step.step_number', 'desc')
      .executeTakeFirst()

    if (!runRow) {
      return { resumed: false, reason: 'no_agentic_run' }
    }

    if (runRow.run_status !== 'needs_input') {
      return { resumed: false, reason: 'agentic_run_not_waiting_input', run_id: runRow.run_id }
    }

    try {
      await agenticEngineService.publishEvent({
        tenantId: input.tenantId,
        runId: runRow.run_id,
        type: 'user_answer',
        payload: {
          confirm: true,
          decision: 'execute',
          approved_action_log_id: input.actionLogId,
          modified_payload: input.modifiedPayload ?? null,
          comment: input.comment ?? null,
          approved_by: input.userId,
        },
      })
      return {
        resumed: true,
        run_id: runRow.run_id,
      }
    } catch (error) {
      return {
        resumed: false,
        reason: 'outcome_unknown',
        run_id: runRow.run_id,
      }
    }
  }

  async listApprovals(input: {
    tenantId: string
    userId?: string
    hatId?: string
    actionLogId?: string
    status?: 'pending' | 'approved' | 'rejected'
    limit?: number
    backgroundOnly?: boolean
  }): Promise<Array<Record<string, unknown>>> {
    const limit = Math.max(1, Math.min(200, Number(input.limit ?? 100)))
    const status = input.status ?? 'pending'

    const hasApprovalColumns = await sql<{ present: number }>`
      SELECT 1 AS present
      FROM information_schema.columns
      WHERE table_name = 'action_log'
        AND column_name = 'approval_state'
      LIMIT 1
    `
      .execute(this.db)
      .then((result) => result.rows.length > 0)
      .catch(() => false)

    if (!hasApprovalColumns) {
      return []
    }

    let query = this.db
      .selectFrom('action_log')
      .selectAll()
      .select(sql<string>`updated_at::text`.as('approval_revision_token'))
      .where('tenant_id', '=', input.tenantId)
      .where('approval_state', '=', status)
      .where(sql<boolean>`(intent_json->>'intent' IS DISTINCT FROM 'canonical.tool.call'
        OR intent_json->'payload'->>'user_id' = ${input.userId ?? null})`)
      .orderBy('created_at', 'desc')
    if (input.backgroundOnly) {
      if (!input.userId) throw new Error('Background approvals require an authenticated user.')
      query = query.where('source', '=', 'agent')
        .where(sql<boolean>`intent_json->>'intent' = 'canonical.tool.call'
        AND plan_json->'proactive_tool_call'->>'schema' = 'sara.proactive.tool-approval.v1'
        AND plan_json->'proactive_tool_call'->>'user_id' = ${input.userId}
        AND plan_json->'proactive_tool_call'->>'tenant_id' = ${input.tenantId}`)
    } else query = query.limit(limit)
    if (input.actionLogId) {
      query = query.where('id', '=', input.actionLogId).limit(1)
    }
    if (input.hatId) {
      query = query.where('hat_id', '=', input.hatId)
    }
    const approvals = await query.execute()
    if (status !== 'pending') return approvals

    return approvals.map((approval) => ({
      ...approval,
      approval_source_hash: buildActionApprovalSourceHash({
        tenantId: input.tenantId,
        action: approval as unknown as ActionApprovalPredictionSource,
      }),
    }))
  }

  async approveAction(input: {
    tenantId: string
    userId: string
    actionLogId: string
    expectedRevision?: string
    expectedSourceHash?: string
    modifiedPayload?: Record<string, unknown>
    comment?: string
    executionMode?: ApprovalExecutionMode
  }): Promise<Record<string, unknown>> {
    const executionMode: ApprovalExecutionMode = input.executionMode ?? 'execute_now'
    if (executionMode === 'resume_only') {
      const [workflowBlocked, agenticNeedsInput] = await Promise.all([
        this.hasBlockedWorkflowLink({
          tenantId: input.tenantId,
          actionLogId: input.actionLogId,
        }),
        this.hasNeedsInputAgenticLink({
          tenantId: input.tenantId,
          actionLogId: input.actionLogId,
        }),
      ])

      if (workflowBlocked) {
        throw new Error('resume_only is not allowed for blocked workflow actions. Use execute_now.')
      }

      if (!agenticNeedsInput) {
        throw new Error('resume_only requires a waiting agent run linked to this approval.')
      }
    }

    const claimed = await this.claimApprovalChoice({
      tenantId: input.tenantId,
      userId: input.userId,
      actionLogId: input.actionLogId,
      choice: 'approved',
      comment: input.comment,
      expectedRevision: input.expectedRevision,
      expectedSourceHash: input.expectedSourceHash,
      validate: (candidate) => {
        const proactiveCall = asObject(asObject(candidate.plan_json).proactive_tool_call)
        if (proactiveCall.schema === 'sara.proactive.tool-approval.v1' && input.modifiedPayload)
          throw new Error('Background approval executes only the stored call. Editing it is not supported.')
        const intent = asObject(candidate.intent_json)
        const intentKey = String(intent.intent ?? '')
        if (intentKey === 'canonical.tool.call') {
          if (executionMode !== 'execute_now') throw new Error('Background approval requires execute_now.')
          if (!input.expectedRevision || !input.expectedSourceHash)
            throw new OperationError('Refresh the displayed approval before accepting it.', 'APPROVAL_SOURCE_REQUIRED', 409)
          proactiveReplayInput(candidate, input.tenantId, input.userId)
        }
        if (executionMode === 'execute_now' && !intentKey) {
          throw new Error('Action log has no executable intent')
        }
        if (isBoardSchemaApprovalIntent(intentKey)) {
          if (executionMode !== 'execute_now') {
            throw new Error('Board schema approvals must execute through CoreEngine.')
          }
          const binding = asObject(candidate.plan_json).board_schema_approval
          const payload = asObject(intent.payload)
          const approvedPayload = input.modifiedPayload ?? payload
          const expectedSchemaVersion = payload.expected_schema_version
          if (
            !isBoardSchemaConfirmExecutableIntent(intentKey) ||
            !isBoardSchemaApprovalBinding(binding) ||
            binding.tenant_id !== input.tenantId ||
            binding.principal_id !== input.userId ||
            binding.intent !== intentKey ||
            candidate.source !== binding.source ||
            candidate.actor_type !== 'user' ||
            String(candidate.actor_id ?? '') !== binding.principal_id ||
            !Number.isInteger(expectedSchemaVersion) ||
            binding.observed_schema_version !== Number(expectedSchemaVersion) ||
            boardSchemaPayloadHash(payload) !== binding.payload_hash ||
            boardSchemaPayloadHash(approvedPayload) !== binding.payload_hash ||
            Date.parse(binding.expires_at) <= Date.now()
          ) {
            throw new Error('Board schema approval binding is invalid, stale, expired, or changed.')
          }
        }
      },
    })
    const row = claimed.row as any
    const storedIntent = asObject(row.intent_json)
    const storedIntentKey = String(storedIntent.intent ?? '')
    const choiceCapture =
      input.modifiedPayload &&
      boardSchemaPayloadHash(asObject(storedIntent.payload)) !==
        boardSchemaPayloadHash(input.modifiedPayload)
        ? buildEditedActionApprovalChoiceCapture({
            capture: claimed.capture,
            modifiedPayload: input.modifiedPayload,
          })
        : claimed.capture
    await this.captureApprovalChoiceBestEffort({
      tenantId: input.tenantId,
      userId: input.userId,
      actionLogId: row.id,
      capture: choiceCapture,
      choice: 'approved',
      comment: input.comment,
    })

    if (storedIntentKey === 'canonical.tool.call') {
      let outcome: Record<string, unknown> | null = null
      try {
        const replay = proactiveReplayInput(row, input.tenantId, input.userId)
        const { executeCanonicalAgentTool } = await import('../ai-employees/canonical/tools/executor')
        const grant = { ...replay, payload: JSON.parse(JSON.stringify(replay.payload)) }
        const raw = await approvedProactiveCall.run({ input: grant, approvalId: row.id },
          () => executeCanonicalAgentTool(replay, this.db))
        const receipt = asObject(JSON.parse(raw))
        const executed = receipt.status === 'success' && !receipt.error_code && receipt.executed !== false
        outcome = { approval_execution_mode: executionMode, execution_status: executed ? 'success' : 'error',
          executed, tool_result: receipt, approved_at: new Date().toISOString(),
          ...(!executed ? { error_code: receipt.error_code ?? 'APPROVAL_EXECUTION_FAILED' } : {}) }
        await this.db.updateTable('action_log').set({ status: executed ? 'success' : 'error',
          result_json: jsonb(outcome) as any,
          error: executed ? null : jsonb({ code: 'APPROVAL_EXECUTION_FAILED', result: receipt }) as any,
          updated_at: new Date(),
        }).where('tenant_id', '=', input.tenantId).where('id', '=', row.id)
          .where('approval_state', '=', 'approved').execute()
      } catch (error) {
        await this.recordApprovalExecutionFailure({ tenantId: input.tenantId, actionLogId: row.id,
          executionMode, outcome: outcome ?? { execution_status: 'unknown', executed: null },
          ...(outcome ? { errorCode: 'APPROVAL_RESULT_PERSIST_FAILED' as const } : {}) })
        throw error
      }
      await activityEventService.emitObjectLifecycleEventBestEffort({
        eventType: 'sara.permission.approved', tenantId: input.tenantId, workspaceId: input.tenantId,
        userId: input.userId, hatId: row.hat_id ?? null, actorType: 'human_user',
        objectType: 'permission_request', objectId: row.id, objectTitle: 'Action approval',
        destinationHref: approvalDestinationHref(row.id, 'approved'), parentObjectType: 'action_log',
        parentObjectId: row.id, action: 'approved', result: 'accepted',
        metadata: approvalOutcomeMetadata({ actionLogId: row.id, status: 'approved', source: row.source,
          intentKey: storedIntentKey, ...outcome }),
      })
      return { action_log_id: row.id, execution_mode: executionMode, ...outcome }
    }

    let result: Awaited<ReturnType<typeof coreEngine.execute>> | null = null
    let workflow_resume: ApprovalResumeResult = { resumed: false, reason: 'not_attempted' }
    let agentic_resume: ApprovalResumeResult = { resumed: false, reason: 'not_attempted' }
    let workflowResumeAttempted = false
    let agenticResumeAttempted = false
    try {
      if (executionMode === 'execute_now') {
        const rawIntent = {
          intent: storedIntentKey,
          payload: (input.modifiedPayload ?? asObject(storedIntent.payload)) as Record<
            string,
            unknown
          >,
        }
        result = await coreEngine.execute({
          source: 'ui',
          lane: 'execution',
          tenant_id: input.tenantId,
          principal_type: 'human',
          principal_id: input.userId,
          active_hat_id: row.hat_id,
          raw_intent: rawIntent,
          command: JSON.stringify(rawIntent),
          idempotency_key: row.id,
        })
      }

      if (result?.execution.status !== 'error' && executionMode !== 'record_only') {
        workflowResumeAttempted = true
        workflow_resume = await workflowRuntimeService.resumeBlockedRunFromApproval({
          tenantId: input.tenantId,
          userId: input.userId,
          actionLogId: row.id,
          approvalResult: result,
        })
        agenticResumeAttempted = true
        agentic_resume = await this.resumeAgenticRunFromApproval({
          tenantId: input.tenantId,
          userId: input.userId,
          actionLogId: row.id,
          modifiedPayload: input.modifiedPayload,
          comment: input.comment,
        })
      } else if (executionMode === 'record_only') {
        workflow_resume = { resumed: false, reason: 'record_only' }
        agentic_resume = { resumed: false, reason: 'record_only' }
      } else {
        workflow_resume = { resumed: false, reason: 'execution_failed' }
        agentic_resume = { resumed: false, reason: 'execution_failed' }
      }

      if (executionMode === 'resume_only' && !workflow_resume.resumed && !agentic_resume.resumed) {
        throw new Error('Approval was recorded, but no linked run resumed.')
      }
    } catch (error) {
      const resumeFailedWithoutEffect =
        executionMode === 'resume_only' &&
        !(
          workflow_resume.reason === 'outcome_unknown' ||
          agentic_resume.reason === 'outcome_unknown' ||
          (workflowResumeAttempted && workflow_resume.reason === 'not_attempted') ||
          (agenticResumeAttempted && agentic_resume.reason === 'not_attempted')
        ) &&
        !workflow_resume.resumed &&
        !agentic_resume.resumed
      const knownExecutionStatus = result?.execution.status
      const failureOutcome = {
        ...(result ?? {}),
        execution_status: resumeFailedWithoutEffect
          ? 'resume_failed'
          : (knownExecutionStatus ??
            (executionMode === 'record_only' ? 'skipped_record_only' : 'unknown')),
        executed:
          knownExecutionStatus === 'success'
            ? true
            : knownExecutionStatus === 'error' || resumeFailedWithoutEffect
              ? false
              : executionMode === 'record_only'
                ? false
                : null,
        workflow_resume:
          workflowResumeAttempted && workflow_resume.reason === 'not_attempted'
            ? { resumed: false, reason: 'outcome_unknown' }
            : workflow_resume,
        agentic_resume:
          agenticResumeAttempted && agentic_resume.reason === 'not_attempted'
            ? { resumed: false, reason: 'outcome_unknown' }
            : agentic_resume,
      }
      await this.recordApprovalExecutionFailure({
        tenantId: input.tenantId,
        actionLogId: row.id,
        executionMode,
        outcome: failureOutcome,
      })
      throw error
    }

    const executionFailed = executionMode === 'execute_now' && result?.execution.status === 'error'
    const executed = executionMode === 'execute_now' && result?.execution.status === 'success'
    const finalResultJson = {
      ...(result || {}),
      approval_execution_mode: executionMode,
      execution_status: result?.execution.status ?? `skipped_${executionMode}`,
      executed,
      approved_at: new Date().toISOString(),
      record_only: executionMode === 'record_only',
      workflow_resume,
      agentic_resume,
      modified_payload: input.modifiedPayload ?? null,
    }

    try {
      await this.db
        .updateTable('action_log')
        .set({
          status: executionFailed ? 'error' : 'success',
          result_json: jsonb(finalResultJson) as any,
          error: executionFailed ? (jsonb(result?.errors ?? []) as any) : null,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', row.id)
        .where('approval_state', '=', 'approved')
        .execute()
    } catch (error) {
      await this.recordApprovalExecutionFailure({
        tenantId: input.tenantId,
        actionLogId: row.id,
        executionMode,
        outcome: finalResultJson,
        errorCode: 'APPROVAL_RESULT_PERSIST_FAILED',
      })
      throw error
    }
    await activityEventService.emitObjectLifecycleEventBestEffort({
      eventType: 'sara.permission.approved',
      tenantId: input.tenantId,
      workspaceId: input.tenantId,
      userId: input.userId,
      hatId: row.hat_id ?? null,
      actorType: 'human_user',
      objectType: 'permission_request',
      objectId: row.id,
      objectTitle: 'Action approval',
      destinationHref: approvalDestinationHref(row.id, 'approved'),
      parentObjectType: 'action_log',
      parentObjectId: row.id,
      action: 'approved',
      result: 'accepted',
      metadata: approvalOutcomeMetadata({
        approval_execution_mode: executionMode,
        actionLogId: row.id,
        status: 'approved',
        source: row.source,
        intentKey: String(asObject(row.intent_json).intent ?? ''),
        external_side_effect: executed,
        execution_status: result?.execution.status ?? `skipped_${executionMode}`,
        executed,
        modified_payload: Boolean(input.modifiedPayload),
      }),
    })

    return {
      action_log_id: row.id,
      execution_mode: executionMode,
      executed,
      execution_status: result ? result.execution.status : `skipped_${executionMode}`,
      trace_id: result?.trace_id ?? null,
      workflow_resume,
      agentic_resume,
      result,
    }
  }

  async rejectAction(input: {
    tenantId: string
    userId: string
    actionLogId: string
    expectedRevision?: string
    expectedSourceHash?: string
    comment?: string
  }): Promise<void> {
    const claimed = await this.claimApprovalChoice({
      tenantId: input.tenantId,
      userId: input.userId,
      actionLogId: input.actionLogId,
      choice: 'rejected',
      comment: input.comment,
      expectedRevision: input.expectedRevision,
      expectedSourceHash: input.expectedSourceHash,
    })
    const row = claimed.row as any
    await this.captureApprovalChoiceBestEffort({
      tenantId: input.tenantId,
      userId: input.userId,
      actionLogId: row.id,
      capture: claimed.capture,
      choice: 'denied',
      comment: input.comment,
    })
    await activityEventService.emitObjectLifecycleEventBestEffort({
      eventType: 'sara.permission.denied',
      tenantId: input.tenantId,
      workspaceId: input.tenantId,
      userId: input.userId,
      hatId: row.hat_id ?? null,
      actorType: 'human_user',
      objectType: 'permission_request',
      objectId: input.actionLogId,
      objectTitle: 'Action approval',
      destinationHref: approvalDestinationHref(input.actionLogId, 'rejected'),
      parentObjectType: 'action_log',
      parentObjectId: input.actionLogId,
      action: 'denied',
      result: 'rejected',
      metadata: approvalOutcomeMetadata({
        actionLogId: input.actionLogId,
        status: 'rejected',
        source: row.source,
        intentKey: String(asObject(row.intent_json).intent ?? ''),
        denial_reason: input.comment ? 'provided' : 'unknown',
      }),
    })
  }
}

export const actionApprovalService = new ActionApprovalService(
  undefined,
  decisionObservationService
)
