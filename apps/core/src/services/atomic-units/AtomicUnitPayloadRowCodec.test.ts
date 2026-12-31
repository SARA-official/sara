import { describe, expect, it } from 'vitest'

import { AuthenticatedJsonPayloadCipher } from '../../security/AuthenticatedJsonPayloadCipher'
import type { VersionedKeyRing } from '../../security/VersionedKeyRing'
import { AtomicUnitPayloadCipherAdapter } from './AtomicUnitPayloadCipherAdapter'
import {
  AtomicUnitPayloadRowCodec,
  type AtomicUnitEvidenceLocatorColumns,
  type AtomicUnitPayloadColumns,
} from './AtomicUnitPayloadRowCodec'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222'
const WORKSPACE = '00000000-0000-0000-0000-000000000000'
const OTHER_WORKSPACE = '44444444-4444-4444-8444-444444444444'
const RECORD = '33333333-3333-4333-8333-333333333333'
const OTHER_RECORD = '55555555-5555-4555-8555-555555555555'

const VALUE = { type: 'string', value: 'private fixture value' } as const
const QUALIFIERS = { schema_id: 'empty.v1', schema_version: 1, fields: {} } as const
const LOCATOR = { type: 'structured_field', field_path: ['body'] } as const

function ring(): VersionedKeyRing {
  const key = 'atomic-unit-row-codec-test-key-material'
  return {
    domain: 'general',
    activeVersion: 'general-v3',
    legacyVersion: null,
    source: 'file',
    activeKey: () => key,
    legacyKey: () => {
      throw new Error('legacy key unavailable')
    },
    keyForVersion: (version) => {
      if (version !== 'general-v3') throw new Error('key unavailable')
      return key
    },
  }
}

function codec(): AtomicUnitPayloadRowCodec {
  return new AtomicUnitPayloadRowCodec(
    new AtomicUnitPayloadCipherAdapter(new AuthenticatedJsonPayloadCipher({ keyRing: ring() }))
  )
}

function payloadContext(
  overrides: Partial<Parameters<AtomicUnitPayloadRowCodec['encodePayload']>[0]> = {}
) {
  return {
    tenantId: TENANT,
    workspaceKey: WORKSPACE,
    recordId: RECORD,
    recordKind: 'candidate' as const,
    schemaVersion: '1',
    qualifierSchemaVersion: '1',
    valueType: 'string',
    sensitivity: 'sensitive',
    hasObjectReference: false,
    value: VALUE,
    qualifiers: QUALIFIERS,
    ...overrides,
  }
}

function evidenceContext(
  overrides: Partial<Parameters<AtomicUnitPayloadRowCodec['encodeEvidenceLocator']>[0]> = {}
) {
  return {
    tenantId: TENANT,
    workspaceKey: WORKSPACE,
    recordId: RECORD,
    recordKind: 'candidate_evidence' as const,
    schemaVersion: '1',
    sensitivity: 'sensitive',
    locator: LOCATOR,
    ...overrides,
  }
}

function expectCodecFailure(callback: () => unknown, code: string): void {
  let thrown: unknown
  try {
    callback()
  } catch (error) {
    thrown = error
  }
  expect(thrown).toMatchObject({ code })
  expect((thrown as Error).message).toBe(code)
  expect((thrown as Error).message).not.toContain(VALUE.value)
}

