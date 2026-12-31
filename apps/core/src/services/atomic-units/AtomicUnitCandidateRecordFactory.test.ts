import { describe, expect, it } from 'vitest'
import {
  AtomicUnitCandidateRecordFactory,
  AtomicUnitCandidateRecordFactoryError,
  type AtomicUnitCandidateFingerprintService,
  type AtomicUnitCandidateRecordFactoryInput,
  type ResolvedAtomicUnitSourceContext,
} from './AtomicUnitCandidateRecordFactory'
import {
  AtomicUnitFingerprintService,
  type EncryptedTenantFingerprintKey,
  type FingerprintKeyEncryptionBoundary,
  type TenantFingerprintKeyStore,
} from './AtomicUnitFingerprintService'
import { TENANT_WORKSPACE_KEY, type AtomicObjectRef } from './AtomicUnitStore'
import type { AtomicEvidenceRefV1, AtomicUnitCandidateV1, ObjectRef } from './AtomicUnitTypes'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const CANDIDATE_ID = '33333333-3333-4333-8333-333333333333'
const CREATED_AT = new Date('2026-07-12T10:00:00.000Z')
const NOW = new Date('2026-07-12T12:00:00.000Z')
const EXPIRES_AT = new Date('2026-07-19T10:00:00.000Z')

class MemoryKeyStore implements TenantFingerprintKeyStore {
  readonly records = new Map<string, EncryptedTenantFingerprintKey>()

  async get(tenantId: string): Promise<EncryptedTenantFingerprintKey | undefined> {
    return this.records.get(tenantId)
  }

  async insertIfAbsent(
    record: EncryptedTenantFingerprintKey
  ): Promise<EncryptedTenantFingerprintKey> {
    const current = this.records.get(record.tenantId)
    if (current) return current
    this.records.set(record.tenantId, record)
    return record
  }

  async compareAndSwap(
    expected: EncryptedTenantFingerprintKey,
    replacement: EncryptedTenantFingerprintKey
  ): Promise<boolean> {
    if (this.records.get(expected.tenantId) !== expected) return false
    this.records.set(replacement.tenantId, replacement)
    return true
  }
}

class TestEncryptionBoundary implements FingerprintKeyEncryptionBoundary {
  async encrypt(plaintext: string, wrappingKeyVersion: string): Promise<string> {
    return `test:${wrappingKeyVersion}:${Buffer.from(plaintext).toString('base64')}`
  }

  async decrypt(ciphertext: string, wrappingKeyVersion: string): Promise<string> {
    const [prefix, version, payload] = ciphertext.split(':')
    if (prefix !== 'test' || version !== wrappingKeyVersion || !payload) {
      throw new Error('Invalid test ciphertext')
    }
    return Buffer.from(payload, 'base64').toString('utf8')
  }
}

interface FixtureOptions {
  tenantId?: string
  reverse?: boolean
  sourceVersion?: string
  sourceHash?: string
  observedAt?: string
  sensitivity?: AtomicEvidenceRefV1['sensitivity']
  unresolvedObjectId?: string
}

async function setup() {
  const service = new AtomicUnitFingerprintService(
    new MemoryKeyStore(),
    new TestEncryptionBoundary(),
    {
      randomBytes: () =>
        Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex'),
    }
  )
  await service.provisionTenantKey(TENANT_A, 'test-kek-v1')
  await service.provisionTenantKey(TENANT_B, 'test-kek-v1')
  const fingerprints: AtomicUnitCandidateFingerprintService = service
  return {
    factory: new AtomicUnitCandidateRecordFactory(fingerprints, () => new Date(NOW)),
    fingerprints,
  }
}

