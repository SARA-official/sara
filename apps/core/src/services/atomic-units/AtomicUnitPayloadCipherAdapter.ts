import {
  assertJsonPayloadWithinBytes,
  AuthenticatedJsonPayloadCipher,
  type AuthenticatedJsonCipherBoundary,
  type AuthenticatedJsonContext,
  type AuthenticatedJsonEnvelope,
  type JsonValue,
} from '../../security/AuthenticatedJsonPayloadCipher'
import { EvidenceLocatorSchema, TypedQualifierSetSchema, TypedValueSchema } from './AtomicUnitTypes'

export const ATOMIC_UNIT_VALUE_MAX_BYTES = 65_536
export const ATOMIC_UNIT_QUALIFIERS_MAX_BYTES = 32_768
export const ATOMIC_UNIT_EVIDENCE_LOCATOR_MAX_BYTES = 32_768

export type AtomicUnitPayloadRecordKind = 'candidate' | 'unit'
export type AtomicUnitEvidenceRecordKind = 'candidate_evidence' | 'unit_evidence'
export type AtomicUnitEncryptableValueType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'enum'
  | 'quantity'
  | 'interval'
  | 'structured'

interface AtomicUnitRecordContext {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly recordId: string
  readonly recordKind: AtomicUnitPayloadRecordKind
  readonly payloadSchemaVersion: string
}

interface AtomicUnitEvidenceContext {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly recordId: string
  readonly recordKind: AtomicUnitEvidenceRecordKind
  readonly payloadSchemaVersion: string
}

export interface EncryptAtomicUnitValueInput extends AtomicUnitRecordContext {
  readonly valueType: AtomicUnitEncryptableValueType
  readonly payload: JsonValue
}

export interface DecryptAtomicUnitValueInput extends AtomicUnitRecordContext {
  readonly valueType: AtomicUnitEncryptableValueType
  readonly envelope: AuthenticatedJsonEnvelope
}

export interface EncryptAtomicUnitQualifiersInput extends AtomicUnitRecordContext {
  readonly payload: JsonValue
}

export interface DecryptAtomicUnitQualifiersInput extends AtomicUnitRecordContext {
  readonly envelope: AuthenticatedJsonEnvelope
}

export interface EncryptAtomicUnitEvidenceLocatorInput extends AtomicUnitEvidenceContext {
  readonly payload: JsonValue
}

export interface DecryptAtomicUnitEvidenceLocatorInput extends AtomicUnitEvidenceContext {
  readonly envelope: AuthenticatedJsonEnvelope
}

export type AtomicUnitPayloadCipherAdapterErrorCode =
  | 'AU_ENCRYPTED_PAYLOAD_SHAPE_INVALID'
  | 'AU_OBJECT_REFERENCE_PAYLOAD_FORBIDDEN'

export class AtomicUnitPayloadCipherAdapterError extends Error {
  constructor(readonly code: AtomicUnitPayloadCipherAdapterErrorCode) {
    super(code)
    this.name = 'AtomicUnitPayloadCipherAdapterError'
  }
}

const RECORD_TYPES: Readonly<Record<AtomicUnitPayloadRecordKind, string>> = {
  candidate: 'atomic_unit_candidate',
  unit: 'atomic_unit',
}

const EVIDENCE_RECORD_TYPES: Readonly<Record<AtomicUnitEvidenceRecordKind, string>> = {
  candidate_evidence: 'atomic_unit_candidate_evidence',
  unit_evidence: 'atomic_unit_evidence',
}

const VALUE_TYPES = new Set<string>([
  'string',
  'number',
  'boolean',
  'date',
  'datetime',
  'enum',
  'quantity',
  'interval',
  'structured',
])

export class AtomicUnitPayloadCipherAdapter {
  constructor(
    private readonly cipher: AuthenticatedJsonCipherBoundary = new AuthenticatedJsonPayloadCipher()
  ) {}

  encryptValue(input: EncryptAtomicUnitValueInput): AuthenticatedJsonEnvelope {
    const payload = requireValuePayload(input.payload, input.valueType)
    assertJsonPayloadWithinBytes(payload, ATOMIC_UNIT_VALUE_MAX_BYTES)
    return this.cipher.encrypt(payload, valueContext(input), ATOMIC_UNIT_VALUE_MAX_BYTES)
  }

  decryptValue(input: DecryptAtomicUnitValueInput): JsonValue {
    const payload = this.cipher.decrypt(
      input.envelope,
      valueContext(input),
      ATOMIC_UNIT_VALUE_MAX_BYTES
    )
    assertJsonPayloadWithinBytes(payload, ATOMIC_UNIT_VALUE_MAX_BYTES)
    return requireValuePayload(payload, input.valueType)
  }

