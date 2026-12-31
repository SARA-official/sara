import { delegationReceipt, type DelegationReceipt } from '../../../../coordination/delegation/handover'
import { protectCredentialsInWorkspaceText } from './credentialReference'
import { agentSessionScope, getTaskDraftDeliverySession, listTaskDraftDeliveryReceiptsPage } from '../../../../db/repositories/agentSession'
import { principalMailRefusal } from './principalMailExposure'
import { writeDisplayNames } from '../../../../coreengine/presenter/confirmedWriteDisplay'
import { mailComposePreviewSchema } from '../../sources/mail-compose/settings'
import { assertWorkMayChange } from '../../../../services/work/ownerDecides'
import type { RequestActorContext } from '../../../../services/logging/types'
import { auditLogService } from '../../../../services/logging/AuditLogService'
import { DEFAULT_TIME_ZONE, isValidTimeZone } from '@sara/contracts'
import { dayStartInstant } from '../../../../services/contacts/attention/rules/workingDays'
import { coreEngine } from '../../../../coreengine/coreEngine'
import {
  computeCanonicalCoreEngineIdempotencyKey,
  crypto,
  sql,
  executionError,
  validationError,
  occError,
  ensureTaskVersion,
  verifyUserProfileBelongsToTenant,
  verifyAgentBelongsToTenant,
  verifySubtaskOwnership,
  verifyResultOwnership,
  insertCommentWithMentions,
  actingUserRefusalError,
  isSameWorkspaceUser,
  loadTaskPrincipalUserProfileId,
  type CanonicalAgentExecutorContext,
  type CanonicalAgentExecutorInput,
} from './shared'
import { coreEngineRuntimeAuthority } from '../../../../coreengine/runtimeAuthority'
import { contentHash, recordContentProof } from './agentContentProof'
import {
  DelegatedTaskResultSchemaError,
  deliverFinalDelegatedTaskResultInTransaction,
} from '../../../../coordination/delegation/resultDelivery'
import {
  authorizeAndBindDelegatedRootTaskResultInTransaction,
  authorizeDelegatedRootTaskCompletionInTransaction,
  authorizeDelegatedRootTaskReportInTransaction,
  DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY,
  type DelegatedRootChildResultBinding,
  type DelegatedRootResultBindingMetadata,
  type DelegatedRootResultRuntime,
  type DelegatedRootSubprocessResultBinding,
} from '../../../../coordination/delegation/reporting'
import { normalizeTaskAskHumanRecommendedNextStep } from '../taskAskHumanRecommendation'
import { coreEngineDelegationAuthority } from '../../../../coreengine/delegationAuthority'
import {
  EMPLOYEE_DELEGATION_INTENT,
  type DelegateWorkRequest,
} from '../../../../coordination/delegation'
import { normalizeLegacyToolName } from '../legacy-tool-names'
import {
  formatStructuredError,
  notFoundError,
  policyDeniedError,
  workGateRequiredCorrectionError,
  type WorkGateCorrectionSafeDetails,
} from './errors'
import type { CoreEngineWorkGateIntent } from '../../../../coreengine/workGatesAuthority'
import type { WorkGateRef } from '../../../../coordination/work-gates'

interface DelegationRuntimeExtension {
  subprocessId?: string | null
}

type TaskStatusMoveWorkGateApplicability =
  | { status: 'not_applicable' }
  | { status: 'applicable'; delegation: Record<string, unknown> }
  | { status: 'invalid'; reason: 'ambiguous_target' | 'malformed_binding' }

function classifyTaskStatusMoveWorkGateApplicability(
  taskIds: readonly string[],
  rows: readonly Record<string, unknown>[]
): TaskStatusMoveWorkGateApplicability {
  if (rows.length === 0) return { status: 'not_applicable' }
  if (taskIds.length !== 1 || rows.length !== 1) {
    return { status: 'invalid', reason: 'ambiguous_target' }
  }
  const [delegation] = rows
  if (
    delegation?.delegated_work_type !== 'task' ||
    delegation.delegated_work_id !== taskIds[0] ||
    delegation.parent_work_type !== 'task' ||
    typeof delegation.parent_work_id !== 'string' ||
    delegation.parent_work_id.length === 0
  ) {
    return { status: 'invalid', reason: 'malformed_binding' }
  }
  return { status: 'applicable', delegation }
}

type TaskDelegateEmployeePayload = Omit<
  DelegateWorkRequest,
  'work_kind' | 'mandate_scopes' | 'allowed_tools' | 'data_scopes' | 'write_scopes'
> &
  Partial<
    Pick<DelegateWorkRequest, 'mandate_scopes' | 'allowed_tools' | 'data_scopes' | 'write_scopes'>
  >

async function authorizeDelegatedRootTaskReport(input: {
  trx: any
  executor: CanonicalAgentExecutorInput
  taskId: string
}): Promise<void> {
  const runtime = input.executor.runtime as
    | (NonNullable<CanonicalAgentExecutorInput['runtime']> & DelegationRuntimeExtension)
    | undefined
  await authorizeDelegatedRootTaskReportInTransaction({
    db: input.trx,
    tenantId: input.executor.tenantId,
    taskId: input.taskId,
    actorEmployeeId: input.executor.agentId,
    subprocessId: runtime?.subprocessId ?? null,
  })
}

async function authorizeAndBindDelegatedRootTaskResult(input: {
  trx: any
  executor: CanonicalAgentExecutorInput
  taskId: string
  childResultBindings: readonly DelegatedRootChildResultBinding[] | undefined
  subprocessResultBindings: readonly DelegatedRootSubprocessResultBinding[] | undefined
}): Promise<DelegatedRootResultBindingMetadata | null> {
  const runtime = input.executor.runtime as
    | (NonNullable<CanonicalAgentExecutorInput['runtime']> & DelegationRuntimeExtension)
    | undefined
  return authorizeAndBindDelegatedRootTaskResultInTransaction({
    db: input.trx,
    tenantId: input.executor.tenantId,
    taskId: input.taskId,
    actorEmployeeId: input.executor.agentId,
    subprocessId: runtime?.subprocessId ?? null,
    runtime: runtime as DelegatedRootResultRuntime | undefined,
    childResultBindings: input.childResultBindings,
    subprocessResultBindings: input.subprocessResultBindings,
  })
}

async function authorizeDelegatedRootTaskCompletion(input: {
  trx: any
  executor: CanonicalAgentExecutorInput
  taskId: string
}): Promise<void> {
  const runtime = input.executor.runtime as
    | (NonNullable<CanonicalAgentExecutorInput['runtime']> & DelegationRuntimeExtension)
    | undefined
  await authorizeDelegatedRootTaskCompletionInTransaction({
    db: input.trx,
    tenantId: input.executor.tenantId,
    taskId: input.taskId,
    actorEmployeeId: input.executor.agentId,
    subprocessId: runtime?.subprocessId ?? null,
    runtime: runtime as DelegatedRootResultRuntime | undefined,
  })
}

function assertClientMetadataHasNoDelegatedBindingClaim(value: unknown): void {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY)
  ) {
    throw new Error(
      validationError(
        `metadata_json cannot set the server-owned ${DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY} field.`
      )
    )
  }
}

function removeDelegatedBindingMetadata(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const metadata = { ...(value as Record<string, unknown>) }
  delete metadata[DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]
  delete metadata.delegation_handover
  return metadata
}

function taskResultMetadataForWrite(
  clientMetadata: unknown,
  binding: DelegatedRootResultBindingMetadata | null,
  receipt?: DelegationReceipt
): unknown {
  const clean = removeDelegatedBindingMetadata(clientMetadata)
  if (!binding && !receipt) return clean
  const metadata =
    clean && typeof clean === 'object' && !Array.isArray(clean)
      ? { ...(clean as Record<string, unknown>) }
      : {}
  if (binding) metadata[DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY] = binding
  if (receipt) metadata.delegation_handover = receipt
  return metadata
}

function requireExactEmployeeDelegationRuntime(input: CanonicalAgentExecutorInput) {
  const runtime = input.runtime as CanonicalAgentExecutorInput['runtime'] &
    DelegationRuntimeExtension
  if (
    !runtime?.sessionId ||
    !runtime.runId ||
    !runtime.stepId ||
    !runtime.toolCallId ||
    typeof runtime.expectedSessionVersion !== 'number' ||
    !runtime.runLeaseOwner ||
    typeof runtime.runLeaseGeneration !== 'number' ||
    !runtime.activeHatId
  ) {
    throw new Error(
      executionError(
        'task_delegate_employee requires the exact server-owned employee, hat, session, run lease, step, and tool-call fence.',
        { tool_name: 'task_delegate_employee' },
        undefined,
        { runtimeRetryable: false, plannerRetryable: false }
      )
    )
  }
  return runtime as typeof runtime & {
    stepId: string
    toolCallId: string
    expectedSessionVersion: number
    runLeaseOwner: string
    runLeaseGeneration: number
    activeHatId: string
  }
}