async function fixture(
  fingerprints: AtomicUnitCandidateFingerprintService,
  options: FixtureOptions = {}
): Promise<AtomicUnitCandidateRecordFactoryInput> {
  const tenantId = options.tenantId ?? TENANT_A
  const sourceVersion = options.sourceVersion ?? 'source-v1'
  const sourceHash = options.sourceHash ?? 'a'.repeat(64)
  const observedAt = options.observedAt ?? '2026-07-12T09:00:00.000Z'
  const sensitivity = options.sensitivity ?? 'normal'
  const subject: ObjectRef = {
    tenant_id: tenantId,
    object_type: 'initiative',
    object_id: 'initiative-1',
  }
  const firstSource = evidenceRef({
    tenantId,
    objectId: 'message-1',
    sourceVersion,
    sourceHash,
    observedAt,
    sensitivity,
    role: 'contextual',
    locator: { type: 'whole_object' },
  })
  const secondSource = evidenceRef({
    tenantId,
    objectId: 'message-2',
    sourceVersion: 'source-v2',
    sourceHash: 'b'.repeat(64),
    observedAt,
    sensitivity,
    role: 'contextual',
    locator: { type: 'whole_object' },
  })
  const firstEvidence = evidenceRef({
    tenantId,
    objectId: 'message-1',
    sourceVersion,
    sourceHash,
    observedAt,
    sensitivity,
    role: 'supporting',
    locator: { type: 'structured_field', field_path: ['body'] },
  })
  const secondEvidence = evidenceRef({
    tenantId,
    objectId: 'message-2',
    sourceVersion: 'source-v2',
    sourceHash: 'b'.repeat(64),
    observedAt,
    sensitivity,
    role: 'supporting',
    locator: { type: 'structured_field', field_path: ['body'] },
  })
  const sourceRefs = options.reverse ? [secondSource, firstSource] : [firstSource, secondSource]
  const evidenceRefs = options.reverse
    ? [secondEvidence, firstEvidence]
    : [firstEvidence, secondEvidence]
  const semanticInput = {
    tenantId,
    workspaceKey: TENANT_WORKSPACE_KEY,
    primaryScope: { class: 'object' as const, ref: subject },
    meaning: {
      subject,
      label: { key: 'initiative.requirement', version: 1 },
      unit_type: 'requirement' as const,
      value: { type: 'string' as const, value: 'Prepare the security proposal' },
      qualifiers: { schema_id: 'empty.v1' as const, schema_version: 1 as const, fields: {} },
      observed_at: observedAt,
    },
  }
  const semantic = await fingerprints.semanticFingerprint(semanticInput)
  const candidate: AtomicUnitCandidateV1 = {
    id: CANDIDATE_ID,
    tenant_id: tenantId,
    state: 'pending',
    meaning: semanticInput.meaning,
    scopes: { primary: semanticInput.primaryScope, additional: [] },
    source_refs: sourceRefs,
    evidence_refs: evidenceRefs,
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'deterministic' },
    persistence_intent: 'object_scoped',
    origin: { kind: 'deterministic', key: 'fixture-extractor', version: '1' },
    semantic_fingerprint: semantic.value,
    idempotency_key: 'fixture-source-operation-1',
    reason_code: 'deterministic_extraction',
    limitations: [],
  }
  const physicalIds: Record<string, string> = {
    'initiative-1': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'message-1': 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'message-2': 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  }
  const resolveObjectRef = async (ref: ObjectRef): Promise<AtomicObjectRef | undefined> => {
    if (ref.object_id === options.unresolvedObjectId) return undefined
    const objectRefId = physicalIds[ref.object_id]
    return objectRefId
      ? { objectRefId, objectType: ref.object_type, objectId: ref.object_id }
      : undefined
  }
  const resolveSourceContext = async (
    ref: AtomicEvidenceRefV1
  ): Promise<ResolvedAtomicUnitSourceContext> => ({
    sourceVersion: ref.source_version!,
    sourceHash: ref.source_hash!,
    observedAt: new Date(ref.observed_at!),
    sourceRole: 'prepared_observation',
    policyVersion: 3,
    policySnapshot: { schema: 'sara.source-policy.v1', policy_version: 3 },
    exists: true,
    visible: true,
    deleted: false,
    noAiUsage: false,
    sensitivity: ref.sensitivity === 'normal' ? 'internal' : ref.sensitivity,
    trustTier: ref.trust_tier,
    visibilityScope: ref.visibility_scope,
    allowedUse: ref.allowed_use,
  })
  return {
    candidate,
    tenantId,
    workspaceKey: TENANT_WORKSPACE_KEY,
    createdAt: new Date(CREATED_AT),
    expiresAt: new Date(EXPIRES_AT),
    inheritedPolicy: { schema: 'sara.atomic-unit.inherited-policy.v1', policy_version: 3 },
    resolveObjectRef,
    resolveSourceContext,
  }
}

