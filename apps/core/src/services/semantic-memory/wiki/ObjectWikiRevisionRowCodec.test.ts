import { randomUUID } from 'node:crypto'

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
  SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES,
  SemanticWikiRevisionPayloadAdapter,
} from '../security/SemanticWikiRevisionPayloadAdapter'
import {
  OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION,
  TENANT_WIDE_WIKI_WORKSPACE_KEY,
  parseObjectWikiRevisionSubmittedContent,
} from './ObjectWikiRevisionContracts'
import {
  ObjectWikiRevisionRowCodec,
  type ObjectWikiRevisionRowContext,
} from './ObjectWikiRevisionRowCodec'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222'
const PRIVATE_MARKDOWN = '# Private Wiki revision fixture'
const PRIVATE_JSON = { statement: 'private Wiki statement fixture' }

function keyRing(): VersionedKeyRing {
  const key = 'wiki-revision-row-codec-test-key-material'
  return {
    domain: 'general',
    activeVersion: 'general-wiki-v1',
    legacyVersion: null,
    source: 'file',
    activeKey: () => key,
    legacyKey: () => {
      throw new Error('legacy key unavailable')
    },
    keyForVersion: (version) => {
      if (version !== 'general-wiki-v1') throw new Error('key unavailable')
      return key
    },
  }
}

function payloadAdapter(): SemanticWikiRevisionPayloadAdapter {
  return new SemanticWikiRevisionPayloadAdapter(
    new AuthenticatedJsonPayloadCipher({ keyRing: keyRing() })
  )
}

class StaticEnvelopeCipher implements AuthenticatedJsonCipherBoundary {
  constructor(private readonly envelope: AuthenticatedJsonEnvelope) {}

  encrypt(
    _payload: JsonValue,
    _context: AuthenticatedJsonContext,
    _maximumPlaintextBytes: number
  ): AuthenticatedJsonEnvelope {
    return this.envelope
  }

  decrypt(): JsonValue {
    throw new Error('decrypt must not be reached for a malformed envelope')
  }
}

function context(
  overrides: Partial<ObjectWikiRevisionRowContext> = {}
): ObjectWikiRevisionRowContext {
  return {
    tenantId: TENANT,
    workspaceKey: TENANT_WIDE_WIKI_WORKSPACE_KEY,
    revisionId: randomUUID(),
    sensitivity: 'sensitive',
    payloadSchemaVersion: OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION,
    ...overrides,
  }
}

