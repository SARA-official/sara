import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../config/redis', () => ({ getBullMQRedisConnection: vi.fn() }))
vi.mock('../../ai-runtime/workloads', () => ({
  PersistentAIWorkloadResolver: class PersistentAIWorkloadResolverTestDouble {},
}))
vi.mock('../AIService', () => ({ createAIService: vi.fn() }))
vi.mock('../TenantAccessService', () => ({ tenantAccessService: {} }))

import { hashRepresentativeEvidence } from '../atomic-units/promotion/RepresentativeEvidenceContracts'
import type { AIProposalTable } from '../../config/database'
import type { ReviewCenterDraftRecord, ReviewCenterItemRecord } from './ReviewCenterRepository'
import type { ResolvedReviewCenterItemSource } from './ReviewCenterSourceResolver'
import { createAIService, type AIService } from '../AIService'
import { buildProposalReviewPredictionCapture } from '../ProposalService'
import {
  buildActionApprovalPredictionCapture,
  type ActionApprovalPredictionSource,
} from '../DecisionObservationService'
import {
  ReviewCenterPredictionService,
  TenantScopedReviewCenterPredictionModel,
  type ReviewCenterPredictionDependencies,
  type ReviewCenterPredictionPersistence,
} from './ReviewCenterPredictionService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const REVIEWER = '22222222-2222-4222-8222-222222222222'
const SOURCE_HASH = 'a'.repeat(64)
const CUTOFF = new Date('2026-09-29T13:00:00.000Z')

const predictionOptions = ['accepted', 'rejected', 'corrected'] as const

function predictionModelFixture(turn: {
  content?: string
  toolCalls: Array<{
    id: string
    name: string
    arguments: Record<string, unknown>
    validationError?: { code: string; message: string }
  }>
}) {
  const execution = {
    provider: 'openai' as const,
    provider_name: 'openai',
    model: 'gpt-4o-mini',
    credentialId: 'credential-alias',
    apiKey: 'test-api-key',
    baseURL: null,
    maxTokens: 300,
  }
  const resolver = {
    resolve: vi.fn(async () => ({
      execution,
      metadata: { runtime_key: 'canonical_agent.chat' },
    })),
  }
  const ai = {
    chatCompletionWithTools: vi.fn(
      async (_request: Parameters<AIService['chatCompletionWithTools']>[0]) => ({
        provider: 'openai' as const,
        content: turn.content ?? '',
        toolCalls: turn.toolCalls,
      })
    ),
  }
  vi.mocked(createAIService).mockClear()
  vi.mocked(createAIService).mockReturnValue(ai as never)
  return {
    model: new TenantScopedReviewCenterPredictionModel(resolver as never),
    resolver,
    ai,
    execution,
  }
}

function nativeChoiceCall(
  args: Record<string, unknown> = { predicted_choice: 'accepted' },
  overrides: { name?: string; validationError?: { code: string; message: string } } = {}
) {
  return {
    id: 'choice-call-1',
    name: overrides.name ?? 'select_review_prediction_choice',
    arguments: args,
    ...(overrides.validationError ? { validationError: overrides.validationError } : {}),
  }
}

const invalidPredictionTurns: Array<
  [
    string,
    {
      content: string
      toolCalls: Array<ReturnType<typeof nativeChoiceCall>>
    },
  ]
> = [
  [
    'missing native call despite JSON prose',
    { content: '{"predicted_choice":"accepted"}', toolCalls: [] },
  ],
  [
    'unexpected tool name',
    { content: '', toolCalls: [nativeChoiceCall(undefined, { name: 'other_tool' })] },
  ],
  ['multiple native calls', { content: '', toolCalls: [nativeChoiceCall(), nativeChoiceCall()] }],
  [
    'extra arguments',
    {
      content: '',
      toolCalls: [nativeChoiceCall({ predicted_choice: 'accepted', note: 'extra' })],
    },
  ],
  [
    'malformed choice value',
    {
      content: '',
      toolCalls: [nativeChoiceCall({ predicted_choice: { value: 'accepted' } })],
    },
  ],
  [
    'choice outside the exact option set',
    { content: '', toolCalls: [nativeChoiceCall({ predicted_choice: 'abstain' })] },
  ],
  [
    'provider validation error',
    {
      content: '',
      toolCalls: [
        nativeChoiceCall(
          { predicted_choice: 'accepted' },
          { validationError: { code: 'INVALID_ARGUMENTS', message: 'schema mismatch' } }
        ),
      ],
    },
  ],
]

