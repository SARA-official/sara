import type {
  AuthenticatedJsonEnvelope,
  JsonValue,
} from '../../../security/AuthenticatedJsonPayloadCipher'
import {
  SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES,
  SemanticWikiRevisionPayloadAdapter,
} from '../security/SemanticWikiRevisionPayloadAdapter'
import {
  OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION,
  ObjectWikiRevisionSensitivitySchema,
  parseObjectWikiRevisionSubmittedContent,
  requiresWikiRevisionEncryption,
  TENANT_WIDE_WIKI_WORKSPACE_KEY,
  type ObjectWikiRevisionSensitivity,
  type ObjectWikiRevisionSubmittedContent,
} from './ObjectWikiRevisionContracts'

const PROTECTED_SUBMITTED_SCHEMA = 'sara.object-wiki-revision.submitted.v1'
const PROTECTED_RESULT_SCHEMA = 'sara.object-wiki-revision.result.v1'
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const NIL_UUID = '00000000-0000-0000-0000-000000000000'
const KEY_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export interface ObjectWikiRevisionRowContext {
  readonly tenantId: string
  readonly workspaceKey: typeof TENANT_WIDE_WIKI_WORKSPACE_KEY
  readonly revisionId: string
  readonly sensitivity: ObjectWikiRevisionSensitivity
  readonly payloadSchemaVersion: typeof OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION
}

export interface ObjectWikiRevisionSubmittedColumns {
  readonly submitted_content_json: JsonValue | null
  readonly submitted_markdown: string | null
  readonly submitted_ciphertext: Buffer | null
  readonly submitted_nonce: Buffer | null
  readonly submitted_tag: Buffer | null
  readonly submitted_key_version: string | null
}

export interface ObjectWikiRevisionResultColumns {
  readonly result_json: JsonValue | null
  readonly result_ciphertext: Buffer | null
  readonly result_nonce: Buffer | null
  readonly result_tag: Buffer | null
  readonly result_key_version: string | null
}

export type ObjectWikiRevisionRowCodecErrorCode =
  | 'WIKI_REVISION_PAYLOAD_ADAPTER_REQUIRED'
  | 'WIKI_REVISION_PAYLOAD_CONTEXT_INVALID'
  | 'WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID'

export class ObjectWikiRevisionRowCodecError extends Error {
  constructor(readonly code: ObjectWikiRevisionRowCodecErrorCode) {
    super(code)
    this.name = 'ObjectWikiRevisionRowCodecError'
  }
}

export class ObjectWikiRevisionRowCodec {
  constructor(private readonly payloadAdapter?: SemanticWikiRevisionPayloadAdapter) {}

  encodeSubmitted(
    contextInput: ObjectWikiRevisionRowContext,
    submittedInput: ObjectWikiRevisionSubmittedContent
  ): ObjectWikiRevisionSubmittedColumns {
    const context = parseContext(contextInput)
    const submitted = parseObjectWikiRevisionSubmittedContent(submittedInput)
    if (!requiresWikiRevisionEncryption(context.sensitivity)) {
      return {
        submitted_content_json: submitted.contentJson,
        submitted_markdown: submitted.markdown,
        submitted_ciphertext: null,
        submitted_nonce: null,
        submitted_tag: null,
        submitted_key_version: null,
      }
    }

    const envelope = this.requirePayloadAdapter().encryptSubmitted({
      tenantId: context.tenantId,
      workspaceKey: context.workspaceKey,
      revisionId: context.revisionId,
      payloadSchemaVersion: context.payloadSchemaVersion,
      payload: {
        schema: PROTECTED_SUBMITTED_SCHEMA,
        content_json: submitted.contentJson,
        markdown: submitted.markdown,
      },
    })
    assertEnvelope(envelope)
    return encryptedColumns(envelope)
  }

