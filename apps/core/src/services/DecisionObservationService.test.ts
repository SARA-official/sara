import { describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))

import {
  ACTION_APPROVAL_PREDICTION_OPTIONS,
  buildActionApprovalPredictionCapture,
  DecisionObservationService,
  type ActionApprovalPredictionSource,
  type DecisionObservationCapture,
  type DecisionObservationListItem,
  type DecisionObservationPredictionCapture,
  type DecisionObservationStore,
} from './DecisionObservationService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const ACTION = '33333333-3333-4333-8333-333333333333'
const APPROVAL_REVISION = '2026-10-08 09:30:00.123456+00'

class MemoryStore implements DecisionObservationStore {
  readonly rows = new Map<string, { decisionId: string; captureHash: string }>()
  readonly captures: DecisionObservationCapture[] = []
  readonly predictions = new Map<
    string,
    {
      decisionId: string
      captureHash: string
      family: DecisionObservationCapture['family']
      userId: string
      decisionContextHash: string
      predictedChoice: string
      actualChoice: string | null
      predictedAt: Date
      surpriseScore: number | null
      sourceRefs: string[]
    }
  >()
  readonly predictionCaptures: DecisionObservationPredictionCapture[] = []
  listResult: DecisionObservationListItem[] = []
  listInput: { tenantId: string; limit: number } | null = null

  async captureCutoff() {
    return new Date('2026-08-14T12:00:00.000Z')
  }

  async captureCutoffToken() {
    return '2026-08-14 12:00:00.123456+00'
  }

  async insert(input: {
    decisionId: string
    captureHash: string
    capture: DecisionObservationCapture
  }) {
    const key = `${input.capture.tenantId}:${input.capture.idempotencyKey}`
    if (this.rows.has(key)) return null
    const row = { decisionId: input.decisionId, captureHash: input.captureHash }
    this.rows.set(key, row)
    this.captures.push(input.capture)
    return row
  }

  async findByIdempotency(input: { tenantId: string; idempotencyKey: string }) {
    return this.rows.get(`${input.tenantId}:${input.idempotencyKey}`) ?? null
  }

  async insertPrediction(input: {
    decisionId: string
    captureHash: string
    capture: DecisionObservationPredictionCapture
  }) {
    const key = `${input.capture.tenantId}:${input.capture.idempotencyKey}`
    if (this.rows.has(key)) return null
    const row = { decisionId: input.decisionId, captureHash: input.captureHash }
    this.rows.set(key, row)
    this.predictions.set(key, {
      ...row,
      family: input.capture.family,
      userId: input.capture.userId,
      decisionContextHash: input.capture.decisionContextHash,
      predictedChoice: input.capture.predictedChoice,
      actualChoice: null,
      predictedAt: new Date('2026-08-14T12:00:01.000Z'),
      surpriseScore: null,
      sourceRefs: [...input.capture.sourceRefs],
    })
    this.predictionCaptures.push(input.capture)
    return row
  }

  async findPredictionByIdempotency(input: { tenantId: string; idempotencyKey: string }) {
    const key = `${input.tenantId}:${input.idempotencyKey}`
    const prediction = this.predictions.get(key)
    if (prediction) return prediction
    const capture = this.captures.find(
      (value) => value.tenantId === input.tenantId && value.idempotencyKey === input.idempotencyKey
    )
    const row = this.rows.get(key)
    return capture && row
      ? {
          ...row,
          family: capture.family,
          userId: capture.userId,
          decisionContextHash: null,
          predictedChoice: null,
          actualChoice: capture.actualChoice,
          predictedAt: null,
          sourceRefs: [...capture.sourceRefs],
        }
      : null
  }

