import type { RuntimeEnvironment } from '../../config/runtimeEnvironment'
import type {
  WorkPlannerDispatchPort,
  WorkPlannerDispatchReceipt,
  WorkPlannerDispatchRequest,
} from '../WorkPlannerDispatchPort'
import type { WorkPlannerNodeType } from '../types'
import {
  WorkPlannerBoundedPoolDispatcher,
  type WorkPlannerPoolQueueTransport,
} from './WorkPlannerPoolDispatcher'
import type { WorkPlannerLogicalPool } from './WorkPlannerPoolSettings'

const SYNTHESIS_NODE_TYPES = new Set<WorkPlannerNodeType>([
  'answer_synthesis',
  'evidence_synthesize',
])

export function logicalPoolForWorkPlannerDispatch(
  request: Pick<WorkPlannerDispatchRequest, 'execution_pool' | 'node_type'>
): WorkPlannerLogicalPool {
  if (request.execution_pool === 'model' && SYNTHESIS_NODE_TYPES.has(request.node_type)) {
    return 'synthesis'
  }
  return request.execution_pool
}

/**
 * Bridges the canonical WorkPlanner dispatch port to the bounded BullMQ
 * transport. Durable node ownership and attempt accounting stay in
 * WorkPlannerService; this adapter only performs idempotent delivery.
 */
export class WorkPlannerPoolDispatchAdapter implements WorkPlannerDispatchPort {
  constructor(
    private readonly dependencies: {
      runtimeEnvironment: RuntimeEnvironment
      transport: WorkPlannerPoolQueueTransport
      now?: () => number
    }
  ) {}

  async dispatch(request: WorkPlannerDispatchRequest): Promise<WorkPlannerDispatchReceipt> {
    const dispatcher = new WorkPlannerBoundedPoolDispatcher({
      runtimeEnvironment: this.dependencies.runtimeEnvironment,
      ingressReleaseSha: request.ingress_release_sha,
      transport: this.dependencies.transport,
      now: this.dependencies.now,
    })
    const result = await dispatcher.dispatch({
      tenant_id: request.tenant_id,
      user_id: request.user_id ?? null,
      run_id: request.run_id,
      node_id: request.node_id,
      logical_pool: logicalPoolForWorkPlannerDispatch(request),
      node_lease_owner: request.lease_owner,
      node_lease_generation: request.lease_generation,
      slice_deadline_at: request.slice.deadline_at,
    })
    return {
      dispatch_id: result.jobId,
      dispatched_at: new Date(this.dependencies.now?.() ?? Date.now()).toISOString(),
    }
  }
}
