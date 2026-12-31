export type WorkGateRef = `${string}:${string}`

export const COMPLETION_BLOCKER_CODES = [
  'REQUIRED_SUBPROCESS_OPEN',
  'SUBPROCESS_RESULT_UNDELIVERED',
  'SUBPROCESS_RESULT_NOT_INCORPORATED',
  'REQUIRED_DELEGATION_OPEN',
  'DELEGATION_RESULT_UNDELIVERED',
  'DELEGATION_RESULT_NOT_INCORPORATED',
  'BUSINESS_DEPENDENCY_OPEN',
  'HUMAN_INPUT_OPEN',
  'FINAL_RESULT_MISSING',
  'DEFINITION_OF_DONE_UNPROVEN',
  'REQUIRED_OUTPUT_NOT_READY',
  'CLOSE_READINESS_FAILED',
  'REVIEWER_SEPARATION_REQUIRED',
  'REQUIRED_REVIEW_OPEN',
  'SIDE_EFFECT_UNKNOWN',
  'PERMANENT_FAILURE_UNRESOLVED',
  'OCC_ANCHOR_STALE',
] as const

export type CompletionBlockerCode = (typeof COMPLETION_BLOCKER_CODES)[number]

export interface WorkGateBlocker {
  readonly code: CompletionBlockerCode
  readonly ref: WorkGateRef
}

export interface RequiredChildInput {
  readonly kind: 'subprocess' | 'delegation'
  readonly ref: WorkGateRef
  readonly required: boolean
  readonly terminal: boolean
  readonly resultRequired: boolean
  readonly resultRef: WorkGateRef | null
  readonly resultDelivered: boolean
  /** Durable evidence refs proving synthesis/use; model prose is never incorporation evidence. */
  readonly incorporationEvidenceRefs: readonly WorkGateRef[]
}

export interface RequiredConditionInput {
  readonly ref: WorkGateRef
  readonly required: boolean
  readonly resolved: boolean
}

export interface DefinitionOfDoneInput {
  readonly ref: WorkGateRef
  readonly required: boolean
  readonly persistedEvidenceRefs: readonly WorkGateRef[]
}

/**
 * One required artifact output slot of the revision referenced by the task's `artifact_ref`
 * result (PPW-301 finalization barrier). `state` is the DB vocabulary of
 * `artifact_output_state_check` — `pending|ready|failed|retired` — never a receipt projection.
 */
export interface RequiredOutputSlotInput {
  readonly slot_ref: WorkGateRef
  readonly state: 'pending' | 'ready' | 'failed' | 'retired'
}

export interface CompletionPreconditionInput {
  readonly workRef: WorkGateRef
  readonly requestedTransition: 'review' | 'done'
  /** Informational signals only; neither can satisfy a precondition. */
  readonly modelDeclaredDone: boolean
  readonly endTurnRequested: boolean
  readonly children: readonly RequiredChildInput[]
  readonly businessDependencies: readonly RequiredConditionInput[]
  readonly humanInputs: readonly RequiredConditionInput[]
  readonly finalResultRef: WorkGateRef | null
  readonly definitionOfDone: readonly DefinitionOfDoneInput[]
  /** Required outputs projected from `artifact_output` by the snapshot owner. Empty for tasks
      without an `artifact_ref` result. `pending`/`failed` block completion; `retired` never
      counts as open; `ready` passes. */
  readonly requiredOutputSlots: readonly RequiredOutputSlotInput[]
  readonly closeReadinessPassed: boolean
  readonly reviewerSeparationRequired: boolean
  readonly requesterEmployeeId: string
  readonly responsibleEmployeeId: string
  readonly reviewerEmployeeId: string | null
  readonly unresolvedFailureRefs: readonly {
    readonly ref: WorkGateRef
    readonly kind: 'side_effect_unknown' | 'permanent_failure'
  }[]
  readonly occAnchorsCurrent: boolean
}

export type CompletionGateResult =
  | {
      readonly outcome: 'allowed'
      readonly requestedTransition: 'review' | 'done'
      readonly blockerFingerprint: null
      readonly blockers: readonly []
      readonly recommendedTools: readonly []
    }
  | {
      readonly outcome: 'blocked'
      readonly code: 'COMPLETION_BLOCKED'
      readonly requestedTransition: 'review' | 'done'
      readonly blockerFingerprint: string
      readonly blockers: readonly WorkGateBlocker[]
      /** Existing canonical tools only. An empty list means the server has no safe generic repair. */
      readonly recommendedTools: readonly string[]
    }

