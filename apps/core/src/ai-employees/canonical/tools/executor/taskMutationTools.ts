import { protectCredentialsInWorkspaceText } from './credentialReference'
import { agentSessionScope, getChatCreatedTaskProofStep } from '../../../../db/repositories/agentSession'
import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'kysely'

import { coreEngine } from '../../../../coreengine'
import { writeDisplayNames } from '../../../../coreengine/presenter/confirmedWriteDisplay'
import type { TaskAgreementBeforeActionInput } from '../../../../services/read-adapters/DevelopmentKnowledgeBeforeAction'
import { findTasksClosedToAi } from '../../../../db/repositories/objectRef'
import { actingUserRefusalError, executionError, notFoundError, ownRefusal, occError, policyDeniedError, validationError } from './errors'
import { isSameWorkspaceUser, type CanonicalAgentExecutorContext } from './shared'
import { refusedTaskLink } from '../../../../records/task/links'

interface TaskMutationPayload {
  task_id: string
  title?: string
  description?: string
  due_date?: string | null
  priority?: 'low' | 'medium' | 'high' | 'urgent'
  board_id?: string
  assignee_user_profile_id?: string | null
  assigned_agent_id?: string | null
  ai_assignment_mode?: 'explicit' | 'team_queue'
  ai_routing_keys?: string[]
  expected_task_updated_at?: string
  contact_id?: string | null
  company_id?: string | null
  initiative_id?: string | null
  start_date?: string | null
  effort_minutes?: number | null
  waiting_reason?: string | null
  blocked_reason?: string | null
}

export function canonicalTaskMutationIdempotencyKey(
  input: CanonicalAgentExecutorContext['input'],
  payload: TaskMutationPayload
): string | null {
  const runtime = input.runtime
  const stepId = runtime?.stepId?.trim() || runtime?.toolCallId?.trim()
  if (!runtime?.sessionId || !runtime.runId || !stepId) return null
  return createHash('sha256')
    .update(
      JSON.stringify({
        tenant_id: input.tenantId,
        user_id: input.userId,
        session_id: runtime.sessionId,
        run_id: runtime.runId,
        step_id: stepId,
        tool_name: input.toolName,
        payload,
      })
    )
    .digest('hex')
}

/**
 * A Chat-created Task has an agent creator, not a human creator (task_single_creator). For a
 * destructive owner request, prove the original Task creation through the durable CoreEngine
 * action and the Chat turn's authenticated requester. Sharing SARA's agent id is not proof: a
 * different workspace member can use the same employee.
 */
async function wasCreatedForActingChatUser(
  ctx: CanonicalAgentExecutorContext,
  taskId: string,
  creatorAgentId: string
): Promise<boolean> {
  const userId = ctx.input.userId
  if (!userId || !ctx.input.runtime?.chatTurnId || !ctx.input.runtime.chatThreadId) return false
  const proof = await getChatCreatedTaskProofStep(agentSessionScope(ctx.input.tenantId, ctx.db), { agentId: creatorAgentId, userId: userId, taskId: taskId })
  return Boolean(proof)
}

async function readAuthorizedTaskMutationTarget(
  ctx: CanonicalAgentExecutorContext,
  taskId: string,
) {
  let taskQuery = ctx.db
    .selectFrom('task')
    .select(['id', 'title', 'created_by_user_profile_id', 'assignee_user_profile_id', 'created_by_agent_id'])
    .where('id', '=', taskId)
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('deleted_at', 'is', null)
  // Status batches retain these ownership facts until the existing transaction commits.
  if (ctx.input.toolName === 'task_status_move') taskQuery = taskQuery.forUpdate()
  const task = await taskQuery.executeTakeFirst()
  if (!task) return { refusal: notFoundError('Task not found in this tenant.'), task: null }
  // The same answer as for a contact or a company that is closed to AI.
  if ((await findTasksClosedToAi(ctx.db, ctx.input.tenantId, [taskId])).size)
    return { refusal: policyDeniedError('The selected task is not available to this workspace AI context.'), task: null }
  const principals = [task.created_by_user_profile_id, task.assignee_user_profile_id].filter(
    (id): id is string => typeof id === 'string' && id.length > 0
  )
  let belongsToActingUser = principals.length === 0 && ctx.input.toolName !== 'task_delete'
  for (const principal of principals) {
    if (await isSameWorkspaceUser(ctx.db, ctx.input.tenantId, principal, ctx.input.userId)) {
      belongsToActingUser = true
      break
    }
  }
  if (
    !belongsToActingUser &&
    principals.length === 0 &&
    ctx.input.toolName === 'task_delete' &&
    task.created_by_agent_id
  ) {
    belongsToActingUser = await wasCreatedForActingChatUser(ctx, taskId, task.created_by_agent_id)
  }
  if (!belongsToActingUser) {
    const refusal = principals.length === 0 && task.created_by_agent_id && ctx.input.toolName === 'task_delete'
      ? actingUserRefusalError(
          'The requesting human for this agent-created Task could not be verified; deletion was refused.',
          { reason: 'task_requester_unverified', task_id: taskId }
        )
      : actingUserRefusalError(
          'Task belongs to another workspace user; the requested write was refused.',
          { reason: 'task_principal_is_another_user', task_id: taskId }
        )
    return { refusal, task: null }
  }
  return { refusal: null, task }
}

