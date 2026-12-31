import { describe, expect, it, vi } from 'vitest'
import {
  AtomicUnitConflictError,
  AtomicUnitStore,
  TENANT_WORKSPACE_KEY,
  canonicalJson,
  serializeHeadKey,
  type AtomicUnitAssessmentRecord,
  type AtomicUnitCandidateRecord,
  type AtomicUnitHeadKey,
  type AtomicUnitHeadRecord,
  type AtomicUnitMaterializationResult,
  type AtomicUnitPersistenceAdapter,
  type AtomicUnitRecord,
  type AtomicUnitSourceAddress,
  type AtomicUnitTransaction,
  type AtomicUnitTransitionRecord,
  type SourcePolicySnapshot,
} from './AtomicUnitStore'
import {
  AtomicUnitReconciler,
  type AtomicUnitAuthorityDecision,
  type AtomicUnitAuthorityResolverContract,
  type AtomicUnitReconcilerOptions,
  type AtomicUnitRegistryResolution,
} from './AtomicUnitReconciler'

const now = new Date('2026-07-12T12:00:00.000Z')
const ids = {
  tenant: '10000000-0000-4000-8000-000000000001',
  candidate: '10000000-0000-4000-8000-000000000002',
  subjectRef: '10000000-0000-4000-8000-000000000003',
  sourceRef: '10000000-0000-4000-8000-000000000004',
  evidenceRef: '10000000-0000-4000-8000-000000000005',
  terminalRef: '10000000-0000-4000-8000-000000000006',
  run: '10000000-0000-4000-8000-000000000007',
  turn: '10000000-0000-4000-8000-000000000008',
  currentUnit: '10000000-0000-4000-8000-000000000009',
  duplicateUnit: '10000000-0000-4000-8000-000000000010',
  currentAssessment: '10000000-0000-4000-8000-000000000011',
  contradiction: '10000000-0000-4000-8000-000000000012',
} as const
const hashes = {
  semantic: '11'.repeat(32),
  currentSemantic: '12'.repeat(32),
  meaning: '21'.repeat(32),
  currentMeaning: '22'.repeat(32),
  producer: '31'.repeat(32),
  source: '41'.repeat(32),
  evidence: '42'.repeat(32),
  sourceAddress: '51'.repeat(32),
  evidenceAddress: '52'.repeat(32),
  head: '61'.repeat(32),
  projection: '62'.repeat(32),
  outcome: '71'.repeat(32),
  outbox: '72'.repeat(32),
} as const

function candidate(): AtomicUnitCandidateRecord {
  return {
    id: ids.candidate,
    tenantId: ids.tenant,
    workspaceKey: TENANT_WORKSPACE_KEY,
    schemaVersion: 1,
    status: 'pending',
    statusVersion: 0,
    producerIdempotencyKey: hashes.producer,
    semanticFingerprint: hashes.semantic,
    canonicalMeaningHash: hashes.meaning,
    subject: {
      objectRefId: ids.subjectRef,
      objectType: 'initiative',
      objectId: 'initiative-1',
    },
    primaryScope: {
      objectRefId: ids.subjectRef,
      objectType: 'initiative',
      objectId: 'initiative-1',
    },
    unitType: 'observation',
    labelKey: 'initiative.observed_target_date',
    labelSchemaVersion: 1,
    valueType: 'date',
    value: '2026-08-01',
    qualifierSchemaVersion: 1,
    qualifiers: {},
    extractorKind: 'deterministic',
    extractorVersion: 'extractor-v1',
    originRunId: ids.run,
    originTurnId: ids.turn,
    terminalArtifact: {
      objectRefId: ids.terminalRef,
      objectType: 'tool_artifact',
      objectId: 'artifact-1',
    },
    supportProposal: 'supported',
    persistenceIntent: 'object_scoped',
    proposalReasonCode: 'prepared_observation',
    limitations: {},
    sensitivity: 'internal',
    inheritedPolicy: { visibility: 'tenant' },
    trustTier: 'tenant_internal',
    sourceSetHash: hashes.source,
    evidenceSetHash: hashes.evidence,
    fingerprintContractVersion: 1,
    sources: [
      {
        object: {
          objectRefId: ids.sourceRef,
          objectType: 'email_message',
          objectId: 'message-1',
        },
        sourceVersion: 'v1',
        sourceHash: hashes.source,
        addressHash: hashes.sourceAddress,
        role: 'origin',
        policyVersion: 4,
        sensitivity: 'internal',
        observedAt: new Date('2026-07-12T11:58:00.000Z'),
        policySnapshot: { visible: true, no_ai_usage: false },
      },
    ],
    evidence: [
      {
        object: {
          objectRefId: ids.evidenceRef,
          objectType: 'email_message',
          objectId: 'message-2',
        },
        sourceVersion: 'v3',
        sourceHash: hashes.evidence,
        addressHash: hashes.evidenceAddress,
        role: 'supporting',
        policyVersion: 6,
        sensitivity: 'internal',
        observedAt: new Date('2026-07-12T11:59:00.000Z'),
        policySnapshot: { visible: true, no_ai_usage: false },
        locatorType: 'structured_field',
        locator: { fieldPath: 'sent_at' },
        visibilityScope: 'tenant',
        trustTier: 'tenant_internal',
      },
    ],
    originFence: {
      originRunId: ids.run,
      terminalArtifactId: ids.terminalRef,
      terminalSequence: 2,
      cancellationVersion: 0,
      ownershipEpoch: 3,
    },
    expiresAt: new Date('2026-07-19T12:00:00.000Z'),
    sealedAt: now,
    createdAt: now,
  }
}

