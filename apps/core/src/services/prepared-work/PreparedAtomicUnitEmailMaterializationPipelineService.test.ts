import { describe, expect, it, vi } from 'vitest'

import { AtomicUnitReconciler } from '../atomic-units/AtomicUnitReconciler'
import {
  AtomicUnitStore,
  stableHash,
  stableOperationId,
  type AtomicUnitCandidateRecord,
  type AtomicUnitRecord,
  type AtomicUnitHeadRecord,
  type AtomicUnitTransaction,
  type AtomicUnitPersistenceAdapter,
  type AtomicUnitTransitionRecord,
  type AtomicUnitAssessmentRecord,
} from '../atomic-units/AtomicUnitStore'
import { decideKnowledgeReplacement } from '../atomic-units/KnowledgeReplacementVerdict'
import { compileEmailAtomicUnitSemanticProposal } from './EmailAtomicUnitSemanticCompiler'
import { GovernedEmailAtomicUnitRuntime } from './GovernedEmailAtomicUnitRuntime'
import {
  createEmailSemanticRegistryResolution,
  mergeEmailSameAsRecord,
  normalizeEmailUpdateCandidate,
  resolveEmailSemanticAuthority,
  type EmailSemanticReplacement,
} from './GovernedEmailAtomicUnitPolicy'
import type { AtomicUnitCandidateV1, ObjectRef } from '../atomic-units/AtomicUnitTypes'
import { AtomicUnitCandidateRecordFactoryError } from '../atomic-units/AtomicUnitCandidateRecordFactory'
import { EmailContactAttributionError } from '../semantic-memory/sources/EmailContactAttributionService'
import type { EmailAtomicUnitEvidenceBasis } from '../semantic-memory/sources/EmailAtomicUnitEvidenceMapper'
import {
  EMAIL_EXTRACTION_CANDIDATE_SCHEMA,
  EMAIL_SEMANTIC_SOURCE_GENERATION_SCHEMA,
  EMAIL_SOURCE_CONTINUATION_SCHEMA,
  deriveEmailSourceParticipantRef,
  deriveEmailThreadIndependenceGroupId,
  type EmailEvidence,
  type EmailExtractionCandidate,
  type EmailSemanticSourceGeneration,
  type EmailSourceContinuation,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'
import {
  EMAIL_SEMANTIC_ROLLOUT_DISABLED,
  PreparedAtomicUnitEmailMaterializationPipelineService,
  type PreparedAtomicUnitEmailMaterializationDependencies,
  type PreparedAtomicUnitEmailMaterializationLease,
  type PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const WORKSPACE = '00000000-0000-0000-0000-000000000000'
const JOB = '22222222-2222-4222-8222-222222222222'
const SOURCE_REF_ID = '33333333-3333-4333-8333-333333333333'
const MESSAGE_ID = '44444444-4444-4444-8444-444444444444'
const THREAD_REF_ID = '55555555-5555-4555-8555-555555555555'
const THREAD_ID = '66666666-6666-4666-8666-666666666666'
const ACCOUNT_ID = '77777777-7777-4777-8777-777777777777'
const CONTACT_ID = '88888888-8888-4888-8888-888888888888'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)
const ACTOR = deriveEmailSourceParticipantRef({
  tenantId: TENANT,
  sourceProvider: 'microsoft',
  externalParticipantKey: 'author@example.com',
})
const RECIPIENT = deriveEmailSourceParticipantRef({
  tenantId: TENANT,
  sourceProvider: 'microsoft',
  externalParticipantKey: 'recipient@example.com',
})
const GROUP = deriveEmailThreadIndependenceGroupId({
  tenantId: TENANT,
  threadObjectRefId: THREAD_REF_ID,
})
const lease: PreparedAtomicUnitEmailMaterializationLease = {
  tenantId: TENANT,
  preparedJobId: JOB,
  workerId: 'email-worker-1',
  leaseGeneration: 7,
}
const messageRef: ObjectRef = {
  tenant_id: TENANT,
  object_type: 'email_message',
  object_id: MESSAGE_ID,
}
const messageEvidence: EmailEvidence = {
  kind: 'message',
  messageRef,
  sourceHash: HASH_A,
}

function generation(
  overrides: Partial<EmailSemanticSourceGeneration> = {}
): EmailSemanticSourceGeneration {
  return {
    schema: EMAIL_SEMANTIC_SOURCE_GENERATION_SCHEMA,
    tenantId: TENANT,
    workspaceKey: WORKSPACE,
    scopeKind: 'tenant',
    ownerUserId: null,
    objectRefId: SOURCE_REF_ID,
    sourceFamily: 'email_message',
    sourceObjectType: 'email_message',
    sourceObjectId: MESSAGE_ID,
    sourceHash: HASH_A,
    sourceVersion: '9',
    processingRevision: HASH_B,
    observedAt: '2026-08-07T08:00:00.000Z',
    recordedAt: '2026-08-07T08:01:00.000Z',
    deleted: false,
    noAiUsage: false,
    admissionPolicyHash: HASH_C,
    admissionPolicyRevision: `rules.sha256:${HASH_C}`,
    processingOutcome: 'processing',
    sourceAccountId: ACCOUNT_ID,
    providerMessageId: 'provider-message-1',
    threadObjectId: THREAD_ID,
    direction: 'inbound',
    sender: { sourceParticipantRef: ACTOR, addressNorm: 'author@example.com' },
    recipients: [{ sourceParticipantRef: RECIPIENT, addressNorm: 'recipient@example.com' }],
    ...overrides,
  } as EmailSemanticSourceGeneration
}

function attachmentGeneration(): EmailSemanticSourceGeneration {
  return {
    schema: EMAIL_SEMANTIC_SOURCE_GENERATION_SCHEMA,
    tenantId: TENANT,
    workspaceKey: WORKSPACE,
    scopeKind: 'tenant',
    ownerUserId: null,
    objectRefId: SOURCE_REF_ID,
    sourceFamily: 'email_attachment',
    sourceObjectType: 'email_attachment',
    sourceObjectId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    sourceHash: HASH_A,
    sourceVersion: '9',
    processingRevision: HASH_B,
    observedAt: '2026-08-07T08:00:00.000Z',
    recordedAt: '2026-08-07T08:01:00.000Z',
    deleted: false,
    noAiUsage: false,
    admissionPolicyHash: HASH_C,
    admissionPolicyRevision: `rules.sha256:${HASH_C}`,
    processingOutcome: 'processing',
    parentMessageObjectId: MESSAGE_ID,
    providerAttachmentId: 'provider-attachment-1',
    attachmentChecksum: HASH_A,
    assetVersionObjectId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    assetVersionTextHash: HASH_B,
  }
}

function atomicCandidate(subject: ObjectRef = messageRef): AtomicUnitCandidateV1 {
  const source = {
    object: messageRef,
    source_version: '9',
    source_hash: HASH_A,
    locator: { type: 'whole_object' as const },
    role: 'supporting' as const,
    visibility_scope: 'tenant' as const,
    sensitivity: 'normal' as const,
    trust_tier: 'connected_provider' as const,
    allowed_use: ['candidate_generation' as const, 'audit' as const],
  }
  return {
    id: '99999999-9999-4999-8999-999999999999',
    tenant_id: TENANT,
    state: 'pending',
    meaning: {
      subject,
      label: { key: 'chat.open_question', version: 1 },
      unit_type: 'open_question',
      value: { type: 'string', value: 'Can the proposal ship Friday?' },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: '2026-08-07T08:00:00.000Z',
    },
    scopes: {
      primary: { class: subject.object_type === 'contact' ? 'object' : 'message', ref: subject },
      additional: [],
    },
    source_refs: [{ ...source, role: 'contextual' }],
    evidence_refs: [source],
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'deterministic' },
    persistence_intent: 'thread_scoped',
    origin: { kind: 'extractor', key: 'email.semantic.extractor', version: '1' },
    semantic_fingerprint: HASH_B,
    idempotency_key: 'email-message-1:question-1',
    reason_code: 'deterministic_extraction',
    limitations: [],
  }
}

function envelope(contact = false): EmailExtractionCandidate {
  return {
    schema: EMAIL_EXTRACTION_CANDIDATE_SCHEMA,
    candidate: atomicCandidate(
      contact ? { tenant_id: TENANT, object_type: 'contact', object_id: CONTACT_ID } : messageRef
    ),
    sourceGeneration: generation(),
    evidence: [messageEvidence],
    authorship: {
      kind: 'authored',
      sourceActorRef: ACTOR,
      attributedParticipantRef: null,
    },
    subjectResolution: contact ? { kind: 'deterministic', contactId: CONTACT_ID } : null,
    independenceGroupId: GROUP,
    admissionPolicyRevision: `rules.sha256:${HASH_C}`,
    admissionPolicyHash: HASH_C,
  }
}