describe('AtomicUnitPayloadRowCodec', () => {
  it.each(['public', 'internal', 'confidential'])(
    'preserves the compatible plaintext row shape for %s payloads',
    (sensitivity) => {
      const row = new AtomicUnitPayloadRowCodec().encodePayload(payloadContext({ sensitivity }))

      expect(row).toMatchObject({
        value_json: VALUE,
        value_ciphertext: null,
        value_nonce: null,
        value_tag: null,
        value_key_version: null,
        qualifiers_json: QUALIFIERS,
        qualifiers_ciphertext: null,
        qualifiers_nonce: null,
        qualifiers_tag: null,
        qualifiers_key_version: null,
      })
      expect(
        new AtomicUnitPayloadRowCodec().decodePayload({
          ...payloadContext({ sensitivity }),
          row,
        })
      ).toEqual({ value: VALUE, qualifiers: QUALIFIERS })
    }
  )

  it('preserves legacy-compatible plaintext JSON objects without weakening protected shapes', () => {
    const boundary = new AtomicUnitPayloadRowCodec()
    const payload = payloadContext({
      sensitivity: 'internal',
      value: { legacy: 'value' },
      qualifiers: {},
    })
    const evidence = evidenceContext({ sensitivity: 'internal', locator: {} })

    expect(boundary.decodePayload({ ...payload, row: boundary.encodePayload(payload) })).toEqual({
      value: { legacy: 'value' },
      qualifiers: {},
    })
    expect(
      boundary.decodeEvidenceLocator({
        ...evidence,
        row: boundary.encodeEvidenceLocator(evidence),
      })
    ).toEqual({})
  })

  it.each(['sensitive', 'restricted'])(
    'stores no plaintext and round trips candidate and Unit payloads for %s data',
    (sensitivity) => {
      for (const recordKind of ['candidate', 'unit'] as const) {
        const boundary = codec()
        const input = payloadContext({ sensitivity, recordKind })
        const row = boundary.encodePayload(input)

        expect(row.value_json).toBeNull()
        expect(row.qualifiers_json).toBeNull()
        expect(row.value_ciphertext).toBeInstanceOf(Buffer)
        expect(row.qualifiers_ciphertext).toBeInstanceOf(Buffer)
        expect(JSON.stringify(row)).not.toContain(VALUE.value)
        expect(boundary.decodePayload({ ...input, row })).toEqual({
          value: VALUE,
          qualifiers: QUALIFIERS,
        })
      }
    }
  )

  it.each(['candidate_evidence', 'unit_evidence'] as const)(
    'stores no plaintext and round trips %s locators',
    (recordKind) => {
      const boundary = codec()
      const input = evidenceContext({ recordKind })
      const row = boundary.encodeEvidenceLocator(input)

      expect(row.locator_json).toBeNull()
      expect(row.locator_ciphertext).toBeInstanceOf(Buffer)
      expect(JSON.stringify(row)).not.toContain('body')
      expect(boundary.decodeEvidenceLocator({ ...input, row })).toEqual(LOCATOR)
    }
  )

  it('keeps object-reference values structural and never writes value payload columns', () => {
    const boundary = codec()
    const input = payloadContext({
      valueType: 'object_ref',
      value: {
        type: 'object_ref',
        value: {
          tenant_id: TENANT,
          object_type: 'initiative',
          object_id: 'external-object',
        },
      },
      hasObjectReference: true,
    })
    const row = boundary.encodePayload(input)

    expect(row.value_json).toBeNull()
    expect(row.value_ciphertext).toBeNull()
    expect(row.value_nonce).toBeNull()
    expect(row.value_tag).toBeNull()
    expect(row.value_key_version).toBeNull()
    expect(boundary.decodePayload({ ...input, row })).toEqual({
      value: undefined,
      qualifiers: QUALIFIERS,
    })
  })

  it('fails closed without an injected cipher for protected writes and reads', () => {
    const plain = new AtomicUnitPayloadRowCodec()
    expectCodecFailure(() => plain.encodePayload(payloadContext()), 'AU_PAYLOAD_CODEC_REQUIRED')
    expectCodecFailure(
      () => plain.encodeEvidenceLocator(evidenceContext()),
      'AU_PAYLOAD_CODEC_REQUIRED'
    )

    const row = codec().encodePayload(payloadContext())
    const evidenceRow = codec().encodeEvidenceLocator(evidenceContext())
    expectCodecFailure(
      () => plain.decodePayload({ ...payloadContext(), row }),
      'AU_PAYLOAD_CODEC_REQUIRED'
    )
    expectCodecFailure(
      () => plain.decodeEvidenceLocator({ ...evidenceContext(), row: evidenceRow }),
      'AU_PAYLOAD_CODEC_REQUIRED'
    )
  })

  it('rejects partial and mixed payload and locator row shapes', () => {
    const boundary = codec()
    const payloadRow = boundary.encodePayload(payloadContext())
    const locatorRow = boundary.encodeEvidenceLocator(evidenceContext())

    expectCodecFailure(
      () =>
        boundary.decodePayload({
          ...payloadContext(),
          row: { ...payloadRow, value_nonce: null },
        }),
      'AU_PAYLOAD_ROW_SHAPE_INVALID'
    )
    expectCodecFailure(
      () =>
        boundary.decodePayload({
          ...payloadContext(),
          row: { ...payloadRow, value_json: VALUE },
        }),
      'AU_PAYLOAD_ROW_SHAPE_INVALID'
    )
    expectCodecFailure(
      () =>
        boundary.decodeEvidenceLocator({
          ...evidenceContext(),
          row: { ...locatorRow, locator_tag: null },
        }),
      'AU_PAYLOAD_ROW_SHAPE_INVALID'
    )
  })

  it('binds encrypted payloads to tenant, workspace, record, kind, field, and schema', () => {
    const boundary = codec()
    const row = boundary.encodePayload(payloadContext())

    for (const changes of [
      { tenantId: OTHER_TENANT },
      { workspaceKey: OTHER_WORKSPACE },
      { recordId: OTHER_RECORD },
      { recordKind: 'unit' as const },
      { schemaVersion: '2' },
      { qualifierSchemaVersion: '2' },
    ]) {
      expect(() =>
        boundary.decodePayload({
          ...payloadContext(changes),
          row,
        })
      ).toThrow()
    }

    const swapped: AtomicUnitPayloadColumns = {
      ...row,
      value_ciphertext: row.qualifiers_ciphertext,
      value_nonce: row.qualifiers_nonce,
      value_tag: row.qualifiers_tag,
      value_key_version: row.qualifiers_key_version,
    }
    expect(() => boundary.decodePayload({ ...payloadContext(), row: swapped })).toThrow()
  })

  it('binds evidence locators to their complete context and detects tampering', () => {
    const boundary = codec()
    const row = boundary.encodeEvidenceLocator(evidenceContext())
    const tampered: AtomicUnitEvidenceLocatorColumns = {
      ...row,
      locator_ciphertext: Buffer.from(row.locator_ciphertext as Buffer).fill(0),
    }

    expect(() => boundary.decodeEvidenceLocator({ ...evidenceContext(), row: tampered })).toThrow()
    for (const changes of [
      { tenantId: OTHER_TENANT },
      { workspaceKey: OTHER_WORKSPACE },
      { recordId: OTHER_RECORD },
      { recordKind: 'unit_evidence' as const },
      { schemaVersion: '2' },
    ]) {
      expect(() =>
        boundary.decodeEvidenceLocator({
          ...evidenceContext(changes),
          row,
        })
      ).toThrow()
    }
  })
})