  async attachPredictedChoice(input: {
    tenantId: string
    userId: string
    family: DecisionObservationCapture['family']
    idempotencyKey: string
    decisionContextHash: string
    actualChoice: string
  }) {
    const row = this.predictions.get(`${input.tenantId}:${input.idempotencyKey}`)
    if (
      !row ||
      row.family !== input.family ||
      row.userId !== input.userId ||
      row.decisionContextHash !== input.decisionContextHash ||
      row.actualChoice !== null
    ) {
      return false
    }
    row.actualChoice = input.actualChoice
    row.surpriseScore = row.predictedChoice === input.actualChoice ? 0 : 1
    return true
  }

  async list(input: { tenantId: string; limit: number }) {
    this.listInput = input
    return this.listResult
  }
}

function capture(overrides: Partial<DecisionObservationCapture> = {}): DecisionObservationCapture {
  return {
    tenantId: TENANT,
    userId: USER,
    occurredAt: new Date('2026-08-14T12:00:00.000Z'),
    family: 'approval',
    situation: { channel: 'approval', reversibility: false },
    options: ['approved', 'denied'],
    actualChoice: 'approved',
    explicitRationale: 'Approved for this exact action.',
    sourceRefs: ['action_approval:approval-1'],
    objectRefs: ['permission_request:approval-1'],
    idempotencyKey: 'approval:approval-1',
    ...overrides,
  }
}

function predictionCapture(
  overrides: Partial<DecisionObservationPredictionCapture> = {}
): DecisionObservationPredictionCapture {
  return {
    tenantId: TENANT,
    userId: USER,
    occurredAt: new Date('2026-08-14T12:00:00.000Z'),
    family: 'proposal_review',
    situation: { channel: 'review_center', reversible: false },
    options: ['accepted', 'rejected', 'corrected'],
    predictedChoice: 'accepted',
    decisionContextHash: 'a'.repeat(64),
    predictionModelVersion: 'model-v1',
    sourceRefs: ['review_source:source-hash'],
    objectRefs: ['review_item:item-1'],
    idempotencyKey: 'review_center_prediction:viewer:item:1:source-hash',
    ...overrides,
  }
}

function proposalReviewPredictionCapture(
  overrides: Partial<DecisionObservationPredictionCapture> = {}
): DecisionObservationPredictionCapture {
  const decisionContextHash = 'c'.repeat(64)
  return {
    tenantId: TENANT,
    userId: USER,
    occurredAt: new Date('2026-08-14T12:00:00.000Z'),
    family: 'proposal_review',
    situation: { channel: 'ai_proposal', proposal_revision: 'revision-1' },
    options: ['accepted', 'rejected', 'corrected'],
    predictedChoice: 'accepted',
    decisionContextHash,
    predictionModelVersion: 'model-v1',
    sourceRefs: ['ai_proposal_revision:proposal-1:revision-1:body-hash'],
    objectRefs: ['ai_proposal:proposal-1'],
    idempotencyKey: `proposal_review_prediction:${TENANT}:${USER}:proposal-1:${decisionContextHash}`,
    ...overrides,
  }
}

function actionApprovalSource(
  approvalRevisionToken = APPROVAL_REVISION
): ActionApprovalPredictionSource {
  return {
    id: ACTION,
    tenant_id: TENANT,
    hat_id: null,
    source: 'agent',
    actor_type: 'agent',
    actor_id: '44444444-4444-4444-8444-444444444444',
    status: 'queued',
    approval_state: 'pending',
    intent_json: { intent: 'email.send', payload: { subject: 'Exact approval' } },
    approval_revision_token: approvalRevisionToken,
  }
}

function actionApprovalPredictionCapture() {
  const capture = buildActionApprovalPredictionCapture({
    tenantId: TENANT,
    userId: USER,
    action: actionApprovalSource(),
  })
  return {
    ...capture,
    occurredAt: '2026-10-08 09:30:01.654321+00',
    family: 'approval' as const,
    predictedChoice: 'approved' as const,
    predictionModelVersion: 'test-model-v1',
  }
}

