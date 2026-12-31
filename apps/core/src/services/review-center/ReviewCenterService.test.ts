import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../../config/redis', () => ({ getRedis: vi.fn() }))

import type {
  CreateReviewBulkPreviewPersistenceInput,
  FinalizeReviewItemPersistenceInput,
  RegisterReviewBatchPersistenceInput,
  SaveReviewBulkConfirmationPersistenceInput,
  ReviewCenterBulkPreviewRecord,
  ReviewCenterItemRecord,
  ReviewCenterRepository,
} from './ReviewCenterRepository'
import type { DecisionObservationCapture } from '../DecisionObservationService'
import { hashRepresentativeEvidence } from '../atomic-units/promotion/RepresentativeEvidenceContracts'
import {
  ReviewCenterService,
  type ReviewCenterDecisionSigner,
  type ReviewCenterSourceResolver,
} from './ReviewCenterService'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const REVIEWER = '33333333-3333-4333-8333-333333333333'
const ITEM_ID = '44444444-4444-4444-8444-444444444444'
const BATCH_ID = '55555555-5555-4555-8555-555555555555'
const SOURCE_ITEM_REF = '9'.repeat(64)

function itemRecord(overrides: Partial<ReviewCenterItemRecord> = {}): ReviewCenterItemRecord {
  return {
    id: ITEM_ID,
    tenantId: TENANT_A,
    batchId: BATCH_ID,
    sourceItemRef: SOURCE_ITEM_REF,
    sourceRef: 'source-record-1',
    sourceHash: 'c'.repeat(64),
    lane: 'au3',
    schemaVersion: 'sara.atomic-unit.representative-blind-review-packet.v2',
    reviewType: 'representative_evidence',
    title: 'Review prepared source evidence',
    sourceLabel: 'Prepared source',
    reviewReason: 'Independent review is required.',
    risk: 'high',
    status: 'awaiting_review',
    ownerUserId: null,
    revision: 3,
    createdAt: new Date('2026-07-15T10:00:00.000Z'),
    updatedAt: new Date('2026-07-15T10:00:00.000Z'),
    finalizedAt: null,
    batch: {
      id: BATCH_ID,
      tenantId: TENANT_A,
      sourceKind: 'au3_representative_v2',
      packetSourceRef: 'tool-broker-artifact:66666666-6666-4666-8666-666666666666',
      reviewerPacketSourceRef: 'tool-broker-artifact:77777777-7777-4777-8777-777777777777',
      policySourceRef: 'tool-broker-artifact:88888888-8888-4888-8888-888888888888',
      packetHash: 'a'.repeat(64),
      reviewerPacketHash: 'b'.repeat(64),
      sourceSnapshotHash: 'd'.repeat(64),
      policyHash: 'e'.repeat(64),
      policyVersion: '1.0.0',
      schemaVersion: 'sara.atomic-unit.representative-internal-adjudication-packet.v2',
      status: 'open',
      revision: 1,
      createdAt: new Date('2026-07-15T10:00:00.000Z'),
      finalizedAt: null,
    },
    ...overrides,
  }
}

function sourceResolver(overrides: Record<string, unknown> = {}): ReviewCenterSourceResolver {
  return {
    resolveItem: vi.fn(async () => ({
      binding: {
        packetHash: 'a'.repeat(64),
        reviewerPacketHash: 'b'.repeat(64),
        sourceSnapshotHash: 'd'.repeat(64),
        policyHash: 'e'.repeat(64),
        policyVersion: '1.0.0',
        sourceItemRef: SOURCE_ITEM_REF,
        sourceRef: 'source-record-1',
        sourceHash: 'c'.repeat(64),
        lane: 'au3' as const,
      },
      blind: {
        reviewQuestion: 'Does this redacted source support the expected observation?',
        redactedContext: 'Status is active. The direct identifier is pseudonymized.',
        evidenceExcerpts: [
          {
            id: 'field-1',
            label: 'Status',
            sourceLabel: 'Prepared source',
            excerpt: 'active',
          },
        ],
        ambiguity: [],
        coverage: 'One redacted source snapshot is available.',
        limitations: ['Direct identifiers are withheld.'],
        injectionWarning: null,
        technical: [{ label: 'Source hash', value: 'c'.repeat(64) }],
      },
      hidden: {
        producerIdentity: 'must-never-leak',
        judgeIdentity: 'must-never-leak',
        modelIdentity: 'must-never-leak',
        priorOutcome: 'must-never-leak',
        producerStatus: 'observed' as const,
        judgeStatus: 'observed' as const,
        promptInjectionSuspected: false,
        producerObservation: null,
        observationFormContext: null,
      },
      ...overrides,
    })),
  }
}

