import { hashRepresentativeEvidence } from '../atomic-units/promotion/RepresentativeEvidenceContracts'
import type { ReviewCenterItemRecord } from './ReviewCenterRepository'
import type { ResolvedReviewCenterItemSource } from './ReviewCenterSourceResolver'

export const REVIEW_CENTER_PREDICTION_SCHEMA = 'sara.review-center-prediction.v1' as const
export const REVIEW_CENTER_SURPRISE_FORMULA_VERSION = 'binary-choice-mismatch.v1' as const
export const REVIEW_CENTER_PREDICTION_MAX_INPUT_BYTES = 64 * 1024

export const REVIEW_CENTER_PREDICTION_OPTIONS = ['accepted', 'rejected', 'corrected'] as const
export type ReviewCenterPredictedChoice = (typeof REVIEW_CENTER_PREDICTION_OPTIONS)[number]

export interface ReviewCenterPredictionCapture {
  tenantId: string
  userId: string
  reviewItemId: string
  expectedRevision: number
  expectedSourceHash: string
  idempotencyKey: string
  decisionContextHash: string
  situation: Record<string, unknown>
  options: readonly ReviewCenterPredictedChoice[]
  sourceRefs: readonly string[]
  objectRefs: readonly string[]
}

export interface BuildReviewCenterPredictionCaptureInput {
  tenantId: string
  userId: string
  item: ReviewCenterItemRecord
  source: ResolvedReviewCenterItemSource
  expectedRevision: number
}

function completeText(value: string, label: string, limit: number): string {
  if (Buffer.byteLength(value, 'utf8') > limit) {
    throw new Error(`Review Center prediction input exceeds the ${label} bound.`)
  }
  return value
}

function completeTextList(values: readonly string[], label: string, textLimit: number): string[] {
  return values.map((value, index) => completeText(value, `${label}[${index}]`, textLimit))
}

/**
 * Construct the exact immutable input shared by the Review Center GET status lookup and the
 * off-foreground prediction worker. This intentionally reads `source.blind` only. In particular,
 * it must never pull producer/judge identity, prior outcome, raw producer observation, or reviewer
 * observation-form context from `source.hidden`.
 */
export function buildReviewCenterPredictionCapture(
  input: BuildReviewCenterPredictionCaptureInput
): ReviewCenterPredictionCapture {
  const tenantId = input.tenantId.trim().toLowerCase()
  const userId = input.userId.trim().toLowerCase()
  const itemTenantId = input.item.tenantId.trim().toLowerCase()
  const expectedSourceHash = input.item.sourceHash.trim().toLowerCase()

  if (!tenantId || !userId || tenantId !== itemTenantId) {
    throw new Error('Review Center prediction requires an authenticated, tenant-bound viewer.')
  }
  if (
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    input.expectedRevision !== input.item.revision
  ) {
    throw new Error('Review Center prediction revision does not match the loaded item.')
  }
  if (
    !/^[a-f0-9]{64}$/.test(expectedSourceHash) ||
    input.source.binding.sourceHash.trim().toLowerCase() !== expectedSourceHash ||
    input.source.binding.sourceItemRef !== input.item.sourceItemRef ||
    input.source.binding.sourceRef !== input.item.sourceRef ||
    input.source.binding.lane !== input.item.lane
  ) {
    throw new Error('Review Center prediction source does not match the persisted item binding.')
  }

  const blind = input.source.blind
  const situation: Record<string, unknown> = {
    channel: 'review_center',
    review_type: completeText(input.item.reviewType, 'review type', 100),
    risk: input.item.risk,
    reversibility: false,
    review_question: completeText(blind.reviewQuestion, 'review question', 4_000),
    redacted_context: completeText(blind.redactedContext, 'redacted context', 32 * 1024),
    evidence_excerpts: blind.evidenceExcerpts.map((excerpt, index) => ({
      id: completeText(excerpt.id, `evidence excerpt ${index} ID`, 500),
      label: completeText(excerpt.label, `evidence excerpt ${index} label`, 500),
      source_label: completeText(
        excerpt.sourceLabel,
        `evidence excerpt ${index} source label`,
        500
      ),
      excerpt: completeText(excerpt.excerpt, `evidence excerpt ${index}`, 8 * 1024),
    })),
    ambiguity: completeTextList(blind.ambiguity, 'ambiguity', 2_000),
    coverage: completeText(blind.coverage, 'coverage', 4_000),
    limitations: completeTextList(blind.limitations, 'limitation', 2_000),
    injection_warning: blind.injectionWarning
      ? completeText(blind.injectionWarning, 'injection warning', 2_000)
      : null,
    technical: blind.technical.map((entry, index) => ({
      label: completeText(entry.label, `technical entry ${index} label`, 500),
      value: completeText(entry.value, `technical entry ${index} value`, 4_000),
    })),
  }
  if (
    Buffer.byteLength(JSON.stringify(situation), 'utf8') > REVIEW_CENTER_PREDICTION_MAX_INPUT_BYTES
  ) {
    throw new Error('Review Center prediction input exceeds the model-safe complete-context bound.')
  }
  const options = [...REVIEW_CENTER_PREDICTION_OPTIONS]
  const sourceRefs = [
    `review_source:${input.item.sourceRef}`,
    `review_packet:${input.item.batch.reviewerPacketHash}`,
  ]
  const objectRefs = [`review_item:${input.item.id}`]
  const decisionContextHash = hashRepresentativeEvidence({
    schema: REVIEW_CENTER_PREDICTION_SCHEMA,
    tenant_id: tenantId,
    user_id: userId,
    review_item_id: input.item.id,
    revision: input.expectedRevision,
    source_hash: expectedSourceHash,
    situation_json: situation,
    options_json: options,
    source_refs: sourceRefs,
    object_refs: objectRefs,
  })
  const idempotencyKey = [
    'review_center_prediction',
    userId,
    input.item.id,
    String(input.expectedRevision),
    expectedSourceHash,
  ].join(':')

  return {
    tenantId,
    userId,
    reviewItemId: input.item.id,
    expectedRevision: input.expectedRevision,
    expectedSourceHash,
    idempotencyKey,
    decisionContextHash,
    situation,
    options,
    sourceRefs,
    objectRefs,
  }
}

export function isReviewCenterReviewerIndependent(
  source: ResolvedReviewCenterItemSource,
  userId: string
): boolean {
  if (source.binding.lane === 'tool_broker') return true
  const reviewerIdentityHash = hashRepresentativeEvidence(userId.trim())
  const conflicts = [
    source.hidden.producerIdentity,
    source.hidden.judgeIdentity,
    source.hidden.modelIdentity,
  ].filter((value): value is string => typeof value === 'string')
  return !conflicts.includes(reviewerIdentityHash)
}
