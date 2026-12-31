import { describe, expect, it, vi } from 'vitest'

import type {
  CompletionPreconditionInput,
  ReviewSnapshot,
  WorkGateRef,
} from '../coordination/work-gates'
import {
  COREENGINE_WORK_GATE_INTENTS,
  CoreEngineWorkGateAuthority,
  WorkGateDeliveryTargetUnavailableError,
  composeCoreEngineWorkGateAuthority,
  coreEngineWorkGateIdempotencyKey,
  executeCoreEngineWorkGateIntent,
  assembleRequiredOutputSlots,
  projectRequiredOutputSlots,
  type ArtifactRefOutputPayload,
  type CoreEngineWorkGateAction,
  type CoreEngineWorkGateIntent,
  type CoreEngineWorkGateSnapshot,
  type CoreEngineWorkGateTransaction,
  type PersistedCoreEngineWorkGateAction,
} from './workGatesAuthority'
import type { ArtifactCtx, ArtifactInstanceView } from '../artifacts/ports'
import { getCanonicalAgentToolRegistryEntry } from '../ai-employees/canonical/tools/registry'
import type { ExposedCanonicalAgentToolName } from '../ai-employees/canonical/tools/schemas'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const ACTOR_ID = '10000000-0000-4000-8000-000000000002'
const RESPONSIBLE_ID = ACTOR_ID
const REVIEWER_ID = '10000000-0000-4000-8000-000000000003'
const RESPONSE_OWNER_ID = '10000000-0000-4000-8000-000000000004'
const HAT_ID = '10000000-0000-4000-8000-000000000005'
const SESSION_ID = '10000000-0000-4000-8000-000000000006'
const RUN_ID = '10000000-0000-4000-8000-000000000007'
const STEP_ID = '10000000-0000-4000-8000-000000000008'
const REVIEW_UUID = '10000000-0000-4000-8000-000000000009'
const WORK_REF = 'task:root' as const
const REVIEW_REF = 'review:root' as const
const RESULT_CONTENT_HASH = 'a'.repeat(64)
const CHANGED_RESULT_CONTENT_HASH = 'b'.repeat(64)

function commonCommand(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT_ID,
    actorEmployeeId: ACTOR_ID,
    activeHatId: HAT_ID,
    sessionId: SESSION_ID,
    expectedSessionVersion: 7,
    runId: RUN_ID,
    runLeaseOwner: 'worker-1',
    runLeaseGeneration: 3,
    stepId: STEP_ID,
    toolCallId: 'tool-call-1',
    subprocessId: null,
    workRef: WORK_REF,
    expectedWorkVersion: 11,
    ...overrides,
  }
}

function intent(type: CoreEngineWorkGateIntent['type'] = 'agent_coordination.work.complete') {
  switch (type) {
    case 'agent_coordination.review.request':
      return {
        type,
        command: {
          ...commonCommand(),
          reviewerEmployeeId: REVIEWER_ID,
          resultRefs: ['result:root'],
          evidenceRefs: ['evidence:root'],
          dodAssessments: [
            {
              criterionRef: 'requirement:root',
              outcome: 'satisfied',
              evidenceRefs: ['result:root'],
            },
          ],
        },
      } satisfies CoreEngineWorkGateIntent
    case 'agent_coordination.review.accept':
      return {
        type,
        command: {
          ...commonCommand({ actorEmployeeId: REVIEWER_ID }),
          reviewRef: REVIEW_REF,
          expectedReviewVersion: 2,
        },
      } satisfies CoreEngineWorkGateIntent
    case 'agent_coordination.review.reject':
      return {
        type,
        command: {
          ...commonCommand({ actorEmployeeId: REVIEWER_ID }),
          reviewRef: REVIEW_REF,
          expectedReviewVersion: 2,
          reasonRefs: ['deficiency:unsafe-output'],
        },
      } satisfies CoreEngineWorkGateIntent
    case 'agent_coordination.review.request_revision':
      return {
        type,
        command: {
          ...commonCommand({ actorEmployeeId: REVIEWER_ID }),
          reviewRef: REVIEW_REF,
          expectedReviewVersion: 2,
          deficiencyRefs: ['deficiency:missing-source'],
        },
      } satisfies CoreEngineWorkGateIntent
    case 'agent_coordination.work.reopen':
      return {
        type,
        command: { ...commonCommand(), reasonRefs: ['reason:new-evidence'] },
      } satisfies CoreEngineWorkGateIntent
    case 'agent_coordination.work.complete':
      return { type, command: commonCommand() } satisfies CoreEngineWorkGateIntent
  }
}

function completion(
  requestedTransition: 'review' | 'done',
  overrides: Partial<CompletionPreconditionInput> = {}
): CompletionPreconditionInput {
  return {
    workRef: WORK_REF,
    requestedTransition,
    modelDeclaredDone: false,
    endTurnRequested: false,
    children: [],
    businessDependencies: [],
    humanInputs: [],
    finalResultRef: 'result:root',
    definitionOfDone: [
      { ref: 'requirement:root', required: true, persistedEvidenceRefs: ['evidence:root'] },
    ],
    requiredOutputSlots: [],
    closeReadinessPassed: true,
    reviewerSeparationRequired: true,
    requesterEmployeeId: RESPONSE_OWNER_ID,
    responsibleEmployeeId: RESPONSIBLE_ID,
    reviewerEmployeeId: REVIEWER_ID,
    unresolvedFailureRefs: [],
    occAnchorsCurrent: true,
    ...overrides,
  }
}

