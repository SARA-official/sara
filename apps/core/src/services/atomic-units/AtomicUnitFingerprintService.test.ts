import { describe, expect, it } from 'vitest'
import {
  AtomicUnitFingerprintError,
  AtomicUnitFingerprintService,
  type EncryptedTenantFingerprintKey,
  type FingerprintKeyEncryptionBoundary,
  type HeadKeyInput,
  type SemanticFingerprintInput,
  type TenantFingerprintKeyStore,
} from './AtomicUnitFingerprintService'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const WORKSPACE = '00000000-0000-0000-0000-000000000000'

class MemoryKeyStore implements TenantFingerprintKeyStore {
  readonly records = new Map<string, EncryptedTenantFingerprintKey>()

  async get(tenantId: string): Promise<EncryptedTenantFingerprintKey | undefined> {
    return this.records.get(tenantId)
  }

  async insertIfAbsent(
    record: EncryptedTenantFingerprintKey
  ): Promise<EncryptedTenantFingerprintKey> {
    const existing = this.records.get(record.tenantId)
    if (existing) return existing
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

class VersionedTestEncryption implements FingerprintKeyEncryptionBoundary {
  version = 'kek-1'
  private sequence = 0

  async encrypt(plaintext: string, wrappingKeyVersion: string): Promise<string> {
    if (wrappingKeyVersion !== this.version) throw new Error('wrong wrapping key')
    this.sequence += 1
    return `${this.version}:${this.sequence}:${Buffer.from(plaintext).toString('base64')}`
  }

  async decrypt(ciphertext: string, wrappingKeyVersion: string): Promise<string> {
    const [version, , payload] = ciphertext.split(':')
    if (version !== wrappingKeyVersion || version !== this.version || !payload) {
      throw new Error('wrong wrapping key')
    }
    return Buffer.from(payload, 'base64').toString('utf8')
  }
}

function fixture(tenantId = TENANT_A): SemanticFingerprintInput {
  return {
    tenantId,
    workspaceKey: WORKSPACE,
    primaryScope: {
      class: 'object',
      ref: { tenant_id: tenantId, object_type: 'initiative', object_id: 'initiative-1' },
    },
    meaning: {
      subject: { tenant_id: tenantId, object_type: 'initiative', object_id: 'initiative-1' },
      label: { key: 'initiative.target_date', version: 1 },
      unit_type: 'state',
      value: { type: 'date', value: '2026-08-15' },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      valid_time: {
        from: '2026-08-15T02:00:00.000+02:00',
        until: '2026-08-15T03:00:00.000+02:00',
      },
    },
  }
}

function evidence(tenantId = TENANT_A, objectId = 'message-1') {
  return {
    object: { tenant_id: tenantId, object_type: 'chat_message' as const, object_id: objectId },
    source_version: '7',
    source_hash: 'a'.repeat(64),
    locator: {
      type: 'text_span' as const,
      segment_ref: {
        tenant_id: tenantId,
        object_type: 'source_text_segment' as const,
        object_id: `segment-${objectId}`,
      },
      start_offset: 2,
      end_offset: 12,
    },
    role: 'supporting' as const,
    observed_at: '2026-08-15T00:00:00.000Z',
    visibility_scope: 'scope' as const,
    sensitivity: 'sensitive' as const,
    trust_tier: 'tenant_internal' as const,
    allowed_use: ['candidate_generation' as const],
  }
}

async function setup(tenantIds: readonly string[] = [TENANT_A]) {
  const store = new MemoryKeyStore()
  const encryption = new VersionedTestEncryption()
  const service = new AtomicUnitFingerprintService(store, encryption, {
    randomBytes: () =>
      Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex'),
  })
  for (const tenantId of tenantIds) await service.provisionTenantKey(tenantId, 'kek-1')
  return { encryption, service, store }
}

describe('AtomicUnitFingerprintService', () => {
  it('produces the exact versioned HMAC-SHA-256 semantic fingerprint fixture', async () => {
    const { service } = await setup()
    await expect(service.semanticFingerprint(fixture())).resolves.toEqual({
      algorithm: 'HMAC-SHA-256',
      contractVersion: 1,
      keyVersion: 1,
      value: '098d2f3a17f9715cca81c4383cfe42e67c683d913808b1841cd4b7c79fdaf248',
    })
  })

  it('normalizes NFC strings, UTC instants, object keys, decimals, and negative zero', async () => {
    const { service } = await setup()
    const left = fixture()
    const right = fixture()
    left.meaning.subject.object_id = 'caf\u00e9'
    left.primaryScope.ref.object_id = 'caf\u00e9'
    right.meaning.subject.object_id = 'cafe\u0301'
    right.primaryScope.ref.object_id = 'cafe\u0301'
    left.meaning.valid_time = { from: '2026-08-15T00:00:00.000Z' }
    right.meaning.valid_time = { from: '2026-08-15T02:00:00+02:00' }
    left.meaning.value = { type: 'number', value: -0 }
    right.meaning.value = { type: 'number', value: 0 }

    expect(await service.semanticFingerprint(left)).toEqual(
      await service.semanticFingerprint(right)
    )
  })

  it('sorts and deduplicates source and evidence sets while separating their domains', async () => {
    const { service } = await setup()
    const first = evidence(TENANT_A, 'message-1')
    const second = evidence(TENANT_A, 'message-2')
    const sourceForward = await service.sourceSetHash(TENANT_A, [first, second, first])
    const sourceReverse = await service.sourceSetHash(TENANT_A, [second, first])
    const evidenceHash = await service.evidenceSetHash(TENANT_A, [first, second])

    expect(sourceForward).toEqual(sourceReverse)
    expect(sourceForward.value).toBe(
      '21d6b8f0f0c50fef198f73f35006eb81bf88ed30c9854a1a2452e2434cdfc693'
    )
    expect(evidenceHash.value).toBe(
      '6311219d1aaf3da02781d1ec9b2093807e34415802afe4864e0c0d412b7cf1b5'
    )
    expect(evidenceHash.value).not.toBe(sourceForward.value)
  })

  it('derives an exact, domain-separated head key', async () => {
    const { service } = await setup()
    const semantic = fixture()
    const input: HeadKeyInput = {
      tenantId: TENANT_A,
      workspaceKey: WORKSPACE,
      subject: semantic.meaning.subject,
      primaryScope: semantic.primaryScope,
      labelKey: semantic.meaning.label.key,
      labelSemanticMajorVersion: semantic.meaning.label.version,
      cardinalityKey: 'current',
    }
    const head = await service.headKey(input)
    expect(head.value).toBe('0c7a666cca1779edbca6b009f8d186e81b923df4f7caf363dd86016e5638b72c')
    expect(head.value).not.toBe((await service.semanticFingerprint(semantic)).value)
  })

  it('owns canonical-meaning and producer-idempotency domains without a generic fallback', async () => {
    const { service } = await setup()
    const semantic = fixture()
    const canonical = await service.canonicalMeaningHash({
      tenantId: TENANT_A,
      workspaceKey: WORKSPACE,
      meaning: semantic.meaning,
      scopes: { primary: semantic.primaryScope, additional: [] },
    })
    const sourceSet = await service.sourceSetHash(TENANT_A, [evidence()])
    const evidenceSet = await service.evidenceSetHash(TENANT_A, [evidence()])
    const semanticHash = await service.semanticFingerprint(semantic)
    const producer = await service.producerIdempotencyKey({
      tenantId: TENANT_A,
      workspaceKey: WORKSPACE,
      producer: { kind: 'deterministic', key: 'fixture-extractor', version: '1' },
      producerKey: 'fixture-operation-1',
      semanticFingerprint: semanticHash.value,
      sourceSetHash: sourceSet.value,
      evidenceSetHash: evidenceSet.value,
    })

    expect(canonical.value).toMatch(/^[a-f0-9]{64}$/)
    expect(producer.value).toMatch(/^[a-f0-9]{64}$/)
    expect(new Set([canonical.value, producer.value, semanticHash.value]).size).toBe(3)
    await expect(
      service.producerIdempotencyKey({
        tenantId: TENANT_A,
        workspaceKey: WORKSPACE,
        producer: { kind: 'deterministic', key: 'fixture-extractor', version: '1' },
        producerKey: 'fixture-operation-1',
        semanticFingerprint: 'not-a-hash',
        sourceSetHash: sourceSet.value,
        evidenceSetHash: evidenceSet.value,
      })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('separates tenants even when canonical meaning and deterministic test keys match', async () => {
    const { service } = await setup([TENANT_A, TENANT_B])
    const tenantA = await service.semanticFingerprint(fixture(TENANT_A))
    const tenantB = await service.semanticFingerprint(fixture(TENANT_B))
    expect(tenantA.value).not.toBe(tenantB.value)
  })

  it('rewraps the same tenant key without changing fingerprints', async () => {
    const { encryption, service, store } = await setup()
    const before = await service.semanticFingerprint(fixture())
    const priorCiphertext = store.records.get(TENANT_A)?.ciphertext

    encryption.version = 'kek-2'
    // The test wrapper changes versions atomically; allow decrypting the old envelope once.
    encryption.decrypt = async (ciphertext: string, wrappingKeyVersion: string) => {
      const [version, , payload] = ciphertext.split(':')
      if (version !== wrappingKeyVersion || !payload) throw new Error('corrupt ciphertext')
      return Buffer.from(payload, 'base64').toString('utf8')
    }
    await expect(service.rewrapTenantKey(TENANT_A, 'kek-2')).resolves.toEqual({
      tenantId: TENANT_A,
      keyVersion: 1,
      wrappingKeyVersion: 'kek-2',
    })

    expect(store.records.get(TENANT_A)?.ciphertext).not.toBe(priorCiphertext)
    expect(await service.semanticFingerprint(fixture())).toEqual(before)
  })

  it('fails closed for missing, corrupt, and cross-tenant keys and references', async () => {
    const { service, store } = await setup()
    const missing = fixture(TENANT_B)
    await expect(service.semanticFingerprint(missing)).rejects.toMatchObject({
      code: 'TENANT_KEY_MISSING',
    })

    const crossTenant = fixture()
    crossTenant.meaning.subject.tenant_id = TENANT_B
    await expect(service.semanticFingerprint(crossTenant)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })

    const current = store.records.get(TENANT_A)!
    store.records.set(TENANT_A, { ...current, ciphertext: 'corrupt' })
    await expect(service.semanticFingerprint(fixture())).rejects.toMatchObject({
      code: 'TENANT_KEY_CORRUPT',
    })
  })

  it('does not expose a raw SHA fallback or plaintext key through its public result', async () => {
    const { service } = await setup()
    const result = await service.semanticFingerprint(fixture())
    expect(Object.keys(result).sort()).toEqual([
      'algorithm',
      'contractVersion',
      'keyVersion',
      'value',
    ])
    expect(result.algorithm).toBe('HMAC-SHA-256')
    expect(JSON.stringify(result)).not.toContain('AAECAwQFBgcICQ')
    expect(AtomicUnitFingerprintError).toBeDefined()
  })

  it('zeroizes generated key buffers on a best-effort basis after provisioning', async () => {
    const store = new MemoryKeyStore()
    const encryption = new VersionedTestEncryption()
    const generated = Buffer.alloc(32, 7)
    const service = new AtomicUnitFingerprintService(store, encryption, {
      randomBytes: () => generated,
    })

    await service.provisionTenantKey(TENANT_A, 'kek-1')
    expect(generated.equals(Buffer.alloc(32))).toBe(true)
  })
})
