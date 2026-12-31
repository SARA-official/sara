import { z } from 'zod'

import type {
  AuthenticatedJsonEnvelope,
  JsonValue,
} from '../../security/AuthenticatedJsonPayloadCipher'
import { parsePersistedAtomicUnitProjection } from './AtomicUnitPersistedProjection'
import { AtomicUnitProjectionPayloadAdapter } from './AtomicUnitProjectionPayloadAdapter'

export const ProjectionSensitivitySchema = z.enum([
  'public',
  'internal',
  'confidential',
  'sensitive',
  'restricted',
])
export type ProjectionSensitivity = z.infer<typeof ProjectionSensitivitySchema>

const PROJECTION_SENSITIVITY_ORDER: Readonly<Record<ProjectionSensitivity, number>> = {
  public: 0,
  internal: 1,
  confidential: 2,
  sensitive: 3,
  restricted: 4,
}

export interface AtomicUnitProjectionContentColumns {
  readonly [column: string]: unknown
  readonly content_json: JsonValue | null
  readonly content_ciphertext: Buffer | null
  readonly content_nonce: Buffer | null
  readonly content_tag: Buffer | null
  readonly content_key_version: string | null
}

export interface AtomicUnitProjectionContentContext {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly projectionId: string
  readonly recordType: string
  readonly contentSchema: string
  readonly schemaVersion: number
  readonly sensitivity: ProjectionSensitivity
}

export type AtomicUnitProjectionContentRowErrorCode =
  | 'AU_PROJECTION_CONTENT_ADAPTER_REQUIRED'
  | 'AU_PROJECTION_CONTENT_CONTEXT_INVALID'
  | 'AU_PROJECTION_CONTENT_ROW_SHAPE_INVALID'

export class AtomicUnitProjectionContentRowError extends Error {
  constructor(readonly code: AtomicUnitProjectionContentRowErrorCode) {
    super(code)
    this.name = 'AtomicUnitProjectionContentRowError'
  }
}

export class AtomicUnitProjectionContentRowCodec {
  constructor(private readonly payloadAdapter?: AtomicUnitProjectionPayloadAdapter) {}

  encode(
    context: AtomicUnitProjectionContentContext,
    projection: unknown
  ): AtomicUnitProjectionContentColumns {
    const parsed = parsePersistedAtomicUnitProjection(projection)
    assertProjectionContext(parsed, context)
    const payload = requireJsonValue(parsed)
    if (!requiresProjectionContentEncryption(context.sensitivity)) {
      return {
        content_json: payload,
        content_ciphertext: null,
        content_nonce: null,
        content_tag: null,
        content_key_version: null,
      }
    }
    const envelope = this.requirePayloadAdapter().encryptContent({
      tenantId: context.tenantId,
      workspaceKey: context.workspaceKey,
      projectionId: context.projectionId,
      contentSchema: context.contentSchema,
      schemaVersion: context.schemaVersion,
      payload,
    })
    return {
      content_json: null,
      content_ciphertext: envelope.ciphertext,
      content_nonce: envelope.nonce,
      content_tag: envelope.tag,
      content_key_version: envelope.keyVersion,
    }
  }

  decode(context: AtomicUnitProjectionContentContext, row: Readonly<Record<string, unknown>>) {
    const content = readProjectionContentShape(row)
    const protectedContent = requiresProjectionContentEncryption(context.sensitivity)
    if (protectedContent !== (content.kind === 'encrypted')) {
      failProjectionContent('AU_PROJECTION_CONTENT_ROW_SHAPE_INVALID')
    }
    const payload =
      content.kind === 'plaintext'
        ? content.payload
        : this.requirePayloadAdapter().decryptContent({
            tenantId: context.tenantId,
            workspaceKey: context.workspaceKey,
            projectionId: context.projectionId,
            contentSchema: context.contentSchema,
            schemaVersion: context.schemaVersion,
            envelope: content.envelope,
          })
    const parsed = parsePersistedAtomicUnitProjection(payload)
    assertProjectionContext(parsed, context)
    return parsed
  }

  private requirePayloadAdapter(): AtomicUnitProjectionPayloadAdapter {
    if (!this.payloadAdapter) {
      failProjectionContent('AU_PROJECTION_CONTENT_ADAPTER_REQUIRED')
    }
    return this.payloadAdapter
  }
}

export function resolveProjectionSensitivity(values: readonly string[]): ProjectionSensitivity {
  if (values.length === 0) {
    failProjectionContent('AU_PROJECTION_CONTENT_CONTEXT_INVALID')
  }
  return values
    .map((value) => ProjectionSensitivitySchema.parse(value))
    .reduce((highest, current) =>
      PROJECTION_SENSITIVITY_ORDER[current] > PROJECTION_SENSITIVITY_ORDER[highest]
        ? current
        : highest
    )
}

export function requiresProjectionContentEncryption(sensitivity: ProjectionSensitivity): boolean {
  return sensitivity === 'sensitive' || sensitivity === 'restricted'
}

function assertProjectionContext(
  projection: ReturnType<typeof parsePersistedAtomicUnitProjection>,
  context: AtomicUnitProjectionContentContext
): void {
  if (
    projection.schema !== context.contentSchema ||
    projection.record_type !== context.recordType ||
    !Number.isSafeInteger(context.schemaVersion) ||
    context.schemaVersion < 1
  ) {
    failProjectionContent('AU_PROJECTION_CONTENT_CONTEXT_INVALID')
  }
}

export function readProjectionContentShape(
  row: Readonly<Record<string, unknown>>
):
  | { readonly kind: 'plaintext'; readonly payload: JsonValue }
  | { readonly kind: 'encrypted'; readonly envelope: AuthenticatedJsonEnvelope } {
  const contentJson = normalizeNull(row.content_json)
  const envelopeValues = [
    normalizeNull(row.content_ciphertext),
    normalizeNull(row.content_nonce),
    normalizeNull(row.content_tag),
    normalizeNull(row.content_key_version),
  ] as const
  const hasPlaintext = contentJson !== null
  const hasAnyEnvelope = envelopeValues.some((value) => value !== null)
  const hasAllEnvelope = envelopeValues.every((value) => value !== null)
  if (hasPlaintext === hasAnyEnvelope || (hasAnyEnvelope && !hasAllEnvelope)) {
    failProjectionContent('AU_PROJECTION_CONTENT_ROW_SHAPE_INVALID')
  }
  if (hasPlaintext) {
    return { kind: 'plaintext', payload: requireJsonValue(contentJson) }
  }
  const [ciphertext, nonce, tag, keyVersion] = envelopeValues
  if (
    !Buffer.isBuffer(ciphertext) ||
    !Buffer.isBuffer(nonce) ||
    !Buffer.isBuffer(tag) ||
    typeof keyVersion !== 'string'
  ) {
    failProjectionContent('AU_PROJECTION_CONTENT_ROW_SHAPE_INVALID')
  }
  return {
    kind: 'encrypted',
    envelope: { ciphertext, nonce, tag, keyVersion },
  }
}

function requireJsonValue(value: unknown): JsonValue {
  if (!isJsonValue(value)) {
    failProjectionContent('AU_PROJECTION_CONTENT_ROW_SHAPE_INVALID')
  }
  return value
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return true
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue)
  }
  if (!value || typeof value !== 'object' || value instanceof Date) {
    return false
  }
  return Object.values(value).every(isJsonValue)
}

function normalizeNull(value: unknown): unknown {
  return value === undefined ? null : value
}

function failProjectionContent(code: AtomicUnitProjectionContentRowErrorCode): never {
  throw new AtomicUnitProjectionContentRowError(code)
}
