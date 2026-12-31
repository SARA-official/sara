import type { ToolBrokerRolloutStage } from '../../../toolbroker/rollout/types'
import type { FallbackRetirementArtifactIds } from '../../../toolbroker/governance/FallbackRetirementEvidence'

export const REVIEW_CENTER_GOVERNANCE_CATALOG_SCHEMA =
  'sara.review-center.governance-catalog.v1' as const
export const REVIEW_CENTER_GOVERNANCE_PREVIEW_SCHEMA =
  'sara.review-center.governance-preview.v1' as const

export type ReviewCenterGovernanceMutationKind =
  | 'stage_change'
  | 'emergency_disable'
  | 'emergency_restore'
  | 'fallback_retirement'
  | 'fallback_restore'

export interface ReviewCenterGovernanceCapabilityRef {
  capabilityId: string
  capabilityVersion: string
}

export interface ReviewCenterGovernanceEvidenceArtifact {
  kind: string
  label: string
  present: boolean
  artifactId: string | null
  artifactHash: string | null
}

export interface ReviewCenterGovernanceEvidenceGate {
  key: string
  label: string
  passed: boolean
  critical: boolean
  detail: string | null
}

export interface ReviewCenterGovernanceEvidenceSummary {
  scorecard: {
    id: string
    status: 'passed' | 'failed' | 'incomplete'
    sampleSize: number
    criticalRegressionCount: number
    createdAt: string | null
  } | null
  gates: ReviewCenterGovernanceEvidenceGate[]
  artifacts: ReviewCenterGovernanceEvidenceArtifact[]
  criticalFailures: string[]
  missingEvidence: string[]
}

export interface ReviewCenterGovernanceCapabilityDetail {
  provider: {
    id: string
    label: string
  }
  capability: {
    id: string
    label: string
    version: string
    exactVersionLabel: string
    purpose: string | null
  }
  ownership: {
    governance: string
    authorization: string
    exposure: string
  } | null
  rollout: {
    stage: ToolBrokerRolloutStage | null
    stageLabel: string
    executionAllowed: boolean
    emergencyDisabled: boolean
    decisionId: string | null
    reason: string | null
  }
  evidence: ReviewCenterGovernanceEvidenceSummary
  fallback: {
    registered: boolean
    capabilityId: string | null
    capabilityLabel: string | null
    capabilityVersion: string | null
    lifecycle: 'active' | 'logically_retired' | 'not_registered'
    decisionId: string | null
    minimumZeroReaderWindowMs: number | null
  }
  tenantConnectionConsent: {
    separateFromRollout: true
    label: string
  }
}

export interface ReviewCenterGovernanceCatalog {
  schema: typeof REVIEW_CENTER_GOVERNANCE_CATALOG_SCHEMA
  generatedAt: string
  capabilityGraph: {
    snapshotId: string
    graphHash: string
    generatedAt: string
  }
  capabilities: ReviewCenterGovernanceCapabilityDetail[]
  limitations: string[]
}

export interface ReviewCenterGovernanceStateView {
  rolloutStage: ToolBrokerRolloutStage | null
  rolloutStageLabel: string
  emergencyDisabled: boolean
  fallbackLifecycle: 'active' | 'logically_retired' | 'not_registered'
}

export interface ReviewCenterGovernancePreview {
  schema: typeof REVIEW_CENTER_GOVERNANCE_PREVIEW_SCHEMA
  kind: ReviewCenterGovernanceMutationKind
  identity: {
    previewId: string
    previewHash: string
    createdAt: string
    expiresAt: string
    immutable: true
  }
  provider: ReviewCenterGovernanceCapabilityDetail['provider']
  capability: ReviewCenterGovernanceCapabilityDetail['capability']
  currentState: ReviewCenterGovernanceStateView
  targetState: ReviewCenterGovernanceStateView
  evidence: ReviewCenterGovernanceEvidenceSummary
  affectedScope: {
    tenantId: string
    label: string
    tenantCount: 1
    exactCapabilityVersionOnly: true
    tenantConnectionConsentChanges: false
  }
  fallbackImpact: {
    label: string
    detail: string
  }
  rollback: {
    available: boolean
    label: string
    detail: string
  }
  reasonRequirement: {
    required: true
    maximumLength: 2_000
    label: string
  }
  revision: {
    casRequired: true
    rolloutDecisionId: string | null
    fallbackDecisionId: string | null
    label: string
  }
  confirmation: {
    available: boolean
    label: string
    blockers: string[]
    authoritativeOwner: 'ToolBrokerRolloutService' | 'ToolBrokerFallbackRetirementService'
  }
}

export type ReviewCenterGovernanceCommand =
  | {
      owner: 'rollout'
      kind: 'stage_change' | 'emergency_disable' | 'emergency_restore'
      capabilityId: string
      capabilityVersion: string
      toStage: ToolBrokerRolloutStage
      emergencyDisabled: boolean
      scorecardId: string | null
      expectedDecisionId: string | null
    }
  | {
      owner: 'fallback_retirement'
      kind: 'fallback_retirement' | 'fallback_restore'
      capabilityId: string
      capabilityVersion: string
      fallbackCapabilityId: string
      fallbackCapabilityVersion: string
      action: 'retire' | 'restore'
      expectedDecisionId: string | null
      rolloutDecisionId: string | null
      scorecardId: string | null
      evidenceArtifactIds: FallbackRetirementArtifactIds | null
    }

export interface ReviewCenterGovernanceConfirmation {
  previewId: string
  kind: ReviewCenterGovernanceMutationKind
  applied: boolean
  audit: {
    owner: 'ToolBrokerRolloutService' | 'ToolBrokerFallbackRetirementService'
    decisionId: string
    decisionHash: string
    createdAt: string
  }
  effective: Record<string, unknown>
}

export class ReviewCenterGovernanceError extends Error {
  constructor(
    readonly code:
      | 'INVALID_GOVERNANCE_REQUEST'
      | 'GOVERNANCE_CATALOG_UNAVAILABLE'
      | 'GOVERNANCE_CAPABILITY_NOT_FOUND'
      | 'GOVERNANCE_PREVIEW_NOT_FOUND'
      | 'GOVERNANCE_PREVIEW_IDENTITY_MISMATCH'
      | 'GOVERNANCE_PREVIEW_EXPIRED'
      | 'GOVERNANCE_PREVIEW_FORBIDDEN'
      | 'GOVERNANCE_PREVIEW_BLOCKED',
    message: string,
    readonly statusCode: number,
    readonly context?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'ReviewCenterGovernanceError'
  }
}
