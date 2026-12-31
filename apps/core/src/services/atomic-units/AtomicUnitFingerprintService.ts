import { createHmac, randomBytes as nodeRandomBytes } from 'node:crypto'
import type {
  AssertionMeaning,
  AtomicEvidenceRefV1,
  AtomicUnitCandidateV1,
  ConditionExpression,
  ObjectRef,
  ScopeRef,
  ScopeSet,
  TypedValue,
} from './AtomicUnitTypes'
import {
  AssertionMeaningSchema,
  AtomicEvidenceRefV1Schema,
  ObjectRefSchema,
  ProducerIdentitySchema,
  ScopeRefSchema,
  ScopeSetSchema,
} from './AtomicUnitTypes'

export const ATOMIC_UNIT_FINGERPRINT_CONTRACT_VERSION = 1
export const ATOMIC_UNIT_FINGERPRINT_KEY_VERSION = 1

const FINGERPRINT_KEY_BYTES = 32
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH_PATTERN = /^[a-f0-9]{64}$/
const TENANT_WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'
const DOMAIN_PREFIX = Buffer.from('sara.atomic-units\0', 'utf8')

type FingerprintDomain =
  | 'semantic-fingerprint'
  | 'canonical-meaning'
  | 'producer-idempotency'
  | 'source-set'
  | 'evidence-set'
  | 'source-address-set'
  | 'evidence-address-set'
  | 'evidence-address'
  | 'head-key'
  | 'cardinality-key'
  | 'operation-outcome'
  | 'outbox-event'

export interface FingerprintKeyEncryptionBoundary {
  encrypt(plaintext: string, wrappingKeyVersion: string): Promise<string>
  decrypt(ciphertext: string, wrappingKeyVersion: string): Promise<string>
}

export interface EncryptedTenantFingerprintKey {
  readonly tenantId: string
  readonly keyVersion: number
  readonly wrappingKeyVersion: string
  readonly ciphertext: string
}

export interface TenantFingerprintKeyStore {
  get(tenantId: string): Promise<EncryptedTenantFingerprintKey | undefined>
  insertIfAbsent(record: EncryptedTenantFingerprintKey): Promise<EncryptedTenantFingerprintKey>
  compareAndSwap(
    expected: EncryptedTenantFingerprintKey,
    replacement: EncryptedTenantFingerprintKey
  ): Promise<boolean>
}

export interface FingerprintKeyMetadata {
  readonly tenantId: string
  readonly keyVersion: number
  readonly wrappingKeyVersion: string
}

/** The address-level view of one persisted lineage row. */
export interface AtomicUnitLineageAddress {
  readonly addressHash: string
  readonly role: string
  readonly sourceVersion: string
  readonly sourceHash: string
}

export interface AtomicUnitKeyedDigest {
  readonly algorithm: 'HMAC-SHA-256'
  readonly contractVersion: number
  readonly keyVersion: number
  readonly value: string
}

export interface SemanticFingerprintInput {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly primaryScope: ScopeRef
  readonly meaning: AssertionMeaning
}

export interface CanonicalMeaningHashInput {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly meaning: AssertionMeaning
  readonly scopes: ScopeSet
}

export interface ProducerIdempotencyKeyInput {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly producer: AtomicUnitCandidateV1['origin']
  readonly producerKey: string
  readonly semanticFingerprint: string
  readonly sourceSetHash: string
  readonly evidenceSetHash: string
}

export interface HeadKeyInput {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly subject: ObjectRef
  readonly primaryScope: ScopeRef
  readonly labelKey: string
  readonly labelSemanticMajorVersion: number
  readonly cardinalityKey: string
}

export type AtomicUnitFingerprintErrorCode =
  | 'INVALID_INPUT'
  | 'TENANT_KEY_MISSING'
  | 'TENANT_KEY_CORRUPT'
  | 'TENANT_KEY_CONFLICT'

export class AtomicUnitFingerprintError extends Error {
  constructor(
    readonly code: AtomicUnitFingerprintErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'AtomicUnitFingerprintError'
  }
}

export interface AtomicUnitFingerprintServiceOptions {
  randomBytes?: (size: number) => Buffer
}

