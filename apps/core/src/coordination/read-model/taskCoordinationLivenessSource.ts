import {
  SharedWorkResponsibilityError,
  assertSharedWorkResponsibilityBinding,
  assertSharedWorkRuntimeId,
  type SharedWorkResponsibilityReadPort,
} from '../shared-work'
import type { AgentSessionService } from '../../services/AgentSessionService'
import {
  TeamReadModelError,
  type TaskCoordinationBaseProjectionSource,
  type TaskCoordinationProjectionSource,
} from './contracts'
import type { TeamReadModelSourcePort } from './ports'

export type TaskCoordinationBaseSourcePort = Omit<
  TeamReadModelSourcePort,
  'loadTaskCoordination'
> & {
  loadTaskCoordination(input: {
    readonly tenantId: string
    readonly taskId: string
  }): Promise<TaskCoordinationBaseProjectionSource | null>
}

/**
 * Thin read composition over existing owners. It stores nothing and does not make a task route
 * reachable; a caller must explicitly install it into an already-authorized read-model service.
 */
export class TaskCoordinationLivenessSourcePort implements TeamReadModelSourcePort {
  constructor(
    private readonly base: TaskCoordinationBaseSourcePort,
    private readonly responsibilities: SharedWorkResponsibilityReadPort,
    private readonly sessions: Pick<AgentSessionService, 'inspectTaskLiveness'>
  ) {}

  loadOverview(
    input: Parameters<TeamReadModelSourcePort['loadOverview']>[0]
  ): ReturnType<TeamReadModelSourcePort['loadOverview']> {
    return this.base.loadOverview(input)
  }

  loadMailbox(
    input: Parameters<TeamReadModelSourcePort['loadMailbox']>[0]
  ): ReturnType<TeamReadModelSourcePort['loadMailbox']> {
    return this.base.loadMailbox(input)
  }

  async loadTaskCoordination(input: {
    readonly tenantId: string
    readonly taskId: string
  }): Promise<TaskCoordinationProjectionSource | null> {
    assertSharedWorkRuntimeId(input.taskId, 'taskId')
    const source = await this.base.loadTaskCoordination(input)
    if (!source) return null
    if (source.tenantId !== input.tenantId) {
      throw new TeamReadModelError(
        'READ_MODEL_TENANT_MISMATCH',
        'Task coordination base source crossed tenants.'
      )
    }
    const taskRef = `task:${input.taskId}` as const
    if (source.taskRef !== taskRef) {
      throw new TeamReadModelError(
        'READ_MODEL_INVALID_SOURCE',
        'Task coordination base source does not match the requested task.'
      )
    }

    const binding = await this.responsibilities.loadTaskResponsibility({
      tenantId: input.tenantId,
      taskRef,
    })
    if (!binding) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_MANDATE_MISSING',
        'Shared-work authority returned no responsibility mandate for this task.'
      )
    }
    const observedAt = new Date()
    assertSharedWorkResponsibilityBinding(binding, observedAt)
    if (binding.mandate.tenantId !== input.tenantId) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_TENANT_MISMATCH',
        'Shared-work responsibility crossed the requested tenant.'
      )
    }
    if (binding.mandate.scope.taskRef !== taskRef) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_SCOPE_MISMATCH',
        'Shared-work responsibility does not cover the requested task.'
      )
    }
    if (binding.mandate.responsibleEmployeeId !== source.responsibleEmployeeId) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_SCOPE_MISMATCH',
        'Shared-work responsibility does not match the task coordination owner.'
      )
    }
    const liveness = await this.sessions.inspectTaskLiveness({ binding, observedAt })
    return { ...source, liveness }
  }

  loadSubprocess(
    input: Parameters<TeamReadModelSourcePort['loadSubprocess']>[0]
  ): ReturnType<TeamReadModelSourcePort['loadSubprocess']> {
    return this.base.loadSubprocess(input)
  }

  loadClaimCandidates(
    input: Parameters<TeamReadModelSourcePort['loadClaimCandidates']>[0]
  ): ReturnType<TeamReadModelSourcePort['loadClaimCandidates']> {
    return this.base.loadClaimCandidates(input)
  }
}
