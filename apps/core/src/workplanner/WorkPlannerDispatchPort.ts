import type {
  WorkPlannerExecutionPool,
  WorkPlannerNodeType,
  WorkPlannerSliceContract,
} from './types'

export interface WorkPlannerDispatchRequest {
  tenant_id: string
  user_id?: string | null
  run_id: string
  node_id: string
  node_key: string
  node_type: WorkPlannerNodeType
  execution_pool: Exclude<WorkPlannerExecutionPool, 'coordinator'>
  lease_owner: string
  lease_generation: string
  slice: WorkPlannerSliceContract
  ingress_release_sha: string
}

export interface WorkPlannerDispatchReceipt {
  dispatch_id: string
  dispatched_at: string
}

/**
 * Transport boundary for specialized WorkPlanner pools. The durable node row
 * remains the execution owner; BullMQ or another runtime is only a delivery
 * adapter behind this port.
 */
export interface WorkPlannerDispatchPort {
  dispatch(request: WorkPlannerDispatchRequest): Promise<WorkPlannerDispatchReceipt>
}