function unit(id: AtomicUnitRecord['id'] = ids.currentUnit): AtomicUnitRecord {
  const input = candidate()
  const duplicate = id === ids.duplicateUnit
  return {
    id,
    tenantId: input.tenantId,
    workspaceKey: input.workspaceKey,
    schemaVersion: input.schemaVersion,
    semanticFingerprint: duplicate ? input.semanticFingerprint : hashes.currentSemantic,
    canonicalMeaningHash: duplicate ? input.canonicalMeaningHash : hashes.currentMeaning,
    subject: input.subject,
    primaryScope: input.primaryScope,
    unitType: input.unitType,
    labelKey: input.labelKey,
    labelSchemaVersion: input.labelSchemaVersion,
    valueType: input.valueType,
    value: duplicate ? input.value : '2026-07-20',
    qualifierSchemaVersion: input.qualifierSchemaVersion,
    qualifiers: {},
    fingerprintContractVersion: input.fingerprintContractVersion,
    originKind: input.extractorKind,
    originRef: input.id,
    creationOperationId: `10000000-0000-5000-a000-${duplicate ? '000000000021' : '000000000020'}`,
    sensitivity: 'internal',
    retentionClass: 'object_project',
    observedAt: input.sources[0].observedAt,
    createdAt: now,
  }
}

function head(
  currentUnitId: AtomicUnitHeadRecord['currentUnitId'] = ids.currentUnit
): AtomicUnitHeadRecord {
  return {
    key: headKey(),
    currentUnitId,
    currentAssessmentId: ids.currentAssessment,
    exposureState: 'active',
    headVersion: 2,
    winningOperationId: '10000000-0000-5000-a000-000000000030',
    updatedAt: now,
  }
}

function headKey(): AtomicUnitHeadKey {
  const input = candidate()
  return {
    tenantId: input.tenantId,
    workspaceKey: input.workspaceKey,
    subject: input.subject,
    primaryScope: input.primaryScope,
    labelKey: input.labelKey,
    labelMajorVersion: 1,
    cardinalityKey: 'singleton',
    headKeyHash: hashes.head,
  }
}

function registry(
  override: Partial<AtomicUnitRegistryResolution> = {}
): AtomicUnitRegistryResolution {
  return {
    labelMajorVersion: 1,
    cardinality: 'single_current',
    cardinalityKey: 'singleton',
    targetHeadKeyHash: hashes.head,
    projectionDependencyKeyHashes: [hashes.projection],
    authorityPolicyVersion: 'authority-v1',
    labelPolicyVersion: 'label-v1',
    retentionClass: 'object_project',
    sensitivity: 'normal',
    ...override,
  }
}

const activateDecision: AtomicUnitAuthorityDecision = {
  activation: 'activate',
  headAction: 'select',
  strictWinner: true,
  reasonCodes: ['AUTHORITY_SELECTED'],
  authorityClass: 'source_explicit',
  supportState: 'supported',
  confirmationState: 'unreviewed',
  confidenceKind: 'deterministic',
  limitations: [],
}

