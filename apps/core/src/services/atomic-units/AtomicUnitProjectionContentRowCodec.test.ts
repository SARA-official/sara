import { randomUUID } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { AuthenticatedJsonPayloadCipher } from '../../security/AuthenticatedJsonPayloadCipher'
import type { VersionedKeyRing } from '../../security/VersionedKeyRing'
import { AtomicUnitCompatibilityProjectionService } from './AtomicUnitCompatibilityProjectionService'
import { AtomicUnitProjectionContentRowCodec } from './AtomicUnitProjectionContentRowCodec'
import { AtomicUnitProjectionPayloadAdapter } from './AtomicUnitProjectionPayloadAdapter'
import { AtomicUnitProjectionRenderer } from './AtomicUnitProjectionRenderer'

const TENANT = '11111111-1111-4111-8111-111111111111'
const WORKSPACE = '00000000-0000-0000-0000-000000000000'
const UNIT = '33333333-3333-4333-8333-333333333333'
const PRIVATE_TITLE = 'private projection title fixture'
const PRIVATE_VALUE = 'private projection value fixture'
const PRIVATE_LIMITATION = 'private projection limitation fixture'
const PRIVATE_OMISSION = 'private projection omission fixture'
const PRIVATE_CONTINUATION = 'private://projection-continuation'
const PRIVATE_CONTRADICTION = 'private projection contradiction fixture'
const PRIVATE_STALENESS = 'private projection staleness fixture'

function keyRing(): VersionedKeyRing {
  const key = 'atomic-unit-projection-row-codec-test-key-material'
  return {
    domain: 'general',
    activeVersion: 'general-projection-v1',
    legacyVersion: null,
    source: 'file',
    activeKey: () => key,
    legacyKey: () => {
      throw new Error('legacy key unavailable')
    },
    keyForVersion: (version) => {
      if (version !== 'general-projection-v1') throw new Error('key unavailable')
      return key
    },
  }
}

function payloadAdapter(): AtomicUnitProjectionPayloadAdapter {
  return new AtomicUnitProjectionPayloadAdapter(
    new AuthenticatedJsonPayloadCipher({ keyRing: keyRing() })
  )
}

function projectionFixture() {
  const projection = new AtomicUnitCompatibilityProjectionService(
    'projection-content-row-codec-fixture-key'
  ).build(
    new AtomicUnitProjectionRenderer().render({
      tenant_scope_hash: 'd2'.repeat(32),
      record_type: 'initiative_context',
      object_family: 'initiative',
      primary_entity_id_hash: 'd1'.repeat(32),
      projection_contract_version: '1.0.0',
      selection_revision: 'd3'.repeat(32),
      language: 'en',
      label_registry_version: '1.0.0',
      renderer_version: '1.0.0',
      model: null,
      prompt_version: null,
      title: PRIVATE_TITLE,
      coverage: { status: 'partial', limitations: [PRIVATE_LIMITATION] },
      omissions: {
        count: 1,
        reasons: [PRIVATE_OMISSION],
        continuation_ref: PRIVATE_CONTINUATION,
      },
      selected_units: [
        {
          unit_id: UNIT,
          semantic_fingerprint: 'a1'.repeat(32),
          source_set_hash: 'a2'.repeat(32),
          evidence_set_hash: 'a3'.repeat(32),
          source_origin: 'current_typed_evidence',
          label_key: 'initiative.private',
          label_schema_version: '1',
          unit_type: 'fact',
          lifecycle_state: 'active',
          contradiction_group_id: null,
          value_json: { type: 'string', value: PRIVATE_VALUE },
          sensitivity: 'internal',
          stale_after: null,
        },
      ],
      legacy_fallback_record_id: null,
    })
  )
  return {
    ...projection,
    contradictions: [
      {
        contradiction_group_id: '55555555-5555-4555-8555-555555555555',
        unit_ids: [UNIT],
        sides: [PRIVATE_CONTRADICTION],
      },
    ],
    staleness: {
      ...projection.staleness,
      reason: PRIVATE_STALENESS,
    },
  }
}

function contentContext(
  overrides: Partial<Parameters<AtomicUnitProjectionContentRowCodec['encode']>[0]> = {}
) {
  return {
    tenantId: TENANT,
    workspaceKey: WORKSPACE,
    projectionId: randomUUID(),
    recordType: 'initiative_context',
    contentSchema: projectionFixture().schema,
    schemaVersion: 1,
    sensitivity: 'sensitive' as const,
    ...overrides,
  }
}