describe('DecisionObservationService', () => {
  it('binds an approval prediction to the authenticated viewer and exact raw database revision', () => {
    const capture = buildActionApprovalPredictionCapture({
      tenantId: TENANT,
      userId: USER,
      action: actionApprovalSource(),
    })
    const nextMicrosecond = buildActionApprovalPredictionCapture({
      tenantId: TENANT,
      userId: USER,
      action: actionApprovalSource('2026-10-08 09:30:00.123457+00'),
    })

    expect(capture.expectedRevision).toBe(APPROVAL_REVISION)
    expect(capture.expectedSourceHash).toMatch(/^[a-f0-9]{64}$/)
    expect(capture.decisionContextHash).toMatch(/^[a-f0-9]{64}$/)
    expect(capture.options).toEqual(ACTION_APPROVAL_PREDICTION_OPTIONS)
    expect(capture.idempotencyKey).toContain(capture.decisionContextHash)
    expect(capture.expectedSourceHash).not.toBe(nextMicrosecond.expectedSourceHash)
    expect(capture.decisionContextHash).not.toBe(nextMicrosecond.decisionContextHash)
    expect(capture.situation).toMatchObject({
      channel: 'action_approval',
      action_intent: 'email.send',
    })
  })

  it('records exact-family approval predictions and attaches only approved/denied choices', async () => {
    const store = new MemoryStore()
    const service = new DecisionObservationService(store)
    const predicted = actionApprovalPredictionCapture()

    await expect(
      service.captureActionApprovalPrediction({ ...predicted, actionLogId: ACTION })
    ).resolves.toBe('recorded')
    await expect(
      service.captureActionApprovalDecisionBestEffort({
        tenantId: predicted.tenantId,
        userId: predicted.userId,
        actionLogId: ACTION,
        situation: predicted.situation,
        options: predicted.options,
        actualChoice: 'denied',
        sourceRefs: predicted.sourceRefs,
        objectRefs: predicted.objectRefs,
        idempotencyKey: predicted.idempotencyKey,
        decisionContextHash: predicted.decisionContextHash,
      })
    ).resolves.toBe('attached')

    expect(store.predictions.get(`${TENANT}:${predicted.idempotencyKey}`)).toMatchObject({
      family: 'approval',
      predictedChoice: 'approved',
      actualChoice: 'denied',
      surpriseScore: 1,
    })
  })

  it('keeps an approval choice that wins the race model-free and discards the late prediction', async () => {
    const store = new MemoryStore()
    const service = new DecisionObservationService(store)
    const predicted = actionApprovalPredictionCapture()

    await expect(
      service.captureActionApprovalDecisionBestEffort({
        tenantId: predicted.tenantId,
        userId: predicted.userId,
        actionLogId: ACTION,
        situation: predicted.situation,
        options: predicted.options,
        actualChoice: 'approved',
        sourceRefs: predicted.sourceRefs,
        objectRefs: predicted.objectRefs,
        idempotencyKey: predicted.idempotencyKey,
        decisionContextHash: predicted.decisionContextHash,
      })
    ).resolves.toBe('recorded')
    await expect(
      service.captureActionApprovalPrediction({ ...predicted, actionLogId: ACTION })
    ).resolves.toBe('choice_before_prediction')
    expect(store.predictionCaptures).toHaveLength(0)
    expect(store.captures[0]?.occurredAt).toBe('2026-08-14 12:00:00.123456+00')
  })

  it('rejects cross-family approval-row lookup instead of attaching approved/denied globally', async () => {
    const store = new MemoryStore()
    const service = new DecisionObservationService(store)
    const predicted = actionApprovalPredictionCapture()
    await service.captureActionApprovalPrediction({ ...predicted, actionLogId: ACTION })
    const key = `${TENANT}:${predicted.idempotencyKey}`
    const row = store.predictions.get(key)
    if (!row) throw new Error('expected an approval prediction row')
    row.family = 'proposal_review'

    await expect(
      service.findActionApprovalObservation({
        tenantId: TENANT,
        userId: USER,
        actionLogId: ACTION,
        idempotencyKey: predicted.idempotencyKey,
        decisionContextHash: predicted.decisionContextHash,
        sourceRefs: predicted.sourceRefs,
      })
    ).rejects.toThrow('another family or context')
  })

  it('captures one immutable idempotent observation for an exact decision retry', async () => {
    const store = new MemoryStore()
    const service = new DecisionObservationService(store)

    const first = await service.capture(capture())
    const second = await service.capture(
      capture({ occurredAt: new Date('2026-08-14T12:00:01.000Z') })
    )

    expect(second).toBe(first)
    expect(store.captures).toHaveLength(1)
  })

  it('rejects reuse of a decision idempotency key for different evidence', async () => {
    const store = new MemoryStore()
    const service = new DecisionObservationService(store)
    await service.capture(capture())

    await expect(service.capture(capture({ actualChoice: 'denied' }))).rejects.toThrow(
      'idempotency key conflicts'
    )
    expect(store.captures).toHaveLength(1)
  })

  it('bounds person-related rationale and evidence references before persistence', async () => {
    const store = new MemoryStore()
    const service = new DecisionObservationService(store)
    await service.capture(
      capture({
        explicitRationale: `  ${'r'.repeat(2_100)}  `,
        sourceRefs: [' source:1 ', 'source:1'],
      })
    )

    expect(store.captures[0]?.explicitRationale).toHaveLength(2_000)
    expect(store.captures[0]?.sourceRefs).toEqual(['source:1'])
  })

  it('passes only the normalized tenant and bounded limit to the newest-first read store', async () => {
    const store = new MemoryStore()
    store.listResult = [
      {
        decisionId: '33333333-3333-4333-8333-333333333333',
        family: 'proposal_review',
        occurredAt: new Date('2026-08-14T13:00:00.000Z'),
        actualChoice: 'corrected',
        objectRefs: ['review_item:item-1'],
      },
    ]
    const service = new DecisionObservationService(store)

    await expect(service.list({ tenantId: TENANT.toUpperCase(), limit: 1_000 })).resolves.toEqual(
      store.listResult
    )
    expect(store.listInput).toEqual({ tenantId: TENANT, limit: 100 })
  })

  it('stores an exact pre-choice prediction and attaches the human choice once with binary mismatch surprise', async () => {
    const store = new MemoryStore()
    const service = new DecisionObservationService(store)
    const id = await service.capturePrediction(predictionCapture())

    await expect(
      service.findReviewPrediction({
        tenantId: TENANT,
        userId: USER,
        idempotencyKey: predictionCapture().idempotencyKey,
        decisionContextHash: 'a'.repeat(64),
      })
    ).resolves.toEqual({ occurredAt: new Date('2026-08-14T12:00:01.000Z') })

    await expect(
      service.attachPredictedChoiceBestEffort({
        tenantId: TENANT,
        userId: USER,
        idempotencyKey: predictionCapture().idempotencyKey,
        family: 'proposal_review',
        decisionContextHash: 'a'.repeat(64),
        actualChoice: 'rejected',
      })
    ).resolves.toBe('attached')
    await expect(
      service.attachPredictedChoiceBestEffort({
        tenantId: TENANT,
        userId: USER,
        idempotencyKey: predictionCapture().idempotencyKey,
        family: 'proposal_review',
        decisionContextHash: 'a'.repeat(64),
        actualChoice: 'rejected',
      })
    ).resolves.toBe('already_attached')

    const row = store.predictions.get(`${TENANT}:${predictionCapture().idempotencyKey}`)
    expect(row).toMatchObject({ decisionId: id, actualChoice: 'rejected', surpriseScore: 1 })
    expect(store.captures).toHaveLength(0)
    expect(store.predictionCaptures).toHaveLength(1)
  })

  it('records a model-free standalone choice when it wins the prediction race', async () => {
    const store = new MemoryStore()
    const service = new DecisionObservationService(store)
    const predicted = proposalReviewPredictionCapture()

    await expect(
      service.captureProposalReviewDecisionBestEffort({
        tenantId: predicted.tenantId,
        userId: predicted.userId,
        situation: predicted.situation,
        options: predicted.options,
        actualChoice: 'corrected',
        sourceRefs: predicted.sourceRefs,
        objectRefs: predicted.objectRefs,
        idempotencyKey: predicted.idempotencyKey,
        decisionContextHash: predicted.decisionContextHash,
      })
    ).resolves.toBe('recorded')

    await expect(
      service.findProposalReviewObservation({
        tenantId: predicted.tenantId,
        userId: predicted.userId,
        idempotencyKey: predicted.idempotencyKey,
        decisionContextHash: predicted.decisionContextHash,
        sourceRefs: predicted.sourceRefs,
      })
    ).resolves.toMatchObject({ state: 'decision', actualChoice: 'corrected' })
    expect(store.captures[0]?.occurredAt).toBe('2026-08-14 12:00:00.123456+00')
    await expect(service.captureProposalReviewPrediction(predicted)).resolves.toBe(
      'choice_before_prediction'
    )
    expect(store.predictionCaptures).toHaveLength(0)
  })

  it('attaches the model-free choice if the exact blind prediction already won', async () => {
    const store = new MemoryStore()
    const service = new DecisionObservationService(store)
    const predicted = proposalReviewPredictionCapture()
    await expect(service.captureProposalReviewPrediction(predicted)).resolves.toBe('recorded')

    await expect(
      service.captureProposalReviewDecisionBestEffort({
        tenantId: predicted.tenantId,
        userId: predicted.userId,
        situation: predicted.situation,
        options: predicted.options,
        actualChoice: 'rejected',
        sourceRefs: predicted.sourceRefs,
        objectRefs: predicted.objectRefs,
        idempotencyKey: predicted.idempotencyKey,
        decisionContextHash: predicted.decisionContextHash,
      })
    ).resolves.toBe('attached')
    expect(store.predictions.get(`${TENANT}:${predicted.idempotencyKey}`)).toMatchObject({
      actualChoice: 'rejected',
      surpriseScore: 1,
    })
    expect(store.captures).toHaveLength(0)
  })

  it('rejects a choice outside the review taxonomy without attaching it', async () => {
    const store = new MemoryStore()
    const service = new DecisionObservationService(store)
    const input = predictionCapture()
    await service.capturePrediction(input)

    await expect(
      service.attachPredictedChoiceBestEffort({
        tenantId: TENANT,
        userId: USER,
        idempotencyKey: input.idempotencyKey,
        family: 'proposal_review',
        decisionContextHash: input.decisionContextHash,
        actualChoice: 'approved',
      })
    ).resolves.toBeNull()

    expect(store.predictions.get(`${TENANT}:${input.idempotencyKey}`)?.actualChoice).toBeNull()
  })

  it('fails closed on another reviewer/context and falls back only on a true prediction miss', async () => {
    const store = new MemoryStore()
    const service = new DecisionObservationService(store)
    const input = predictionCapture()
    await service.capturePrediction(input)

    await expect(
      service.findReviewPrediction({
        tenantId: TENANT,
        userId: '33333333-3333-4333-8333-333333333333',
        idempotencyKey: input.idempotencyKey,
        decisionContextHash: input.decisionContextHash,
      })
    ).rejects.toThrow('conflicts with another context')
    await expect(
      service.attachPredictedChoiceBestEffort({
        tenantId: TENANT,
        userId: USER,
        idempotencyKey: input.idempotencyKey,
        family: 'proposal_review',
        decisionContextHash: 'b'.repeat(64),
        actualChoice: 'rejected',
      })
    ).resolves.toBeNull()
    await expect(
      service.attachPredictedChoiceBestEffort({
        tenantId: TENANT,
        userId: USER,
        idempotencyKey: 'review_center_prediction:no-row',
        family: 'proposal_review',
        decisionContextHash: input.decisionContextHash,
        actualChoice: 'rejected',
      })
    ).resolves.toBe('miss')
  })
})