function evidenceBasis(evidence: EmailEvidence = messageEvidence): EmailAtomicUnitEvidenceBasis {
  return {
    evidence,
    authorship: {
      kind: 'authored',
      sourceActorRef: ACTOR,
      attributedParticipantRef: null,
    },
    sourceVersions: [{ object: messageRef, sourceVersion: '9' }],
    sensitivity: 'normal',
    observedAt: '2026-08-07T08:00:00.000Z',
  }
}

function preparedSource(
  bases: readonly EmailAtomicUnitEvidenceBasis[] = [evidenceBasis()]
): PreparedEmailMaterializationSource {
  return {
    expectedIndependenceGroupId: GROUP,
    evidenceBases: bases,
    context: {
      sourceProvider: 'microsoft',
      participants: [
        {
          sourceParticipantRef: ACTOR,
          addressNorm: 'author@example.com',
          canonicalContactObjectRefIds: ['abababab-abab-4bab-8bab-abababababab'],
        },
      ],
      metadata: { clean_body_available: true, bounded_message_count: 1 },
    },
  }
}

function laneResult() {
  return {
    title: 'Subject',
    summaryShort: 'Summary',
    statusText: 'Ready',
    digestText: 'Digest',
    semanticType: 'email_message',
    intentLevel: 'medium' as const,
    urgencyLevel: 'low' as const,
    importanceLevel: 'medium' as const,
    confidenceScore: 0.9,
    detailRequired: true,
    detailReason: 'Exact source required',
    safeToAnswerFromOverview: false,
    fullEnrichmentEligible: true,
    missingContextFlags: [],
    ambiguityFlags: [],
    riskFlags: [],
    reasoningHints: [],
    recommendedNextToolCalls: [],
    extractedPeople: [],
    extractedCompanies: [],
    extractedTopics: [],
    projectionPayload: {},
    items: [],
    evidence: [],
  }
}

function continuation(source = generation()) {
  return {
    schema: EMAIL_SOURCE_CONTINUATION_SCHEMA,
    tenantId: source.tenantId,
    sourceFamily: source.sourceFamily,
    admissionPolicyRevision: source.admissionPolicyRevision,
    admissionPolicyHash: source.admissionPolicyHash,
    processingRevision: source.processingRevision,
    cursor: {
      observedAt: source.observedAt ?? source.recordedAt,
      sourceObjectId: source.sourceObjectId,
    },
    limit: 1,
  }
}

function dependencies(
  options: {
    sourceGeneration?: EmailSemanticSourceGeneration
    candidates?: EmailExtractionCandidate[]
    priorContinuation?: EmailSourceContinuation
  } = {}
) {
  const sourceGeneration = options.sourceGeneration ?? generation()
  const current = { generation: sourceGeneration, admitted: true }
  const record = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } as never
  const deps: PreparedAtomicUnitEmailMaterializationDependencies = {
    claims: {
      loadClaimed: vi.fn(async () => ({
        ...lease,
        sourceGeneration,
        continuation: options.priorContinuation ?? null,
      })),
      readCurrentFence: vi.fn(async () => current),
    },
    laneBridge: {
      buildForJob: vi.fn(async () => ({
        state: 'ready' as const,
        lane: laneResult(),
        source: preparedSource(),
      })),
    },
    assetReadiness: {
      resolve: vi.fn(async () => ({
        state: 'ready_reusable' as const,
        reason: 'exact_fixed_point_reusable',
        artifactRefs: ['asset_text_segment:segment-1'],
        source: preparedSource(),
      })),
    },
    extractor: {
      preflight: vi.fn(async () => ({ available: true as const })),
      extract: vi.fn(async () => ({
        status: 'completed' as const,
        candidates: options.candidates ?? [envelope()],
      })),
    },
    contactAttribution: {
      attribute: vi.fn(async (input) => ({
        subjectResolution:
          input.requestedResolution.kind === 'unresolved'
            ? { kind: 'unresolved' as const, sourceParticipantRef: input.sourceParticipantRef }
            : input.requestedResolution,
        currentContactFactEligible: ['deterministic', 'confirmed'].includes(
          input.requestedResolution.kind
        ),
        canonicalCandidateContactIds:
          'contactId' in input.requestedResolution ? [input.requestedResolution.contactId] : [],
        deterministicSenderContactId: null,
      })),
    },
    candidateValidator: {
      validate: vi.fn(async ({ candidate }) => ({ ok: true as const, candidate })),
    },
    candidateRecords: { create: vi.fn(async () => record) },
    candidateStore: { intakeCandidate: vi.fn(async () => record) },
    reconciler: {
      reconcile: vi.fn(async () => ({
        status: 'materialized' as const,
        unitId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        operationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      })),
    },
    objectLinks: { linkForUnit: vi.fn(async () => ({ inserted: 3, existing: 0 })) },
    completion: {
      complete: vi.fn(async (input) => ({ accepted: true as const, outcome: input.outcome })),
    },
    leaseExtension: {
      extendLease: vi.fn(async () => new Date(Date.now() + 300_000)),
    },
  }
  return deps
}

