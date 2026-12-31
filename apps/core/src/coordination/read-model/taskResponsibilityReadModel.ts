import {
  TASK_RESPONSIBILITY_READ_MODEL_VERSION,
  TeamReadModelError,
  type TaskResponsibilityReadDto,
  type TeamReadAuthorizationContext,
} from './contracts'
import type { TaskResponsibilityMandateReadPort, TeamReadAuthorizationPort } from './ports'
import { SharedWorkResponsibilityError } from '../shared-work'
import type { AgentSessionService } from '../../services/AgentSessionService'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function requireUuid(value: string, field: string): string {
  if (!UUID.test(value)) {
    throw new TeamReadModelError('READ_MODEL_INVALID_QUERY', `${field} must be a UUID.`)
  }
  return value.toLowerCase()
}

/** One serializer for operator and SARA Task reads; source coverage is never a global verdict. */
export function projectTaskSessionEvidence(input: {
  readonly tenantId: string
  readonly taskRef: `task:${string}`
  readonly mandate: TaskResponsibilityReadDto['mandate']
  readonly observed: Awaited<ReturnType<AgentSessionService['inspectTaskSessionEvidence']>> | null
}) {
  const sourceForKind = {
    active_run: 'agent_session_run',
    durable_queue: 'agent_session_pending_event',
    typed_wait: 'wait_request',
    recovery: 'agent_session_step',
    deliberate_park: 'agent_session',
  } as const
  const evidence = (input.observed?.evidence ?? []).map((item) => {
    if (!(item.kind in sourceForKind)) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        'Unexpected evidence outside the AgentSession source slice.'
      )
    }
    return {
      ...item,
      source: sourceForKind[item.kind as keyof typeof sourceForKind],
    }
  })
  return {
    schemaVersion: 'task_agent_session_evidence.v1' as const,
    tenantId: input.tenantId,
    taskRef: input.taskRef,
    responsibilityRef: input.mandate?.responsibilityRef ?? null,
    responsibleEmployeeId: input.mandate?.responsibleEmployeeId ?? null,
    mandateVersion: input.mandate?.mandateVersion ?? null,
    observedAt: input.observed?.observedAt ?? new Date().toISOString(),
    scope: 'partial' as const,
    coveredSources: [
      'agent_session',
      'agent_session_run',
      'agent_session_pending_event',
      'agent_session_step',
      'wait_request',
    ] as const,
    pendingSources: ['P19_assignment', 'monitor', 'decision'] as const,
    globalLiveness: 'not_assessed' as const,
    evidence,
  }
}

/** Reads only the explicit persisted mandate. Liveness needs a separate truthful Task source. */
export class TaskResponsibilityReadModelService {
  constructor(
    private readonly options: {
      readonly authorization: TeamReadAuthorizationPort
      readonly mandates: TaskResponsibilityMandateReadPort
      readonly sessions?: Pick<AgentSessionService, 'inspectTaskSessionEvidence'>
    }
  ) {}

  async read(
    context: TeamReadAuthorizationContext,
    taskId: string
  ): Promise<TaskResponsibilityReadDto> {
    const tenantId = requireUuid(context.tenantId, 'authenticated tenant')
    const normalizedTaskId = requireUuid(taskId, 'taskId')
    if (!context.actorId || !context.actorId.trim()) {
      throw new TeamReadModelError('READ_MODEL_UNAUTHORIZED', 'Authenticated actor is required.')
    }
    if (
      !(await this.options.authorization.canRead({
        ...context,
        tenantId,
        subject: { kind: 'task_responsibility', taskId: normalizedTaskId },
      }))
    ) {
      throw new TeamReadModelError(
        'READ_MODEL_UNAUTHORIZED',
        'Actor is not authorized to inspect this tenant Task responsibility.'
      )
    }

    let result: Awaited<
      ReturnType<TaskResponsibilityMandateReadPort['loadTaskResponsibilityMandate']>
    >
    try {
      result = await this.options.mandates.loadTaskResponsibilityMandate({
        tenantId,
        taskId: normalizedTaskId,
      })
    } catch (error) {
      if (error instanceof SharedWorkResponsibilityError) {
        throw new TeamReadModelError('READ_MODEL_INVALID_SOURCE', error.message)
      }
      throw error
    }
    if (!result.taskExists) {
      throw new TeamReadModelError('READ_MODEL_NOT_FOUND', 'Task is not visible.')
    }
    const mandate = result.mandate
    if (
      mandate &&
      (mandate.tenantId.toLowerCase() !== tenantId ||
        mandate.scope.taskRef.toLowerCase() !== `task:${normalizedTaskId}`)
    ) {
      throw new TeamReadModelError(
        'READ_MODEL_TENANT_MISMATCH',
        'Persisted Task responsibility crossed its authorized tenant or Task scope.'
      )
    }

    return {
      schemaVersion: TASK_RESPONSIBILITY_READ_MODEL_VERSION,
      tenantId,
      taskRef: `task:${normalizedTaskId}`,
      mandate: mandate
        ? {
            responsibilityRef: mandate.responsibilityRef,
            responsibleEmployeeId: mandate.responsibleEmployeeId,
            mandateVersion: mandate.mandateVersion,
          }
        : null,
    }
  }

  /** A source-labelled slice, not the held global Task coordination/liveness verdict. */
  async readSessionEvidence(context: TeamReadAuthorizationContext, taskId: string) {
    const current = await this.read(context, taskId)
    const mandate = current.mandate
    let observed: Awaited<ReturnType<AgentSessionService['inspectTaskSessionEvidence']>> | null =
      null
    try {
      observed = mandate
        ? (await this.options.sessions?.inspectTaskSessionEvidence({
            tenantId: current.tenantId,
            taskId: current.taskRef.slice('task:'.length),
            responsibleEmployeeId: mandate.responsibleEmployeeId,
          })) ?? null
        : null
    } catch (error) {
      if (error instanceof SharedWorkResponsibilityError) {
        throw new TeamReadModelError('READ_MODEL_INVALID_SOURCE', error.message)
      }
      throw error
    }
    if (mandate && !observed) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        'AgentSession evidence source is unavailable.'
      )
    }
    if (mandate) {
      const after = await this.read(context, taskId)
      if (
        after.mandate?.mandateVersion !== mandate.mandateVersion ||
        after.mandate?.responsibleEmployeeId !== mandate.responsibleEmployeeId ||
        after.mandate?.responsibilityRef !== mandate.responsibilityRef
      ) {
        throw new TeamReadModelError(
          'READ_MODEL_INVALID_SOURCE',
          'Task responsibility changed while AgentSession evidence was read.'
        )
      }
    }
    return projectTaskSessionEvidence({
      tenantId: current.tenantId,
      taskRef: current.taskRef,
      mandate,
      observed,
    })
  }
}