describe('TenantScopedReviewCenterPredictionModel native choice', () => {
  it('requests and validates exactly one tool choice while preserving tenant attribution', async () => {
    const fixture = predictionModelFixture({
      content: 'This text is not the selected choice.',
      toolCalls: [nativeChoiceCall()],
    })

    await expect(
      fixture.model.predict({
        tenantId: TENANT,
        userId: REVIEWER,
        requestId: 'prediction-request-1',
        situation: { channel: 'ai_proposal', revision: 'revision-1' },
        options: predictionOptions,
      })
    ).resolves.toEqual({ choice: 'accepted', modelVersion: 'gpt-4o-mini' })

    expect(fixture.resolver.resolve).toHaveBeenCalledWith({
      workload: 'chat.utility',
      userId: REVIEWER,
      tenantId: TENANT,
      allowEnvironmentFallback: false,
      maxTokens: 300,
      requestId: 'prediction-request-1',
    })
    expect(vi.mocked(createAIService)).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        actorUserId: REVIEWER,
        servicePrincipal: 'review-center-prediction',
        workload: 'chat.utility',
        runtimeKey: 'canonical_agent.chat',
        lane: 'review-center-prediction',
        resolvedProvider: 'openai',
        credentialId: 'credential-alias',
        logicalRequestId: 'prediction-request-1',
        providerThinkingMode: 'provider_default',
        maxTokens: 300,
      })
    )

    expect(fixture.ai.chatCompletionWithTools).toHaveBeenCalledOnce()
    const toolCall = fixture.ai.chatCompletionWithTools.mock.calls[0]
    expect(toolCall).toBeDefined()
    if (!toolCall) throw new Error('Expected the native choice request to be sent.')
    const request = toolCall[0]
    expect(request.requiredToolName).toBe('select_review_prediction_choice')
    expect(request.tools).toEqual([
      expect.objectContaining({
        name: 'select_review_prediction_choice',
        inputSchema: {
          type: 'object',
          properties: {
            predicted_choice: { type: 'string', enum: [...predictionOptions] },
          },
          required: ['predicted_choice'],
          additionalProperties: false,
        },
      }),
    ])
  })

  it.each(invalidPredictionTurns)(
    'rejects %s without using provider text as a fallback',
    async (_label, result) => {
      const fixture = predictionModelFixture({
        content: result.content || 'A free-form answer must not become a choice.',
        toolCalls: result.toolCalls,
      })

      await expect(
        fixture.model.predict({
          tenantId: TENANT,
          userId: REVIEWER,
          requestId: 'prediction-request-invalid',
          situation: { channel: 'ai_proposal' },
          options: predictionOptions,
        })
      ).rejects.toThrow()
    }
  )

  it('fails before runtime resolution when there are no available choices', async () => {
    const fixture = predictionModelFixture({ toolCalls: [] })

    await expect(
      fixture.model.predict({
        tenantId: TENANT,
        userId: REVIEWER,
        requestId: 'prediction-request-empty',
        situation: { channel: 'ai_proposal' },
        options: [],
      })
    ).rejects.toThrow('Review Center prediction has no available choice.')
    expect(fixture.resolver.resolve).not.toHaveBeenCalled()
    expect(createAIService).not.toHaveBeenCalled()
  })
})

function reviewItem(overrides: Partial<ReviewCenterItemRecord> = {}): ReviewCenterItemRecord {
  const batch = {
    id: '33333333-3333-4333-8333-333333333333',
    tenantId: TENANT,
    sourceKind: 'representative_packet',
    packetSourceRef: 'packet:1',
    reviewerPacketSourceRef: 'reviewer:1',
    policySourceRef: 'policy:1',
    packetHash: 'b'.repeat(64),
    reviewerPacketHash: 'c'.repeat(64),
    sourceSnapshotHash: 'd'.repeat(64),
    policyHash: 'e'.repeat(64),
    policyVersion: 'policy-v1',
    schemaVersion: 'v2',
    status: 'open' as const,
    revision: 1,
    createdAt: CUTOFF,
    finalizedAt: null,
  }
  return {
    id: '44444444-4444-4444-8444-444444444444',
    tenantId: TENANT,
    batchId: batch.id,
    sourceItemRef: 'blind-item',
    sourceRef: 'f'.repeat(64),
    sourceHash: SOURCE_HASH,
    lane: 'au3',
    schemaVersion: 'v2',
    reviewType: 'representative_evidence',
    title: 'Review evidence',
    sourceLabel: 'Evaluation packet',
    reviewReason: 'Independent review required.',
    risk: 'medium',
    status: 'awaiting_review',
    ownerUserId: null,
    revision: 4,
    createdAt: CUTOFF,
    updatedAt: CUTOFF,
    finalizedAt: null,
    batch,
    ...overrides,
  }
}