describe('PreparedAtomicUnitEmailMaterializationPipelineService', () => {
  it('Settles only relation, offered count and outcome for each statement', async () => {
    const target = 'abababab-abab-4bab-8bab-abababababab'
    const first = { ...envelope(), relation: 'updates' as const, target_unit_id: target,
      offered_unit_ids: [target], candidates_offered: 1, candidates_total: 3 }
    const deps = dependencies({ candidates: [first, { ...first, relation: 'same_as' }, envelope()] })
    vi.mocked(deps.reconciler.reconcile)
      .mockResolvedValueOnce({ status: 'materialized', replacementOutcome: 'superseded' })
      .mockResolvedValueOnce({ status: 'materialized', replacementOutcome: 'merged' })
      .mockResolvedValueOnce({ status: 'materialized', replacementOutcome: 'new' })

    await expect(new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease))
      .resolves.toMatchObject({ outcome: 'processed_with_units', processedUnitCount: 3 })
    expect(deps.completion.complete).toHaveBeenCalledWith(expect.objectContaining({
      metrics: expect.objectContaining({
        replacement_outcomes: [
          { relation: 'updates', offered_count: 1, outcome: 'superseded' },
          { relation: 'same_as', offered_count: 1, outcome: 'merged' },
          { relation: 'new', offered_count: 0, outcome: 'new' },
        ],
      }),
    }))
  })

  it('Retains a rejected model relation through compilation and settlement', async () => {
    const sourceGeneration = generation()
    const source = preparedSource([{
      ...evidenceBasis({
        kind: 'text_span', messageRef, sourceHash: HASH_A,
        segmentRef: { tenant_id: TENANT, object_type: 'source_text_segment', object_id: SOURCE_REF_ID },
        startOffset: 0, endOffset: 13,
      }),
      coordinateSpace: 'clean_body',
      promptText: 'TEST deadline',
    }])
    const artifact = { tenant_id: TENANT, object_type: 'tool_artifact' as const, object_id: JOB }
    const compiled = compileEmailAtomicUnitSemanticProposal({
      claim: { ...lease, sourceGeneration },
      preparedSource: source,
      provider: 'fixture',
      model: 'fixture',
      provenance: { originRun: artifact, originTurn: artifact, terminalArtifact: artifact },
      proposal: {
        basis_index: 0, category: 'decision', label_key: 'email.confirmed_decision',
        summary: 'TEST deadline', attribution: 'sender_explicit',
        subject_selection: { kind: 'unresolved' }, confidence: 0.9,
        relation: 'updates', candidate_ref: 'k99',
      },
    })
    expect(compiled).toMatchObject({
      status: 'candidate',
      envelope: { relation: 'new', replacement_diagnostic: { relation: 'updates', code: 'target_not_offered' } },
    })
    if (compiled.status !== 'candidate') throw new Error('Expected the new statement to survive')
    expect(compiled.envelope.target_unit_id).toBeUndefined()
    const deps = dependencies({ candidates: [compiled.envelope] })
    vi.mocked(deps.laneBridge.buildForJob).mockResolvedValue({ state: 'ready', lane: laneResult(), source })
    vi.mocked(deps.reconciler.reconcile)
      .mockResolvedValueOnce({ status: 'materialized', replacementOutcome: 'target_not_offered' })

    await expect(new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease))
      .resolves.toMatchObject({ outcome: 'processed_with_units', processedUnitCount: 1 })
    expect(deps.completion.complete).toHaveBeenCalledWith(expect.objectContaining({
      metrics: expect.objectContaining({
        replacement_outcomes: [{ relation: 'updates', offered_count: 0, outcome: 'target_not_offered' }],
      }),
    }))
  })

  it('1.28 link writes after reconciliation with the exact unit and operation', async () => {
    const deps = dependencies()
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease)
    expect(result.outcome).toBe('processed_with_units')
    expect(deps.objectLinks.linkForUnit).toHaveBeenCalledWith({
      claim: expect.objectContaining(lease), candidate: expect.objectContaining({ tenant_id: TENANT }),
      unitId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      operationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    })
    expect(vi.mocked(deps.reconciler.reconcile).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(deps.objectLinks.linkForUnit).mock.invocationCallOrder[0]!)
    expect(vi.mocked(deps.objectLinks.linkForUnit).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(deps.completion.complete).mock.invocationCallOrder[0]!)
  })

  it('1.28 link failure after unit storage rolls the complete materialization transaction back', async () => {
    const deps = dependencies()
    const persistedUnits: string[] = []
    let rolledBack = false
    const outerCompletion = vi.mocked(deps.completion.complete)
    const originalReconcile = deps.reconciler.reconcile
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService({
      ...deps,
      materializationTransaction: async (run) => {
        const before = [...persistedUnits]
        try {
          return await run({ ...deps, atomicMaterialization: true,
            reconciler: { reconcile: async (id) => {
              const reconciled = await originalReconcile(id)
              persistedUnits.push(reconciled.unitId!)
              return reconciled
            } },
            objectLinks: { linkForUnit: async () => {
              expect(persistedUnits).toHaveLength(1)
              throw new Error('TEST_LINK_WRITE_FAILED')
            } },
            completion: { complete: vi.fn(async () => { throw new Error('must not commit') }) },
          })
        } catch (error) {
          persistedUnits.splice(0, persistedUnits.length, ...before)
          rolledBack = true
          throw error
        }
      },
    }).executeClaimed(lease)
    expect(rolledBack).toBe(true)
    expect(persistedUnits).toEqual([])
    expect(result).toMatchObject({ outcome: 'failed_retryable', processedUnitCount: 0 })
    expect(outerCompletion).toHaveBeenCalledOnce()
    expect(outerCompletion).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed_retryable' }))
  })

  it('1.28 link second materialization reuses the existing assignment: 0 new rows', async () => {
    const deps = dependencies()
    const keys = new Set<string>()
    const results: { inserted: number; existing: number }[] = []
    deps.objectLinks.linkForUnit = vi.fn(async ({ unitId }) => {
      const result = keys.has(unitId) ? { inserted: 0, existing: 3 } : { inserted: 3, existing: 0 }
      keys.add(unitId)
      results.push(result)
      return result
    })
    const pipeline = new PreparedAtomicUnitEmailMaterializationPipelineService(deps)
    await pipeline.executeClaimed(lease)
    await pipeline.executeClaimed(lease)
    expect(results).toEqual([{ inserted: 3, existing: 0 }, { inserted: 0, existing: 3 }])
    expect(deps.objectLinks.linkForUnit).toHaveBeenCalledTimes(2)
    expect(vi.mocked(deps.objectLinks.linkForUnit).mock.calls[0])
      .toEqual(vi.mocked(deps.objectLinks.linkForUnit).mock.calls[1])
  })

  it('saves an unavailable assessment before completing unchanged materialized units', async () => {
    const deps = dependencies()
    const assessment = { status: 'unavailable' as const, provider: 'provider', model: 'model' }
    vi.mocked(deps.extractor.extract).mockResolvedValueOnce({
      status: 'completed', candidates: [envelope()], assessment,
    })
    const saveAndNotify = vi.fn(async () => ({ status: 'unavailable' }))
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService({
      ...deps, emailAssessment: { saveAndNotify },
    }).executeClaimed(lease)
    expect(result).toMatchObject({ outcome: 'processed_with_units', processedUnitCount: 1 })
    expect(saveAndNotify).toHaveBeenCalledWith({ claim: expect.objectContaining(lease), assessment })
    expect(vi.mocked(deps.reconciler.reconcile).mock.invocationCallOrder[0])
      .toBeGreaterThan(saveAndNotify.mock.invocationCallOrder[0]!)
    expect(saveAndNotify.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(deps.completion.complete).mock.invocationCallOrder[0]!)
  })

  it('commits the assessment before opening the candidate write transaction', async () => {
    const deps = dependencies()
    const assessment = { status: 'unavailable' as const, provider: 'provider', model: 'model' }
    vi.mocked(deps.extractor.extract).mockResolvedValueOnce({ status: 'completed', candidates: [envelope()], assessment })
    const saveAndNotify = vi.fn(async () => ({ status: 'unavailable' }))
    const transaction = vi.fn(async (run: any) => {
      expect(saveAndNotify).toHaveBeenCalledOnce()

      return run({ ...deps, atomicMaterialization: true, emailAssessment: { saveAndNotify } })
    })
    await new PreparedAtomicUnitEmailMaterializationPipelineService({ ...deps, emailAssessment: { saveAndNotify }, materializationTransaction: transaction }).executeClaimed(lease)
    expect(transaction).toHaveBeenCalledOnce()
    expect(saveAndNotify).toHaveBeenCalledOnce()
  })

  it('keeps the independently saved assessment when candidate materialization rejects the source', async () => {
    const deps = dependencies()
    vi.mocked(deps.extractor.extract).mockResolvedValueOnce({
      status: 'completed', candidates: [envelope()],
      assessment: { status: 'unavailable', provider: 'provider', model: 'model' },
    })
    vi.mocked(deps.candidateValidator.validate).mockResolvedValueOnce({ ok: false, code: 'INVALID' } as never)
    const saveAndNotify = vi.fn()
    await new PreparedAtomicUnitEmailMaterializationPipelineService({
      ...deps, emailAssessment: { saveAndNotify },
    }).executeClaimed(lease)
    expect(saveAndNotify).toHaveBeenCalledOnce()
    expect(saveAndNotify.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deps.candidateValidator.validate).mock.invocationCallOrder[0]!)
  })

  it.each([
    ['EMAIL_ATOMIC_UNIT_SEMANTIC_LABEL_MISMATCH', { reason: 'EMAIL_ATOMIC_UNIT_SEMANTIC_LABEL_MISMATCH' }],
    ['Text from a candidate that must stay private', {}],
  ] as const)('settles a rejected candidate with its index and only a safe reason (%s)', async (reason, diagnostic) => {
    const deps = dependencies({ candidates: [envelope(), envelope(), envelope()] })
    vi.mocked(deps.candidateValidator.validate)
      .mockImplementationOnce(async ({ candidate }) => ({ ok: true, candidate }))
      .mockResolvedValueOnce({ ok: false, reason })

    const pipeline = new PreparedAtomicUnitEmailMaterializationPipelineService({
      ...deps,
      materializationTransaction: (run) => run({ ...deps, atomicMaterialization: true }),
    })
    await expect(pipeline.executeClaimed(lease))
      .resolves.toMatchObject({ outcome: 'failed_terminal', completed: true, processedUnitCount: 0 })
    expect(deps.candidateValidator.validate).toHaveBeenCalledTimes(2)
    expect(deps.completion.complete).toHaveBeenCalledOnce()
    const completion = vi.mocked(deps.completion.complete).mock.calls[0]![0]
    const failure = {
      code: 'EMAIL_CANDIDATE_VALIDATION_REJECTED',
      class: 'validation',
      candidate_index: 1,
      ...diagnostic,
    }
    expect(completion.failure).toStrictEqual(failure)
    expect(completion.metrics.failure).toStrictEqual(failure)
  })

  it('formats the typed reason from governed validation as a persistable code', async () => {
    const runtime = new GovernedEmailAtomicUnitRuntime({} as ConstructorParameters<typeof GovernedEmailAtomicUnitRuntime>[0])
    vi.spyOn(runtime['contexts'], 'resolveObjectRef').mockResolvedValue(undefined)
    const candidate = atomicCandidate()
    await expect(runtime['validateCurrent']({
      ...candidate,
      meaning: { ...candidate.meaning, label: { key: 'email.unknown_test_label', version: 1 } },
      source_refs: [],
      evidence_refs: [],
    }, envelope())).resolves.toEqual({
      ok: false,
      reason: 'EMAIL_ATOMIC_UNIT_VALIDATION:UNKNOWN_LABEL',
    })
  })

  it('settles deterministic candidate-record validation terminal without repeating extraction', async () => {
    const deps = dependencies()
    vi.mocked(deps.candidateRecords.create).mockRejectedValueOnce(
      new AtomicUnitCandidateRecordFactoryError('OBJECT_REF_MISMATCH', 'origin turn id must be a UUID.')
    )
    await expect(new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease))
      .resolves.toMatchObject({ outcome: 'failed_terminal', completed: true, processedUnitCount: 0 })
    expect(deps.extractor.extract).toHaveBeenCalledTimes(1)
    expect(deps.candidateStore.intakeCandidate).not.toHaveBeenCalled()
    expect(deps.completion.complete).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'failed_terminal',
      failure: { code: 'EMAIL_MATERIALIZATION_VALIDATION_FAILED', class: 'validation' },
    }))
  })

  it('keeps an untyped local execution failure retryable', async () => {
    const deps = dependencies()
    vi.mocked(deps.candidateRecords.create).mockRejectedValueOnce(new Error('temporary local failure'))
    await expect(new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease))
      .resolves.toMatchObject({ outcome: 'failed_retryable', completed: false })
    expect(deps.completion.complete).toHaveBeenCalledWith(expect.objectContaining({
      failure: { code: 'EMAIL_MATERIALIZATION_EXECUTION_FAILED', class: 'execution' },
    }))
  })

  it.each(['OBJECT_REF_UNRESOLVED', 'SOURCE_POLICY_BLOCKED'] as const)(
    'does not reclassify a potentially temporary factory error %s as terminal', async code => {
      const deps = dependencies()
      vi.mocked(deps.candidateRecords.create).mockRejectedValueOnce(
        new AtomicUnitCandidateRecordFactoryError(code, 'temporary source state')
      )
      await expect(new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease))
        .resolves.toMatchObject({ outcome: 'failed_retryable', completed: false })
    }
  )
  it('materializes complete canonical source without a legacy importance-qualified lane projection', async () => {
    const deps = dependencies()
    const source = preparedSource()
    vi.mocked(deps.laneBridge.buildForJob).mockResolvedValue({
      state: 'ready',
      lane: null,
      source,
    })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result).toMatchObject({ outcome: 'processed_with_units', processedUnitCount: 1 })
    expect(deps.extractor.extract).toHaveBeenCalledWith(
      expect.objectContaining({ lane: null, preparedSource: source })
    )
    expect(deps.candidateValidator.validate).toHaveBeenCalledWith(
      expect.objectContaining({ preparedSource: source })
    )
    // The current lease keeper rechecks once before processing as well as at commit.
    expect(deps.claims.readCurrentFence).toHaveBeenCalledTimes(6)
    expect(deps.reconciler.reconcile).toHaveBeenCalledTimes(1)
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({ ...lease, outcome: 'processed_with_units', processedUnitCount: 1 })
    )
  })

  it('preserves exact lease/source/policy fences and materializes a resolver-supplied Contact', async () => {
    const deps = dependencies({ candidates: [envelope(true)] })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result).toEqual({
      preparedJobId: JOB,
      lane: 'prepared.atomic_unit',
      outcome: 'processed_with_units',
      completed: true,
      processedUnitCount: 1,
      continuation: null,
    })
    // The current lease keeper rechecks once before processing as well as at commit.
    expect(deps.claims.readCurrentFence).toHaveBeenCalledTimes(6)
    expect(deps.contactAttribution.attribute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        sourceParticipantRef: ACTOR,
        sourceProvider: 'microsoft',
        sourceExternalId: null,
        structuredSignals: [{ key: 'contact.primary_email', value: 'author@example.com' }],
        contextualCandidateRefs: ['abababab-abab-4bab-8bab-abababababab'],
        requestedResolution: { kind: 'deterministic', contactId: CONTACT_ID },
      })
    )
    expect(deps.candidateValidator.validate).toHaveBeenCalledWith(
      expect.objectContaining({
        claim: expect.objectContaining({ preparedJobId: JOB, sourceGeneration: generation() }),
        envelope: expect.objectContaining({ sourceGeneration: generation() }),
        preparedSource: preparedSource(),
        candidate: expect.objectContaining({ tenant_id: TENANT }),
      })
    )
    expect(deps.reconciler.reconcile).toHaveBeenCalledTimes(1)
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        ...lease,
        outcome: 'processed_with_units',
        processedUnitCount: 1,
      })
    )
  })

  it.each(['person.attribute', 'email.open_question'])(
    'keeps %s on its thread when the participant resolves to a Contact', async (key) => {
      const candidate = envelope()
      candidate.candidate.meaning.subject = { tenant_id: TENANT, object_type: 'email_thread', object_id: THREAD_ID }
      candidate.candidate.meaning.label.key = key
      candidate.candidate.meaning.unit_type = key === 'person.attribute' ? 'fact' : 'open_question'
      candidate.candidate.meaning.qualifiers = key === 'person.attribute'
        ? { schema_id: 'person_subject.v1', schema_version: 1, fields: { binding: 'author', subject_object_ref_id: 'abababab-abab-4bab-8bab-abababababab' } }
        : { schema_id: 'empty.v1', schema_version: 1, fields: {} }
      candidate.subjectResolution = { kind: 'unresolved', sourceParticipantRef: ACTOR }
      const deps = dependencies({ candidates: [candidate] })
      vi.mocked(deps.contactAttribution.attribute).mockResolvedValue({
        subjectResolution: { kind: 'deterministic', contactId: CONTACT_ID },
        currentContactFactEligible: true,
        canonicalCandidateContactIds: [CONTACT_ID],
        deterministicSenderContactId: CONTACT_ID,
      })
      const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease)
      expect(result).toMatchObject({ outcome: 'processed_with_units', processedUnitCount: 1 })
      expect(deps.candidateValidator.validate).toHaveBeenCalledWith(expect.objectContaining({
        candidate: expect.objectContaining({ meaning: expect.objectContaining({
          subject: { tenant_id: TENANT, object_type: 'email_thread', object_id: THREAD_ID },
          qualifiers: candidate.candidate.meaning.qualifiers,
        }) }),
        envelope: expect.objectContaining({ subjectResolution: { kind: 'unresolved', sourceParticipantRef: ACTOR } }),
      }))
    }
  )

  it('materializes an unresolved company on the thread with a typed identity limitation', async () => {
    const candidate = envelope()
    candidate.candidate.meaning.subject = { tenant_id: TENANT, object_type: 'email_thread', object_id: THREAD_ID }
    candidate.companySubjectResolution = { sourceName: 'Acme GmbH', companyId: null }
    const deps = {
      ...dependencies({ candidates: [candidate] }),
      resolveCompanySubject: vi.fn(async () => null),
    }
    vi.mocked(deps.laneBridge.buildForJob).mockResolvedValue({
      state: 'ready', lane: null,
      source: { ...preparedSource(), evidenceBases: [{ ...evidenceBasis(), promptText: 'Acme GmbH bestätigt den Termin.' }] },
    })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease)
    expect(result).toMatchObject({ outcome: 'processed_with_units', processedUnitCount: 1 })
    expect(deps.resolveCompanySubject).toHaveBeenCalledWith(TENANT, 'Acme GmbH')
    expect(deps.candidateValidator.validate).toHaveBeenCalledWith(expect.objectContaining({
      candidate: expect.objectContaining({
        meaning: expect.objectContaining({ subject: { tenant_id: TENANT, object_type: 'email_thread', object_id: THREAD_ID } }),
        limitations: [{ code: 'identity_ambiguous', detail: expect.any(String) }],
      }),
    }))
  })

  it('settles the exact commit-time semantic rollout denial as blocked policy', async () => {
    const deps = dependencies()
    vi.mocked(deps.reconciler.reconcile).mockResolvedValueOnce({
      status: 'rejected',
      operationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      reason: EMAIL_SEMANTIC_ROLLOUT_DISABLED,
    })

    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result).toMatchObject({
      outcome: 'blocked_policy',
      completed: true,
      processedUnitCount: 0,
    })
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        ...lease,
        outcome: 'blocked_policy',
        metrics: expect.objectContaining({
          processing_outcome: 'blocked_policy',
          processed_unit_count: 0,
        }),
      })
    )
  })

  it('keeps every other reconciliation rejection on the existing terminal mapping', async () => {
    const deps = dependencies()
    vi.mocked(deps.reconciler.reconcile).mockResolvedValueOnce({
      status: 'rejected',
      operationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      reason: 'EMAIL_SEMANTIC_CONTRACT_STALE',
    })

    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result).toMatchObject({
      outcome: 'failed_terminal',
      completed: true,
      processedUnitCount: 0,
    })
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'failed_terminal',
        failure: { code: 'EMAIL_CANDIDATE_RECONCILIATION_REJECTED', class: 'validation' },
      })
    )
  })

  it('fails closed as retryable when commit-time rollout infrastructure throws', async () => {
    const deps = dependencies()
    vi.mocked(deps.reconciler.reconcile).mockRejectedValueOnce(
      new Error('EMAIL_ATOMIC_UNIT_ROLLOUT_DECISION_STORE_UNAVAILABLE')
    )

    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result).toMatchObject({
      outcome: 'failed_retryable',
      completed: false,
      processedUnitCount: 0,
    })
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'failed_retryable',
        failure: { code: 'EMAIL_MATERIALIZATION_EXECUTION_FAILED', class: 'execution' },
        metrics: expect.objectContaining({
          error_code: 'EMAIL_ATOMIC_UNIT_ROLLOUT_DECISION_STORE_UNAVAILABLE',
        }),
      })
    )
  })

  it('records terminal processed-zero success for an explicit extractor abstention', async () => {
    const deps = dependencies({ candidates: [] })
    vi.mocked(deps.extractor.extract).mockResolvedValueOnce({
      status: 'completed',
      candidates: [],
      abstentionCode: 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT',
    })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result.outcome).toBe('processed_zero_units')
    expect(deps.candidateStore.intakeCandidate).not.toHaveBeenCalled()
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'processed_zero_units',
        processedUnitCount: 0,
        metrics: expect.objectContaining({
          abstention_code: 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT',
        }),
      })
    )
  })

  it('persists the positive processed-unit count with a bounded partial continuation', async () => {
    const deps = dependencies({ candidates: [envelope()] })
    vi.mocked(deps.extractor.extract).mockResolvedValueOnce({
      status: 'partial',
      candidates: [envelope()],
      continuation: continuation(),
      remainingUnitCount: 7,
      nextBatchSize: 4,
    })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result).toMatchObject({
      outcome: 'partial',
      completed: false,
      processedUnitCount: 1,
    })
    expect(result.continuation).toEqual(continuation())
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'partial',
        processedUnitCount: 1,
        continuation: { remainingUnitCount: 7, nextBatchSize: 4 },
        metrics: expect.objectContaining({ processed_unit_count: 1 }),
      })
    )
  })

  it('materializes all nine facts rather than treating the former batch size as a knowledge cap', async () => {
    const deps = dependencies({ candidates: [] })
    vi.mocked(deps.extractor.extract).mockResolvedValueOnce({
      status: 'completed',
      candidates: Array.from({ length: 9 }, () => envelope()),
    })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result.outcome).toBe('processed_with_units')
    expect(deps.candidateStore.intakeCandidate).toHaveBeenCalledTimes(9)
  })

  it.each(['partial', 'completed'] as const)(
    'keeps unknown fact totals honest and prior-unit accounting on %s settlement',
    async (status) => {
      const sourceGeneration = generation()
      const token: EmailSourceContinuation = {
        ...continuation(),
        extraction: {
          sourceObjectRefId: sourceGeneration.objectRefId,
          sourceVersion: sourceGeneration.sourceVersion,
          sourceHash: sourceGeneration.sourceHash,
          inputHash: HASH_A,
          pending: [{ start: 1, end: 2 }],
          completedSourceSpanCount: 1,
          processedUnitCount: 2,
          boundedContext: false,
        },
      }
      const deps = dependencies({ priorContinuation: token })
      vi.mocked(deps.extractor.extract).mockResolvedValueOnce(
        status === 'partial'
          ? {
              status,
              candidates: [envelope()],
              continuation: token,
              remainingUnitCount: null,
              remainingSourceSpanCount: 1,
              nextBatchSize: 1,
            }
          : { status, candidates: [envelope()] }
      )
      const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
        deps
      ).executeClaimed(lease)
      expect(result.processedUnitCount).toBe(status === 'partial' ? 1 : 3)
      expect(deps.completion.complete).toHaveBeenCalledWith(
        expect.objectContaining({
          metrics: expect.objectContaining({
            result_ids_scope: 'current_partition',
            unit_ids: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
          }),
        })
      )
      if (status === 'partial') {
        expect(result.continuation?.extraction?.processedUnitCount).toBe(3)
        expect(deps.completion.complete).toHaveBeenCalledWith(
          expect.objectContaining({
            continuation: {
              remainingUnitCount: null,
              remainingSourceSpanCount: 1,
              nextBatchSize: 1,
            },
          })
        )
      } else expect(result.outcome).toBe('processed_with_units')
    }
  )

  it.each(['completed', 'partial'] as const)(
    'keeps valid facts and all limitations across a %s partition settlement',
    async (status) => {
      const sourceGeneration = generation()
      const current = 'Current unsupported statement.'
      const batch = { count: 1, ciphertext: 'protected', nonce: 'nonce', tag: 'tag', keyVersion: 'v1' }
      const token: EmailSourceContinuation = {
        ...continuation(),
        extraction: {
          sourceObjectRefId: sourceGeneration.objectRefId,
          sourceVersion: sourceGeneration.sourceVersion,
          sourceHash: sourceGeneration.sourceHash,
          inputHash: HASH_A,
          pending: [{ start: 1, end: 2 }],
          completedSourceSpanCount: 1,
          processedUnitCount: 2,
          boundedContext: false,
          unsupportedStatementBatches: [batch],
        },
      }
      const deps = { ...dependencies({ priorContinuation: token }), protectUnsupportedStatements: vi.fn(() => batch) }
      vi.mocked(deps.extractor.extract).mockResolvedValueOnce(status === 'partial'
        ? { status, candidates: [envelope()], unsupportedStatements: [current],
            continuation: token, remainingUnitCount: null, remainingSourceSpanCount: 1, nextBatchSize: 1 }
        : { status, candidates: [envelope()], unsupportedStatements: [current] })
      const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease)
      expect(result.outcome).toBe(status === 'partial' ? 'partial' : 'processed_with_units')
      expect(deps.candidateStore.intakeCandidate).toHaveBeenCalledOnce()
      expect(deps.completion.complete).toHaveBeenCalledWith(expect.objectContaining({
        metrics: expect.objectContaining({
          unsupported_statement_count: 2,
          unsupported_statement_batches: [batch, batch],
          extraction_complete: false,
        }),
      }))
      expect(deps.protectUnsupportedStatements).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }), [current])
      expect(JSON.stringify(vi.mocked(deps.completion.complete).mock.calls)).not.toContain(current)
      if (status === 'partial') expect(result.continuation?.extraction?.unsupportedStatementBatches).toEqual([batch, batch])
    }
  )

  it('renews the prepared-work lease for the whole run and stops the keeper afterwards', async () => {
    // The calibrated 420s extraction call outlived the static claim lease and
    // five of the first nine live jobs settled PREPARED_WORK_LEASE_EXPIRED. The pipeline now
    // renews through the same keeper the chat materializer uses.
    vi.useFakeTimers()
    try {
      const deps = dependencies()
      const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
        deps
      ).executeClaimed(lease)
      expect(result.outcome).toBe('processed_with_units')
      expect(deps.leaseExtension!.extendLease).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: lease.tenantId,
          preparedJobId: lease.preparedJobId,
          workerId: lease.workerId,
          leaseGeneration: lease.leaseGeneration,
          leaseSeconds: expect.any(Number),
        })
      )
      const renewals = vi.mocked(deps.leaseExtension!.extendLease).mock.calls.length
      // The keeper is stopped: advancing time far past every renewal interval adds no calls.
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      expect(deps.leaseExtension!.extendLease).toHaveBeenCalledTimes(renewals)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['source load', 'failure settlement'] as const)(
    'keeps renewing throughout slow %s and stops only after completion', async (phase) => {
      vi.useFakeTimers()
      try {
        const deps = dependencies()
        if (phase === 'source load') {
          const claim = await deps.claims.loadClaimed(lease)
          vi.mocked(deps.claims.loadClaimed).mockImplementationOnce(async () => {
            await new Promise(resolve => setTimeout(resolve, 65_000))
            return claim
          })
        } else {
          vi.mocked(deps.extractor.preflight).mockResolvedValueOnce({
            available: false, code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE',
          })
          vi.mocked(deps.completion.complete).mockImplementationOnce(async (input) => {
            await new Promise(resolve => setTimeout(resolve, 65_000))
            return { accepted: true, outcome: input.outcome }
          })
        }
        const pending = new PreparedAtomicUnitEmailMaterializationPipelineService(deps)
          .executeClaimed(lease)
        await vi.advanceTimersByTimeAsync(65_000)
        await pending
        const renewals = vi.mocked(deps.leaseExtension!.extendLease).mock.calls.length
        expect(renewals).toBeGreaterThanOrEqual(3)
        await vi.advanceTimersByTimeAsync(65_000)
        expect(deps.leaseExtension!.extendLease).toHaveBeenCalledTimes(renewals)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('still completes without a lease-extension port (keeper is a no-op)', async () => {
    const deps = dependencies()
    delete (deps as { leaseExtension?: unknown }).leaseExtension
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)
    expect(result.outcome).toBe('processed_with_units')
  })

  it('reports unequal fingerprint meaning as an unrepresented fact rather than successful omission', async () => {
    const deps = dependencies({ candidates: [envelope(), envelope()] })
    vi.mocked(deps.reconciler.reconcile).mockResolvedValueOnce({
      status: 'rejected',
      operationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      reason: 'FINGERPRINT_COLLISION',
    })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)
    expect(result).toMatchObject({ outcome: 'failed_terminal', processedUnitCount: 0 })
    expect(deps.reconciler.reconcile).toHaveBeenCalledOnce()
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'failed_terminal',
        failure: { code: 'EMAIL_EXTRACTION_FACT_UNREPRESENTED', class: 'validation' },
      })
    )
  })

  it.each(['participant', 'basis-text'])(
    'rejects changed %s under the same generation after provider extraction and before intake',
    async (change) => {
      const deps = dependencies()
      const original = preparedSource()
      const changed =
        change === 'participant'
          ? {
              ...original,
              context: {
                ...original.context,
                participants: original.context.participants.map((participant) => ({
                  ...participant,
                  addressNorm: 'changed@example.com',
                })),
              },
            }
          : {
              ...original,
              evidenceBases: original.evidenceBases.map((basis) => ({
                ...basis,
                promptText: 'Changed prepared text',
              })),
            }
      vi.mocked(deps.laneBridge.buildForJob)
        .mockResolvedValueOnce({ state: 'ready', lane: laneResult(), source: original })
        .mockResolvedValueOnce({ state: 'ready', lane: laneResult(), source: changed })
      const transactional: PreparedAtomicUnitEmailMaterializationDependencies = {
        ...deps,
        materializationTransaction: async (run) => run({ ...deps, atomicMaterialization: true }),
      }
      const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
        transactional
      ).executeClaimed(lease)
      expect(result).toMatchObject({ outcome: 'stale_reprocess_required', processedUnitCount: 0 })
      expect(deps.extractor.extract).toHaveBeenCalledOnce()
      expect(deps.candidateStore.intakeCandidate).not.toHaveBeenCalled()
      expect(deps.completion.complete).toHaveBeenCalledOnce()
    }
  )

  it('stops before intake when source or admission identity changes after extraction', async () => {
    const deps = dependencies()
    vi.mocked(deps.claims.readCurrentFence)
      .mockResolvedValueOnce({ generation: generation(), admitted: true })
      .mockResolvedValueOnce({ generation: generation(), admitted: true })
      .mockResolvedValueOnce({
        generation: generation({ sourceHash: 'd'.repeat(64) }),
        admitted: true,
      })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result.outcome).toBe('stale_reprocess_required')
    expect(deps.candidateRecords.create).not.toHaveBeenCalled()
    expect(deps.reconciler.reconcile).not.toHaveBeenCalled()
  })

  it('rejects an extracted envelope from a different source generation', async () => {
    const staleEnvelope = {
      ...envelope(),
      sourceGeneration: generation({ sourceHash: 'd'.repeat(64) }),
    }
    const deps = dependencies({ candidates: [staleEnvelope] })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result.outcome).toBe('failed_terminal')
    expect(deps.contactAttribution.attribute).not.toHaveBeenCalled()
    expect(deps.candidateStore.intakeCandidate).not.toHaveBeenCalled()
  })

  it('records one stable content-safe code for a schema-invalid extractor envelope', async () => {
    const invalidEnvelope: EmailExtractionCandidate = {
      ...envelope(true),
      subjectResolution: { kind: 'unresolved', sourceParticipantRef: ACTOR },
    }
    const deps = dependencies({ candidates: [invalidEnvelope] })

    await expect(
      new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease)
    ).resolves.toMatchObject({ outcome: 'failed_terminal', completed: true })

    expect(deps.contactAttribution.attribute).not.toHaveBeenCalled()
    expect(deps.candidateStore.intakeCandidate).not.toHaveBeenCalled()
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        failure: { code: 'EMAIL_MATERIALIZATION_VALIDATION_FAILED', class: 'validation' },
        metrics: expect.objectContaining({ error_code: 'EMAIL_EXTRACTION_ENVELOPE_INVALID' }),
      })
    )
  })

  it('blocks before preparation when the exact effective admission fence denies the source', async () => {
    const deps = dependencies()
    vi.mocked(deps.claims.readCurrentFence).mockResolvedValueOnce({
      generation: generation(),
      admitted: false,
    })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result.outcome).toBe('blocked_policy')
    expect(deps.laneBridge.buildForJob).not.toHaveBeenCalled()
    expect(deps.extractor.extract).not.toHaveBeenCalled()
  })

  it('settles the unavailable production extraction capability before preparing source content', async () => {
    const deps = dependencies()
    vi.mocked(deps.extractor.preflight).mockResolvedValueOnce({
      available: false,
      code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE',
    })

    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result).toMatchObject({
      outcome: 'failed_terminal',
      completed: true,
      processedUnitCount: 0,
    })
    expect(deps.laneBridge.buildForJob).not.toHaveBeenCalled()
    expect(deps.assetReadiness.resolve).not.toHaveBeenCalled()
    expect(deps.extractor.extract).not.toHaveBeenCalled()
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'failed_terminal',
        failure: { code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE', class: 'execution' },
      })
    )
  })

  it('uses reusable attachment readiness without starting OCR or failing its parent message', async () => {
    const deps = dependencies({ sourceGeneration: attachmentGeneration(), candidates: [] })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result.outcome).toBe('processed_zero_units')
    expect(deps.assetReadiness.resolve).toHaveBeenCalledWith({
      tenantId: TENANT,
      assetVersionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      requirement: 'segments',
      claimedSource: {
        objectId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        objectRefId: SOURCE_REF_ID,
        sourceHash: HASH_A,
        sourceVersion: '9',
      },
    })
    expect(deps.laneBridge.buildForJob).not.toHaveBeenCalled()
  })

  it('records the actual absent visual statement without an extractor or a permanent error', async () => {
    const deps = dependencies({ sourceGeneration: attachmentGeneration(), candidates: [] })
    vi.mocked(deps.assetReadiness.resolve).mockResolvedValueOnce({
      state: 'blocked_unsupported', reason: 'EMAIL_ATTACHMENT_NO_SIGNED_OR_STAMPED_PAGE', artifactRefs: [],
    })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease)
    expect(result.outcome).toBe('processed_zero_units')
    expect(deps.extractor.extract).not.toHaveBeenCalled()
    expect(deps.completion.complete).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'processed_zero_units', processedUnitCount: 0,
      metrics: expect.objectContaining({ abstention_code: 'EMAIL_ATTACHMENT_NO_SIGNED_OR_STAMPED_PAGE' }),
    }))
  })

  it('records an unprocessable source as an abstention without pretending it is a Unit', async () => {
    const deps = dependencies({ sourceGeneration: attachmentGeneration(), candidates: [] })
    vi.mocked(deps.assetReadiness.resolve).mockResolvedValueOnce({
      state: 'blocked_unsupported', reason: 'EMAIL_ATTACHMENT_EVIDENCE_INVALID', artifactRefs: [],
    })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease)
    expect(result.outcome).toBe('processed_zero_units')
    expect(deps.extractor.extract).not.toHaveBeenCalled()
    expect(deps.completion.complete).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'processed_zero_units', metrics: expect.objectContaining({ abstention_code: 'EMAIL_ATTACHMENT_EVIDENCE_INVALID' }),
    }))
  })

  it('finishes a missing version reference with its exact reason, without provider work', async () => {
    const deps = dependencies({ sourceGeneration: attachmentGeneration(), candidates: [] })
    vi.mocked(deps.assetReadiness.resolve).mockResolvedValueOnce({
      state: 'blocked_unsupported', reason: 'EMAIL_ATTACHMENT_ASSET_VERSION_REF_MISSING', artifactRefs: [],
    })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease)
    expect(result.outcome).toBe('processed_zero_units')
    expect(deps.extractor.extract).not.toHaveBeenCalled()
    expect(deps.completion.complete).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'processed_zero_units', metrics: expect.objectContaining({ abstention_code: 'EMAIL_ATTACHMENT_ASSET_VERSION_REF_MISSING' }),
    }))
  })

  it('keeps unavailable attachment preparation partial and independent', async () => {
    const deps = dependencies({ sourceGeneration: attachmentGeneration(), candidates: [] })
    vi.mocked(deps.assetReadiness.resolve).mockResolvedValueOnce({
      state: 'in_progress',
      reason: 'matching_preparation_in_progress',
      artifactRefs: ['asset_processing_job:1'],
    })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result.outcome).toBe('partial')
    expect(deps.extractor.extract).not.toHaveBeenCalled()
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'partial' })
    )
  })

  it('surfaces stale attachment preparation through the stale outcome seam', async () => {
    const deps = dependencies({ sourceGeneration: attachmentGeneration(), candidates: [] })
    vi.mocked(deps.assetReadiness.resolve).mockResolvedValueOnce({
      state: 'stale',
      reason: 'source_version_changed',
      artifactRefs: [],
    })
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result.outcome).toBe('stale_reprocess_required')
    expect(deps.extractor.extract).not.toHaveBeenCalled()
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'stale_reprocess_required' })
    )
  })

  it('maps explicit retryable and terminal extractor failures through the outcome seam', async () => {
    const retryable = dependencies({ candidates: [] })
    vi.mocked(retryable.extractor.extract).mockResolvedValueOnce({
      status: 'failed_retryable',
      code: 'provider_timeout',
      failureClass: 'timeout',
    })
    await expect(
      new PreparedAtomicUnitEmailMaterializationPipelineService(retryable).executeClaimed(lease)
    ).resolves.toMatchObject({ outcome: 'failed_retryable', completed: false })
    expect(retryable.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'failed_retryable',
        failure: { code: 'PROVIDER_TIMEOUT', class: 'timeout' },
      })
    )

    const terminal = dependencies({ candidates: [] })
    vi.mocked(terminal.extractor.extract).mockResolvedValueOnce({
      status: 'failed_terminal',
      code: 'unsupported_payload',
      failureClass: 'validation',
    })
    await expect(
      new PreparedAtomicUnitEmailMaterializationPipelineService(terminal).executeClaimed(lease)
    ).resolves.toMatchObject({ outcome: 'failed_terminal', completed: true })
  })

  it('reports the effective terminal outcome when completion exhausts a retry', async () => {
    const deps = dependencies({ candidates: [] })
    vi.mocked(deps.extractor.extract).mockResolvedValueOnce({
      status: 'failed_retryable',
      code: 'provider_timeout',
      failureClass: 'timeout',
    })
    vi.mocked(deps.completion.complete).mockResolvedValueOnce({
      accepted: true,
      outcome: 'failed_terminal',
    })

    await expect(
      new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease)
    ).resolves.toMatchObject({ outcome: 'failed_terminal', completed: true })
  })

  it('passes the validated claimed continuation into extraction', async () => {
    const priorContinuation = continuation()
    const deps = dependencies({ candidates: [], priorContinuation })

    await new PreparedAtomicUnitEmailMaterializationPipelineService(deps).executeClaimed(lease)

    expect(deps.extractor.extract).toHaveBeenCalledWith(
      expect.objectContaining({ continuation: priorContinuation })
    )
  })

  it('rejects Contact IDs that canonical attribution did not supply', async () => {
    const deps = dependencies({ candidates: [envelope(true)] })
    vi.mocked(deps.contactAttribution.attribute).mockRejectedValueOnce(
      new EmailContactAttributionError('EMAIL_CONTACT_ID_NOT_SUPPLIED_BY_RESOLVER')
    )
    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result.outcome).toBe('failed_terminal')
    expect(deps.candidateStore.intakeCandidate).not.toHaveBeenCalled()
  })

  it('a mail whose source is not prepared yet waits: no model call, no terminal failure (F50)', async () => {
    const deps = dependencies()
    vi.mocked(deps.laneBridge.buildForJob).mockResolvedValue(null)

    const result = await new PreparedAtomicUnitEmailMaterializationPipelineService(
      deps
    ).executeClaimed(lease)

    expect(result).toMatchObject({ outcome: 'failed_retryable', completed: false })
    expect(deps.extractor.extract).not.toHaveBeenCalled()
    expect(deps.completion.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'failed_retryable',
        failure: { code: 'EMAIL_SOURCE_NOT_PREPARED', class: 'execution' },
        budgetHold: { resumeAt: null, reason: 'EMAIL_SOURCE_NOT_PREPARED' },
      })
    )
  })
})


