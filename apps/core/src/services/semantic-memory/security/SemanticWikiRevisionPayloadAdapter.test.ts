import { describe, expect, it } from 'vitest'

import type { VersionedKeyRing } from '../../../security/VersionedKeyRing'
import {
  AuthenticatedJsonPayloadCipher,
  serializedJsonPayloadBytes,
  type AuthenticatedJsonCipherBoundary,
  type AuthenticatedJsonContext,
  type AuthenticatedJsonEnvelope,
  type JsonValue,
} from '../../../security/AuthenticatedJsonPayloadCipher'
import {
  SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES,
  SemanticWikiRevisionPayloadAdapter,
} from './SemanticWikiRevisionPayloadAdapter'

const TENANT = '11111111-1111-4111-8111-111111111111'
const WORKSPACE = '00000000-0000-0000-0000-000000000000'
const REVISION = '33333333-3333-4333-8333-333333333333'

function ring(): VersionedKeyRing {
  const key = 'general-wiki-revision-adapter-key'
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
    revisionId: REVISION,
    payloadSchemaVersion: 'v1',
  }
}

function stringAtBytes(targetBytes: number): string {
  const payload = 'x'.repeat(targetBytes - 2)
  expect(serializedJsonPayloadBytes(payload)).toBe(targetBytes)
  return payload
}

class WikiRecordingCipher implements AuthenticatedJsonCipherBoundary {
  readonly calls: Array<{
    readonly operation: 'encrypt' | 'decrypt'
    readonly context: AuthenticatedJsonContext
    readonly maximumBytes: number
  }> = []

  constructor(private readonly decryptedPayload: JsonValue = { fixture: true }) {}

  encrypt(
    _payload: JsonValue,
    authenticatedContext: AuthenticatedJsonContext,
    maximumPlaintextBytes: number
  ): AuthenticatedJsonEnvelope {
    this.calls.push({
      operation: 'encrypt',
      context: authenticatedContext,
      maximumBytes: maximumPlaintextBytes,
    })
    return envelope()
  }

  decrypt(
    _envelope: AuthenticatedJsonEnvelope,
    authenticatedContext: AuthenticatedJsonContext,
    maximumPlaintextBytes: number
  ): JsonValue {
    this.calls.push({
      operation: 'decrypt',
      context: authenticatedContext,
      maximumBytes: maximumPlaintextBytes,
    })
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

describe('SemanticWikiRevisionPayloadAdapter', () => {
  it('round trips submitted, semantic-diff, and result payloads independently', () => {
    const boundary = new SemanticWikiRevisionPayloadAdapter(
      new AuthenticatedJsonPayloadCipher({ keyRing: ring() })
    )
    const submitted = '# Private one-item edit'
    const semanticDiff = { add: [{ label: 'initiative.risk', value: 'private' }] }
    const result = { status: 'applied', replacement_count: 1 }

    const submittedEnvelope = boundary.encryptSubmitted({ ...context(), payload: submitted })
    const diffEnvelope = boundary.encryptSemanticDiff({
      ...context(),
      payload: semanticDiff,
    })
    const resultEnvelope = boundary.encryptResult({ ...context(), payload: result })

    expect(boundary.decryptSubmitted({ ...context(), envelope: submittedEnvelope })).toBe(submitted)
    expect(boundary.decryptSemanticDiff({ ...context(), envelope: diffEnvelope })).toEqual(
      semanticDiff
    )
    expect(boundary.decryptResult({ ...context(), envelope: resultEnvelope })).toEqual(result)
  })

  it('supplies fixed Wiki record, field, purpose, schema, and independent size contexts', () => {
    const cipher = new WikiRecordingCipher()
    const boundary = new SemanticWikiRevisionPayloadAdapter(cipher)
    boundary.encryptSubmitted({ ...context(), payload: 'submitted' })
    boundary.encryptSemanticDiff({ ...context(), payload: { diff: true } })
    boundary.encryptResult({ ...context(), payload: { result: true } })

    expect(cipher.calls).toEqual([
      expectedCall('submitted'),
      expectedCall('semantic_diff'),
      expectedCall('result'),
    ])
  })

  it.each([
    ['submitted', 'encryptSubmitted'],
    ['semantic diff', 'encryptSemanticDiff'],
    ['result', 'encryptResult'],
  ] as const)('accepts the exact %s boundary and rejects an oversized field', (_label, method) => {
    const boundary = new SemanticWikiRevisionPayloadAdapter(
      new AuthenticatedJsonPayloadCipher({ keyRing: ring() })
    )
    const exact = stringAtBytes(SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES)
    const oversized = stringAtBytes(SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES + 1)

    expect(() => boundary[method]({ ...context(), payload: exact })).not.toThrow()
    expect(() => boundary[method]({ ...context(), payload: oversized })).toThrowError(
      expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_TOO_LARGE' })
    )
  })

  it.each([
    ['submitted', 'decryptSubmitted'],
    ['semantic diff', 'decryptSemanticDiff'],
    ['result', 'decryptResult'],
  ] as const)('rechecks the %s boundary after decryption', (_label, method) => {
    const oversized = stringAtBytes(SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES + 1)
    const boundary = new SemanticWikiRevisionPayloadAdapter(new WikiRecordingCipher(oversized))
    expect(() => boundary[method]({ ...context(), envelope: envelope() })).toThrowError(
      expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_TOO_LARGE' })
    )
  })

  it('rejects field and payload-schema swaps', () => {
    const boundary = new SemanticWikiRevisionPayloadAdapter(
      new AuthenticatedJsonPayloadCipher({ keyRing: ring() })
    )
    const submitted = boundary.encryptSubmitted({
      ...context(),
      payload: 'private edit',
    })

    expect(() => boundary.decryptResult({ ...context(), envelope: submitted })).toThrowError(
      expect.objectContaining({ code: 'AUTH_JSON_DECRYPT_FAILED' })
    )
    expect(() =>
      boundary.decryptSubmitted({
        ...context(),
        payloadSchemaVersion: 'v2',
        envelope: submitted,
      })
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_DECRYPT_FAILED' }))
  })
})

function expectedCall(field: 'submitted' | 'semantic_diff' | 'result') {
  return {
    operation: 'encrypt',
    maximumBytes: SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES,
    context: {
      tenantId: TENANT,
      workspaceKey: WORKSPACE,
      recordType: 'object_wiki_revision',
      recordId: REVISION,
      field,
      payloadSchemaVersion: `object-wiki-revision/${field}/v1`,
      purpose: `semantic-memory.wiki-revision.${field}`,
    },
  }
}
