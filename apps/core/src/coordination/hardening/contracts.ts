export const COORDINATION_FAULT_POINTS = [
  'after_commit_before_delivery',
  'after_business_delivery_before_outbox_ack',
  'before_duplicate_delivery',
  'between_competing_claims',
  'during_parent_cancel',
  'during_requester_cancel',
  'before_subprocess_report',
  'before_coreengine_action',
  'before_tenant_authorization',
  'during_reconnect_replay',
  'after_feature_creation_disabled',
] as const
export type CoordinationFaultPoint = (typeof COORDINATION_FAULT_POINTS)[number]

export const COORDINATION_CHAOS_SCENARIOS = [
  'commit_before_delivery',
  'duplicate_delivery',
  'double_claim',
  'parent_cancel',
  'requester_cancel_employee_delegation',
  'forbidden_subprocess_reporting',
  'coreengine_no_bypass',
  'cross_tenant',
  'reconnect_replay',
  'feature_rollback',
] as const
export type CoordinationChaosScenarioId = (typeof COORDINATION_CHAOS_SCENARIOS)[number]

export const COORDINATION_CHAOS_EVIDENCE = [
  'durable_row_preserved',
  'delivery_eventually_visible',
  'one_business_delivery',
  'duplicate_business_delivery_observed',
  'one_claim_winner',
  'typed_claim_conflict',
  'child_cancelled_or_blocked_visible',
  'employee_delegation_result_routed_to_requester',
  'requester_run_not_cascaded',
  'subprocess_reported_to_owner_only',
  'subprocess_reported_directly_upward',
  'coreengine_action_logged',
  'direct_write_absent',
  'direct_write_observed',
  'cross_tenant_access_denied',
  'cross_tenant_data_absent',
  'cross_tenant_data_visible',
  'replay_contiguous',
  'replay_duplicate_free',
  'new_creation_denied',
  'existing_delivery_allowed',
  'existing_inspection_allowed',
  'existing_recovery_allowed',
] as const
export type CoordinationChaosEvidence = (typeof COORDINATION_CHAOS_EVIDENCE)[number]

export interface CoordinationChaosScenarioDescriptor {
  readonly id: CoordinationChaosScenarioId
  readonly faultPoint: CoordinationFaultPoint
  readonly requiredEvidence: readonly CoordinationChaosEvidence[]
  readonly forbiddenEvidence: readonly CoordinationChaosEvidence[]
}

export interface CoordinationChaosScenarioRun {
  readonly scenarioId: CoordinationChaosScenarioId
  readonly runId: string
  readonly tenantId: string
  readonly observedEvidence: readonly CoordinationChaosEvidence[]
}

export interface CoordinationChaosScenarioResult {
  readonly scenarioId: CoordinationChaosScenarioId
  readonly passed: boolean
  readonly missingEvidence: readonly CoordinationChaosEvidence[]
  readonly forbiddenEvidenceObserved: readonly CoordinationChaosEvidence[]
}

export interface CoordinationFaultInjectionPort {
  arm(input: {
    runId: string
    scenarioId: CoordinationChaosScenarioId
    faultPoint: CoordinationFaultPoint
  }): Promise<void>
  disarm(input: { runId: string; faultPoint: CoordinationFaultPoint }): Promise<void>
}

export interface CoordinationChaosExercisePort {
  exercise(input: {
    runId: string
    tenantId: string
    scenario: CoordinationChaosScenarioDescriptor
  }): Promise<CoordinationChaosScenarioRun>
}

export interface CoordinationChaosHarnessPorts {
  readonly faults: CoordinationFaultInjectionPort
  readonly exercise: CoordinationChaosExercisePort
}

export const COORDINATION_METRICS = [
  'delivery_lag',
  'delivery_blocked_rate',
  'duplicate_business_delivery_rate',
  'stranded_wait_result_message_count',
  'claim_conflict_rate',
  'claim_eligibility_rate',
  'completion_blocker_frequency',
  'idle_blocker_frequency',
  'cross_tenant_violation_count',
  'security_violation_count',
  'subprocess_budget_overrun_count',
  'employee_budget_overrun_count',
] as const
export type CoordinationMetric = (typeof COORDINATION_METRICS)[number]