describe('1.69 email replacement through the canonical reconciler', () => {
  const checkedAt = new Date('2026-11-18T00:00:00.000Z')
  const digest = (value: string) => ({ algorithm: 'HMAC-SHA-256' as const,
    contractVersion: 1, keyVersion: 1, value: stableHash('test-email-digest', value) })
  const fingerprints = {
    headKey: async (input: unknown) => digest(JSON.stringify(input)),
    cardinalityKeyHash: async (_tenantId: string, _namespace: string, key: string) => digest(key),
    operationOutcomeHash: async () => digest('outcome'),
    outboxEventHash: async () => digest('outbox'),
  }

  function mailRecord(index: number, value: string): AtomicUnitCandidateRecord {
    const object = { objectRefId: stableOperationId('test-mail-ref', index),
      objectType: 'email_message' as const, objectId: stableOperationId('test-mail', index) }
    const source = { object, sourceVersion: '1', sourceHash: HASH_A,
      addressHash: stableHash('test-source-address', index), role: 'derivation' as const,
      policyVersion: 1, sensitivity: 'internal' as const, observedAt: checkedAt,
      policySnapshot: { visible: true, no_ai_usage: false } }
    return {
      id: stableOperationId('test-email-candidate', index), tenantId: TENANT, workspaceKey: WORKSPACE,
      schemaVersion: 1, status: 'pending', statusVersion: 0,
      producerIdempotencyKey: stableHash('test-producer', index),
      semanticFingerprint: stableHash('test-semantic', { index, value }),
      canonicalMeaningHash: stableHash('test-meaning', value),
      subject: { objectRefId: THREAD_REF_ID, objectType: 'email_thread', objectId: THREAD_ID },
      primaryScope: object, unitType: 'constraint', labelKey: 'email.stated_constraint',
      labelSchemaVersion: 1, valueType: 'string', value: { type: 'string', value },
      qualifierSchemaVersion: 1, qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} }, observedAt: new Date('2026-11-17T10:00:00.000Z'),
      extractorKind: 'model', extractorVersion: 'test', supportProposal: 'supported',
      persistenceIntent: 'object_scoped', proposalReasonCode: 'model_extraction', limitations: {},
      sensitivity: 'internal', inheritedPolicy: {}, trustTier: 'connected_provider',
      sourceSetHash: stableHash('test-sources', index), evidenceSetHash: stableHash('test-evidence', index),
      fingerprintContractVersion: 1, sources: [source], evidence: [{ ...source,
        role: 'supporting', locatorType: 'text_span', locator: { start: 0, end: value.length },
        visibilityScope: 'tenant', trustTier: 'connected_provider' }],
      originFence: { originRunId: JOB, terminalArtifactId: object.objectRefId,
        terminalSequence: index, cancellationVersion: 0, ownershipEpoch: 1 },
      originRunId: JOB, expiresAt: new Date('2026-11-19T00:00:00.000Z'), createdAt: checkedAt,
    }
  }

  function memory() {
    const units = new Map<string, AtomicUnitRecord>()
    const heads = new Map<string, AtomicUnitHeadRecord>()
    const transitions: AtomicUnitTransitionRecord[] = []
    const assessments: AtomicUnitAssessmentRecord[] = []
    const evidence = new Map<string, Set<string>>()
    let candidate: AtomicUnitCandidateRecord
    const transaction = {
      getCandidate: async (id: string) => id === candidate.id ? candidate : undefined,
      getMaterialization: async () => undefined,
      recordMaterialization: async () => 'inserted' as const,
      compareAndSetCandidateStatus: async () => true,
      getOriginFence: async () => candidate.originFence,
      getSourcePolicy: async (_tenantId: string, _workspace: string, source: AtomicUnitCandidateRecord['sources'][number]) => ({
        exists: true, visible: true, deleted: false, noAiUsage: false,
        policyVersion: source.policyVersion, sourceVersion: source.sourceVersion, sourceHash: source.sourceHash,
      }),
      getUnit: async (id: string) => units.get(id),
      findEligibleUnitByFingerprint: async (input: { semanticFingerprint: string }) =>
        [...units.values()].find(unit => unit.semanticFingerprint === input.semanticFingerprint),
      insertUnit: async (unit: AtomicUnitRecord) => { units.set(unit.id, unit); return 'inserted' as const },
      appendTransition: async (transition: AtomicUnitTransitionRecord) => { transitions.push(transition); return 'inserted' as const },
      nextTransitionSequence: async (id: string) => transitions.filter(row => row.unitId === id).length + 1,
      appendDerivation: async () => 'inserted' as const,
      appendEvidence: async (input: { unitId: string; evidence: { addressHash: string } }) => {
        const addresses = evidence.get(input.unitId) ?? new Set<string>()
        addresses.add(input.evidence.addressHash)
        evidence.set(input.unitId, addresses)
        return 'inserted' as const
      },
      getAssessmentByOperation: async () => undefined,
      appendAssessment: async (assessment: AtomicUnitAssessmentRecord) => { assessments.push(assessment); return 'inserted' as const },
      getHead: async (key: AtomicUnitHeadRecord['key']) => heads.get(key.headKeyHash),
      compareAndSetHead: async (input: Parameters<AtomicUnitTransaction['compareAndSetHead']>[0]) => {
        const head = heads.get(input.key.headKeyHash)
        if ((head?.headVersion ?? 0) !== input.expectedVersion) return undefined
        const next = { key: input.key, headVersion: input.expectedVersion + 1, ...input.next }
        heads.set(input.key.headKeyHash, next)
        return next
      },
    } satisfies Partial<AtomicUnitTransaction>
    const adapter = { transaction: async <T>(work: (tx: AtomicUnitTransaction) => Promise<T>) =>
      work(transaction as AtomicUnitTransaction) } as AtomicUnitPersistenceAdapter
    return { units, heads, transitions, assessments, evidence,
      async reconcile(record: AtomicUnitCandidateRecord, replacement?: EmailSemanticReplacement) {
        candidate = mergeEmailSameAsRecord(record, replacement)
        const registry = await createEmailSemanticRegistryResolution(
          fingerprints as Parameters<typeof createEmailSemanticRegistryResolution>[0], candidate, replacement)
        return new AtomicUnitReconciler(new AtomicUnitStore(adapter), { resolve: () => registry },
          { revalidateForCommit: async () => ({ eligible: true, reasonCode: 'VALID_TEST_SOURCE' }) },
          { resolve: async () => resolveEmailSemanticAuthority(candidate, replacement) },
          { fingerprints, now: () => checkedAt }).reconcile(candidate.id)
      },
    }
  }

  function replacement(target: AtomicUnitRecord, head: AtomicUnitHeadRecord,
    relation: 'updates' | 'same_as', incomingSourceAt?: Date): EmailSemanticReplacement {
    return { target, head, incomingSourceAt, verdict: decideKnowledgeReplacement({
      relation, incomingAuthority: 'source_explicit', targetAuthority: 'source_explicit',
      incomingSourceAt, targetSourceAt: target.observedAt,
    }) }
  }

  async function reportReconciliation(
    result: Awaited<ReturnType<AtomicUnitReconciler['reconcile']>>,
    record: AtomicUnitCandidateRecord,
    read: Awaited<ReturnType<GovernedEmailAtomicUnitRuntime['readReplacement']>>
  ) {
    const runtime = new GovernedEmailAtomicUnitRuntime({} as ConstructorParameters<typeof GovernedEmailAtomicUnitRuntime>[0])
    runtime['components'] = { fingerprints } as unknown as NonNullable<GovernedEmailAtomicUnitRuntime['components']>
    runtime['registry'].set(record.id, {
      sourceFamily: 'email_message',
      replacement: read.replacement,
      replacementExit: read.exit,
      resolution: await createEmailSemanticRegistryResolution(
        fingerprints as Parameters<typeof createEmailSemanticRegistryResolution>[0], record, read.replacement),
    })
    const canonical = vi.spyOn(AtomicUnitReconciler.prototype, 'reconcile').mockResolvedValueOnce(result)
    try {
      return await runtime.reconcile(record.id)
    } finally {
      canonical.mockRestore()
    }
  }

  it('Reports an unoffered target without looking it up and keeps the new assertion', async () => {
    const selectFrom = vi.fn()
    const db = { isTransaction: true, selectFrom } as unknown as ConstructorParameters<typeof GovernedEmailAtomicUnitRuntime>[0]
    const runtime = new GovernedEmailAtomicUnitRuntime(db)
    const state = memory()
    const first = await state.reconcile(mailRecord(1, 'TEST deadline: 15.11.2026'))
    const candidate = mailRecord(2, 'TEST deadline: 30.11.2026')
    const claim = { ...lease, sourceGeneration: generation() }

    // The compiler/schema strip invalid refs on the ordinary path. Exercise the
    // runtime's defensive check without weakening either existing check.
    const read = await runtime['readReplacement'](claim, {
      ...envelope(), relation: 'updates', target_unit_id: first.unitId, offered_unit_ids: [],
    }, candidate, {} as Parameters<GovernedEmailAtomicUnitRuntime['readReplacement']>[3])

    expect(read).toEqual({ exit: 'target_not_offered' })
    expect(selectFrom).not.toHaveBeenCalled()
    const second = await state.reconcile(candidate, read.replacement)
    expect(second.outcome).toBe('activated')
    await expect(reportReconciliation(second, candidate, read))
      .resolves.toMatchObject({ status: 'materialized', replacementOutcome: 'target_not_offered' })
    expect(second.unitId).not.toBe(first.unitId)
    expect(state.units.size).toBe(2)
    expect(state.transitions.some(row => row.nextState === 'superseded')).toBe(false)
  })

  it('supersedes and links the old deadline; the third mail adds only a second evidence row', async () => {
    const state = memory()
    const first = await state.reconcile(mailRecord(1, 'TEST deadline: 15.11.2026'))
    const oldUnit = state.units.get(first.unitId!)!
    const oldHead = [...state.heads.values()].find(head => head.currentUnitId === oldUnit.id)!
    const updateRecord = mailRecord(2, 'TEST deadline moved to 30.11.2026')
    const update = replacement(oldUnit, oldHead, 'updates', new Date('2026-11-17T11:00:00.000Z'))
    const second = await state.reconcile(updateRecord, update)
    expect(second.outcome).toBe('activated')
    await expect(reportReconciliation(second, updateRecord, { replacement: update }))
      .resolves.toMatchObject({ status: 'materialized', replacementOutcome: 'superseded' })
    expect(state.transitions.find(row => row.unitId === oldUnit.id && row.nextState === 'superseded'))
      .toMatchObject({ supersedingUnitId: second.unitId, transitionType: 'source_update',
        reasonCode: 'source_update', actorType: 'deterministic_runtime' })
    const newUnit = state.units.get(second.unitId!)!
    const newHead = [...state.heads.values()].find(head => head.currentUnitId === newUnit.id)!
    const confirmationRecord = mailRecord(3, 'TEST deadline is now November 30')
    const confirmation = replacement(newUnit, newHead, 'same_as', new Date('2026-11-17T12:00:00.000Z'))
    const third = await state.reconcile(confirmationRecord, confirmation)
    expect(third).toMatchObject({ outcome: 'duplicate_merged', unitId: second.unitId })
    await expect(reportReconciliation(third, confirmationRecord, { replacement: confirmation }))
      .resolves.toMatchObject({ status: 'materialized', replacementOutcome: 'merged' })
    expect(state.units.size).toBe(2)
    expect(state.units.get(first.unitId!)).toEqual(oldUnit)
    expect(state.evidence.get(second.unitId!)?.size).toBe(2)
    expect([...state.heads.values()].map(head => head.currentUnitId)).toEqual([second.unitId])
  })

  it('normalizes a correction to the target kind while retaining the new mail and value', async () => {
    const state = memory()
    const first = await state.reconcile(mailRecord(1, 'TEST deadline: 15.11.2026'))
    const target = state.units.get(first.unitId!)!
    const head = [...state.heads.values()][0]!
    const update = replacement(target, head, 'updates', new Date('2026-11-17T11:00:00.000Z'))
    const original = atomicCandidate()
    const correction: AtomicUnitCandidateV1 = { ...original, meaning: { ...original.meaning,
      label: { key: 'email.correction', version: 1 }, unit_type: 'correction',
      value: { type: 'string', value: 'TEST deadline moved to 30.11.2026' },
    } }
    const normalized = normalizeEmailUpdateCandidate(correction, update)!
    expect(normalized.meaning).toMatchObject({ label: { key: 'email.stated_constraint', version: 1 },
      unit_type: 'constraint', value: correction.meaning.value, qualifiers: target.qualifiers })
    expect(normalized.source_refs).toEqual(correction.source_refs)
    expect(normalized.evidence_refs).toEqual(correction.evidence_refs)
    expect(correction.meaning.label.key).toBe('email.correction')
    const second = await state.reconcile({ ...mailRecord(2, 'TEST deadline moved to 30.11.2026'),
      labelKey: normalized.meaning.label.key, unitType: normalized.meaning.unit_type,
      qualifiers: normalized.meaning.qualifiers,
    }, update)
    expect(state.transitions.find(row => row.unitId === target.id && row.nextState === 'superseded'))
      .toMatchObject({ supersedingUnitId: second.unitId, reasonCode: 'source_update' })
  })

  it('does not coerce an incompatible incoming value to the target kind', async () => {
    const state = memory()
    const first = await state.reconcile(mailRecord(1, 'TEST deadline: 15.11.2026'))
    const target = state.units.get(first.unitId!)!
    const update = replacement(target, [...state.heads.values()][0]!, 'updates')
    const original = atomicCandidate()
    const incompatible: AtomicUnitCandidateV1 = { ...original, meaning: { ...original.meaning,
      value: { type: 'boolean', value: true },
    } }
    expect(normalizeEmailUpdateCandidate(incompatible, update)).toBeUndefined()
    expect(state.transitions.some(row => row.nextState === 'superseded')).toBe(false)
  })

  it.each([new Date('2026-11-17T09:00:00.000Z'), undefined])(
    'keeps both deadlines when an update has an older or missing mail date (%s)', async incomingSourceAt => {
      const state = memory()
      const first = await state.reconcile(mailRecord(1, 'TEST deadline: 15.11.2026'))
      const target = state.units.get(first.unitId!)!
      const head = [...state.heads.values()][0]!
      const second = await state.reconcile(mailRecord(2, 'TEST deadline: 30.11.2026'),
        replacement(target, head, 'updates', incomingSourceAt))
      expect(second.outcome).toBe('activated')
      expect(state.units.size).toBe(2)
      expect([...state.heads.values()].map(row => row.currentUnitId).sort()).toEqual([first.unitId, second.unitId].sort())
      expect(state.transitions.filter(row => row.nextState === 'superseded')).toHaveLength(0)
      expect(state.assessments.find(row => row.unitId === second.unitId)?.limitations).toContain('POSSIBLY_OUTDATED')
    })

  it('stores an admitted statement independently when target validation provides no replacement', async () => {
    const state = memory()
    const first = await state.reconcile(mailRecord(1, 'TEST deadline: 15.11.2026'))
    const second = await state.reconcile(mailRecord(2, 'TEST deadline: 30.11.2026'))
    expect(state.units.size).toBe(2)
    expect(second.outcome).toBe('activated')
    expect([...state.heads.values()].map(head => head.currentUnitId).sort()).toEqual([first.unitId, second.unitId].sort())
    expect(state.transitions.some(row => row.nextState === 'superseded')).toBe(false)
  })
})