/**
 * Owns AU keyed identities. It never returns decrypted tenant key material or
 * canonical payload bytes to callers.
 */
export class AtomicUnitFingerprintService {
  private readonly randomBytes: (size: number) => Buffer

  constructor(
    private readonly keys: TenantFingerprintKeyStore,
    private readonly keyEncryption: FingerprintKeyEncryptionBoundary,
    options: AtomicUnitFingerprintServiceOptions = {}
  ) {
    this.randomBytes = options.randomBytes ?? nodeRandomBytes
  }

  async provisionTenantKey(
    tenantId: string,
    wrappingKeyVersion: string
  ): Promise<FingerprintKeyMetadata> {
    const normalizedTenantId = normalizeUuid(tenantId, 'tenant id')
    const normalizedWrappingVersion = requiredNfc(wrappingKeyVersion, 'wrapping key version')
    const existing = await this.keys.get(normalizedTenantId)
    if (existing) return this.validatedMetadata(existing, normalizedTenantId)

    const key = this.randomBytes(FINGERPRINT_KEY_BYTES)
    if (!Buffer.isBuffer(key) || key.length !== FINGERPRINT_KEY_BYTES) {
      key.fill?.(0)
      throw new AtomicUnitFingerprintError(
        'TENANT_KEY_CORRUPT',
        'Fingerprint key generation failed closed.'
      )
    }

    try {
      const ciphertext = await this.keyEncryption.encrypt(
        encodeKeyEnvelope(normalizedTenantId, ATOMIC_UNIT_FINGERPRINT_KEY_VERSION, key),
        normalizedWrappingVersion
      )
      const inserted = await this.keys.insertIfAbsent({
        tenantId: normalizedTenantId,
        keyVersion: ATOMIC_UNIT_FINGERPRINT_KEY_VERSION,
        wrappingKeyVersion: normalizedWrappingVersion,
        ciphertext: requiredCiphertext(ciphertext),
      })
      return await this.validatedMetadata(inserted, normalizedTenantId)
    } catch (error) {
      if (error instanceof AtomicUnitFingerprintError) throw error
      throw new AtomicUnitFingerprintError(
        'TENANT_KEY_CORRUPT',
        'Fingerprint key provisioning failed closed.'
      )
    } finally {
      key.fill(0)
    }
  }

  async rewrapTenantKey(
    tenantId: string,
    wrappingKeyVersion: string
  ): Promise<FingerprintKeyMetadata> {
    const normalizedTenantId = normalizeUuid(tenantId, 'tenant id')
    const normalizedWrappingVersion = requiredNfc(wrappingKeyVersion, 'wrapping key version')
    const existing = await this.requireEncryptedRecord(normalizedTenantId)
    if (existing.wrappingKeyVersion === normalizedWrappingVersion) return metadata(existing)

    const key = await this.decryptKey(existing)
    try {
      const ciphertext = await this.keyEncryption.encrypt(
        encodeKeyEnvelope(normalizedTenantId, existing.keyVersion, key),
        normalizedWrappingVersion
      )
      const replacement: EncryptedTenantFingerprintKey = {
        tenantId: normalizedTenantId,
        keyVersion: existing.keyVersion,
        wrappingKeyVersion: normalizedWrappingVersion,
        ciphertext: requiredCiphertext(ciphertext),
      }
      if (!(await this.keys.compareAndSwap(existing, replacement))) {
        throw new AtomicUnitFingerprintError(
          'TENANT_KEY_CONFLICT',
          'Fingerprint key rewrap lost its concurrency fence.'
        )
      }
      return metadata(replacement)
    } catch (error) {
      if (error instanceof AtomicUnitFingerprintError) throw error
      throw new AtomicUnitFingerprintError(
        'TENANT_KEY_CORRUPT',
        'Fingerprint key rewrap failed closed.'
      )
    } finally {
      key.fill(0)
    }
  }