function expectContentFailure(callback: () => unknown, code: string): void {
  let thrown: unknown
  try {
    callback()
  } catch (error) {
    thrown = error
  }
  expect(thrown).toMatchObject({ code })
  expect((thrown as Error).message).toBe(code)
  expect((thrown as Error).message).not.toContain(PRIVATE_VALUE)
}

describe('AtomicUnitProjectionContentRowCodec', () => {
  it.each(['public', 'internal', 'confidential'] as const)(
    'preserves the plaintext projection row shape for %s content',
    (sensitivity) => {
      const codec = new AtomicUnitProjectionContentRowCodec()
      const context = contentContext({ sensitivity })
      const projection = projectionFixture()
      const row = codec.encode(context, projection)

      expect(row.content_json).toEqual(projection)
      expect(row.content_ciphertext).toBeNull()
      expect(codec.decode(context, row)).toEqual(projection)
    }
  )

  it.each(['sensitive', 'restricted'] as const)(
    'round trips %s content without protected plaintext columns',
    (sensitivity) => {
      const codec = new AtomicUnitProjectionContentRowCodec(payloadAdapter())
      const context = contentContext({ sensitivity })
      const projection = projectionFixture()
      const row = codec.encode(context, projection)

      expect(row.content_json).toBeNull()
      expect(row.content_ciphertext).toBeInstanceOf(Buffer)
      for (const protectedText of [
        PRIVATE_TITLE,
        PRIVATE_VALUE,
        PRIVATE_LIMITATION,
        PRIVATE_OMISSION,
        PRIVATE_CONTINUATION,
        PRIVATE_CONTRADICTION,
        PRIVATE_STALENESS,
      ]) {
        expect(JSON.stringify(row)).not.toContain(protectedText)
      }
      expect(codec.decode(context, row)).toEqual(projection)
    }
  )

  it('fails closed without an adapter and for mixed or partial row shapes', () => {
    const context = contentContext()
    const encrypted = new AtomicUnitProjectionContentRowCodec(payloadAdapter()).encode(
      context,
      projectionFixture()
    )
    const codec = new AtomicUnitProjectionContentRowCodec()

    expectContentFailure(
      () => codec.encode(context, projectionFixture()),
      'AU_PROJECTION_CONTENT_ADAPTER_REQUIRED'
    )
    expectContentFailure(
      () => codec.decode(context, encrypted),
      'AU_PROJECTION_CONTENT_ADAPTER_REQUIRED'
    )
    expectContentFailure(
      () => codec.decode(context, { ...encrypted, content_json: projectionFixture() }),
      'AU_PROJECTION_CONTENT_ROW_SHAPE_INVALID'
    )
    expectContentFailure(
      () => codec.decode(context, { ...encrypted, content_nonce: null }),
      'AU_PROJECTION_CONTENT_ROW_SHAPE_INVALID'
    )
  })

  it('rejects tampering, context changes, and envelope swaps', () => {
    const codec = new AtomicUnitProjectionContentRowCodec(payloadAdapter())
    const context = contentContext()
    const otherContext = contentContext()
    const row = codec.encode(context, projectionFixture())
    const otherRow = codec.encode(otherContext, projectionFixture())

    expect(() =>
      codec.decode(context, {
        ...row,
        content_ciphertext: Buffer.from(row.content_ciphertext as Buffer).fill(0),
      })
    ).toThrow()
    for (const changes of [
      { tenantId: '22222222-2222-4222-8222-222222222222' },
      { workspaceKey: '44444444-4444-4444-8444-444444444444' },
      { projectionId: randomUUID() },
      { recordType: 'contact_context' },
      { contentSchema: 'sara.object-projection.other.v1' },
      { schemaVersion: 2 },
    ]) {
      expect(() => codec.decode({ ...context, ...changes }, row)).toThrow()
    }
    expect(() =>
      codec.decode(context, {
        ...row,
        content_ciphertext: otherRow.content_ciphertext,
        content_nonce: otherRow.content_nonce,
        content_tag: otherRow.content_tag,
        content_key_version: otherRow.content_key_version,
      })
    ).toThrow()
  })
})
