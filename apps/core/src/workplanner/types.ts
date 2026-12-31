export const WORKPLANNER_PLAN_VERSION_V1 = 'sara.workplanner.plan.v1'
export const WORKPLANNER_PLAN_VERSION = WORKPLANNER_PLAN_VERSION_V1
export const WORKPLANNER_PLAN_VERSION_V2 = 'sara.workplanner.plan.v2'
export const WORKPLANNER_RESULT_VERSION = 'sara.workplanner.result.v1'
export const WORKPLANNER_CONTINUATION_VERSION = 'sara.workplanner.continuation.v1'

export type WorkPlannerPlanVersion =
  | typeof WORKPLANNER_PLAN_VERSION_V1
  | typeof WORKPLANNER_PLAN_VERSION_V2

export type WorkPlannerBudgetProfile =
  | 'fast'
  | 'balanced'
  | 'deep'
  | 'forensic'
  | 'background_exhaustive'

export type WorkPlannerRunStatus =
  | 'queued'
  | 'planning'
  | 'running'
  | 'partial'
  | 'waiting_for_background'
  | 'waiting_for_user'
  | 'completed'
  | 'failed'
  | 'cancel_requested'
  | 'cancelled'
  | 'timed_out'

export type WorkPlannerNodeStatus =
  | 'queued'
  | 'dispatched'
  | 'running'
  | 'retry_scheduled'
  | 'waiting_for_background'
  | 'waiting_for_user'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'skipped'

export type WorkPlannerNodeType =
  | 'email_retrieval'
  | 'prepared_lookup'
  | 'entity_resolve'
  | 'provider_live_read'
  | 'provider_synced_read'
  | 'retrieval_sparse'
  | 'retrieval_dense'
  | 'retrieval_graph'
  | 'retrieval_rerank'
  | 'evidence_span_lookup'
  | 'evidence_synthesize'
  | 'extraction_job_start'
  | 'extraction_job_wait'
  | 'request_normalization'
  | 'source_partition'
  | 'candidate_discovery'
  | 'participant_verification'
  | 'attachment_discovery'
  | 'document_retrieval'
  | 'evidence_evaluation'
  | 'dossier_reduction'
  | 'answer_synthesis'
  | 'chat_delivery'
  | 'final_pack'

export type WorkPlannerCostClass = 'low' | 'medium' | 'high'
export type WorkPlannerLatencyClass = 'fast' | 'medium' | 'slow' | 'background'
export type WorkPlannerExecutionPool = 'coordinator' | 'database' | 'preparation' | 'model'
export type WorkPlannerEnvironment = RuntimeEnvironment
export type WorkPlannerEventCategory = 'liveness' | 'semantic_progress' | 'diagnostic' | 'terminal'
export type WorkPlannerProgressDisposition = 'progressed' | 'unchanged' | 'waiting' | 'backpressure'

export interface WorkPlannerNodePlanBase {
  node_key: string
  node_type: WorkPlannerNodeType
  depends_on?: string[]
  input: Record<string, unknown>
  required?: boolean
  priority?: number
  cost_class?: WorkPlannerCostClass
  latency_class?: WorkPlannerLatencyClass
  parallelizable?: boolean
  timeout_ms?: number
  max_attempts?: number
}

export interface WorkPlannerNodePlanV1 extends WorkPlannerNodePlanBase {
  execution_pool?: never
}

export interface WorkPlannerNodePlanV2 extends WorkPlannerNodePlanBase {
  execution_pool: WorkPlannerExecutionPool
}

export type WorkPlannerNodePlan = WorkPlannerNodePlanV1 | WorkPlannerNodePlanV2

interface WorkPlannerPlanBase {
  capability_id: string
  capability_version: string
  budget_profile: WorkPlannerBudgetProfile
  metadata?: Record<string, unknown>
}

export interface WorkPlannerPlanV1 extends WorkPlannerPlanBase {
  version: typeof WORKPLANNER_PLAN_VERSION_V1
  nodes: WorkPlannerNodePlanV1[]
}

export interface WorkPlannerPlanV2 extends WorkPlannerPlanBase {
  version: typeof WORKPLANNER_PLAN_VERSION_V2
  /**
   * The total-operation cost/work ceiling. Exhaustive background plans may
   * intentionally use null and continue across bounded worker slices until
   * complete, cancelled, or explicitly terminalized.
   */
  operation_deadline_at: string | null
  nodes: WorkPlannerNodePlanV2[]
}

