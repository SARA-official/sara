import { createCipheriv, hkdfSync } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import type { VersionedKeyRing } from './VersionedKeyRing'
import {
  AuthenticatedJsonPayloadCipher,
  AuthenticatedJsonPayloadCipherError,
  encodeAuthenticatedJsonAad,
  type AuthenticatedJsonContext,
  type AuthenticatedJsonEnvelope,
  type JsonValue,
} from './AuthenticatedJsonPayloadCipher'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const WORKSPACE_A = '00000000-0000-0000-0000-000000000000'
const WORKSPACE_B = '44444444-4444-4444-8444-444444444444'
const RECORD_A = '55555555-5555-4555-8555-555555555555'
const RECORD_B = '66666666-6666-4666-8666-666666666666'
const ACTIVE_KEY = 'active-general-key-material-v2'
const LEGACY_KEY = 'legacy-general-key-material-v1'

interface RingFixture {
  readonly ring: VersionedKeyRing
  readonly activeKeyCalls: () => number
  readonly keyLookups: readonly string[]
}

function ringFixture(activeVersion = 'general-v2', activeKey = ACTIVE_KEY): RingFixture {
  let activeKeyCalls = 0
  const keyLookups: string[] = []
  const keys: Readonly<Record<string, string>> = {
    'general-v1': LEGACY_KEY,
    'general-v2': ACTIVE_KEY,
    [activeVersion]: activeKey,
  }
  return {
    ring: {
      domain: 'general',
      activeVersion,
      legacyVersion: activeVersion === 'general-v1' ? null : 'general-v1',
      source: 'file',
      activeKey: () => {
        activeKeyCalls += 1
        return activeKey
      },
      legacyKey: () => LEGACY_KEY,
      keyForVersion: (version) => {
        keyLookups.push(version)
        const key = keys[version]
        if (!key) throw new Error('unconfigured key material must remain private')
        return key
      },
    },
    activeKeyCalls: () => activeKeyCalls,
    keyLookups,
  }
}

function context(overrides: Partial<AuthenticatedJsonContext> = {}): AuthenticatedJsonContext {
  return {
    tenantId: TENANT_A,
    workspaceKey: WORKSPACE_A,
    recordType: 'atomic_unit',
    recordId: RECORD_A,
    field: 'value',
    payloadSchemaVersion: 'atomic-unit-value/v1/string',
    purpose: 'atomic-unit.payload.value',
    ...overrides,
  }
}

function authenticatedInvalidJsonEnvelope(
  plaintext: Buffer,
  authenticatedContext: AuthenticatedJsonContext
): AuthenticatedJsonEnvelope {
  const keyVersion = 'general-v2'
  const aad = encodeAuthenticatedJsonAad(authenticatedContext, keyVersion)
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(ACTIVE_KEY, 'utf8'),
      Buffer.from('sara.authenticated-json.hkdf-sha256.v1', 'utf8'),
      aad,
      32
    )
  )
  const nonce = Buffer.alloc(12, 7)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(aad)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return { ciphertext, nonce, tag: cipher.getAuthTag(), keyVersion }
}

function capturedError(action: () => unknown): AuthenticatedJsonPayloadCipherError {
  try {
    action()
  } catch (error) {
    expect(error).toBeInstanceOf(AuthenticatedJsonPayloadCipherError)
    return error as AuthenticatedJsonPayloadCipherError
  }
  throw new Error('expected authenticated JSON cipher failure')
}

