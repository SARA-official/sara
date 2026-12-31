import { normalizeLegacyToolName } from '@sara/contracts'
import { agentSessionScope, finishRuntimeWaitRun, lockRuntimeWaitRun, lockRuntimeWaitSession, lockRuntimeWaitStep, settleRuntimeWaitStep, yieldRuntimeWaitSession } from '../db/repositories/agentSession'
import { NotificationService } from '../services/NotificationService'
import { auditLogService } from '../services/logging/AuditLogService'
import { loadTaskHumanQuestionOwner } from '../services/TaskWaitRecipient'
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  createRuntimeEventFanoutErrorReporter,
  fanoutRuntimeEvent,
  persistRuntimeEventInTransaction,
  runtimeEventDedupId,
} from '../ai-employees/canonical/runtime/emitRuntimeEvent'
import { computeStepInputHash } from '../ai-employees/canonical/runtime/StepRecoveryService'
import { createRuntimeEventDualWriteFanout } from '../ai-employees/canonical/runtime/runtimeEventDualWrite'
import { runtimeEventDraftForWaitTransition } from '../ai-employees/canonical/runtime/WaitRequestRuntime'
import type {
  RuntimeEventDraft,
  RuntimeEventEnvelope,
} from '../ai-employees/canonical/runtime/runtimeEvents'
import {
  SESSION_WAKE_CAUSE_PAYLOAD_KEY,
  SESSION_WAKE_CAUSE_SCHEMA,
  supersedeFutureSessionTimerWakeCauses,
  taskDueWakeSourceFromPayload,
} from '../ai-employees/canonical/runtime/SessionWakeInbox'
import { WaitRequestService } from '../ai-employees/canonical/runtime/WaitRequestService'
import { assertAgentRuntimeDurabilityAvailable } from '../ai-employees/canonical/runtime/schemaReadiness'

export type ModelSelectedRuntimeWaitIntent =
  | {
      kind: 'human_question'
      question: string
      reasons: string[]
      recommendedNextStep: string | null
    }
  | {
      kind: 'dependency'
      reason: string
      dependencyTaskId?: string | null
      dependencySubtaskId?: string | null
      dependencySubprocessId?: string | null
    }
  | {
      kind: 'task_due_date'
      dueAt: string
      dueWakeCauseId: string
    }

export interface ModelSelectedRuntimeWaitCommand {
  tenantId: string
  agentId: string
  taskId: string
  expectedTaskUpdatedAt: string
  sessionId: string
  expectedSessionVersion: number
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  stepId: string
  toolCallId: string
  normalizedInput: Record<string, unknown>
  intent: ModelSelectedRuntimeWaitIntent
}

export interface CoreEngineRuntimeAuthorityIntent {
  type: 'runtime.wait.authorize'
  command: ModelSelectedRuntimeWaitCommand
}

export interface RuntimeWaitPolicyEvidence {
  decision: 'allow'
  policy_key: 'core.runtime.model_selected_task_wait.v1'
  authority: 'coreengine'
  wait_kind: ModelSelectedRuntimeWaitIntent['kind']
}

function authorizeRuntimeWaitPolicy(
  command: ModelSelectedRuntimeWaitCommand
): RuntimeWaitPolicyEvidence {
  if (!command.tenantId || !command.agentId || !command.taskId) {
    throw new Error('RUNTIME_WAIT_POLICY_SUBJECT_INVALID')
  }
  if (
    command.intent.kind !== 'human_question' &&
    command.intent.kind !== 'dependency' &&
    command.intent.kind !== 'task_due_date'
  ) {
    throw new Error('RUNTIME_WAIT_POLICY_INTENT_DENIED')
  }
  return {
    decision: 'allow',
    policy_key: 'core.runtime.model_selected_task_wait.v1',
    authority: 'coreengine',
    wait_kind: command.intent.kind,
  }
}

export interface ModelSelectedRuntimeWaitResult {
  actionLogId: string
  commentId: string | null
  askId: string | null
  waitId: string | null
  wakeCauseId: string | null
  resumesAt: string | null
  stepId: string
  stepSettled: true
  deduplicated: boolean
}