  async semanticFingerprint(input: SemanticFingerprintInput): Promise<AtomicUnitKeyedDigest> {
    const tenantId = normalizeUuid(input.tenantId, 'tenant id')
    const workspaceKey = normalizeWorkspaceKey(input.workspaceKey)
    const meaning = parseMeaning(input.meaning)
    const primaryScope = parseScope(input.primaryScope)
    assertTenantRefs(tenantId, [meaning.subject, primaryScope.ref])
    assertTenantRefs(tenantId, collectMeaningObjectRefs(meaning))

    return this.digest(tenantId, 'semantic-fingerprint', {
      contract_version: ATOMIC_UNIT_FINGERPRINT_CONTRACT_VERSION,
      tenant: tenantId,
      workspace_key: workspaceKey,
      subject: canonicalObjectRef(meaning.subject),
      primary_scope: canonicalScopeRef(primaryScope),
      unit_type: meaning.unit_type,
      label: {
        key: nfc(meaning.label.key),
        semantic_major_version: meaning.label.version,
      },
      value_type: meaning.value.type,
      normalized_value: normalizeTypedValue(meaning.value),
      normalized_qualifiers: normalizeSemanticValue(meaning.qualifiers),
      qualifier_schema_version: meaning.qualifiers.schema_version,
      assertion_group_id: meaning.assertion_group_id
        ? normalizeUuid(meaning.assertion_group_id, 'assertion group id')
        : null,
      condition: meaning.condition ? normalizeCondition(meaning.condition) : null,
      valid_from: normalizeOptionalInstant(meaning.valid_time?.from),
      valid_until: normalizeOptionalInstant(meaning.valid_time?.until),
    })
  }

  async canonicalMeaningHash(input: CanonicalMeaningHashInput): Promise<AtomicUnitKeyedDigest> {
    const tenantId = normalizeUuid(input.tenantId, 'tenant id')
    const workspaceKey = normalizeWorkspaceKey(input.workspaceKey)
    const meaning = parseMeaning(input.meaning)
    const scopes = ScopeSetSchema.parse(input.scopes)
    assertTenantRefs(tenantId, collectMeaningObjectRefs(meaning))
    assertTenantRefs(tenantId, [scopes.primary.ref])
    assertTenantRefs(
      tenantId,
      scopes.additional.map((binding) => binding.scope.ref)
    )

    return this.digest(tenantId, 'canonical-meaning', {
      contract_version: ATOMIC_UNIT_FINGERPRINT_CONTRACT_VERSION,
      tenant: tenantId,
      workspace_key: workspaceKey,
      meaning: normalizeSemanticValue(meaning),
      scopes: normalizeSemanticValue(scopes),
    })
  }

  async producerIdempotencyKey(input: ProducerIdempotencyKeyInput): Promise<AtomicUnitKeyedDigest> {
    const tenantId = normalizeUuid(input.tenantId, 'tenant id')
    const workspaceKey = normalizeWorkspaceKey(input.workspaceKey)
    const producer = ProducerIdentitySchema.parse(input.producer)
    const semanticFingerprint = requiredHash(input.semanticFingerprint, 'semantic fingerprint')
    const sourceSetHash = requiredHash(input.sourceSetHash, 'source-set hash')
    const evidenceSetHash = requiredHash(input.evidenceSetHash, 'evidence-set hash')

    return this.digest(tenantId, 'producer-idempotency', {
      contract_version: ATOMIC_UNIT_FINGERPRINT_CONTRACT_VERSION,
      tenant: tenantId,
      workspace_key: workspaceKey,
      producer: normalizeSemanticValue(producer),
      producer_key: requiredNfc(input.producerKey, 'producer idempotency key'),
      semantic_fingerprint: semanticFingerprint,
      source_set_hash: sourceSetHash,
      evidence_set_hash: evidenceSetHash,
    })
  }

  async sourceSetHash(
    tenantId: string,
    sourceRefs: readonly AtomicEvidenceRefV1[]
  ): Promise<AtomicUnitKeyedDigest> {
    return this.addressSetHash(tenantId, 'source-set', sourceRefs)
  }

  async evidenceSetHash(
    tenantId: string,
    evidenceRefs: readonly AtomicEvidenceRefV1[]
  ): Promise<AtomicUnitKeyedDigest> {
    return this.addressSetHash(tenantId, 'evidence-set', evidenceRefs)
  }