/**
 * Behavior B8 (ported from the retired native task decision loop).
 *
 * The native loop raised `MISSING_ENTITY` when a comment-producing tool completed without a
 * resolvable comment. The canonical comment tools must fail just as hard: a task comment that is
 * reported as written but has no row breaks the human-visible trail, and for
 * `person_question_ask` it also breaks the ask/resume round trip, which would otherwise
 * strand the session in `waiting_for_human` forever.
 */
export function assertTaskCommentCreated(toolName: string, commentId: unknown): string {
  if (typeof commentId !== 'string' || commentId.trim() === '') {
    throw new Error(
      executionError(
        `MISSING_ENTITY: ${toolName} completed but no task comment could be resolved.`,
        { tool_name: toolName },
        undefined,
        { plannerRetryable: false }
      )
    )
  }
  return commentId
}

/**
 * Behavior B9 (ported from the retired native task decision loop).
 *
 * Model-selected Ask/Wait mutations have one authority: the typed CoreEngine action. It atomically
 * owns the task comment, ask, wait, parked session/run, action journal, and authoritative runtime
 * events. The canonical executor must therefore carry the exact fenced runtime identity into that
 * action; it may not fall back to a direct service write. Human replies continue to resolve against
 * `surface_ref.comment_id` through the canonical reply seam.
 */
function requireRuntimeWaitAuthority(input: CanonicalAgentExecutorInput) {
  const runtime = input.runtime
  if (
    !runtime?.sessionId ||
    !runtime.runId ||
    !runtime.stepId ||
    !runtime.toolCallId ||
    typeof runtime.expectedSessionVersion !== 'number' ||
    !runtime.runLeaseOwner ||
    typeof runtime.runLeaseGeneration !== 'number'
  ) {
    throw new Error(
      executionError(
        `${input.toolName} requires exact session, run, step, tool-call, and session-version authority.`,
        { tool_name: input.toolName },
        undefined,
        { plannerRetryable: false }
      )
    )
  }
  return runtime as typeof runtime & {
    stepId: string
    toolCallId: string
    expectedSessionVersion: number
    runLeaseOwner: string
    runLeaseGeneration: number
  }
}

function isRuntimeWaitInputRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requireRuntimeWaitInput(input: CanonicalAgentExecutorInput): Record<string, unknown> {
  if (!isRuntimeWaitInputRecord(input.payload)) {
    throw new Error(
      executionError(
        `${input.toolName} requires an exact object payload for runtime wait authority.`,
        { tool_name: input.toolName },
        undefined,
        { plannerRetryable: false }
      )
    )
  }
  // Return the original executor payload object: it is the same value hashed by the write-ahead
  // step and must retain server-enriched fields excluded from parsed business intent.
  return input.payload
}

/** The employee who writes here and the person he does it for, as the services know them. */
function employeeActor(input: CanonicalAgentExecutorInput): RequestActorContext {
  return {
    traceId: crypto.randomUUID(),
    source: 'canonical-agent',
    actorType: 'ai_employee',
    actorId: input.agentId,
    principalUserId: input.userId ?? null,
    tenantId: input.tenantId,
  }
}

function taskResultRuntimeIdentity(input: CanonicalAgentExecutorInput) {
  const runtime = input.runtime
  return runtime
    ? {
        agent_session_id: runtime.sessionId,
        agent_session_run_id: runtime.runId,
        agent_session_step_id: runtime.stepId ?? null,
      }
    : {
        agent_session_id: null,
        agent_session_run_id: null,
        agent_session_step_id: null,
      }
}

async function ensureTaskDueDateWakeForQuietWait(
  db: CanonicalAgentExecutorContext['db'],
  input: CanonicalAgentExecutorInput,
  taskId: string
): Promise<{ causeId: string; dueAt: string }> {
  // Load lazily: agentTrigger owns this canonical writer but imports the loop that loads this
  // executor. The wait tool is invoked only after module initialization, so dynamic import avoids
  // a startup cycle without creating a second due-wake implementation.
  const { ensureTaskDueDateWakeForTask } = await import('../../../agentTrigger')
  const scheduled = await ensureTaskDueDateWakeForTask({
    db,
    tenantId: input.tenantId,
    taskId,
  })
  if (scheduled.outcome === 'skipped' || scheduled.outcome === 'already_consumed') {
    throw new Error(
      `RUNTIME_WAIT_TASK_DUE_WAKE_NOT_READY${scheduled.outcome === 'skipped' ? `:${scheduled.reason}` : ''}`
    )
  }
  return { causeId: scheduled.causeId, dueAt: scheduled.dueAt.toISOString() }
}

async function touchTaskVersion(params: {
  trx: any
  tenantId: string
  taskId: string
  previousUpdatedAt: Date
  previousUpdatedAtToken: string
  expectedUpdatedAt?: string | null
}): Promise<void> {
  const updated = await params.trx
    .updateTable('task')
    .set({ updated_at: new Date() })
    .where('id', '=', params.taskId)
    .where('tenant_id', '=', params.tenantId)
    .where(sql<string>`updated_at::text`, '=', params.previousUpdatedAtToken)
    .returning(['id'])
    .executeTakeFirst()

  if (!updated) {
    throw new Error(
      occError(
        `Task changed during generation. expected=${params.expectedUpdatedAt ?? params.previousUpdatedAt.toISOString()} current=unknown`
      )
    )
  }
  await auditLogService.logPrincipalMailProvenance(params.trx, {
    tenantId: params.tenantId, tableName: 'task', recordPk: params.taskId,
  })
}

type TaskArtifactCompletionCandidate = { result_type: string; content_json: unknown }

function mapTaskArtifactCompletionError(error: unknown): Error | null {
  if (!error || typeof error !== 'object' || !('code' in error)) return null
  const code = (error as { code?: unknown }).code
  if (code === 'TASK_ARTIFACT_NOT_READY') {
    const message =
      error instanceof Error ? error.message : 'Required artifact outputs are not ready.'
    return new Error(
      executionError(message, { task_artifact_readiness_code: code }, undefined, {
        runtimeRetryable: false,
        plannerRetryable: true,
      })
    )
  }
  if (code === 'REFERENCE_NOT_ACCESSIBLE') {
    return new Error(
      policyDeniedError('Task artifact reference is unavailable under the current owner context.')
    )
  }
  if (code === 'OWNER_CONTEXT_REQUIRED') {
    return new Error(
      policyDeniedError('Task artifact owner context is required to finalize this reference.')
    )
  }
  return null
}

async function assertTaskArtifactResultReady(
  trx: any,
  candidate: TaskArtifactCompletionCandidate,
  input: CanonicalAgentExecutorInput
): Promise<void> {
  if (candidate.result_type !== 'artifact_ref') return
  // Keep TaskService out of module collection: shared canonical tool surfaces may also load it.
  const { taskService } = await import('../../../../services/TaskService')
  try {
    await taskService.assertArtifactResultReadyForCompletion(trx, candidate, {
      tenantId: input.tenantId,
      ownerUserId: input.userId ?? null,
      agentId: input.agentId,
    })
  } catch (error) {
    const mapped = mapTaskArtifactCompletionError(error)
    if (mapped) throw mapped
    throw error
  }
}

function findCoreEngineTaskResult<T extends { task?: unknown }>(
  result: { data?: unknown },
  type: 'task.create.result' | 'tasks.update.result'
): T | undefined {
  return (Array.isArray(result.data) ? result.data : []).find(
    (item: any) => item && typeof item === 'object' && item.type === type
  ) as T | undefined
}

async function deliverFinalTaskResultToParent(
  input: Parameters<typeof deliverFinalDelegatedTaskResultInTransaction>[0]
) {
  try {
    return await deliverFinalDelegatedTaskResultInTransaction(input)
  } catch (error) {
    if (error instanceof DelegatedTaskResultSchemaError) {
      throw new Error(validationError(error.message, { issue_refs: error.issueRefs }))
    }
    throw error
  }
}

function extractTaskId(task: unknown): string | null {
  if (!task || typeof task !== 'object') return null
  const id = (task as { id?: unknown }).id
  return typeof id === 'string' && id.trim() ? id : null
}

function coreEngineErrorMessage(result: { errors?: unknown[] }): string {
  const firstError = Array.isArray(result.errors) ? result.errors[0] : null
  if (firstError && typeof firstError === 'object') {
    const code = (firstError as { code?: unknown }).code
    const message = (firstError as { message?: unknown }).message
    if (typeof message === 'string' && message.trim()) {
      return typeof code === 'string' && code.trim() ? `${code}: ${message}` : message
    }
  }
  return 'Unknown error'
}