function resolvedSource(
  overrides: Partial<ResolvedReviewCenterItemSource> = {}
): ResolvedReviewCenterItemSource {
  return {
    binding: {
      packetHash: 'b'.repeat(64),
      reviewerPacketHash: 'c'.repeat(64),
      sourceSnapshotHash: 'd'.repeat(64),
      policyHash: 'e'.repeat(64),
      policyVersion: 'policy-v1',
      sourceItemRef: 'blind-item',
      sourceRef: 'f'.repeat(64),
      sourceHash: SOURCE_HASH,
      lane: 'au3',
    },
    blind: {
      reviewQuestion: 'Does the evidence support the observation?',
      redactedContext: 'Blind and reviewer-visible source text.',
      evidenceExcerpts: [],
      ambiguity: [],
      coverage: 'Complete reviewer-visible excerpt.',
      limitations: [],
      injectionWarning: null,
      technical: [],
    },
    hidden: {
      producerIdentity: 'producer-hash',
      judgeIdentity: 'judge-hash',
      modelIdentity: 'model-hash',
      priorOutcome: 'correct',
      producerStatus: 'observed',
      judgeStatus: 'observed',
      promptInjectionSuspected: false,
      producerObservation: { hidden: 'must never reach the provider' },
      observationFormContext: null,
    },
    ...overrides,
  }
}

function fixture(
  input: {
    reviewerIsAdmin?: boolean
    reviewerIsIndependent?: boolean
    itemReads?: ReviewCenterItemRecord[]
    commitResult?: 'recorded' | 'stale'
  } = {}
) {
  const events: string[] = []
  const currentItem = reviewItem()
  const itemReads = input.itemReads ?? [currentItem]
  let itemReadIndex = 0
  const persistence: ReviewCenterPredictionPersistence = {
    getItem: vi.fn(async () => itemReads[Math.min(itemReadIndex++, itemReads.length - 1)] ?? null),
    getDraft: vi.fn(async () => null as ReviewCenterDraftRecord | null),
    captureCutoff: vi.fn(async () => {
      events.push('cutoff')
      return CUTOFF
    }),
    captureIfCurrent: vi.fn(async (captureInput) => {
      events.push('locked-capture')
      expect(captureInput.occurredAt).toBe(CUTOFF)
      return input.commitResult ?? 'recorded'
    }),
  }
  const source = {
    resolveItem: vi.fn(async () => {
      const resolved = resolvedSource(
        input.reviewerIsIndependent === false
          ? {
              hidden: {
                ...resolvedSource().hidden,
                producerIdentity: hashRepresentativeEvidence(REVIEWER),
              },
            }
          : {}
      )
      return resolved
    }),
  }
  const observations = { findReviewPrediction: vi.fn(async () => null) }
  const model = {
    predict: vi.fn(async (modelInput) => {
      events.push('provider')
      expect(JSON.stringify(modelInput.situation)).not.toContain('must never reach the provider')
      expect(modelInput.options).toEqual(['accepted', 'rejected', 'corrected'])
      return { choice: 'accepted' as const, modelVersion: 'test-model-v1' }
    }),
  }
  const authorizeReviewer = vi.fn(async () => {
    events.push('authorize')
    return input.reviewerIsAdmin ?? true
  })
  const dependencies: ReviewCenterPredictionDependencies = {
    persistence,
    source: source as never,
    observations,
    model,
    authorizeReviewer,
  }
  return {
    service: new ReviewCenterPredictionService(dependencies),
    dependencies,
    events,
    currentItem,
  }
}