function review(overrides: Partial<ReviewSnapshot> = {}): ReviewSnapshot {
  return {
    reviewRef: REVIEW_REF,
    workRef: WORK_REF,
    responsibleEmployeeId: RESPONSIBLE_ID,
    reviewerEmployeeId: REVIEWER_ID,
    responseOwnerEmployeeId: RESPONSE_OWNER_ID,
    state: 'requested',
    version: 2,
    resultRefs: ['result:root'],
    evidenceRefs: ['evidence:root'],
    dodAssessments: [
      { criterionRef: 'requirement:root', outcome: 'satisfied', evidenceRefs: ['result:root'] },
    ],
    childResultBindings: [],
    deficiencyRefs: [],
    ...overrides,
  }
}

function snapshot(
  candidate: CoreEngineWorkGateIntent,
  overrides: Partial<CoreEngineWorkGateSnapshot> = {}
): CoreEngineWorkGateSnapshot {
  const isReviewDecision = candidate.type.startsWith('agent_coordination.review.')
  const isRequest = candidate.type === 'agent_coordination.review.request'
  const isReopen = candidate.type === 'agent_coordination.work.reopen'
  const actorEmployeeId = candidate.command.actorEmployeeId
  const requestedTransition = isRequest ? 'review' : 'done'
  return {
    tenantId: TENANT_ID,
    actorEmployeeId,
    activeHatId: HAT_ID,
    sessionId: SESSION_ID,
    sessionVersion: 7,
    runId: RUN_ID,
    runLeaseOwner: 'worker-1',
    runLeaseGeneration: 3,
    runLeaseExpiresAt: '2099-08-15T12:00:00.000Z',
    runFinishedAt: null,
    stepId: STEP_ID,
    toolCallId: 'tool-call-1',
    subprocessId: null,
    agentLoopVersion: 'canonical',
    workTenantId: TENANT_ID,
    workRef: WORK_REF,
    workVersion: 11,
    workUpdatedAt: '2026-08-15T12:00:00.123456Z',
    workState: isReopen ? 'done' : isReviewDecision && !isRequest ? 'in_review' : 'in_progress',
    requesterEmployeeId: RESPONSE_OWNER_ID,
    responsibleEmployeeId: RESPONSIBLE_ID,
    reviewerEmployeeId: REVIEWER_ID,
    responseOwnerEmployeeId: RESPONSE_OWNER_ID,
    reviewRequired: isReviewDecision,
    review: isReviewDecision && !isRequest ? review() : null,
    completionInput:
      isReopen ||
      candidate.type === 'agent_coordination.review.reject' ||
      candidate.type === 'agent_coordination.review.request_revision'
        ? null
        : completion(requestedTransition),
    selfApprovalPolicy: 'forbid',
    workRisk: 'standard',
    allowedReopenEmployeeIds: [RESPONSIBLE_ID, RESPONSE_OWNER_ID],
    validatedResultRefs: ['result:root'],
    validatedResultContentHashes:
      isRequest || isReviewDecision || (overrides.review !== undefined && overrides.review !== null)
        ? [{ resultRef: 'result:root', contentHash: RESULT_CONTENT_HASH }]
        : [],
    reviewResultContentHashes:
      (isReviewDecision && !isRequest) ||
      (overrides.review !== undefined && overrides.review !== null)
        ? [{ resultRef: 'result:root', contentHash: RESULT_CONTENT_HASH }]
        : [],
    delegationDefinitionOfDone: ['publish the final reviewed artifact'],
    delegationDefinitionOfDoneRefs: ['requirement:root'],
    validatedChildResultBindings: [],
    reviewDefinitionOfDone:
      (isReviewDecision && !isRequest) ||
      (overrides.review !== undefined && overrides.review !== null)
        ? ['publish the final reviewed artifact']
        : [],
    validatedEvidenceRefs: isRequest ? ['evidence:root'] : [],
    validatedReasonRefs:
      candidate.type === 'agent_coordination.review.reject'
        ? ['deficiency:unsafe-output']
        : candidate.type === 'agent_coordination.review.request_revision'
          ? ['deficiency:missing-source']
          : isReopen
            ? ['reason:new-evidence']
            : [],
    ...overrides,
  }
}

function idFactory() {
  let next = 9
  return () => `10000000-0000-4000-8000-${String(next++).padStart(12, '0')}`
}

