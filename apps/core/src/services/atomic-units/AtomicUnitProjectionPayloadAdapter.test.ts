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
  ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES,
  AtomicUnitProjectionPayloadAdapter,
} from './AtomicUnitProjectionPayloadAdapter'

const TENANT = '11111111-1111-4111-8111-111111111111'
const WORKSPACE = '00000000-0000-0000-0000-000000000000'
const PROJECTION = '33333333-3333-4333-8333-333333333333'

function ring(): VersionedKeyRing {
  const key = 'general-projection-adapter-key-material'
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

function context() {
  return {
    tenantId: TENANT,
    workspaceKey: WORKSPACE,
    projectionId: PROJECTION,
    contentSchema: 'sara.object-projection.v1',
    schemaVersion: 1,
  }
}

function payloadAtBytes(targetBytes: number): { [key: string]: JsonValue } {
  const empty = { record_type: 'initiative_wiki', markdown: '' }
  const remaining = targetBytes - serializedJsonPayloadBytes(empty)
  if (remaining < 0) throw new Error('projection fixture target is too small')
  const payload = { ...empty, markdown: 'x'.repeat(remaining) }
  expect(serializedJsonPayloadBytes(payload)).toBe(targetBytes)
  return payload
}

class ProjectionRecordingCipher implements AuthenticatedJsonCipherBoundary {
  call:
    | {
        readonly operation: 'encrypt' | 'decrypt'
        readonly context: AuthenticatedJsonContext
        readonly maximumBytes: number
      }
    | undefined

  constructor(private readonly decryptedPayload: JsonValue = { fixture: true }) {}

  encrypt(
    _payload: JsonValue,
    authenticatedContext: AuthenticatedJsonContext,
    maximumPlaintextBytes: number
  ): AuthenticatedJsonEnvelope {
    this.call = {
      operation: 'encrypt',
      context: authenticatedContext,
      maximumBytes: maximumPlaintextBytes,
    }
    return envelope()
  }

  decrypt(
    _envelope: AuthenticatedJsonEnvelope,
    authenticatedContext: AuthenticatedJsonContext,
    maximumPlaintextBytes: number
  ): JsonValue {
    this.call = {
      operation: 'decrypt',
      context: authenticatedContext,
      maximumBytes: maximumPlaintextBytes,
    }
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

describe('AtomicUnitProjectionPayloadAdapter', () => {
  it('round trips projection content with the exact fixed context', () => {
    const boundary = new AtomicUnitProjectionPayloadAdapter(
      new AuthenticatedJsonPayloadCipher({ keyRing: ring() })
    )
    const payload = {
      record_type: 'initiative_wiki',
      sections: [{ key: 'summary', text: 'private projection content' }],
    } satisfies JsonValue

    const encrypted = boundary.encryptContent({ ...context(), payload })
    expect(boundary.decryptContent({ ...context(), envelope: encrypted })).toEqual(payload)
  })

  it('supplies fixed projection record, field, purpose, schema, and size context', () => {
    const cipher = new ProjectionRecordingCipher()
    const boundary = new AtomicUnitProjectionPayloadAdapter(cipher)
    boundary.encryptContent({ ...context(), payload: { fixture: true } })

    expect(cipher.call).toEqual({
      operation: 'encrypt',
      maximumBytes: ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES,
      context: {
        tenantId: TENANT,
        workspaceKey: WORKSPACE,
        recordType: 'object_projection',
        recordId: PROJECTION,
        field: 'content',
        payloadSchemaVersion: 'object-projection/sara.object-projection.v1/record-v1',
        purpose: 'atomic-unit.projection.content',
      },
    })
  })

  it('accepts the exact content boundary and rejects oversized plaintext', () => {
    const boundary = new AtomicUnitProjectionPayloadAdapter(
      new AuthenticatedJsonPayloadCipher({ keyRing: ring() })
    )
    const exact = payloadAtBytes(ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES)
    const oversized = payloadAtBytes(ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES + 1)

    expect(() => boundary.encryptContent({ ...context(), payload: exact })).not.toThrow()
    expect(() => boundary.encryptContent({ ...context(), payload: oversized })).toThrowError(
      expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_TOO_LARGE' })
    )
  })

  it('rechecks the content boundary and object shape after decryption', () => {
    const oversized = payloadAtBytes(ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES + 1)
    expect(() =>
      new AtomicUnitProjectionPayloadAdapter(
        new ProjectionRecordingCipher(oversized)
      ).decryptContent({
        ...context(),
        envelope: envelope(),
      })
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_TOO_LARGE' }))
    expect(() =>
      new AtomicUnitProjectionPayloadAdapter(
        new ProjectionRecordingCipher('not-an-object')
      ).decryptContent({
        ...context(),
        envelope: envelope(),
      })
    ).toThrowError(expect.objectContaining({ code: 'AU_PROJECTION_PAYLOAD_SHAPE_INVALID' }))
  })

  it('rejects a projection schema-version swap', () => {
    const boundary = new AtomicUnitProjectionPayloadAdapter(
      new AuthenticatedJsonPayloadCipher({ keyRing: ring() })
    )
    const encrypted = boundary.encryptContent({
      ...context(),
      payload: { private: 'projection' },
    })
    expect(() =>
      boundary.decryptContent({
        ...context(),
        schemaVersion: 2,
        envelope: encrypted,
      })
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_DECRYPT_FAILED' }))
  })
})
