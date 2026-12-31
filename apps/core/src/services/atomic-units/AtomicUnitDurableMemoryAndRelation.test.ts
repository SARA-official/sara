import { describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'

import { loadSettingsInventorySources } from '../../../../../scripts/validation/settings-inventory/source-files'

import {
  ATOMIC_UNIT_AU7_DECISION_SCHEMA,
  DisabledAtomicUnitAu7GovernanceGate,
  type AtomicUnitAu7Decision,
  type AtomicUnitAu7GovernanceGate,
  type AtomicUnitAu7Scope,
} from './AtomicUnitAu7Governance'
import {
  AtomicUnitDurableMemoryLineageService,
  type AtomicUnitDurableMemoryLineageInput,
  type AtomicUnitDurableMemoryLineageRecord,
  type AtomicUnitDurableMemoryLineageStore,
} from './AtomicUnitDurableMemoryLineageService'
import {
  AtomicUnitRelationCandidateService,
  deriveRelationRolloutScope,
  MemoryFirewallAtomicUnitRelationCandidateStore,
  type AtomicUnitRelationIdentityMatch,
  type AtomicUnitRelationCandidatePort,
  type AtomicUnitRelationObjectMetadata,
  type AtomicUnitRelationshipRow,
} from './AtomicUnitRelationCandidateService'

const now = new Date('2026-07-13T12:00:00.000Z')
const tenantId = '10000000-0000-4000-8000-000000000001'
const hash = (character: string) => character.repeat(64)

function scope(overrides: Partial<AtomicUnitAu7Scope> = {}): AtomicUnitAu7Scope {
  return {
    tenantId,
    consumerId: 'memory-firewall',
    objectFamily: 'user-memory',
    profileId: 'reviewed-memory-v1',
    labelKey: 'user.scheduling_preference',
    sourceClass: 'user_confirmed',
    capabilityId: 'atomic-units.memory-firewall',
    capabilityVersion: '1.0.0',
    ...overrides,
  }
}

function gate(
  targetScope = scope(),
  allowedOperations: AtomicUnitAu7Decision['allowedOperations'] = [
    'durable_memory',
    'relation_candidate',
  ],
  stage: AtomicUnitAu7Decision['stage'] = 'shadow'
): AtomicUnitAu7GovernanceGate {
  return {
    resolve: vi.fn().mockResolvedValue({
      schema: ATOMIC_UNIT_AU7_DECISION_SCHEMA,
      scope: targetScope,
      stage,
      enabled: true,
      decisionId: '20000000-0000-4000-8000-000000000001',
      decisionRevision: 'decision-v1',
      evidenceHash: hash('a'),
      allowedOperations,
      decidedBy: 'operator',
    } satisfies AtomicUnitAu7Decision),
  }
}

function lineageInput(): AtomicUnitDurableMemoryLineageInput {
  const address = {
    tenantId,
    objectRefId: '30000000-0000-4000-8000-000000000001',
    sourceVersion: 'v7',
    sourceHash: hash('b'),
    addressHash: hash('c'),
    policyVersion: 7,
    deleted: false,
    noAiUsage: false,
  }
  return {
    scope: scope(),
    tenantId,
    preparedMemoryCandidateId: '40000000-0000-4000-8000-000000000001',
    legacyKnowledgeRecordId: '50000000-0000-4000-8000-000000000001',
    atomicCandidate: {
      id: '60000000-0000-4000-8000-000000000001',
      createdAt: now,
      producerIdempotencyKey: 'reviewed-memory-1',
      semanticFingerprint: hash('d'),
      sourceSetHash: hash('e'),
      evidenceSetHash: hash('f'),
      sources: [address],
      evidence: [{ ...address, addressHash: hash('1') }],
    },
    reviewPolicy: {
      policyId: 'memory-firewall',
      policyVersion: 'memory-firewall@1',
      required: true,
      outcome: 'accepted',
      reviewedBy: '70000000-0000-4000-8000-000000000001',
      reviewedAt: now,
    },
    reviewEvents: [
      {
        id: 'review-proposed',
        tenantId,
        candidateId: '40000000-0000-4000-8000-000000000001',
        action: 'proposed',
        actorUserId: null,
        occurredAt: new Date(now.getTime() - 1_000),
      },
      {
        id: 'review-accepted',
        tenantId,
        candidateId: '40000000-0000-4000-8000-000000000001',
        action: 'accepted',
        actorUserId: '70000000-0000-4000-8000-000000000001',
        occurredAt: now,
      },
      {
        id: 'review-promoted',
        tenantId,
        candidateId: '40000000-0000-4000-8000-000000000001',
        action: 'promoted',
        actorUserId: '70000000-0000-4000-8000-000000000001',
        occurredAt: new Date(now.getTime() + 1_000),
      },
    ],
    materialization: {
      operationId: '80000000-0000-4000-8000-000000000001',
      unitId: '90000000-0000-4000-8000-000000000001',
      outcome: 'activated',
    },
    materializationRollout: {
      decisionId: '20000000-0000-4000-8000-000000000001',
      decisionRevision: 'decision-v1',
      evidenceHash: hash('a'),
      stage: 'shadow',
    },
    readRollout: null,
    readPrimary: 'legacy',
    recordedAt: new Date(now.getTime() + 2_000),
  }
}

function lineageStore() {
  const records = new Map<string, AtomicUnitDurableMemoryLineageRecord>()
  const store: AtomicUnitDurableMemoryLineageStore = {
    findByOperation: vi
      .fn()
      .mockImplementation(async (operationId) => records.get(operationId) ?? null),
    append: vi.fn().mockImplementation(async (record) => {
      if (records.has(record.operationId)) return 'exists'
      records.set(record.operationId, record)
      return 'inserted'
    }),
  }
  return { store, records }
}

describe('AtomicUnitDurableMemoryLineageService', () => {
  it('is default-off and performs no durable append without an exact decision', async () => {
    const persistence = lineageStore()
    const service = new AtomicUnitDurableMemoryLineageService(
      new DisabledAtomicUnitAu7GovernanceGate(),
      persistence.store
    )

    await expect(service.record(lineageInput())).rejects.toMatchObject({ code: 'AU7_DEFAULT_OFF' })
    expect(persistence.store.append).not.toHaveBeenCalled()
  })

  it('preserves exact candidate, evidence, review, audit, rollout, and materialization lineage', async () => {
    const persistence = lineageStore()
    const service = new AtomicUnitDurableMemoryLineageService(gate(), persistence.store)

    const first = await service.record(lineageInput())
    const retry = await service.record(lineageInput())

    expect(first.lineageHash).toMatch(/^[a-f0-9]{64}$/)
    expect(first.reviewEvents.map((event) => event.action)).toEqual([
      'proposed',
      'accepted',
      'promoted',
    ])
    expect(first.atomicCandidate.evidence[0]?.addressHash).toBe(hash('1'))
    expect(first.governanceDecision.decisionRevision).toBe('decision-v1')
    expect(retry).toEqual(first)
    expect(persistence.records.size).toBe(1)
  })

  it('fails closed on stale rollout, cross-tenant, deletion, and no_ai_usage lineage', async () => {
    const persistence = lineageStore()
    const service = new AtomicUnitDurableMemoryLineageService(gate(), persistence.store)
    const staleBase = lineageInput()
    const stale = {
      ...staleBase,
      materializationRollout: { ...staleBase.materializationRollout, decisionRevision: 'stale' },
    }
    await expect(service.record(stale)).rejects.toThrow('rollout lineage changed')

    for (const change of [{ tenantId: 'other-tenant' }, { deleted: true }, { noAiUsage: true }]) {
      const blockedBase = lineageInput()
      const blocked = {
        ...blockedBase,
        atomicCandidate: {
          ...blockedBase.atomicCandidate,
          evidence: [{ ...blockedBase.atomicCandidate.evidence[0]!, ...change }],
        },
      }
      await expect(service.record(blocked)).rejects.toThrow('ineligible or cross-tenant')
    }
    expect(persistence.store.append).not.toHaveBeenCalled()
  })

  it('rejects conflicting retry lineage instead of rewriting audit history', async () => {
    const persistence = lineageStore()
    const service = new AtomicUnitDurableMemoryLineageService(gate(), persistence.store)
    const first = await service.record(lineageInput())
    persistence.records.set(first.operationId, { ...first, lineageHash: hash('9') })

    await expect(service.record(lineageInput())).rejects.toThrow('idempotency conflict')
  })
})

function identityMatch(id: string, score = 0.9): AtomicUnitRelationIdentityMatch {
  return {
    object_ref_id: id,
    object_type: 'contact',
    object_id: id,
    tier: 'structured_match',
    score,
    deterministic_key: null,
    evidence_refs: [`object_ref:${id}`],
    conflict_flags: [],
  }
}

function objectMetadata(
  objectRefId: string,
  objectType = 'contact'
): AtomicUnitRelationObjectMetadata {
  return {
    objectRefId,
    tenantId,
    objectType,
    objectId: objectRefId,
    sourceKind: 'user_created',
    sourceVersion: '1',
    sourceHash: hash('3'),
    deleted: false,
    noAiUsage: false,
  }
}

function relationScope(targetType = 'contact'): AtomicUnitAu7Scope {
  return deriveRelationRolloutScope(
    { tenantId, relationType: 'responsible_for' },
    objectMetadata('source-ref'),
    objectMetadata('target-a', targetType)
  )
}

function relationHarness(
  matches: AtomicUnitRelationIdentityMatch[],
  ambiguous: boolean,
  options: {
    targetMetadata?: AtomicUnitRelationObjectMetadata | null
    enabledScope?: AtomicUnitAu7Scope
  } = {}
) {
  const proposeIdentityCandidate = vi.fn().mockResolvedValue({
    candidate: { id: 'resolved-candidate', tenant_id: tenantId },
    auditId: 'relation-audit-1',
    decision: { disposition: 'review', reason: 'policy_review' },
  })
  const proposeUnresolvedIdentityCandidate = vi.fn().mockResolvedValue({
    candidate: { id: 'abstained-candidate', tenant_id: tenantId },
    auditId: null,
    decision: { disposition: 'review', reason: 'identity_abstained' },
  })
  const metadata = {
    resolve: vi.fn(async ({ objectRefId }: { objectRefId: string }) => {
      if (objectRefId === 'source-ref') return objectMetadata('source-ref')
      if (objectRefId === 'target-a') {
        return options.targetMetadata === undefined
          ? objectMetadata('target-a', matches[0]?.object_type ?? 'contact')
          : options.targetMetadata
      }
      if (objectRefId === 'target-b') return objectMetadata('target-b')
      return null
    }),
  }
  const governance = gate(options.enabledScope ?? relationScope(), ['relation_candidate'])
  return {
    service: new AtomicUnitRelationCandidateService(
      governance,
      { resolve: vi.fn().mockResolvedValue({ matches, ambiguous, coverage: {} }) },
      metadata,
      {
        proposeIdentityCandidate,
        proposeUnresolvedIdentityCandidate,
      } as AtomicUnitRelationCandidatePort
    ),
    governance,
    metadata,
    proposeIdentityCandidate,
    proposeUnresolvedIdentityCandidate,
  }
}

function relationInput() {
  return {
    tenantId,
    producer: 'model' as const,
    sourceObjectRefId: 'source-ref',
    relationType: 'responsible_for',
    relationLabel: 'Responsible for',
    target: { objectType: 'contact', contextualCandidateRefs: ['target-a', 'target-b'] },
    evidenceRefs: ['object_ref:evidence'],
    evidenceFences: [
      {
        tenantId,
        objectRefId: 'evidence',
        sourceVersion: 'v1',
        sourceHash: hash('2'),
        policyVersion: 1,
        deleted: false,
        noAiUsage: false,
      },
    ],
  }
}

describe('AtomicUnitRelationCandidateService', () => {
  it('does not resolve identity or persist a candidate while the exact scope is disabled', async () => {
    const identity = {
      resolve: vi
        .fn()
        .mockResolvedValue({ matches: [identityMatch('target-a')], ambiguous: false }),
    }
    const metadata = { resolve: vi.fn(async ({ objectRefId }) => objectMetadata(objectRefId)) }
    const candidates = {
      proposeIdentityCandidate: vi.fn(),
      proposeUnresolvedIdentityCandidate: vi.fn(),
    }
    const service = new AtomicUnitRelationCandidateService(
      new DisabledAtomicUnitAu7GovernanceGate(),
      identity,
      metadata,
      candidates
    )

    await expect(service.propose(relationInput())).rejects.toMatchObject({
      code: 'AU7_DEFAULT_OFF',
    })
    expect(identity.resolve).toHaveBeenCalledOnce()
    expect(candidates.proposeIdentityCandidate).not.toHaveBeenCalled()
  })

  it('abstains on ambiguous identity rather than selecting a false merge', async () => {
    const test = relationHarness(
      [identityMatch('target-a', 0.91), identityMatch('target-b', 0.9)],
      true
    )

    const result = await test.service.propose(relationInput())

    expect(result).toMatchObject({
      status: 'abstained_candidate',
      resolvedTargetObjectRefId: null,
      canonicalRelationshipCreated: false,
    })
    expect(test.proposeIdentityCandidate).not.toHaveBeenCalled()
    expect(test.proposeUnresolvedIdentityCandidate).not.toHaveBeenCalled()
  })

  it('fails closed when a forged contact rollout cell resolves to an initiative target', async () => {
    const resolvedInitiative = {
      ...identityMatch('target-a'),
      object_type: 'initiative',
    }
    const test = relationHarness([resolvedInitiative], false, {
      targetMetadata: objectMetadata('target-a', 'initiative'),
      enabledScope: relationScope('contact'),
    })

    await expect(test.service.propose(relationInput())).rejects.toThrow()
    expect(test.proposeIdentityCandidate).not.toHaveBeenCalled()
    expect(test.proposeUnresolvedIdentityCandidate).not.toHaveBeenCalled()
  })

  it('abstains without persistence when the target is unknown', async () => {
    const test = relationHarness([], false)

    const result = await test.service.propose(relationInput())

    expect(result).toMatchObject({
      status: 'abstained_candidate',
      candidateId: null,
      resolvedTargetObjectRefId: null,
    })
    expect(test.proposeIdentityCandidate).not.toHaveBeenCalled()
    expect(test.proposeUnresolvedIdentityCandidate).not.toHaveBeenCalled()
  })

  it('forces even a resolved model assertion into a review-only relation candidate', async () => {
    const test = relationHarness([identityMatch('target-a')], false)

    const result = await test.service.propose(relationInput())

    expect(result.canonicalRelationshipCreated).toBe(false)
    expect(test.proposeIdentityCandidate).toHaveBeenCalledWith(
      expect.objectContaining({
        resolutionTier: 'contextual_link',
        deterministicKey: null,
        conflictFlags: ['model_relation_requires_policy_review'],
        sourceObjectType: 'contact',
        targetObjectType: 'contact',
        rolloutScope: relationScope(),
        governanceDecision: expect.objectContaining({ decisionRevision: 'decision-v1' }),
        candidatePayloadHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
    )
    expect(test.governance.resolve).toHaveBeenCalledWith(relationScope())
  })

  it('keeps direct canonical relationship writers within the three domain owners', async () => {
    const repositoryRoot = resolve(process.cwd(), '../..')
    const sources = await loadSettingsInventorySources({
      repositoryRoot,
      roots: ['apps/core/src'],
      extensions: /\.(?:ts|tsx|js)$/u,
    })
    const testPath = /(?:\.test|\.spec)\.(?:ts|tsx|js)$/u
    const testDirectory = /(?:^|\/)(?:__tests__|tests)(?:\/|$)/u
    const kyselyWriter =
      /\.(?:insertInto|updateTable|deleteFrom)\s*\(\s*['"`]object_relationship['"`]\s*\)/u
    const rawSqlWriter =
      /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:public\.)?object_relationship\b/iu

    const writerFiles = sources
      .filter(({ file }) => !testPath.test(file) && !testDirectory.test(file))
      .filter(({ text }) => kyselyWriter.test(text) || rawSqlWriter.test(text))
      .map(({ file }) => file)
      .sort()

    expect(writerFiles).toEqual([
      'database/archive/core-ts-chain-2026-05/migrations/20260710_memory_firewall_source_invalidation_v1.ts',
      'apps/core/src/services/EntityValueService.ts',
      'apps/core/src/services/memory/MemoryFirewallService.ts',
    ])
  }, 120_000)

  it('rejects deleted, no_ai_usage, and cross-tenant evidence before candidate persistence', async () => {
    for (const change of [{ deleted: true }, { noAiUsage: true }, { tenantId: 'other-tenant' }]) {
      const test = relationHarness([identityMatch('target-a')], false)
      const input = relationInput()
      input.evidenceFences = [{ ...input.evidenceFences[0]!, ...change }]
      await expect(test.service.propose(input)).rejects.toThrow('deleted, no-AI, stale')
      expect(test.proposeIdentityCandidate).not.toHaveBeenCalled()
    }
  })

  it('persists through Memory Firewall policy with an unpromotable AU7 candidate fence', async () => {
    const policy = {
      proposeIdentityCandidate: vi.fn(async () => ({
        candidate: { id: 'firewall-candidate', tenant_id: tenantId },
        decision: { disposition: 'review', reason: 'conflicting_identity_signals' },
      })),
      proposeUnresolvedIdentityCandidate: vi.fn(),
    }
    const audit = {
      recordIdentityCandidate: vi.fn(async () => ({ auditId: 'au7-audit' })),
    }
    const store = new MemoryFirewallAtomicUnitRelationCandidateStore(policy, audit)

    const result = await store.proposeIdentityCandidate({
      operationId: '20000000-0000-4000-8000-000000000001',
      tenantId,
      producer: 'model',
      sourceObjectRefId: '30000000-0000-4000-8000-000000000001',
      sourceObjectType: 'contact',
      targetObjectRefId: '40000000-0000-4000-8000-000000000001',
      targetObjectType: 'initiative',
      relationType: 'responsible_for',
      relationLabel: 'Responsible for',
      resolutionTier: 'contextual_link',
      evidenceRefs: ['object_ref:50000000-0000-4000-8000-000000000001'],
      evidenceFences: relationInput().evidenceFences,
      confidenceScore: 0.9,
      deterministicKey: null,
      candidateSource: 'sara_inferred',
      conflictFlags: ['model_relation_requires_policy_review'],
      reasoningSummary: null,
      evidenceMetadata: { au7_candidate_only: true },
      rolloutScope: relationScope('initiative'),
      governanceDecision: {
        schema: ATOMIC_UNIT_AU7_DECISION_SCHEMA,
        scope: relationScope('initiative'),
        stage: 'shadow',
        enabled: true,
        decisionId: '20000000-0000-4000-8000-000000000001',
        decisionRevision: 'decision-v1',
        evidenceHash: hash('a'),
        allowedOperations: ['relation_candidate'],
        decidedBy: 'operator',
      },
      candidatePayloadHash: hash('4'),
    })

    expect(result).toEqual({
      candidate: { id: 'firewall-candidate', tenant_id: tenantId },
      auditId: 'au7-audit',
      decision: { disposition: 'review', reason: 'conflicting_identity_signals' },
    })
    expect(policy.proposeIdentityCandidate).toHaveBeenCalledWith(
      expect.objectContaining({
        deterministicKey: null,
        conflictFlags: expect.arrayContaining(['au7_candidate_only']),
        evidenceMetadata: expect.objectContaining({
          canonical_relationship_created: false,
          au7_rollout_scope: relationScope('initiative'),
          au7_candidate_payload_hash: hash('4'),
        }),
      })
    )
    expect(audit.recordIdentityCandidate).toHaveBeenCalledWith(
      expect.objectContaining({ canonicalCandidateId: 'firewall-candidate' })
    )
  })
})

function relationshipUnit(
  overrides: Partial<AtomicUnitRelationshipRow> = {}
): AtomicUnitRelationshipRow {
  const value = {
    type: 'structured',
    schema_id: 'relationship.v1',
    fields: {
      target: { tenant_id: tenantId, object_type: 'contact', object_id: 'target-a' },
      relation_type: 'responsible_for',
    },
  }
  return {
    id: '80000000-0000-4000-8000-000000000001',
    tenantId,
    subjectObjectRefId: 'source-ref',
    labelKey: 'contact.responsible_for',
    labelSchemaVersion: 1,
    valueType: 'structured',
    valueObjectRefId: null,
    valueJson: value,
    payloadRow: { value_json: value, qualifiers_json: {} },
    workspaceKey: '00000000-0000-0000-0000-000000000000',
    schemaVersion: 1,
    qualifierSchemaVersion: 1,
    sensitivity: 'internal',
    meaningHash: hash('4'),
    headVersion: '3',
    evidence: [
      {
        kind: 'derivation',
        id: '90000000-0000-4000-8000-000000000001',
        objectRefId: 'source-ref',
        sourceVersion: '1',
        sourceHash: hash('3'),
        policyVersion: 1,
        noAiUsage: false,
      },
    ],
    ...overrides,
  }
}

function relationshipProducerHarness(
  rows: AtomicUnitRelationshipRow[],
  governance = gate(relationScope(), ['relation_candidate'])
) {
  const units = {
    listPage: vi.fn(async (_input: { afterUnitId?: string }) => ({
      rows,
      nextCursor: null as string | null,
    })),
    findExactRefId: vi.fn(async () => 'target-a'),
    isSourceAdmitted: vi.fn(async () => true),
    isCurrent: vi.fn(async () => true),
  }
  const identity = {
    resolve: vi.fn(
      async ({ contextualCandidateRefs }: { contextualCandidateRefs?: readonly string[] }) => ({
        matches: [
          {
            ...identityMatch(contextualCandidateRefs?.[0] ?? 'missing'),
            tier: 'contextual_link' as const,
            conflict_flags: ['contextual_match_requires_review'],
          },
        ],
        ambiguous: false,
      })
    ),
  }
  const metadata = {
    resolve: vi.fn(async ({ objectRefId }: { objectRefId: string }) => objectMetadata(objectRefId)),
  }
  const proposeIdentityCandidate = vi.fn(async (input: { operationId: string }) => ({
    candidate: { id: input.operationId, tenant_id: tenantId },
    auditId: 'audit-1',
    decision: { disposition: 'review', reason: 'policy_review' },
  }))
  const service = new AtomicUnitRelationCandidateService(
    governance,
    identity,
    metadata,
    { proposeIdentityCandidate, proposeUnresolvedIdentityCandidate: vi.fn() },
    units
  )
  return { service, units, identity, metadata, proposeIdentityCandidate }
}

describe('relationship Unit candidate producer', () => {
  it('resolves both persisted refs and proposes one review-only candidate with stable Unit provenance', async () => {
    const test = relationshipProducerHarness([relationshipUnit()])
    const first = await test.service.proposeFromRelationshipUnits({
      tenantId,
      scope: relationScope(),
      pageSize: 100,
    })
    const second = await test.service.proposeFromRelationshipUnits({
      tenantId,
      scope: relationScope(),
      pageSize: 100,
    })
    expect(first).toMatchObject({ scanned: 1, proposed: 1, complete: true, coverage: 'complete' })
    expect(second).toMatchObject({ scanned: 1, proposed: 1 })
    expect(test.identity.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        contextualCandidateRefs: ['source-ref'],
      })
    )
    expect(test.identity.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        contextualCandidateRefs: ['target-a'],
      })
    )
    const inputs = test.proposeIdentityCandidate.mock.calls.map(([input]) => input)
    expect(inputs[0]!.operationId).toBe(inputs[1]!.operationId)
    expect(inputs[0]).toMatchObject({
      tenantId,
      sourceObjectRefId: 'source-ref',
      targetObjectRefId: 'target-a',
      unitProvenance: { unitId: relationshipUnit().id, meaningHash: hash('4'), headVersion: '3' },
    })
    expect(first.proposed).toBe(1)
  })

  it('continues a bounded page from its cursor without claiming full-scope coverage', async () => {
    const firstUnit = relationshipUnit()
    const secondUnit = relationshipUnit({ id: '80000000-0000-4000-8000-000000000002' })
    const test = relationshipProducerHarness([])
    test.units.listPage.mockImplementation(async ({ afterUnitId }: { afterUnitId?: string }) =>
      afterUnitId
        ? { rows: [secondUnit], nextCursor: null }
        : { rows: [firstUnit], nextCursor: firstUnit.id }
    )
    const first = await test.service.proposeFromRelationshipUnits({
      tenantId,
      scope: relationScope(),
      pageSize: 1,
    })
    expect(first).toMatchObject({ proposed: 1, complete: false, coverage: 'complete' })
    expect(first.nextCursor).toEqual(expect.any(String))
    const second = await test.service.proposeFromRelationshipUnits({
      tenantId,
      scope: { ...relationScope(), sourceClass: ' user_created ' },
      cursor: first.nextCursor!,
      pageSize: 1,
    })
    expect(test.units.listPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ afterUnitId: firstUnit.id, scope: relationScope() })
    )
    expect(second).toMatchObject({
      proposed: 1,
      nextCursor: null,
      complete: false,
      coverage: 'unknown',
    })
    expect(test.proposeIdentityCandidate).toHaveBeenCalledTimes(2)
  })

  it('names ambiguous and unprovable targets without proposing or claiming coverage', async () => {
    const ambiguous = relationshipProducerHarness([relationshipUnit()])
    ambiguous.identity.resolve.mockImplementationOnce(async () => ({
      matches: [identityMatch('source-ref'), identityMatch('other-ref')].map((match) => ({
        ...match,
        tier: 'contextual_link' as const,
        conflict_flags: ['contextual_match_requires_review'],
      })),
      ambiguous: true,
    }))
    const result = await ambiguous.service.proposeFromRelationshipUnits({
      tenantId,
      scope: relationScope(),
      pageSize: 100,
    })
    expect(result.abstainedByReason).toEqual({ source_identity_ambiguous: 1 })
    expect(ambiguous.proposeIdentityCandidate).not.toHaveBeenCalled()

    const unprovable = relationshipProducerHarness([
      relationshipUnit({ valueType: 'string', valueJson: 'Alex' }),
    ])
    const unknown = await unprovable.service.proposeFromRelationshipUnits({
      tenantId,
      scope: relationScope(),
      pageSize: 100,
    })
    expect(unknown).toMatchObject({
      proposed: 0,
      complete: false,
      coverage: 'unknown',
      abstainedByReason: { target_descriptor_unavailable: 1 },
    })
    expect(unprovable.proposeIdentityCandidate).not.toHaveBeenCalled()
  })

  it('refuses before reading or writing when the operator decision is absent, and abstains on tenant or policy mismatch', async () => {
    const disabled = relationshipProducerHarness(
      [relationshipUnit()],
      new DisabledAtomicUnitAu7GovernanceGate()
    )
    await expect(
      disabled.service.proposeFromRelationshipUnits({
        tenantId,
        scope: relationScope(),
        pageSize: 100,
      })
    ).rejects.toMatchObject({ code: 'AU7_DEFAULT_OFF' })
    expect(disabled.units.listPage).not.toHaveBeenCalled()
    expect(disabled.proposeIdentityCandidate).not.toHaveBeenCalled()

    const mismatched = relationshipProducerHarness([relationshipUnit({ tenantId: 'other-tenant' })])
    const summary = await mismatched.service.proposeFromRelationshipUnits({
      tenantId,
      scope: relationScope(),
      pageSize: 100,
    })
    expect(summary.abstainedByReason).toEqual({ unit_tenant_mismatch: 1 })
    expect(mismatched.proposeIdentityCandidate).not.toHaveBeenCalled()

    const filtered = relationshipProducerHarness([relationshipUnit()])
    filtered.units.isSourceAdmitted.mockResolvedValue(false)
    const denied = await filtered.service.proposeFromRelationshipUnits({
      tenantId,
      scope: relationScope(),
      pageSize: 100,
    })
    expect(denied.abstainedByReason).toEqual({ source_policy_filtered: 1 })
    expect(filtered.proposeIdentityCandidate).not.toHaveBeenCalled()
  })
})
