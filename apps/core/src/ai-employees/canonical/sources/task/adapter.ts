import { incomingHandover } from '../../../../coordination/delegation/handover'
import { policyDeniedError } from '../../tools/executor/errors'
import { getDatabase } from '../../../../config/database'
import type { ChatMessage } from '../../../../ai-runtime/messages/chatTurnTypes'
import { executeCanonicalAgentTool, type CanonicalAgentExecutorInput } from '../../tools/executor'
import {
  loadCanonicalAgentContext,
  type CanonicalAgentContextBundle,
  type CanonicalAgentContextLoadInput,
} from './context'
import { renderCanonicalAgentPrompt } from './prompt'
import { resolveCanonicalAgentLoopPrincipal } from '../runPrincipal'
import {
  resolveCanonicalAgentToolSurface,
  upgradeCanonicalAgentToolErrorForAgent,
} from '../../tools'
import type { CanonicalAgentSourceAdapter } from '../types'
import { sql } from 'kysely'
import {
  agentWorkspaceEnabled,
  isAgentWorkspaceCodeRoute,
  readAgentRunTestAttribution,
  type AgentWorkspaceRoute,
} from '../../runtime/agentWorkspaceRouting'
import { renderTaskMemoryForModel } from '../chat/chatMemoryModelView'

type Db = ReturnType<typeof getDatabase>
type TaskRunContext = CanonicalAgentContextBundle & {
  agentWorkspaceRoute?: AgentWorkspaceRoute
  creationTestAttribution?: ReturnType<typeof readAgentRunTestAttribution>
}

/** Only a committed, owner-bound Chat task-creation receipt can supply these Task run fields. */
async function originatingChatFields(
  context: CanonicalAgentContextBundle,
  db: Db
): Promise<Pick<TaskRunContext, 'agentWorkspaceRoute' | 'creationTestAttribution'>> {
  const userId = resolveCanonicalAgentLoopPrincipal({ context })?.authUserId
  const creatorAgentId = context.task.created_by_agent_id
  const inheritRoute = Boolean(userId) && agentWorkspaceEnabled()
  if (!inheritRoute && !creatorAgentId) return {}
  // Match receipt candidates once before joining runs. Skip the JSON scan when the actor owns no threads.
  const rows = await db
    .with(cte => cte('owned_threads').materialized(), qb => qb
      .selectFrom('chat_threads')
      .select(['id', 'tenant_id', 'owner_user_id'])
      .where('tenant_id', '=', context.tenantId)
      .$if(Boolean(userId), qb => qb.where('owner_user_id', '=', userId!)))
    .with(cte => cte('receipt_steps').materialized(), qb => qb
      .selectFrom('agent_session_step as step')
      .select(['step.run_id', 'step.session_id', 'step.tenant_id', 'step.result_json'])
      .where('step.tenant_id', '=', context.tenantId)
      .where('step.tool_key', '=', 'task_create')
      .where('step.status', '=', 'completed')
      .where('step.result_status', '=', 'success')
      .where(eb => eb.exists(eb.selectFrom('owned_threads').select('id')))
      .where(sql<boolean>`step.result_json::text like ${'%' + context.taskId + '%'}`))
    .selectFrom('receipt_steps as step')
    .innerJoin('agent_session_run as run', join => join.onRef('run.id', '=', 'step.run_id').onRef('run.tenant_id', '=', 'step.tenant_id').onRef('run.session_id', '=', 'step.session_id'))
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'run.session_id').onRef('session.tenant_id', '=', 'run.tenant_id'))
    .innerJoin('chat_turn as turn', join => join.onRef('turn.id', '=', 'run.chat_turn_id').onRef('turn.tenant_id', '=', 'run.tenant_id').onRef('turn.agent_session_id', '=', 'run.session_id'))
    .innerJoin('owned_threads as thread', join => join.onRef('thread.id', '=', 'turn.thread_id').onRef('thread.tenant_id', '=', 'turn.tenant_id'))
    .select(['step.result_json', 'run.tool_scope_snapshot_json'])
    .where('session.source_entity_type', '=', 'chat_thread')
    .whereRef('session.source_entity_id', '=', 'thread.id')
    .$if(Boolean(userId), qb => qb.where('turn.requested_by_user_id', '=', userId!))
    // A headless run can retain its TEST label using its creating agent and the originating
    // thread's owner. It does not get the Chat's routing or acting-user authority.
    .$if(!userId, qb => qb
      .whereRef('turn.requested_by_user_id', '=', 'thread.owner_user_id')
      .where('session.agent_id', '=', creatorAgentId!))
    .execute()
  const routes: Array<TaskRunContext['agentWorkspaceRoute']> = []
  const attributions: Array<TaskRunContext['creationTestAttribution']> = []
  for (const row of rows) {
    let receipt: any = row.result_json?.tool_result
    if (typeof receipt === 'string') { try { receipt = JSON.parse(receipt) } catch { continue } }
    if (receipt?.task?.id !== context.taskId || receipt?.task_create_postconditions?.created !== true) continue
    const snapshot = row.tool_scope_snapshot_json
    const route = snapshot?.agentWorkspaceRoute
    routes.push(inheritRoute && isAgentWorkspaceCodeRoute(route) ? route : undefined)
    attributions.push(readAgentRunTestAttribution(snapshot))
  }
  const [route] = routes
  const [attribution] = attributions
  return {
    agentWorkspaceRoute: route && routes.every(candidate => JSON.stringify(candidate) === JSON.stringify(route))
      ? route : undefined,
    creationTestAttribution: attribution && attributions.every(candidate =>
      candidate?.origin === attribution.origin && candidate?.test_actor === attribution.test_actor)
      ? attribution : undefined,
  }
}