function signer(): ReviewCenterDecisionSigner {
  return {
    sign: vi.fn(async () => ({
      keyEnvelopeId: '99999999-9999-4999-8999-999999999999',
      keyId: 'reviewer-key-v1',
      publicKeyFingerprint: 'f'.repeat(64),
      signatureBase64: Buffer.from('signature').toString('base64'),
    })),
  }
}

describe('ReviewCenterService', () => {
  it('returns a blind presentation without hidden producer, judge, model, or outcome data', async () => {
    const repository = {
      getItem: vi.fn(async () => itemRecord()),
      getDraft: vi.fn(async () => null),
    } as unknown as ReviewCenterRepository
    const service = new ReviewCenterService(repository, sourceResolver(), signer())

    const result = await service.getItem({
      tenantId: TENANT_A,
      itemId: ITEM_ID,
      reviewerUserId: REVIEWER,
    })
    const serialized = JSON.stringify(result)

    expect(result.redactedContext).toContain('pseudonymized')
    expect(serialized).not.toMatch(/producerIdentity|judgeIdentity|modelIdentity|priorOutcome/)
    expect(serialized).not.toContain('must-never-leak')
  })

  it('reports a scheduled prediction only after durable enqueue and never exposes its choice', async () => {
    const repository = {
      getItem: vi.fn(async () => itemRecord()),
      getDraft: vi.fn(async () => null),
    } as unknown as ReviewCenterRepository
    const findReviewPrediction = vi.fn(async () => null)
    const enqueuePrediction = vi.fn(async () => undefined)
    const service = new ReviewCenterService(
      repository,
      sourceResolver(),
      signer(),
      undefined,
      undefined,
      null,
      { captureBestEffort: vi.fn(), findReviewPrediction },
      enqueuePrediction
    )

    const result = await service.getItem({
      tenantId: TENANT_A,
      itemId: ITEM_ID,
      reviewerUserId: REVIEWER,
    })

    expect(result.predictionCapture).toEqual({ status: 'scheduled', occurredAt: null })
    expect(enqueuePrediction).toHaveBeenCalledWith({
      tenantId: TENANT_A,
      reviewerId: REVIEWER,
      reviewItemId: ITEM_ID,
      expectedRevision: 3,
      expectedSourceHash: 'c'.repeat(64),
    })
    expect(JSON.stringify(result)).not.toMatch(/predictedChoice|predicted_choice|must-never-leak/)
  })

  it('reports an exact recorded prediction without enqueueing another job', async () => {
    const repository = {
      getItem: vi.fn(async () => itemRecord()),
      getDraft: vi.fn(async () => null),
    } as unknown as ReviewCenterRepository
    const findReviewPrediction = vi.fn(async () => ({
      occurredAt: new Date('2026-09-29T13:00:00.000Z'),
    }))
    const enqueuePrediction = vi.fn(async () => undefined)
    const service = new ReviewCenterService(
      repository,
      sourceResolver(),
      signer(),
      undefined,
      undefined,
      null,
      { captureBestEffort: vi.fn(), findReviewPrediction },
      enqueuePrediction
    )

    const result = await service.getItem({
      tenantId: TENANT_A,
      itemId: ITEM_ID,
      reviewerUserId: REVIEWER,
    })

    expect(result.predictionCapture).toEqual({
      status: 'recorded',
      occurredAt: '2026-09-29T13:00:00.000Z',
    })
    expect(enqueuePrediction).not.toHaveBeenCalled()
  })

  it('keeps the item readable and reports unavailable when prediction enqueue fails', async () => {
    const repository = {
      getItem: vi.fn(async () => itemRecord()),
      getDraft: vi.fn(async () => null),
    } as unknown as ReviewCenterRepository
    const service = new ReviewCenterService(
      repository,
      sourceResolver(),
      signer(),
      undefined,
      undefined,
      null,
      { captureBestEffort: vi.fn(), findReviewPrediction: vi.fn(async () => null) },
      vi.fn(async () => {
        throw new Error('queue unavailable')
      })
    )

    const result = await service.getItem({
      tenantId: TENANT_A,
      itemId: ITEM_ID,
      reviewerUserId: REVIEWER,
    })

    expect(result.predictionCapture).toEqual({ status: 'unavailable', occurredAt: null })
    expect(result.redactedContext).toContain('pseudonymized')
  })

  it('does not predict after a human draft choice or for a finalized item', async () => {
    const findReviewPrediction = vi.fn()
    const enqueuePrediction = vi.fn()
    const observations = { captureBestEffort: vi.fn(), findReviewPrediction }
    const draftRepository = {
      getItem: vi.fn(async () => itemRecord()),
      getDraft: vi.fn(async () => ({
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        tenantId: TENANT_A,
        itemId: ITEM_ID,
        reviewerUserId: REVIEWER,
        decision: 'incorrect' as const,
        notes: '',
        changes: '',
        correction: null,
        observation: null,
        revision: 3,
        createdAt: new Date('2026-09-29T13:00:00.000Z'),
        updatedAt: new Date('2026-09-29T13:00:00.000Z'),
      })),
    } as unknown as ReviewCenterRepository
    const finalizedRepository = {
      getItem: vi.fn(async () => itemRecord({ status: 'finalized' })),
      getDraft: vi.fn(async () => null),
    } as unknown as ReviewCenterRepository
    const makeService = (repository: ReviewCenterRepository) =>
      new ReviewCenterService(
        repository,
        sourceResolver(),
        signer(),
        undefined,
        undefined,
        null,
        observations,
        enqueuePrediction
      )

    const draftResult = await makeService(draftRepository).getItem({
      tenantId: TENANT_A,
      itemId: ITEM_ID,
      reviewerUserId: REVIEWER,
    })
    const finalizedResult = await makeService(finalizedRepository).getItem({
      tenantId: TENANT_A,
      itemId: ITEM_ID,
      reviewerUserId: REVIEWER,
    })

    expect(draftResult.predictionCapture?.status).toBe('not_eligible')
    expect(finalizedResult.predictionCapture?.status).toBe('not_eligible')
    expect(findReviewPrediction).not.toHaveBeenCalled()
    expect(enqueuePrediction).not.toHaveBeenCalled()
  })

  it('does not enqueue a prediction for a reviewer who fails the independence gate', async () => {
    const repository = {
      getItem: vi.fn(async () => itemRecord()),
      getDraft: vi.fn(async () => null),
    } as unknown as ReviewCenterRepository
    const baseSource = await sourceResolver().resolveItem({
      tenantId: TENANT_A,
      item: itemRecord(),
    })
    const source = sourceResolver({
      hidden: {
        ...baseSource.hidden,
        producerIdentity: hashRepresentativeEvidence(REVIEWER),
      },
    })
    const findReviewPrediction = vi.fn()
    const enqueuePrediction = vi.fn()
    const service = new ReviewCenterService(
      repository,
      source,
      signer(),
      undefined,
      undefined,
      null,
      { captureBestEffort: vi.fn(), findReviewPrediction },
      enqueuePrediction
    )

    const result = await service.getItem({
      tenantId: TENANT_A,
      itemId: ITEM_ID,
      reviewerUserId: REVIEWER,
    })

    expect(result.predictionCapture?.status).toBe('not_eligible')
    expect(findReviewPrediction).not.toHaveBeenCalled()
    expect(enqueuePrediction).not.toHaveBeenCalled()
  })

  it('rejects a stale optimistic revision before saving a draft', async () => {
    const repository = {
      getItem: vi.fn(async () => itemRecord()),
      getDraft: vi.fn(async () => null),
      saveDraft: vi.fn(),
    } as unknown as ReviewCenterRepository
    const service = new ReviewCenterService(repository, sourceResolver(), signer())

    await expect(
      service.saveDraft({
        tenantId: TENANT_A,
        reviewerUserId: REVIEWER,
        itemId: ITEM_ID,
        expectedRevision: '2.c'.concat('c'.repeat(11)),
        decision: 'incorrect',
        notes: 'The source does not support this.',
        changes: '',
      })
    ).rejects.toEqual(expect.objectContaining({ code: 'STALE_REVIEW_REVISION', statusCode: 409 }))
    expect(repository.saveDraft).not.toHaveBeenCalled()
  })

  it('returns the same finalized result and backfills identical observation evidence on retry', async () => {
    const finalized = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      itemId: ITEM_ID,
      tenantId: TENANT_A,
      idempotencyKey: 'finalize-1',
      requestHash: 'request-hash',
      finalizedAt: new Date('2026-07-15T11:00:00.000Z'),
      status: 'finalized' as const,
      auditRef: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    }
    const repository = {
      getDecisionByIdempotency: vi.fn().mockResolvedValueOnce(null),
      getItem: vi.fn(async () => itemRecord()),
      getDraft: vi.fn(async () => null),
      finalizeItem: vi.fn(async (input: { requestHash: string }) => ({
        ...finalized,
        requestHash: input.requestHash,
      })),
    } as unknown as ReviewCenterRepository
    const source = sourceResolver()
    const decisionSigner = signer()
    const captureBestEffort = vi.fn(async (_capture: DecisionObservationCapture) => 'observation-1')
    const service = new ReviewCenterService(
      repository,
      source,
      decisionSigner,
      undefined,
      undefined,
      null,
      { captureBestEffort }
    )
    const input = {
      tenantId: TENANT_A,
      reviewerUserId: REVIEWER,
      itemId: ITEM_ID,
      expectedRevision: '3.'.concat('c'.repeat(12)),
      idempotencyKey: 'finalize-1',
      decision: 'incorrect' as const,
      notes: 'The expected claim is not supported.',
      changes: '',
    }

    const first = await service.finalizeItem(input)
    const storedRequestHash = (repository.finalizeItem as ReturnType<typeof vi.fn>).mock.calls[0][0]
      .requestHash
    ;(repository.getDecisionByIdempotency as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ...finalized,
      requestHash: storedRequestHash,
    })
    const second = await service.finalizeItem(input)

    expect(second).toEqual(first)
    expect(repository.finalizeItem).toHaveBeenCalledTimes(1)
    expect(decisionSigner.sign).toHaveBeenCalledTimes(1)
    expect(captureBestEffort).toHaveBeenCalledTimes(2)
    expect(captureBestEffort.mock.calls[1]?.[0]).toEqual(captureBestEffort.mock.calls[0]?.[0])
    expect(captureBestEffort).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tenantId: TENANT_A,
        userId: REVIEWER,
        family: 'proposal_review',
        options: ['accepted', 'rejected', 'corrected'],
        actualChoice: 'rejected',
        sourceRefs: [
          `review_decision:${finalized.id}`,
          `review_item:${ITEM_ID}`,
          'review_source:source-record-1',
        ],
        idempotencyKey: `proposal_review:${finalized.id}`,
      })
    )
  })

  it.each([
    ['attached', false],
    ['already_attached', false],
    ['miss', true],
    [null, false],
  ] as const)(
    'finalize prediction attach result %s uses legacy actual-only capture only on miss',
    async (attachResult, expectLegacyCapture) => {
      const repository = {
        getDecisionByIdempotency: vi.fn(async () => null),
        getItem: vi.fn(async () => itemRecord()),
        getDraft: vi.fn(async () => null),
        finalizeItem: vi.fn(async (input: { requestHash: string }) => ({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          itemId: ITEM_ID,
          tenantId: TENANT_A,
          idempotencyKey: 'finalize-prediction',
          requestHash: input.requestHash,
          finalizedAt: new Date('2026-07-15T11:00:00.000Z'),
          status: 'finalized' as const,
          auditRef: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        })),
      } as unknown as ReviewCenterRepository
      const captureBestEffort = vi.fn(async () => 'legacy-observation')
      const attachPredictedChoiceBestEffort = vi.fn(async () => attachResult)
      const service = new ReviewCenterService(
        repository,
        sourceResolver(),
        signer(),
        undefined,
        undefined,
        null,
        { captureBestEffort, attachPredictedChoiceBestEffort }
      )

      await expect(
        service.finalizeItem({
          tenantId: TENANT_A,
          reviewerUserId: REVIEWER,
          itemId: ITEM_ID,
          expectedRevision: `3.${'c'.repeat(12)}`,
          idempotencyKey: 'finalize-prediction',
          decision: 'incorrect',
          notes: 'The source does not support the claim.',
          changes: '',
        })
      ).resolves.toEqual(
        expect.objectContaining({ status: expect.objectContaining({ value: 'approved' }) })
      )

      expect(attachPredictedChoiceBestEffort).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: TENANT_A,
          userId: REVIEWER,
          actualChoice: 'rejected',
        })
      )
      expect(captureBestEffort).toHaveBeenCalledTimes(expectLegacyCapture ? 1 : 0)
    }
  )

  it('reattaches the same pre-choice observation on an idempotent finalized retry', async () => {
    const input = {
      tenantId: TENANT_A,
      reviewerUserId: REVIEWER,
      itemId: ITEM_ID,
      expectedRevision: `3.${'c'.repeat(12)}`,
      idempotencyKey: 'finalize-prediction-retry',
      decision: 'incorrect' as const,
      notes: 'The source does not support the claim.',
      changes: '',
    }
    const finalized = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      itemId: ITEM_ID,
      tenantId: TENANT_A,
      idempotencyKey: input.idempotencyKey,
      finalizedAt: new Date('2026-07-15T11:00:00.000Z'),
      status: 'finalized' as const,
      auditRef: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    }
    const getDecisionByIdempotency = vi.fn().mockResolvedValueOnce(null)
    const getItem = vi
      .fn()
      .mockResolvedValueOnce(itemRecord())
      .mockResolvedValueOnce(itemRecord({ status: 'finalized', revision: 4 }))
    const repository = {
      getDecisionByIdempotency,
      getItem,
      getDraft: vi.fn(async () => null),
      finalizeItem: vi.fn(async (payload: { requestHash: string }) => ({
        ...finalized,
        requestHash: payload.requestHash,
      })),
    } as unknown as ReviewCenterRepository
    const attachPredictedChoiceBestEffort = vi
      .fn()
      .mockResolvedValueOnce('attached')
      .mockResolvedValueOnce('already_attached')
    const captureBestEffort = vi.fn()
    const service = new ReviewCenterService(
      repository,
      sourceResolver(),
      signer(),
      undefined,
      undefined,
      null,
      { captureBestEffort, attachPredictedChoiceBestEffort }
    )

    const first = await service.finalizeItem(input)
    const storedRequestHash = (repository.finalizeItem as ReturnType<typeof vi.fn>).mock.calls[0][0]
      .requestHash
    getDecisionByIdempotency.mockResolvedValueOnce({
      ...finalized,
      requestHash: storedRequestHash,
    })
    const second = await service.finalizeItem(input)

    expect(second).toEqual(first)
    expect(attachPredictedChoiceBestEffort).toHaveBeenCalledTimes(2)
    expect(attachPredictedChoiceBestEffort.mock.calls[1]?.[0]).toEqual(
      attachPredictedChoiceBestEffort.mock.calls[0]?.[0]
    )
    expect(captureBestEffort).not.toHaveBeenCalled()
  })

  it('rejects source or packet tampering before signing or persistence', async () => {
    const repository = {
      getDecisionByIdempotency: vi.fn(async () => null),
      getItem: vi.fn(async () => itemRecord()),
      getDraft: vi.fn(async () => null),
      finalizeItem: vi.fn(),
    } as unknown as ReviewCenterRepository
    const source = sourceResolver({
      binding: {
        packetHash: '0'.repeat(64),
        reviewerPacketHash: 'b'.repeat(64),
        sourceSnapshotHash: 'd'.repeat(64),
        policyHash: 'e'.repeat(64),
        policyVersion: '1.0.0',
        sourceItemRef: SOURCE_ITEM_REF,
        sourceRef: 'source-record-1',
        sourceHash: 'c'.repeat(64),
        lane: 'au3' as const,
      },
    })
    const decisionSigner = signer()
    const service = new ReviewCenterService(repository, source, decisionSigner)

    await expect(
      service.finalizeItem({
        tenantId: TENANT_A,
        reviewerUserId: REVIEWER,
        itemId: ITEM_ID,
        expectedRevision: '3.'.concat('c'.repeat(12)),
        idempotencyKey: 'finalize-tampered',
        decision: 'incorrect',
        notes: 'Tamper test.',
        changes: '',
      })
    ).rejects.toEqual(expect.objectContaining({ code: 'REVIEW_SOURCE_BINDING_MISMATCH' }))
    expect(decisionSigner.sign).not.toHaveBeenCalled()
    expect(repository.finalizeItem).not.toHaveBeenCalled()
  })

  it('passes the authenticated tenant to every repository and source read', async () => {
    const row = itemRecord({
      tenantId: TENANT_B,
      batch: { ...itemRecord().batch, tenantId: TENANT_B },
    })
    const repository = {
      getItem: vi.fn(async () => row),
      getDraft: vi.fn(async () => null),
    } as unknown as ReviewCenterRepository
    const source = sourceResolver()
    const service = new ReviewCenterService(repository, source, signer())

    await service.getItem({ tenantId: TENANT_B, itemId: ITEM_ID, reviewerUserId: REVIEWER })

    expect(repository.getItem).toHaveBeenCalledWith({ tenantId: TENANT_B, itemId: ITEM_ID })
    expect(repository.getDraft).toHaveBeenCalledWith({
      tenantId: TENANT_B,
      itemId: ITEM_ID,
      reviewerUserId: REVIEWER,
    })
    expect(source.resolveItem).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_B }))
  })

  it('rejects a repository row that escapes the authenticated tenant scope', async () => {
    const foreign = itemRecord({
      tenantId: TENANT_B,
      batch: { ...itemRecord().batch, tenantId: TENANT_B },
    })
    const repository = {
      getItem: vi.fn(async () => foreign),
      getDraft: vi.fn(),
    } as unknown as ReviewCenterRepository
    const source = sourceResolver()
    const service = new ReviewCenterService(repository, source, signer())

    await expect(
      service.getItem({ tenantId: TENANT_A, itemId: ITEM_ID, reviewerUserId: REVIEWER })
    ).rejects.toMatchObject({
      code: 'REVIEW_TENANT_SCOPE_MISMATCH',
      statusCode: 403,
    })
    expect(repository.getDraft).not.toHaveBeenCalled()
    expect(source.resolveItem).not.toHaveBeenCalled()
  })

  it('marks AU3 positive decisions unavailable while leaving negative and abstain decisions available', async () => {
    const repository = {
      getItem: vi.fn(async () => itemRecord()),
      getDraft: vi.fn(async () => null),
    } as unknown as ReviewCenterRepository
    const service = new ReviewCenterService(repository, sourceResolver(), signer())

    const result = await service.getItem({
      tenantId: TENANT_A,
      itemId: ITEM_ID,
      reviewerUserId: REVIEWER,
    })
    const byDecision = new Map(result.decisions.map((decision) => [decision.value, decision]))

    expect(byDecision.get('correct_as_shown')).toMatchObject({ available: false })
    expect(byDecision.get('correct_with_changes')).toMatchObject({ available: false })
    expect(byDecision.get('incorrect')).toMatchObject({ available: true, unavailableReason: null })
    expect(byDecision.get('cannot_determine')).toMatchObject({ available: true })
    expect(byDecision.get('exclude_by_policy')).toMatchObject({ available: true })
  })

  it('rejects an unavailable AU3 final decision after validating its source and before signing', async () => {
    const repository = {
      getDecisionByIdempotency: vi.fn(async () => null),
      getItem: vi.fn(async () => itemRecord()),
      finalizeItem: vi.fn(),
    } as unknown as ReviewCenterRepository
    const source = sourceResolver()
    const decisionSigner = signer()
    const service = new ReviewCenterService(repository, source, decisionSigner)

    await expect(
      service.finalizeItem({
        tenantId: TENANT_A,
        reviewerUserId: REVIEWER,
        itemId: ITEM_ID,
        expectedRevision: `3.${'c'.repeat(12)}`,
        idempotencyKey: 'positive-not-wired',
        decision: 'correct_as_shown',
        notes: '',
        changes: '',
      })
    ).rejects.toMatchObject({ code: 'REVIEW_DECISION_UNAVAILABLE', statusCode: 422 })
    expect(source.resolveItem).toHaveBeenCalledOnce()
    expect(decisionSigner.sign).not.toHaveBeenCalled()
    expect(repository.finalizeItem).not.toHaveBeenCalled()
  })

  it('marks unavailable bulk decisions incompatible per item', async () => {
    const repository = {
      getItems: vi.fn(async () => [itemRecord()]),
      createBulkPreview: vi.fn(async (input: CreateReviewBulkPreviewPersistenceInput) => ({
        id: input.id,
        tenantId: input.tenantId,
        reviewerUserId: input.reviewerUserId,
        decision: input.decision,
        notes: input.notes,
        changes: input.changes,
        correction: input.correction,
        selectionHash: input.selectionHash,
        compatibilityHash: input.compatibilityHash,
        revision: 1,
        expiresAt: input.expiresAt,
        createdAt: input.now,
        items: input.items.map((entry) => ({
          id: entry.id,
          itemId: entry.item.id,
          expectedRevision: entry.item.revision,
          eligible: entry.eligible,
          incompatibilityReason: entry.incompatibilityReason,
          item: entry.item,
        })),
      })),
    } as unknown as ReviewCenterRepository
    const service = new ReviewCenterService(repository, sourceResolver(), signer())

    const result = await service.previewBulk({
      tenantId: TENANT_A,
      reviewerUserId: REVIEWER,
      payload: {
        itemIds: [ITEM_ID],
        decision: 'correct_with_changes',
        notes: '',
        changes: 'Not yet actionable.',
      },
    })

    expect(result.eligibleCount).toBe(0)
    expect(result.incompatible[0]?.reason).toMatch(/source-bound observation form/i)
  })

  it('exposes only the supported M13 approve/reject decision mapping', async () => {
    const toolBrokerItem = itemRecord({
      lane: 'tool_broker',
      reviewType: 'tool_broker_ambiguous_diff',
      batch: {
        ...itemRecord().batch,
        sourceKind: 'tool_broker_m13_ambiguous_diffs',
      },
    })
    const repository = {
      getItem: vi.fn(async () => toolBrokerItem),
      getDraft: vi.fn(async () => null),
    } as unknown as ReviewCenterRepository
    const source = sourceResolver({
      binding: {
        packetHash: 'a'.repeat(64),
        reviewerPacketHash: 'b'.repeat(64),
        sourceSnapshotHash: 'd'.repeat(64),
        policyHash: 'e'.repeat(64),
        policyVersion: '1.0.0',
        sourceItemRef: SOURCE_ITEM_REF,
        sourceRef: 'source-record-1',
        sourceHash: 'c'.repeat(64),
        lane: 'tool_broker' as const,
      },
    })
    const service = new ReviewCenterService(repository, source, signer())

    const result = await service.getItem({
      tenantId: TENANT_A,
      itemId: ITEM_ID,
      reviewerUserId: REVIEWER,
    })
    const byDecision = new Map(result.decisions.map((decision) => [decision.value, decision]))

    expect(byDecision.get('correct_as_shown')).toMatchObject({ available: true })
    expect(byDecision.get('correct_with_changes')).toMatchObject({ available: false })
    expect(byDecision.get('incorrect')).toMatchObject({ available: true })
    expect(byDecision.get('cannot_determine')).toMatchObject({ available: true })
    expect(byDecision.get('exclude_by_policy')).toMatchObject({ available: true })
  })

  it('materializes bounded discovered sources with reconciled created, existing, and failed counts', async () => {
    const source = sourceResolver()
    source.discoverBatches = vi.fn(async () => ({
      discoveredCount: 3,
      sources: [
        {
          packetSourceRef: 'tool-broker-artifact:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          reviewerPacketSourceRef: 'tool-broker-artifact:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          policySourceRef: 'tool-broker-artifact:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        },
        {
          packetSourceRef: 'tool-broker-artifact:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          reviewerPacketSourceRef: 'tool-broker-artifact:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          policySourceRef: 'tool-broker-artifact:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        },
      ],
      failures: [
        {
          sourceRef: 'tool-broker-artifact:cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          code: 'REVIEW_SOURCE_TAMPERED',
          message: 'The report hash is invalid.',
        },
      ],
      limitations: ['AU3/M11 durable packet discovery is unavailable.'],
    }))
    source.resolveBatch = vi.fn(async ({ packetSourceRef }) => ({
      binding: {
        packetHash: packetSourceRef.includes('aaaaaaaa') ? '1'.repeat(64) : '2'.repeat(64),
        reviewerPacketHash: '3'.repeat(64),
        sourceSnapshotHash: '4'.repeat(64),
        policyHash: '5'.repeat(64),
        policyVersion: '1.0.0',
        schemaVersion: 'sara.toolbroker.representative-suite-report.v3',
        sourceKind: 'tool_broker_m13_ambiguous_diffs',
      },
      items: [
        {
          sourceItemRef: 'diff-1',
          sourceRef: 'tool-broker-diff:diff-1',
          sourceHash: '6'.repeat(64),
          lane: 'tool_broker' as const,
          schemaVersion: 'sara.toolbroker.representative-suite-report.v3',
          reviewType: 'tool_broker_ambiguous_diff',
          title: 'Ambiguous capability comparison',
          sourceLabel: 'Representative evaluation window 1',
          reviewReason: 'Independent review is required.',
          risk: 'medium' as const,
        },
      ],
    }))
    const repository = {
      registerBatch: vi.fn(async (input: RegisterReviewBatchPersistenceInput) => ({
        batch: {
          id: input.batch.id,
          tenantId: input.batch.tenantId,
          sourceKind: input.batch.sourceKind,
          packetSourceRef: input.batch.packetSourceRef,
          reviewerPacketSourceRef: input.batch.reviewerPacketSourceRef,
          policySourceRef: input.batch.policySourceRef,
          packetHash: input.batch.packetHash,
          reviewerPacketHash: input.batch.reviewerPacketHash,
          sourceSnapshotHash: input.batch.sourceSnapshotHash,
          policyHash: input.batch.policyHash,
          policyVersion: input.batch.policyVersion,
          schemaVersion: input.batch.schemaVersion,
          status: 'open' as const,
          revision: 1,
          createdAt: input.now,
          finalizedAt: null,
        },
        created: input.batch.packetHash.startsWith('1'),
      })),
    } as unknown as ReviewCenterRepository
    const service = new ReviewCenterService(repository, source, signer())
    const platformAudit = {
      actorUserId: REVIEWER,
      targetTenantId: TENANT_A,
      requestId: 'request-materialize-1',
      reason: 'Register validated cross-workspace review evidence.',
      operation: 'review_center.materialize' as const,
    }

    const result = await service.materializeAvailable({
      tenantId: TENANT_A,
      actorUserId: REVIEWER,
      limit: 10,
      platformAudit,
    })

    expect(result).toMatchObject({
      discoveredCount: 3,
      registeredCount: 1,
      alreadyPresentCount: 1,
      failedCount: 1,
    })
    expect(source.discoverBatches).toHaveBeenCalledWith({ tenantId: TENANT_A, limit: 10 })
    expect(repository.registerBatch).toHaveBeenCalledTimes(2)
    expect(repository.registerBatch).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ platformAudit })
    )
    expect(repository.registerBatch).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ platformAudit })
    )
  })

  it('rejects a platform audit target that differs from the materialization tenant', async () => {
    const source = sourceResolver()
    source.discoverBatches = vi.fn()
    const service = new ReviewCenterService({} as ReviewCenterRepository, source, signer())

    await expect(
      service.materializeAvailable({
        tenantId: TENANT_A,
        actorUserId: REVIEWER,
        limit: 10,
        platformAudit: {
          actorUserId: REVIEWER,
          targetTenantId: '22222222-2222-4222-8222-222222222222',
          requestId: 'request-forged-target',
          reason: 'Attempt a mismatched target.',
          operation: 'review_center.materialize',
        },
      })
    ).rejects.toMatchObject({ code: 'REVIEW_TARGET_MISMATCH', statusCode: 400 })
    expect(source.discoverBatches).not.toHaveBeenCalled()
  })

  it('rejects a second confirmation key for the same immutable bulk preview before item work', async () => {
    const priorResult = {
      processedCount: 1,
      conflicts: [],
      auditRef: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    }
    const repository = {
      getBulkConfirmationByIdempotency: vi.fn(async () => null),
      getBulkConfirmationByPreview: vi.fn(async () => ({
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        tenantId: TENANT_A,
        previewId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        idempotencyKey: 'first-confirmation',
        requestHash: '1'.repeat(64),
        result: priorResult,
        confirmedAt: new Date('2026-07-15T11:00:00.000Z'),
        auditRef: priorResult.auditRef,
      })),
      getBulkPreview: vi.fn(),
    } as unknown as ReviewCenterRepository
    const source = sourceResolver()
    const service = new ReviewCenterService(repository, source, signer())

    await expect(
      service.confirmBulk({
        tenantId: TENANT_A,
        reviewerUserId: REVIEWER,
        previewId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        revision: '1.aaaaaaaaaaaa',
        idempotencyKey: 'second-confirmation',
      })
    ).rejects.toMatchObject({ code: 'REVIEW_BULK_ALREADY_CONFIRMED', statusCode: 409 })
    expect(repository.getBulkPreview).not.toHaveBeenCalled()
    expect(source.resolveItem).not.toHaveBeenCalled()
  })

  it('uses the single-item source validation and signer for every eligible bulk item', async () => {
    const item = itemRecord()
    const preview: ReviewCenterBulkPreviewRecord = {
      id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      tenantId: TENANT_A,
      reviewerUserId: REVIEWER,
      decision: 'incorrect',
      notes: 'Bulk review.',
      changes: '',
      correction: null,
      selectionHash: '7'.repeat(64),
      compatibilityHash: '8'.repeat(64),
      revision: 1,
      expiresAt: new Date('2026-07-15T12:00:00.000Z'),
      createdAt: new Date('2026-07-15T10:00:00.000Z'),
      items: [
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          itemId: item.id,
          expectedRevision: item.revision,
          eligible: true,
          incompatibilityReason: null,
          item,
        },
      ],
    }
    const repository = {
      getBulkConfirmationByIdempotency: vi.fn(async () => null),
      getBulkConfirmationByPreview: vi.fn(async () => null),
      getBulkPreview: vi.fn(async () => preview),
      getDecisionByIdempotency: vi.fn(async () => null),
      getItem: vi.fn(async () => item),
      finalizeItem: vi.fn(async (input: FinalizeReviewItemPersistenceInput) => ({
        id: input.decisionId,
        tenantId: input.tenantId,
        itemId: input.item.id,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        finalizedAt: input.now,
        status: 'finalized' as const,
        auditRef: input.auditRef,
      })),
      saveBulkConfirmation: vi.fn(async (input: SaveReviewBulkConfirmationPersistenceInput) => ({
        id: input.id,
        tenantId: input.tenantId,
        previewId: input.previewId,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        result: input.result,
        confirmedAt: input.now,
        auditRef: input.auditRef,
      })),
    } as unknown as ReviewCenterRepository
    const source = sourceResolver()
    const decisionSigner = signer()
    const service = new ReviewCenterService(
      repository,
      source,
      decisionSigner,
      () => new Date('2026-07-15T11:00:00.000Z')
    )

    const result = await service.confirmBulk({
      tenantId: TENANT_A,
      reviewerUserId: REVIEWER,
      previewId: preview.id,
      revision: `1.${preview.selectionHash.slice(0, 12)}`,
      idempotencyKey: 'bulk-confirm-shared-path',
    })
    const saved = (repository.saveBulkConfirmation as ReturnType<typeof vi.fn>).mock.calls[0][0]
    ;(repository.getBulkConfirmationByIdempotency as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: saved.id,
      tenantId: saved.tenantId,
      previewId: saved.previewId,
      idempotencyKey: saved.idempotencyKey,
      requestHash: saved.requestHash,
      result: saved.result,
      confirmedAt: saved.now,
      auditRef: saved.auditRef,
    })
    const retry = await service.confirmBulk({
      tenantId: TENANT_A,
      reviewerUserId: REVIEWER,
      previewId: preview.id,
      revision: `1.${preview.selectionHash.slice(0, 12)}`,
      idempotencyKey: 'bulk-confirm-shared-path',
    })

    expect(result.processedCount).toBe(1)
    expect(retry).toEqual(result)
    expect(source.resolveItem).toHaveBeenCalledTimes(1)
    expect(decisionSigner.sign).toHaveBeenCalledTimes(1)
    expect(repository.finalizeItem).toHaveBeenCalledTimes(1)
    expect(repository.finalizeItem).toHaveBeenCalledWith(
      expect.objectContaining({
        packetHash: item.batch.packetHash,
        sourceHash: item.sourceHash,
        policyHash: item.batch.policyHash,
        bulkPreviewId: preview.id,
      })
    )
  })
})