function harness(candidate: CoreEngineWorkGateIntent, snapshotOverrides = {}) {
  let persisted: PersistedCoreEngineWorkGateAction | null = null
  let tail = Promise.resolve()
  let transactionCalls = 0
  const persistAction = vi.fn(async ({ action }: { action: CoreEngineWorkGateAction }) => {
    persisted = { actionLogId: action.actionLogId, action }
  })
  const assertWorkGateDeliveryAvailable = vi.fn(async () => undefined)
  const trx: CoreEngineWorkGateTransaction = {
    findPersistedAction: vi.fn(async () => persisted),
    loadSnapshot: vi.fn(async () => snapshot(candidate, snapshotOverrides)),
    assertWorkGateDeliveryAvailable,
    persistAction,
  }
  const transaction = async <T>(
    work: (trx: CoreEngineWorkGateTransaction) => Promise<T>
  ): Promise<T> => {
    transactionCalls += 1
    const run = async () => work(trx)
    const result = tail.then(run)
    tail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
  return {
    trx,
    transaction,
    transactionCalls: () => transactionCalls,
    persistAction,
    assertWorkGateDeliveryAvailable,
    port: { transaction },
    persisted: () => persisted,
  }
}

function authority(testHarness: ReturnType<typeof harness>) {
  return new CoreEngineWorkGateAuthority({
    mutationReady: true,
    transactionPort: testHarness.port,
    now: () => new Date('2026-08-14T12:00:00.000Z'),
    idFactory: idFactory(),
  })
}

describe('CoreEngine P18 work-gate authority', () => {
  it('preserves unavailable canonical Review delivery as its own typed refusal', async () => {
    const candidate = intent('agent_coordination.review.request')
    const testHarness = harness(candidate)
    testHarness.assertWorkGateDeliveryAvailable.mockRejectedValueOnce(
      new WorkGateDeliveryTargetUnavailableError()
    )

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'rejected',
      code: 'DELIVERY_TARGET_UNAVAILABLE',
      message: 'A canonical Review delivery target is unavailable.',
    })
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })

  it('keeps the production seam feature-off without entering the transaction port', async () => {
    const transaction = vi.fn()
    const result = await new CoreEngineWorkGateAuthority({
      mutationReady: false,
      transactionPort: { transaction },
    }).execute(intent())

    expect(result).toMatchObject({ status: 'rejected', code: 'WORK_GATE_FEATURE_DISABLED' })
    expect(transaction).not.toHaveBeenCalled()
  })

  it.each([
    ['no readiness', false, false, true],
    ['review persistence missing', false, true, true],
    ['status persistence missing', true, false, true],
    ['atomic transaction port missing', true, true, false],
  ])(
    'keeps the composed seam feature-off when %s',
    async (_label, reviewPersistenceReady, statusPersistenceReady, includePort) => {
      const candidate = intent()
      const testHarness = harness(candidate)
      const result = await composeCoreEngineWorkGateAuthority({
        reviewPersistenceReady,
        statusPersistenceReady,
        ...(includePort ? { transactionPort: testHarness.port } : {}),
      }).execute(candidate)

      expect(result).toMatchObject({ status: 'rejected', code: 'WORK_GATE_FEATURE_DISABLED' })
      expect(testHarness.transactionCalls()).toBe(0)
      expect(testHarness.persistAction).not.toHaveBeenCalled()
    }
  )

  it('enables the checked seam only with both canonical persistence owners and one atomic port', async () => {
    const candidate = intent()
    const testHarness = harness(candidate)
    const result = await composeCoreEngineWorkGateAuthority({
      reviewPersistenceReady: true,
      statusPersistenceReady: true,
      transactionPort: testHarness.port,
      now: () => new Date('2026-08-14T12:00:00.000Z'),
      idFactory: idFactory(),
    }).execute(candidate)

    expect(result).toMatchObject({ status: 'accepted', action: 'work.complete' })
    expect(testHarness.transactionCalls()).toBe(1)
    expect(testHarness.persistAction).toHaveBeenCalledTimes(1)
  })

  it('defines distinct typed CoreEngine intent and action identities for every P18 mutation', () => {
    expect(COREENGINE_WORK_GATE_INTENTS).toEqual([
      'agent_coordination.review.request',
      'agent_coordination.review.accept',
      'agent_coordination.review.reject',
      'agent_coordination.review.request_revision',
      'agent_coordination.work.complete',
      'agent_coordination.work.reopen',
    ])
  })

  it('never treats model done or end_turn as evidence and persists zero status mutation when blocked', async () => {
    const candidate = intent('agent_coordination.work.complete')
    const testHarness = harness(candidate, {
      completionInput: completion('done', {
        modelDeclaredDone: true,
        endTurnRequested: true,
        finalResultRef: null,
      }),
    })

    const result = await authority(testHarness).execute(candidate)

    expect(result).toMatchObject({
      status: 'blocked',
      code: 'COMPLETION_BLOCKED',
      blockingReasons: [{ code: 'FINAL_RESULT_MISSING', ref: WORK_REF }],
      recommendedTools: ['task_result_create'],
    })
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', null],
    ['requested', review()],
  ])(
    'blocks completion when an authoritative required review is %s',
    async (_label, requiredReview) => {
      const candidate = intent('agent_coordination.work.complete')
      const testHarness = harness(candidate, {
        workState: 'in_review',
        reviewRequired: true,
        review: requiredReview,
      })

      await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
        status: 'blocked',
        code: 'COMPLETION_BLOCKED',
        blockingReasons: [
          {
            code: 'REQUIRED_REVIEW_OPEN',
            ref: requiredReview?.reviewRef ?? WORK_REF,
          },
        ],
      })
      expect(testHarness.persistAction).not.toHaveBeenCalled()
    }
  )

  it('allows completion through the atomic port only after the exact required review is accepted', async () => {
    const candidate = intent('agent_coordination.work.complete')
    const testHarness = harness(candidate, {
      workState: 'in_review',
      reviewRequired: true,
      review: review({ state: 'accepted' }),
    })

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'accepted',
      action: 'work.complete',
    })
    expect(testHarness.persistAction).toHaveBeenCalledTimes(1)
  })

  it('persists review request, acceptance, rejection, revision, completion, and reopen only through one atomic port', async () => {
    for (const type of COREENGINE_WORK_GATE_INTENTS) {
      const candidate = intent(type)
      const testHarness = harness(candidate)
      const result = await authority(testHarness).execute(candidate)

      expect(result).toMatchObject({
        status: 'accepted',
        action: type.replace('agent_coordination.', ''),
      })
      expect(testHarness.transactionCalls()).toBe(1)
      expect(testHarness.persistAction).toHaveBeenCalledTimes(1)
      const persisted = testHarness.persistAction.mock.calls[0]![0].action
      expect(persisted.executionFence).toMatchObject({
        tenantId: TENANT_ID,
        actorEmployeeId: candidate.command.actorEmployeeId,
        activeHatId: HAT_ID,
        sessionId: SESSION_ID,
        runId: RUN_ID,
        runLeaseOwner: 'worker-1',
        runLeaseGeneration: 3,
        stepId: STEP_ID,
        toolCallId: 'tool-call-1',
        workRef: WORK_REF,
        workVersion: 11,
      })
      expect(persisted.policyEvidence.authority).toBe('coreengine')
    }
  })

  it('uses the one action-log UUID for the review ref and pins exact result content hashes', async () => {
    const candidate = intent('agent_coordination.review.request')
    const testHarness = harness(candidate)

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'accepted',
      actionLogId: REVIEW_UUID,
    })

    const persisted = testHarness.persisted()!
    expect(persisted.action.actionLogId).toBe(persisted.actionLogId)
    expect(persisted.action.plan).toMatchObject({
      action: 'review.request',
      snapshot: { reviewRef: `review:${persisted.actionLogId}` },
    })
    expect(persisted.action.resultContentHashes).toEqual([
      { resultRef: 'result:root', contentHash: RESULT_CONTENT_HASH },
    ])
    expect(persisted.action.reviewDefinitionOfDone).toEqual(['publish the final reviewed artifact'])
    expect(persisted.action.plan).toMatchObject({
      snapshot: {
        dodAssessments: [
          {
            criterionRef: 'requirement:root',
            outcome: 'satisfied',
            evidenceRefs: ['result:root'],
          },
        ],
        childResultBindings: [],
      },
    })
  })

  it('blocks a review request when assessment coverage misses an immutable DOD criterion', async () => {
    const candidate = intent('agent_coordination.review.request') as Extract<
      CoreEngineWorkGateIntent,
      { type: 'agent_coordination.review.request' }
    >
    const testHarness = harness(candidate, {
      delegationDefinitionOfDone: [
        'publish the final reviewed artifact',
        'include the required validation record',
      ],
      delegationDefinitionOfDoneRefs: ['requirement:root', 'requirement:validation'],
      completionInput: completion('review', {
        definitionOfDone: [
          { ref: 'requirement:root', required: true, persistedEvidenceRefs: [] },
          { ref: 'requirement:validation', required: true, persistedEvidenceRefs: [] },
        ],
      }),
    })

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'blocked',
      code: 'COMPLETION_BLOCKED',
      blockingReasons: [{ code: 'DEFINITION_OF_DONE_UNPROVEN', ref: 'requirement:validation' }],
    })
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })

  it('rejects a foreign DOD evidence ref before any write', async () => {
    const candidate = intent('agent_coordination.review.request') as Extract<
      CoreEngineWorkGateIntent,
      { type: 'agent_coordination.review.request' }
    >
    candidate.command.dodAssessments = [
      { criterionRef: 'requirement:root', outcome: 'satisfied', evidenceRefs: ['result:foreign'] },
    ]
    const testHarness = harness(candidate)

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'rejected',
      code: 'WORK_GATE_ACTION_FORBIDDEN',
    })
    expect(testHarness.assertWorkGateDeliveryAvailable).not.toHaveBeenCalled()
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })

  it('requires explicit assessment evidence for every required child result', async () => {
    const candidate = intent('agent_coordination.review.request') as Extract<
      CoreEngineWorkGateIntent,
      { type: 'agent_coordination.review.request' }
    >
    const childBinding = {
      delegationRef: 'delegation:child-1' as WorkGateRef,
      childTaskRef: 'task:child-1' as WorkGateRef,
      resultRef: 'result:child-1' as WorkGateRef,
      contentHash: CHANGED_RESULT_CONTENT_HASH,
    }
    candidate.command.resultRefs = ['result:root', childBinding.resultRef]
    const testHarness = harness(candidate, {
      validatedResultRefs: ['result:root', childBinding.resultRef],
      validatedResultContentHashes: [
        { resultRef: 'result:root', contentHash: RESULT_CONTENT_HASH },
        { resultRef: childBinding.resultRef, contentHash: childBinding.contentHash },
      ],
      validatedChildResultBindings: [childBinding],
      completionInput: completion('review', {
        children: [
          {
            kind: 'delegation',
            ref: childBinding.delegationRef,
            required: true,
            terminal: true,
            resultRequired: true,
            resultRef: childBinding.resultRef,
            resultDelivered: true,
            incorporationEvidenceRefs: [],
          },
        ],
      }),
    })

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'blocked',
      code: 'COMPLETION_BLOCKED',
      blockingReasons: [
        { code: 'DELEGATION_RESULT_NOT_INCORPORATED', ref: childBinding.resultRef },
      ],
    })
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })

  it('persists server-derived child result bindings only when the DOD assessment explicitly cites them', async () => {
    const candidate = intent('agent_coordination.review.request') as Extract<
      CoreEngineWorkGateIntent,
      { type: 'agent_coordination.review.request' }
    >
    const childBinding = {
      delegationRef: 'delegation:child-1' as WorkGateRef,
      childTaskRef: 'task:child-1' as WorkGateRef,
      resultRef: 'result:child-1' as WorkGateRef,
      contentHash: CHANGED_RESULT_CONTENT_HASH,
    }
    candidate.command.resultRefs = ['result:root', childBinding.resultRef]
    candidate.command.dodAssessments = [
      {
        criterionRef: 'requirement:root',
        outcome: 'satisfied',
        evidenceRefs: ['result:root', childBinding.resultRef],
      },
    ]
    const testHarness = harness(candidate, {
      validatedResultRefs: ['result:root', childBinding.resultRef],
      validatedResultContentHashes: [
        { resultRef: 'result:root', contentHash: RESULT_CONTENT_HASH },
        { resultRef: childBinding.resultRef, contentHash: childBinding.contentHash },
      ],
      validatedChildResultBindings: [childBinding],
      completionInput: completion('review', {
        children: [
          {
            kind: 'delegation',
            ref: childBinding.delegationRef,
            required: true,
            terminal: true,
            resultRequired: true,
            resultRef: childBinding.resultRef,
            resultDelivered: true,
            incorporationEvidenceRefs: [],
          },
        ],
      }),
    })

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'accepted',
      action: 'review.request',
    })
    expect(testHarness.persisted()?.action.plan).toMatchObject({
      snapshot: { childResultBindings: [childBinding] },
    })
  })

  it('freezes verified subprocess pins and requires the parent final TaskResult in DOD evidence', async () => {
    const candidate = intent('agent_coordination.review.request') as Extract<
      CoreEngineWorkGateIntent,
      { type: 'agent_coordination.review.request' }
    >
    const subprocessBinding = {
      subprocessRef: 'subprocess:subprocess-1' as WorkGateRef,
      resultRef: 'subprocess_result:subprocess-result-1' as WorkGateRef,
      contentHash: `sha256:${'c'.repeat(64)}`,
    }
    const testHarness = harness(candidate, {
      subprocessParentSessionId: SESSION_ID,
      validatedSubprocessResultBindings: [subprocessBinding],
      subprocessBindingsCurrent: true,
      completionInput: completion('review', {
        children: [
          {
            kind: 'subprocess',
            ref: subprocessBinding.subprocessRef,
            required: true,
            terminal: true,
            resultRequired: true,
            resultRef: subprocessBinding.resultRef,
            resultDelivered: true,
            incorporationEvidenceRefs: [],
          },
        ],
      }),
    })

    const missingParentResultCitation = intent('agent_coordination.review.request') as Extract<
      CoreEngineWorkGateIntent,
      { type: 'agent_coordination.review.request' }
    >
    missingParentResultCitation.command.dodAssessments = [
      {
        criterionRef: 'requirement:root',
        outcome: 'satisfied',
        evidenceRefs: ['evidence:root'],
      },
    ]
    const missingCitationHarness = harness(missingParentResultCitation, {
      subprocessParentSessionId: SESSION_ID,
      validatedSubprocessResultBindings: [subprocessBinding],
      subprocessBindingsCurrent: true,
      completionInput: completion('review', {
        children: [
          {
            kind: 'subprocess',
            ref: subprocessBinding.subprocessRef,
            required: true,
            terminal: true,
            resultRequired: true,
            resultRef: subprocessBinding.resultRef,
            resultDelivered: true,
            incorporationEvidenceRefs: [],
          },
        ],
      }),
    })

    await expect(
      authority(missingCitationHarness).execute(missingParentResultCitation)
    ).resolves.toMatchObject({
      status: 'blocked',
      code: 'COMPLETION_BLOCKED',
      blockingReasons: [
        {
          code: 'SUBPROCESS_RESULT_NOT_INCORPORATED',
          ref: subprocessBinding.resultRef,
        },
      ],
    })

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'accepted',
      action: 'review.request',
    })
    expect(testHarness.persisted()?.action.plan).toMatchObject({
      snapshot: {
        subprocessParentSessionId: SESSION_ID,
        subprocessResultBindings: [subprocessBinding],
      },
    })
  })

  it('rejects a review decision when subprocess result identity changed after the request', async () => {
    const candidate = intent('agent_coordination.review.accept')
    const requestedBinding = {
      subprocessRef: 'subprocess:subprocess-1' as WorkGateRef,
      resultRef: 'subprocess_result:subprocess-result-1' as WorkGateRef,
      contentHash: `sha256:${'c'.repeat(64)}`,
    }
    const changedBinding = { ...requestedBinding, contentHash: `sha256:${'d'.repeat(64)}` }
    const testHarness = harness(candidate, {
      review: review({
        subprocessParentSessionId: SESSION_ID,
        subprocessResultBindings: [requestedBinding],
      }),
      subprocessParentSessionId: SESSION_ID,
      validatedSubprocessResultBindings: [changedBinding],
      subprocessBindingsCurrent: true,
      completionInput: completion('done', {
        children: [
          {
            kind: 'subprocess',
            ref: requestedBinding.subprocessRef,
            required: true,
            terminal: true,
            resultRequired: true,
            resultRef: requestedBinding.resultRef,
            resultDelivered: true,
            incorporationEvidenceRefs: [],
          },
        ],
      }),
    })

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'rejected',
      code: 'WORK_GATE_STATE_CONFLICT',
    })
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })

  it('does not treat a sibling result as evidence that a required child result was incorporated', async () => {
    const candidate = intent('agent_coordination.review.request') as Extract<
      CoreEngineWorkGateIntent,
      { type: 'agent_coordination.review.request' }
    >
    const childBinding = {
      delegationRef: 'delegation:child-1' as WorkGateRef,
      childTaskRef: 'task:child-1' as WorkGateRef,
      resultRef: 'result:root' as WorkGateRef,
      contentHash: RESULT_CONTENT_HASH,
    }
    candidate.command.resultRefs = ['result:root', 'result:child-1']
    const testHarness = harness(candidate, {
      validatedResultRefs: ['result:root', 'result:child-1'],
      validatedResultContentHashes: [
        { resultRef: 'result:root', contentHash: RESULT_CONTENT_HASH },
        { resultRef: 'result:child-1', contentHash: CHANGED_RESULT_CONTENT_HASH },
      ],
      validatedChildResultBindings: [childBinding],
      completionInput: completion('review', {
        children: [
          {
            kind: 'delegation',
            ref: childBinding.delegationRef,
            required: true,
            terminal: true,
            resultRequired: true,
            resultRef: 'result:child-1',
            resultDelivered: true,
            incorporationEvidenceRefs: [],
          },
        ],
      }),
    })

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'blocked',
      code: 'COMPLETION_BLOCKED',
      blockingReasons: [{ code: 'DELEGATION_RESULT_NOT_INCORPORATED', ref: 'result:child-1' }],
    })
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })

  it('rejects review decisions when the bound child result identity changed after request', async () => {
    const candidate = intent('agent_coordination.review.accept')
    const requestedBinding = {
      delegationRef: 'delegation:child-1' as WorkGateRef,
      childTaskRef: 'task:child-1' as WorkGateRef,
      resultRef: 'result:child-1' as WorkGateRef,
      contentHash: CHANGED_RESULT_CONTENT_HASH,
    }
    const changedBinding = {
      ...requestedBinding,
      childTaskRef: 'task:substituted-child' as WorkGateRef,
    }
    const testHarness = harness(candidate, {
      review: review({
        resultRefs: ['result:root', requestedBinding.resultRef],
        dodAssessments: [
          {
            criterionRef: 'requirement:root',
            outcome: 'satisfied',
            evidenceRefs: ['result:root', requestedBinding.resultRef],
          },
        ],
        childResultBindings: [requestedBinding],
      }),
      validatedResultRefs: ['result:root', requestedBinding.resultRef],
      validatedResultContentHashes: [
        { resultRef: 'result:root', contentHash: RESULT_CONTENT_HASH },
        { resultRef: requestedBinding.resultRef, contentHash: requestedBinding.contentHash },
      ],
      reviewResultContentHashes: [
        { resultRef: 'result:root', contentHash: RESULT_CONTENT_HASH },
        { resultRef: requestedBinding.resultRef, contentHash: requestedBinding.contentHash },
      ],
      validatedChildResultBindings: [changedBinding],
      completionInput: completion('done', {
        children: [
          {
            kind: 'delegation',
            ref: requestedBinding.delegationRef,
            required: true,
            terminal: true,
            resultRequired: true,
            resultRef: requestedBinding.resultRef,
            resultDelivered: true,
            incorporationEvidenceRefs: [],
          },
        ],
      }),
    })

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'rejected',
      code: 'WORK_GATE_STATE_CONFLICT',
    })
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })

  it('rejects review decisions when current result content differs from the request pin', async () => {
    const candidate = intent('agent_coordination.review.accept')
    const testHarness = harness(candidate, {
      validatedResultContentHashes: [
        { resultRef: 'result:root', contentHash: CHANGED_RESULT_CONTENT_HASH },
      ],
      reviewResultContentHashes: [{ resultRef: 'result:root', contentHash: RESULT_CONTENT_HASH }],
    })

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'rejected',
      code: 'WORK_GATE_STATE_CONFLICT',
    })
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })

  it('rejects review decisions when immutable delegation DoD differs from the request pin', async () => {
    const candidate = intent('agent_coordination.review.accept')
    const testHarness = harness(candidate, {
      delegationDefinitionOfDone: ['publish an unreviewed artifact'],
      reviewDefinitionOfDone: ['publish the final reviewed artifact'],
    })

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'rejected',
      code: 'WORK_GATE_STATE_CONFLICT',
    })
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })

  it('blocks completion when an accepted review no longer matches current result content', async () => {
    const candidate = intent('agent_coordination.work.complete')
    const testHarness = harness(candidate, {
      workState: 'in_review',
      reviewRequired: true,
      review: review({ state: 'accepted' }),
      validatedResultContentHashes: [
        { resultRef: 'result:root', contentHash: CHANGED_RESULT_CONTENT_HASH },
      ],
      reviewResultContentHashes: [{ resultRef: 'result:root', contentHash: RESULT_CONTENT_HASH }],
    })

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'blocked',
      code: 'COMPLETION_BLOCKED',
      blockingReasons: [{ code: 'REQUIRED_REVIEW_OPEN', ref: REVIEW_REF }],
    })
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })

  it('requires the exact unfinished unexpired lease owner and generation before persistence', async () => {
    const candidate = intent()
    for (const snapshotOverrides of [
      { runLeaseGeneration: 4 },
      { runLeaseOwner: 'worker-2' },
      { runFinishedAt: '2026-08-14T11:00:00.000Z' },
      { runLeaseExpiresAt: '2026-08-14T11:00:00.000Z' },
      { activeHatId: REVIEW_UUID },
    ]) {
      const testHarness = harness(candidate, snapshotOverrides)
      await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
        status: 'rejected',
        code: 'WORK_GATE_RUNTIME_FENCE_MISMATCH',
      })
      expect(testHarness.persistAction).not.toHaveBeenCalled()
    }
  })

  it('server-denies subprocess principals before any feature or persistence access', async () => {
    const candidate = {
      ...intent(),
      command: { ...intent().command, subprocessId: REVIEW_UUID },
    } as CoreEngineWorkGateIntent
    const transaction = vi.fn()

    await expect(
      new CoreEngineWorkGateAuthority({
        mutationReady: false,
        transactionPort: { transaction },
      }).execute(candidate)
    ).resolves.toMatchObject({ status: 'rejected', code: 'WORK_GATE_PRINCIPAL_FORBIDDEN' })
    expect(transaction).not.toHaveBeenCalled()
  })

  it.each([
    ['unknown field', { ...intent().command, unknownServerField: 'forbidden' }],
    ['bigint', { ...intent().command, expectedWorkVersion: 11n }],
  ])(
    'returns a bounded typed invalid-contract result for %s without hashing raw input',
    async (_label, command) => {
      const result = await new CoreEngineWorkGateAuthority({ mutationReady: false }).execute({
        type: 'agent_coordination.work.complete',
        command,
      } as unknown as CoreEngineWorkGateIntent)

      expect(result).toEqual({
        status: 'rejected',
        code: 'WORK_GATE_CONTRACT_INVALID',
        message: 'work-gate command failed strict validation',
        workRef: 'invalid:command',
        idempotencyKey: expect.stringMatching(/^[a-f0-9]{64}$/),
        correlationId: 'invalid',
      })
    }
  )

  it('does not traverse or canonicalize a cyclic unknown field on malformed input', async () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const result = await new CoreEngineWorkGateAuthority({ mutationReady: false }).execute({
      type: 'agent_coordination.work.complete',
      command: { ...intent().command, cyclic },
    } as unknown as CoreEngineWorkGateIntent)

    expect(result).toMatchObject({ status: 'rejected', code: 'WORK_GATE_CONTRACT_INVALID' })
  })

  it('deduplicates concurrent exact retries to one mutation and replays the committed action', async () => {
    const candidate = intent('agent_coordination.review.request') as Extract<
      CoreEngineWorkGateIntent,
      { type: 'agent_coordination.review.request' }
    >
    candidate.command.dodAssessments = [
      {
        criterionRef: 'requirement:root',
        outcome: 'satisfied',
        evidenceRefs: ['evidence:root', 'result:root'],
      },
    ]
    const testHarness = harness(candidate)
    const workGateAuthority = authority(testHarness)

    const results = await Promise.all([
      workGateAuthority.execute(candidate),
      workGateAuthority.execute({
        ...candidate,
        command: {
          ...candidate.command,
          resultRefs: [...candidate.command.resultRefs].reverse(),
          evidenceRefs: [...candidate.command.evidenceRefs].reverse(),
          dodAssessments: candidate.command.dodAssessments.map((assessment) => ({
            ...assessment,
            evidenceRefs: [...assessment.evidenceRefs].reverse(),
          })),
        },
      }),
    ])

    expect(results.map(({ status }) => status).sort()).toEqual(['accepted', 'duplicate'])
    expect(testHarness.persistAction).toHaveBeenCalledTimes(1)
    expect(coreEngineWorkGateIdempotencyKey(candidate)).toBe(results[0]!.idempotencyKey)
  })

  it('fails closed when a persisted idempotency landing is not bound to the exact action', async () => {
    const candidate = intent()
    const testHarness = harness(candidate)
    const first = await authority(testHarness).execute(candidate)
    expect(first.status).toBe('accepted')
    const persisted = testHarness.persisted()!
    persisted.action.executionFence.toolCallId = 'other-call'

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'rejected',
      code: 'WORK_GATE_IDEMPOTENCY_MISMATCH',
    })
    expect(testHarness.persistAction).toHaveBeenCalledTimes(1)
  })

  it('requires exact server-validated reason refs and authorized reopen identity', async () => {
    const candidate = intent('agent_coordination.work.reopen')
    const testHarness = harness(candidate, {
      allowedReopenEmployeeIds: [],
      validatedReasonRefs: ['reason:different'],
    })

    await expect(authority(testHarness).execute(candidate)).resolves.toMatchObject({
      status: 'rejected',
      code: 'WORK_GATE_ACTION_FORBIDDEN',
    })
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })
})