describe('ReviewCenterPredictionService', () => {
  it('captures the complete blind snapshot with DB cutoff before budgeted provider work', async () => {
    const test = fixture()

    await expect(
      test.service.capture({
        tenantId: TENANT,
        userId: REVIEWER,
        reviewItemId: test.currentItem.id,
        expectedRevision: 4,
        expectedSourceHash: SOURCE_HASH,
      })
    ).resolves.toBe('recorded')

    expect(test.events.indexOf('cutoff')).toBeLessThan(test.events.indexOf('provider'))
    expect(test.events.indexOf('provider')).toBeLessThan(test.events.indexOf('locked-capture'))
    expect(test.dependencies.model.predict).toHaveBeenCalledTimes(1)
    expect(test.dependencies.persistence.captureIfCurrent).toHaveBeenCalledWith(
      expect.objectContaining({
        occurredAt: CUTOFF,
        expectedRevision: 4,
        expectedSourceHash: SOURCE_HASH,
        predictedChoice: 'accepted',
      })
    )
    expect(test.dependencies.authorizeReviewer).toHaveBeenCalledTimes(2)
  })

  it('denies a reviewer whose current tenant-admin authority or source independence is absent', async () => {
    const noAdmin = fixture({ reviewerIsAdmin: false })
    await expect(
      noAdmin.service.capture({
        tenantId: TENANT,
        userId: REVIEWER,
        reviewItemId: noAdmin.currentItem.id,
        expectedRevision: 4,
        expectedSourceHash: SOURCE_HASH,
      })
    ).resolves.toBe('stale')
    expect(noAdmin.dependencies.model.predict).not.toHaveBeenCalled()

    const noIndependence = fixture({ reviewerIsIndependent: false })
    await expect(
      noIndependence.service.capture({
        tenantId: TENANT,
        userId: REVIEWER,
        reviewItemId: noIndependence.currentItem.id,
        expectedRevision: 4,
        expectedSourceHash: SOURCE_HASH,
      })
    ).resolves.toBe('stale')
    expect(noIndependence.dependencies.model.predict).not.toHaveBeenCalled()
  })

  it('discards a response when the item revision races during provider work or at the lock fence', async () => {
    const changed = reviewItem({ revision: 5 })
    const staleAfterProvider = fixture({ itemReads: [reviewItem(), changed] })
    await expect(
      staleAfterProvider.service.capture({
        tenantId: TENANT,
        userId: REVIEWER,
        reviewItemId: staleAfterProvider.currentItem.id,
        expectedRevision: 4,
        expectedSourceHash: SOURCE_HASH,
      })
    ).resolves.toBe('stale')
    expect(staleAfterProvider.dependencies.persistence.captureIfCurrent).not.toHaveBeenCalled()

    const staleAtLock = fixture({ commitResult: 'stale' })
    await expect(
      staleAtLock.service.capture({
        tenantId: TENANT,
        userId: REVIEWER,
        reviewItemId: staleAtLock.currentItem.id,
        expectedRevision: 4,
        expectedSourceHash: SOURCE_HASH,
      })
    ).resolves.toBe('stale')
    expect(staleAtLock.dependencies.persistence.captureIfCurrent).toHaveBeenCalledTimes(1)
  })
})

const proposalRevisionToken = '2026-09-29 13:00:00.123456+00'
const reviewProposal = {
  id: '44444444-4444-4444-8444-444444444444',
  interaction_id: '55555555-5555-4555-8555-555555555555',
  agent_id: '66666666-6666-4666-8666-666666666666',
  hat_id: '77777777-7777-4777-8777-777777777777',
  person_id: null,
  project_id: null,
  type: 'action_plan',
  status: 'proposed',
  title: 'Review the proposal',
  summary: null,
  original_text: 'Perform the proposed action.',
  final_text: null,
  actions: [],
  plan: {},
  source_automation_run_id: null,
  auto_execute: false,
  was_edited: false,
  feedback_notes: null,
  cost_tokens: 0,
  performance_metrics: {},
  accepted_at: null,
  executed_at: null,
  tenant_id: TENANT,
  created_at: CUTOFF,
  updated_at: CUTOFF,
} as AIProposalTable

