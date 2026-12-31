import { describe, expect, it } from 'vitest'

import {
  AuthenticatedJsonPayloadCipher,
  serializedJsonPayloadBytes,
  type AuthenticatedJsonCipherBoundary,
  type AuthenticatedJsonContext,
  type AuthenticatedJsonEnvelope,
  type JsonValue,
} from '../../../security/AuthenticatedJsonPayloadCipher'
import type { VersionedKeyRing } from '../../../security/VersionedKeyRing'
import {
  SEMANTIC_PERSPECTIVE_REASONING_MAX_BYTES,
  SemanticPerspectivePayloadAdapter,
} from './SemanticPerspectivePayloadAdapter'

const TENANT = '11111111-1111-4111-8111-111111111111'
const WORKSPACE = '00000000-0000-0000-0000-000000000000'
const ASSESSMENT = '33333333-3333-4333-8333-333333333333'
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222'
const OTHER_WORKSPACE = '44444444-4444-4444-8444-444444444444'
const OTHER_ASSESSMENT = '55555555-5555-4555-8555-555555555555'

interface TestKeyRing {
  readonly ring: VersionedKeyRing
  readonly requestedVersions: string[]
}

function testKeyRing(
  activeVersion: string,
  available: Readonly<Record<string, string>>
): TestKeyRing {
  const requestedVersions: string[] = []
  return {
    requestedVersions,
    ring: {
      domain: 'general',
      activeVersion,
      legacyVersion: null,
      source: 'file',
      activeKey: () => {
        const key = available[activeVersion]
        if (!key) throw new Error('active key unavailable')
        return key
      },
      legacyKey: () => {
        throw new Error('legacy key unavailable')
      },
      keyForVersion: (version) => {
        requestedVersions.push(version)
        const key = available[version]
        if (!key) throw new Error('key unavailable')
        return key
      },
    },
  }
}

function context() {
  return {
    tenantId: TENANT,
    workspaceKey: WORKSPACE,
    assessmentId: ASSESSMENT,
    payloadSchemaVersion: 'v1',
  }
}

function envelope(): AuthenticatedJsonEnvelope {
  return {
    ciphertext: Buffer.from('ciphertext'),
    nonce: Buffer.alloc(12, 1),
    tag: Buffer.alloc(16, 2),
    keyVersion: 'general-v1',
  }
}

class RecordingCipher implements AuthenticatedJsonCipherBoundary {
  readonly calls: Array<{
    readonly operation: 'encrypt' | 'decrypt'
    readonly context: AuthenticatedJsonContext
    readonly maximumBytes: number
  }> = []