function policyFor(source: AtomicUnitSourceAddress): SourcePolicySnapshot {
  return {
    exists: true,
    visible: true,
    noAiUsage: false,
    deleted: false,
    sourceVersion: source.sourceVersion,
    sourceHash: source.sourceHash,
    policyVersion: source.policyVersion,
  }
}

class MemoryTransaction implements AtomicUnitTransaction {
  candidate = candidate()
  units = new Map<string, AtomicUnitRecord>()
  heads = new Map<string, AtomicUnitHeadRecord>()
  materializations = new Map<string, AtomicUnitMaterializationResult>()
  assessments: AtomicUnitAssessmentRecord[] = []
  transitions: AtomicUnitTransitionRecord[] = []
  derivationCount = 0
  evidenceCount = 0
  insertUnitCount = 0
  sourcePolicies = new Map<string, SourcePolicySnapshot>([
    [ids.sourceRef, policyFor(candidate().sources[0])],
    [ids.evidenceRef, policyFor(candidate().evidence[0])],
  ])
  originFence = candidate().originFence

  lockAndReadMaterializationAllowed: AtomicUnitTransaction['lockAndReadMaterializationAllowed'] =
    async () => {
      throw new Error(
        'Atomic Unit materialization rollout is not configured for this test adapter.'
      )
    }

  async getCandidate(candidateId: string) {
    return this.candidate.id === candidateId ? this.candidate : undefined
  }
  async getCandidateByProducerKey() {
    return this.candidate
  }
  async insertCandidate() {
    return 'exists' as const
  }
  async compareAndSetCandidateStatus(
    input: Parameters<AtomicUnitTransaction['compareAndSetCandidateStatus']>[0]
  ) {
    if (
      this.candidate.status !== input.expectedStatus ||
      this.candidate.statusVersion !== input.expectedVersion
    ) {
      return false
    }
    this.candidate = {
      ...this.candidate,
      status: input.nextStatus,
      statusVersion: input.expectedVersion + 1,
      materializationOperationId: input.operationId,
      decisionReason: input.reasonCode,
      decidedAt: input.decidedAt,
    }
    return true
  }
  async getMaterialization(operationId: string) {
    return this.materializations.get(operationId)
  }
  async recordMaterialization(result: AtomicUnitMaterializationResult) {
    if (this.materializations.has(result.operationId)) return 'exists' as const
    this.materializations.set(result.operationId, result)
    return 'inserted' as const
  }
  async getUnit(unitId: string) {
    return this.units.get(unitId)
  }
  async findEligibleUnitByFingerprint(input: { semanticFingerprint: string }) {
    return [...this.units.values()].find(
      (stored) => stored.semanticFingerprint === input.semanticFingerprint
    )
  }
  async insertUnit(stored: AtomicUnitRecord) {
    this.insertUnitCount += 1
    if (this.units.has(stored.id)) return 'exists' as const
    this.units.set(stored.id, stored)
    return 'inserted' as const
  }
  async appendDerivation() {
    this.derivationCount += 1
    return 'inserted' as const
  }
  async appendEvidence() {
    this.evidenceCount += 1
    return 'inserted' as const
  }
  async appendAssessment(assessment: AtomicUnitAssessmentRecord) {
    if (this.assessments.some((stored) => stored.operationId === assessment.operationId)) {
      return 'exists' as const
    }
    this.assessments.push(assessment)
    return 'inserted' as const
  }
  async getAssessmentByOperation(operationId: string) {
    return this.assessments.find((assessment) => assessment.operationId === operationId)
  }
  async appendTransition(transition: AtomicUnitTransitionRecord) {
    if (this.transitions.some((stored) => stored.operationId === transition.operationId)) {
      return 'exists' as const
    }
    this.transitions.push(transition)
    return 'inserted' as const
  }
  async nextTransitionSequence(unitId: string) {
    return this.transitions.filter((transition) => transition.unitId === unitId).length + 1
  }
  async getHead(key: AtomicUnitHeadKey) {
    return this.heads.get(serializeHeadKey(key))
  }
  async compareAndSetHead(input: Parameters<AtomicUnitTransaction['compareAndSetHead']>[0]) {
    const key = serializeHeadKey(input.key)
    const current = this.heads.get(key)
    if ((current?.headVersion ?? 0) !== input.expectedVersion) return undefined
    const updated = { key: input.key, headVersion: input.expectedVersion + 1, ...input.next }
    this.heads.set(key, updated)
    return updated
  }
  async listHeadsForUnit(unitId: string) {
    return [...this.heads.values()].filter((stored) => stored.currentUnitId === unitId)
  }
  async listUnitLineage() {
    return []
  }
  async getLatestTransition(unitId: string) {
    const latest = this.transitions
      .filter((transition) => transition.unitId === unitId)
      .sort((left, right) => right.sequence - left.sequence)[0]
    return latest ? { nextState: latest.nextState, sequence: latest.sequence } : undefined
  }
  async getLatestAssessment(unitId: string) {
    return this.assessments
      .filter((assessment) => assessment.unitId === unitId)
      .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0]
  }
  async getSourcePolicy(_tenantId: string, _workspaceKey: string, source: AtomicUnitSourceAddress) {
    return this.sourcePolicies.get(source.object.objectRefId)
  }
  async getOriginFence() {
    return this.originFence
  }
}