describe('CoreEngine P18 canonical Work Gates caller', () => {
  it.each([
    ['review persistence', false, true, true],
    ['status persistence', true, false, true],
    ['atomic transaction port', true, true, false],
  ])(
    'fails closed before persistence when %s is unavailable',
    async (_label, reviewPersistenceReady, statusPersistenceReady, includePort) => {
      const candidate = intent()
      const testHarness = harness(candidate)

      await expect(
        executeCoreEngineWorkGateIntent({
          intent: candidate,
          reviewPersistenceReady,
          statusPersistenceReady,
          ...(includePort ? { transactionPort: testHarness.port } : {}),
        })
      ).resolves.toMatchObject({ status: 'rejected', code: 'WORK_GATE_FEATURE_DISABLED' })
      expect(testHarness.transactionCalls()).toBe(0)
      expect(testHarness.persistAction).not.toHaveBeenCalled()
    }
  )

  it('accepts once and reports an exact retry as duplicate through the one caller boundary', async () => {
    const candidate = intent('agent_coordination.review.request')
    const testHarness = harness(candidate)
    const callerInput = {
      intent: candidate,
      reviewPersistenceReady: true,
      statusPersistenceReady: true,
      transactionPort: testHarness.port,
      now: () => new Date('2026-08-14T12:00:00.000Z'),
      idFactory: idFactory(),
    }

    await expect(executeCoreEngineWorkGateIntent(callerInput)).resolves.toMatchObject({
      status: 'accepted',
      action: 'review.request',
    })
    await expect(executeCoreEngineWorkGateIntent(callerInput)).resolves.toMatchObject({
      status: 'duplicate',
      action: 'review.request',
    })
    expect(testHarness.transactionCalls()).toBe(2)
    expect(testHarness.persistAction).toHaveBeenCalledTimes(1)
  })

  it('rejects a stale execution fence before persistence through the caller boundary', async () => {
    const candidate = intent()
    const testHarness = harness(candidate, { runLeaseGeneration: 4 })

    await expect(
      executeCoreEngineWorkGateIntent({
        intent: candidate,
        reviewPersistenceReady: true,
        statusPersistenceReady: true,
        transactionPort: testHarness.port,
        now: () => new Date('2026-08-14T12:00:00.000Z'),
        idFactory: idFactory(),
      })
    ).resolves.toMatchObject({ status: 'rejected', code: 'WORK_GATE_RUNTIME_FENCE_MISMATCH' })
    expect(testHarness.transactionCalls()).toBe(1)
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })
})