export interface ResponseOwnerGateInput {
  readonly workRef: WorkGateRef
  readonly actorEmployeeId: string
  readonly responseOwnerEmployeeId: string
  readonly subprocessId: string | null
}

export type ResponseOwnerGateResult =
  | { readonly outcome: 'allowed' }
  | {
      readonly outcome: 'blocked'
      readonly code: 'FINAL_OUTPUT_RESPONSE_OWNER_REQUIRED' | 'FINAL_OUTPUT_SUBPROCESS_PROHIBITED'
      readonly ref: WorkGateRef
    }

export interface ReviewSnapshot {
  readonly reviewRef: WorkGateRef
  readonly workRef: WorkGateRef
  readonly responsibleEmployeeId: string
  readonly reviewerEmployeeId: string
  readonly responseOwnerEmployeeId: string
  readonly state: 'requested' | 'accepted' | 'rejected' | 'revision_requested'
  readonly version: number
  readonly resultRefs: readonly WorkGateRef[]
  readonly evidenceRefs: readonly WorkGateRef[]
  /** Responsible employee's criterion-by-criterion assessment, pinned before independent review. */
  readonly dodAssessments: readonly DelegationDodAssessment[]
  /** Server-derived identity/hash pins for every required delegated child result. */
  readonly childResultBindings: readonly ChildResultBinding[]
  /** Exact source session and server-derived pins for every required subprocess result. */
  readonly subprocessParentSessionId?: string
  readonly subprocessResultBindings?: readonly SubprocessResultBinding[]
  readonly deficiencyRefs: readonly WorkGateRef[]
}

/**
 * Explicit evidence-backed assessment for one immutable delegation DOD criterion. `satisfied`
 * records the responsible employee's submission; it is not a substitute for the independent
 * review decision. Evidence refs are validated against the current persisted result snapshot.
 */
export interface DelegationDodAssessment {
  readonly criterionRef: WorkGateRef
  readonly outcome: 'satisfied'
  readonly evidenceRefs: readonly WorkGateRef[]
}

/** Server-derived binding between a delegated child, its final result, and the content hash. */
export interface ChildResultBinding {
  readonly delegationRef: WorkGateRef
  readonly childTaskRef: WorkGateRef
  readonly resultRef: WorkGateRef
  readonly contentHash: string
}

/** Server-verified identity/hash for one subprocess result bound by a parent TaskResult. */
export interface SubprocessResultBinding {
  readonly subprocessRef: WorkGateRef
  readonly resultRef: WorkGateRef
  /** Canonical subprocess result identity, including its `sha256:` prefix. */
  readonly contentHash: string
}

export interface ReviewRequestInput {
  readonly reviewRef: WorkGateRef
  readonly workRef: WorkGateRef
  readonly actorEmployeeId: string
  readonly responsibleEmployeeId: string
  readonly reviewerEmployeeId: string
  readonly responseOwnerEmployeeId: string
  readonly resultRefs: readonly WorkGateRef[]
  readonly evidenceRefs: readonly WorkGateRef[]
  readonly dodAssessments: readonly DelegationDodAssessment[]
  readonly childResultBindings: readonly ChildResultBinding[]
  readonly subprocessParentSessionId?: string
  readonly subprocessResultBindings?: readonly SubprocessResultBinding[]
  readonly expectedWorkVersion: number
  readonly selfApprovalPolicy: 'forbid' | 'allow_low_risk'
  readonly workRisk: 'low' | 'standard' | 'high'
}

export interface ReviewAcceptInput {
  readonly actorEmployeeId: string
  readonly expectedReviewVersion: number
  readonly review: ReviewSnapshot
  readonly completion: CompletionGateResult
  readonly selfApprovalPolicy: 'forbid' | 'allow_low_risk'
  readonly workRisk: 'low' | 'standard' | 'high'
}

export interface ReviewRevisionInput {
  readonly actorEmployeeId: string
  readonly expectedReviewVersion: number
  readonly review: ReviewSnapshot
  readonly deficiencyRefs: readonly WorkGateRef[]
}

export interface ReviewRejectInput {
  readonly actorEmployeeId: string
  readonly expectedReviewVersion: number
  readonly review: ReviewSnapshot
  readonly reasonRefs: readonly WorkGateRef[]
}

