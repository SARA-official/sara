import { agentSessionScope, getCompanySetupSourceSession, getCompanySetupUnfinishedRun } from '../../../../db/repositories/agentSession'
import { sql } from 'kysely'

import { OperationError } from '../../../../utils/errors'
import type { RequestActorContext } from '../../../../services/logging/types'
import type { CanonicalAgentExecutorContext } from './shared'

const COMPANY_SETUP_RESULT_SCHEMA = 'company_setup_run.v1'

export interface CompanySetupTaskContext {
  taskId: string
  companyId: string
  creatorUserId: string
  sessionId: string
  runId: string
  actorContext: RequestActorContext
}

/**
 * Resolve the current server-owned Task/Setup binding shared by Setup readers and the findings
 * writer. This deliberately does not initialize source progress or construct CompanySetupService;
 * callers may do that only after this resolver returns a verified Setup Task.
 */
export async function resolveCompanySetupTaskContext(
  ctx: CanonicalAgentExecutorContext
): Promise<CompanySetupTaskContext | null> {
  const { tenantId, agentId, userId, runtime } = ctx.input
  // Ordinary readers may run without a task runtime. Do not impose task-run authority on them;
  // first identify whether the runtime session points at a Task with a persisted Setup marker.
  if (!runtime?.sessionId) return null

  const session = await getCompanySetupSourceSession(agentSessionScope(tenantId, ctx.db), { sessionId: runtime.sessionId })

  if (
    !session ||
    session.source_entity_type !== 'task' ||
    typeof session.source_entity_id !== 'string'
  ) {
    return null
  }

  const task = await ctx.db
    .selectFrom('task as task')
    .leftJoin('user_profiles as creator', (join) =>
      join
        .onRef('creator.id', '=', 'task.created_by_user_profile_id')
        .onRef('creator.tenant_id', '=', 'task.tenant_id')
    )
    .select([
      'task.id',
      'task.company_id',
      'task.assigned_agent_id',
      'creator.user_id as creator_user_id',
    ])
    .where('task.tenant_id', '=', tenantId)
    .where('task.id', '=', session.source_entity_id)
    .where('task.deleted_at', 'is', null)
    .executeTakeFirst()

  if (!task) return null

  const setupResult = await ctx.db
    .selectFrom('task_result as result')
    .select(['result.metadata_json'])
    .where('result.tenant_id', '=', tenantId)
    .where('result.task_id', '=', task.id)
    .where('result.deleted_at', 'is', null)
    .where(sql<boolean>`result.metadata_json ->> 'schema' = ${COMPANY_SETUP_RESULT_SCHEMA}`)
    .orderBy('result.created_at', 'desc')
    .limit(1)
    .executeTakeFirst()

  if (!setupResult) return null

  const run = runtime.runId
    ? await getCompanySetupUnfinishedRun(agentSessionScope(tenantId, ctx.db), { sessionId: runtime.sessionId, runId: runtime.runId })
    : undefined

  if (
    session.session_type !== 'task' ||
    session.agent_id !== agentId ||
    !runtime.runId ||
    session.active_run_id !== runtime.runId ||
    !run ||
    task.assigned_agent_id !== agentId
  ) {
    throw new OperationError(
      'Company Setup Task authority could not be verified.',
      'FORBIDDEN',
      403
    )
  }

  const metadata = setupResult.metadata_json
  if (
    !metadata ||
    typeof metadata !== 'object' ||
    metadata.schema !== COMPANY_SETUP_RESULT_SCHEMA ||
    typeof task.company_id !== 'string' ||
    task.company_id.length === 0 ||
    metadata.company_id !== task.company_id ||
    typeof task.creator_user_id !== 'string' ||
    task.creator_user_id.length === 0 ||
    metadata.started_by_user_id !== task.creator_user_id
  ) {
    throw new OperationError(
      'Company Setup Task authority could not be verified.',
      'FORBIDDEN',
      403
    )
  }

  return {
    taskId: task.id,
    companyId: task.company_id,
    creatorUserId: task.creator_user_id,
    sessionId: runtime.sessionId,
    runId: runtime.runId,
    actorContext: {
      traceId: runtime.stepId?.trim() || runtime.toolCallId?.trim() || runtime.runId,
      actorType: 'ai_employee',
      actorId: agentId,
      principalUserId: userId ?? null,
      source: 'company_setup_agent_tool',
      tenantId,
    },
  }
}