  /**
   * Set hashes over persisted lineage addresses, for deterministic reassessment.
   *
   * These are deliberately separate domains from `source-set` and `evidence-set`. Those are
   * computed at candidate time from evidence tuples that include the original locator, and the
   * lineage tables do not retain it, so the candidate-time value cannot be reproduced from
   * persisted state. Using a distinct domain keeps the two families non-comparable by construction
   * rather than by convention, so neither can be mistaken for the other.
   */
  async lineageAddressSetHash(
    tenantId: string,
    kind: 'derivation' | 'evidence',
    entries: readonly AtomicUnitLineageAddress[]
  ): Promise<AtomicUnitKeyedDigest> {
    const normalizedTenantId = normalizeUuid(tenantId, 'tenant id')
    const domain = kind === 'derivation' ? 'source-address-set' : 'evidence-address-set'
    if (entries.length > 128) invalidInput(`${domain} size`)
    const sortedSet = canonicalSet(
      entries.map((entry) => ({
        address_hash: entry.addressHash,
        role: entry.role,
        source_version: entry.sourceVersion,
        source_hash: entry.sourceHash,
      }))
    )
    return this.digest(normalizedTenantId, domain, {
      contract_version: ATOMIC_UNIT_FINGERPRINT_CONTRACT_VERSION,
      tenant: normalizedTenantId,
      addresses: sortedSet,
    })
  }

  async evidenceAddressHash(
    tenantId: string,
    evidenceRef: AtomicEvidenceRefV1
  ): Promise<AtomicUnitKeyedDigest> {
    const normalizedTenantId = normalizeUuid(tenantId, 'tenant id')
    const parsed = parseEvidence(evidenceRef)
    assertTenantRefs(normalizedTenantId, collectEvidenceObjectRefs(parsed))
    return this.digest(normalizedTenantId, 'evidence-address', canonicalEvidenceTuple(parsed))
  }

  async headKey(input: HeadKeyInput): Promise<AtomicUnitKeyedDigest> {
    const tenantId = normalizeUuid(input.tenantId, 'tenant id')
    const workspaceKey = normalizeWorkspaceKey(input.workspaceKey)
    const subject = parseObjectRef(input.subject)
    const primaryScope = parseScope(input.primaryScope)
    assertTenantRefs(tenantId, [subject, primaryScope.ref])
    if (
      !Number.isSafeInteger(input.labelSemanticMajorVersion) ||
      input.labelSemanticMajorVersion < 1
    ) {
      invalidInput('label semantic major version')
    }

    return this.digest(tenantId, 'head-key', {
      contract_version: ATOMIC_UNIT_FINGERPRINT_CONTRACT_VERSION,
      tenant: tenantId,
      workspace_key: workspaceKey,
      subject: canonicalObjectRef(subject),
      primary_scope: canonicalScopeRef(primaryScope),
      label: {
        key: requiredNfc(input.labelKey, 'label key'),
        semantic_major_version: input.labelSemanticMajorVersion,
      },
      cardinality_key: requiredNfc(input.cardinalityKey, 'cardinality key'),
    })
  }

  async cardinalityKeyHash(
    tenantId: string,
    labelKey: string,
    cardinalityKey: string
  ): Promise<AtomicUnitKeyedDigest> {
    const normalizedTenantId = normalizeUuid(tenantId, 'tenant id')
    return this.digest(normalizedTenantId, 'cardinality-key', {
      contract_version: ATOMIC_UNIT_FINGERPRINT_CONTRACT_VERSION,
      tenant: normalizedTenantId,
      label_key: requiredNfc(labelKey, 'label key'),
      cardinality_key: requiredNfc(cardinalityKey, 'cardinality key'),
    })
  }

  async operationOutcomeHash(tenantId: string, outcome: unknown): Promise<AtomicUnitKeyedDigest> {
    const normalizedTenantId = normalizeUuid(tenantId, 'tenant id')
    return this.digest(normalizedTenantId, 'operation-outcome', {
      contract_version: ATOMIC_UNIT_FINGERPRINT_CONTRACT_VERSION,
      tenant: normalizedTenantId,
      outcome: normalizeSemanticValue(outcome),
    })
  }