function didCoreEngineFail(result: {
  status?: unknown
  execution?: { status?: unknown }
  errors?: unknown[]
}): boolean {
  return (
    result.status === 'error' ||
    result.execution?.status === 'error' ||
    (Array.isArray(result.errors) && result.errors.length > 0)
  )
}

function compactUndefinedAndNull<T extends Record<string, unknown>>(payload: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(payload).filter(([, value]) => value !== undefined && value !== null)
  ) as Partial<T>
}

type TaskCreateStatus = 'backlog' | 'todo' | 'in_progress' | 'review' | 'done' | 'cancelled'

function taskCreatePostconditionError(params: {
  message: string
  tenantId: string
  taskId: string
  parentTaskId?: string | null
  requestedAssignedAgentId: string | null
  requestedBoardId?: string | null
  requestedStatus?: TaskCreateStatus | null
  failedPhase: string
}) {
  return executionError(
    params.message,
    {
      tenant_id: params.tenantId,
      parent_task_id: params.parentTaskId ?? null,
      task_id: params.taskId,
      requested_assigned_agent_id: params.requestedAssignedAgentId,
      requested_board_id: params.requestedBoardId ?? null,
      requested_status: params.requestedStatus ?? null,
      failed_phase: params.failedPhase,
    },
    undefined,
    {
      runtimeRetryable: false,
      plannerRetryable: false,
    }
  )
}

