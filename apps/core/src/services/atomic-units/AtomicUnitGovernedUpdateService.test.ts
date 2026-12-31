import { describe, expect, it, vi } from 'vitest'

import {
  ATOMIC_UNIT_AU7_DECISION_SCHEMA,
  type AtomicUnitAu7Decision,
  type AtomicUnitAu7Scope,
} from './AtomicUnitAu7Governance'
import {
  AtomicUnitGovernedUpdateService,
  type AtomicUnitGovernedPolicyFence,
  type AtomicUnitGovernedUpdateEvaluator,
  type AtomicUnitGovernedUpdatePolicyPort,
} from './AtomicUnitGovernedUpdateService'
import {
  AtomicUnitStore,
  TENANT_WORKSPACE_KEY,
  type AtomicUnitAssessmentRecord,
  type AtomicUnitHeadRecord,
  type AtomicUnitPersistenceAdapter,
  type AtomicUnitRecord,
  type AtomicUnitTransaction,
  type AtomicUnitTransitionRecord,
} from './AtomicUnitStore'

const now = new Date('2026-07-13T14:00:00.000Z')
const tenantId = '10000000-0000-4000-8000-000000000001'
const unitId = '20000000-0000-4000-8000-000000000001'
const actorId = '30000000-0000-4000-8000-000000000001'
const headHash = 'a'.repeat(64)
const hash = (character: string) => character.repeat(64)

function scope(overrides: Partial<AtomicUnitAu7Scope> = {}): AtomicUnitAu7Scope {
  return {
    tenantId,
    consumerId: 'atomic-unit-review',
    objectFamily: 'initiative',
    profileId: 'governed-user-actions-v1',
    labelKey: 'initiative.proposed_target_date',
    sourceClass: 'user_confirmed',
    capabilityId: 'atomic-units.governed-update',
    capabilityVersion: '1.0.0',
    ...overrides,
  }
}

function unit(overrides: Partial<AtomicUnitRecord> = {}): AtomicUnitRecord {
  return {
    id: unitId,
    tenantId,
    workspaceKey: TENANT_WORKSPACE_KEY,
    schemaVersion: 1,
    semanticFingerprint: hash('1'),
    canonicalMeaningHash: hash('2'),
    subject: {
      objectRefId: '40000000-0000-4000-8000-000000000001',
      objectType: 'initiative',
      objectId: 'initiative-1',
    },
    primaryScope: {
      objectRefId: '40000000-0000-4000-8000-000000000001',
      objectType: 'initiative',
      objectId: 'initiative-1',
    },
    unitType: 'observation',
    labelKey: 'initiative.proposed_target_date',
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
    ...overrides,
  }
}

function head(): AtomicUnitHeadRecord {
  const stored = unit()
  return {
    key: {
      tenantId,
      workspaceKey: TENANT_WORKSPACE_KEY,
      subject: stored.subject,
      primaryScope: stored.primaryScope,
      labelKey: stored.labelKey,
      labelMajorVersion: 1,
      cardinalityKey: 'singleton',
      headKeyHash: headHash,
    },
    currentUnitId: unitId,
    currentAssessmentId: '60000000-0000-4000-8000-000000000001',
    exposureState: 'active',
    headVersion: 4,
    winningOperationId: '70000000-0000-4000-8000-000000000001',
    updatedAt: now,
  }
}

function policyFence(
  overrides: Partial<AtomicUnitGovernedPolicyFence> = {}
): AtomicUnitGovernedPolicyFence {
  return {
    revision: 'policy-revision-7',
    policyVersion: 7,
    deleted: false,
    noAiUsage: false,
    ...overrides,
  }
}