  async outboxEventHash(tenantId: string, event: unknown): Promise<AtomicUnitKeyedDigest> {
    const normalizedTenantId = normalizeUuid(tenantId, 'tenant id')
    return this.digest(normalizedTenantId, 'outbox-event', {
      contract_version: ATOMIC_UNIT_FINGERPRINT_CONTRACT_VERSION,
      tenant: normalizedTenantId,
      event: normalizeSemanticValue(event),
    })
  }

  private async addressSetHash(
    tenantId: string,
    domain: 'source-set' | 'evidence-set',
    refs: readonly AtomicEvidenceRefV1[]
  ): Promise<AtomicUnitKeyedDigest> {
    const normalizedTenantId = normalizeUuid(tenantId, 'tenant id')
    if (refs.length > 64) invalidInput(`${domain} size`)
    const tuples = refs.map((ref) => {
      const parsed = parseEvidence(ref)
      assertTenantRefs(normalizedTenantId, collectEvidenceObjectRefs(parsed))
      return canonicalEvidenceTuple(parsed)
    })
    const sortedSet = canonicalSet(tuples)
    return this.digest(normalizedTenantId, domain, {
      contract_version: ATOMIC_UNIT_FINGERPRINT_CONTRACT_VERSION,
      tenant: normalizedTenantId,
      addresses: sortedSet,
    })
  }

  private async digest(
    tenantId: string,
    domain: FingerprintDomain,
    payload: CanonicalValue
  ): Promise<AtomicUnitKeyedDigest> {
    const record = await this.requireEncryptedRecord(tenantId)
    const key = await this.decryptKey(record)
    let encoded: Buffer | undefined
    try {
      encoded = encodeCanonical(payload)
      const hmac = createHmac('sha256', key)
      hmac.update(DOMAIN_PREFIX)
      hmac.update(domain, 'utf8')
      hmac.update(Buffer.from([0]))
      hmac.update(encoded)
      return {
        algorithm: 'HMAC-SHA-256',
        contractVersion: ATOMIC_UNIT_FINGERPRINT_CONTRACT_VERSION,
        keyVersion: record.keyVersion,
        value: hmac.digest('hex'),
      }
    } finally {
      key.fill(0)
      encoded?.fill(0)
    }
  }

  private async requireEncryptedRecord(tenantId: string): Promise<EncryptedTenantFingerprintKey> {
    const record = await this.keys.get(tenantId)
    if (!record) {
      throw new AtomicUnitFingerprintError(
        'TENANT_KEY_MISSING',
        'Tenant fingerprint key is unavailable.'
      )
    }
    return validateEncryptedRecord(record, tenantId)
  }

  private async validatedMetadata(
    record: EncryptedTenantFingerprintKey,
    tenantId: string
  ): Promise<FingerprintKeyMetadata> {
    const validated = validateEncryptedRecord(record, tenantId)
    const key = await this.decryptKey(validated)
    key.fill(0)
    return metadata(validated)
  }

  private async decryptKey(record: EncryptedTenantFingerprintKey): Promise<Buffer> {
    try {
      const plaintext = await this.keyEncryption.decrypt(
        record.ciphertext,
        record.wrappingKeyVersion
      )
      return decodeKeyEnvelope(plaintext, record.tenantId, record.keyVersion)
    } catch {
      throw new AtomicUnitFingerprintError(
        'TENANT_KEY_CORRUPT',
        'Tenant fingerprint key is unavailable or corrupt.'
      )
    }
  }
}

type CanonicalScalar = null | boolean | number | string
type CanonicalValue =
  | CanonicalScalar
  | readonly CanonicalValue[]
  | { readonly [key: string]: CanonicalValue }

/*
 * Canonical binary contract v1:
 * - every value has a one-byte type tag;
 * - strings are UTF-8 NFC and byte strings/counts are uint32 length-prefixed;
 * - finite numbers use shortest decimal form, expanded without exponents, and -0 is 0;
 * - object keys are NFC-normalized and sorted by UTF-8 bytes;
 * - ordinary arrays preserve schema order;
 * - declared sets are encoded-item sorted and deduplicated;
 * - typed instants are UTC with fixed millisecond precision before encoding.
 */