  decodeSubmitted(
    contextInput: ObjectWikiRevisionRowContext,
    row: Readonly<Record<string, unknown>>
  ): ObjectWikiRevisionSubmittedContent {
    const context = parseContext(contextInput)
    assertRowContext(context, row)
    const contentJson = normalizeNull(row.submitted_content_json)
    const markdown = normalizeNull(row.submitted_markdown)
    const envelopeValues = [
      normalizeNull(row.submitted_ciphertext),
      normalizeNull(row.submitted_nonce),
      normalizeNull(row.submitted_tag),
      normalizeNull(row.submitted_key_version),
    ] as const
    const hasPlaintext = contentJson !== null || markdown !== null
    const hasAnyEnvelope = envelopeValues.some((value) => value !== null)
    const hasAllEnvelope = envelopeValues.every((value) => value !== null)
    const protectedContent = requiresWikiRevisionEncryption(context.sensitivity)

    if (protectedContent ? hasPlaintext || !hasAllEnvelope : !hasPlaintext || hasAnyEnvelope) {
      failRowCodec('WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID')
    }

    if (!protectedContent) {
      return parseSubmittedContent({
        contentJson,
        markdown,
      })
    }

    const [ciphertext, nonce, tag, keyVersion] = envelopeValues
    if (
      !Buffer.isBuffer(ciphertext) ||
      !Buffer.isBuffer(nonce) ||
      !Buffer.isBuffer(tag) ||
      typeof keyVersion !== 'string'
    ) {
      failRowCodec('WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID')
    }
    assertEnvelope({ ciphertext, nonce, tag, keyVersion })
    const payload = this.requirePayloadAdapter().decryptSubmitted({
      tenantId: context.tenantId,
      workspaceKey: context.workspaceKey,
      revisionId: context.revisionId,
      payloadSchemaVersion: context.payloadSchemaVersion,
      envelope: { ciphertext, nonce, tag, keyVersion },
    })
    return parseProtectedSubmittedPayload(payload)
  }

  /**
   * The settled change report. It follows the row's own sensitivity, exactly like the submitted
   * content: an `internal` revision keeps a readable `result_json`, a `restricted` one (the
   * correction path, whose submitted text is the user's own words) is sealed with the same key
   * ring. A null result is the un-settled state and writes every result column as NULL, which is
   * the shape `object_wiki_revision_result_shape_check` permits before a status transition.
   */
  encodeResult(
    contextInput: ObjectWikiRevisionRowContext,
    result: JsonValue | null
  ): ObjectWikiRevisionResultColumns {
    const context = parseContext(contextInput)
    if (result === null) {
      return {
        result_json: null,
        result_ciphertext: null,
        result_nonce: null,
        result_tag: null,
        result_key_version: null,
      }
    }
    if (!requiresWikiRevisionEncryption(context.sensitivity)) {
      return {
        result_json: result,
        result_ciphertext: null,
        result_nonce: null,
        result_tag: null,
        result_key_version: null,
      }
    }
    const envelope = this.requirePayloadAdapter().encryptResult({
      tenantId: context.tenantId,
      workspaceKey: context.workspaceKey,
      revisionId: context.revisionId,
      payloadSchemaVersion: context.payloadSchemaVersion,
      payload: { schema: PROTECTED_RESULT_SCHEMA, result },
    })
    assertEnvelope(envelope)
    return {
      result_json: null,
      result_ciphertext: envelope.ciphertext,
      result_nonce: envelope.nonce,
      result_tag: envelope.tag,
      result_key_version: envelope.keyVersion,
    }
  }

  decodeResult(
    contextInput: ObjectWikiRevisionRowContext,
    row: Readonly<Record<string, unknown>>
  ): JsonValue | null {
    const context = parseContext(contextInput)
    assertRowContext(context, row)
    const plaintext = normalizeNull(row.result_json)
    const envelopeValues = [
      normalizeNull(row.result_ciphertext),
      normalizeNull(row.result_nonce),
      normalizeNull(row.result_tag),
      normalizeNull(row.result_key_version),
    ] as const
    const hasAnyEnvelope = envelopeValues.some((value) => value !== null)
    if (plaintext === null && !hasAnyEnvelope) return null
    if (!requiresWikiRevisionEncryption(context.sensitivity)) {
      if (hasAnyEnvelope) failRowCodec('WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID')
      return plaintext as JsonValue
    }
    const [ciphertext, nonce, tag, keyVersion] = envelopeValues
    if (
      plaintext !== null ||
      !Buffer.isBuffer(ciphertext) ||
      !Buffer.isBuffer(nonce) ||
      !Buffer.isBuffer(tag) ||
      typeof keyVersion !== 'string'
    ) {
      failRowCodec('WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID')
    }
    assertEnvelope({ ciphertext, nonce, tag, keyVersion })
    const payload = this.requirePayloadAdapter().decryptResult({
      tenantId: context.tenantId,
      workspaceKey: context.workspaceKey,
      revisionId: context.revisionId,
      payloadSchemaVersion: context.payloadSchemaVersion,
      envelope: { ciphertext, nonce, tag, keyVersion },
    })
    if (
      payload === null ||
      Array.isArray(payload) ||
      typeof payload !== 'object' ||
      payload.schema !== PROTECTED_RESULT_SCHEMA ||
      Object.keys(payload).sort().join(',') !== 'result,schema'
    ) {
      failRowCodec('WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID')
    }
    return payload.result ?? null
  }