interface ReconcilerFixtureOptions {
  authority?: AtomicUnitAuthorityResolverContract
  registry?: AtomicUnitRegistryResolution
  transaction?: AtomicUnitPersistenceAdapter['transaction']
  options?: Partial<Omit<AtomicUnitReconcilerOptions, 'fingerprints'>>
}

function reconciler(transaction: MemoryTransaction, fixture: ReconcilerFixtureOptions = {}) {
  const adapter: AtomicUnitPersistenceAdapter = {
    transaction: fixture.transaction ?? (async (work) => work(transaction)),
    readCurrentContext: vi.fn(),
    listDependentUnitIds: vi.fn(),
    readSourcePolicy: vi.fn(),
  }
  const fingerprints = {
    operationOutcomeHash: vi.fn().mockResolvedValue({
      algorithm: 'HMAC-SHA-256',
      contractVersion: 1,
      keyVersion: 1,
      value: hashes.outcome,
    }),
    outboxEventHash: vi.fn().mockResolvedValue({
      algorithm: 'HMAC-SHA-256',
      contractVersion: 1,
      keyVersion: 1,
      value: hashes.outbox,
    }),
  }
  const service = new AtomicUnitReconciler(
    new AtomicUnitStore(adapter),
    { resolve: () => fixture.registry ?? registry() },
    { revalidateForCommit: vi.fn().mockResolvedValue({ eligible: true, reasonCode: 'VALID' }) },
    fixture.authority ?? { resolve: vi.fn().mockResolvedValue(activateDecision) },
    { fingerprints, now: () => now, ...fixture.options }
  )
  return { service, fingerprints }
}

function expectNoHeadSnapshot(transition: AtomicUnitTransitionRecord) {
  const headFields = [
    'headKey',
    'priorHeadUnitId',
    'nextHeadUnitId',
    'priorAssessmentId',
    'nextAssessmentId',
    'priorContradictionGroupId',
    'nextContradictionGroupId',
    'priorHeadExposureState',
    'nextHeadExposureState',
    'expectedHeadVersion',
    'resultingHeadVersion',
  ] as const
  for (const field of headFields) expect(transition[field]).toBeUndefined()
}