/*
 * PPW-101-T04 — die Abschlussempfehlung zeigt auf das AKTIVE Create-Tool.
 * Produktive Stelle: coordination/work-gates/completion.ts (FINAL_RESULT_MISSING ->
 * recommendations.add('task_result_create')). Der String ist Begleiterscheinung; die
 * Invariante ist Resolvebarkeit auf einen Registry-Eintrag mit Intent tasks.result.create
 * (ppw-101-testplan.md §T04: „Empfehlung zeigt auf das korrekte Create-Tool, nicht der String").
 */
// PPW-101-SED-EXEMPT begin (legacy vocabulary on purpose — the negative half)
describe('PPW-101-T04 completion recommendation targets the active create tool', () => {
  it('recommends the renamed create tool by its live registry identity when the final result is missing', async () => {
    const candidate = intent('agent_coordination.work.complete')
    const testHarness = harness(candidate, {
      completionInput: completion('done', {
        modelDeclaredDone: true,
        endTurnRequested: true,
        finalResultRef: null,
      }),
    })

    const result = await authority(testHarness).execute(candidate)

    expect(result).toMatchObject({
      status: 'blocked',
      code: 'COMPLETION_BLOCKED',
      blockingReasons: [{ code: 'FINAL_RESULT_MISSING', ref: WORK_REF }],
      recommendedTools: ['task_result_create'],
    })
    const recommended = (result as { recommendedTools?: string[] }).recommendedTools ?? []
    expect(recommended).toHaveLength(1)
    expect(recommended[0]).not.toMatch(/^workspace_artifact_/u)
    expect(
      getCanonicalAgentToolRegistryEntry(recommended[0] as ExposedCanonicalAgentToolName)
        .coreEngineIntent
    ).toBe('tasks.result.create')
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })
})
// PPW-101-SED-EXEMPT end

