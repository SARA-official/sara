import type {
  AuthenticatedJsonEnvelope,
  JsonValue,
} from '../../security/AuthenticatedJsonPayloadCipher'
import { EvidenceLocatorSchema, TypedQualifierSetSchema, TypedValueSchema } from './AtomicUnitTypes'
import {
  AtomicUnitPayloadCipherAdapter,
  type AtomicUnitEncryptableValueType,
  type AtomicUnitEvidenceRecordKind,
  type AtomicUnitPayloadRecordKind,
} from './AtomicUnitPayloadCipherAdapter'

export interface AtomicUnitPayloadColumns {
  readonly [column: string]: unknown
  readonly value_json: JsonValue | null
  readonly value_ciphertext: Buffer | null
  readonly value_nonce: Buffer | null
  readonly value_tag: Buffer | null
  readonly value_key_version: string | null
  readonly qualifiers_json: JsonValue | null
  readonly qualifiers_ciphertext: Buffer | null
  readonly qualifiers_nonce: Buffer | null
  readonly qualifiers_tag: Buffer | null
  readonly qualifiers_key_version: string | null
}

export interface AtomicUnitEvidenceLocatorColumns {
  readonly [column: string]: unknown
  readonly locator_json: JsonValue | null
  readonly locator_ciphertext: Buffer | null
  readonly locator_nonce: Buffer | null
  readonly locator_tag: Buffer | null
  readonly locator_key_version: string | null
}

interface PayloadContext {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly recordId: string
  readonly recordKind: AtomicUnitPayloadRecordKind
  readonly schemaVersion: string
  readonly qualifierSchemaVersion: string
  readonly valueType: string
  readonly sensitivity: string
  readonly hasObjectReference: boolean
}

export interface EncodeAtomicUnitPayloadInput extends PayloadContext {
  readonly value: unknown
  readonly qualifiers: unknown
}

export interface DecodeAtomicUnitPayloadInput extends PayloadContext {
  readonly row: Readonly<Record<string, unknown>>
}

interface EvidenceContext {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly recordId: string
  readonly recordKind: AtomicUnitEvidenceRecordKind
  readonly schemaVersion: string
  readonly sensitivity: string
}

export interface EncodeAtomicUnitEvidenceLocatorInput extends EvidenceContext {
  readonly locator: unknown
}

export interface DecodeAtomicUnitEvidenceLocatorInput extends EvidenceContext {
  readonly row: Readonly<Record<string, unknown>>
}

export type AtomicUnitPayloadRowCodecErrorCode =
  | 'AU_PAYLOAD_CODEC_REQUIRED'
  | 'AU_PAYLOAD_ROW_SHAPE_INVALID'
  | 'AU_PAYLOAD_VALUE_SHAPE_INVALID'

export class AtomicUnitPayloadRowCodecError extends Error {
  constructor(readonly code: AtomicUnitPayloadRowCodecErrorCode) {
    super(code)
    this.name = 'AtomicUnitPayloadRowCodecError'
  }
}

export class AtomicUnitPayloadRowCodec {
  constructor(private readonly cipher?: AtomicUnitPayloadCipherAdapter) {}

  encodePayload(input: EncodeAtomicUnitPayloadInput): AtomicUnitPayloadColumns {
    const encrypted = requiresEncryption(input.sensitivity)
    const qualifiers = encrypted
      ? parseQualifiers(input.qualifiers)
      : requireJsonObject(input.qualifiers)
    const value = input.hasObjectReference
      ? undefined
      : encrypted
        ? parseValue(input.value, input.valueType)
        : requireJsonValue(input.value)

    if (input.hasObjectReference) {
      if (input.valueType !== 'object_ref') fail('AU_PAYLOAD_VALUE_SHAPE_INVALID')
    } else if (input.valueType === 'object_ref') {
      fail('AU_PAYLOAD_VALUE_SHAPE_INVALID')
    }

    if (!encrypted) {
      return {
        value_json: value ?? null,
        value_ciphertext: null,
        value_nonce: null,
        value_tag: null,
        value_key_version: null,
        qualifiers_json: qualifiers,
        qualifiers_ciphertext: null,
        qualifiers_nonce: null,
        qualifiers_tag: null,
        qualifiers_key_version: null,
      }
    }

    const cipher = this.requireCipher()
    const context = payloadContext(input)
    const qualifierEnvelope = cipher.encryptQualifiers({
      ...context,
      payloadSchemaVersion: input.qualifierSchemaVersion,
      payload: qualifiers,
    })
    const valueEnvelope = value
      ? cipher.encryptValue({
          ...context,
          payloadSchemaVersion: input.schemaVersion,
          valueType: input.valueType as AtomicUnitEncryptableValueType,
          payload: value,
        })
      : undefined

    return {
      value_json: null,
      value_ciphertext: valueEnvelope?.ciphertext ?? null,
      value_nonce: valueEnvelope?.nonce ?? null,
      value_tag: valueEnvelope?.tag ?? null,
      value_key_version: valueEnvelope?.keyVersion ?? null,
      qualifiers_json: null,
      qualifiers_ciphertext: qualifierEnvelope.ciphertext,
      qualifiers_nonce: qualifierEnvelope.nonce,
      qualifiers_tag: qualifierEnvelope.tag,
      qualifiers_key_version: qualifierEnvelope.keyVersion,
    }
  }

