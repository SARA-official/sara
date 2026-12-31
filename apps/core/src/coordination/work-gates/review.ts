import type {
  ReviewAcceptInput,
  ReviewRejectInput,
  ReviewRequestInput,
  ReviewRevisionInput,
  ReviewTransitionPlan,
} from './contracts'
import { WorkGateError } from './contracts'

function selfApprovalAllowed(input: {
  actorEmployeeId: string
  responsibleEmployeeId: string
  selfApprovalPolicy: 'forbid' | 'allow_low_risk'
  workRisk: 'low' | 'standard' | 'high'
}): boolean {
  if (input.actorEmployeeId !== input.responsibleEmployeeId) return true
  return input.selfApprovalPolicy === 'allow_low_risk' && input.workRisk === 'low'
}

export function planReviewRequest(input: ReviewRequestInput): ReviewTransitionPlan {
  if (input.actorEmployeeId !== input.responsibleEmployeeId) {
    throw new WorkGateError(
      'REVIEW_ACTOR_FORBIDDEN',
      'Only the responsible employee may request review.'
    )
  }
  if (input.resultRefs.length === 0) {
    throw new WorkGateError(
      'REVIEW_RESULT_MISSING',
      'Review requests require persisted result refs.'
    )
  }
  if (
    !selfApprovalAllowed({
      actorEmployeeId: input.reviewerEmployeeId,
      responsibleEmployeeId: input.responsibleEmployeeId,
      selfApprovalPolicy: input.selfApprovalPolicy,
      workRisk: input.workRisk,
    })
  ) {
    throw new WorkGateError(
      'REVIEW_SELF_APPROVAL_FORBIDDEN',
      'Self-review requires explicit deterministic low-risk policy.'
    )
  }
  return {
    action: 'review.request',
    nextState: 'requested',
    snapshot: {
      reviewRef: input.reviewRef,
      workRef: input.workRef,
      responsibleEmployeeId: input.responsibleEmployeeId,
      reviewerEmployeeId: input.reviewerEmployeeId,
      responseOwnerEmployeeId: input.responseOwnerEmployeeId,
      state: 'requested',
      version: 1,
      resultRefs: input.resultRefs,
      evidenceRefs: input.evidenceRefs,
      dodAssessments: input.dodAssessments,
      childResultBindings: input.childResultBindings,
      subprocessParentSessionId: input.subprocessParentSessionId,
      subprocessResultBindings: input.subprocessResultBindings,
      deficiencyRefs: [],
    },
    wakeEmployeeId: input.reviewerEmployeeId,
    expectedWorkVersion: input.expectedWorkVersion,
  }
}

export function planReviewAccept(input: ReviewAcceptInput): ReviewTransitionPlan {
  if (input.review.version !== input.expectedReviewVersion) {
    throw new WorkGateError('REVIEW_VERSION_STALE', 'Review version no longer matches.')
  }
  if (input.review.state !== 'requested') {
    throw new WorkGateError('REVIEW_STATE_INVALID', 'Only requested reviews may be accepted.')
  }
  if (input.actorEmployeeId !== input.review.reviewerEmployeeId) {
    throw new WorkGateError(
      'REVIEW_ACTOR_FORBIDDEN',
      'Only the assigned reviewer may accept review.'
    )
  }
  if (
    !selfApprovalAllowed({
      actorEmployeeId: input.actorEmployeeId,
      responsibleEmployeeId: input.review.responsibleEmployeeId,
      selfApprovalPolicy: input.selfApprovalPolicy,
      workRisk: input.workRisk,
    })
  ) {
    throw new WorkGateError(
      'REVIEW_SELF_APPROVAL_FORBIDDEN',
      'Self-approval requires explicit deterministic low-risk policy.'
    )
  }
  if (input.completion.outcome === 'blocked') {
    throw new WorkGateError(
      'REVIEW_COMPLETION_BLOCKED',
      `Completion is blocked by ${input.completion.blockerFingerprint}.`
    )
  }
  return {
    action: 'review.accept',
    nextState: 'accepted',
    reviewRef: input.review.reviewRef,
    workRef: input.review.workRef,
    expectedReviewVersion: input.expectedReviewVersion,
    routeFinalOutputToEmployeeId: input.review.responseOwnerEmployeeId,
  }
}

export function planReviewRevision(input: ReviewRevisionInput): ReviewTransitionPlan {
  if (input.review.version !== input.expectedReviewVersion) {
    throw new WorkGateError('REVIEW_VERSION_STALE', 'Review version no longer matches.')
  }
  if (input.review.state !== 'requested') {
    throw new WorkGateError('REVIEW_STATE_INVALID', 'Only requested reviews may request revision.')
  }
  if (input.actorEmployeeId !== input.review.reviewerEmployeeId) {
    throw new WorkGateError(
      'REVIEW_ACTOR_FORBIDDEN',
      'Only the assigned reviewer may request revision.'
    )
  }
  if (
    input.deficiencyRefs.length === 0 ||
    new Set(input.deficiencyRefs).size !== input.deficiencyRefs.length
  ) {
    throw new WorkGateError(
      'REVIEW_DEFICIENCIES_REQUIRED',
      'Revision requires unique exact deficiency refs.'
    )
  }
  return {
    action: 'review.request_revision',
    nextState: 'revision_requested',
    reviewRef: input.review.reviewRef,
    workRef: input.review.workRef,
    expectedReviewVersion: input.expectedReviewVersion,
    deficiencyRefs: input.deficiencyRefs,
    returnWorkTo: 'in_progress',
    wakeEmployeeId: input.review.responsibleEmployeeId,
  }
}

export function planReviewReject(input: ReviewRejectInput): ReviewTransitionPlan {
  if (input.review.version !== input.expectedReviewVersion) {
    throw new WorkGateError('REVIEW_VERSION_STALE', 'Review version no longer matches.')
  }
  if (input.review.state !== 'requested') {
    throw new WorkGateError('REVIEW_STATE_INVALID', 'Only requested reviews may be rejected.')
  }
  if (input.actorEmployeeId !== input.review.reviewerEmployeeId) {
    throw new WorkGateError(
      'REVIEW_ACTOR_FORBIDDEN',
      'Only the assigned reviewer may reject review.'
    )
  }
  if (input.reasonRefs.length === 0 || new Set(input.reasonRefs).size !== input.reasonRefs.length) {
    throw new WorkGateError(
      'REVIEW_REJECTION_REASONS_REQUIRED',
      'Review rejection requires unique exact reason refs.'
    )
  }
  return {
    action: 'review.reject',
    nextState: 'rejected',
    reviewRef: input.review.reviewRef,
    workRef: input.review.workRef,
    expectedReviewVersion: input.expectedReviewVersion,
    reasonRefs: input.reasonRefs,
    returnWorkTo: 'in_progress',
    wakeEmployeeId: input.review.responsibleEmployeeId,
  }
}