/*
 * PPW-301 — die Finalisierungsbarriere liest den Receipt-Zustand der Pflichtausgaben, nie eine
 * Frontend-Vermutung (spec/05:67; L03 done_when). Die Assembly ist port-injiziert (fail-closed),
 * der Gate-Blocker läuft durch die ganze Autoritätsgrenze.
 */
describe('PPW-301 required-output snapshot assembly', () => {
  const REVISION_ID = '20000000-0000-4000-8000-000000000001'
  const SLOT_ID = '30000000-0000-4000-8000-000000000001'
  const ctx: ArtifactCtx = { tenant_id: TENANT_ID, owner_user_id: RESPONSE_OWNER_ID }
  const payload: ArtifactRefOutputPayload = {
    artifact_ref: 'art_abcdefghjkmnpqrstuvwxyz23',
    revision_ref: REVISION_ID,
    required_outputs: ['pdf', 'svg'],
  }

  function artifactView(
    revisionId: string,
    slotStates: readonly ('ready' | 'pending' | 'failed')[]
  ): ArtifactInstanceView {
    return {
      id: '40000000-0000-4000-8000-000000000001',
      public_id: payload.artifact_ref,
      artifact_type: 'document',
      title: 'Supplier comparison',
      summary: null,
      current_revision: {
        id: revisionId,
        // DDL-Wahrheit: artifact_revision hat keine public_id-Spalte; das Feld trägt die uuid.
        public_id: revisionId,
        revision_number: '1',
        source_kind: 'artifact_create',
        source_schema_version: 1,
        source_json: {},
        outputs: [
          {
            id: SLOT_ID,
            format: 'pdf',
            role: 'default',
            state: slotStates[0] ?? 'ready',
            asset_version_id:
              slotStates[0] === 'ready' ? '50000000-0000-4000-8000-000000000001' : null,
            byte_sha256: slotStates[0] === 'ready' ? 'a'.repeat(64) : null,
            mime: slotStates[0] === 'ready' ? 'application/pdf' : null,
            size_bytes: slotStates[0] === 'ready' ? 2048 : null,
          },
        ],
      },
    }
  }

  it('projects matched slots from the revision and missing formats as pending', () => {
    expect(projectRequiredOutputSlots(payload, artifactView(REVISION_ID, ['ready']))).toEqual([
      { slot_ref: `artifact_output:${SLOT_ID}`, state: 'ready' },
      { slot_ref: `artifact_output:${REVISION_ID}:svg`, state: 'pending' },
    ])
  })

  it('fails closed for every required format when the current revision is not the pinned one', () => {
    const slots = projectRequiredOutputSlots(
      payload,
      artifactView('90000000-0000-4000-8000-000000000009', ['ready'])
    )
    expect(slots).toEqual([
      { slot_ref: `artifact_output:${REVISION_ID}:pdf`, state: 'pending' },
      { slot_ref: `artifact_output:${REVISION_ID}:svg`, state: 'pending' },
    ])
  })

  it('loads owner-scoped through the injected read port and dedupes repeated required formats', async () => {
    const readPort = { resolve: vi.fn(async () => artifactView(REVISION_ID, ['ready'])) }
    const slots = await assembleRequiredOutputSlots({
      payload: { ...payload, required_outputs: ['pdf', 'pdf'] },
      ctx,
      readPort,
    })
    expect(readPort.resolve).toHaveBeenCalledWith(payload.artifact_ref, ctx)
    expect(slots).toEqual([{ slot_ref: `artifact_output:${SLOT_ID}`, state: 'ready' }])
  })

  it('projects everything as pending when the read fails — a foreign reference leaks nothing', async () => {
    const readPort = {
      resolve: vi.fn(async () => {
        throw new Error('REFERENCE_NOT_ACCESSIBLE')
      }),
    }
    const slots = await assembleRequiredOutputSlots({ payload, ctx, readPort })
    expect(slots).toEqual([
      { slot_ref: `artifact_output:${REVISION_ID}:pdf`, state: 'pending' },
      { slot_ref: `artifact_output:${REVISION_ID}:svg`, state: 'pending' },
    ])
  })

  it('blocks work.complete on a pending required slot and recommends the create tool once', async () => {
    const candidate = intent('agent_coordination.work.complete')
    const testHarness = harness(candidate, {
      completionInput: completion('done', {
        requiredOutputSlots: [{ slot_ref: 'artifact_output:slot-pending', state: 'pending' }],
      }),
    })

    const result = await authority(testHarness).execute(candidate)

    expect(result).toMatchObject({
      status: 'blocked',
      code: 'COMPLETION_BLOCKED',
      blockingReasons: [{ code: 'REQUIRED_OUTPUT_NOT_READY', ref: 'artifact_output:slot-pending' }],
      recommendedTools: ['artifact_create'],
    })
    expect(testHarness.persistAction).not.toHaveBeenCalled()
  })

  it('accepts work.complete when required slots are ready or retired', async () => {
    const candidate = intent('agent_coordination.work.complete')
    const testHarness = harness(candidate, {
      completionInput: completion('done', {
        requiredOutputSlots: [
          { slot_ref: 'artifact_output:slot-ready', state: 'ready' },
          { slot_ref: 'artifact_output:slot-retired', state: 'retired' },
        ],
      }),
    })

    const result = await authority(testHarness).execute(candidate)

    expect(result).toMatchObject({ status: 'accepted', action: 'work.complete' })
    expect(testHarness.persistAction).toHaveBeenCalledTimes(1)
  })
})
