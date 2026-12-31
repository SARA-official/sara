import type { RuntimeEnvironment } from '../../config/runtimeEnvironment'
import type { WorkPlannerNodeExecutionResult } from '../types'
import type {
  WorkPlannerPoolExecutionInput,
  WorkPlannerPoolExecutionPort,
} from './WorkPlannerPoolProcessor'

export interface WorkPlannerDispatchedExecutionServicePort {
  executeDispatchedNode(input: {
    tenantId: string
    runId: string
    nodeId: string
    leaseOwner: string
    leaseGeneration: string
    sliceDeadlineAt: Date
    signal: AbortSignal
    workerEnvironment: RuntimeEnvironment
    workerReleaseSha: string
    ingressReleaseSha: string
  }): Promise<WorkPlannerNodeExecutionResult>
}

/**
 * Resolves execution through WorkPlannerService's canonical executor registry.
 * It deliberately owns no node-type registry and performs no durable state
 * transition; the processor's coordinator adapter applies the fenced result.
 */
export class WorkPlannerPoolExecutionAdapter implements WorkPlannerPoolExecutionPort<WorkPlannerNodeExecutionResult> {
  constructor(private readonly service: WorkPlannerDispatchedExecutionServicePort) {}

  execute(input: WorkPlannerPoolExecutionInput): Promise<WorkPlannerNodeExecutionResult> {
    return this.service.executeDispatchedNode({
      tenantId: input.job.tenant_id,
      runId: input.job.run_id,
      nodeId: input.job.node_id,
      leaseOwner: input.job.node_lease_owner,
      leaseGeneration: input.job.node_lease_generation,
      sliceDeadlineAt: new Date(input.job.slice_deadline_at),
      signal: input.signal,
      workerEnvironment: input.workerEnvironment,
      workerReleaseSha: input.workerReleaseSha,
      ingressReleaseSha: input.job.ingress_release_sha,
    })
  }
}
