import type {
  ToolBrokerFallbackRetirementAction,
  ToolBrokerFallbackRetirementState,
} from './CapabilityFallbackRegistry'
import type { FallbackRetirementArtifactIds } from './FallbackRetirementEvidence'

export const TOOL_BROKER_FALLBACK_RETIREMENT_EVIDENCE_SCHEMA =
  'sara.toolbroker.fallback-retirement-decision.v1' as const

export interface RequestFallbackRetirementDecisionInput {
  readonly tenantId: string
  readonly capabilityId: string
  readonly capabilityVersion: string
  readonly fallbackCapabilityId: string
  readonly fallbackCapabilityVersion: string
  readonly action: ToolBrokerFallbackRetirementAction
  readonly idempotencyKey: string
  readonly expectedDecisionId: string | null
  readonly rolloutDecisionId: string | null
  readonly scorecardId: string | null
  readonly evidenceArtifactIds: FallbackRetirementArtifactIds | null
  readonly reason: string
  readonly decidedBy: string
}

export interface ToolBrokerFallbackRetirementDecisionRecord extends ToolBrokerFallbackRetirementState {
  readonly decision_sequence: string
  readonly prior_decision_id: string | null
  readonly rollout_decision_id: string | null
  readonly scorecard_id: string | null
  readonly evidence: Record<string, unknown>
  readonly reason: string
  readonly decided_by: string
  readonly decision_hash: string
  readonly created_at: string
}

export interface ToolBrokerFallbackRetirementEffectiveState extends ToolBrokerFallbackRetirementState {
  readonly lifecycle: 'active' | 'logically_retired'
}

export interface ToolBrokerFallbackRetirementDecisionResult {
  readonly decision: ToolBrokerFallbackRetirementDecisionRecord
  readonly effective: ToolBrokerFallbackRetirementEffectiveState
}