export function getTaskToolCapabilities(context: CanonicalAgentContextBundle) {
  return {
    ...(context.tool_capabilities ?? {}),
    // Calendar tools act as the principal; a displayed assignee profile is not one.
    hasActiveUser:
      context.principal !== undefined
        ? Boolean(resolveCanonicalAgentLoopPrincipal({ context }))
        : Boolean(context.currentInteraction?.id),
  }
}

function buildTaskWakeMessage(
  context: CanonicalAgentContextBundle,
  reason: string,
  previousSnapshotAt: Date | null
): string {
  if (!previousSnapshotAt) {
    return `SYSTEM WAKEUP: You have been assigned a new task. Reason: ${reason}. Please review the context and begin work.`
  }

  const previousSnapshotTime = previousSnapshotAt.getTime()
  const newComments = context.comments.filter(
    (comment) =>
      new Date(comment.created_at).getTime() > previousSnapshotTime &&
      comment.author_agent_id !== context.agent?.id &&
      comment.author_agent_id !== context.task.assigned_agent_id
  )
  const newHistory = context.history.filter(
    (historyItem) => new Date(historyItem.created_at).getTime() > previousSnapshotTime
  )

  const commentLines = [`- included=0 total=${newComments.length} omitted=${newComments.length} comment bodies here; use the current Task context or workspace_read task detail task:${context.taskId}, then page next.`]
  const historyLines = [`- included=0 total=${newHistory.length} omitted=${newHistory.length} activity records here; use the same Task detail continuation.`]

  return [
    `SYSTEM WAKEUP: You are returning to this task. Reason: ${reason}. Since your last session at ${previousSnapshotAt.toISOString()}, the following updates occurred:`,
    '',
    'New Comments:',
    ...commentLines,
    '',
    'Recent Activity/Changes:',
    ...historyLines,
    '',
    'Please review these updates and continue your work. Address any human feedback immediately.',
  ].join('\n')
}

