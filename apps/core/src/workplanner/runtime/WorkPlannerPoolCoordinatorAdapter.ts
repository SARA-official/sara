import type { RuntimeEnvironment } from '../../config/runtimeEnvironment'
import type { WorkPlannerService } from '../WorkPlannerService'
import type { WorkPlannerNodeExecutionResult, WorkPlannerNodeSnapshot } from '../types'
import type {
  WorkPlannerPoolCoordinatorAuthority,
  WorkPlannerTenantExecutionBoundary,
} from './WorkPlannerPoolProcessor'
import type { WorkPlannerPoolCoordinatorResumePort } from './WorkPlannerPoolCoordinatorResumeAdapter'

interface DispatchedNodeLeaseInput {
  tenantId: string
  runId: string
  nodeId: string
  leaseOwner: string
  leaseGeneration: string
}

export interface WorkPlannerDispatchedNodeServicePort {
  assertDispatchedNodeLease(input: DispatchedNodeLeaseInput): Promise<WorkPlannerNodeSnapshot>
  renewDispatchedNodeLease(input: DispatchedNodeLeaseInput & { leaseMs: number }): Promise<boolean>
  completeDispatchedNodeExecution(
    input: DispatchedNodeLeaseInput & {
      result: WorkPlannerNodeExecutionResult
      workerEnvironment?: RuntimeEnvironment
      workerReleaseSha?: string
    }
  ): Promise<unknown>
  failDispatchedNodeExecution(
    input: DispatchedNodeLeaseInput & {
      error: unknown
      durationMs?: number
      ingressReleaseSha: string
      workerEnvironment: RuntimeEnvironment
      workerReleaseSha: string
    }
  ): Promise<WorkPlannerNodeSnapshot>
  deferDispatchedNode(
    input: DispatchedNodeLeaseInput & {
      checkpoint: Record<string, unknown>
      reason: 'pool_capacity' | 'slice_deadline_elapsed'
      resumeAt: Date
    }
  ): Promise<unknown>
}

export function workPlannerDispatchedNodeServicePort(
  service: WorkPlannerService
): WorkPlannerDispatchedNodeServicePort {
  return service
}

/**
 * Adapts specialized pool delivery back to the canonical WorkPlanner owner.
 *
 * Every durable read/mutation runs inside the verified tenant DB boundary and
 * is fenced again by the server-owned dispatched node row. The Bull payload is
 * never sufficient authority: a forged tenant/run/node/owner/generation tuple
 * cannot pass the WorkPlanner service's exact durable lease predicate.
 */
export class WorkPlannerPoolCoordinatorAdapter implements WorkPlannerPoolCoordinatorAuthority<WorkPlannerNodeExecutionResult> {
  constructor(
    private readonly dependencies: {
      service: WorkPlannerDispatchedNodeServicePort
      tenantBoundary: WorkPlannerTenantExecutionBoundary
      resumeCoordinator?: WorkPlannerPoolCoordinatorResumePort
      now?: () => number
    }
  ) {}

  async assertDispatchedLease(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeLeaseOwner: string
    nodeLeaseGeneration: string
    stage: 'before_execution' | 'before_completion'
  }): Promise<{ timeoutPolicy?: 'inactivity' | 'wall_clock' }> {
    const node = await this.withTenant(input.tenantId, () =>
      this.dependencies.service.assertDispatchedNodeLease(serviceLeaseInput(input))
    )
    return { timeoutPolicy: node.timeout_policy }
  }

  async renewDispatchedLease(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeLeaseOwner: string
    nodeLeaseGeneration: string
    leaseTtlMs: number
  }): Promise<boolean> {
    return this.withTenant(input.tenantId, () =>
      this.dependencies.service.renewDispatchedNodeLease({
        ...serviceLeaseInput(input),
        leaseMs: input.leaseTtlMs,
      })
    )
  }

  async completeDispatchedLease(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeLeaseOwner: string
    nodeLeaseGeneration: string
    result: WorkPlannerNodeExecutionResult
    ingressReleaseSha: string
    workerEnvironment: RuntimeEnvironment
    workerReleaseSha: string
  }): Promise<void> {
    await this.withTenant(input.tenantId, async () => {
      await this.dependencies.service.completeDispatchedNodeExecution({
        ...serviceLeaseInput(input),
        result: input.result,
        workerEnvironment: input.workerEnvironment,
        workerReleaseSha: input.workerReleaseSha,
      })
      await this.resumeCoordinator(input, 'completed')
    })
  }

  async failDispatchedLease(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeLeaseOwner: string
    nodeLeaseGeneration: string
    error: unknown
    durationMs: number
    ingressReleaseSha: string
    workerEnvironment: RuntimeEnvironment
    workerReleaseSha: string
  }): Promise<'failed' | 'retry_scheduled'> {
    return this.withTenant(input.tenantId, async () => {
      const node = await this.dependencies.service.failDispatchedNodeExecution({
        ...serviceLeaseInput(input),
        error: input.error,
        durationMs: input.durationMs,
        ingressReleaseSha: input.ingressReleaseSha,
        workerEnvironment: input.workerEnvironment,
        workerReleaseSha: input.workerReleaseSha,
      })
      await this.resumeCoordinator(input, 'failed')
      if (node.status !== 'failed' && node.status !== 'retry_scheduled') {
        throw new Error(`Unexpected dispatched failure status: ${node.status}`)
      }
      return node.status
    })
  }

  async deferDispatchedLeaseWithoutAttempt(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeLeaseOwner: string
    nodeLeaseGeneration: string
    reason: 'pool_capacity' | 'slice_deadline_elapsed'
    retryAfterMs: number
    consumesWorkPlannerAttempt: false
    semanticCoverageChanged: false
  }): Promise<void> {
    await this.withTenant(input.tenantId, async () => {
      const lease = serviceLeaseInput(input)
      const durable = await this.dependencies.service.assertDispatchedNodeLease(lease)
      await this.dependencies.service.deferDispatchedNode({
        ...lease,
        checkpoint: durable.checkpoint,
        reason: input.reason,
        resumeAt: new Date((this.dependencies.now?.() ?? Date.now()) + input.retryAfterMs),
      })
      await this.resumeCoordinator(input, 'deferred')
    })
  }

  private async resumeCoordinator(
    input: {
      tenantId: string
      runId: string
      nodeId: string
      nodeLeaseGeneration: string
    },
    outcome: 'completed' | 'deferred' | 'failed'
  ): Promise<void> {
    await this.dependencies.resumeCoordinator?.resumeAfterNodeMutation({
      tenantId: input.tenantId,
      runId: input.runId,
      nodeId: input.nodeId,
      nodeLeaseGeneration: input.nodeLeaseGeneration,
      outcome,
    })
  }

  private withTenant<TResult>(
    tenantId: string,
    operation: () => Promise<TResult>
  ): Promise<TResult> {
    return this.dependencies.tenantBoundary.run({ tenantId, userId: null }, operation)
  }
}

function serviceLeaseInput(input: {
  tenantId: string
  runId: string
  nodeId: string
  nodeLeaseOwner: string
  nodeLeaseGeneration: string
}): DispatchedNodeLeaseInput {
  return {
    tenantId: input.tenantId,
    runId: input.runId,
    nodeId: input.nodeId,
    leaseOwner: input.nodeLeaseOwner,
    leaseGeneration: input.nodeLeaseGeneration,
  }
}