async function loadPersistedTaskForCreateVerification(
  db: CanonicalAgentExecutorContext['db'],
  tenantId: string,
  taskId: string
): Promise<{
  id: string
  assigned_agent_id: string | null
  assignee_user_profile_id: string | null
  status: string
  board_id: string | null
} | null> {
  return (await db
    .selectFrom('task')
    .select(['id', 'assigned_agent_id', 'assignee_user_profile_id', 'status', 'board_id'])
    .where('id', '=', taskId)
    .where('tenant_id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()) as {
    id: string
    assigned_agent_id: string | null
    assignee_user_profile_id: string | null
    status: string
    board_id: string | null
  } | null
}

/**
 * `task_create` treats a parent's human creator, or its assignee when it has no creator, as the
 * ownership boundary for choosing `parent_task_id`. The id is model-selected, so without this
 * check a run could hang a task under any colleague's task and cross that ownership boundary.
 * This rule is deliberately broader than task run principal resolution, which never acts for an
 * assignee or inherited parent owner.
 *
 * A parent is accepted only when it has no principal, or its principal is the user this run acts
 * for. A run that acts for no user may not pick up one this way.
 */
async function taskCreateParentPrincipalRefusal(
  ctx: CanonicalAgentExecutorContext,
  parentTaskId: string | null | undefined
): Promise<string | null> {
  if (!parentTaskId) return null
  const { input, db } = ctx
  const parentPrincipal = await loadTaskPrincipalUserProfileId(db, input.tenantId, parentTaskId)
  if (!parentPrincipal) return null
  if (await isSameWorkspaceUser(db, input.tenantId, parentPrincipal, input.userId)) return null
  return actingUserRefusalError(
    input.userId
      ? 'The parent task belongs to another workspace user, so creating a child under it would cross the parent-task ownership boundary. Create it without parent_task_id, or under a task owned by the user this work is for.'
      : 'This run acts for no workspace user, and the parent task belongs to one, so creating a child under it would cross the parent-task ownership boundary. Create it without parent_task_id.',
    {
      reason: input.userId
        ? 'parent_task_principal_is_another_user'
        : 'parent_task_principal_without_acting_user',
      parent_task_id: parentTaskId,
    }
  )
}

export async function executeCanonicalAgentTaskTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, db, parsed } = ctx

  const handover = input.runtime?.delegationHandover
  const resultHandover = (taskId: string) => handover?.delegated_task_id === taskId ? handover : undefined

  switch (input.toolName) {
    case 'task_delegate_employee': {
      const runtime = requireExactEmployeeDelegationRuntime(input)
      const payload = parsed.data as TaskDelegateEmployeePayload
      const request: DelegateWorkRequest = {
        ...payload,
        work_kind: 'accountable_task',
        mandate_scopes: payload.mandate_scopes ?? [],
        data_scopes: payload.data_scopes ?? [],
        write_scopes: payload.write_scopes ?? [],
      }
      const result = await coreEngineDelegationAuthority.execute({
        type: EMPLOYEE_DELEGATION_INTENT,
        command: {
          tenantId: input.tenantId,
          actorEmployeeId: input.agentId,
          activeHatId: runtime.activeHatId,
          sessionId: runtime.sessionId,
          expectedSessionVersion: runtime.expectedSessionVersion,
          runId: runtime.runId,
          runLeaseOwner: runtime.runLeaseOwner,
          runLeaseGeneration: runtime.runLeaseGeneration,
          stepId: runtime.stepId,
          toolCallId: runtime.toolCallId,
          subprocessId: runtime.subprocessId ?? null,
          request,
        },
      })
      if (result.status === 'rejected') {
        if (result.permittedAuthorityIntersection) {
          const permitted = result.permittedAuthorityIntersection
          const deniedTools = new Set(
            request.denied_tools.map((tool) => normalizeLegacyToolName(String(tool)))
          )
          const canCreateStructuredResult =
            permitted.allowed_tools.includes('task_result_create') &&
            !deniedTools.has('task_result_create')
          const recovery = canCreateStructuredResult
            ? {
                strategy: 'retry_with_minimal_authority',
                tool_name: 'task_delegate_employee',
                example: {
                  target_employee_id: request.target_employee_id,
                  title: request.title,
                  objective: request.objective,
                  handover: request.handover,
                  definition_of_done: request.definition_of_done,
                  expected_output_schema_json: request.expected_output_schema_json,
                  context_refs: request.context_refs,
                  evidence_refs: request.evidence_refs,
                  mandate_scopes: [],
                  allowed_tools: ['task_result_create'],
                  denied_tools: request.denied_tools,
                  data_scopes: [],
                  write_scopes: [],
                  budget_requested: request.budget_requested,
                  deadline_at: request.deadline_at,
                },
              }
            : {
                strategy: 'ask_human_to_choose_another_plan',
                tool_name: 'task_delegate_employee',
              }
          throw new Error(
            formatStructuredError({
              error_code: 'POLICY_DENIED',
              message: canCreateStructuredResult
                ? `${result.code}: ${result.message} Retry with the minimal valid authority example; expand scopes only if the task demonstrably requires them and the server-permitted intersection allows them.`
                : `${result.code}: ${result.message} No valid minimal delegation is available because task_result_create is absent from the server-permitted intersection or explicitly denied. Ask the human for another plan.`,
              detected: { permitted_authority_intersection: permitted },
              recovery,
              runtime_retryable: false,
              planner_retryable: canCreateStructuredResult,
            })
          )
        }
        throw new Error(policyDeniedError(`${result.code}: ${result.message}`))
      }
      return JSON.stringify({
        action_log_id: result.actionLogId,
        id: result.delegatedWorkRef.id,
        ...delegationReceipt(result.delegationId, {
          id: result.delegatedWorkRef.id, title: request.title, description: request.objective,
        }, []),
        delegated_work_ref: result.delegatedWorkRef,
        idempotency_key: result.idempotencyKey,
        correlation_id: result.correlationId,
        status: result.status,
      })
    }

    case 'task_status_move': {
      const payload = parsed.data as any
      const isChat = input.runtime?.readSurface === 'chat' ||
        (input.runtime?.readSurface === undefined && Boolean(input.runtime?.chatThreadId))
      if (isChat && !input.userId) {
        return validationError('Task status changes in Chat require an authenticated requesting user.')
      }
      const authorizeChatTaskMutation = isChat
        ? (await import('./taskMutationTools')).authorizeTaskMutation : null
      // Reuse TaskService's canonical transactional writer without importing it during module
      // collection: the executor is also loaded by shared canonical tool surfaces that must stay
      // independent of TaskService initialization.
      const { TaskService } = await import('../../../../services/TaskService')
      const taskService = new TaskService(db)
      const actorContext = employeeActor(input)
      const postCommitWorkGateEffects: Array<() => Promise<void>> = []
      const moved = await db
        .transaction()
        .execute(async (trx) => {
          const taskIds = payload.task_ids as string[]
          const expectedByTask = payload.expected_task_updated_at_by_task_id ?? {}
          for (const taskId of taskIds) {
            if (!expectedByTask[taskId]) {
              // The server binds the version, so it is missing only for a task that does not exist here.
              throw new Error(notFoundError(`Task ${taskId} not found`))
            }
          }

          // Chat uses the same human task-management rights as task_update. Authorize and
          // lock every target before the first write, so a denied batch cannot move a prefix.
          if (authorizeChatTaskMutation) {
            for (const taskId of [...taskIds].sort()) {
              const refusal = await authorizeChatTaskMutation({ ...ctx, db: trx }, taskId)
              if (refusal) throw new Error(refusal)
            }
          }

          const delegationRows = await (trx as any)
            .selectFrom('agent_work_delegation')
            .select([
              'id',
              'parent_work_type',
              'parent_work_id',
              'delegated_work_type',
              'delegated_work_id',
              'responsible_employee_id',
              'reviewer_employee_id',
            ])
            .where('tenant_id', '=', input.tenantId)
            .where('delegated_work_type', '=', 'task')
            .where('delegated_work_id', 'in', taskIds)
            .orderBy('delegated_work_id', 'asc')
            .orderBy('id', 'asc')
            .execute()
          const applicability = classifyTaskStatusMoveWorkGateApplicability(taskIds, delegationRows)
          if (applicability.status === 'invalid') {
            throw new Error(
              policyDeniedError(
                `WORK_GATE_BINDING_INVALID: the Task delegation binding is ${applicability.reason}.`
              )
            )
          }
          if (applicability.status === 'applicable' && !payload.work_gate) {
            const task = await trx
              .selectFrom('task')
              .select(['status', 'parent_task_id', 'assigned_agent_id'])
              .select(
                sql<string>`to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
                  'updated_at_exact'
                )
              )
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', taskIds[0]!)
              .where('deleted_at', 'is', null)
              .executeTakeFirst()
            const isAssignedTaskStart =
              payload.status === 'in_progress' &&
              task?.assigned_agent_id === input.agentId &&
              applicability.delegation.responsible_employee_id === input.agentId &&
              (task?.status === 'todo' || task?.status === 'backlog')
            if (!isAssignedTaskStart) {
              let correction: WorkGateCorrectionSafeDetails = { status: 'unavailable' }
              if (
                task &&
                typeof task.updated_at_exact === 'string' &&
                task.parent_task_id === applicability.delegation.parent_work_id &&
                task.assigned_agent_id === applicability.delegation.responsible_employee_id
              ) {
                try {
                  const { loadCoreEngineDelegationContextProjection } =
                    await import('../../../../coreengine/workGatesPersistencePorts')
                  const projection = await loadCoreEngineDelegationContextProjection(trx, {
                    tenantId: input.tenantId,
                    taskId: taskIds[0]!,
                    parentTaskId: task.parent_task_id,
                    assignedAgentId: task.assigned_agent_id,
                    agentId: input.agentId,
                    updatedAtExact: task.updated_at_exact,
                  })
                  const incoming = projection.status === 'available' ? projection.incoming : null
                  if (
                    incoming &&
                    incoming.taskRef === `task:${taskIds[0]}` &&
                    incoming.expectedUpdatedAtExact === task.updated_at_exact &&
                    incoming.roles.length > 0
                  ) {
                    correction = {
                      status: 'available',
                      taskRef: incoming.taskRef,
                      delegationRef: incoming.delegationRef,
                      taskStatus: task.status,
                      expectedTaskUpdatedAtExact: task.updated_at_exact,
                      authorizedRoles: incoming.roles,
                      definitionOfDoneCriterionRefs: incoming.definitionOfDone.map(
                        (criterion) => criterion.ref
                      ),
                      evidenceRefs: incoming.evidenceRefs,
                      currentResult: incoming.currentResult,
                      subprocessResultBindings: incoming.subprocessResultBindings ?? {
                        status: 'unavailable',
                      },
                      review: incoming.review,
                    }
                  }
                } catch {
                  // A failed/lazy projection is unavailable authority, never an empty valid context.
                }
              }
              throw new Error(workGateRequiredCorrectionError(correction))
            }
          }

          if (applicability.status === 'applicable' && payload.work_gate) {
            const delegation = applicability.delegation

            const [{ executeCoreEngineWorkGateIntent }, { CoreEngineWorkGatePersistencePort }] =
              await Promise.all([
                import('../../../../coreengine/workGatesAuthority'),
                import('../../../../coreengine/workGatesPersistencePorts'),
              ])
            const workGatePersistence = new CoreEngineWorkGatePersistencePort(db)

            const runtime = requireExactEmployeeDelegationRuntime(input)
            const taskId = taskIds[0]!
            const expected = expectedByTask[taskId] as string
            const versionRow = await trx
              .selectNoFrom(
                sql<number>`(extract(epoch from ${expected}::timestamptz) * 1000000)::bigint`.as(
                  'version'
                )
              )
              .executeTakeFirst()
            const expectedWorkVersion = Number(versionRow?.version)
            if (!Number.isSafeInteger(expectedWorkVersion) || expectedWorkVersion < 0) {
              throw new Error(validationError('Invalid exact Task version for Review action.'))
            }

            const common = {
              tenantId: input.tenantId,
              actorEmployeeId: input.agentId,
              activeHatId: runtime.activeHatId,
              sessionId: runtime.sessionId,
              expectedSessionVersion: runtime.expectedSessionVersion,
              runId: runtime.runId,
              runLeaseOwner: runtime.runLeaseOwner,
              runLeaseGeneration: runtime.runLeaseGeneration,
              stepId: runtime.stepId,
              toolCallId: runtime.toolCallId,
              subprocessId: runtime.subprocessId ?? null,
              workRef: `task:${taskId}` as WorkGateRef,
              expectedWorkVersion,
            }
            const gate = payload.work_gate
            let intent: CoreEngineWorkGateIntent
            switch (gate.action) {
              case 'review.request':
                if (typeof delegation.reviewer_employee_id !== 'string') {
                  throw new Error(
                    policyDeniedError(
                      'WORK_GATE_REVIEWER_UNAVAILABLE: this delegation has no independent reviewer.'
                    )
                  )
                }
                intent = {
                  type: 'agent_coordination.review.request',
                  command: {
                    ...common,
                    reviewerEmployeeId: delegation.reviewer_employee_id,
                    resultRefs: gate.resultRefs as WorkGateRef[],
                    evidenceRefs: gate.evidenceRefs as WorkGateRef[],
                    dodAssessments: gate.dodAssessments,
                  },
                }
                break
              case 'review.accept':
                intent = {
                  type: 'agent_coordination.review.accept',
                  command: {
                    ...common,
                    reviewRef: gate.reviewRef as WorkGateRef,
                    expectedReviewVersion: gate.expectedReviewVersion,
                  },
                }
                break
              case 'work.complete':
                intent = {
                  type: 'agent_coordination.work.complete',
                  command: common,
                }
                break
              case 'review.reject':
                intent = {
                  type: 'agent_coordination.review.reject',
                  command: {
                    ...common,
                    reviewRef: gate.reviewRef as WorkGateRef,
                    expectedReviewVersion: gate.expectedReviewVersion,
                    reasonRefs: gate.reasonRefs as WorkGateRef[],
                  },
                }
                break
              case 'review.request_revision':
                intent = {
                  type: 'agent_coordination.review.request_revision',
                  command: {
                    ...common,
                    reviewRef: gate.reviewRef as WorkGateRef,
                    expectedReviewVersion: gate.expectedReviewVersion,
                    deficiencyRefs: gate.deficiencyRefs as WorkGateRef[],
                  },
                }
                break
              default:
                throw new Error(validationError('Unsupported delegated Review action.'))
            }
            const withinTransaction = await workGatePersistence.withinTransaction(trx, (port) =>
              executeCoreEngineWorkGateIntent({
                reviewPersistenceReady: true,
                statusPersistenceReady: true,
                transactionPort: port,
                intent,
              })
            )
            if (withinTransaction.result.status === 'rejected') {
              const result = withinTransaction.result
              const detail = `${result.code}: ${result.message}`
              if (
                result.code === 'WORK_GATE_RUNTIME_FENCE_MISMATCH' ||
                result.code === 'WORK_GATE_SNAPSHOT_MISMATCH' ||
                result.code === 'WORK_GATE_STATE_CONFLICT' ||
                result.code === 'WORK_GATE_IDEMPOTENCY_MISMATCH'
              ) {
                throw new Error(occError(detail))
              }
              throw new Error(policyDeniedError(detail))
            }
            postCommitWorkGateEffects.push(withinTransaction.afterCommit)
            return { kind: 'work_gate' as const, result: withinTransaction.result }
          }

          if (payload.work_gate) {
            throw new Error(
              policyDeniedError(
                'WORK_GATE_NOT_APPLICABLE: explicit Review actions require a canonical delegated Task binding.'
              )
            )
          }

          if (payload.status === 'done') {
            // Check every non-incoming completion fallback under the canonical Task/delegation
            // locks. Besides validating delegated roots, this serializes an ordinary-looking
            // Task against concurrent child admission before TaskService performs the status
            // write. The reporting guard returns not-applicable for ordinary Tasks.
            for (const taskId of [...taskIds].sort()) {
              await authorizeDelegatedRootTaskCompletion({
                trx,
                executor: input,
                taskId,
              })
            }
          }

          const results = []
          for (const taskId of taskIds) {
            results.push(
              await taskService.updateWithinTransaction(
                trx,
                taskId,
                { status: payload.status, expectedUpdatedAt: expectedByTask[taskId] },
                actorContext,
                input.tenantId
              )
            )
          }
          return { kind: 'ordinary' as const, results }
        })
        .catch((error: unknown) => {
          const artifactError = mapTaskArtifactCompletionError(error)
          if (artifactError) throw artifactError
          if (error instanceof Error && 'code' in error) {
            const code = (error as Error & { code?: unknown }).code
            if (code === 'CONFLICT') throw new Error(occError(error.message))
            if (code === 'NOT_FOUND') throw new Error(`NOT_FOUND: ${error.message}`)
          }
          throw error
        })

      // These effects depend on the committed Task row and must never run on rollback.
      if (moved.kind === 'ordinary') {
        for (const result of moved.results) {
          await taskService.afterTaskUpdateCommitted(
            result.task,
            result.previousStatus,
            actorContext,
            input.runtime?.runId
          )
        }
        if (isChat && moved.results.length === 1) {
          const task = moved.results[0]!.task
          return JSON.stringify({ status: 'success', task: { id: task.id, title: task.title, status: task.status },
            display_labels: writeDisplayNames(task.title) })
        }
        return `OK: moved ${payload.task_ids.length} task(s) to ${payload.status}`
      }
      for (const afterCommit of postCommitWorkGateEffects) await afterCommit()
      return JSON.stringify({ work_gate: moved.result })
    }

    case 'task_subtask_create': {
      const payload = parsed.data as any
      const created = await db.transaction().execute(async (trx) => {
        const task = await ensureTaskVersion(
          trx,
          input.tenantId,
          payload.task_id,
          payload.expected_task_updated_at
        )
        await assertWorkMayChange(trx, input.tenantId, payload.task_id, employeeActor(input))
        if (payload.assignee_user_profile_id) {
          await verifyUserProfileBelongsToTenant(
            trx,
            input.tenantId,
            payload.assignee_user_profile_id
          )
        }
        const nextOrderRow = await trx
          .selectFrom('task_subtask')
          .select((eb) => eb.fn.max<number>('sort_order').as('max_sort_order'))
          .where('task_id', '=', payload.task_id)
          .where('tenant_id', '=', input.tenantId)
          .executeTakeFirst()

        const now = new Date()
        const inserted = await trx
          .insertInto('task_subtask')
          .values({
            id: crypto.randomUUID(),
            task_id: payload.task_id,
            tenant_id: input.tenantId,
            title: payload.title.trim(),
            completed: false,
            status: 'pending',
            blocked_reason: null,
            sort_order: (nextOrderRow?.max_sort_order ?? -1) + 1,
            assignee_user_profile_id: payload.assignee_user_profile_id ?? null,
            due_date: payload.due_date ? new Date(payload.due_date) : null,
            started_at: null,
            completed_at: null,
            created_at: now,
            updated_at: now,
          })
          .returning(['id', 'title', 'blocked_reason'])
          .executeTakeFirstOrThrow()

        await touchTaskVersion({
          trx,
          tenantId: input.tenantId,
          taskId: payload.task_id,
          previousUpdatedAt: task.updated_at,
          previousUpdatedAtToken: task.updated_at_token,
          expectedUpdatedAt: payload.expected_task_updated_at,
        })

        recordContentProof(input, {
          table: 'task_subtask',
          id: inserted.id,
          before: null,
          after: contentHash('task_subtask', inserted),
        })

        return inserted.id
      })
      return `OK: created subtask ${created}`
    }

    case 'task_subtask_update':
    case 'task_subtask_complete': {
      const payload = parsed.data as any
      await db.transaction().execute(async (trx) => {
        const task = await ensureTaskVersion(
          trx,
          input.tenantId,
          payload.task_id,
          payload.expected_task_updated_at
        )
        await assertWorkMayChange(trx, input.tenantId, payload.task_id, employeeActor(input))
        const subtask = await verifySubtaskOwnership(
          trx,
          input.tenantId,
          payload.task_id,
          payload.subtask_id,
          payload.expected_subtask_updated_at
        )

        const updateData: Record<string, unknown> = {
          updated_at: new Date(),
        }
        if (input.toolName === 'task_subtask_complete') {
          updateData.status = 'completed'
          updateData.completed = true
          updateData.completed_at = new Date()
          if (!subtask.status || subtask.status === 'pending') {
            updateData.started_at = new Date()
          }
        } else {
          if (payload.title !== undefined) updateData.title = payload.title.trim()
          if (payload.sort_order !== undefined) updateData.sort_order = payload.sort_order
          if (payload.assignee_user_profile_id !== undefined) {
            if (payload.assignee_user_profile_id) {
              await verifyUserProfileBelongsToTenant(
                trx,
                input.tenantId,
                payload.assignee_user_profile_id
              )
            }
            updateData.assignee_user_profile_id = payload.assignee_user_profile_id
          }
          if (payload.due_date !== undefined) {
            updateData.due_date = payload.due_date ? new Date(payload.due_date) : null
          }
          if (payload.blocked_reason !== undefined) {
            updateData.blocked_reason = payload.blocked_reason
          }
          if (payload.completed !== undefined) {
            updateData.completed = payload.completed
            if (payload.completed) {
              updateData.status = 'completed'
              updateData.completed_at = new Date()
            } else {
              updateData.completed_at = null
            }
          }
          if (payload.status !== undefined) {
            updateData.status = payload.status
            updateData.completed = payload.status === 'completed'
            if (payload.status === 'completed') {
              updateData.completed_at = new Date()
            } else if (payload.status === 'in_progress') {
              updateData.started_at = subtask.completed_at ?? new Date()
            } else if (payload.status === 'pending') {
              updateData.started_at = null
              updateData.completed_at = null
            }
          }
        }

        const updated = await trx
          .updateTable('task_subtask')
          .set(updateData)
          .where('id', '=', payload.subtask_id)
          .where('task_id', '=', payload.task_id)
          .where('tenant_id', '=', input.tenantId)
          .where('updated_at', '=', subtask.updated_at)
          .returning(['id', 'title', 'blocked_reason'])
          .executeTakeFirst()

        if (!updated) {
          throw new Error(
            occError(
              `Subtask changed during generation. expected=${payload.expected_subtask_updated_at} current=unknown`
            )
          )
        }

        await touchTaskVersion({
          trx,
          tenantId: input.tenantId,
          taskId: payload.task_id,
          previousUpdatedAt: task.updated_at,
          previousUpdatedAtToken: task.updated_at_token,
          expectedUpdatedAt: payload.expected_task_updated_at,
        })
        recordContentProof(input, {
          table: 'task_subtask',
          id: payload.subtask_id,
          before: contentHash('task_subtask', subtask),
          after: contentHash('task_subtask', updated),
        })
      })
      return `OK: updated subtask ${payload.subtask_id}`
    }

    case 'task_comment_create': {
      const payload = parsed.data as any
      const protectedComment = await protectCredentialsInWorkspaceText(ctx, { body: payload.body })
      const commentId = await db.transaction().execute(async (trx) => {
        const task = await ensureTaskVersion(
          trx,
          input.tenantId,
          payload.task_id,
          payload.expected_task_updated_at
        )
        if (payload.mentions) {
          for (const mention of payload.mentions) {
            if (mention.user_profile_id) {
              await verifyUserProfileBelongsToTenant(trx, input.tenantId, mention.user_profile_id)
            }
            if (mention.agent_id) {
              await verifyAgentBelongsToTenant(trx, input.tenantId, mention.agent_id)
            }
          }
        }
        const commentId = await insertCommentWithMentions({
          trx,
          tenantId: input.tenantId,
          taskId: payload.task_id,
          agentId: input.agentId,
          body: protectedComment.fields.body,
          parentCommentId: payload.parent_comment_id ?? null,
          mentions: payload.mentions ?? [],
        })
        await touchTaskVersion({
          trx,
          tenantId: input.tenantId,
          taskId: payload.task_id,
          previousUpdatedAt: task.updated_at,
          previousUpdatedAtToken: task.updated_at_token,
          expectedUpdatedAt: payload.expected_task_updated_at,
        })
        return commentId
      })
      assertTaskCommentCreated('task_comment_create', commentId)
      return `OK: created system comment${protectedComment.replaced ? ". Credential values were replaced with references." : ""}`
    }

    case 'task_result_create': {
      const payload = parsed.data as any
      const mailRequestId = payload.mail_compose_request_id
      if (mailRequestId && (payload.result_type !== 'text' || payload.content != null || payload.content_json != null)) {
        return validationError('A mail writer reference requires result_type=text and no model-authored content/content_json. Create other requested answers as separate results.')
      }
      const resultId = crypto.randomUUID()
      const status = payload.status ?? 'draft'
      assertClientMetadataHasNoDelegatedBindingClaim(payload.metadata_json)
      if (
        status !== 'final' &&
        (payload.child_result_bindings !== undefined ||
          payload.subprocess_result_bindings !== undefined)
      ) {
        throw new Error(
          validationError(
            'child_result_bindings and subprocess_result_bindings are accepted only when creating a final result.'
          )
        )
      }
      await db.transaction().execute(async (trx) => {
        await assertWorkMayChange(trx, input.tenantId, payload.task_id, employeeActor(input))
        let resultContent = payload.content ?? null
        let resultMetadata = payload.metadata_json ?? {}
        if (mailRequestId) {
          if (!input.userId || !input.runtime?.sessionId || !input.runtime.runId)
            throw new Error('MAIL_COMPOSE_PREVIEW_RUNTIME_REQUIRED')
          const sourceTask = await getTaskDraftDeliverySession(agentSessionScope(input.tenantId, trx), { sessionId: input.runtime.sessionId, agentId: input.agentId, taskId: payload.task_id })
          if (!sourceTask) throw new Error('MAIL_COMPOSE_PREVIEW_TARGET_TASK_DENIED')
          const receipts = await (async () => {
    const rows: Awaited<ReturnType<typeof listTaskDraftDeliveryReceiptsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listTaskDraftDeliveryReceiptsPage(agentSessionScope(input.tenantId, trx), { sessionId: input.runtime.sessionId, runId: input.runtime.runId }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })()
          const matches = []
          for (const receipt of receipts) {
            const envelope = receipt.result_json as Record<string, unknown> | null
            let result: any = envelope?.tool_result
            if (typeof result === 'string') {
              try { result = JSON.parse(result) } catch { continue }
            }
            if (!result || result.state !== 'preview' || result.saved !== false || result.sent !== false || result.error_code) continue
            const preview = mailComposePreviewSchema.safeParse(result.mail_compose)
            if (preview.success && preview.data.request_id === mailRequestId) matches.push(preview.data)
          }
          if (matches.length !== 1) throw new Error('MAIL_COMPOSE_PREVIEW_NOT_FOUND_FOR_THIS_RUN')
          const preview = matches[0]!
          resultContent = preview.subject + '\n\n' + preview.body_text
          resultMetadata = { ...resultMetadata, mail_compose: { request_id: preview.request_id,
            subject: preview.subject, to_addrs: preview.to_addrs, cc_addrs: preview.cc_addrs,
            composition: preview.composition } }
        }
        const delegatedBinding =
          status === 'final'
            ? await authorizeAndBindDelegatedRootTaskResult({
                trx,
                executor: input,
                taskId: payload.task_id,
                childResultBindings: payload.child_result_bindings,
                subprocessResultBindings: payload.subprocess_result_bindings,
              })
            : null
        const task = await ensureTaskVersion(
          trx,
          input.tenantId,
          payload.task_id,
          payload.expected_task_updated_at
        )
        if (status === 'final') {
          await assertTaskArtifactResultReady(
            trx,
            {
              result_type: payload.result_type,
              content_json: payload.content_json ?? null,
            },
            input
          )
        }
        if (payload.subtask_id && payload.expected_subtask_updated_at) {
          await verifySubtaskOwnership(
            trx,
            input.tenantId,
            payload.task_id,
            payload.subtask_id,
            payload.expected_subtask_updated_at
          )
        } else if (payload.subtask_id) {
          const subtask = await trx
            .selectFrom('task_subtask')
            .select(['id'])
            .where('id', '=', payload.subtask_id)
            .where('task_id', '=', payload.task_id)
            .where('tenant_id', '=', input.tenantId)
            .executeTakeFirst()
          if (!subtask) {
            throw new Error('NOT_FOUND: Subtask not found for task')
          }
        }

        if (mailRequestId) {
          const refusal = await principalMailRefusal({ ...input, toolName: 'workspace_read', payload: { domain: 'email' } }, trx)
          if (refusal) throw new Error(refusal)
          await input.runtime?.throwIfStopped?.()
        }
        const now = new Date()
        const inserted = await trx
          .insertInto('task_result')
          .values({
            id: resultId,
            task_id: payload.task_id,
            subtask_id: payload.subtask_id ?? null,
            tenant_id: input.tenantId,
            result_type: payload.result_type,
            title: payload.title.trim(),
            content: resultContent,
            content_json: (payload.content_json as any) ?? null,
            metadata_json: taskResultMetadataForWrite(
              resultMetadata,
              delegatedBinding,
              resultHandover(payload.task_id)
            ) as any,
            status,
            created_by_user_profile_id: null,
            created_by_agent_id: input.agentId,
            ...taskResultRuntimeIdentity(input),
            created_at: now,
            updated_at: now,
            deleted_at: null,
          })
          .returning(['id', 'title', 'content', 'content_json'])
          .executeTakeFirstOrThrow()
        await touchTaskVersion({
          trx,
          tenantId: input.tenantId,
          taskId: payload.task_id,
          previousUpdatedAt: task.updated_at,
          previousUpdatedAtToken: task.updated_at_token,
          expectedUpdatedAt: payload.expected_task_updated_at,
        })
        if (status === 'final') {
          await deliverFinalTaskResultToParent({
            db: trx,
            tenantId: input.tenantId,
            taskId: payload.task_id,
            resultId,
            now,
          })
        }
        recordContentProof(input, {
          table: 'task_result',
          id: inserted.id,
          before: null,
          after: contentHash('task_result', inserted),
        })
      })
      if (resultHandover(payload.task_id)) {
        return JSON.stringify({ status: 'success', id: resultId, result_id: resultId, ...handover })
      }
      return `OK: created workspace artifact ${resultId}`
    }

    case 'task_result_update': {
      const payload = parsed.data as any
      assertClientMetadataHasNoDelegatedBindingClaim(payload.metadata_json)
      await db.transaction().execute(async (trx) => {
        const statusHint = await trx
          .selectFrom('task_result')
          .select(['status'])
          .where('id', '=', payload.result_id)
          .where('task_id', '=', payload.task_id)
          .where('tenant_id', '=', input.tenantId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
        if (!statusHint) throw new Error('NOT_FOUND: Task result not found')
        const resultingStatus = payload.status ?? statusHint.status
        if (
          resultingStatus !== 'final' &&
          (payload.child_result_bindings !== undefined ||
            payload.subprocess_result_bindings !== undefined)
        ) {
          throw new Error(
            validationError(
              'child_result_bindings and subprocess_result_bindings are accepted only when the result is final.'
            )
          )
        }
        const delegatedBinding =
          resultingStatus === 'final'
            ? await authorizeAndBindDelegatedRootTaskResult({
                trx,
                executor: input,
                taskId: payload.task_id,
                childResultBindings: payload.child_result_bindings,
                subprocessResultBindings: payload.subprocess_result_bindings,
              })
            : null
        const task = await ensureTaskVersion(
          trx,
          input.tenantId,
          payload.task_id,
          payload.expected_task_updated_at
        )
        const result = await verifyResultOwnership(
          trx,
          input.tenantId,
          payload.task_id,
          payload.result_id,
          payload.expected_result_updated_at
        )
        const rewrites = payload.title !== undefined || payload.content !== undefined || payload.content_json !== undefined
        await assertWorkMayChange(trx, input.tenantId, payload.task_id, employeeActor(input), rewrites ? result : undefined)

        const actualResultingStatus = payload.status ?? result.status
        if (actualResultingStatus === 'final' && resultingStatus !== 'final') {
          throw new Error(
            'OCC_ERROR: Task result status changed before delegated binding validation.'
          )
        }
        if (result.status === 'final' && actualResultingStatus !== 'final') {
          await authorizeDelegatedRootTaskReport({
            trx,
            executor: input,
            taskId: payload.task_id,
          })
        }
        if (actualResultingStatus === 'final') {
          await assertTaskArtifactResultReady(
            trx,
            {
              result_type: result.result_type,
              content_json:
                payload.content_json !== undefined ? payload.content_json : result.content_json,
            },
            input
          )
        }

        const patch: Record<string, unknown> = { updated_at: new Date() }
        if (payload.title !== undefined) patch.title = payload.title.trim()
        if (payload.content !== undefined) patch.content = payload.content
        if (payload.content_json !== undefined) patch.content_json = payload.content_json as any
        const existingMetadata = await trx
          .selectFrom('task_result')
          .select(['metadata_json'])
          .where('id', '=', payload.result_id)
          .where('task_id', '=', payload.task_id)
          .where('tenant_id', '=', input.tenantId)
          .where('deleted_at', 'is', null)
          .executeTakeFirstOrThrow()
        if (actualResultingStatus === 'final' || resultHandover(payload.task_id)) {
          patch.metadata_json = taskResultMetadataForWrite(
            payload.metadata_json !== undefined
              ? payload.metadata_json
              : existingMetadata.metadata_json,
            delegatedBinding,
            resultHandover(payload.task_id)
          )
        } else if (payload.metadata_json !== undefined) {
          patch.metadata_json = removeDelegatedBindingMetadata(payload.metadata_json)
        } else if (result.status === 'final') {
          patch.metadata_json = removeDelegatedBindingMetadata(existingMetadata.metadata_json)
        }
        if (payload.status !== undefined) patch.status = payload.status
        if (actualResultingStatus === 'final' && input.runtime) {
          Object.assign(patch, taskResultRuntimeIdentity(input))
        }

        const updated = await trx
          .updateTable('task_result')
          .set(patch)
          .where('id', '=', payload.result_id)
          .where('task_id', '=', payload.task_id)
          .where('tenant_id', '=', input.tenantId)
          .where('deleted_at', 'is', null)
          .where('updated_at', '=', result.updated_at)
          .returning(['id', 'title', 'content', 'content_json', 'status'])
          .executeTakeFirst()

        if (!updated) {
          throw new Error(
            occError(
              `Task result changed during generation. expected=${payload.expected_result_updated_at} current=unknown`
            )
          )
        }

        await touchTaskVersion({
          trx,
          tenantId: input.tenantId,
          taskId: payload.task_id,
          previousUpdatedAt: task.updated_at,
          previousUpdatedAtToken: task.updated_at_token,
          expectedUpdatedAt: payload.expected_task_updated_at,
        })
        if (updated.status === 'final') {
          await deliverFinalTaskResultToParent({
            db: trx,
            tenantId: input.tenantId,
            taskId: payload.task_id,
            resultId: payload.result_id,
          })
        }
        recordContentProof(input, {
          table: 'task_result',
          id: payload.result_id,
          before: contentHash('task_result', result),
          after: contentHash('task_result', updated),
        })
      })
      if (resultHandover(payload.task_id)) {
        return JSON.stringify({ status: 'success', id: payload.result_id, result_id: payload.result_id, ...handover })
      }
      return `OK: updated workspace artifact ${payload.result_id}`
    }

    case 'task_result_finalize': {
      const payload = parsed.data as any
      if (
        payload.child_result_bindings !== undefined &&
        !Array.isArray(payload.child_result_bindings)
      ) {
        throw new Error(validationError('child_result_bindings must be an array.'))
      }
      await db.transaction().execute(async (trx) => {
        await assertWorkMayChange(trx, input.tenantId, payload.task_id, employeeActor(input))
        const delegatedBinding = await authorizeAndBindDelegatedRootTaskResult({
          trx,
          executor: input,
          taskId: payload.task_id,
          childResultBindings: payload.child_result_bindings,
          subprocessResultBindings: payload.subprocess_result_bindings,
        })
        const task = await ensureTaskVersion(
          trx,
          input.tenantId,
          payload.task_id,
          payload.expected_task_updated_at
        )
        const result = await verifyResultOwnership(
          trx,
          input.tenantId,
          payload.task_id,
          payload.result_id,
          payload.expected_result_updated_at
        )

        await assertTaskArtifactResultReady(
          trx,
          { result_type: result.result_type, content_json: result.content_json },
          input
        )

        const currentMetadata = await trx
          .selectFrom('task_result')
          .select(['metadata_json'])
          .where('id', '=', payload.result_id)
          .where('task_id', '=', payload.task_id)
          .where('tenant_id', '=', input.tenantId)
          .where('deleted_at', 'is', null)
          .executeTakeFirstOrThrow()

        const updated = await trx
          .updateTable('task_result')
          .set({
            status: 'final',
            updated_at: new Date(),
            metadata_json: taskResultMetadataForWrite(
              currentMetadata.metadata_json,
              delegatedBinding,
              resultHandover(payload.task_id)
            ) as any,
            ...(input.runtime ? taskResultRuntimeIdentity(input) : {}),
          })
          .where('id', '=', payload.result_id)
          .where('task_id', '=', payload.task_id)
          .where('tenant_id', '=', input.tenantId)
          .where('deleted_at', 'is', null)
          .where('updated_at', '=', result.updated_at)
          .returning(['id', 'title', 'content', 'content_json', 'status'])
          .executeTakeFirst()

        if (!updated) {
          throw new Error(
            occError(
              `Task result changed during generation. expected=${payload.expected_result_updated_at} current=unknown`
            )
          )
        }

        await touchTaskVersion({
          trx,
          tenantId: input.tenantId,
          taskId: payload.task_id,
          previousUpdatedAt: task.updated_at,
          previousUpdatedAtToken: task.updated_at_token,
          expectedUpdatedAt: payload.expected_task_updated_at,
        })
        if (updated.status === 'final') {
          await deliverFinalTaskResultToParent({
            db: trx,
            tenantId: input.tenantId,
            taskId: payload.task_id,
            resultId: payload.result_id,
          })
        }
        recordContentProof(input, {
          table: 'task_result',
          id: payload.result_id,
          before: contentHash('task_result', result),
          after: contentHash('task_result', updated),
        })
      })
      if (resultHandover(payload.task_id)) {
        return JSON.stringify({ status: 'success', id: payload.result_id, result_id: payload.result_id, ...handover })
      }
      return `OK: finalized workspace artifact ${payload.result_id}`
    }

    case 'person_question_ask': {
      const payload = parsed.data as any
      const runtime = requireRuntimeWaitAuthority(input)
      const normalizedInput = requireRuntimeWaitInput(input)
      const reasons = Array.isArray(payload.reasons)
        ? payload.reasons.map((reason: unknown) => String(reason))
        : [String(payload.question ?? 'Need human input.')]
      const recommendedNextStep = normalizeTaskAskHumanRecommendedNextStep(
        payload.recommended_next_step
      )
      const authority = await coreEngineRuntimeAuthority.execute(db, {
        type: 'runtime.wait.authorize',
        command: {
          tenantId: input.tenantId,
          agentId: input.agentId,
          taskId: payload.task_id,
          expectedTaskUpdatedAt: payload.expected_task_updated_at,
          sessionId: runtime.sessionId,
          expectedSessionVersion: runtime.expectedSessionVersion,
          runId: runtime.runId,
          runLeaseOwner: runtime.runLeaseOwner,
          runLeaseGeneration: runtime.runLeaseGeneration,
          stepId: runtime.stepId,
          toolCallId: runtime.toolCallId,
          // The write-ahead step hashes the execution payload before this schema strips
          // server-owned display fields such as status_message. Keep the fence input exact;
          // parsed fields above remain the source for business intent.
          normalizedInput,
          intent: {
            kind: 'human_question',
            question: payload.question,
            reasons,
            recommendedNextStep,
          },
        },
      })
      return JSON.stringify({ action_log_id: authority.actionLogId, runtime_wait: authority })
    }

    case 'task_wait': {
      const payload = parsed.data as any
      const runtime = requireRuntimeWaitAuthority(input)
      const normalizedInput = requireRuntimeWaitInput(input)
      const dueWake =
        payload.wait_until === 'task_due_date'
          ? await ensureTaskDueDateWakeForQuietWait(db, input, payload.task_id)
          : null
      const authority = await coreEngineRuntimeAuthority.execute(db, {
        type: 'runtime.wait.authorize',
        command: {
          tenantId: input.tenantId,
          agentId: input.agentId,
          taskId: payload.task_id,
          expectedTaskUpdatedAt: payload.expected_task_updated_at,
          sessionId: runtime.sessionId,
          expectedSessionVersion: runtime.expectedSessionVersion,
          runId: runtime.runId,
          runLeaseOwner: runtime.runLeaseOwner,
          runLeaseGeneration: runtime.runLeaseGeneration,
          stepId: runtime.stepId,
          toolCallId: runtime.toolCallId,
          normalizedInput,
          intent: dueWake
            ? {
                kind: 'task_due_date',
                dueAt: dueWake.dueAt,
                dueWakeCauseId: dueWake.causeId,
              }
            : {
                kind: 'dependency',
                reason: payload.reason?.trim() || 'Waiting for dependency.',
                dependencyTaskId: payload.dependency_task_id ?? null,
                dependencySubtaskId: payload.dependency_subtask_id ?? null,
                dependencySubprocessId: payload.dependency_subprocess_id ?? null,
              },
        },
      })
      return JSON.stringify({ action_log_id: authority.actionLogId, runtime_wait: authority })
    }

    case 'task_create': {
      const payload = parsed.data as {
        title: string
        parent_task_id?: string | null
        description?: string | null
        status?: 'backlog' | 'todo' | 'in_progress' | 'review' | 'done' | 'cancelled'
        priority?: 'low' | 'medium' | 'high' | 'urgent'
        due_date?: string | null
        assignee_user_profile_id?: string | null
        assigned_agent_id?: string | null
        ai_assignment_mode?: 'explicit' | 'team_queue'
        ai_routing_keys?: string[]
        agent_loop_version?: string | null
        board_id?: string | null
        goal_id?: string | null
        hat_id?: string | null
        project_id?: string | null
        initiative_id?: string | null
        contact_id?: string | null
        company_id?: string | null
      }
      // Exact selectors carry no authority: use the existing tenant-scoped readers and AI
      // admission before the canonical tasks.create command can persist an object reference.
      for (const [objectType, objectId] of [
        ['contact', payload.contact_id], ['company', payload.company_id],
      ] as const) {
        if (!objectId) continue
        const result = objectType === 'contact'
          ? await new (await import('../../../../services/retrieval/ContactReadGatewayService')).ContactReadGatewayService(db)
              .detail({ tenantId: input.tenantId, contactId: objectId })
          : await new (await import('../../../../services/retrieval/CompanyReadGatewayService')).CompanyReadGatewayService(db)
              .detail({ tenantId: input.tenantId, companyId: objectId })
        if (result.status !== 'success') return validationError(`The selected ${objectType} is not readable in this workspace.`)
        const ref = await db.selectFrom('object_ref').select('id')
          .where('tenant_id', '=', input.tenantId).where('object_type', '=', objectType)
          .where('object_id', '=', objectId).executeTakeFirst()
        if (ref) {
          const { createSemanticSourceAdmissionService } = await import('../../../../services/semantic-memory/admission/SemanticSourceAdmissionService')
          const admission = await createSemanticSourceAdmissionService(db).read({ tenantId: input.tenantId, objectRefId: ref.id })
          if (!admission?.admitted) return validationError(`The selected ${objectType} is not available to this workspace AI context.`)
        }
      }
      const parentRefusal = await taskCreateParentPrincipalRefusal(ctx, payload.parent_task_id)
      if (parentRefusal) return parentRefusal
      let hatId = payload.hat_id
      if (!hatId && payload.parent_task_id) {
        const parentTask = await db
          .selectFrom('task')
          .select('hat_id')
          .where('id', '=', payload.parent_task_id)
          .where('tenant_id', '=', input.tenantId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
        hatId = parentTask?.hat_id ?? undefined
      }
      const assignedAgentId = payload.assigned_agent_id ?? null
      const requestedStatus = payload.status ?? null
      const effectivePayload = payload
      const requestedBoardId = payload.board_id ?? null
      // Left out, the requester gets the task. An explicit null means nobody.
      let assigneeUserProfileId = payload.assignee_user_profile_id
      if (input.userId && assigneeUserProfileId === undefined && !payload.assigned_agent_id && payload.ai_assignment_mode !== 'team_queue') {
        const requesterProfile = await db
          .selectFrom('user_profiles')
          .innerJoin(sql<{ user_id: string; tenant_id: string }>`public.user_roles`.as('membership'),
            'membership.user_id', 'user_profiles.user_id')
          .select('user_profiles.id')
          .where('membership.tenant_id', '=', input.tenantId)
          .where('user_profiles.user_id', '=', input.userId)
          .executeTakeFirst()
        if (!requesterProfile) {
          throw new Error(validationError('Task requester profile was not found in this workspace.'))
        }
        assigneeUserProfileId = requesterProfile.id
      }
      let dueDate = payload.due_date
      if (dueDate && /^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
        // Resolve the workspace member's global profile timezone, without using its home tenant.
        // Explicit datetime instants bypass this calendar-day conversion unchanged.
        const requesterProfile = input.userId
          ? await db.selectFrom('user_profiles')
              .innerJoin(sql<{ user_id: string; tenant_id: string }>`public.user_roles`.as('membership'),
            'membership.user_id', 'user_profiles.user_id')
              .select('user_profiles.timezone')
              .where('membership.tenant_id', '=', input.tenantId)
              .where('user_profiles.user_id', '=', input.userId)
              .executeTakeFirst()
          : undefined
        const timeZone = isValidTimeZone(requesterProfile?.timezone)
          ? requesterProfile.timezone : DEFAULT_TIME_ZONE
        dueDate = dayStartInstant(dueDate, timeZone)
      }
      const protectedText = await protectCredentialsInWorkspaceText(ctx, { title: payload.title, description: payload.description })
      const taskCreatePayload = compactUndefinedAndNull({
        origin: input.runtime?.taskOrigin,
        title: protectedText.fields.title,
        parent_task_id: payload.parent_task_id,
        description: protectedText.fields.description,
        status: payload.status,
        priority: payload.priority,
        due_date: dueDate,
        assignee_user_profile_id: assigneeUserProfileId,
        assigned_agent_id: payload.assigned_agent_id,
        ai_assignment_mode: payload.ai_assignment_mode,
        ai_routing_keys: payload.ai_routing_keys,
        agent_loop_version: payload.agent_loop_version,
        board_id: effectivePayload.board_id,
        goal_id: payload.goal_id,
        hat_id: hatId,
        project_id: payload.project_id,
        initiative_id: payload.initiative_id,
        contact_id: payload.contact_id,
        company_id: payload.company_id,
      })
      if (assigneeUserProfileId === null && !payload.assigned_agent_id) taskCreatePayload.assignee_user_profile_id = null

      const ownerChatCreate =
        Boolean(input.userId?.trim()) &&
        Boolean(input.runtime?.chatThreadId?.trim()) &&
        Boolean(input.runtime?.chatTurnId?.trim())
      const traceId = crypto.randomUUID()
      const result = await coreEngine.execute(
        {
          source: 'chat',
          lane: 'execution',
          tenant_id: input.tenantId,
          actor: ownerChatCreate
            ? { type: 'user', id: input.userId }
            : { type: 'agent', id: input.agentId },
          principal_type: ownerChatCreate ? 'human' : 'agent',
          principal_id: ownerChatCreate ? input.userId : input.agentId,
          thread_id: ownerChatCreate ? (input.runtime?.chatThreadId ?? undefined) : undefined,
          active_hat_id: hatId ?? input.runtime?.activeHatId ?? null,
          idempotency_key: computeCanonicalCoreEngineIdempotencyKey(
            'task_create',
            effectivePayload as Record<string, unknown>
          )!,
          raw_intent: {
            intent: 'tasks.create',
            payload: taskCreatePayload,
          },
        },
        {
          traceId,
          authenticatedTenantId: input.tenantId,
          authenticatedUserId: ownerChatCreate ? input.userId : undefined,
          authenticatedChatTurnId: ownerChatCreate
            ? (input.runtime?.chatTurnId ?? undefined)
            : undefined,
          actorContext: {
            traceId,
            source: 'canonical-agent',
            requestId: null,
            actorType: 'ai_employee',
            actorId: input.agentId,
            tenantId: input.tenantId,
          } as any,
        }
      )

      if (didCoreEngineFail(result)) {
        throw new Error(validationError(`Task creation failed: ${coreEngineErrorMessage(result)}`))
      }

      const taskResult = findCoreEngineTaskResult<{ task?: unknown }>(result, 'task.create.result')
      const task = taskResult?.task ?? null
      const taskId = extractTaskId(task)

      if (!taskId) {
        throw new Error(
          validationError('Task creation succeeded but assignment could not find the task id')
        )
      }

      const persisted = await loadPersistedTaskForCreateVerification(db, input.tenantId, taskId)
      if (
        !persisted ||
        (assignedAgentId !== null && persisted.assigned_agent_id !== assignedAgentId) ||
        (assigneeUserProfileId !== undefined && persisted.assignee_user_profile_id !== assigneeUserProfileId) ||
        (requestedStatus !== null && persisted.status !== requestedStatus) ||
        (requestedBoardId !== null && persisted.board_id !== requestedBoardId)
      ) {
        throw new Error(
          taskCreatePostconditionError({
            message:
              'Task creation action did not satisfy the requested create, Board, assignment, or status postconditions',
            tenantId: input.tenantId,
            taskId,
            parentTaskId: payload.parent_task_id ?? null,
            requestedAssignedAgentId: assignedAgentId,
            requestedBoardId,
            requestedStatus,
            failedPhase: 'atomic_create_postcondition_verify',
          })
        )
      }

      return JSON.stringify(
        {
          action_log_id: result.action_log_id,
          status: result.status,
          execution: result.execution,
          ...(protectedText.replaced ? { credential_notice: "Credential values were replaced with references." } : {}),
          task_create_postconditions: {
            created: true,
            assignment_persisted:
              (assignedAgentId === null || persisted.assigned_agent_id === assignedAgentId) &&
              (assigneeUserProfileId === undefined || persisted.assignee_user_profile_id === assigneeUserProfileId),
            status_persisted: requestedStatus === null || persisted.status === requestedStatus,
            board_persisted: requestedBoardId === null || persisted.board_id === requestedBoardId,
          },
          ...(persisted.board_id === null
            ? { task_destination: { label: 'Nicht zugewiesen', url: '/tasks?board=none' } }
            : {}),
          task: task ?? null,
        },
        null,
        2
      )
    }

    default:
      return null
  }
}