function proposalFixture(
  input: {
    authorized?: boolean
    existing?: 'missing' | 'prediction' | 'decision'
    commitResult?: 'recorded' | 'already_recorded' | 'stale' | 'choice_before_prediction'
  } = {}
) {
  const events: string[] = []
  const capture = buildProposalReviewPredictionCapture({
    tenantId: TENANT,
    userId: REVIEWER,
    proposal: reviewProposal,
    revisionToken: proposalRevisionToken,
  })
  const persistence: ReviewCenterPredictionPersistence = {
    getItem: vi.fn(async () => null),
    getDraft: vi.fn(async () => null),
    captureCutoff: vi.fn(async () => CUTOFF),
    captureIfCurrent: vi.fn(async () => 'recorded'),
    getProposalReviewSnapshot: vi.fn(async () => ({
      proposal: reviewProposal,
      revisionToken: proposalRevisionToken,
    })),
    captureProposalReviewIfCurrent: vi.fn(async (captureInput) => {
      events.push('locked-capture')
      expect(captureInput.capture.idempotencyKey).toBe(capture.idempotencyKey)
      return input.commitResult ?? 'recorded'
    }),
  }
  const observations = {
    findReviewPrediction: vi.fn(async () => null),
    findProposalReviewObservation: vi.fn(async () => {
      events.push('existing-observation')
      if (input.existing === 'prediction') {
        return {
          state: 'prediction' as const,
          decisionId: 'prediction-1',
          predictedChoice: 'accepted',
          actualChoice: null,
          predictedAt: CUTOFF,
        }
      }
      if (input.existing === 'decision') {
        return { state: 'decision' as const, decisionId: 'decision-1', actualChoice: 'accepted' }
      }
      return { state: 'missing' as const }
    }),
    captureCutoffToken: vi.fn(async () => {
      events.push('cutoff')
      return '2026-09-29 13:00:00.654321+00'
    }),
  }
  const model = {
    predict: vi.fn(async (modelInput) => {
      events.push('provider')
      expect(modelInput.situation.channel).toBe('ai_proposal')
      expect(modelInput.options).toEqual(['accepted', 'rejected', 'corrected'])
      return { choice: 'accepted' as const, modelVersion: 'test-model-v1' }
    }),
  }
  const dependencies: ReviewCenterPredictionDependencies = {
    persistence,
    source: {} as never,
    observations,
    model,
    authorizeReviewer: vi.fn(async () => true),
    authorizeProposalReviewer: vi.fn(async () => {
      events.push('authorize')
      return input.authorized ?? true
    }),
  }
  return { service: new ReviewCenterPredictionService(dependencies), dependencies, capture, events }
}

describe('proposal capture through the existing prediction owner', () => {
  it('freezes exact tenant/user/hash context at DB cutoff before shared model use and locked CAS', async () => {
    const test = proposalFixture()

    await expect(
      test.service.captureProposal({
        tenantId: TENANT,
        userId: REVIEWER,
        proposalId: reviewProposal.id,
        expectedRevision: proposalRevisionToken,
        expectedSourceHash: test.capture.expectedSourceHash,
      })
    ).resolves.toBe('recorded')

    expect(test.events.indexOf('cutoff')).toBeLessThan(test.events.indexOf('provider'))
    expect(test.events.indexOf('provider')).toBeLessThan(test.events.indexOf('locked-capture'))
    expect(test.dependencies.persistence.captureProposalReviewIfCurrent).toHaveBeenCalledWith(
      expect.objectContaining({
        capture: test.capture,
        occurredAt: '2026-09-29 13:00:00.654321+00',
        predictedChoice: 'accepted',
        predictionModelVersion: 'test-model-v1',
      })
    )
  })

  it('denies a nonmember without resolving the proposal or calling the model', async () => {
    const denied = proposalFixture({ authorized: false })
    await expect(
      denied.service.captureProposal({
        tenantId: TENANT,
        userId: REVIEWER,
        proposalId: reviewProposal.id,
        expectedRevision: proposalRevisionToken,
        expectedSourceHash: denied.capture.expectedSourceHash,
      })
    ).resolves.toBe('stale')
    expect(denied.dependencies.persistence.getProposalReviewSnapshot).not.toHaveBeenCalled()
    expect(denied.dependencies.model.predict).not.toHaveBeenCalled()
  })

  it('skips repeated opens with a durable prediction and discards a late result after choice wins', async () => {
    const repeated = proposalFixture({ existing: 'prediction' })
    const request = {
      tenantId: TENANT,
      userId: REVIEWER,
      proposalId: reviewProposal.id,
      expectedRevision: proposalRevisionToken,
      expectedSourceHash: repeated.capture.expectedSourceHash,
    }
    await expect(repeated.service.captureProposal(request)).resolves.toBe('already_recorded')
    expect(repeated.dependencies.model.predict).not.toHaveBeenCalled()

    const late = proposalFixture({ commitResult: 'choice_before_prediction' })
    await expect(
      late.service.captureProposal({
        ...request,
        expectedSourceHash: late.capture.expectedSourceHash,
      })
    ).resolves.toBe('choice_before_prediction')
    expect(late.dependencies.model.predict).toHaveBeenCalledOnce()
    expect(late.dependencies.persistence.captureProposalReviewIfCurrent).toHaveBeenCalledOnce()
  })
})

