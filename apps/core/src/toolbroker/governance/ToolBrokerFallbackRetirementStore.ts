import type { ToolBrokerFallbackRetirementAction } from './CapabilityFallbackRegistry'
import type { FallbackRetirementArtifactIds } from './FallbackRetirementEvidence'

export interface ToolBrokerFallbackRetirementDecisionRow {
  readonly id: string
  readonly decision_sequence: string | number
  readonly tenant_id: string
  readonly capability_id: string
  readonly capability_version: string
  readonly fallback_capability_id: string
  readonly fallback_capability_version: string
  readonly idempotency_key: string
  readonly action: ToolBrokerFallbackRetirementAction
  readonly prior_decision_id: string | null
  readonly rollout_decision_id: string | null
  readonly scorecard_id: string | null
  readonly evidence_json: unknown
  readonly reason: string
  readonly decided_by: string
  readonly decision_hash: string
  readonly created_at: Date | string
}

export interface ToolBrokerFallbackRolloutRow {
  readonly id: string
  readonly capability_id: string
  readonly capability_version: string
  readonly to_stage: string
  readonly decision: string
  readonly emergency_disabled: boolean
  readonly scorecard_id: string | null
  readonly created_at: Date | string
}

export interface ToolBrokerFallbackScorecardRow {
  readonly id: string
  readonly capability_id: string
  readonly capability_version: string
  readonly status: string
  readonly sample_size: string | number
  readonly critical_regression_count: string | number
  readonly gates_json: unknown
}

export interface ToolBrokerFallbackArtifactRow {
  readonly id: string
  readonly capability_id: string
  readonly capability_version: string
  readonly scorecard_id: string | null
  readonly artifact_kind: string
  readonly artifact_hash: string
  readonly artifact_json: unknown
}

export interface InsertFallbackRetirementDecision {
  readonly tenantId: string
  readonly capabilityId: string
  readonly capabilityVersion: string
  readonly fallbackCapabilityId: string
  readonly fallbackCapabilityVersion: string
  readonly idempotencyKey: string
  readonly action: ToolBrokerFallbackRetirementAction
  readonly priorDecisionId: string | null
  readonly rolloutDecisionId: string | null
  readonly scorecardId: string | null
  readonly evidenceArtifactIds: FallbackRetirementArtifactIds | null
  readonly evidence: Record<string, unknown>
  readonly reason: string
  readonly decidedBy: string
  readonly decisionHash: string
}

export interface ToolBrokerFallbackRetirementStore {
  withCapabilityLock<T>(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string,
    operation: (store: ToolBrokerFallbackRetirementStore) => Promise<T>
  ): Promise<T>
  findDecisionByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string
  ): Promise<ToolBrokerFallbackRetirementDecisionRow | null>
  findLatestDecision(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<ToolBrokerFallbackRetirementDecisionRow | null>
  findLatestAppliedRollout(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<ToolBrokerFallbackRolloutRow | null>
  findScorecard(
    tenantId: string,
    scorecardId: string
  ): Promise<ToolBrokerFallbackScorecardRow | null>
  findArtifactsByIds(
    tenantId: string,
    artifactIds: readonly string[]
  ): Promise<ToolBrokerFallbackArtifactRow[]>
  insertDecision(
    input: InsertFallbackRetirementDecision
  ): Promise<ToolBrokerFallbackRetirementDecisionRow>
}