function canonicalEvidenceTuple(ref: AtomicEvidenceRefV1): CanonicalValue {
  return {
    object: canonicalObjectRef(ref.object),
    source_version: ref.source_version ? nfc(ref.source_version) : null,
    source_hash: ref.source_hash ?? null,
    locator: normalizeSemanticValue(ref.locator),
    role: ref.role,
  }
}

function canonicalSet(values: readonly CanonicalValue[]): CanonicalValue[] {
  const encoded = values.map((value) => ({ value, bytes: encodeCanonical(value) }))
  encoded.sort((left, right) => Buffer.compare(left.bytes, right.bytes))
  const result: CanonicalValue[] = []
  let previous: Buffer | undefined
  for (const item of encoded) {
    if (!previous || !item.bytes.equals(previous)) result.push(item.value)
    previous = item.bytes
  }
  for (const item of encoded) item.bytes.fill(0)
  return result
}

function canonicalObjectRef(ref: ObjectRef): CanonicalValue {
  return {
    tenant_id: normalizeUuid(ref.tenant_id, 'object tenant id'),
    object_type: ref.object_type,
    object_id: nfc(ref.object_id),
    source_system: ref.source_system ? nfc(ref.source_system) : null,
  }
}

function canonicalScopeRef(scope: ScopeRef): CanonicalValue {
  return { class: scope.class, ref: canonicalObjectRef(scope.ref) }
}

function normalizeSemanticValue(value: unknown): CanonicalValue {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') return nfc(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalidInput('non-finite number')
    return value
  }
  if (Array.isArray(value)) return value.map(normalizeSemanticValue)
  if (typeof value === 'object') {
    if (looksLikeObjectRef(value)) return canonicalObjectRef(value)
    const result: Record<string, CanonicalValue> = {}
    for (const [key, child] of Object.entries(value)) {
      if (child !== undefined) {
        result[nfc(key)] =
          key === 'due_at' && typeof child === 'string'
            ? normalizeRequiredInstant(child)
            : normalizeSemanticValue(child)
      }
    }
    return result
  }
  invalidInput('unsupported canonical value')
}

function normalizeTypedValue(value: TypedValue): CanonicalValue {
  if (value.type === 'datetime') {
    return { type: value.type, value: normalizeRequiredInstant(value.value) }
  }
  if (value.type === 'interval') {
    return {
      type: value.type,
      lower: normalizeTypedValue(value.lower),
      upper: normalizeTypedValue(value.upper),
      lower_inclusive: value.lower_inclusive,
      upper_inclusive: value.upper_inclusive,
    }
  }
  return normalizeSemanticValue(value)
}

function normalizeCondition(condition: ConditionExpression): CanonicalValue {
  if (condition.type === 'predicate') {
    return {
      type: condition.type,
      label_or_event: condition.label_or_event,
      subject: condition.subject ? canonicalObjectRef(condition.subject) : null,
      comparator: condition.comparator,
      operand: normalizeTypedValue(condition.operand),
    }
  }
  if (condition.type === 'not') {
    return { type: condition.type, condition: normalizeCondition(condition.condition) }
  }
  return {
    type: condition.type,
    conditions: canonicalSet(condition.conditions.map(normalizeCondition)),
  }
}

function encodeCanonical(value: CanonicalValue): Buffer {
  const chunks: Buffer[] = []
  try {
    appendCanonical(chunks, value)
    return Buffer.concat(chunks)
  } finally {
    for (const chunk of chunks) chunk.fill(0)
  }
}

