import type { AtomicUnitGovernedActionInput } from '../../atomic-units/AtomicUnitGovernedActionCoordinator'

export const ATOMIC_UNIT_REVIEW_SEARCH_SCHEMA = 'sara.review-center.atomic-unit-search.v1' as const
export const ATOMIC_UNIT_REVIEW_PRESENTATION_SCHEMA =
  'sara.review-center.atomic-unit-presentation.v1' as const
export const ATOMIC_UNIT_REVIEW_ACTION_PREVIEW_SCHEMA =
  'sara.review-center.atomic-unit-action-preview.v1' as const

export type AtomicUnitReviewAction = AtomicUnitGovernedActionInput['action']
export type AtomicUnitReviewTargetKind = 'unit' | 'relation_candidate'

export interface HumanLabel<T extends string = string> {
  readonly value: T
  readonly label: string
}

export interface AtomicUnitReviewTechnicalObjectRef {
  readonly objectRefId: string
  readonly objectId: string
}

export interface AtomicUnitReviewObjectSummary {
  readonly name: string
  readonly type: HumanLabel
  readonly description: string | null
  readonly assertionCount: number
  readonly freshness: HumanLabel
  readonly visibility: HumanLabel
  readonly updatedAt: string
  readonly technical: AtomicUnitReviewTechnicalObjectRef
}

export interface AtomicUnitReviewSearchInput {
  readonly tenantId: string
  readonly actorUserId: string
  readonly query: string
  readonly cursor?: string
  readonly limit?: number
}

export interface AtomicUnitReviewSearchResult {
  readonly schema: typeof ATOMIC_UNIT_REVIEW_SEARCH_SCHEMA
  readonly query: string
  readonly items: readonly AtomicUnitReviewObjectSummary[]
  readonly page: {
    readonly nextCursor: string | null
    readonly limit: number
  }
  readonly limitations: readonly string[]
}

export interface AtomicUnitReviewEvidence {
  readonly label: string
  readonly source: {
    readonly name: string
    readonly type: HumanLabel
  }
  readonly role: HumanLabel
  readonly observedAt: string | null
  readonly visibility: HumanLabel
  readonly trust: HumanLabel
  readonly locator: string | null
  readonly technical: {
    readonly objectRefId: string | null
    readonly reference: string | null
    readonly addressHash: string | null
    readonly sourceHash: string | null
  }
}

export interface AtomicUnitReviewTransition {
  readonly transition: HumanLabel
  readonly from: HumanLabel | null
  readonly to: HumanLabel
  readonly reason: string
  readonly actor: string
  readonly effectiveAt: string
  readonly technical: {
    readonly transitionId: string
    readonly operationId: string | null
    readonly sequence: number | null
  }
}

export interface AtomicUnitReviewAllowedAction {
  readonly action: HumanLabel<AtomicUnitReviewAction>
  readonly status: 'available' | 'unavailable'
  readonly description: string
  readonly unavailableReason: string | null
}

export interface AtomicUnitReviewAssertionValue {
  readonly text: string
  readonly kind: HumanLabel
}

export interface AtomicUnitReviewSupport {
  readonly state: HumanLabel
  readonly confirmation: HumanLabel
  readonly authority: HumanLabel
  readonly confidence: {
    readonly kind: HumanLabel
    readonly score: number | null
  }
}

export interface AtomicUnitReviewFreshness {
  readonly state: HumanLabel
  readonly observedAt: string
  readonly headUpdatedAt: string
  readonly validFrom: string | null
  readonly validUntil: string | null
}

export interface AtomicUnitReviewContradiction {
  readonly assertion: AtomicUnitReviewAssertionValue
  readonly support: AtomicUnitReviewSupport
  readonly evidence: readonly AtomicUnitReviewEvidence[]
  readonly limitations: readonly string[]
  readonly technical: {
    readonly unitId: string
    readonly assessmentId: string
  }
}

export interface AtomicUnitReviewAssertion {
  readonly label: HumanLabel
  readonly state: HumanLabel
  readonly assertion: AtomicUnitReviewAssertionValue | null
  readonly support: AtomicUnitReviewSupport | null
  readonly freshness: AtomicUnitReviewFreshness
  readonly evidence: readonly AtomicUnitReviewEvidence[]
  readonly contradictions: readonly AtomicUnitReviewContradiction[]
  readonly transitions: readonly AtomicUnitReviewTransition[]
  readonly visibility: HumanLabel
  readonly limitations: readonly string[]
  readonly allowedActions: readonly AtomicUnitReviewAllowedAction[]
  readonly technical: {
    readonly unitId: string | null
    readonly assessmentId: string | null
    readonly headKeyHash: string
    readonly headVersion: number
    readonly semanticFingerprint: string | null
    readonly canonicalMeaningHash: string | null
    readonly contradictionGroupId: string | null
  }
}

