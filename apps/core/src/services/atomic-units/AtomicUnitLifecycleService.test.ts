import { describe, expect, it, vi } from 'vitest'
import {
  AtomicUnitConflictError,
  AtomicUnitFenceError,
  AtomicUnitStore,
  TENANT_WORKSPACE_KEY,
  type AtomicUnitAssessmentRecord,
  type AtomicUnitHeadRecord,
  type AtomicUnitPersistenceAdapter,
  type AtomicUnitRecord,
  type AtomicUnitTransaction,
  type AtomicUnitTransitionRecord,
} from './AtomicUnitStore'
import {
  AtomicUnitLifecycleService,
  type AtomicUnitLifecycleEvaluatorContract,
  type AtomicUnitSourceLifecycleEvent,
} from './AtomicUnitLifecycleService'

const now = new Date('2026-07-12T12:00:00.000Z')
const tenantId = '10000000-0000-4000-8000-000000000001'
const unitId = '20000000-0000-4000-8000-000000000001'
const sourceObjectRefId = '30000000-0000-4000-8000-000000000001'
const subjectObjectRefId = '40000000-0000-4000-8000-000000000001'
const sourceHash = 'a'.repeat(64)
const keyedHash = (character: string) => character.repeat(64)

function unit(): AtomicUnitRecord {
  return {
    id: unitId,
    tenantId,
    workspaceKey: TENANT_WORKSPACE_KEY,
    schemaVersion: 1,
    semanticFingerprint: keyedHash('1'),
    canonicalMeaningHash: keyedHash('2'),
    subject: {
      objectRefId: subjectObjectRefId,
      objectType: 'initiative',
      objectId: 'initiative-1',
    },
    primaryScope: {
      objectRefId: subjectObjectRefId,
      objectType: 'initiative',
      objectId: 'initiative-1',
    },
    unitType: 'observation',
    labelKey: 'initiative.observed_target_date',
    labelSchemaVersion: 1,
    valueType: 'date',
    value: { type: 'date', value: '2026-08-01' },
    qualifierSchemaVersion: 1,
    qualifiers: {},
    fingerprintContractVersion: 1,
    originKind: 'candidate',
    originRef: 'candidate-1',
    creationOperationId: '50000000-0000-4000-8000-000000000001',
    sensitivity: 'internal',
    retentionClass: 'object_project',
    observedAt: now,
    createdAt: now,
  }
}

function head(): AtomicUnitHeadRecord {
  const stored = unit()
  return {
    key: {
      tenantId: stored.tenantId,
      workspaceKey: stored.workspaceKey,
      subject: stored.subject,
      primaryScope: stored.primaryScope,
      labelKey: stored.labelKey,
      labelMajorVersion: 1,
      cardinalityKey: 'singleton',
      headKeyHash: keyedHash('3'),
    },
    currentUnitId: stored.id,
    currentAssessmentId: '60000000-0000-4000-8000-000000000001',
    exposureState: 'active',
    headVersion: 4,
    winningOperationId: '70000000-0000-4000-8000-000000000001',
    updatedAt: now,
  }
}

function event(): AtomicUnitSourceLifecycleEvent {
  return {
    operationId: '80000000-0000-4000-8000-000000000001',
    tenantId,
    workspaceKey: TENANT_WORKSPACE_KEY,
    source: {
      objectRefId: sourceObjectRefId,
      objectType: 'email_message',
      objectId: 'message-1',
    },
    sourceVersion: 'v2',
    sourceHash,
    policyVersion: 7,
    type: 'source_deleted',
    occurredAt: now,
  }
}

function harness(policyVersion = 7) {
  const assessments: AtomicUnitAssessmentRecord[] = []
  const transitions: AtomicUnitTransitionRecord[] = []
  let currentHead = head()
  const transaction: Partial<AtomicUnitTransaction> = {
    getAssessmentByOperation: vi
      .fn()
      .mockImplementation(async (operationId) =>
        assessments.find((assessment) => assessment.operationId === operationId)
      ),
    getUnit: vi.fn().mockResolvedValue(unit()),
    getSourcePolicy: vi.fn().mockResolvedValue({
      exists: false,
      visible: false,
      deleted: true,
      noAiUsage: false,
      sourceVersion: 'v2',
      sourceHash,
      policyVersion,
    }),
    appendAssessment: vi.fn().mockImplementation(async (assessment) => {
      assessments.push(assessment)
      return 'inserted'
    }),
    appendTransition: vi.fn().mockImplementation(async (transition) => {
      transitions.push(transition)
      return 'inserted'
    }),
    nextTransitionSequence: vi.fn().mockImplementation(async () => transitions.length + 1),
    listHeadsForUnit: vi
      .fn()
      .mockImplementation(async () => (currentHead.currentUnitId ? [currentHead] : [])),
    compareAndSetHead: vi.fn().mockImplementation(async (input) => {
      if (currentHead.headVersion !== input.expectedVersion) return undefined
      currentHead = {
        key: input.key,
        headVersion: input.expectedVersion + 1,
        ...input.next,
      }
      return currentHead
    }),
  }
  const adapter: AtomicUnitPersistenceAdapter = {
    transaction: async (work) => work(transaction as AtomicUnitTransaction),
    readCurrentContext: vi.fn(),
    listDependentUnitIds: vi.fn().mockResolvedValue([unitId]),
    readSourcePolicy: vi.fn(),
  }
  const evaluator: AtomicUnitLifecycleEvaluatorContract = {
    reassess: vi.fn().mockResolvedValue({
      changed: true,
      previousState: 'active',
      nextState: 'invalidated',
      supportState: 'unknown',
      confirmationState: 'unreviewed',
      authorityClass: 'source_explicit',
      confidenceKind: 'deterministic',
      limitations: ['SOURCE_DELETED'],
      sourceSetHash: keyedHash('4'),
      evidenceSetHash: keyedHash('5'),
      authorityPolicyVersion: 'authority-v1',
      labelPolicyVersion: 'label-v1',
      reasonCode: 'SOURCE_DELETED',
      removeFromCurrentHead: true,
    }),
  }
  return {
    service: new AtomicUnitLifecycleService(new AtomicUnitStore(adapter), evaluator, () => now),
    evaluator,
    assessments,
    transitions,
    getHead: () => currentHead,
  }
}