function appendCanonical(chunks: Buffer[], value: CanonicalValue): void {
  if (value === null) {
    chunks.push(Buffer.from([0]))
    return
  }
  if (value === false) {
    chunks.push(Buffer.from([1]))
    return
  }
  if (value === true) {
    chunks.push(Buffer.from([2]))
    return
  }
  if (typeof value === 'string') {
    appendBytes(chunks, 3, Buffer.from(nfc(value), 'utf8'))
    return
  }
  if (typeof value === 'number') {
    appendBytes(chunks, 4, Buffer.from(normalizeNumber(value), 'ascii'))
    return
  }
  if (Array.isArray(value)) {
    chunks.push(Buffer.from([5]), uint32(value.length))
    for (const child of value) appendCanonical(chunks, child)
    return
  }

  const entries = Object.entries(value).map(([key, child]) => [nfc(key), child] as const)
  const uniqueKeys = new Set(entries.map(([key]) => key))
  if (uniqueKeys.size !== entries.length) invalidInput('object keys after NFC normalization')
  entries.sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
  chunks.push(Buffer.from([6]), uint32(entries.length))
  for (const [key, child] of entries) {
    appendBytes(chunks, 3, Buffer.from(key, 'utf8'))
    appendCanonical(chunks, child)
  }
}

function appendBytes(chunks: Buffer[], tag: number, bytes: Buffer): void {
  chunks.push(Buffer.from([tag]), uint32(bytes.length), bytes)
}

function uint32(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) invalidInput('length')
  const bytes = Buffer.allocUnsafe(4)
  bytes.writeUInt32BE(value)
  return bytes
}

function normalizeNumber(value: number): string {
  if (!Number.isFinite(value)) invalidInput('non-finite number')
  if (Object.is(value, -0)) return '0'
  const source = value.toString().toLowerCase()
  if (!source.includes('e')) return source
  const [coefficient, exponentText] = source.split('e')
  const exponent = Number(exponentText)
  const negative = coefficient.startsWith('-')
  const digits = coefficient.replace('-', '').replace('.', '')
  const decimalPosition = coefficient.replace('-', '').indexOf('.')
  const initialPosition = decimalPosition === -1 ? digits.length : decimalPosition
  const finalPosition = initialPosition + exponent
  const decimal =
    finalPosition <= 0
      ? `0.${'0'.repeat(-finalPosition)}${digits}`
      : finalPosition >= digits.length
        ? `${digits}${'0'.repeat(finalPosition - digits.length)}`
        : `${digits.slice(0, finalPosition)}.${digits.slice(finalPosition)}`
  return `${negative ? '-' : ''}${decimal}`
}

function normalizeOptionalInstant(value: string | undefined): string | null {
  if (!value) return null
  return normalizeRequiredInstant(value)
}

function normalizeRequiredInstant(value: string): string {
  const timestamp = new Date(value)
  if (Number.isNaN(timestamp.getTime())) invalidInput('timestamp')
  return timestamp.toISOString()
}

function parseMeaning(value: AssertionMeaning): AssertionMeaning {
  const parsed = AssertionMeaningSchema.safeParse(value)
  if (!parsed.success) invalidInput('assertion meaning')
  return parsed.data
}

function parseScope(value: ScopeRef): ScopeRef {
  const parsed = ScopeRefSchema.safeParse(value)
  if (!parsed.success) invalidInput('primary scope')
  return parsed.data
}

function parseObjectRef(value: ObjectRef): ObjectRef {
  const parsed = ObjectRefSchema.safeParse(value)
  if (!parsed.success) invalidInput('object reference')
  return parsed.data
}

function parseEvidence(value: AtomicEvidenceRefV1): AtomicEvidenceRefV1 {
  const parsed = AtomicEvidenceRefV1Schema.safeParse(value)
  if (!parsed.success) invalidInput('evidence address')
  return parsed.data
}

function collectMeaningObjectRefs(meaning: AssertionMeaning): ObjectRef[] {
  const refs: ObjectRef[] = [meaning.subject]
  collectObjectRefs(meaning.value, refs)
  collectObjectRefs(meaning.qualifiers, refs)
  collectObjectRefs(meaning.condition, refs)
  return refs
}

function collectEvidenceObjectRefs(evidence: AtomicEvidenceRefV1): ObjectRef[] {
  const refs = [evidence.object]
  collectObjectRefs(evidence.locator, refs)
  return refs
}

function collectObjectRefs(value: unknown, refs: ObjectRef[]): void {
  if (!value || typeof value !== 'object') return
  if (looksLikeObjectRef(value)) {
    refs.push(value)
    return
  }
  for (const child of Object.values(value)) collectObjectRefs(child, refs)
}