  private requirePayloadAdapter(): SemanticWikiRevisionPayloadAdapter {
    if (!this.payloadAdapter) {
      failRowCodec('WIKI_REVISION_PAYLOAD_ADAPTER_REQUIRED')
    }
    return this.payloadAdapter
  }
}

function assertEnvelope(envelope: AuthenticatedJsonEnvelope): void {
  if (
    !Buffer.isBuffer(envelope.ciphertext) ||
    envelope.ciphertext.byteLength > SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES ||
    !Buffer.isBuffer(envelope.nonce) ||
    envelope.nonce.byteLength !== 12 ||
    !Buffer.isBuffer(envelope.tag) ||
    envelope.tag.byteLength !== 16 ||
    typeof envelope.keyVersion !== 'string' ||
    !KEY_VERSION_PATTERN.test(envelope.keyVersion)
  ) {
    failRowCodec('WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID')
  }
}

function parseContext(context: ObjectWikiRevisionRowContext): ObjectWikiRevisionRowContext {
  const sensitivity = ObjectWikiRevisionSensitivitySchema.safeParse(context.sensitivity)
  if (
    !UUID_PATTERN.test(context.tenantId) ||
    context.tenantId.toLowerCase() === NIL_UUID ||
    context.workspaceKey !== TENANT_WIDE_WIKI_WORKSPACE_KEY ||
    !UUID_PATTERN.test(context.revisionId) ||
    context.revisionId.toLowerCase() === NIL_UUID ||
    context.payloadSchemaVersion !== OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION ||
    !sensitivity.success
  ) {
    failRowCodec('WIKI_REVISION_PAYLOAD_CONTEXT_INVALID')
  }
  return {
    tenantId: context.tenantId.toLowerCase(),
    workspaceKey: TENANT_WIDE_WIKI_WORKSPACE_KEY,
    revisionId: context.revisionId.toLowerCase(),
    sensitivity: sensitivity.data,
    payloadSchemaVersion: OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION,
  }
}

function assertRowContext(
  context: ObjectWikiRevisionRowContext,
  row: Readonly<Record<string, unknown>>
): void {
  if (
    row.tenant_id !== context.tenantId ||
    row.workspace_key !== context.workspaceKey ||
    row.id !== context.revisionId ||
    row.content_sensitivity !== context.sensitivity
  ) {
    failRowCodec('WIKI_REVISION_PAYLOAD_CONTEXT_INVALID')
  }
}

function parseProtectedSubmittedPayload(payload: JsonValue): ObjectWikiRevisionSubmittedContent {
  if (
    payload === null ||
    Array.isArray(payload) ||
    typeof payload !== 'object' ||
    Object.keys(payload).sort().join(',') !== 'content_json,markdown,schema' ||
    payload.schema !== PROTECTED_SUBMITTED_SCHEMA
  ) {
    failRowCodec('WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID')
  }
  return parseSubmittedContent({
    contentJson: payload.content_json,
    markdown: payload.markdown,
  })
}

function parseSubmittedContent(input: unknown): ObjectWikiRevisionSubmittedContent {
  try {
    return parseObjectWikiRevisionSubmittedContent(input)
  } catch {
    failRowCodec('WIKI_REVISION_PAYLOAD_ROW_SHAPE_INVALID')
  }
}

function encryptedColumns(envelope: AuthenticatedJsonEnvelope): ObjectWikiRevisionSubmittedColumns {
  return {
    submitted_content_json: null,
    submitted_markdown: null,
    submitted_ciphertext: envelope.ciphertext,
    submitted_nonce: envelope.nonce,
    submitted_tag: envelope.tag,
    submitted_key_version: envelope.keyVersion,
  }
}

function normalizeNull(value: unknown): unknown {
  return value === undefined ? null : value
}

function failRowCodec(code: ObjectWikiRevisionRowCodecErrorCode): never {
  throw new ObjectWikiRevisionRowCodecError(code)
}