/** A task explicitly created for or assigned to this user remains their work to manage. */
export async function authorizeTaskMutation(
  ctx: CanonicalAgentExecutorContext,
  taskId: string,
): Promise<string | null> {
  return (await readAuthorizedTaskMutationTarget(ctx, taskId)).refusal
}

async function readTaskUpdateAdvice(
  ctx: CanonicalAgentExecutorContext,
  actor: TaskAgreementBeforeActionInput['actor'],
  taskId: string,
) {
  const { readDevelopmentKnowledgeBeforeAction } = await import('../../../../services/read-adapters/DevelopmentKnowledgeBeforeAction')
  return readDevelopmentKnowledgeBeforeAction(ctx.db, {
    action: 'task_update', actor, taskId,
    turnId: ctx.input.runtime?.chatTurnId ?? undefined,
  })
}

export async function executeCanonicalAgentTaskMutationTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, parsed } = ctx
  if (input.toolName !== 'task_update' && input.toolName !== 'task_delete') return null
  if (!input.userId)
    return ownRefusal('Task mutation requires an authenticated requesting user.')

  const payload = parsed.data as TaskMutationPayload
  const idempotencyKey = canonicalTaskMutationIdempotencyKey(input, payload)
  if (!idempotencyKey) {
    return ownRefusal('Task mutation requires durable session, run, and step identity.')
  }
  const target = await readAuthorizedTaskMutationTarget(ctx, payload.task_id)
  if (target.task === null) return target.refusal

  if (
    input.toolName === 'task_update' &&
    payload.assignee_user_profile_id != null &&
    payload.assigned_agent_id != null
  ) {
    return ownRefusal('A task may be assigned to a user or an AI employee, not both.')
  }

  const linkRefusal = input.toolName === 'task_update' ? await refusedTaskLink(ctx.db, input.tenantId, payload) : undefined
  if (linkRefusal) return ownRefusal(linkRefusal)

  const protectedText = input.toolName === 'task_update'
    ? await protectCredentialsInWorkspaceText(ctx, { title: payload.title, description: payload.description })
    : { fields: { title: payload.title, description: payload.description }, replaced: false }
  const updatePayload = {
    task_id: payload.task_id,
    ...(payload.title !== undefined ? { title: protectedText.fields.title } : {}),
    ...(payload.description !== undefined ? { description: protectedText.fields.description } : {}),
    ...(payload.due_date !== undefined ? { due_date: payload.due_date } : {}),
    ...(payload.priority !== undefined ? { priority: payload.priority } : {}),
    ...(payload.board_id !== undefined ? { board_id: payload.board_id } : {}),
    ...(payload.assignee_user_profile_id !== undefined
      ? { assignee_user_profile_id: payload.assignee_user_profile_id }
      : {}),
    ...(payload.assigned_agent_id !== undefined
      ? { assigned_agent_id: payload.assigned_agent_id }
      : {}),
    ...(payload.ai_assignment_mode !== undefined
      ? { ai_assignment_mode: payload.ai_assignment_mode }
      : {}),
    ...(payload.ai_routing_keys !== undefined ? { ai_routing_keys: payload.ai_routing_keys } : {}),
    ...Object.fromEntries((['contact_id', 'company_id', 'initiative_id', 'start_date', 'effort_minutes', 'waiting_reason', 'blocked_reason'] as const)
      .filter(key => payload[key] !== undefined).map(key => [key, payload[key]])),
  }
  if (input.toolName === 'task_update' && Object.keys(updatePayload).length === 1) {
    return ownRefusal('Task update requires at least one field to change.')
  }

  const agreementAdvice = input.toolName === 'task_update'
    ? await readTaskUpdateAdvice(ctx, { tenantId: input.tenantId, userId: input.userId }, payload.task_id)
    : undefined
  const traceId = randomUUID()
  const ownerChatDelete =
    input.toolName === 'task_delete' &&
    Boolean(input.runtime?.chatThreadId?.trim()) &&
    Boolean(input.runtime?.chatTurnId?.trim())
  const result = await coreEngine.execute(
    {
      source: 'chat',
      lane: 'execution',
      tenant_id: input.tenantId,
      actor: ownerChatDelete
        ? { type: 'user', id: input.userId }
        : { type: 'agent', id: input.agentId },
      principal_type: ownerChatDelete ? 'human' : 'agent',
      principal_id: ownerChatDelete ? input.userId : input.agentId,
      thread_id: ownerChatDelete ? (input.runtime?.chatThreadId ?? undefined) : undefined,
      active_hat_id: input.runtime?.activeHatId ?? null,
      idempotency_key: idempotencyKey,
      raw_intent: {
        intent: input.toolName === 'task_update' ? 'tasks.update' : 'tasks.delete',
        payload: input.toolName === 'task_update' ? { ...updatePayload, ...(payload.expected_task_updated_at ? { expected_updated_at: payload.expected_task_updated_at } : {}) } : { task_id: payload.task_id },
      },
    },
    {
      traceId,
      authenticatedTenantId: input.tenantId,
      authenticatedUserId: ownerChatDelete ? input.userId : undefined,
      authenticatedChatTurnId: ownerChatDelete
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

  const expectedType =
    input.toolName === 'task_update' ? 'tasks.update.result' : 'tasks.delete.result'
  const output = (Array.isArray(result.data) ? result.data : []).find(
    (item: any) => item && typeof item === 'object' && item.type === expectedType
  ) as { task?: Record<string, unknown>; task_id?: unknown } | undefined
  const returnedId = input.toolName === 'task_update' ? output?.task?.id : output?.task_id
  if (
    result.status !== 'success' ||
    result.execution?.status === 'error' ||
    returnedId !== payload.task_id
  ) {
    if ((result.errors?.[0]?.details as { name?: unknown } | undefined)?.name === 'ConflictError')
      return occError('This task was changed while this change was being prepared. Nothing was changed. Read the record first, then change it.')
    return executionError(
      result.errors?.[0]?.message ||
        (result.status === 'success'
          ? `Task ${input.toolName === 'task_update' ? 'update' : 'delete'} returned no matching Task ID.`
          : 'Task mutation failed.'),
      agreementAdvice ? { agreement_advice: agreementAdvice } : undefined,
    )
  }
  const noEffect = result.execution?.status === 'noop' || result.execution?.mutation_count === 0
  return JSON.stringify({
    status: input.toolName === 'task_update' ? (noEffect ? 'executed_no_effect' : 'updated') : 'deleted',
    task_id: payload.task_id,
    ...(agreementAdvice ? { agreement_advice: agreementAdvice } : {}),
    ...(protectedText.replaced ? { credential_notice: 'Credential values were replaced with references.' } : {}),
    record_ref: `task:${payload.task_id}`,
    ...(input.toolName === 'task_update' ? {
      display_labels: writeDisplayNames(output?.task?.title),
      what: 'task', where: `task:${payload.task_id}`, id: payload.task_id,
      outcome: noEffect ? 'executed_no_effect' : 'executed',
      state_after: Object.fromEntries(
        [...Object.keys(updatePayload).filter(key => key !== 'task_id'), 'updated_at']
          .filter(key => output?.task && key in output.task)
          .map(key => [key, output!.task![key]])
      ),
      transition: noEffect ? 'none' : 'updated',
    } : { display_labels: writeDisplayNames(target.task.title) }),
  })
}