function resolveTaskSurface(context: CanonicalAgentContextBundle) {
  return resolveCanonicalAgentToolSurface({
    sourceType: 'task',
    tenantId: context.tenantId,
    capabilities: getTaskToolCapabilities(context),
  })
}

export const canonicalAgentTaskAdapter: CanonicalAgentSourceAdapter<CanonicalAgentContextBundle> = {
  sourceType: 'task' as const,
  async loadContext(input: CanonicalAgentContextLoadInput, db: Db = getDatabase()) {
    const context = await loadCanonicalAgentContext(input, db)
    Object.assign(context, await originatingChatFields(context, db))
    return context
  },
  renderPrompt(input: { context: CanonicalAgentContextBundle; requestedByUserId?: string | null; maxPromptBytes?: number }) {
    const toolDefinitions = resolveCanonicalAgentToolSurface({
      sourceType: 'task',
      tenantId: input.context.tenantId,
      capabilities: getTaskToolCapabilities(input.context),
    }).tools
    return renderCanonicalAgentPrompt({
      context: input.context,
      requestedByUserId: input.requestedByUserId ?? null,
      toolDefinitions,
      maxPromptBytes: input.maxPromptBytes,
    })
  },
  getRunSnapshotFields(context) {
    const handover = incomingHandover(context)
    const { agentWorkspaceRoute, creationTestAttribution } = context as TaskRunContext
    return {
      ...(handover ? { delegation_handover: handover.receipt } : {}),
      run_principal: { user_id: resolveCanonicalAgentLoopPrincipal({ context })?.authUserId ?? null, basis: 'task_principal' },
      ...(agentWorkspaceRoute ? { agentWorkspaceRoute } : {}),
      ...creationTestAttribution,
    }
  },
  getToolDefinitions(input: CanonicalAgentContextBundle) {
    return resolveTaskSurface(input).tools
  },
  getWithheldTools(input: CanonicalAgentContextBundle) {
    return resolveTaskSurface(input).gatedTools
  },
  async executeTool(input: CanonicalAgentExecutorInput) {
    // A Task may use the one mail writer, but cannot acquire the Chat tool's mailbox/settings
    // mutation branches. Refuse those requests before the executor can read or call a model.
    if (input.toolName === 'email_draft_create') {
      const payload = input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)
        ? input.payload as Record<string, unknown> : null
      if (!payload || (payload.mode !== undefined && payload.mode !== 'preview') || Object.hasOwn(payload, 'writing_rule')) {
        return upgradeCanonicalAgentToolErrorForAgent(policyDeniedError('Tasks use the mail writer in preview mode only. Draft creation and writing-rule changes require their existing user action.'))
      }
      input = { ...input, payload: { ...payload, mode: 'preview' } }
    }
    // A new contributor can arrive between loading the context and dispatch. The
    // existing task author check is server-owned and shared by all tools.
    if (input.userId && input.runtime?.mailAccessCheck) {
      const refusal = await input.runtime.mailAccessCheck()
      if (refusal) input = { ...input, userId: null, runtime: { ...input.runtime, principalRefusal: refusal } }
    }
    return upgradeCanonicalAgentToolErrorForAgent(await executeCanonicalAgentTool(input))
  },
  buildInitialTranscript(
    context: CanonicalAgentContextBundle,
    reason: string,
    previousSnapshotAt: Date | null
  ): ChatMessage[] {
    return [
      {
        role: 'user',
        content: buildTaskWakeMessage(context, reason, previousSnapshotAt),
      },
      ...(context.memory_context ? [{ role: 'user' as const, content: renderTaskMemoryForModel(context.memory_context) }] : []),
    ]
  },
  async injectHiddenFields(input: CanonicalAgentContextBundle): Promise<Record<string, unknown>> {
    return {
      task_id: input.task.id,
      expected_task_updated_at: input.task.updated_at.toISOString(),
    }
  },
  async finalizeNoToolTurn(_input: CanonicalAgentContextBundle) {
    return { kind: 'continue' } as const
  },
}
