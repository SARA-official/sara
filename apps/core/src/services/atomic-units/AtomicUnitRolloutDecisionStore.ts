import type {
  AtomicUnitGovernedDecisionStore,
  AtomicUnitGovernedRolloutDecision,
  AtomicUnitRolloutKey,
  AtomicUnitRolloutStage,
} from './AtomicUnitRolloutService'
import type {
  ToolBrokerRolloutDecisionRecord,
  ToolBrokerRolloutService,
} from '../../toolbroker/rollout/ToolBrokerRolloutService'

const STAGE_MAP = {
  disabled: 'disabled',
  shadow: 'shadow',
  canary: 'canary_read',
  preferred: 'preferred_with_fallback',
  default: 'default',
} as const satisfies Record<string, AtomicUnitRolloutStage>

/**
 * Atomic Units reuse the canonical Tool Broker rollout ledger. This adapter
 * keeps AU-specific execution roles out of the shared persistence contract.
 */
export class AtomicUnitToolBrokerDecisionStore implements AtomicUnitGovernedDecisionStore {
  constructor(
    private readonly rollout: Pick<ToolBrokerRolloutService, 'getCurrentAppliedDecision'> &
      Partial<Pick<ToolBrokerRolloutService, 'getExecutionAppliedDecision'>>
  ) {}

  async findEffectiveDecision(
    key: Readonly<AtomicUnitRolloutKey>
  ): Promise<Readonly<AtomicUnitGovernedRolloutDecision> | null> {
    const read = this.rollout.getExecutionAppliedDecision ?? this.rollout.getCurrentAppliedDecision
    const decision = await read.call(this.rollout,
      key.tenant_id,
      key.capability_id,
      key.capability_version
    )
    return decision ? adaptDecision(key, decision) : null
  }
}

function adaptDecision(
  key: Readonly<AtomicUnitRolloutKey>,
  decision: Readonly<ToolBrokerRolloutDecisionRecord>
): AtomicUnitGovernedRolloutDecision {
  const transition = asRecord(decision.evidence.transition)
  return {
    tenant_id: key.tenant_id,
    capability_id: decision.capability_id,
    capability_version: decision.capability_version,
    decision_id: decision.id,
    decision_revision: decision.decision_sequence,
    stage: STAGE_MAP[decision.to_stage],
    governed: true,
    active: decision.decision === 'applied',
    emergency_disabled: decision.emergency_disabled,
    reason: decision.reason,
    scorecard_id: decision.scorecard_id,
    scorecard_required: transition.target_scorecard_required !== false,
    // The immutable decision hash commits to either exact scorecard evidence or
    // the canonical owner's explicit operator-activation policy.
    scorecard_input_hash: decision.decision_hash,
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