function harness(
  input: {
    storedUnit?: AtomicUnitRecord
    policy?: AtomicUnitGovernedUpdatePolicyPort
  } = {}
) {
  let storedHead = head()
  let assessments: AtomicUnitAssessmentRecord[] = []
  let transitions: AtomicUnitTransitionRecord[] = []
  const storedUnit = input.storedUnit ?? unit()
  const adapter: AtomicUnitPersistenceAdapter = {
    transaction: async (work) => {
      let localHead = { ...storedHead }
      const localAssessments = [...assessments]
      const localTransitions = [...transitions]
      const transaction = {
        getUnit: vi
          .fn()
          .mockImplementation(async (id) => (id === storedUnit.id ? storedUnit : undefined)),
        getAssessmentByOperation: vi
          .fn()
          .mockImplementation(async (operationId) =>
            localAssessments.find((assessment) => assessment.operationId === operationId)
          ),
        appendAssessment: vi.fn().mockImplementation(async (assessment) => {
          if (localAssessments.some((row) => row.operationId === assessment.operationId)) {
            return 'exists'
          }
          localAssessments.push(assessment)
          return 'inserted'
        }),
        appendTransition: vi.fn().mockImplementation(async (transition) => {
          if (localTransitions.some((row) => row.operationId === transition.operationId)) {
            return 'exists'
          }
          localTransitions.push(transition)
          return 'inserted'
        }),
        nextTransitionSequence: vi.fn().mockImplementation(async () => localTransitions.length + 1),
        listHeadsForUnit: vi
          .fn()
          .mockImplementation(async (id) =>
            id === storedUnit.id && localHead.currentUnitId === id ? [localHead] : []
          ),
        compareAndSetHead: vi.fn().mockImplementation(async ({ expectedVersion, next, key }) => {
          if (localHead.headVersion !== expectedVersion) return undefined
          localHead = { key, headVersion: expectedVersion + 1, ...next }
          return localHead
        }),
      } as unknown as AtomicUnitTransaction
      const result = await work(transaction)
      storedHead = localHead
      assessments = localAssessments
      transitions = localTransitions
      return result
    },
    readCurrentContext: vi.fn(),
    listDependentUnitIds: vi.fn(),
    readSourcePolicy: vi.fn(),
  }
  const policy = input.policy ?? {
    readForCommit: vi.fn().mockResolvedValue(policyFence()),
  }
  const evaluator: AtomicUnitGovernedUpdateEvaluator = {
    assess: vi.fn().mockResolvedValue({
      supportState: 'not_supported',
      confirmationState: 'user_rejected',
      authorityClass: 'user_confirmed',
      confidenceKind: 'deterministic',
      limitations: [],
      sourceSetHash: hash('3'),
      evidenceSetHash: hash('4'),
      authorityPolicyVersion: 'authority-v1',
      labelPolicyVersion: 'label-v1',
      assessorKind: 'governed_user_action',
      assessorVersion: 'v1',
    }),
  }
  const correctionIds = new Map<string, string>()
  const corrections = {
    createUserCorrection: vi.fn().mockImplementation(async ({ operationId }) => {
      const candidateId = correctionIds.get(operationId) ?? `correction-${correctionIds.size + 1}`
      correctionIds.set(operationId, candidateId)
      return { candidateId }
    }),
  }
  const proposalIds = new Map<string, string>()
  const canonicalUpdates = {
    propose: vi.fn().mockImplementation(async ({ operationId }) => {
      const proposalId = proposalIds.get(operationId) ?? `proposal-${proposalIds.size + 1}`
      proposalIds.set(operationId, proposalId)
      return { proposalId, status: 'pending_confirmation' as const }
    }),
  }
  const decision: AtomicUnitAu7Decision = {
    schema: ATOMIC_UNIT_AU7_DECISION_SCHEMA,
    scope: scope(),
    stage: 'canary',
    enabled: true,
    decisionId: '80000000-0000-4000-8000-000000000001',
    decisionRevision: 'decision-v1',
    evidenceHash: hash('5'),
    allowedOperations: ['governed_update'],
    decidedBy: 'operator',
  }
  const service = new AtomicUnitGovernedUpdateService(
    { resolve: vi.fn().mockResolvedValue(decision) },
    new AtomicUnitStore(adapter),
    policy,
    evaluator,
    corrections,
    canonicalUpdates,
    () => now
  )
  return {
    service,
    policy,
    evaluator,
    corrections,
    canonicalUpdates,
    assessments: () => assessments,
    transitions: () => transitions,
    head: () => storedHead,
  }
}

function baseInput() {
  return {
    scope: scope(),
    tenantId,
    workspaceKey: TENANT_WORKSPACE_KEY,
    unitId,
    actor: { objectRefId: actorId, objectType: 'user' as const, objectId: 'user-1' },
    requestId: 'request-1',
    reasonCode: 'USER_CORRECTION',
    expectedPolicyRevision: 'policy-revision-7',
    expectedHeadVersions: { [headHash]: 4 },
  }
}