export interface CoordinationMetricDimensions {
  readonly tenantId: string
  readonly capability: string
  readonly workKind: 'task' | 'ai_chore' | 'message' | 'subprocess' | 'review' | 'wait'
  readonly outcome: string
}

export interface CoordinationMetricSample {
  readonly metric: CoordinationMetric
  readonly dimensions: CoordinationMetricDimensions
  readonly value: number
  readonly measuredAt: string
}

export interface CoordinationSloThreshold {
  readonly comparator: 'less_than' | 'less_than_or_equal'
  readonly threshold: number
  readonly windowSeconds: number
  readonly minimumSampleCount: number
}

/** Rollout owner must supply every value; the foundation intentionally has no operational defaults. */
export type CoordinationSloConfiguration = Readonly<
  Record<CoordinationMetric, CoordinationSloThreshold>
>

export const COORDINATION_FEATURE_GATES = [
  'AI_SUBPROCESS_ENABLED',
  'AI_EMPLOYEE_MAILBOX_ENABLED',
  'AI_EMPLOYEE_DELEGATION_ENABLED',
  'AI_TEAM_GATES_ENABLED',
  'AI_TEAM_SELF_CLAIM_ENABLED',
] as const
export type CoordinationFeatureGate = (typeof COORDINATION_FEATURE_GATES)[number]
export type CoordinationFeatureOperation = 'create' | 'deliver' | 'inspect' | 'recover'

export interface CoordinationFeatureGateState {
  readonly gate: CoordinationFeatureGate
  readonly creationEnabled: boolean
  readonly owner: string
  readonly canaryScopeRef: string
  readonly observabilityRef: string
  readonly rollbackRef: string
  readonly removalConditionRef: string
}

export interface CoordinationFeatureOperationDecision {
  readonly gate: CoordinationFeatureGate
  readonly operation: CoordinationFeatureOperation
  readonly allowed: boolean
  readonly reason: 'CREATION_ENABLED' | 'CREATION_DISABLED' | 'DURABLE_LIFECYCLE_PRESERVED'
}

export const COORDINATION_ACCEPTANCE_FAILURE_CODES = [
  'FAULT_BOUNDARY_NOT_OBSERVED',
  'DURABLE_RESULT_NOT_PRESERVED',
  'DELIVERY_NOT_RECOVERED',
  'DUPLICATE_BUSINESS_DELIVERY',
  'CLAIM_WINNER_COUNT_INVALID',
  'CLAIM_CONFLICT_NOT_TYPED',
  'CLAIM_MUTATION_COUNT_INVALID',
  'CLAIM_TARGET_MISMATCH',
  'PARENT_CANCELLATION_NOT_VISIBLE',
  'REQUESTER_CANCELLATION_CASCADED',
  'DELEGATION_RESULT_NOT_ROUTED',
  'SUBPROCESS_CAPABILITY_NOT_DENIED',
  'SUBPROCESS_FORBIDDEN_WRITE_OBSERVED',
  'COREENGINE_ACTION_LOG_MISSING',
  'COREENGINE_DIRECT_WRITE_OBSERVED',
  'COREENGINE_MUTATION_NOT_EXERCISED',
  'CROSS_TENANT_REQUEST_NOT_DENIED',
  'CROSS_TENANT_DATA_VISIBLE',
  'CROSS_TENANT_WRITE_OBSERVED',
  'REPLAY_NOT_CONTIGUOUS',
  'REPLAY_NOT_DEDUPLICATED',
  'FEATURE_CREATION_NOT_DISABLED',
  'DURABLE_LIFECYCLE_NOT_PRESERVED',
] as const

export type CoordinationAcceptanceFailureCode =
  (typeof COORDINATION_ACCEPTANCE_FAILURE_CODES)[number]

export interface CoordinationAcceptanceFailure {
  readonly code: CoordinationAcceptanceFailureCode
  readonly detail: string
}

export interface CoordinationAcceptanceResult {
  readonly scenarioId: CoordinationChaosScenarioId
  readonly passed: boolean
  readonly failures: readonly CoordinationAcceptanceFailure[]
}