describe('AtomicUnitCandidateRecordFactory', () => {
  it('retains a verbatim quote through candidate materialization without changing any identity', async () => {
    const { factory, fingerprints } = await setup()
    const input = await fixture(fingerprints)
    const base = await factory.create(input)
    const quote = 'Lea uses Kanari starting Monday.'
    const quoted = await factory.create({ ...input, candidate: { ...input.candidate,
      evidence_refs: input.candidate.evidence_refs.map(ref => ({ ...ref, quote })) } })
    expect(quoted.evidence.map(ref => ref.quote)).toEqual([quote, quote])
    expect(quoted.evidence.map(ref => ref.addressHash)).toEqual(base.evidence.map(ref => ref.addressHash))
    expect(quoted.semanticFingerprint).toBe(base.semanticFingerprint)
    expect(quoted.evidenceSetHash).toBe(base.evidenceSetHash)
    expect(quoted.producerIdempotencyKey).toBe(base.producerIdempotencyKey)
  })

  it('redacts credential-shaped text at the evidence persistence boundary', async () => {
    const { factory, fingerprints } = await setup()
    const input = await fixture(fingerprints)
    const stored = await factory.create({ ...input, candidate: { ...input.candidate,
      evidence_refs: input.candidate.evidence_refs.map(ref => ({ ...ref, quote: 'api_key=synthetic-quote-fixture' })) } })
    expect(stored.evidence.map(ref => ref.quote)).toEqual(['api_key=[redacted]', 'api_key=[redacted]'])
  })

  it.each([
    { source: 'owner', form: 'summarized', origin: 'chat' },
    { source: 'record', object_type: 'task', form: 'summarized', origin: 'chat' },
    { source: 'mail', form: 'summarized', origin: 'mail_pipeline' },
    { source: 'document', form: 'summarized', origin: 'document_pipeline' },
  ] as const)('persists $source/$origin provenance without changing evidence or statement identity', async (provenance) => {
    const { factory, fingerprints } = await setup()
    const input = await fixture(fingerprints)
    const evidence = input.candidate.evidence_refs[0]!
    const base = await factory.create(input)
    const annotated = await factory.create({ ...input, candidate: { ...input.candidate,
      evidence_refs: input.candidate.evidence_refs.map(ref => ({ ...ref, provenance })) } })
    expect(annotated.evidence[0]!.policySnapshot.provenance).toEqual(provenance)
    expect(annotated.semanticFingerprint).toBe(base.semanticFingerprint)
    expect(annotated.evidenceSetHash).toBe(base.evidenceSetHash)
    expect(await fingerprints.evidenceAddressHash(TENANT_A, { ...evidence, provenance }))
      .toEqual(await fingerprints.evidenceAddressHash(TENANT_A, { ...evidence,
        provenance: { ...provenance, form: 'literal' } }))
  })

  it('accepts governed UUIDv8 provider provenance while keeping the exact origin fence', async () => {
    const { factory, fingerprints } = await setup()
    const input = await fixture(fingerprints)
    const attemptId = 'e31c5487-b70e-8570-a2ad-c771cf193dcb'
    const runId = '9a79bfe5-3434-4ce3-879a-80f0e6676fca'
    const terminalRefId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const resolve = input.resolveObjectRef
    const candidate = {
      ...input.candidate,
      origin: { kind: 'extractor' as const, key: 'test-email', version: '1' },
      origin_run: { tenant_id: TENANT_A, object_type: 'tool_artifact', object_id: runId },
      origin_turn: { tenant_id: TENANT_A, object_type: 'tool_artifact', object_id: attemptId },
      terminal_artifact: { tenant_id: TENANT_A, object_type: 'tool_artifact', object_id: attemptId },
    }
    const withProvenance: AtomicUnitCandidateRecordFactoryInput = {
      ...input,
      candidate,
      originFence: { originRunId: runId, terminalArtifactId: terminalRefId },
      resolveObjectRef: async ref => ref.object_type === 'tool_artifact'
        ? { objectRefId: ref.object_id === attemptId ? terminalRefId : runId,
            objectType: ref.object_type, objectId: ref.object_id }
        : resolve(ref),
    }
    await expect(factory.create(withProvenance)).resolves.toMatchObject({ originTurnId: attemptId })
    await expect(factory.create({ ...withProvenance,
      originFence: { originRunId: runId, terminalArtifactId: runId },
    })).rejects.toMatchObject({ code: 'ORIGIN_FENCE_INVALID' })
    await expect(factory.create({ ...withProvenance,
      candidate: { ...candidate, origin_turn: { ...candidate.origin_turn, object_id: 'not-a-uuid' } },
    })).rejects.toMatchObject({ code: 'OBJECT_REF_MISMATCH' })
  })
  it('normalizes source and evidence ordering before deriving stable set identities', async () => {
    const { factory, fingerprints } = await setup()
    const forward = await factory.create(await fixture(fingerprints))
    const reverse = await factory.create(await fixture(fingerprints, { reverse: true }))

    expect(reverse.sourceSetHash).toBe(forward.sourceSetHash)
    expect(reverse.evidenceSetHash).toBe(forward.evidenceSetHash)
    expect(reverse.producerIdempotencyKey).toBe(forward.producerIdempotencyKey)
    expect(reverse.sources).toEqual(forward.sources)
    expect(reverse.evidence).toEqual(forward.evidence)
  })

  it('isolates every candidate identity by tenant', async () => {
    const { factory, fingerprints } = await setup()
    const tenantA = await factory.create(await fixture(fingerprints, { tenantId: TENANT_A }))
    const tenantB = await factory.create(await fixture(fingerprints, { tenantId: TENANT_B }))

    expect(tenantB.semanticFingerprint).not.toBe(tenantA.semanticFingerprint)
    expect(tenantB.canonicalMeaningHash).not.toBe(tenantA.canonicalMeaningHash)
    expect(tenantB.sourceSetHash).not.toBe(tenantA.sourceSetHash)
    expect(tenantB.producerIdempotencyKey).not.toBe(tenantA.producerIdempotencyKey)
  })

  it('changes source and idempotency identities when an exact source version changes', async () => {
    const { factory, fingerprints } = await setup()
    const first = await factory.create(await fixture(fingerprints))
    const changed = await factory.create(
      await fixture(fingerprints, {
        sourceVersion: 'source-v3',
        sourceHash: 'f'.repeat(64),
      })
    )

    expect(changed.semanticFingerprint).toBe(first.semanticFingerprint)
    expect(changed.sourceSetHash).not.toBe(first.sourceSetHash)
    expect(changed.evidenceSetHash).not.toBe(first.evidenceSetHash)
    expect(changed.producerIdempotencyKey).not.toBe(first.producerIdempotencyKey)
  })

  it('fails closed when any logical reference lacks a physical object_ref', async () => {
    const { factory, fingerprints } = await setup()
    await expect(
      factory.create(await fixture(fingerprints, { unresolvedObjectId: 'message-1' }))
    ).rejects.toMatchObject({
      code: 'OBJECT_REF_UNRESOLVED',
    } satisfies Partial<AtomicUnitCandidateRecordFactoryError>)
  })

  it('fails closed for future source observations', async () => {
    const { factory, fingerprints } = await setup()
    await expect(
      factory.create(await fixture(fingerprints, { observedAt: '2026-07-12T13:00:00.000Z' }))
    ).rejects.toMatchObject({
      code: 'FUTURE_TIMESTAMP',
    } satisfies Partial<AtomicUnitCandidateRecordFactoryError>)
  })

  it('fails closed for sensitive payloads until an encryption boundary exists', async () => {
    const { factory, fingerprints } = await setup()
    await expect(
      factory.create(await fixture(fingerprints, { sensitivity: 'sensitive' }))
    ).rejects.toMatchObject({
      code: 'ENCRYPTION_BOUNDARY_REQUIRED',
    } satisfies Partial<AtomicUnitCandidateRecordFactoryError>)
  })
})

interface EvidenceFixtureInput {
  tenantId: string
  objectId: string
  sourceVersion: string
  sourceHash: string
  observedAt: string
  sensitivity: AtomicEvidenceRefV1['sensitivity']
  role: AtomicEvidenceRefV1['role']
  locator: AtomicEvidenceRefV1['locator']
}

function evidenceRef(input: EvidenceFixtureInput): AtomicEvidenceRefV1 {
  return {
    object: {
      tenant_id: input.tenantId,
      object_type: 'email_message',
      object_id: input.objectId,
    },
    source_version: input.sourceVersion,
    source_hash: input.sourceHash,
    locator: input.locator,
    role: input.role,
    observed_at: input.observedAt,
    visibility_scope: 'scope',
    sensitivity: input.sensitivity,
    trust_tier: 'tenant_internal',
    allowed_use: ['candidate_generation'],
  }
}