describe('AtomicUnitReconciler', () => {
  it('revalidates current source policy before assertion writes', async () => {
    const transaction = new MemoryTransaction()
    transaction.sourcePolicies.set(ids.sourceRef, {
      ...transaction.sourcePolicies.get(ids.sourceRef)!,
      policyVersion: 5,
      noAiUsage: true,
    })

    const result = await reconciler(transaction).service.reconcile(transaction.candidate.id)

    expect(result).toMatchObject({
      disposition: 'abstained',
      outcome: 'abstained',
      reasonCode: 'SOURCE_POLICY_CHANGED',
      targetHeadKeyHash: hashes.head,
      outcomeHash: hashes.outcome,
      createdAt: now,
    })
    expect(transaction.insertUnitCount).toBe(0)
    expect(transaction.transitions).toHaveLength(0)
  })

  it('revalidates evidence policy, version, and hash independently at commit', async () => {
    const transaction = new MemoryTransaction()
    transaction.sourcePolicies.set(ids.evidenceRef, {
      ...transaction.sourcePolicies.get(ids.evidenceRef)!,
      sourceHash: hashes.currentMeaning,
      deleted: true,
    })

    const result = await reconciler(transaction).service.reconcile(transaction.candidate.id)

    expect(result).toMatchObject({
      disposition: 'abstained',
      outcome: 'abstained',
      reasonCode: 'SOURCE_POLICY_CHANGED',
    })
    expect(transaction.insertUnitCount).toBe(0)
    expect(transaction.assessments).toHaveLength(0)
  })

  it('lets a stale or cancelled origin fence win before assertion writes', async () => {
    const transaction = new MemoryTransaction()
    transaction.originFence = { ...transaction.originFence, cancellationVersion: 1 }

    const result = await reconciler(transaction).service.reconcile(transaction.candidate.id)

    expect(result).toMatchObject({
      disposition: 'superseded',
      outcome: 'rejected',
      reasonCode: 'ORIGIN_FENCE_STALE',
    })
    expect(transaction.insertUnitCount).toBe(0)
  })

  it('emits a complete durable result and returns the prior exact-retry outcome', async () => {
    const transaction = new MemoryTransaction()
    const duplicate = unit(ids.duplicateUnit)
    transaction.units.set(duplicate.id, duplicate)
    transaction.heads.set(serializeHeadKey(headKey()), head(duplicate.id))
    const { service, fingerprints } = reconciler(transaction)

    const first = await service.reconcile(transaction.candidate.id)
    const writesAfterFirst = {
      assessments: transaction.assessments.length,
      transitions: transaction.transitions.length,
      derivations: transaction.derivationCount,
      evidence: transaction.evidenceCount,
    }
    const retry = await service.reconcile(transaction.candidate.id)

    expect(first).toMatchObject({
      tenantId: ids.tenant,
      workspaceKey: TENANT_WORKSPACE_KEY,
      candidateId: ids.candidate,
      candidateCreatedAt: now,
      reconciliationPolicyVersion: 'label-v1:authority-v1',
      targetHeadKeyHash: hashes.head,
      outcome: 'duplicate_merged',
      outcomeHash: hashes.outcome,
      disposition: 'accepted',
      unitId: duplicate.id,
      duplicateMerged: true,
      outbox: {
        eventType: 'heads_changed',
        changedHeadKeyHashes: [hashes.head],
        sourceObjectRefIds: [ids.sourceRef, ids.evidenceRef],
        projectionDependencyKeyHashes: [hashes.projection],
        eventHash: hashes.outbox,
      },
      createdAt: now,
    })
    expect(canonicalJson(retry)).toBe(canonicalJson(first))
    expect(fingerprints.operationOutcomeHash).toHaveBeenCalledTimes(1)
    expect(fingerprints.outboxEventHash).toHaveBeenCalledTimes(1)
    expect(transaction.insertUnitCount).toBe(0)
    expect({
      assessments: transaction.assessments.length,
      transitions: transaction.transitions.length,
      derivations: transaction.derivationCount,
      evidence: transaction.evidenceCount,
    }).toEqual(writesAfterFirst)
  })

  it('records an exact contested head snapshot and no head metadata on lifecycle transitions', async () => {
    const transaction = new MemoryTransaction()
    transaction.units.set(ids.currentUnit, unit())
    transaction.heads.set(serializeHeadKey(headKey()), head())
    const decision: AtomicUnitAuthorityDecision = {
      ...activateDecision,
      headAction: 'contest',
      strictWinner: false,
      contradictionGroupId: ids.contradiction,
      reasonCodes: ['EQUAL_AUTHORITY_CONFLICT'],
    }

    const result = await reconciler(transaction, {
      authority: { resolve: vi.fn().mockResolvedValue(decision) },
    }).service.reconcile(transaction.candidate.id)

    expect(result).toMatchObject({
      outcome: 'contested',
      head: {
        exposureState: 'contested',
        contradictionGroupId: ids.contradiction,
        headVersion: 3,
      },
    })
    expect(result.head?.currentUnitId).toBeUndefined()
    expect(result.head?.currentAssessmentId).toBeUndefined()

    const winning = transaction.transitions.find((transition) => transition.headKey)
    expect(winning).toMatchObject({
      actorType: 'deterministic_runtime',
      operationId: result.operationId,
      priorHeadUnitId: ids.currentUnit,
      nextHeadUnitId: undefined,
      priorAssessmentId: ids.currentAssessment,
      nextAssessmentId: undefined,
      priorContradictionGroupId: undefined,
      nextContradictionGroupId: ids.contradiction,
      priorHeadExposureState: 'active',
      nextHeadExposureState: 'contested',
      expectedHeadVersion: 2,
      resultingHeadVersion: 3,
    })
    const nonWinning = transaction.transitions.filter((transition) => !transition.headKey)
    expect(nonWinning.length).toBeGreaterThanOrEqual(2)
    for (const transition of nonWinning) expectNoHeadSnapshot(transition)
  })

  it.each([undefined, 'user_correct', 'source_update'] as const)('supersedes with %s and keeps the old unit linked with headless lifecycle metadata', async supersessionTransition => {
    const transaction = new MemoryTransaction()
    transaction.units.set(ids.currentUnit, unit())
    transaction.heads.set(serializeHeadKey(headKey()), head())
    const decision: AtomicUnitAuthorityDecision = {
      ...activateDecision,
      headAction: 'supersede',
      strictWinner: true,
      reasonCodes: ['HIGHER_AUTHORITY'],
      supersessionTransition,
    }

    const result = await reconciler(transaction, {
      authority: { resolve: vi.fn().mockResolvedValue(decision) },
    }).service.reconcile(transaction.candidate.id)

    const winning = transaction.transitions.find((transition) => transition.headKey)
    expect(winning).toMatchObject({
      operationId: result.operationId,
      priorHeadUnitId: ids.currentUnit,
      nextHeadUnitId: result.unitId,
      priorAssessmentId: ids.currentAssessment,
      nextAssessmentId: result.assessmentId,
      priorHeadExposureState: 'active',
      nextHeadExposureState: 'active',
      expectedHeadVersion: 2,
      resultingHeadVersion: 3,
    })
    const superseded = transaction.transitions.find(
      (transition) => transition.transitionType === (supersessionTransition ?? 'superseded')
    )
    expect(superseded).toMatchObject({
      unitId: ids.currentUnit,
      supersedingUnitId: result.unitId,
      actorType: supersessionTransition === 'user_correct' ? 'user' : 'deterministic_runtime',
    })
    expect(transaction.units.has(ids.currentUnit)).toBe(true)
    expectNoHeadSnapshot(superseded!)
  })

  it('keeps both email values active when the pass judges an additional value new', async () => {
    const { chatAtomicUnitCardinalityKey } = await import('../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
    const { decideKnowledgeReplacement } = await import('./KnowledgeReplacementVerdict')
    const transaction = new MemoryTransaction()
    Object.assign(transaction.candidate, { labelKey: 'chat.source_fact', labelSchemaVersion: 3,
      valueType: 'string', value: 'second@example.test' })
    const prior = { ...unit(), labelKey: 'chat.source_fact', labelSchemaVersion: 3,
      valueType: 'string', value: 'first@example.test' }
    const oldKey = { ...headKey(), labelKey: 'chat.source_fact', labelMajorVersion: 3,
      cardinalityKey: chatAtomicUnitCardinalityKey(prior)! }
    transaction.units.set(ids.currentUnit, prior)
    transaction.heads.set(serializeHeadKey(oldKey), { ...head(), key: oldKey })
    const nextKey = chatAtomicUnitCardinalityKey(transaction.candidate)!
    expect(nextKey).not.toBe(oldKey.cardinalityKey)
    expect(decideKnowledgeReplacement({ relation: 'new', incomingAuthority: 'user_explicit',
      targetAuthority: 'user_explicit' }).action).toBe('coexist')
    const result = await reconciler(transaction, { registry: registry({ cardinality: 'multi_current',
      labelMajorVersion: 3, cardinalityKey: nextKey, targetHeadKeyHash: '63'.repeat(32) }) })
      .service.reconcile(transaction.candidate.id)
    expect(transaction.heads.size).toBe(2)
    expect([...transaction.heads.values()].map(h => h.exposureState)).toEqual(['active', 'active'])
    expect([...transaction.heads.values()].map(h => h.currentUnitId)).toContain(result.unitId)
    expect(transaction.units.get(ids.currentUnit)?.value).toBe('first@example.test')
    expect(transaction.transitions.some(t => t.supersedingUnitId)).toBe(false)
  })

  it('closes the old immutable assertion through the dated owner update even with a low cue', async () => {
    const {preparedAtomicUnitChatMaterializationInternals:chat}=await import('../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
    const transaction = new MemoryTransaction()
    const old = unit()
    transaction.units.set(ids.currentUnit, old)
    transaction.heads.set(serializeHeadKey(headKey()), head())
    const boundary = new Date('2026-11-04T23:00:00.000Z')
    transaction.candidate.validFrom=boundary
    const result = await reconciler(transaction, { authority: { resolve: async input=>
      chat.applyChatAuthorityPrecedence({...input,candidate:{...input.candidate,labelKey:'chat.source_fact',labelSchemaVersion:3,extractorKind:'model'}},
        {...activateDecision,authorityClass:'user_explicit'},'user_explicit',
        {relation:'updates',correctionCue:false,validFrom:boundary.toISOString()})
    } }).service.reconcile(transaction.candidate.id)
    expect(transaction.transitions.find(t => t.supersedingUnitId === result.unitId))
      .toMatchObject({ unitId: old.id, effectiveAt: boundary, transitionType: 'user_correct' })
    expect(transaction.units.get(old.id)).toEqual(old)
    expect(transaction.units.get(result.unitId!)?.validFrom).toEqual(boundary)
    expect(transaction.transitions.some(t=>t.transitionType==='contradicted')).toBe(false)
  })

  it('keeps native USER_CORRECT supersession after equal-owner precedence', async () => {
    const { preparedAtomicUnitChatMaterializationInternals: chat } = await import(
      '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
    const transaction = new MemoryTransaction()
    transaction.units.set(ids.currentUnit, unit())
    transaction.heads.set(serializeHeadKey(headKey()), head())
    const result = await reconciler(transaction, {
      authority: { resolve: async ({ candidate, registry, currentHead, duplicate }) => {
        const input = { candidate: { ...candidate, labelKey: 'chat.source_fact', labelSchemaVersion: 3,
          extractorKind: 'model' as const }, registry, currentHead, duplicate }
        const decision: AtomicUnitAuthorityDecision = { ...chat.resolveChatAuthority(input),
          headAction: 'supersede', strictWinner: true, supersessionTransition: 'user_correct',
          reasonCodes: ['MEMORY_PASS_CORRECTION'] }
        return chat.applyChatAuthorityPrecedence(input, decision, 'user_explicit')
      } },
    }).service.reconcile(transaction.candidate.id)
    expect(result.head).toMatchObject({ currentUnitId: result.unitId, exposureState: 'active' })
    expect(transaction.transitions).toContainEqual(expect.objectContaining({
      unitId: ids.currentUnit, previousState: 'active', nextState: 'superseded',
      transitionType: 'user_correct', supersedingUnitId: result.unitId, actorType: 'user',
    }))
    expect(transaction.transitions.some(t => t.transitionType === 'contradicted')).toBe(false)
    expect(transaction.units.has(ids.currentUnit)).toBe(true)
  })

  it('preserves the owner head while persisting a competing research assertion as inactive (1.69r reverse)', async () => {
    const transaction = new MemoryTransaction()
    transaction.units.set(ids.currentUnit, unit())
    const ownerHead = head()
    transaction.heads.set(serializeHeadKey(headKey()), ownerHead)
    const decision: AtomicUnitAuthorityDecision = { ...activateDecision,
      authorityClass:'source_explicit',confirmationState:'unreviewed',headAction:'preserve',strictWinner:false,
      reasonCodes:['CHAT_OWNER_HEAD_PRESERVED'] }
    const result = await reconciler(transaction, {
      authority:{resolve:vi.fn().mockResolvedValue(decision)},
    }).service.reconcile(transaction.candidate.id)
    expect(transaction.heads.get(serializeHeadKey(headKey()))).toEqual(ownerHead)
    expect(transaction.units.has(ids.currentUnit)).toBe(true)
    expect(transaction.units.has(result.unitId!)).toBe(true)
    expect(transaction.transitions.filter(t => t.unitId === result.unitId).at(-1))
      .toMatchObject({nextState:'inactive',transitionType:'reassessed'})
    expect(transaction.transitions.some(t => t.unitId === ids.currentUnit)).toBe(false)
  })

  it('rejects supersession without a deterministic strict winner', async () => {
    const transaction = new MemoryTransaction()
    transaction.units.set(ids.currentUnit, unit())
    transaction.heads.set(serializeHeadKey(headKey()), head())
    const decision = { ...activateDecision, headAction: 'supersede' as const, strictWinner: false }

    await expect(
      reconciler(transaction, {
        authority: { resolve: vi.fn().mockResolvedValue(decision) },
      }).service.reconcile(transaction.candidate.id)
    ).rejects.toBeInstanceOf(AtomicUnitConflictError)
  })

  it.each(['40001', '40P01', '55P03', '23505'])(
    'normalizes and retries PostgreSQL concurrency error %s',
    async (code) => {
      const transaction = new MemoryTransaction()
      let attempts = 0
      const transactionBoundary: AtomicUnitPersistenceAdapter['transaction'] = async (work) => {
        attempts += 1
        if (attempts === 1) throw { cause: { code } }
        return work(transaction)
      }
      const sleep = vi.fn().mockResolvedValue(undefined)

      const result = await reconciler(transaction, {
        transaction: transactionBoundary,
        options: { sleep, random: () => 0.5 },
      }).service.reconcile(transaction.candidate.id)

      expect(result.disposition).toBe('accepted')
      expect(attempts).toBe(2)
      expect(sleep).toHaveBeenCalledTimes(1)
    }
  )

  it('stops after five attempts within the two-second retry budget', async () => {
    const transaction = new MemoryTransaction()
    let attempts = 0
    let monotonicTime = 0
    const transactionBoundary: AtomicUnitPersistenceAdapter['transaction'] = async () => {
      attempts += 1
      throw { code: '40001' }
    }
    const sleep = vi.fn(async (milliseconds: number) => {
      monotonicTime += milliseconds
    })

    await expect(
      reconciler(transaction, {
        transaction: transactionBoundary,
        options: {
          monotonicNowMs: () => monotonicTime,
          sleep,
          random: () => 1,
        },
      }).service.reconcile(transaction.candidate.id)
    ).rejects.toMatchObject({ code: 'ATOMIC_UNIT_FENCE_LOST' })

    expect(attempts).toBe(5)
    expect(sleep).toHaveBeenCalledTimes(4)
    expect(monotonicTime).toBeLessThan(2_000)
  })

  it('fails closed when the registry does not supply a keyed target identity', async () => {
    const transaction = new MemoryTransaction()
    const { service, fingerprints } = reconciler(transaction, {
      registry: registry({ targetHeadKeyHash: 'historical-event' }),
    })

    await expect(service.reconcile(transaction.candidate.id)).rejects.toBeInstanceOf(
      AtomicUnitConflictError
    )
    expect(fingerprints.operationOutcomeHash).not.toHaveBeenCalled()
    expect(fingerprints.outboxEventHash).not.toHaveBeenCalled()
  })

  it('uses a supplied keyed historical sentinel and never creates a head', async () => {
    const transaction = new MemoryTransaction()
    const historicalDecision: AtomicUnitAuthorityDecision = {
      ...activateDecision,
      headAction: 'historical_only',
      strictWinner: false,
    }

    const result = await reconciler(transaction, {
      registry: registry({
        cardinality: 'historical_event',
        cardinalityKey: undefined,
        targetHeadKeyHash: hashes.head,
      }),
      authority: { resolve: vi.fn().mockResolvedValue(historicalDecision) },
    }).service.reconcile(transaction.candidate.id)

    expect(result).toMatchObject({
      outcome: 'historical_only',
      targetHeadKeyHash: hashes.head,
      outbox: { eventType: 'candidate_decided', changedHeadKeyHashes: [] },
    })
    expect(result.head).toBeUndefined()
    expect(transaction.heads.size).toBe(0)
    for (const transition of transaction.transitions) expectNoHeadSnapshot(transition)
  })
})
