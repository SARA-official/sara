import { createHash } from 'node:crypto'

import type {
  RequestFallbackRetirementDecisionInput,
  ToolBrokerFallbackRetirementDecisionRecord,
  ToolBrokerFallbackRetirementEffectiveState,
} from './ToolBrokerFallbackRetirementContracts'
import type { ToolBrokerFallbackRetirementDecisionRow } from './ToolBrokerFallbackRetirementStore'

export function hashFallbackRetirementValue(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function hashFallbackRetirementRequest(
  input: RequestFallbackRetirementDecisionInput
): string {
  return hashFallbackRetirementValue([
    input.tenantId,
    input.capabilityId,
    input.capabilityVersion,
    input.fallbackCapabilityId,
    input.fallbackCapabilityVersion,
    input.action,
    input.expectedDecisionId,
    input.rolloutDecisionId,
    input.scorecardId,
    input.evidenceArtifactIds,
    input.reason,
    input.decidedBy,
  ])
}

export function fallbackRetirementEvidenceRequestHash(value: unknown): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const requestHash = Object.entries(value).find(([key]) => key === 'request_hash')?.[1]
  return typeof requestHash === 'string' ? requestHash : null
}

export function fallbackRetirementDecisionRecord(
  row: ToolBrokerFallbackRetirementDecisionRow
): ToolBrokerFallbackRetirementDecisionRecord {
  const createdAt = row.created_at instanceof Date ? row.created_at : new Date(row.created_at)
  return {
    capability_id: row.capability_id,
    capability_version: row.capability_version,
    fallback_capability_id: row.fallback_capability_id,
    fallback_capability_version: row.fallback_capability_version,
    decision_id: row.id,
    action: row.action,
    decision_sequence: String(row.decision_sequence),
    prior_decision_id: row.prior_decision_id,
    rollout_decision_id: row.rollout_decision_id,
    scorecard_id: row.scorecard_id,
    evidence:
      row.evidence_json !== null &&
      typeof row.evidence_json === 'object' &&
      !Array.isArray(row.evidence_json)
        ? Object.fromEntries(Object.entries(row.evidence_json))
        : {},
    reason: row.reason,
    decided_by: row.decided_by,
    decision_hash: row.decision_hash,
    created_at: createdAt.toISOString(),
  }
}

export function fallbackRetirementEffectiveState(
  row: ToolBrokerFallbackRetirementDecisionRow
): ToolBrokerFallbackRetirementEffectiveState {
  return {
    capability_id: row.capability_id,
    capability_version: row.capability_version,
    fallback_capability_id: row.fallback_capability_id,
    fallback_capability_version: row.fallback_capability_version,
    decision_id: row.id,
    action: row.action,
    lifecycle: row.action === 'retire' ? 'logically_retired' : 'active',
  }
}