  constructor(private readonly decryptedPayload: JsonValue = { evidence: 'bounded' }) {}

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

function reasoningAtBytes(targetBytes: number): Readonly<Record<string, JsonValue>> {
  const empty = { reasoning: '' }
  const fixedBytes = serializedJsonPayloadBytes(empty)
  const result = { reasoning: 'x'.repeat(targetBytes - fixedBytes) }
  expect(serializedJsonPayloadBytes(result)).toBe(targetBytes)
  return result
}

const invalidReasoningValues: JsonValue[] = [null, [], 'reasoning', 1, true]

describe('SemanticPerspectivePayloadAdapter', () => {
  it('round trips one perspective reasoning object', () => {
    const keys = testKeyRing('general-v1', {
      'general-v1': 'shared-general-v1-key-material',
    })
    const adapter = new SemanticPerspectivePayloadAdapter(
      new AuthenticatedJsonPayloadCipher({ keyRing: keys.ring })
    )
    const reasoning = {
      interpretation: 'The principal explicitly qualified the assertion.',
      evidence_refs: ['object_ref:11111111-1111-4111-8111-111111111111'],
      confidence: 0.82,
    }

    const encrypted = adapter.encryptReasoning({ ...context(), reasoning })

    expect(encrypted.keyVersion).toBe('general-v1')
    expect(adapter.decryptReasoning({ ...context(), envelope: encrypted })).toEqual(reasoning)
  })

  it('binds the exact perspective AAD and shared reasoning limit', () => {
    const cipher = new RecordingCipher()
    const adapter = new SemanticPerspectivePayloadAdapter(cipher)

    adapter.encryptReasoning({ ...context(), reasoning: { assessment: 'qualified' } })
    adapter.decryptReasoning({ ...context(), envelope: envelope() })

    const expectedContext = {
      tenantId: TENANT,
      workspaceKey: WORKSPACE,
      recordType: 'atomic_unit_perspective_assessment',
      recordId: ASSESSMENT,
      field: 'reasoning',
      payloadSchemaVersion: 'atomic-unit-perspective-assessment/reasoning/v1',
      purpose: 'semantic-memory.perspective.reasoning',
    }
    expect(cipher.calls).toEqual([
      {
        operation: 'encrypt',
        context: expectedContext,
        maximumBytes: SEMANTIC_PERSPECTIVE_REASONING_MAX_BYTES,
      },
      {
        operation: 'decrypt',
        context: expectedContext,
        maximumBytes: SEMANTIC_PERSPECTIVE_REASONING_MAX_BYTES,
      },
    ])
  })

  it('accepts the exact reasoning ceiling and rejects one byte more', () => {
    const adapter = new SemanticPerspectivePayloadAdapter(new RecordingCipher())

    expect(() =>
      adapter.encryptReasoning({
        ...context(),
        reasoning: reasoningAtBytes(SEMANTIC_PERSPECTIVE_REASONING_MAX_BYTES),
      })
    ).not.toThrow()
    expect(() =>
      adapter.encryptReasoning({
        ...context(),
        reasoning: reasoningAtBytes(SEMANTIC_PERSPECTIVE_REASONING_MAX_BYTES + 1),
      })
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_TOO_LARGE' }))
  })

  it.each(invalidReasoningValues)('rejects non-object reasoning on encrypt: %j', (reasoning) => {
    const adapter = new SemanticPerspectivePayloadAdapter(new RecordingCipher())

    expect(() => adapter.encryptReasoning({ ...context(), reasoning })).toThrowError(
      expect.objectContaining({
        code: 'SEMANTIC_PERSPECTIVE_REASONING_SHAPE_INVALID',
      })
    )
  })

  it.each(invalidReasoningValues)('rejects non-object reasoning after decrypt: %j', (reasoning) => {
    const adapter = new SemanticPerspectivePayloadAdapter(new RecordingCipher(reasoning))

    expect(() => adapter.decryptReasoning({ ...context(), envelope: envelope() })).toThrowError(
      expect.objectContaining({
        code: 'SEMANTIC_PERSPECTIVE_REASONING_SHAPE_INVALID',
      })
    )
  })

  it('revalidates the reasoning ceiling after decrypt', () => {
    const adapter = new SemanticPerspectivePayloadAdapter(
      new RecordingCipher(reasoningAtBytes(SEMANTIC_PERSPECTIVE_REASONING_MAX_BYTES + 1))
    )

    expect(() => adapter.decryptReasoning({ ...context(), envelope: envelope() })).toThrowError(
      expect.objectContaining({ code: 'AUTH_JSON_PAYLOAD_TOO_LARGE' })
    )
  })

  it('rejects tampering and tenant, workspace, assessment, or schema swaps', () => {
    const keys = testKeyRing('general-v1', {
      'general-v1': 'shared-general-v1-key-material',
    })
    const adapter = new SemanticPerspectivePayloadAdapter(
      new AuthenticatedJsonPayloadCipher({ keyRing: keys.ring })
    )
    const encrypted = adapter.encryptReasoning({
      ...context(),
      reasoning: { interpretation: 'private reasoning' },
    })

    expect(() =>
      adapter.decryptReasoning({
        ...context(),
        envelope: {
          ...encrypted,
          ciphertext: Buffer.from(encrypted.ciphertext).fill(0),
        },
      })
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_DECRYPT_FAILED' }))
    for (const changedContext of [
      { ...context(), tenantId: OTHER_TENANT },
      { ...context(), workspaceKey: OTHER_WORKSPACE },
      { ...context(), assessmentId: OTHER_ASSESSMENT },
      { ...context(), payloadSchemaVersion: 'v2' },
    ]) {
      expect(() =>
        adapter.decryptReasoning({ ...changedContext, envelope: encrypted })
      ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_DECRYPT_FAILED' }))
    }
  })

  it('uses the active key version for writes and exact stored versions for rotation reads', () => {
    const oldKeys = testKeyRing('general-v1', {
      'general-v1': 'shared-general-v1-key-material',
    })
    const oldAdapter = new SemanticPerspectivePayloadAdapter(
      new AuthenticatedJsonPayloadCipher({ keyRing: oldKeys.ring })
    )
    const oldEnvelope = oldAdapter.encryptReasoning({
      ...context(),
      reasoning: { interpretation: 'old encrypted reasoning' },
    })
    const rotatingKeys = testKeyRing('general-v2', {
      'general-v1': 'shared-general-v1-key-material',
      'general-v2': 'shared-general-v2-key-material',
    })
    const rotatingAdapter = new SemanticPerspectivePayloadAdapter(
      new AuthenticatedJsonPayloadCipher({ keyRing: rotatingKeys.ring })
    )

    expect(rotatingAdapter.decryptReasoning({ ...context(), envelope: oldEnvelope })).toEqual({
      interpretation: 'old encrypted reasoning',
    })
    expect(rotatingKeys.requestedVersions).toEqual(['general-v1'])
    expect(
      rotatingAdapter.encryptReasoning({
        ...context(),
        reasoning: { interpretation: 'new encrypted reasoning' },
      }).keyVersion
    ).toBe('general-v2')
  })

  it('fails closed when the envelope exact key version is unavailable', () => {
    const oldKeys = testKeyRing('general-v1', {
      'general-v1': 'shared-general-v1-key-material',
    })
    const oldEnvelope = new SemanticPerspectivePayloadAdapter(
      new AuthenticatedJsonPayloadCipher({ keyRing: oldKeys.ring })
    ).encryptReasoning({
      ...context(),
      reasoning: { interpretation: 'old encrypted reasoning' },
    })
    const newOnlyKeys = testKeyRing('general-v2', {
      'general-v2': 'shared-general-v2-key-material',
    })
    const newOnlyAdapter = new SemanticPerspectivePayloadAdapter(
      new AuthenticatedJsonPayloadCipher({ keyRing: newOnlyKeys.ring })
    )

    expect(() =>
      newOnlyAdapter.decryptReasoning({ ...context(), envelope: oldEnvelope })
    ).toThrowError(expect.objectContaining({ code: 'AUTH_JSON_KEY_UNAVAILABLE' }))
    expect(newOnlyKeys.requestedVersions).toEqual(['general-v1'])
  })
})
