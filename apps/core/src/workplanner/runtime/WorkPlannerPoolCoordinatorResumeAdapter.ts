import type { WorkPlannerQueueOutboxService } from '../WorkPlannerQueueOutboxService'

export interface WorkPlannerPoolCoordinatorResumePort {
  resumeAfterNodeMutation(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeLeaseGeneration: string
    outcome: 'completed' | 'deferred' | 'failed'
  }): Promise<void>
}

/**
 * Re-enters the canonical coordinator through its durable queue outbox.
 * A Redis delivery failure leaves the intent pending for the existing outbox
 * recovery loop; no alternate scheduler is introduced.
 */
export class WorkPlannerPoolCoordinatorResumeAdapter implements WorkPlannerPoolCoordinatorResumePort {
  constructor(private readonly outbox: Pick<WorkPlannerQueueOutboxService, 'request'>) {}

  async resumeAfterNodeMutation(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeLeaseGeneration: string
    outcome: 'completed' | 'deferred' | 'failed'
  }): Promise<void> {
    await this.outbox.request({
      tenantId: input.tenantId,
      runId: input.runId,
      intentKey: ['pool', input.nodeId, input.nodeLeaseGeneration, input.outcome].join(':'),
      trigger: 'recover',
    })
  }
}