function completeRow(
  rowContext: ObjectWikiRevisionRowContext,
  columns: ReturnType<ObjectWikiRevisionRowCodec['encodeSubmitted']>
) {
  return {
    tenant_id: rowContext.tenantId,
    workspace_key: rowContext.workspaceKey,
    id: rowContext.revisionId,
    content_sensitivity: rowContext.sensitivity,
    ...columns,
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
  expect((thrown as Error).message).not.toContain(PRIVATE_MARKDOWN)
}

describe('ObjectWikiRevisionRowCodec', () => {
  it.each(['public', 'internal', 'confidential'] as const)(
    'round trips the compatible plaintext row shape for %s',
    (sensitivity) => {
      const codec = new ObjectWikiRevisionRowCodec()
      const rowContext = context({ sensitivity })
      const submitted = { contentJson: PRIVATE_JSON, markdown: PRIVATE_MARKDOWN }
      const columns = codec.encodeSubmitted(rowContext, submitted)

      expect(columns).toEqual({
        submitted_content_json: PRIVATE_JSON,
        submitted_markdown: PRIVATE_MARKDOWN,
        submitted_ciphertext: null,
        submitted_nonce: null,
        submitted_tag: null,
        submitted_key_version: null,
      })
      expect(codec.decodeSubmitted(rowContext, completeRow(rowContext, columns))).toEqual(submitted)
    }
  )

  it.each(['sensitive', 'restricted'] as const)(
    'round trips one complete %s envelope without protected plaintext',
    (sensitivity) => {
      const codec = new ObjectWikiRevisionRowCodec(payloadAdapter())
      const rowContext = context({ sensitivity })
      const submitted = { contentJson: PRIVATE_JSON, markdown: PRIVATE_MARKDOWN }
      const columns = codec.encodeSubmitted(rowContext, submitted)

      expect(columns.submitted_content_json).toBeNull()
      expect(columns.submitted_markdown).toBeNull()
      expect(columns.submitted_ciphertext).toBeInstanceOf(Buffer)
      expect(JSON.stringify(columns)).not.toContain(PRIVATE_MARKDOWN)
      expect(JSON.stringify(columns)).not.toContain(PRIVATE_JSON.statement)
      expect(codec.decodeSubmitted(rowContext, completeRow(rowContext, columns))).toEqual(submitted)
    }
  )

  it('enforces the shared JSON and Markdown byte ceiling', () => {
    const exactJson = 'x'.repeat(SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES - 2)
    expect(serializedJsonPayloadBytes(exactJson)).toBe(SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES)
    expect(() =>
      parseObjectWikiRevisionSubmittedContent({
        contentJson: exactJson,
        markdown: null,
      })
    ).not.toThrow()
    expect(() =>
      parseObjectWikiRevisionSubmittedContent({
        contentJson: `${exactJson}x`,
        markdown: null,
      })
    ).toThrowError(expect.objectContaining({ code: 'WIKI_REVISION_CONTRACT_INVALID' }))
    expect(() =>
      parseObjectWikiRevisionSubmittedContent({
        contentJson: null,
        markdown: 'x'.repeat(SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES + 1),
      })
    ).toThrowError(expect.objectContaining({ code: 'WIKI_REVISION_CONTRACT_INVALID' }))
  })

  it('fails closed without an adapter and for partial or mixed protected rows', () => {
    const rowContext = context()
    const encryptedCodec = new ObjectWikiRevisionRowCodec(payloadAdapter())
    const columns = encryptedCodec.encodeSubmitted(rowContext, {
      contentJson: PRIVATE_JSON,
      markdown: PRIVATE_MARKDOWN,
    })
    const row = completeRow(rowContext, columns)
    const codec = new ObjectWikiRevisionRowCodec()

    expectCodecFailure(
      () =>
        codec.encodeSubmitted(rowContext, {
          contentJson: PRIVATE_JSON,
          markdown: PRIVATE_MARKDOWN,
        }),
      'WIKI_REVISION_PAYLOAD_ADAPTER_REQUIRED'
    )
    expectCodecFailure(
      () => codec.decodeSubmitted(rowContext, row),
      'WIKI_REVISION_PAYLOAD_ADAPTER_REQUIRED'
    )
    expectCodecFailure(
      () =>
        encryptedCodec.decodeSubmitted(rowContext, {
          ...row,
          submitted_markdown: PRIVATE_MARKDOWN,
        }),
      'WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID'
    )
    expectCodecFailure(
      () =>
        encryptedCodec.decodeSubmitted(rowContext, {
          ...row,
          submitted_nonce: null,
        }),
      'WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID'
    )
  })

  it('rejects malformed adapter output before producing a persisted row', () => {
    const codec = new ObjectWikiRevisionRowCodec(
      new SemanticWikiRevisionPayloadAdapter(
        new StaticEnvelopeCipher({
          ciphertext: Buffer.from('ciphertext'),
          nonce: Buffer.alloc(11),
          tag: Buffer.alloc(16),
          keyVersion: 'general-v1',
        })
      )
    )

    expectCodecFailure(
      () =>
        codec.encodeSubmitted(context(), {
          contentJson: PRIVATE_JSON,
          markdown: null,
        }),
      'WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID'
    )
  })

  it.each([
    ['oversized ciphertext', { submitted_ciphertext: Buffer.alloc(262_145) }],
    ['short nonce', { submitted_nonce: Buffer.alloc(11) }],
    ['long nonce', { submitted_nonce: Buffer.alloc(13) }],
    ['short tag', { submitted_tag: Buffer.alloc(15) }],
    ['long tag', { submitted_tag: Buffer.alloc(17) }],
    ['empty key version', { submitted_key_version: '' }],
    ['oversized key version', { submitted_key_version: 'a'.repeat(65) }],
    ['invalid key version', { submitted_key_version: 'general/version' }],
  ] as const)('rejects persisted envelope with %s', (_label, mutation) => {
    const codec = new ObjectWikiRevisionRowCodec(payloadAdapter())
    const rowContext = context()
    const columns = codec.encodeSubmitted(rowContext, {
      contentJson: PRIVATE_JSON,
      markdown: null,
    })

    expectCodecFailure(
      () =>
        codec.decodeSubmitted(rowContext, {
          ...completeRow(rowContext, columns),
          ...mutation,
        }),
      'WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID'
    )
  })

  it('rejects wrong tenant, workspace, revision, sensitivity, schema, and tampering', () => {
    const codec = new ObjectWikiRevisionRowCodec(payloadAdapter())
    const rowContext = context()
    const row = completeRow(
      rowContext,
      codec.encodeSubmitted(rowContext, {
        contentJson: PRIVATE_JSON,
        markdown: PRIVATE_MARKDOWN,
      })
    )

    for (const changedContext of [
      { ...rowContext, tenantId: OTHER_TENANT },
      { ...rowContext, revisionId: randomUUID() },
      { ...rowContext, sensitivity: 'restricted' as const },
    ]) {
      expect(() => codec.decodeSubmitted(changedContext, row)).toThrow()
    }
    expect(() =>
      codec.decodeSubmitted(
        {
          ...rowContext,
          workspaceKey: randomUUID(),
        } as unknown as ObjectWikiRevisionRowContext,
        row
      )
    ).toThrowError(expect.objectContaining({ code: 'WIKI_REVISION_PAYLOAD_CONTEXT_INVALID' }))
    expect(() =>
      codec.decodeSubmitted(
        {
          ...rowContext,
          payloadSchemaVersion: 'v2',
        } as unknown as ObjectWikiRevisionRowContext,
        row
      )
    ).toThrowError(expect.objectContaining({ code: 'WIKI_REVISION_PAYLOAD_CONTEXT_INVALID' }))
    expect(() =>
      codec.decodeSubmitted(rowContext, {
        ...row,
        submitted_ciphertext: Buffer.from(row.submitted_ciphertext as Buffer).fill(0),
      })
    ).toThrow()
  })

  it('rejects a protected envelope swapped across revision records', () => {
    const codec = new ObjectWikiRevisionRowCodec(payloadAdapter())
    const firstContext = context()
    const secondContext = context()
    const first = codec.encodeSubmitted(firstContext, {
      contentJson: PRIVATE_JSON,
      markdown: null,
    })
    const second = codec.encodeSubmitted(secondContext, {
      contentJson: { statement: 'other private statement' },
      markdown: null,
    })

    expect(() =>
      codec.decodeSubmitted(
        firstContext,
        completeRow(firstContext, {
          ...first,
          submitted_ciphertext: second.submitted_ciphertext,
          submitted_nonce: second.submitted_nonce,
          submitted_tag: second.submitted_tag,
          submitted_key_version: second.submitted_key_version,
        })
      )
    ).toThrow()
  })
})