describe('AtomicUnitLifecycleService', () => {
  it('appends immutable invalidation history and fences the current head', async () => {
    const test = harness()

    const result = await test.service.invalidateSource(event())

    expect(result).toMatchObject({ processed: 1, changed: 1, hasMore: false })
    expect(test.assessments).toHaveLength(1)
    expect(
      test.transitions.some((transition) => transition.transitionType === 'source_deleted')
    ).toBe(true)
    expect(
      test.transitions.some((transition) => transition.transitionType === 'head_invalidated')
    ).toBe(true)
    // `hidden`, not `inactive`: atomic_unit_fence_head_v1 pairs head exposure with the transition's
    // next state, and only `hidden` pairs with `invalidated`. The paired transition must carry the
    // same exposure or the head mutation is rejected outright.
    expect(test.getHead()).toMatchObject({ exposureState: 'hidden', headVersion: 5 })
    expect(test.getHead().currentUnitId).toBeUndefined()
    expect(
      test.transitions.some(
        (transition) =>
          transition.transitionType === 'head_invalidated' &&
          transition.nextHeadExposureState === 'hidden'
      )
    ).toBe(true)
  })

  it('refuses to clear a head into a lifecycle state that has no legal exposure pairing', async () => {
    // `superseded` is deliberately absent from the pairing table: supersession moves a head onto the
    // winning unit rather than clearing it, so clearing into it must fail loudly rather than write a
    // combination the database will reject.
    const test = harness()
    ;(test.evaluator.reassess as ReturnType<typeof vi.fn>).mockResolvedValue({
      changed: true,
      previousState: 'active',
      nextState: 'superseded',
      supportState: 'unknown',
      confirmationState: 'unreviewed',
      authorityClass: 'source_explicit',
      confidenceKind: 'deterministic',
      limitations: [],
      sourceSetHash: keyedHash('4'),
      evidenceSetHash: keyedHash('5'),
      authorityPolicyVersion: 'authority-v1',
      labelPolicyVersion: 'label-v1',
      reasonCode: 'SUPERSEDED',
      removeFromCurrentHead: true,
    })

    await expect(test.service.invalidateSource(event())).rejects.toBeInstanceOf(
      AtomicUnitConflictError
    )
  })

  it('records an assessment-only reassessment as an equal-state reassessed transition', async () => {
    // A support downgrade that leaves the unit active still has to be auditable. The legal-state
    // check permits equal previous/next states only for reassessed, evidence_changed and
    // head_reaffirmed, so writing the source event type here would be rejected.
    const test = harness()
    ;(test.evaluator.reassess as ReturnType<typeof vi.fn>).mockResolvedValue({
      changed: true,
      previousState: 'active',
      nextState: 'active',
      supportState: 'partially_supported',
      confirmationState: 'unreviewed',
      authorityClass: 'source_explicit',
      confidenceKind: 'deterministic',
      limitations: ['coverage_partial'],
      sourceSetHash: keyedHash('4'),
      evidenceSetHash: keyedHash('5'),
      authorityPolicyVersion: 'authority-v1',
      labelPolicyVersion: 'label-v1',
      reasonCode: 'SOURCE_ADMISSION_CONTRACTED',
      removeFromCurrentHead: false,
    })

    const result = await test.service.invalidateSource(event())

    expect(result).toMatchObject({ processed: 1, changed: 1 })
    expect(test.transitions.map((transition) => transition.transitionType)).toEqual(['reassessed'])
    expect(test.getHead().headVersion).toBe(4)
  })

  it('is an exact retry without duplicate history or another head version', async () => {
    const test = harness()

    await test.service.invalidateSource(event())
    const assessmentCount = test.assessments.length
    const transitionCount = test.transitions.length
    const headVersion = test.getHead().headVersion
    const retry = await test.service.invalidateSource(event())

    expect(retry.changed).toBe(0)
    expect(test.assessments).toHaveLength(assessmentCount)
    expect(test.transitions).toHaveLength(transitionCount)
    expect(test.getHead().headVersion).toBe(headVersion)
  })

  it('lets a newer source-policy version supersede stale invalidation work', async () => {
    const test = harness(8)

    await expect(test.service.invalidateSource(event())).rejects.toBeInstanceOf(
      AtomicUnitFenceError
    )
    expect(test.evaluator.reassess).not.toHaveBeenCalled()
    expect(test.assessments).toHaveLength(0)
  })
})