function canonicalJson(value: unknown): string {
  const visiting = new WeakSet<object>()
  const encode = (current: unknown): string => {
    if (current === undefined) throw new Error('RUNTIME_WAIT_COMMAND_NOT_JSON')
    if (current === null || typeof current === 'string' || typeof current === 'boolean') {
      return JSON.stringify(current)
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw new Error('RUNTIME_WAIT_COMMAND_NOT_JSON')
      return JSON.stringify(current)
    }
    if (typeof current !== 'object') throw new Error('RUNTIME_WAIT_COMMAND_NOT_JSON')
    if (visiting.has(current)) throw new Error('RUNTIME_WAIT_COMMAND_NOT_JSON')
    const isArray = Array.isArray(current)
    if (!isArray && Object.getPrototypeOf(current) !== Object.prototype) {
      throw new Error('RUNTIME_WAIT_COMMAND_NOT_JSON')
    }
    visiting.add(current)
    try {
      if (isArray) return `[${current.map((item) => encode(item)).join(',')}]`
      const record = current as Record<string, unknown>
      return `{${Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${encode(record[key])}`)
        .join(',')}}`
    } finally {
      visiting.delete(current)
    }
  }
  return encode(value)
}

function runtimeWaitCommandFingerprint(command: ModelSelectedRuntimeWaitCommand): string {
  return createHash('sha256').update(canonicalJson(command)).digest('hex')
}

export function modelSelectedRuntimeWaitIdempotencyKey(
  command: Pick<
    ModelSelectedRuntimeWaitCommand,
    | 'tenantId'
    | 'sessionId'
    | 'runId'
    | 'runLeaseGeneration'
    | 'stepId'
    | 'toolCallId'
    | 'normalizedInput'
    | 'intent'
  >
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        authority: 'coreengine.model_selected_runtime_wait.v1',
        tenant_id: command.tenantId,
        session_id: command.sessionId,
        run_id: command.runId,
        lease_generation: command.runLeaseGeneration,
        step_id: command.stepId,
        tool_call_id: command.toolCallId,
        kind: command.intent.kind,
        normalized_input: command.normalizedInput,
      })
    )
    .digest('hex')
}

function resultFromJournal(
  row: { id: string; result_json: unknown },
  expectedCommandFingerprint: string,
  expectedStepId: string
): ModelSelectedRuntimeWaitResult | null {
  const value = row.result_json as Record<string, unknown> | null
  const authority = value?.runtime_authority as Record<string, unknown> | undefined
  const isDueDateWait = authority?.wait_kind === 'task_due_date'
  if (
    !authority ||
    (isDueDateWait
      ? authority.comment_id !== null ||
        authority.wait_id !== null ||
        typeof authority.wake_cause_id !== 'string' ||
        typeof authority.resumes_at !== 'string'
      : typeof authority.comment_id !== 'string' || typeof authority.wait_id !== 'string') ||
    authority.command_fingerprint !== expectedCommandFingerprint ||
    authority.step_id !== expectedStepId ||
    authority.step_settled !== true
  ) {
    return null
  }
  return {
    actionLogId: row.id,
    commentId: typeof authority.comment_id === 'string' ? authority.comment_id : null,
    askId: typeof authority.ask_id === 'string' ? authority.ask_id : null,
    waitId: typeof authority.wait_id === 'string' ? authority.wait_id : null,
    wakeCauseId: typeof authority.wake_cause_id === 'string' ? authority.wake_cause_id : null,
    resumesAt: typeof authority.resumes_at === 'string' ? authority.resumes_at : null,
    stepId: expectedStepId,
    stepSettled: true,
    deduplicated: true,
  }
}

/**
 * Typed CoreEngine authority for a model-selected stop. No model/runtime adapter may reproduce
 * these writes: the visible comment, ask (when present), wait, parked run/session, action journal,
 * and authoritative P08 events commit together or not at all.
 */
async function executeAuthorizedRuntimeWaitAction(
  db: Kysely<Database>,
  command: ModelSelectedRuntimeWaitCommand
): Promise<ModelSelectedRuntimeWaitResult> {
  const policyEvidence = authorizeRuntimeWaitPolicy(command)
  const idempotencyKey = modelSelectedRuntimeWaitIdempotencyKey(command)
  const commandFingerprint = runtimeWaitCommandFingerprint(command)
  const newActionLogId = randomUUID()
  const committed = await db.transaction().execute(async (trx) => {
    // The owning session is the canonical serialization lock for this business mutation. The
    // idempotency recheck intentionally happens AFTER the lock: a concurrent identical call waits
    // for the first commit, then observes and replays its journal instead of applying stale fences.
    const session = await lockRuntimeWaitSession(agentSessionScope(command.tenantId, trx), { sessionId: command.sessionId })
    const existing = await trx
      .selectFrom('action_log')
      .select(['id', 'result_json'])
      .where('tenant_id', '=', command.tenantId)
      .where('source', '=', 'agent')
      .where('idempotency_key', '=', idempotencyKey)
      .executeTakeFirst()
    if (existing) {
      const replay = resultFromJournal(existing, commandFingerprint, command.stepId)
      if (!replay) throw new Error('RUNTIME_WAIT_IDEMPOTENCY_RESULT_INVALID')
      // The ordered events are already committed and remain reconnect-authoritative. Replaying
      // postcommit fanout would duplicate legacy activity rows because that adapter has no event-id
      // uniqueness fence; only the call that commits the business mutation owns best-effort fanout.
      return { result: replay, events: [] }
    }
    if (
      session.session_version !== command.expectedSessionVersion ||
      session.active_run_id !== command.runId ||
      session.agent_id !== command.agentId ||
      session.source_entity_type !== 'task' ||
      session.source_entity_id !== command.taskId
    ) {
      throw new Error('RUNTIME_WAIT_SESSION_FENCE_MISMATCH')
    }
    const run = await lockRuntimeWaitRun(agentSessionScope(command.tenantId, trx), { sessionId: command.sessionId, runId: command.runId })
    if (
      run.finished_at ||
      run.lease_owner !== command.runLeaseOwner ||
      Number(run.lease_generation) !== command.runLeaseGeneration ||
      !run.lease_expires_at ||
      run.lease_expires_at.getTime() <= Date.now()
    ) {
      throw new Error('RUNTIME_WAIT_RUN_LEASE_FENCE_MISMATCH')
    }
    const step = await lockRuntimeWaitStep(agentSessionScope(command.tenantId, trx), { runId: command.runId, stepId: command.stepId })
    const expectedToolKey =
      command.intent.kind === 'human_question'
        ? 'person_question_ask'
        : 'task_wait'
    if (
      step.tool_call_id !== command.toolCallId ||
      normalizeLegacyToolName(step.tool_key) !== expectedToolKey ||
      step.input_hash !== computeStepInputHash(command.normalizedInput) ||
      step.status !== 'running'
    ) {
      throw new Error('RUNTIME_WAIT_STEP_FENCE_MISMATCH')
    }
    if (
      command.intent.kind === 'dependency' &&
      !command.intent.dependencyTaskId &&
      !command.intent.dependencySubtaskId &&
      !command.intent.dependencySubprocessId
    ) {
      throw new Error('RUNTIME_WAIT_DEPENDENCY_TARGET_REQUIRED')
    }
    if (command.intent.kind === 'dependency' && command.intent.dependencySubprocessId) {
      const dependencySubprocessId = command.intent.dependencySubprocessId
      if (command.intent.dependencyTaskId || command.intent.dependencySubtaskId) {
        throw new Error('RUNTIME_WAIT_MULTIPLE_DEPENDENCY_TARGETS')
      }
      const dispatch = await runWithDatabaseTenantContext(
        {
          tenantId: command.tenantId,
          userId: null,
          tenantRole: 'worker',
          isPlatformAdmin: false,
        },
        () =>
          trx
            .selectFrom('agent_subprocess_dispatch')
            .select('id')
            .where('tenant_id', '=', command.tenantId)
            .where('id', '=', dependencySubprocessId)
            .where('owner_employee_id', '=', command.agentId)
            .where('parent_session_id', '=', command.sessionId)
            .where('parent_run_id', '=', command.runId)
            .executeTakeFirst()
      )
      if (!dispatch) throw new Error('RUNTIME_WAIT_SUBPROCESS_BINDING_INVALID')
    }
    const task = await trx
      .selectFrom('task')
      .select([
        'id',
        'hat_id',
        'updated_at',
        'due_date',
        'assigned_agent_id',
        'agent_loop_version',
        'status',
        'control_state',
        sql<string | null>`due_date::text`.as('due_date_token'),
        sql<string>`ai_assignment_version::text`.as('assignment_version'),
      ])
      .where('tenant_id', '=', command.tenantId)
      .where('id', '=', command.taskId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirstOrThrow()
    if (task.updated_at.toISOString() !== command.expectedTaskUpdatedAt) {
      throw new Error('RUNTIME_WAIT_TASK_OCC_MISMATCH')
    }

    if (command.intent.kind === 'task_due_date') {
      const normalizedInput = command.normalizedInput
      if (
        normalizedInput.wait_until !== 'task_due_date' ||
        normalizedInput.dependency_task_id != null ||
        normalizedInput.dependency_subtask_id != null ||
        normalizedInput.dependency_subprocess_id != null
      ) {
        throw new Error('RUNTIME_WAIT_TASK_DUE_MODE_INVALID')
      }
      if (
        task.assigned_agent_id !== command.agentId ||
        task.agent_loop_version !== session.agent_loop_version ||
        ['done', 'cancelled'].includes(task.status) ||
        task.control_state !== 'active'
      ) {
        throw new Error('RUNTIME_WAIT_TASK_DUE_TASK_NOT_RUNNABLE')
      }
      if (!task.due_date || !Number.isFinite(task.due_date.getTime())) {
        throw new Error('RUNTIME_WAIT_TASK_DUE_DATE_MISSING')
      }
      const dueAt = new Date(command.intent.dueAt)
      if (
        !Number.isFinite(dueAt.getTime()) ||
        dueAt.toISOString() !== command.intent.dueAt ||
        dueAt.getTime() <= Date.now() ||
        task.due_date.getTime() !== dueAt.getTime()
      ) {
        throw new Error('RUNTIME_WAIT_TASK_DUE_DATE_CHANGED')
      }
      const pendingDueWake = await trx
        .selectFrom('agent_session_pending_event')
        .select(['id', 'event_type', 'event_payload'])
        .where('tenant_id', '=', command.tenantId)
        .where('session_id', '=', command.sessionId)
        .where('id', '=', command.intent.dueWakeCauseId)
        .where('processed_at', 'is', null)
        .forUpdate()
        .executeTakeFirst()
      const payload = pendingDueWake?.event_payload as Record<string, unknown> | undefined
      const source = payload ? taskDueWakeSourceFromPayload(payload) : null
      if (
        !source ||
        source.taskId !== command.taskId ||
        source.dueDateToken !== task.due_date_token ||
        source.assignmentVersion !== task.assignment_version
      ) {
        throw new Error('RUNTIME_WAIT_TASK_DUE_WAKE_NOT_PENDING')
      }
      const { buildTaskDueWakeCauseId } = await import('../ai-employees/agentTrigger')
      const expectedCauseId = buildTaskDueWakeCauseId({
        tenantId: command.tenantId,
        taskId: command.taskId,
        sessionId: command.sessionId,
        dueDateToken: source.dueDateToken,
        assignmentVersion: source.assignmentVersion,
        mandateVersion: source.mandateVersion,
      })
      if (command.intent.dueWakeCauseId !== expectedCauseId) {
        throw new Error('RUNTIME_WAIT_TASK_DUE_WAKE_ID_MISMATCH')
      }
      const marker = payload?.[SESSION_WAKE_CAUSE_PAYLOAD_KEY] as
        | Record<string, unknown>
        | undefined
      if (
        !pendingDueWake ||
        pendingDueWake.event_type !== 'session.task_due_wake' ||
        payload?.task_id !== command.taskId ||
        payload?.due_date !== dueAt.toISOString() ||
        marker?.schema !== SESSION_WAKE_CAUSE_SCHEMA ||
        marker.cause_id !== expectedCauseId ||
        marker.tenant_id !== command.tenantId ||
        marker.session_id !== command.sessionId ||
        marker.reason !== 'task.due_date' ||
        marker.available_at !== dueAt.toISOString()
      ) {
        throw new Error('RUNTIME_WAIT_TASK_DUE_WAKE_NOT_PENDING')
      }
    }

    const now = new Date()
    // A const alias lets `if (!isTaskDueDateWait)` narrow the intent union below.
    const intent = command.intent
    const isTaskDueDateWait = intent.kind === 'task_due_date'
    // The exact due cause replaces older future generic rechecks. The inbox helper retains due
    // and actionable human/child causes, so their earliest availability can still preempt dueAt.
    const dueTimerSupersession = isTaskDueDateWait
      ? await supersedeFutureSessionTimerWakeCauses({
          db: trx,
          tenantId: command.tenantId,
          sessionId: command.sessionId,
          supersedingRunId: command.runId,
          supersededAt: now,
          supersessionReason: 'task_due_date_wait',
        })
      : null
    let commentId: string | null = null
    if (!isTaskDueDateWait) {
      commentId = randomUUID()
      const body =
        intent.kind === 'human_question'
          ? [
              intent.question.trim(),
              intent.reasons.length
                ? `Gründe:\n${intent.reasons.map((reason) => `- ${reason}`).join('\n')}`
                : null,
              intent.recommendedNextStep
                ? `Nächster Schritt: ${intent.recommendedNextStep.trim()}`
                : null,
            ]
              .filter((part): part is string => Boolean(part))
              .join('\n\n')
          : [
              intent.reason.trim() || 'Waiting for dependency.',
              intent.dependencyTaskId ? `Dependency task: ${intent.dependencyTaskId}` : null,
              intent.dependencySubtaskId
                ? `Dependency subtask: ${intent.dependencySubtaskId}`
                : null,
              intent.dependencySubprocessId
                ? `Dependency subprocess: ${intent.dependencySubprocessId}`
                : null,
            ]
              .filter((part): part is string => Boolean(part))
              .join('\n')
      await trx
        .insertInto('task_comment')
        .values({
          id: commentId,
          task_id: command.taskId,
          tenant_id: command.tenantId,
          parent_comment_id: null,
          body,
          author_user_profile_id: null,
          author_agent_id: command.agentId,
          created_at: now,
          updated_at: now,
          deleted_at: null,
        })
        .execute()
      const touched = await trx
        .updateTable('task')
        .set({ updated_at: now })
        .where('tenant_id', '=', command.tenantId)
        .where('id', '=', command.taskId)
        // The Task row is still locked from the read above. Repeating that fence with a JS Date
        // would truncate PostgreSQL's microseconds and can reject the unchanged locked row.
        .returning('id')
        .executeTakeFirst()
      if (!touched) throw new Error('RUNTIME_WAIT_TASK_OCC_MISMATCH')
      await auditLogService.logPrincipalMailProvenance(trx, {
        tenantId: command.tenantId, tableName: 'task', recordPk: command.taskId,
      })
    }

    let askId: string | null = null
    if (command.intent.kind === 'human_question') {
      const recipient = await loadTaskHumanQuestionOwner(trx, command.tenantId, command.taskId)
      if (!commentId) throw new Error('RUNTIME_WAIT_HUMAN_QUESTION_COMMENT_MISSING')
      askId = randomUUID()
      await trx
        .insertInto('agent_session_ask')
        .values({
          id: askId,
          session_id: command.sessionId,
          tenant_id: command.tenantId,
          tool_call_id: command.toolCallId,
          resume_token: randomUUID(),
          resume_payload: {
            task_id: command.taskId,
            question: command.intent.question,
            recipient_user_profile_id: recipient?.userProfileId ?? null,
            originating_comment_id: commentId,
            reasons: command.intent.reasons,
            recommended_next_step: command.intent.recommendedNextStep,
          },
          surface_type: 'task_comment',
          surface_ref: { task_id: command.taskId, comment_id: commentId },
          status: 'open',
          created_at: now,
          resolved_at: null,
        })
        .execute()
    }

    type OpenedWait = Extract<
      Awaited<ReturnType<WaitRequestService['openWait']>>,
      { outcome: 'opened' }
    >['wait']
    let openedWait: OpenedWait | null = null
    if (command.intent.kind !== 'task_due_date') {
      const waitService = new WaitRequestService(trx)
      const opened = await waitService.openWait({
        kind: command.intent.kind,
        refs: {
          tenantId: command.tenantId,
          sessionId: command.sessionId,
          runId: command.runId,
          stepId: command.stepId,
          callId: command.toolCallId,
        },
        payload:
          command.intent.kind === 'human_question'
            ? { ask_id: askId }
            : {
                dependency_task_id: command.intent.dependencyTaskId ?? null,
                dependency_subtask_id: command.intent.dependencySubtaskId ?? null,
                dependency_subprocess_id: command.intent.dependencySubprocessId ?? null,
                reason: command.intent.reason,
              },
        expectedSessionVersion: command.expectedSessionVersion,
      })
      if (opened.outcome !== 'opened') throw new Error(`RUNTIME_WAIT_OPEN_${opened.outcome}`)
      openedWait = opened.wait
    }

    if (askId) {
      await new NotificationService(trx).notifyTaskQuestion({
        tenantId: command.tenantId,
        askId,
      })
    }

    const decisionState =
      command.intent.kind === 'human_question'
        ? 'waiting_for_human'
        : command.intent.kind === 'task_due_date'
          ? 'needs_follow_up'
          : 'waiting_for_ai'
    const stopReason =
      command.intent.kind === 'human_question'
        ? 'ask_human'
        : command.intent.kind === 'task_due_date'
          ? 'wait_until_task_due'
          : 'wait_for_dependency'
    const waitEventDraft = openedWait
      ? runtimeEventDraftForWaitTransition(openedWait, 'wait.opened')
      : null
    const sessionEventDraft = {
      event_id: runtimeEventDedupId(
        'session',
        command.sessionId,
        'waiting',
        openedWait?.requestId ?? command.runId
      ),
      tenant_id: command.tenantId,
      session_id: command.sessionId,
      run_id: command.runId,
      step_id: command.stepId,
      type: 'session.waiting' as const,
      payload_json: {
        status_key: command.intent.kind === 'human_question' ? 'needs_input' : 'paused',
        state: decisionState,
        reason: { message_key: `runtime.wait.${command.intent.kind}`, params: {} },
        ...(openedWait
          ? { wait_ref: { ref_kind: 'session_wait' as const, ref_id: openedWait.requestId } }
          : {}),
      },
    } satisfies RuntimeEventDraft<'session.waiting'>
    const dueWait = command.intent.kind === 'task_due_date' ? command.intent : null
    const actionLogId = newActionLogId
    const resultJson = {
      runtime_authority: {
        comment_id: commentId,
        ask_id: askId,
        wait_id: openedWait?.requestId ?? null,
        wait_kind: command.intent.kind,
        wake_cause_id: dueWait?.dueWakeCauseId ?? null,
        resumes_at: dueWait?.dueAt ?? null,
        step_id: command.stepId,
        step_settled: true,
        command_fingerprint: commandFingerprint,
        event_ids: [
          ...(waitEventDraft ? [waitEventDraft.event_id] : []),
          sessionEventDraft.event_id,
        ],
      },
    }
    await trx
      .insertInto('action_log')
      .values({
        id: actionLogId,
        tenant_id: command.tenantId,
        hat_id: task.hat_id,
        agent_id: command.agentId,
        agent_loop_version: session.agent_loop_version,
        trace_id: randomUUID(),
        source: 'agent',
        actor_type: 'agent',
        actor_id: command.agentId,
        injection_hash: null,
        tool_schema_hash: null,
        idempotency_key: idempotencyKey,
        intent_json: {
          intent:
            command.intent.kind === 'task_due_date'
              ? 'agent_runtime.wait_until_due'
              : 'agent_runtime.wait.open',
          payload: {
            session_id: command.sessionId,
            run_id: command.runId,
            step_id: command.stepId,
            tool_call_id: command.toolCallId,
            wait_kind: command.intent.kind,
          },
        },
        plan_json: {
          action:
            command.intent.kind === 'task_due_date'
              ? 'runtime.wait_until_due'
              : 'runtime.wait.open',
          policy_evidence: policyEvidence,
        },
        result_json: resultJson,
        status: 'success',
        approval_state: 'none',
        approved_by: null,
        approved_at: null,
        approval_comment: null,
        error: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
    // The authority-owned successful step closes before the run becomes terminal. This is part of
    // the same transaction, so the loop must consume the explicit stepSettled signal and never
    // issue a second post-finish settlement.
    const stepWriteAt = new Date()
    const correlatedStep = await settleRuntimeWaitStep(agentSessionScope(command.tenantId, trx), { runId: command.runId, stepId: command.stepId, toolCallId: command.toolCallId, leaseOwner: command.runLeaseOwner, leaseGeneration: command.runLeaseGeneration, writeAt: stepWriteAt, patch: {
        result_json: resultJson,
        result_status: 'success',
        action_log_id: actionLogId,
        error_json: null,
        status: 'completed',
        completed_at: now,
        core_engine_idempotency_key: idempotencyKey,
      } })
    if (!correlatedStep) throw new Error('RUNTIME_WAIT_STEP_FENCE_MISMATCH')
    const terminalWriteAt = new Date()
    const runUpdate = await finishRuntimeWaitRun(agentSessionScope(command.tenantId, trx), { runId: command.runId, leaseOwner: command.runLeaseOwner, leaseGeneration: command.runLeaseGeneration, writeAt: terminalWriteAt, patch: {
        decision_state_after: decisionState,
        stop_reason: stopReason,
        finished_at: now,
        updated_at: now,
      } })
    if (!runUpdate) throw new Error('RUNTIME_WAIT_RUN_FENCE_MISMATCH')
    const sessionUpdate = await yieldRuntimeWaitSession(agentSessionScope(command.tenantId, trx), { sessionId: command.sessionId, runId: command.runId, sessionVersion: command.expectedSessionVersion, patch: {
        status: 'yielding',
        decision_state: decisionState,
        awaiting_input: command.intent.kind === 'human_question',
        next_recheck_at: dueWait
          ? (dueTimerSupersession?.earliestRemainingCauseAt ?? new Date(dueWait.dueAt))
          : null,
        last_forced_yield_reason: stopReason,
        lock_status: 'yielding',
        updated_at: now,
      } })
    if (!sessionUpdate) throw new Error('RUNTIME_WAIT_SESSION_FENCE_MISMATCH')

    const events: RuntimeEventEnvelope[] = []
    if (waitEventDraft) {
      events.push((await persistRuntimeEventInTransaction(trx, waitEventDraft)).event)
    }
    events.push((await persistRuntimeEventInTransaction(trx, sessionEventDraft)).event)
    const result: ModelSelectedRuntimeWaitResult = {
      actionLogId,
      commentId,
      askId,
      waitId: openedWait?.requestId ?? null,
      wakeCauseId: dueWait?.dueWakeCauseId ?? null,
      resumesAt: dueWait?.dueAt ?? null,
      stepId: command.stepId,
      stepSettled: true,
      deduplicated: false,
    }
    return {
      result,
      events,
    }
  })

  const fanout = createRuntimeEventDualWriteFanout(db, { taskId: command.taskId })
  for (const event of committed.events) {
    await fanoutRuntimeEvent(event, {
      fanout,
      onFanoutError: createRuntimeEventFanoutErrorReporter('coreengine_runtime_wait'),
    })
  }
  return committed.result
}

/**
 * Canonical transaction-aware CoreEngine coordination executor. This is an explicit intent→policy
 * →action boundary, not a second runtime service: it is the sole authority for model-selected
 * task-session stops whose journal must share the domain transaction.
 */
export class CoreEngineRuntimeAuthority {
  /**
   * Fail closed before authorizing a durable runtime wait.
   *
   * `executeAuthorizedRuntimeWaitAction` reads and writes `agent_session_run.lease_*`,
   * `agent_session_step.input_hash` / `status` / `core_engine_idempotency_key`, and opens an
   * `agent_session_wait` row — none of which is applied in any environment. This fence is the
   * relocated half of the durability gate that used to sit on `canonicalAgentLoopStrategy.execute`
   * and blocked every AI-employee turn. The tools that reach this authority
   * (`person_question_ask`, `task_wait`) are model-selected, so nothing is
   * fenced here unless the model actually asks for a durable wait.
   */
  async execute(
    db: Kysely<Database>,
    intent: CoreEngineRuntimeAuthorityIntent
  ): Promise<ModelSelectedRuntimeWaitResult> {
    if (intent.type !== 'runtime.wait.authorize') {
      throw new Error('COREENGINE_RUNTIME_AUTHORITY_INTENT_UNSUPPORTED')
    }
    await assertAgentRuntimeDurabilityAvailable({
      db,
      path: 'CoreEngineRuntimeAuthority.runtime.wait.authorize',
    })
    return executeAuthorizedRuntimeWaitAction(db, intent.command)
  }
}

export const coreEngineRuntimeAuthority = new CoreEngineRuntimeAuthority()
