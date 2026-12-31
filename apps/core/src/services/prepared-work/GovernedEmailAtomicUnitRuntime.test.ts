import { describe, expect, it, vi } from 'vitest'

import {
  AtomicUnitFingerprintService,
  type EncryptedTenantFingerprintKey,
} from '../atomic-units/AtomicUnitFingerprintService'
import { Aes256GcmFingerprintKeyEncryptionBoundary } from '../atomic-units/AtomicUnitFingerprintKeyInfrastructure'
import { validateAtomicUnitCandidate } from '../atomic-units/AtomicUnitCandidateValidator'
import type {
  AtomicUnitEffectiveRollout,
  AtomicUnitRolloutKey,
} from '../atomic-units/AtomicUnitRolloutService'
import {
  AtomicUnitCandidateV1Schema,
  evidenceRefAddress,
  objectRefAddress,
} from '../atomic-units/AtomicUnitTypes'
import {
  deriveEmailSourceParticipantRef,
  deriveEmailThreadIndependenceGroupId,
  EmailExtractionCandidateSchema,
  EmailSemanticSourceGenerationSchema,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { EmailAtomicUnitEvidenceMapper } from '../semantic-memory/sources/EmailAtomicUnitEvidenceMapper'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import { requiredEmailCandidateObservedAt } from './GovernedEmailAtomicUnitPolicy'
import {
  createGovernedEmailSemanticEvidenceValidationContext,
  createGovernedEmailVisualEvidenceValidationContext,
  governedEmailAtomicUnitCell,
  revalidateGovernedEmailRolloutAtCommit,
  validateGovernedEmailVisualContract,
} from './GovernedEmailAtomicUnitRuntime'
import {
  EMAIL_SEMANTIC_ROLLOUT_DISABLED,
  type PreparedAtomicUnitEmailMaterializationClaim,
  type PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const JOB_ID = '22222222-2222-4222-8222-222222222222'
const SOURCE_REF_ID = '33333333-3333-4333-8333-333333333333'
const ATTACHMENT_ID = '44444444-4444-4444-8444-444444444444'
const MESSAGE_ID = '55555555-5555-4555-8555-555555555555'
const ASSET_VERSION_ID = '66666666-6666-4666-8666-666666666666'
const PAGE_ID = '77777777-7777-4777-8777-777777777777'
const THREAD_REF_ID = '88888888-8888-4888-8888-888888888888'
const PARTICIPANT = deriveEmailSourceParticipantRef({
  tenantId: TENANT_ID,
  sourceProvider: 'fixture',
  externalParticipantKey: 'sender@example.test',
})
const HASH = 'a'.repeat(64)
const PAGE_HASH = 'b'.repeat(64)
const POLICY_HASH = 'c'.repeat(64)

interface VisualContractFailureChange {
  readonly value?: string
  readonly label?: string
  readonly producer?: string
  readonly contact?: boolean
  readonly pageId?: string
}

const VISUAL_CONTRACT_FAILURE_CASES: readonly (readonly [string, VisualContractFailureChange])[] = [
  ['negative visual state', { value: 'unsigned_in_inspected_version' }],
  ['unregistered visual label', { label: 'document.document_type' }],
  ['model producer', { producer: 'model' }],
  ['Contact subject', { contact: true }],
  ['unbounded page', { pageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }],
]

function fixture() {
  const sourceGeneration = EmailSemanticSourceGenerationSchema.parse({
    schema: 'sara.email-semantic-source-generation.v1',
    tenantId: TENANT_ID,
    workspaceKey: '00000000-0000-0000-0000-000000000000',
    scopeKind: 'tenant',
    ownerUserId: null,
    objectRefId: SOURCE_REF_ID,
    sourceFamily: 'email_attachment',
    sourceObjectType: 'email_attachment',
    sourceObjectId: ATTACHMENT_ID,
    sourceHash: HASH,
    sourceVersion: '1',
    processingRevision: HASH,
    observedAt: '2026-08-07T10:00:00.000Z',
    recordedAt: '2026-08-07T10:00:00.000Z',
    deleted: false,
    noAiUsage: false,
    admissionPolicyHash: POLICY_HASH,
    admissionPolicyRevision: `rules.sha256:${POLICY_HASH}`,
    processingOutcome: 'processing',
    parentMessageObjectId: MESSAGE_ID,
    providerAttachmentId: 'provider-attachment-1',
    attachmentChecksum: HASH,
    assetVersionObjectId: ASSET_VERSION_ID,
    assetVersionTextHash: PAGE_HASH,
  })
  const candidate = AtomicUnitCandidateV1Schema.parse({
    id: '99999999-9999-4999-8999-999999999999',
    tenant_id: TENANT_ID,
    state: 'pending',
    meaning: {
      subject: { tenant_id: TENANT_ID, object_type: 'asset_version', object_id: ASSET_VERSION_ID },
      label: { key: 'document.signature_state', version: 1 },
      unit_type: 'observation',
      value: { type: 'enum', value: 'visibly_signed' },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
    },
    scopes: {
      primary: {
        class: 'object',
        ref: { tenant_id: TENANT_ID, object_type: 'asset_version', object_id: ASSET_VERSION_ID },
      },
      additional: [],
    },
    source_refs: [
      {
        object: { tenant_id: TENANT_ID, object_type: 'email_attachment', object_id: ATTACHMENT_ID },
        source_version: '1',
        source_hash: HASH,
        locator: { type: 'whole_object' },
        role: 'contextual',
        observed_at: '2026-08-07T10:00:00.000Z',
        visibility_scope: 'tenant',
        sensitivity: 'normal',
        trust_tier: 'connected_provider',
        allowed_use: ['candidate_generation', 'audit'],
      },
    ],
    evidence_refs: [
      {
        object: { tenant_id: TENANT_ID, object_type: 'asset_version', object_id: ASSET_VERSION_ID },
        source_version: '1',
        source_hash: PAGE_HASH,
        locator: {
          type: 'document_page',
          page_ref: {
            tenant_id: TENANT_ID,
            object_type: 'prepared_document_page',
            object_id: PAGE_ID,
          },
        },
        role: 'supporting',
        observed_at: '2026-08-07T10:00:00.000Z',
        visibility_scope: 'tenant',
        sensitivity: 'normal',
        trust_tier: 'connected_provider',
        allowed_use: ['candidate_generation', 'audit'],
      },
    ],
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'deterministic' },
    persistence_intent: 'object_scoped',
    origin: { kind: 'deterministic', key: 'email.attachment.visual-state', version: '1' },
    semantic_fingerprint: '0'.repeat(64),
    idempotency_key: 'email-attachment-visual:fixture',
    reason_code: 'deterministic_extraction',
    limitations: [],
  })
  const envelope = EmailExtractionCandidateSchema.parse({
    schema: 'sara.email-extraction-candidate.v1',
    candidate,
    sourceGeneration,
    evidence: [
      {
        kind: 'page',
        attachmentRef: {
          tenant_id: TENANT_ID,
          object_type: 'email_attachment',
          object_id: ATTACHMENT_ID,
        },
        assetVersionRef: {
          tenant_id: TENANT_ID,
          object_type: 'asset_version',
          object_id: ASSET_VERSION_ID,
        },
        pageRef: {
          tenant_id: TENANT_ID,
          object_type: 'prepared_document_page',
          object_id: PAGE_ID,
        },
        pageNumber: 1,
        textHash: PAGE_HASH,
      },
    ],
    authorship: {
      kind: 'authored',
      sourceActorRef: PARTICIPANT,
      attributedParticipantRef: null,
    },
    subjectResolution: null,
    independenceGroupId: deriveEmailThreadIndependenceGroupId({
      tenantId: TENANT_ID,
      threadObjectRefId: THREAD_REF_ID,
    }),
    admissionPolicyRevision: sourceGeneration.admissionPolicyRevision,
    admissionPolicyHash: sourceGeneration.admissionPolicyHash,
  })
  const pageEvidence = envelope.evidence[0]
  if (!pageEvidence || pageEvidence.kind !== 'page') {
    throw new Error('TEST_VISUAL_PAGE_EVIDENCE_MISSING')
  }
  const evidenceObservedAt = sourceGeneration.observedAt
  if (!evidenceObservedAt) throw new Error('TEST_VISUAL_OBSERVED_AT_MISSING')
  const evidenceBasis = {
    evidence: pageEvidence,
    authorship: envelope.authorship,
    sourceVersions: [
      {
        object: pageEvidence.attachmentRef,
        sourceVersion: sourceGeneration.sourceVersion,
      },
      { object: pageEvidence.assetVersionRef, sourceVersion: '1' },
      { object: pageEvidence.pageRef, sourceVersion: '1' },
    ],
    sensitivity: 'normal' as const,
    observedAt: evidenceObservedAt,
  }
  const claim: PreparedAtomicUnitEmailMaterializationClaim = {
    preparedJobId: JOB_ID,
    tenantId: TENANT_ID,
    workerId: 'worker-1',
    leaseGeneration: 1,
    sourceGeneration,
  }
  const preparedSource = {
    expectedIndependenceGroupId: envelope.independenceGroupId,
    evidenceBases: [evidenceBasis],
    context: {
      sourceProvider: 'fixture',
      participants: [
        {
          sourceParticipantRef: PARTICIPANT,
          addressNorm: 'sender@example.test',
          canonicalContactObjectRefIds: [],
        },
      ],
      metadata: {
        asset_version_id: ASSET_VERSION_ID,
        current_visual_pages: [
          {
            page_id: PAGE_ID,
            status: 'visibly_signed',
            scope: 'page',
            source_hash: PAGE_HASH,
          },
        ],
      },
    },
  } satisfies PreparedEmailMaterializationSource
  return { claim, envelope, preparedSource, candidate }
}

describe('governed email Atomic Unit visual contract', () => {
  it('accepts only the deterministic positive current-page attachment cell', () => {
    expect(validateGovernedEmailVisualContract(fixture())).toEqual({ ok: true })
  })

  it('keeps mapped visual provenance coherent through governed keyed validation', async () => {
    const input = fixture()
    const pageEvidence = input.envelope.evidence[0]
    if (!pageEvidence || pageEvidence.kind !== 'page') {
      throw new Error('TEST_VISUAL_PAGE_EVIDENCE_MISSING')
    }
    const mapped = new EmailAtomicUnitEvidenceMapper().map({
      envelope: input.envelope,
      bases: input.preparedSource.evidenceBases,
      expectedIndependenceGroupId: input.preparedSource.expectedIndependenceGroupId,
    })
    expect(mapped.candidate.source_refs).toMatchObject([
      {
        object: pageEvidence.attachmentRef,
        source_version: input.claim.sourceGeneration.sourceVersion,
        locator: { type: 'whole_object' },
        role: 'contextual',
      },
    ])
    expect(mapped.candidate.evidence_refs).toMatchObject([
      {
        object: pageEvidence.assetVersionRef,
        source_version: '1',
        source_hash: PAGE_HASH,
        locator: { type: 'document_page', page_ref: pageEvidence.pageRef },
        role: 'supporting',
      },
    ])
    expect(
      validateGovernedEmailVisualContract({
        ...input,
        envelope: mapped,
        candidate: mapped.candidate,
      })
    ).toEqual({ ok: true })

    const fingerprints = testFingerprintService()
    await fingerprints.provisionTenantKey(TENANT_ID, 'test-kek-v1')
    const observedAt = input.claim.sourceGeneration.observedAt
    if (!observedAt) throw new Error('TEST_VISUAL_OBSERVED_AT_MISSING')
    const sourceRef = {
      ...mapped.candidate.source_refs[0]!,
      source_hash: HASH,
      observed_at: observedAt,
    }
    const evidenceRef = {
      ...mapped.candidate.evidence_refs[0]!,
      source_hash: PAGE_HASH,
      observed_at: observedAt,
      role: 'visual_confirmation' as const,
    }
    const meaning = { ...mapped.candidate.meaning, observed_at: observedAt }
    const fingerprint = await fingerprints.semanticFingerprint({
      tenantId: TENANT_ID,
      workspaceKey: input.claim.sourceGeneration.workspaceKey,
      primaryScope: mapped.candidate.scopes.primary,
      meaning,
    })
    const candidate = AtomicUnitCandidateV1Schema.parse({
      ...mapped.candidate,
      meaning,
      source_refs: [sourceRef],
      evidence_refs: [evidenceRef],
      semantic_fingerprint: fingerprint.value,
    })
    const knownRefs = new Set([
      objectRefAddress(candidate.meaning.subject),
      objectRefAddress(candidate.scopes.primary.ref),
      objectRefAddress(sourceRef.object),
      objectRefAddress(evidenceRef.object),
      objectRefAddress(pageEvidence.pageRef),
    ])
    const evidenceContext = createGovernedEmailVisualEvidenceValidationContext(
      [sourceRef, evidenceRef],
      [
        { sourceHash: HASH, noAiUsage: false },
        { sourceHash: PAGE_HASH, noAiUsage: false },
      ]
    )
    expect(evidenceContext).toMatchObject({
      [evidenceRefAddress(sourceRef)]: { visual_inspection_complete: true },
      [evidenceRefAddress(evidenceRef)]: { visual_inspection_complete: true },
    })
    const validation = validateAtomicUnitCandidate(candidate, {
      expected_tenant_id: TENANT_ID,
      mode: 'activation',
      subject_resolution: 'resolved',
      scope_resolution: 'resolved',
      known_refs: knownRefs,
      evidence: evidenceContext,
      coverage: 'complete',
      confirmation: 'system_confirmed',
      temporal_applicability: 'current',
      actor_competent: true,
      policy_gate_satisfied: true,
      authority_tied: false,
      canonical_state_current: false,
    })
    if (!validation.ok) throw new Error(validation.reasons.join(','))
    expect(validation).toMatchObject({ ok: true })
  })

  it('uses the latest normalized observation as the deterministic record timestamp', () => {
    const input = fixture()
    input.candidate.meaning.observed_at = '2026-08-07T10:00:00.000Z'
    input.candidate.source_refs[0]!.observed_at = '2026-08-07T10:05:00.000Z'

    expect(requiredEmailCandidateObservedAt(input.candidate)).toBe('2026-08-07T10:05:00.000Z')
  })

  it('fails closed when a referenced observation timestamp is missing', () => {
    const input = fixture()
    input.candidate.source_refs[0]!.observed_at = undefined

    expect(() => requiredEmailCandidateObservedAt(input.candidate)).toThrowError(
      'EMAIL_ATOMIC_UNIT_OBSERVED_AT_MISSING'
    )
  })

  it.each(VISUAL_CONTRACT_FAILURE_CASES)('fails closed for %s', (_name, change) => {
    const input = fixture()
    if (change.value) {
      input.candidate.meaning.value = { type: 'enum', value: change.value }
    }
    if (change.label) input.candidate.meaning.label = { key: change.label, version: 1 }
    if (change.producer) {
      input.candidate.origin = {
        kind: 'model',
        key: 'email.attachment.visual-state',
        version: '1',
        model_provider: 'fixture',
        model_name: 'forbidden',
        prompt_version: 'forbidden',
      }
    }
    if (change.contact) {
      input.envelope.subjectResolution = {
        kind: 'unresolved',
        sourceParticipantRef: PARTICIPANT,
      }
    }
    if (change.pageId) {
      input.preparedSource.context.metadata.current_visual_pages = [
        {
          page_id: change.pageId,
          status: 'visibly_signed',
          scope: 'page',
          source_hash: PAGE_HASH,
        },
      ]
    }
    expect(validateGovernedEmailVisualContract(input)).toMatchObject({ ok: false })
  })
})

describe('governed email Atomic Unit semantic runtime context', () => {
  it('dispatches attachments to visual policy and message/thread sources to semantic policy', () => {
    expect(governedEmailAtomicUnitCell('email_attachment')).toBe('visual')
    expect(governedEmailAtomicUnitCell('email_message')).toBe('semantic')
    expect(governedEmailAtomicUnitCell('email_thread')).toBe('semantic')
  })

  it('marks exact clean-text lineage current without claiming visual inspection', () => {
    const ref = fixture().candidate.source_refs[0]!
    expect(
      createGovernedEmailSemanticEvidenceValidationContext(
        [ref],
        [{ sourceHash: HASH, noAiUsage: false }]
      )
    ).toEqual({
      [evidenceRefAddress(ref)]: {
        source_class: 'source_explicit',
        freshness: 'current',
        source_lineage: HASH,
        no_ai_usage: false,
        locator_valid: true,
      },
    })
  })

  it.each([
    ['email_message', EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY.email_message],
    ['email_thread', EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY.email_thread],
  ] as const)(
    'revalidates the exact %s materializer rollout under the commit transaction',
    async (sourceFamily, capabilityId) => {
      const lockAndReadMaterializationAllowed = vi.fn(async (key: Readonly<AtomicUnitRolloutKey>) =>
        effectiveRollout(key, true)
      )

      await expect(
        revalidateGovernedEmailRolloutAtCommit({
          transaction: { lockAndReadMaterializationAllowed },
          tenantId: TENANT_ID,
          sourceFamily,
        })
      ).resolves.toBeNull()
      expect(lockAndReadMaterializationAllowed).toHaveBeenCalledWith({
        tenant_id: TENANT_ID,
        capability_id: capabilityId,
        capability_version: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
      })
    }
  )

  it('abstains with the exact governed reason when semantic materialization is disabled', async () => {
    const lockAndReadMaterializationAllowed = vi.fn(async (key: Readonly<AtomicUnitRolloutKey>) =>
      effectiveRollout(key, false)
    )

    await expect(
      revalidateGovernedEmailRolloutAtCommit({
        transaction: { lockAndReadMaterializationAllowed },
        tenantId: TENANT_ID,
        sourceFamily: 'email_message',
      })
    ).resolves.toEqual({
      eligible: false,
      disposition: 'abstained',
      reasonCode: EMAIL_SEMANTIC_ROLLOUT_DISABLED,
    })
  })

  it('propagates rollout read failures so the Atomic Unit transaction rolls back', async () => {
    const failure = new Error('ROLLOUT_DECISION_STORE_UNAVAILABLE')
    const lockAndReadMaterializationAllowed = vi.fn(async () => {
      throw failure
    })

    await expect(
      revalidateGovernedEmailRolloutAtCommit({
        transaction: { lockAndReadMaterializationAllowed },
        tenantId: TENANT_ID,
        sourceFamily: 'email_thread',
      })
    ).rejects.toBe(failure)
  })

  it('does not consult semantic rollout state for the deterministic attachment visual cell', async () => {
    const lockAndReadMaterializationAllowed = vi.fn(async () => {
      throw new Error('VISUAL_ROLLOUT_CALLBACK_MUST_NOT_RUN')
    })

    await expect(
      revalidateGovernedEmailRolloutAtCommit({
        transaction: { lockAndReadMaterializationAllowed },
        tenantId: TENANT_ID,
        sourceFamily: 'email_attachment',
      })
    ).resolves.toBeNull()
    expect(lockAndReadMaterializationAllowed).not.toHaveBeenCalled()
  })
})

function effectiveRollout(
  key: Readonly<AtomicUnitRolloutKey>,
  materializationEnabled: boolean
): Readonly<AtomicUnitEffectiveRollout> {
  return {
    schema: 'sara.atomic-unit-effective-rollout.v1',
    ...key,
    stage: materializationEnabled ? 'canary_read' : 'disabled',
    enabled: materializationEnabled,
    shadow_evaluation_enabled: materializationEnabled,
    fixture_evaluation_enabled: false,
    materialization_enabled: materializationEnabled,
    consumer_read_enabled: materializationEnabled,
    fallback_allowed: false,
    emergency_disabled: !materializationEnabled,
    decision_id: materializationEnabled ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' : null,
    decision_revision: materializationEnabled ? 'decision.sha256:fixture' : null,
    scorecard_id: materializationEnabled ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : null,
    scorecard_input_hash: materializationEnabled ? 'c'.repeat(64) : null,
    state: materializationEnabled ? 'decision_applied' : 'emergency_disabled',
    reason: materializationEnabled ? 'Canary allowed.' : 'Emergency disabled.',
  }
}

function testFingerprintService(): AtomicUnitFingerprintService {
  const records = new Map<string, EncryptedTenantFingerprintKey>()
  return new AtomicUnitFingerprintService(
    {
      async get(tenantId) {
        return records.get(tenantId)
      },
      async insertIfAbsent(record) {
        const existing = records.get(record.tenantId)
        if (existing) return existing
        records.set(record.tenantId, record)
        return record
      },
      async compareAndSwap(expected, replacement) {
        if (records.get(expected.tenantId) !== expected) return false
        records.set(replacement.tenantId, replacement)
        return true
      },
    },
    new Aes256GcmFingerprintKeyEncryptionBoundary({
      resolve(version) {
        if (version !== 'test-kek-v1') throw new Error('UNKNOWN_TEST_KEK')
        return Buffer.from('11'.repeat(32), 'hex')
      },
    }),
    { randomBytes: (size) => Buffer.alloc(size, 0x22) }
  )
}