export type ReviewTransitionPlan =
  | {
      readonly action: 'review.request'
      readonly nextState: 'requested'
      readonly snapshot: ReviewSnapshot
      readonly wakeEmployeeId: string
      readonly expectedWorkVersion: number
    }
  | {
      readonly action: 'review.accept'
      readonly nextState: 'accepted'
      readonly reviewRef: WorkGateRef
      readonly workRef: WorkGateRef
      readonly expectedReviewVersion: number
      readonly routeFinalOutputToEmployeeId: string
    }
  | {
      readonly action: 'review.request_revision'
      readonly nextState: 'revision_requested'
      readonly reviewRef: WorkGateRef
      readonly workRef: WorkGateRef
      readonly expectedReviewVersion: number
      readonly deficiencyRefs: readonly WorkGateRef[]
      readonly returnWorkTo: 'in_progress'
      readonly wakeEmployeeId: string
    }
  | {
      readonly action: 'review.reject'
      readonly nextState: 'rejected'
      readonly reviewRef: WorkGateRef
      readonly workRef: WorkGateRef
      readonly expectedReviewVersion: number
      readonly reasonRefs: readonly WorkGateRef[]
      readonly returnWorkTo: 'in_progress'
      readonly wakeEmployeeId: string
    }

export type ReviewRejectionCode =
  | 'REVIEW_ACTOR_FORBIDDEN'
  | 'REVIEW_SELF_APPROVAL_FORBIDDEN'
  | 'REVIEW_RESULT_MISSING'
  | 'REVIEW_VERSION_STALE'
  | 'REVIEW_STATE_INVALID'
  | 'REVIEW_COMPLETION_BLOCKED'
  | 'REVIEW_DEFICIENCIES_REQUIRED'
  | 'REVIEW_REJECTION_REASONS_REQUIRED'

export class WorkGateError extends Error {
  constructor(
    readonly code: ReviewRejectionCode,
    message: string
  ) {
    super(message)
    this.name = 'WorkGateError'
  }
}

export const IDLE_BLOCKER_CODES = [
  'ACTIONABLE_ASSIGNED_WORK',
  'ACTIONABLE_INBOX_ITEM',
  'REQUIRED_RESULT_PENDING',
  'DELEGATED_REVIEW_PENDING',
  'COMPLETION_REPAIR_REQUIRED',
  'CLAIMED_WORK_UNSETTLED',
  'RETRYABLE_FAILURE_UNRESOLVED',
] as const

export type IdleBlockerCode = (typeof IDLE_BLOCKER_CODES)[number]

export interface IdleGateInput {
  readonly employeeId: string
  readonly assignedWork: readonly {
    readonly ref: WorkGateRef
    readonly state: 'actionable' | 'terminal' | 'waiting' | 'review_notified'
  }[]
  readonly waits: readonly { readonly workRef: WorkGateRef; readonly valid: boolean }[]
  readonly inboxItems: readonly { readonly ref: WorkGateRef; readonly actionable: boolean }[]
  readonly requiredResults: readonly {
    readonly ref: WorkGateRef
    readonly delivered: boolean
    readonly incorporated: boolean
  }[]
  readonly delegatedReviews: readonly { readonly ref: WorkGateRef; readonly actionable: boolean }[]
  readonly completionBlockers: readonly WorkGateBlocker[]
  readonly claimedWork: readonly {
    readonly ref: WorkGateRef
    readonly disposition: 'completed' | 'released' | 'waiting' | 'unsettled'
  }[]
  readonly failures: readonly { readonly ref: WorkGateRef; readonly retryable: boolean }[]
  readonly circuitBreakerForcedVisibleYield: boolean
}

export type IdleGateResult =
  | {
      readonly outcome: 'idle_allowed'
      readonly disposition: 'clean_idle' | 'visible_circuit_breaker_yield'
      readonly blockers: readonly { readonly code: IdleBlockerCode; readonly ref: WorkGateRef }[]
      readonly stateMutation: 'none'
    }
  | {
      readonly outcome: 'idle_blocked'
      readonly blockerFingerprint: string
      readonly blockers: readonly { readonly code: IdleBlockerCode; readonly ref: WorkGateRef }[]
      readonly stateMutation: 'none'
    }

export interface CircuitBreakerInput {
  readonly currentBlockerFingerprint: string
  readonly priorRepairFingerprints: readonly string[]
  readonly maxRepairAttempts: number
}

export type CircuitBreakerResult =
  | { readonly outcome: 'repair_allowed'; readonly repeatedAttempts: number }
  | {
      readonly outcome: 'visible_yield_required'
      readonly repeatedAttempts: number
      readonly nextReentryReason: {
        readonly kind: 'coordination_gate_blocked'
        readonly blockerFingerprint: string
        readonly attemptedRepairs: number
      }
    }