export type WorkPlannerPlan = WorkPlannerPlanV1 | WorkPlannerPlanV2

export interface WorkPlannerDynamicChildNodePlan extends WorkPlannerNodePlanV2 {
  /**
   * Stable identity within one parent expansion. Retrying the same expansion
   * with the same node_key and expansion_key is idempotent.
   */
  expansion_key: string
}

export interface WorkPlannerNodeContinuation {
  version: typeof WORKPLANNER_CONTINUATION_VERSION
  token: string
  resume_at: string
  safe_state?: Record<string, unknown>
}

interface WorkPlannerNodeExecutionResultBase {
  /** Execution telemetry persisted by the existing fenced completion writer. */
  metrics?: Record<string, unknown>
  output: Record<string, unknown>
  coverage?: Record<string, unknown>
  safe_detail?: Record<string, unknown>
}

export type WorkPlannerNodeExecutionResult =
  | (WorkPlannerNodeExecutionResultBase & { status: 'completed' | 'waiting_for_user' })
  | (WorkPlannerNodeExecutionResultBase & {
      status: 'waiting_for_background'
      continuation: WorkPlannerNodeContinuation
    })

export interface WorkPlannerNodeSnapshot {
  id: string
  parent_node_id: string | null
  expansion_key: string | null
  node_key: string
  node_type: WorkPlannerNodeType
  execution_pool: WorkPlannerExecutionPool
  status: WorkPlannerNodeStatus
  required: boolean
  priority: number
  attempt: number
  max_attempts: number
  depends_on: string[]
  checkpoint: Record<string, unknown>
  timeout_policy?: 'inactivity' | 'wall_clock'
  metrics?: Record<string, unknown>
  progress_fingerprint: string | null
  consecutive_no_progress_slices: number
  dispatched_at: string | null
  started_at: string | null
  finished_at: string | null
  error: Record<string, unknown> | null
}

export interface WorkPlannerPartialResult {
  schema: typeof WORKPLANNER_RESULT_VERSION
  status:
    | 'partial'
    | 'waiting_for_background'
    | 'waiting_for_user'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'timed_out'
  completed_nodes: string[]
  failed_nodes: Array<{ node_key: string; required: boolean; error_code: string }>
  running_nodes: string[]
  queued_nodes: string[]
  usable_evidence: Array<{ node_key: string; refs: string[] }>
  coverage_gaps: string[]
  recommended_next_actions: string[]
}

export interface WorkPlannerRunSnapshot {
  id: string
  trace_id: string
  parent_broker_run_id: string | null
  capability_id: string
  capability_version: string
  plan_version: string
  budget_profile: WorkPlannerBudgetProfile
  status: WorkPlannerRunStatus
  status_message: string | null
  coverage: Record<string, unknown>
  metrics: Record<string, unknown>
  /**
   * Backward-compatible v1 alias. New consumers should use
   * operation_deadline_at.
   */
  deadline_at: string | null
  operation_deadline_at: string | null
  ingress_environment: string | null
  ingress_release_sha: string | null
  last_worker_environment: string | null
  last_worker_release_sha: string | null
  last_checkpoint_at: string | null
  semantic_progress_at: string | null
  cancel_requested_at: string | null
  started_at: string | null
  completed_at: string | null
  created_at: string
  updated_at: string
  nodes?: WorkPlannerNodeSnapshot[]
  events?: WorkPlannerEventSnapshot[]
}

export interface WorkPlannerEventSnapshot {
  id: string
  sequence: string
  node_id: string | null
  category: WorkPlannerEventCategory
  event_type: string
  status: string
  detail: Record<string, unknown>
  coverage: Record<string, unknown>
  created_at: string
}

export interface WorkPlannerSliceContract {
  /**
   * Worker invocation ceiling, independent from the durable operation
   * deadline. Reaching it requires checkpoint + continuation, never run
   * terminalization.
   */
  deadline_at: string
  checkpoint_on_yield: true
}

export interface WorkPlannerProgressSliceState {
  progress_fingerprint: string | null
  consecutive_no_progress_slices: number
  circuit_breaker_open: boolean
  requires_operation_decision: boolean
}
import type { RuntimeEnvironment } from '../config/runtimeEnvironment'