const approvalRevisionToken = '2026-09-29 13:00:00.123456+00'
const approvalAction: ActionApprovalPredictionSource = {
  id: '55555555-5555-4555-8555-555555555555',
  tenant_id: TENANT,
  hat_id: null,
  source: 'agent',
  actor_type: 'agent',
  actor_id: '66666666-6666-4666-8666-666666666666',
  status: 'queued',
  approval_state: 'pending',
  intent_json: { intent: 'email.send', payload: { subject: 'Approval test' } },
  approval_revision_token: approvalRevisionToken,
}

function actionApprovalFixture(
  input: {
    authorized?: boolean
    existing?: 'missing' | 'prediction' | 'decision'
    commitResult?: 'recorded' | 'already_recorded' | 'stale' | 'choice_before_prediction'
    action?: ActionApprovalPredictionSource | null
  } = {}
) {
  const events: string[] = []
  const capture = buildActionApprovalPredictionCapture({
    tenantId: TENANT,
    userId: REVIEWER,
    action: approvalAction,
  })
  const persistence: ReviewCenterPredictionPersistence = {
    getItem: vi.fn(async () => null),
    getDraft: vi.fn(async () => null),
    captureCutoff: vi.fn(async () => CUTOFF),
    captureIfCurrent: vi.fn(async () => 'recorded'),
    getActionApprovalSnapshot: vi.fn(async () =>
      input.action === undefined ? approvalAction : input.action
    ),
    captureActionApprovalIfCurrent: vi.fn(async (captureInput) => {
      events.push('locked-capture')
      expect(captureInput.capture.idempotencyKey).toBe(capture.idempotencyKey)
      expect(captureInput.capture.expectedRevision).toBe(approvalRevisionToken)
      expect(captureInput.occurredAt).toBe('2026-09-29 13:00:00.654321+00')
      return input.commitResult ?? 'recorded'
    }),
  }
  const observations = {
    findReviewPrediction: vi.fn(async () => null),
    findActionApprovalObservation: vi.fn(async () => {
      events.push('existing-observation')
      if (input.existing === 'prediction') {
        return {
          state: 'prediction' as const,
          decisionId: 'prediction-1',
          predictedChoice: 'approved',
          actualChoice: null,
          predictedAt: CUTOFF,
        }
      }
      if (input.existing === 'decision') {
        return { state: 'decision' as const, decisionId: 'decision-1', actualChoice: 'denied' }
      }
      return { state: 'missing' as const }
    }),
    captureCutoffToken: vi.fn(async () => {
      events.push('cutoff')
      return '2026-09-29 13:00:00.654321+00'
    }),
  }
  const model = {
    predict: vi.fn(async (modelInput) => {
      events.push('provider')
      expect(modelInput.situation.channel).toBe('action_approval')
      expect(modelInput.options).toEqual(['approved', 'denied'])
      expect(modelInput.requestId).toBe(capture.idempotencyKey)
      return { choice: 'approved' as const, modelVersion: 'test-model-v1' }
    }),
  }
  const dependencies: ReviewCenterPredictionDependencies = {
    persistence,
    source: {} as never,
    observations,
    model,
    authorizeReviewer: vi.fn(async () => true),
    authorizeActionApprovalReviewer: vi.fn(async () => {
      events.push('authorize')
      return input.authorized ?? true
    }),
  }
  return { service: new ReviewCenterPredictionService(dependencies), dependencies, capture, events }
}