  decodePayload(input: DecodeAtomicUnitPayloadInput): {
    readonly value?: JsonValue
    readonly qualifiers: JsonValue
  } {
    const value = input.hasObjectReference
      ? decodeObjectReferenceValue(input)
      : this.decodeField(input, 'value')
    const qualifiers = this.decodeField(input, 'qualifiers')
    const protectedPayload = requiresEncryption(input.sensitivity)
    return {
      value:
        value === undefined
          ? undefined
          : protectedPayload
            ? parseValue(value, input.valueType)
            : requireJsonValue(value),
      qualifiers: protectedPayload ? parseQualifiers(qualifiers) : requireJsonObject(qualifiers),
    }
  }

  encodeEvidenceLocator(
    input: EncodeAtomicUnitEvidenceLocatorInput
  ): AtomicUnitEvidenceLocatorColumns {
    const encrypted = requiresEncryption(input.sensitivity)
    const locator = encrypted ? parseLocator(input.locator) : requireJsonObject(input.locator)
    if (!encrypted) {
      return {
        locator_json: locator,
        locator_ciphertext: null,
        locator_nonce: null,
        locator_tag: null,
        locator_key_version: null,
      }
    }
    const envelope = this.requireCipher().encryptEvidenceLocator({
      ...evidenceContext(input),
      payloadSchemaVersion: input.schemaVersion,
      payload: locator,
    })
    return {
      locator_json: null,
      locator_ciphertext: envelope.ciphertext,
      locator_nonce: envelope.nonce,
      locator_tag: envelope.tag,
      locator_key_version: envelope.keyVersion,
    }
  }

  decodeEvidenceLocator(input: DecodeAtomicUnitEvidenceLocatorInput): JsonValue {
    const shape = readFieldShape(input.row, 'locator')
    if (shape.kind === 'plaintext') {
      if (requiresEncryption(input.sensitivity)) fail('AU_PAYLOAD_ROW_SHAPE_INVALID')
      return requireJsonObject(shape.payload)
    }
    return parseLocator(
      this.requireCipher().decryptEvidenceLocator({
        ...evidenceContext(input),
        payloadSchemaVersion: input.schemaVersion,
        envelope: shape.envelope,
      })
    )
  }

  private decodeField(
    input: DecodeAtomicUnitPayloadInput,
    field: 'value' | 'qualifiers'
  ): JsonValue {
    const shape = readFieldShape(input.row, field)
    if (shape.kind === 'plaintext') {
      if (requiresEncryption(input.sensitivity)) fail('AU_PAYLOAD_ROW_SHAPE_INVALID')
      return shape.payload
    }
    const cipher = this.requireCipher()
    const context = payloadContext(input)
    return field === 'value'
      ? cipher.decryptValue({
          ...context,
          payloadSchemaVersion: input.schemaVersion,
          valueType: input.valueType as AtomicUnitEncryptableValueType,
          envelope: shape.envelope,
        })
      : cipher.decryptQualifiers({
          ...context,
          payloadSchemaVersion: input.qualifierSchemaVersion,
          envelope: shape.envelope,
        })
  }

  private requireCipher(): AtomicUnitPayloadCipherAdapter {
    if (!this.cipher) fail('AU_PAYLOAD_CODEC_REQUIRED')
    return this.cipher
  }
}

function payloadContext(input: PayloadContext) {
  return {
    tenantId: input.tenantId,
    workspaceKey: input.workspaceKey,
    recordId: input.recordId,
    recordKind: input.recordKind,
  }
}