export interface AtomicUnitReviewRelationCandidate {
  readonly relation: HumanLabel
  readonly source: { readonly name: string; readonly type: HumanLabel }
  readonly target: { readonly name: string; readonly type: HumanLabel }
  readonly state: HumanLabel
  readonly support: {
    readonly confidence: number
    readonly source: HumanLabel
    readonly policy: HumanLabel
  }
  readonly freshness: {
    readonly updatedAt: string
    readonly expiresAt: string | null
  }
  readonly evidence: readonly AtomicUnitReviewEvidence[]
  readonly contradictions: readonly string[]
  readonly transitions: readonly AtomicUnitReviewTransition[]
  readonly visibility: HumanLabel
  readonly limitations: readonly string[]
  readonly allowedActions: readonly AtomicUnitReviewAllowedAction[]
  readonly technical: {
    readonly candidateId: string
    readonly revision: number
    readonly sourceHash: string
  }
}

export interface AtomicUnitReviewPresentationInput {
  readonly tenantId: string
  readonly actorUserId: string
  readonly objectRefId: string
  readonly cursor?: string
  readonly limit?: number
}

export interface AtomicUnitReviewPresentation {
  readonly schema: typeof ATOMIC_UNIT_REVIEW_PRESENTATION_SCHEMA
  readonly object: AtomicUnitReviewObjectSummary
  readonly state: HumanLabel
  readonly support: HumanLabel
  readonly freshness: HumanLabel
  readonly assertions: readonly AtomicUnitReviewAssertion[]
  readonly relationCandidates: readonly AtomicUnitReviewRelationCandidate[]
  readonly coverage: {
    readonly state: HumanLabel
    readonly returnedAssertions: number
    readonly omittedCount: number
    readonly nextCursor: string | null
  }
  readonly visibility: HumanLabel
  readonly limitations: readonly string[]
}

export interface AtomicUnitReviewActionTarget {
  readonly kind: AtomicUnitReviewTargetKind
  readonly technical: {
    readonly targetId: string
  }
}

export interface AtomicUnitReviewPrepareActionInput {
  readonly tenantId: string
  readonly actorUserId: string
  readonly action: AtomicUnitReviewAction
  readonly target: AtomicUnitReviewActionTarget
  readonly correctionText?: string | null
  readonly proposedScope?: Readonly<Record<string, string>> | null
}

export interface AtomicUnitReviewActionHumanPreview {
  readonly action: HumanLabel<AtomicUnitReviewAction>
  readonly target: {
    readonly name: string
    readonly type: HumanLabel<AtomicUnitReviewTargetKind>
    readonly state: HumanLabel
  }
  readonly effect: string
  readonly confirmationRequired: true
  readonly policy: {
    readonly status: HumanLabel<'allowed'>
    readonly stage: HumanLabel
  }
  readonly warnings: readonly string[]
  readonly limitations: readonly string[]
  readonly technical: {
    readonly targetId: string
    readonly targetRevision: number | null
    readonly policyDecisionId: string
    readonly policyDecisionRevision: string
    readonly policyEvidenceHash: string
    readonly expectedPolicyRevision: string | null
    readonly expectedHeadVersions: Readonly<Record<string, number>>
  }
}

export type AtomicUnitReviewPrepareActionResult =
  | {
      readonly schema: typeof ATOMIC_UNIT_REVIEW_ACTION_PREVIEW_SCHEMA
      readonly status: 'prepared'
      readonly actionToken: string
      readonly expiresAt: string
      readonly preview: AtomicUnitReviewActionHumanPreview
    }
  | {
      readonly schema: typeof ATOMIC_UNIT_REVIEW_ACTION_PREVIEW_SCHEMA
      readonly status: 'unavailable'
      readonly unavailable: {
        readonly code: string
        readonly reason: string
      }
    }

export interface AtomicUnitReviewResolvedAction {
  readonly input: AtomicUnitGovernedActionInput
  readonly expiresAt: string
}

export interface AtomicUnitReviewCenterAtomicUnitsApi {
  search(input: AtomicUnitReviewSearchInput): Promise<AtomicUnitReviewSearchResult>
  present(input: AtomicUnitReviewPresentationInput): Promise<AtomicUnitReviewPresentation | null>
  prepareAction(
    input: AtomicUnitReviewPrepareActionInput
  ): Promise<AtomicUnitReviewPrepareActionResult>
  resolveActionToken(input: {
    readonly token: string
    readonly tenantId: string
    readonly actorUserId: string
  }): Promise<AtomicUnitReviewResolvedAction>
}
