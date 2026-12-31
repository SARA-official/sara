import { describe, expect, it } from 'vitest'

import { hashRepresentativeEvidence } from '../atomic-units/promotion/RepresentativeEvidenceContracts'
import type { ReviewCenterItemRecord } from './ReviewCenterRepository'
import type { ResolvedReviewCenterItemSource } from './ReviewCenterSourceResolver'
import {
  REVIEW_CENTER_PREDICTION_MAX_INPUT_BYTES,
  REVIEW_CENTER_SURPRISE_FORMULA_VERSION,
  buildReviewCenterPredictionCapture,
} from './ReviewCenterPredictionContracts'

const TENANT = '11111111-1111-4111-8111-111111111111'
const REVIEWER_A = '22222222-2222-4222-8222-222222222222'
const REVIEWER_B = '33333333-3333-4333-8333-333333333333'
const SOURCE_HASH = 'a'.repeat(64)

function item(): ReviewCenterItemRecord {
  return {
    id: '44444444-4444-4444-8444-444444444444',
    tenantId: TENANT,
    batchId: '55555555-5555-4555-8555-555555555555',
    sourceItemRef: 'blind-item-1',
    sourceRef: 'b'.repeat(64),
    sourceHash: SOURCE_HASH,
    lane: 'au3',
    schemaVersion: 'v2',
    reviewType: 'representative_evidence',
    title: 'Review this item',
    sourceLabel: 'Evaluation source',
    reviewReason: 'Confirm whether the source supports the observation.',
    risk: 'medium',
    status: 'awaiting_review',
    ownerUserId: null,
    revision: 4,
    createdAt: new Date('2026-09-29T12:00:00.000Z'),
    updatedAt: new Date('2026-09-29T12:00:00.000Z'),
    finalizedAt: null,
    batch: {
      id: '55555555-5555-4555-8555-555555555555',
      tenantId: TENANT,
      sourceKind: 'representative_packet',
      packetSourceRef: 'packet:1',
      reviewerPacketSourceRef: 'reviewer-packet:1',
      policySourceRef: 'policy:1',
      packetHash: 'c'.repeat(64),
      reviewerPacketHash: 'd'.repeat(64),
      sourceSnapshotHash: 'e'.repeat(64),
      policyHash: 'f'.repeat(64),
      policyVersion: 'policy-v1',
      schemaVersion: 'v2',
      status: 'open',
      revision: 1,
      createdAt: new Date('2026-09-29T12:00:00.000Z'),
      finalizedAt: null,
    },
  }
}

function source(
  overrides: Partial<ResolvedReviewCenterItemSource> = {}
): ResolvedReviewCenterItemSource {
  return {
    binding: {
      packetHash: 'c'.repeat(64),
      reviewerPacketHash: 'd'.repeat(64),
      sourceSnapshotHash: 'e'.repeat(64),
      policyHash: 'f'.repeat(64),
      policyVersion: 'policy-v1',
      sourceItemRef: 'blind-item-1',
      sourceRef: 'b'.repeat(64),
      sourceHash: SOURCE_HASH,
      lane: 'au3',
    },
    blind: {
      reviewQuestion: 'Is the redacted evidence sufficient?',
      redactedContext: 'The reviewer-visible redacted evidence goes here.',
      evidenceExcerpts: [
        { id: 'excerpt-1', label: 'Observed field', sourceLabel: 'packet', excerpt: 'value=1' },
      ],
      ambiguity: [],
      coverage: 'One privacy-preserving field is shown.',
      limitations: ['Direct identifiers are withheld.'],
      injectionWarning: null,
      technical: [{ label: 'Review lane', value: 'au3' }],
    },
    hidden: {
      producerIdentity: 'not-the-reviewer',
      judgeIdentity: 'not-the-reviewer-either',
      modelIdentity: 'not-the-reviewer-model',
      priorOutcome: 'observed',
      producerStatus: 'observed',
      judgeStatus: 'observed',
      promptInjectionSuspected: false,
      producerObservation: { private: true },
      observationFormContext: null,
    },
    ...overrides,
  }
}

describe('ReviewCenterPredictionContracts', () => {
  it('binds the same complete blind snapshot to tenant, reviewer, item, revision, and source hash', () => {
    const reviewItem = item()
    const resolved = source()
    const first = buildReviewCenterPredictionCapture({
      tenantId: TENANT,
      userId: REVIEWER_A,
      item: reviewItem,
      source: resolved,
      expectedRevision: 4,
    })
    const secondReviewer = buildReviewCenterPredictionCapture({
      tenantId: TENANT,
      userId: REVIEWER_B,
      item: reviewItem,
      source: resolved,
      expectedRevision: 4,
    })

    expect(first).toMatchObject({
      tenantId: TENANT,
      userId: REVIEWER_A,
      reviewItemId: reviewItem.id,
      expectedRevision: 4,
      expectedSourceHash: SOURCE_HASH,
      options: ['accepted', 'rejected', 'corrected'],
    })
    expect(first.idempotencyKey).not.toBe(secondReviewer.idempotencyKey)
    expect(first.decisionContextHash).not.toBe(secondReviewer.decisionContextHash)
    expect(JSON.stringify(first.situation)).not.toContain('private')
    expect(JSON.stringify(first.situation)).not.toContain('priorOutcome')
    expect(REVIEW_CENTER_SURPRISE_FORMULA_VERSION).toBe('binary-choice-mismatch.v1')
  })

  it('refuses an oversized complete reviewer-visible snapshot rather than silently truncating it', () => {
    const oversized = source()
    oversized.blind.redactedContext = 'x'.repeat(REVIEW_CENTER_PREDICTION_MAX_INPUT_BYTES + 1)
    expect(() =>
      buildReviewCenterPredictionCapture({
        tenantId: TENANT,
        userId: REVIEWER_A,
        item: item(),
        source: oversized,
        expectedRevision: 4,
      })
    ).toThrow('redacted context bound')
  })

  it('rejects a source binding mismatch instead of creating a prediction for different evidence', () => {
    const mismatched = source({
      binding: { ...source().binding, sourceHash: hashRepresentativeEvidence('different') },
    })
    expect(() =>
      buildReviewCenterPredictionCapture({
        tenantId: TENANT,
        userId: REVIEWER_A,
        item: item(),
        source: mismatched,
        expectedRevision: 4,
      })
    ).toThrow('source does not match')
  })
})