  encryptQualifiers(input: EncryptAtomicUnitQualifiersInput): AuthenticatedJsonEnvelope {
    const payload = requireQualifierPayload(input.payload)
    assertJsonPayloadWithinBytes(payload, ATOMIC_UNIT_QUALIFIERS_MAX_BYTES)
    return this.cipher.encrypt(payload, qualifierContext(input), ATOMIC_UNIT_QUALIFIERS_MAX_BYTES)
  }

  decryptQualifiers(input: DecryptAtomicUnitQualifiersInput): JsonValue {
    const payload = this.cipher.decrypt(
      input.envelope,
      qualifierContext(input),
      ATOMIC_UNIT_QUALIFIERS_MAX_BYTES
    )
    assertJsonPayloadWithinBytes(payload, ATOMIC_UNIT_QUALIFIERS_MAX_BYTES)
    return requireQualifierPayload(payload)
  }

  encryptEvidenceLocator(input: EncryptAtomicUnitEvidenceLocatorInput): AuthenticatedJsonEnvelope {
    const payload = requireEvidenceLocatorPayload(input.payload)
    assertJsonPayloadWithinBytes(payload, ATOMIC_UNIT_EVIDENCE_LOCATOR_MAX_BYTES)
    return this.cipher.encrypt(
      payload,
      evidenceLocatorContext(input),
      ATOMIC_UNIT_EVIDENCE_LOCATOR_MAX_BYTES
    )
  }

  decryptEvidenceLocator(input: DecryptAtomicUnitEvidenceLocatorInput): JsonValue {
    const payload = this.cipher.decrypt(
      input.envelope,
      evidenceLocatorContext(input),
      ATOMIC_UNIT_EVIDENCE_LOCATOR_MAX_BYTES
    )
    assertJsonPayloadWithinBytes(payload, ATOMIC_UNIT_EVIDENCE_LOCATOR_MAX_BYTES)
    return requireEvidenceLocatorPayload(payload)
  }
}

function valueContext(
  input: AtomicUnitRecordContext & { readonly valueType: AtomicUnitEncryptableValueType }
): AuthenticatedJsonContext {
  assertValueType(input.valueType)
  return {
    tenantId: input.tenantId,
    workspaceKey: input.workspaceKey,
    recordType: RECORD_TYPES[input.recordKind],
    recordId: input.recordId,
    field: 'value',
    payloadSchemaVersion: `atomic-unit-value/${input.payloadSchemaVersion}/${input.valueType}`,
    purpose: 'atomic-unit.payload.value',
  }
}

function qualifierContext(input: AtomicUnitRecordContext): AuthenticatedJsonContext {
  return {
    tenantId: input.tenantId,
    workspaceKey: input.workspaceKey,
    recordType: RECORD_TYPES[input.recordKind],
    recordId: input.recordId,
    field: 'qualifiers',
    payloadSchemaVersion: `atomic-unit-qualifiers/${input.payloadSchemaVersion}`,
    purpose: 'atomic-unit.payload.qualifiers',
  }
}

function evidenceLocatorContext(input: AtomicUnitEvidenceContext): AuthenticatedJsonContext {
  return {
    tenantId: input.tenantId,
    workspaceKey: input.workspaceKey,
    recordType: EVIDENCE_RECORD_TYPES[input.recordKind],
    recordId: input.recordId,
    field: 'locator',
    payloadSchemaVersion: `atomic-unit-evidence-locator/${input.payloadSchemaVersion}`,
    purpose: 'atomic-unit.evidence.locator',
  }
}

function requireValuePayload(
  payload: JsonValue,
  valueType: AtomicUnitEncryptableValueType
): JsonValue {
  assertValueType(valueType)
  const result = TypedValueSchema.safeParse(payload)
  if (!result.success) fail('AU_ENCRYPTED_PAYLOAD_SHAPE_INVALID')
  if (result.data.type === 'object_ref') fail('AU_OBJECT_REFERENCE_PAYLOAD_FORBIDDEN')
  if (result.data.type !== valueType) fail('AU_ENCRYPTED_PAYLOAD_SHAPE_INVALID')
  return payload
}

function assertValueType(valueType: string): asserts valueType is AtomicUnitEncryptableValueType {
  if (valueType === 'object_ref') fail('AU_OBJECT_REFERENCE_PAYLOAD_FORBIDDEN')
  if (!VALUE_TYPES.has(valueType)) fail('AU_ENCRYPTED_PAYLOAD_SHAPE_INVALID')
}

function requireQualifierPayload(payload: JsonValue): JsonValue {
  if (!TypedQualifierSetSchema.safeParse(payload).success) {
    fail('AU_ENCRYPTED_PAYLOAD_SHAPE_INVALID')
  }
  return payload
}

function requireEvidenceLocatorPayload(payload: JsonValue): JsonValue {
  if (!EvidenceLocatorSchema.safeParse(payload).success) {
    fail('AU_ENCRYPTED_PAYLOAD_SHAPE_INVALID')
  }
  return payload
}

function fail(code: AtomicUnitPayloadCipherAdapterErrorCode): never {
  throw new AtomicUnitPayloadCipherAdapterError(code)
}
