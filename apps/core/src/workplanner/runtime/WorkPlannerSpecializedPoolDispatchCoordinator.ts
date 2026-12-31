import type {
  WorkPlannerDispatchPort,
  WorkPlannerDispatchReceipt,
  WorkPlannerDispatchRequest,
} from '../WorkPlannerDispatchPort'

export interface WorkPlannerDispatchAuthority {
  markNodeDispatched(input: {
    tenantId: string
    runId: string
    nodeId: string
    workerId: string
    leaseGeneration: string
  }): Promise<boolean>
  deferDispatchedNode(input: {
    tenantId: string
    runId: string
    nodeId: string
    leaseOwner: string
    leaseGeneration: string
    checkpoint: Record<string, unknown>
    reason: 'dispatch_delivery_failed'
    resumeAt: Date
  }): Promise<unknown>
}

export type WorkPlannerSpecializedPoolDispatchResult =
  | { status: 'dispatched'; receipt: WorkPlannerDispatchReceipt }
  | { status: 'stale' }
  | { status: 'deferred'; retry_after_ms: number; attempt_consumed: false }

/**
 * Performs the narrow coordinator-side handoff for an already claimed node.
 *
 * The durable owner/generation transition happens before transport delivery.
 * A delivery failure is converted back to a retry without consuming the
 * WorkPlanner attempt. A process crash in the small post-transition window is
 * handled by dispatched-lease recovery in WorkPlannerService.
 */
export class WorkPlannerSpecializedPoolDispatchCoordinator {
  constructor(
    private readonly dependencies: {
      authority: WorkPlannerDispatchAuthority
      dispatchPort: WorkPlannerDispatchPort
      deliveryRetryMs?: number
      now?: () => number
    }
  ) {}

  async dispatch(
    request: WorkPlannerDispatchRequest & { checkpoint: Record<string, unknown> }
  ): Promise<WorkPlannerSpecializedPoolDispatchResult> {
    const marked = await this.dependencies.authority.markNodeDispatched({
      tenantId: request.tenant_id,
      runId: request.run_id,
      nodeId: request.node_id,
      workerId: request.lease_owner,
      leaseGeneration: request.lease_generation,
    })
    if (!marked) return { status: 'stale' }

    try {
      return {
        status: 'dispatched',
        receipt: await this.dependencies.dispatchPort.dispatch(request),
      }
    } catch {
      const retryAfterMs = Math.max(
        100,
        Math.min(this.dependencies.deliveryRetryMs ?? 1_000, 60_000)
      )
      await this.dependencies.authority.deferDispatchedNode({
        tenantId: request.tenant_id,
        runId: request.run_id,
        nodeId: request.node_id,
        leaseOwner: request.lease_owner,
        leaseGeneration: request.lease_generation,
        checkpoint: request.checkpoint,
        reason: 'dispatch_delivery_failed',
        resumeAt: new Date((this.dependencies.now?.() ?? Date.now()) + retryAfterMs),
      })
      return {
        status: 'deferred',
        retry_after_ms: retryAfterMs,
        attempt_consumed: false,
      }
    }
  }
}