describe('AtomicUnitGovernedUpdateService', () => {
  it('appends correction assessment/transitions, blocks exposure, and only proposes canonical change', async () => {
    const test = harness()
    const input = {
      ...baseInput(),
      action: 'correct' as const,
      correctionProposal: { label: 'initiative.proposed_target_date', value: '2026-09-05' },
      canonicalUpdateCommand: { intent: 'initiative.update_target_date' },
    }

    const first = await test.service.apply(input)
    const retry = await test.service.apply(input)

    expect(first).toMatchObject({
      nextState: 'superseded',
      exposureState: 'inactive',
      correctionCandidateId: 'correction-1',
      canonicalUpdateProposal: { proposalId: 'proposal-1', status: 'pending_confirmation' },
      exactRetry: false,
    })
    expect(retry).toMatchObject({
      correctionCandidateId: 'correction-1',
      canonicalUpdateProposal: { proposalId: 'proposal-1' },
      exactRetry: true,
    })
    expect(test.assessments()).toHaveLength(1)
    expect(test.transitions()).toHaveLength(2)
    expect(test.head()).toMatchObject({ exposureState: 'inactive', headVersion: 5 })
    expect(test.head().currentUnitId).toBeUndefined()
    expect(test.canonicalUpdates.propose).toHaveBeenCalledWith(
      expect.objectContaining({ correctionCandidateId: 'correction-1' })
    )
  })

  it('rejects stale head decisions and rolls back partial immutable history', async () => {
    const test = harness()

    await expect(
      test.service.apply({
        ...baseInput(),
        action: 'retract',
        reasonCode: 'USER_RETRACTION',
        expectedHeadVersions: { [headHash]: 3 },
      })
    ).rejects.toMatchObject({ code: 'ATOMIC_UNIT_FENCE_LOST' })
    expect(test.assessments()).toHaveLength(0)
    expect(test.transitions()).toHaveLength(0)
    expect(test.head().exposureState).toBe('active')
  })

  it('rejects a policy change during commit and leaves no partial transition', async () => {
    const policy: AtomicUnitGovernedUpdatePolicyPort = {
      readForCommit: vi
        .fn()
        .mockResolvedValueOnce(policyFence())
        .mockResolvedValueOnce(policyFence({ revision: 'policy-revision-8', policyVersion: 8 })),
    }
    const test = harness({ policy })

    await expect(
      test.service.apply({
        ...baseInput(),
        action: 'retract',
        reasonCode: 'USER_RETRACTION',
      })
    ).rejects.toMatchObject({ code: 'ATOMIC_UNIT_FENCE_LOST' })
    expect(test.assessments()).toHaveLength(0)
    expect(test.transitions()).toHaveLength(0)
    expect(test.head().exposureState).toBe('active')
  })

  it('enforces tenant isolation before any assessment or head change', async () => {
    const test = harness({ storedUnit: unit({ tenantId: 'other-tenant' }) })

    await expect(
      test.service.apply({
        ...baseInput(),
        action: 'forget',
        reasonCode: 'USER_FORGET',
      })
    ).rejects.toThrow('tenant scope')
    expect(test.assessments()).toHaveLength(0)
    expect(test.head().exposureState).toBe('active')
  })

  it('synchronously hides forgotten no_ai_usage lineage and keeps tombstone-only audit', async () => {
    const test = harness({
      policy: { readForCommit: vi.fn().mockResolvedValue(policyFence({ noAiUsage: true })) },
    })

    const result = await test.service.apply({
      ...baseInput(),
      action: 'forget',
      reasonCode: 'USER_FORGET',
    })

    expect(result).toMatchObject({
      exposureState: 'hidden',
      auditContentPolicy: 'tombstone_only',
      correctionCandidateId: null,
    })
    expect(test.head().exposureState).toBe('hidden')
    expect(test.assessments()[0]?.limitations).toContain('NO_AI_USAGE')
  })

  it('synchronously invalidates stale reads without creating a canonical business write', async () => {
    const test = harness()

    const result = await test.service.apply({
      ...baseInput(),
      action: 'invalidate',
      reasonCode: 'USER_INVALIDATION',
    })

    expect(result).toMatchObject({
      action: 'invalidate',
      nextState: 'invalidated',
      exposureState: 'inactive',
      canonicalUpdateProposal: null,
    })
    expect(test.head()).toMatchObject({ exposureState: 'inactive', headVersion: 5 })
    expect(test.canonicalUpdates.propose).not.toHaveBeenCalled()
  })

  it('blocks replacement creation when deletion races a user correction', async () => {
    const test = harness({
      policy: { readForCommit: vi.fn().mockResolvedValue(policyFence({ deleted: true })) },
    })

    const result = await test.service.apply({
      ...baseInput(),
      action: 'correct',
      correctionProposal: { value: 'replacement must not persist' },
    })

    expect(result).toMatchObject({
      replacementBlockedByPolicy: true,
      correctionCandidateId: null,
      exposureState: 'inactive',
    })
    expect(test.corrections.createUserCorrection).not.toHaveBeenCalled()
    expect(test.assessments()[0]?.limitations).toContain('SOURCE_DELETED')
  })
})