function looksLikeObjectRef(value: object): value is ObjectRef {
  return (
    'tenant_id' in value &&
    'object_type' in value &&
    'object_id' in value &&
    typeof value.tenant_id === 'string' &&
    typeof value.object_type === 'string' &&
    typeof value.object_id === 'string'
  )
}

function assertTenantRefs(tenantId: string, refs: readonly ObjectRef[]): void {
  for (const ref of refs) {
    if (normalizeUuid(ref.tenant_id, 'referenced tenant id') !== tenantId) {
      invalidInput('cross-tenant reference')
    }
  }
}

function validateEncryptedRecord(
  record: EncryptedTenantFingerprintKey,
  tenantId: string
): EncryptedTenantFingerprintKey {
  if (
    typeof record.tenantId !== 'string' ||
    record.tenantId.toLowerCase() !== tenantId ||
    !UUID_PATTERN.test(record.tenantId) ||
    record.keyVersion !== ATOMIC_UNIT_FINGERPRINT_KEY_VERSION ||
    typeof record.wrappingKeyVersion !== 'string' ||
    !record.wrappingKeyVersion.trim() ||
    typeof record.ciphertext !== 'string' ||
    !record.ciphertext.trim()
  ) {
    throw new AtomicUnitFingerprintError(
      'TENANT_KEY_CORRUPT',
      'Tenant fingerprint key metadata is unavailable or corrupt.'
    )
  }
  return record
}

function encodeKeyEnvelope(tenantId: string, keyVersion: number, key: Buffer): string {
  return JSON.stringify({
    format: 'sara.atomic-unit-fingerprint-key.v1',
    tenant_id: tenantId,
    key_version: keyVersion,
    key_base64: key.toString('base64'),
  })
}

function decodeKeyEnvelope(plaintext: string, tenantId: string, keyVersion: number): Buffer {
  const envelope = JSON.parse(plaintext) as Record<string, unknown>
  if (
    Object.keys(envelope).sort().join(',') !== 'format,key_base64,key_version,tenant_id' ||
    envelope.format !== 'sara.atomic-unit-fingerprint-key.v1' ||
    envelope.tenant_id !== tenantId ||
    envelope.key_version !== keyVersion ||
    typeof envelope.key_base64 !== 'string' ||
    !/^[A-Za-z0-9+/]{43}=$/.test(envelope.key_base64)
  ) {
    throw new Error('Invalid fingerprint key envelope')
  }
  const key = Buffer.from(envelope.key_base64, 'base64')
  if (key.length !== FINGERPRINT_KEY_BYTES) {
    key.fill(0)
    throw new Error('Invalid fingerprint key size')
  }
  return key
}

function requiredCiphertext(value: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AtomicUnitFingerprintError(
      'TENANT_KEY_CORRUPT',
      'Fingerprint key encryption returned no ciphertext.'
    )
  }
  return value
}

function metadata(record: EncryptedTenantFingerprintKey): FingerprintKeyMetadata {
  return {
    tenantId: record.tenantId,
    keyVersion: record.keyVersion,
    wrappingKeyVersion: record.wrappingKeyVersion,
  }
}

function normalizeUuid(value: string, field: string): string {
  const normalized = value.toLowerCase()
  if (!UUID_PATTERN.test(normalized)) invalidInput(field)
  return normalized
}

function normalizeWorkspaceKey(value: string): string {
  if (value.toLowerCase() === TENANT_WORKSPACE_KEY) return TENANT_WORKSPACE_KEY
  return normalizeUuid(value, 'workspace key')
}

function requiredNfc(value: string, field: string): string {
  if (typeof value !== 'string' || !value.trim()) invalidInput(field)
  return nfc(value)
}

function requiredHash(value: string, field: string): string {
  const normalized = requiredNfc(value, field).toLowerCase()
  if (!HASH_PATTERN.test(normalized)) invalidInput(field)
  return normalized
}

function nfc(value: string): string {
  return value.normalize('NFC')
}

function invalidInput(field: string): never {
  throw new AtomicUnitFingerprintError('INVALID_INPUT', `Invalid Atomic Unit fingerprint ${field}.`)
}