describe('action approval capture through the existing prediction owner', () => {
  const request = {
    tenantId: TENANT,
    userId: REVIEWER,
    actionLogId: approvalAction.id,
    expectedRevision: approvalRevisionToken,
    expectedSourceHash: buildActionApprovalPredictionCapture({
      tenantId: TENANT,
      userId: REVIEWER,
      action: approvalAction,
    }).expectedSourceHash,
  }

  it('freezes exact raw revision and cutoff before same-owner model use and locked family capture', async () => {
    const test = actionApprovalFixture()

    await expect(test.service.captureActionApproval(request)).resolves.toBe('recorded')

    expect(test.events.indexOf('cutoff')).toBeLessThan(test.events.indexOf('provider'))
    expect(test.events.indexOf('provider')).toBeLessThan(test.events.indexOf('locked-capture'))
    expect(test.dependencies.persistence.captureActionApprovalIfCurrent).toHaveBeenCalledWith(
      expect.objectContaining({
        capture: test.capture,
        occurredAt: '2026-09-29 13:00:00.654321+00',
        predictedChoice: 'approved',
        predictionModelVersion: 'test-model-v1',
      })
    )
  })

  it('denies a nonmember before source lookup or provider work', async () => {
    const denied = actionApprovalFixture({ authorized: false })
    await expect(denied.service.captureActionApproval(request)).resolves.toBe('stale')
    expect(denied.dependencies.persistence.getActionApprovalSnapshot).not.toHaveBeenCalled()
    expect(denied.dependencies.model.predict).not.toHaveBeenCalled()
  })

  it('skips a durable repeat and discards a late provider result after the choice wins', async () => {
    const repeated = actionApprovalFixture({ existing: 'prediction' })
    await expect(repeated.service.captureActionApproval(request)).resolves.toBe('already_recorded')
    expect(repeated.dependencies.model.predict).not.toHaveBeenCalled()

    const choiceFirst = actionApprovalFixture({ existing: 'decision' })
    await expect(choiceFirst.service.captureActionApproval(request)).resolves.toBe(
      'choice_before_prediction'
    )
    expect(choiceFirst.dependencies.model.predict).not.toHaveBeenCalled()

    const late = actionApprovalFixture({ commitResult: 'choice_before_prediction' })
    await expect(late.service.captureActionApproval(request)).resolves.toBe(
      'choice_before_prediction'
    )
    expect(late.dependencies.model.predict).toHaveBeenCalledOnce()
    expect(late.dependencies.persistence.captureActionApprovalIfCurrent).toHaveBeenCalledOnce()
  })

  it('rejects a changed or missing exact approval snapshot before model work', async () => {
    const changed = actionApprovalFixture({
      action: { ...approvalAction, approval_revision_token: '2026-09-29 13:00:00.123457+00' },
    })
    await expect(changed.service.captureActionApproval(request)).resolves.toBe('stale')
    expect(changed.dependencies.model.predict).not.toHaveBeenCalled()

    const missing = actionApprovalFixture({ action: null })
    await expect(missing.service.captureActionApproval(request)).resolves.toBe('stale')
    expect(missing.dependencies.model.predict).not.toHaveBeenCalled()
  })
})

it.each([['deepseek','disabled'],['qwen','disabled'],['tokenplan','provider_default']] as const)(
  'keeps Review Center %s thinking policy explicit', async (provider_name,mode) => {
    const fixture=predictionModelFixture({toolCalls:[nativeChoiceCall()]})
    fixture.resolver.resolve.mockResolvedValueOnce({execution:{...fixture.execution,provider_name},metadata:{runtime_key:'canonical_agent.chat'}})
    await fixture.model.predict({tenantId:TENANT,userId:REVIEWER,requestId:'TEST thinking policy',situation:{channel:'ai_proposal',revision:'revision-1'},options:predictionOptions})
    expect(createAIService).toHaveBeenCalledWith(expect.objectContaining({providerThinkingMode:mode}))
    expect(fixture.ai.chatCompletionWithTools).toHaveBeenCalledWith(expect.objectContaining({requiredToolName:'select_review_prediction_choice'}))
  })
