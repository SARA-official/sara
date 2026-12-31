import { describe, expect, it } from 'vitest'

import type { VersionedKeyRing } from '../../security/VersionedKeyRing'
import {
  AuthenticatedJsonPayloadCipher,
  serializedJsonPayloadBytes,
  type AuthenticatedJsonCipherBoundary,
  type AuthenticatedJsonContext,
  type AuthenticatedJsonEnvelope,
  type JsonValue,
} from '../../security/AuthenticatedJsonPayloadCipher'
import {
  ATOMIC_UNIT_EVIDENCE_LOCATOR_MAX_BYTES,
  ATOMIC_UNIT_QUALIFIERS_MAX_BYTES,
  ATOMIC_UNIT_VALUE_MAX_BYTES,
  AtomicUnitPayloadCipherAdapter,
  type AtomicUnitEncryptableValueType,
} from './AtomicUnitPayloadCipherAdapter'

const TENANT = '11111111-1111-4111-8111-111111111111'
const WORKSPACE = '00000000-0000-0000-0000-000000000000'
const RECORD = '33333333-3333-4333-8333-333333333333'

function ring(): VersionedKeyRing {
  const key = 'general-payload-adapter-key-material'
  return {
    domain: 'general',
    activeVersion: 'general-v2',
    legacyVersion: null,
    source: 'file',
    activeKey: () => key,
    legacyKey: () => {
      throw new Error('legacy key unavailable')
    },
    keyForVersion: (version) => {
      if (version !== 'general-v2') throw new Error('key unavailable')
      return key
    },
  }
}

function adapter(): AtomicUnitPayloadCipherAdapter {
  return new AtomicUnitPayloadCipherAdapter(new AuthenticatedJsonPayloadCipher({ keyRing: ring() }))
}

function recordContext() {
  return {
    tenantId: TENANT,
    workspaceKey: WORKSPACE,
    recordId: RECORD,
    recordKind: 'candidate' as const,
    payloadSchemaVersion: 'v1',
  }
}

function evidenceContext() {
  return {
    tenantId: TENANT,
    workspaceKey: WORKSPACE,
    recordId: RECORD,
    recordKind: 'candidate_evidence' as const,
    payloadSchemaVersion: 'v1',
  }
}

function objectWithExactBytes(
  base: Readonly<Record<string, JsonValue>>,
  textField: string,
  targetBytes: number
): { [key: string]: JsonValue } {
  const empty = { ...base, [textField]: '' }
  const remaining = targetBytes - serializedJsonPayloadBytes(empty)
  if (remaining < 0) throw new Error('fixture target is smaller than its JSON structure')
  const payload = { ...base, [textField]: 'x'.repeat(remaining) }
  expect(serializedJsonPayloadBytes(payload)).toBe(targetBytes)
  return payload
}

class RecordingCipher implements AuthenticatedJsonCipherBoundary {
  readonly calls: Array<{
    readonly operation: 'encrypt' | 'decrypt'
    readonly context: AuthenticatedJsonContext
    readonly maximumBytes: number
  }> = []

  constructor(private readonly decryptedPayload: JsonValue = { fixture: true }) {}

  encrypt(
    _payload: JsonValue,
    context: AuthenticatedJsonContext,
    maximumPlaintextBytes: number
  ): AuthenticatedJsonEnvelope {
    this.calls.push({ operation: 'encrypt', context, maximumBytes: maximumPlaintextBytes })
    return envelope()
  }

  decrypt(
    _envelope: AuthenticatedJsonEnvelope,
    context: AuthenticatedJsonContext,
    maximumPlaintextBytes: number
  ): JsonValue {
    this.calls.push({ operation: 'decrypt', context, maximumBytes: maximumPlaintextBytes })
    return this.decryptedPayload
  }
}

function envelope(): AuthenticatedJsonEnvelope {
  return {
    ciphertext: Buffer.from('ciphertext'),
    nonce: Buffer.alloc(12, 1),
    tag: Buffer.alloc(16, 2),
    keyVersion: 'general-v2',
  }
}

