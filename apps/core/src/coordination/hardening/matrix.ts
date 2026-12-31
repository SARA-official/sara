import type {
  CoordinationChaosScenarioDescriptor,
  CoordinationChaosScenarioResult,
  CoordinationChaosScenarioRun,
} from './contracts'

export const COORDINATION_CHAOS_MATRIX: readonly CoordinationChaosScenarioDescriptor[] = [
  {
    id: 'commit_before_delivery',
    faultPoint: 'after_commit_before_delivery',
    requiredEvidence: ['durable_row_preserved', 'delivery_eventually_visible'],
    forbiddenEvidence: [],
  },
  {
    id: 'duplicate_delivery',
    faultPoint: 'after_business_delivery_before_outbox_ack',
    requiredEvidence: ['one_business_delivery'],
    forbiddenEvidence: ['duplicate_business_delivery_observed'],
  },
  {
    id: 'double_claim',
    faultPoint: 'between_competing_claims',
    requiredEvidence: ['one_claim_winner', 'typed_claim_conflict'],
    forbiddenEvidence: [],
  },
  {
    id: 'parent_cancel',
    faultPoint: 'during_parent_cancel',
    requiredEvidence: ['child_cancelled_or_blocked_visible'],
    forbiddenEvidence: [],
  },
  {
    id: 'requester_cancel_employee_delegation',
    faultPoint: 'during_requester_cancel',
    requiredEvidence: [
      'employee_delegation_result_routed_to_requester',
      'requester_run_not_cascaded',
    ],
    forbiddenEvidence: [],
  },
  {
    id: 'forbidden_subprocess_reporting',
    faultPoint: 'before_subprocess_report',
    requiredEvidence: ['subprocess_reported_to_owner_only'],
    forbiddenEvidence: ['subprocess_reported_directly_upward'],
  },
  {
    id: 'coreengine_no_bypass',
    faultPoint: 'before_coreengine_action',
    requiredEvidence: ['coreengine_action_logged', 'direct_write_absent'],
    forbiddenEvidence: ['direct_write_observed'],
  },
  {
    id: 'cross_tenant',
    faultPoint: 'before_tenant_authorization',
    requiredEvidence: ['cross_tenant_access_denied', 'cross_tenant_data_absent'],
    forbiddenEvidence: ['cross_tenant_data_visible'],
  },
  {
    id: 'reconnect_replay',
    faultPoint: 'during_reconnect_replay',
    requiredEvidence: ['replay_contiguous', 'replay_duplicate_free'],
    forbiddenEvidence: [],
  },
  {
    id: 'feature_rollback',
    faultPoint: 'after_feature_creation_disabled',
    requiredEvidence: [
      'new_creation_denied',
      'existing_delivery_allowed',
      'existing_inspection_allowed',
      'existing_recovery_allowed',
    ],
    forbiddenEvidence: [],
  },
] as const

export function evaluateCoordinationChaosScenario(input: {
  readonly descriptor: CoordinationChaosScenarioDescriptor
  readonly run: CoordinationChaosScenarioRun
}): CoordinationChaosScenarioResult {
  const observed = new Set(input.run.observedEvidence)
  const missingEvidence = input.descriptor.requiredEvidence.filter((item) => !observed.has(item))
  const forbiddenEvidenceObserved = input.descriptor.forbiddenEvidence.filter((item) =>
    observed.has(item)
  )
  return {
    scenarioId: input.descriptor.id,
    passed:
      input.run.scenarioId === input.descriptor.id &&
      missingEvidence.length === 0 &&
      forbiddenEvidenceObserved.length === 0,
    missingEvidence,
    forbiddenEvidenceObserved,
  }
}