function evidenceContext(input: EvidenceContext) {
  return {
    tenantId: input.tenantId,
    workspaceKey: input.workspaceKey,
    recordId: input.recordId,
    recordKind: input.recordKind,
  }
}

function requiresEncryption(sensitivity: string): boolean {
  return sensitivity === 'sensitive' || sensitivity === 'restricted'
}

function parseValue(value: unknown, valueType: string): JsonValue {
  const parsed = TypedValueSchema.safeParse(value)
  if (!parsed.success || parsed.data.type !== valueType || parsed.data.type === 'object_ref') {
    fail('AU_PAYLOAD_VALUE_SHAPE_INVALID')
  }
  return parsed.data as JsonValue
}

function parseQualifiers(value: unknown): JsonValue {
  const parsed = TypedQualifierSetSchema.safeParse(value)
  if (!parsed.success) fail('AU_PAYLOAD_VALUE_SHAPE_INVALID')
  return parsed.data as JsonValue
}

function parseLocator(value: unknown): JsonValue {
  const parsed = EvidenceLocatorSchema.safeParse(value)
  if (!parsed.success) fail('AU_PAYLOAD_VALUE_SHAPE_INVALID')
  return parsed.data as JsonValue
}

function requireJsonObject(value: unknown): JsonValue {
  if (!isJsonValue(value) || value === null || Array.isArray(value) || typeof value !== 'object') {
    fail('AU_PAYLOAD_VALUE_SHAPE_INVALID')
  }
  return value
}

function requireJsonValue(value: unknown): JsonValue {
  if (!isJsonValue(value)) fail('AU_PAYLOAD_VALUE_SHAPE_INVALID')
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
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (!value || typeof value !== 'object' || value instanceof Date) return false
  return Object.values(value).every(isJsonValue)
}

function decodeObjectReferenceValue(input: DecodeAtomicUnitPayloadInput): undefined {
  if (input.valueType !== 'object_ref') fail('AU_PAYLOAD_VALUE_SHAPE_INVALID')
  const shape = fieldPresence(input.row, 'value')
  if (shape.json !== null || shape.envelope.some((value) => value !== null)) {
    fail('AU_PAYLOAD_ROW_SHAPE_INVALID')
  }
  return undefined
}

function readFieldShape(
  row: Readonly<Record<string, unknown>>,
  field: 'value' | 'qualifiers' | 'locator'
):
  | { readonly kind: 'plaintext'; readonly payload: JsonValue }
  | { readonly kind: 'encrypted'; readonly envelope: AuthenticatedJsonEnvelope } {
  const values = fieldPresence(row, field)
  const hasJson = values.json !== null
  const hasAllEnvelope = values.envelope.every((value) => value !== null)
  const hasAnyEnvelope = values.envelope.some((value) => value !== null)
  if (hasJson === hasAnyEnvelope || (hasAnyEnvelope && !hasAllEnvelope)) {
    fail('AU_PAYLOAD_ROW_SHAPE_INVALID')
  }
  if (hasJson) return { kind: 'plaintext', payload: values.json as JsonValue }
  const [ciphertext, nonce, tag, keyVersion] = values.envelope
  if (
    !Buffer.isBuffer(ciphertext) ||
    !Buffer.isBuffer(nonce) ||
    !Buffer.isBuffer(tag) ||
    typeof keyVersion !== 'string'
  ) {
    fail('AU_PAYLOAD_ROW_SHAPE_INVALID')
  }
  return {
    kind: 'encrypted',
    envelope: { ciphertext, nonce, tag, keyVersion },
  }
}

function fieldPresence(
  row: Readonly<Record<string, unknown>>,
  field: 'value' | 'qualifiers' | 'locator'
): { readonly json: unknown; readonly envelope: readonly unknown[] } {
  return {
    json: normalizeNull(row[`${field}_json`]),
    envelope: [
      normalizeNull(row[`${field}_ciphertext`]),
      normalizeNull(row[`${field}_nonce`]),
      normalizeNull(row[`${field}_tag`]),
      normalizeNull(row[`${field}_key_version`]),
    ],
  }
}

function normalizeNull(value: unknown): unknown {
  return value === undefined ? null : value
}

function fail(code: AtomicUnitPayloadRowCodecErrorCode): never {
  throw new AtomicUnitPayloadRowCodecError(code)
}