describe('AtomicUnitPayloadCipherAdapter', () => {
  it('round trips value, qualifier, and evidence-locator payloads', () => {
    const boundary = adapter()
    const value = { type: 'string', value: 'private value' } satisfies JsonValue
    const qualifiers = {
      schema_id: 'empty.v1',
      schema_version: 1,
      fields: {},
    } satisfies JsonValue
    const locator = { type: 'structured_field', field_path: ['body'] } satisfies JsonValue

    const valueEnvelope = boundary.encryptValue({
      ...recordContext(),
      valueType: 'string',
      payload: value,
    })
    const qualifierEnvelope = boundary.encryptQualifiers({
      ...recordContext(),
      payload: qualifiers,
    })
    const locatorEnvelope = boundary.encryptEvidenceLocator({
      ...evidenceContext(),
      payload: locator,
    })

    expect(
      boundary.decryptValue({
        ...recordContext(),
        valueType: 'string',
        envelope: valueEnvelope,
      })
    ).toEqual(value)
    expect(boundary.decryptQualifiers({ ...recordContext(), envelope: qualifierEnvelope })).toEqual(
      qualifiers
    )
    expect(
      boundary.decryptEvidenceLocator({
        ...evidenceContext(),
        envelope: locatorEnvelope,
      })
    ).toEqual(locator)
  })

  it('supplies fixed record, field, purpose, schema, and size contexts', () => {
    const cipher = new RecordingCipher()
    const boundary = new AtomicUnitPayloadCipherAdapter(cipher)

    boundary.encryptValue({
      ...recordContext(),
      valueType: 'string',
      payload: { type: 'string', value: 'private value' },
    })
    boundary.encryptQualifiers({
      ...recordContext(),
      recordKind: 'unit',
      payload: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
    })
    boundary.encryptEvidenceLocator({
      ...evidenceContext(),
      payload: { type: 'whole_object' },
    })

    expect(cipher.calls).toEqual([
      {
        operation: 'encrypt',
        maximumBytes: ATOMIC_UNIT_VALUE_MAX_BYTES,
        context: {
          tenantId: TENANT,
          workspaceKey: WORKSPACE,
          recordType: 'atomic_unit_candidate',
          recordId: RECORD,
          field: 'value',
          payloadSchemaVersion: 'atomic-unit-value/v1/string',
          purpose: 'atomic-unit.payload.value',
        },
      },
      {
        operation: 'encrypt',
        maximumBytes: ATOMIC_UNIT_QUALIFIERS_MAX_BYTES,
        context: {
          tenantId: TENANT,
          workspaceKey: WORKSPACE,
          recordType: 'atomic_unit',
          recordId: RECORD,
          field: 'qualifiers',
          payloadSchemaVersion: 'atomic-unit-qualifiers/v1',
          purpose: 'atomic-unit.payload.qualifiers',
        },
      },
      {
        operation: 'encrypt',
        maximumBytes: ATOMIC_UNIT_EVIDENCE_LOCATOR_MAX_BYTES,
        context: {
          tenantId: TENANT,
          workspaceKey: WORKSPACE,
          recordType: 'atomic_unit_candidate_evidence',
          recordId: RECORD,
          field: 'locator',
          payloadSchemaVersion: 'atomic-unit-evidence-locator/v1',
          purpose: 'atomic-unit.evidence.locator',
        },
      },
    ])
  })

  it('never duplicates an object reference into encrypted value content', () => {
    const boundary = adapter()
    const objectReferenceType = 'object_ref' as unknown as AtomicUnitEncryptableValueType
    const secretObjectId = 'external-object-123'
    let thrown: unknown
    try {
      boundary.encryptValue({
        ...recordContext(),
        valueType: objectReferenceType,
        payload: {
          type: 'object_ref',
          value: {
            tenant_id: TENANT,
            object_type: 'initiative',
            object_id: secretObjectId,
          },
        },
      })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toMatchObject({ code: 'AU_OBJECT_REFERENCE_PAYLOAD_FORBIDDEN' })
    expect((thrown as Error).message).toBe('AU_OBJECT_REFERENCE_PAYLOAD_FORBIDDEN')
    expect((thrown as Error).message).not.toContain(secretObjectId)
  })

  it('rejects record-type and field swaps', () => {
    const boundary = adapter()
    const valueEnvelope = boundary.encryptValue({
      ...recordContext(),
      valueType: 'string',
      payload: { type: 'string', value: 'private' },
    })

    expect(() =>
      boundary.decryptValue({
        ...recordContext(),
        recordKind: 'unit',
        valueType: 'string',
        envelope: valueEnvelope,
      })
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_DECRYPT_FAILED' }))
    expect(() =>
      boundary.decryptQualifiers({
        ...recordContext(),
        envelope: valueEnvelope,
      })
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_DECRYPT_FAILED' }))
  })

  it('rejects invalid canonical value, qualifier, and evidence-locator schemas before encryption', () => {
    const cipher = new RecordingCipher()
    const boundary = new AtomicUnitPayloadCipherAdapter(cipher)

    expect(() =>
      boundary.encryptValue({
        ...recordContext(),
        valueType: 'string',
        payload: { type: 'string', value: '' },
      })
    ).toThrowError(expect.objectContaining({ code: 'AU_ENCRYPTED_PAYLOAD_SHAPE_INVALID' }))
    expect(() =>
      boundary.encryptQualifiers({
        ...recordContext(),
        payload: {
          schema_id: 'empty.v1',
          schema_version: 1,
          fields: { unexpected: true },
        },
      })
    ).toThrowError(expect.objectContaining({ code: 'AU_ENCRYPTED_PAYLOAD_SHAPE_INVALID' }))
    expect(() =>
      boundary.encryptEvidenceLocator({
        ...evidenceContext(),
        payload: { type: 'whole_object', unexpected: true },
      })
    ).toThrowError(expect.objectContaining({ code: 'AU_ENCRYPTED_PAYLOAD_SHAPE_INVALID' }))
    expect(cipher.calls).toEqual([])
  })

  it('rejects invalid canonical schemas after authenticated decryption', () => {
    expect(() =>
      new AtomicUnitPayloadCipherAdapter(
        new RecordingCipher({ type: 'string', value: '' })
      ).decryptValue({
        ...recordContext(),
        valueType: 'string',
        envelope: envelope(),
      })
    ).toThrowError(expect.objectContaining({ code: 'AU_ENCRYPTED_PAYLOAD_SHAPE_INVALID' }))
    expect(() =>
      new AtomicUnitPayloadCipherAdapter(
        new RecordingCipher({
          schema_id: 'empty.v1',
          schema_version: 1,
          fields: { unexpected: true },
        })
      ).decryptQualifiers({
        ...recordContext(),
        envelope: envelope(),
      })
    ).toThrowError(expect.objectContaining({ code: 'AU_ENCRYPTED_PAYLOAD_SHAPE_INVALID' }))
    expect(() =>
      new AtomicUnitPayloadCipherAdapter(
        new RecordingCipher({ type: 'whole_object', unexpected: true })
      ).decryptEvidenceLocator({
        ...evidenceContext(),
        envelope: envelope(),
      })
    ).toThrowError(expect.objectContaining({ code: 'AU_ENCRYPTED_PAYLOAD_SHAPE_INVALID' }))
  })

  it('rechecks every fixed byte ceiling after decryption', () => {
    const oversizedValue = objectWithExactBytes(
      { type: 'string' },
      'value',
      ATOMIC_UNIT_VALUE_MAX_BYTES + 1
    )
    const oversizedQualifiers = objectWithExactBytes(
      {},
      'text',
      ATOMIC_UNIT_QUALIFIERS_MAX_BYTES + 1
    )
    const oversizedLocator = objectWithExactBytes(
      { type: 'whole_object' },
      'detail',
      ATOMIC_UNIT_EVIDENCE_LOCATOR_MAX_BYTES + 1
    )

    expect(() =>
      new AtomicUnitPayloadCipherAdapter(new RecordingCipher(oversizedValue)).decryptValue({
        ...recordContext(),
        valueType: 'string',
        envelope: envelope(),
      })
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_TOO_LARGE' }))
    expect(() =>
      new AtomicUnitPayloadCipherAdapter(
        new RecordingCipher(oversizedQualifiers)
      ).decryptQualifiers({
        ...recordContext(),
        envelope: envelope(),
      })
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_TOO_LARGE' }))
    expect(() =>
      new AtomicUnitPayloadCipherAdapter(
        new RecordingCipher(oversizedLocator)
      ).decryptEvidenceLocator({
        ...evidenceContext(),
        envelope: envelope(),
      })
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_TOO_LARGE' }))
  })
})