describe('AuthenticatedJsonPayloadCipher', () => {
  it('round trips strict JSON with randomized nonces', () => {
    const fixture = ringFixture()
    const cipher = new AuthenticatedJsonPayloadCipher({ keyRing: fixture.ring })
    const payload = {
      schema: 'fixture.v1',
      nested: ['private-value', 42, true, null],
    } satisfies JsonValue

    const first = cipher.encrypt(payload, context(), 4096)
    const second = cipher.encrypt(payload, context(), 4096)

    expect(first.keyVersion).toBe('general-v2')
    expect(second.keyVersion).toBe('general-v2')
    expect(first.nonce).toHaveLength(12)
    expect(first.tag).toHaveLength(16)
    expect(second.nonce.equals(first.nonce)).toBe(false)
    expect(second.ciphertext.equals(first.ciphertext)).toBe(false)
    expect(cipher.decrypt(first, context(), 4096)).toEqual(payload)
    expect(cipher.decrypt(second, context(), 4096)).toEqual(payload)
  })

  it('uses only the active key for writes and one exact recorded key for reads', () => {
    const writerFixture = ringFixture('general-v1', LEGACY_KEY)
    const writer = new AuthenticatedJsonPayloadCipher({ keyRing: writerFixture.ring })
    const legacyEnvelope = writer.encrypt({ private: 'legacy' }, context(), 4096)

    expect(legacyEnvelope.keyVersion).toBe('general-v1')
    expect(writerFixture.activeKeyCalls()).toBe(1)
    expect(writerFixture.keyLookups).toEqual([])

    const readerFixture = ringFixture()
    const reader = new AuthenticatedJsonPayloadCipher({ keyRing: readerFixture.ring })
    expect(reader.decrypt(legacyEnvelope, context(), 4096)).toEqual({
      private: 'legacy',
    })
    expect(readerFixture.activeKeyCalls()).toBe(0)
    expect(readerFixture.keyLookups).toEqual(['general-v1'])
  })

  it('accepts the canonical non-null tenant-scope workspace sentinel', () => {
    const cipher = new AuthenticatedJsonPayloadCipher({ keyRing: ringFixture().ring })
    const envelope = cipher.encrypt({ scope: 'tenant' }, context(), 4096)

    expect(cipher.decrypt(envelope, context(), 4096)).toEqual({ scope: 'tenant' })
  })

  it('rejects a nil tenant or record identifier while allowing only the workspace sentinel', () => {
    const cipher = new AuthenticatedJsonPayloadCipher({ keyRing: ringFixture().ring })

    expect(() =>
      cipher.encrypt({ invalid: 'tenant' }, context({ tenantId: WORKSPACE_A }), 4096)
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_CONTEXT_INVALID' }))
    expect(() =>
      cipher.encrypt({ invalid: 'record' }, context({ recordId: WORKSPACE_A }), 4096)
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_CONTEXT_INVALID' }))
  })

  it('accepts the exact plaintext byte limit and rejects one byte more', () => {
    const cipher = new AuthenticatedJsonPayloadCipher({ keyRing: ringFixture().ring })
    const exact = 'x'.repeat(4096 - 2)
    const oversized = 'x'.repeat(4096 - 1)

    expect(() => cipher.encrypt(exact, context(), 4096)).not.toThrow()
    expect(() => cipher.encrypt(oversized, context(), 4096)).toThrowError(
      expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_TOO_LARGE' })
    )
  })

  it('rejects tampered ciphertext and authentication tags', () => {
    const cipher = new AuthenticatedJsonPayloadCipher({ keyRing: ringFixture().ring })
    const envelope = cipher.encrypt({ private: 'tamper-target' }, context(), 4096)
    const tamperedCiphertext = Buffer.from(envelope.ciphertext)
    tamperedCiphertext[0] ^= 1
    const tamperedTag = Buffer.from(envelope.tag)
    tamperedTag[0] ^= 1

    expect(() =>
      cipher.decrypt({ ...envelope, ciphertext: tamperedCiphertext }, context(), 4096)
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_DECRYPT_FAILED' }))
    expect(() => cipher.decrypt({ ...envelope, tag: tamperedTag }, context(), 4096)).toThrowError(
      expect.objectContaining({ code: 'AUTH_JSON_DECRYPT_FAILED' })
    )
  })

  it.each([
    ['tenant', { tenantId: TENANT_B }],
    ['workspace', { workspaceKey: WORKSPACE_B }],
    ['row', { recordId: RECORD_B }],
    ['record type', { recordType: 'atomic_unit_candidate' }],
    ['field', { field: 'qualifiers' }],
    ['schema version', { payloadSchemaVersion: 'atomic-unit-value/v2/string' }],
    ['purpose', { purpose: 'atomic-unit.payload.qualifiers' }],
  ])('rejects a %s context swap', (_label, overrides) => {
    const cipher = new AuthenticatedJsonPayloadCipher({ keyRing: ringFixture().ring })
    const envelope = cipher.encrypt({ private: 'bound-context' }, context(), 4096)
    expect(() => cipher.decrypt(envelope, context(overrides), 4096)).toThrowError(
      expect.objectContaining({ code: 'AUTH_JSON_DECRYPT_FAILED' })
    )
  })

  it('rejects missing and unknown key versions without probing alternatives', () => {
    const fixture = ringFixture()
    const cipher = new AuthenticatedJsonPayloadCipher({ keyRing: fixture.ring })
    const envelope = cipher.encrypt({ private: 'versioned' }, context(), 4096)
    const missingVersion = {
      ciphertext: envelope.ciphertext,
      nonce: envelope.nonce,
      tag: envelope.tag,
    } as unknown as AuthenticatedJsonEnvelope

    expect(() => cipher.decrypt(missingVersion, context(), 4096)).toThrowError(
      expect.objectContaining({ code: 'AUTH_JSON_ENVELOPE_INVALID' })
    )
    expect(fixture.keyLookups).toEqual([])

    expect(() =>
      cipher.decrypt({ ...envelope, keyVersion: 'general-v9' }, context(), 4096)
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_KEY_UNAVAILABLE' }))
    expect(fixture.keyLookups).toEqual(['general-v9'])
  })

  it('rejects malformed nonce, tag, ciphertext, and envelope shapes before key access', () => {
    const fixture = ringFixture()
    const cipher = new AuthenticatedJsonPayloadCipher({ keyRing: fixture.ring })
    const envelope = cipher.encrypt({ private: 'shape' }, context(), 4096)
    const malformed = [
      { ...envelope, nonce: Buffer.alloc(11) },
      { ...envelope, tag: Buffer.alloc(15) },
      { ...envelope, ciphertext: Buffer.alloc(0) },
      { ...envelope, unexpected: true },
    ] as unknown as AuthenticatedJsonEnvelope[]

    for (const candidate of malformed) {
      expect(() => cipher.decrypt(candidate, context(), 4096)).toThrowError(
        expect.objectContaining({ code: 'AUTH_JSON_ENVELOPE_INVALID' })
      )
    }
    expect(fixture.keyLookups).toEqual([])
  })

  it('rejects authenticated plaintext that is not strict JSON', () => {
    const cipher = new AuthenticatedJsonPayloadCipher({ keyRing: ringFixture().ring })
    const invalidJson = authenticatedInvalidJsonEnvelope(Buffer.from('not-json', 'utf8'), context())
    const invalidUtf8 = authenticatedInvalidJsonEnvelope(Buffer.from([0xc3, 0x28]), context())

    expect(() => cipher.decrypt(invalidJson, context(), 4096)).toThrowError(
      expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_INVALID' })
    )
    expect(() => cipher.decrypt(invalidUtf8, context(), 4096)).toThrowError(
      expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_INVALID' })
    )
  })

  it('rejects non-JSON runtime values before encryption', () => {
    const cipher = new AuthenticatedJsonPayloadCipher({ keyRing: ringFixture().ring })
    const circular: { self?: JsonValue } = {}
    circular.self = circular as JsonValue
    const arrayWithHiddenData: JsonValue[] = ['visible']
    Object.defineProperty(arrayWithHiddenData, Symbol('hidden'), {
      value: 'private',
      enumerable: false,
    })
    const invalidValues: unknown[] = [
      { missing: undefined },
      { infinite: Number.POSITIVE_INFINITY },
      { createdAt: new Date('2026-07-28T00:00:00.000Z') },
      circular,
      arrayWithHiddenData,
    ]

    for (const value of invalidValues) {
      expect(() => cipher.encrypt(value as JsonValue, context(), 4096)).toThrowError(
        expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_INVALID' })
      )
    }
  })

  it('returns only bounded stable error codes without sensitive values or key errors', () => {
    const fixture = ringFixture()
    const cipher = new AuthenticatedJsonPayloadCipher({ keyRing: fixture.ring })
    const secret = 'never-echo-this-private-value'
    const envelope = cipher.encrypt({ secret }, context(), 4096)
    const tampered = Buffer.from(envelope.tag)
    tampered[0] ^= 1

    const decryptError = capturedError(() =>
      cipher.decrypt({ ...envelope, tag: tampered }, context(), 4096)
    )
    const unknownKeyError = capturedError(() =>
      cipher.decrypt({ ...envelope, keyVersion: 'general-v9' }, context(), 4096)
    )

    for (const error of [decryptError, unknownKeyError]) {
      expect(error.message).toBe(error.code)
      expect(error.message).not.toContain(secret)
      expect(error.message).not.toContain(ACTIVE_KEY)
      expect(error.message).not.toContain('unconfigured key material')
      expect(error.message.length).toBeLessThan(64)
    }
  })

  it('rejects a non-general key ring through the same stable error boundary', () => {
    const fixture = ringFixture()
    const apiKeyRing: VersionedKeyRing = {
      ...fixture.ring,
      domain: 'api-key',
    }
    const error = capturedError(() => new AuthenticatedJsonPayloadCipher({ keyRing: apiKeyRing }))
    expect(error.code).toBe('AUTH_JSON_KEY_UNAVAILABLE')
    expect(error.message).toBe('AUTH_JSON_KEY_UNAVAILABLE')
  })
})
