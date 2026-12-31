import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { TextDecoder } from 'node:util'

import { getGeneralEncryptionKeyRing, type VersionedKeyRing } from './VersionedKeyRing'

const ENVELOPE_VERSION = 'sara.authenticated-json.v1'
const HKDF_SALT = Buffer.from('sara.authenticated-json.hkdf-sha256.v1', 'utf8')
const NONCE_BYTES = 12
const TAG_BYTES = 16
const DERIVED_KEY_BYTES = 32
const VERSION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const CONTEXT_TOKEN_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const NIL_UUID = '00000000-0000-0000-0000-000000000000'
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export type JsonPrimitive = null | boolean | number | string
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }

export interface AuthenticatedJsonContext {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly recordType: string
  readonly recordId: string
  readonly field: string
  readonly payloadSchemaVersion: string
  readonly purpose: string
}

export interface AuthenticatedJsonEnvelope {
  readonly ciphertext: Buffer
  readonly nonce: Buffer
  readonly tag: Buffer
  readonly keyVersion: string
}

export interface AuthenticatedJsonCipherBoundary {
  encrypt(
    payload: JsonValue,
    context: AuthenticatedJsonContext,
    maximumPlaintextBytes: number
  ): AuthenticatedJsonEnvelope
  decrypt(
    envelope: AuthenticatedJsonEnvelope,
    context: AuthenticatedJsonContext,
    maximumPlaintextBytes: number
  ): JsonValue
}

export type AuthenticatedJsonPayloadCipherErrorCode =
  | 'AUTH_JSON_CONTEXT_INVALID'
  | 'AUTH_JSON_ENCRYPT_FAILED'
  | 'AUTH_JSON_ENVELOPE_INVALID'
  | 'AUTH_JSON_KEY_UNAVAILABLE'
  | 'AUTH_JSON_LIMIT_INVALID'
  | 'AUTH_JSON_PAYLOAD_INVALID'
  | 'AUTH_JSON_PAYLOAD_TOO_LARGE'
  | 'AUTH_JSON_DECRYPT_FAILED'

export class AuthenticatedJsonPayloadCipherError extends Error {
  constructor(readonly code: AuthenticatedJsonPayloadCipherErrorCode) {
    super(code)
    this.name = 'AuthenticatedJsonPayloadCipherError'
  }
}

interface AuthenticatedJsonPayloadCipherOptions {
  readonly keyRing?: VersionedKeyRing
  readonly randomBytes?: (size: number) => Buffer
}

export class AuthenticatedJsonPayloadCipher implements AuthenticatedJsonCipherBoundary {
  private readonly keyRing: VersionedKeyRing
  private readonly createRandomBytes: (size: number) => Buffer

  constructor(options: AuthenticatedJsonPayloadCipherOptions = {}) {
    this.createRandomBytes = options.randomBytes ?? randomBytes
    try {
      this.keyRing = options.keyRing ?? getGeneralEncryptionKeyRing()
      if (this.keyRing.domain !== 'general') fail('AUTH_JSON_KEY_UNAVAILABLE')
    } catch {
      fail('AUTH_JSON_KEY_UNAVAILABLE')
    }
  }

  encrypt(
    payload: JsonValue,
    context: AuthenticatedJsonContext,
    maximumPlaintextBytes: number
  ): AuthenticatedJsonEnvelope {
    const limit = assertMaximumBytes(maximumPlaintextBytes)
    const plaintext = serializeJsonPayload(payload)
    if (plaintext.byteLength > limit) fail('AUTH_JSON_PAYLOAD_TOO_LARGE')

    const normalizedContext = normalizeContext(context)
    let keyVersion: string
    let keyMaterial: string
    try {
      keyVersion = assertKeyVersion(this.keyRing.activeVersion)
      keyMaterial = assertKeyMaterial(this.keyRing.activeKey())
    } catch {
      fail('AUTH_JSON_KEY_UNAVAILABLE')
    }

    let nonce: Buffer
    try {
      nonce = this.createRandomBytes(NONCE_BYTES)
    } catch {
      fail('AUTH_JSON_ENCRYPT_FAILED')
    }
    if (!Buffer.isBuffer(nonce) || nonce.byteLength !== NONCE_BYTES) {
      fail('AUTH_JSON_ENCRYPT_FAILED')
    }
    const authenticatedData = encodeAuthenticatedJsonAad(normalizedContext, keyVersion)

    try {
      const cipher = createCipheriv('aes-256-gcm', deriveKey(keyMaterial, authenticatedData), nonce)
      cipher.setAAD(authenticatedData)
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
      const tag = cipher.getAuthTag()
      if (ciphertext.byteLength > limit || tag.byteLength !== TAG_BYTES) {
        fail('AUTH_JSON_ENCRYPT_FAILED')
      }
      return {
        ciphertext: Buffer.from(ciphertext),
        nonce: Buffer.from(nonce),
        tag: Buffer.from(tag),
        keyVersion,
      }
    } catch (error) {
      if (error instanceof AuthenticatedJsonPayloadCipherError) throw error
      fail('AUTH_JSON_ENCRYPT_FAILED')
    }
  }

  decrypt(
    envelope: AuthenticatedJsonEnvelope,
    context: AuthenticatedJsonContext,
    maximumPlaintextBytes: number
  ): JsonValue {
    const limit = assertMaximumBytes(maximumPlaintextBytes)
    const normalizedEnvelope = normalizeEnvelope(envelope, limit)
    const normalizedContext = normalizeContext(context)

    let keyMaterial: string
    try {
      keyMaterial = assertKeyMaterial(this.keyRing.keyForVersion(normalizedEnvelope.keyVersion))
    } catch {
      fail('AUTH_JSON_KEY_UNAVAILABLE')
    }

    const authenticatedData = encodeAuthenticatedJsonAad(
      normalizedContext,
      normalizedEnvelope.keyVersion
    )
    let plaintext: Buffer
    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        deriveKey(keyMaterial, authenticatedData),
        normalizedEnvelope.nonce
      )
      decipher.setAAD(authenticatedData)
      decipher.setAuthTag(normalizedEnvelope.tag)
      plaintext = Buffer.concat([decipher.update(normalizedEnvelope.ciphertext), decipher.final()])
    } catch {
      fail('AUTH_JSON_DECRYPT_FAILED')
    }

    if (plaintext.byteLength > limit) fail('AUTH_JSON_PAYLOAD_TOO_LARGE')
    return parseJsonPayload(plaintext)
  }
}

export function serializedJsonPayloadBytes(payload: JsonValue): number {
  return serializeJsonPayload(payload).byteLength
}

export function assertJsonPayloadWithinBytes(
  payload: JsonValue,
  maximumPlaintextBytes: number
): void {
  const limit = assertMaximumBytes(maximumPlaintextBytes)
  if (serializeJsonPayload(payload).byteLength > limit) {
    fail('AUTH_JSON_PAYLOAD_TOO_LARGE')
  }
}

export function encodeAuthenticatedJsonAad(
  context: AuthenticatedJsonContext,
  keyVersion: string
): Buffer {
  const normalizedContext = normalizeContext(context)
  const normalizedVersion = assertKeyVersion(keyVersion)
  return Buffer.from(
    JSON.stringify([
      ENVELOPE_VERSION,
      normalizedContext.tenantId,
      normalizedContext.workspaceKey,
      normalizedContext.recordType,
      normalizedContext.recordId,
      normalizedContext.field,
      normalizedContext.payloadSchemaVersion,
      normalizedVersion,
      normalizedContext.purpose,
    ]),
    'utf8'
  )
}

function deriveKey(keyMaterial: string, authenticatedData: Buffer): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(keyMaterial, 'utf8'),
      HKDF_SALT,
      authenticatedData,
      DERIVED_KEY_BYTES
    )
  )
}

function normalizeContext(context: AuthenticatedJsonContext): AuthenticatedJsonContext {
  if (
    !isPlainRecord(context) ||
    !validUuid(context.tenantId, false) ||
    !validUuid(context.workspaceKey, true) ||
    !validUuid(context.recordId, false) ||
    !validContextToken(context.recordType, 160) ||
    !validContextToken(context.field, 80) ||
    !validContextToken(context.payloadSchemaVersion, 512) ||
    !validContextToken(context.purpose, 200)
  ) {
    fail('AUTH_JSON_CONTEXT_INVALID')
  }
  return {
    tenantId: context.tenantId.toLowerCase(),
    workspaceKey: context.workspaceKey.toLowerCase(),
    recordType: context.recordType,
    recordId: context.recordId.toLowerCase(),
    field: context.field,
    payloadSchemaVersion: context.payloadSchemaVersion,
    purpose: context.purpose,
  }
}

function normalizeEnvelope(
  envelope: AuthenticatedJsonEnvelope,
  maximumCiphertextBytes: number
): AuthenticatedJsonEnvelope {
  if (
    !isPlainRecord(envelope) ||
    !hasExactKeys(envelope, ['ciphertext', 'keyVersion', 'nonce', 'tag']) ||
    !Buffer.isBuffer(envelope.ciphertext) ||
    envelope.ciphertext.byteLength < 1 ||
    envelope.ciphertext.byteLength > maximumCiphertextBytes ||
    !Buffer.isBuffer(envelope.nonce) ||
    envelope.nonce.byteLength !== NONCE_BYTES ||
    !Buffer.isBuffer(envelope.tag) ||
    envelope.tag.byteLength !== TAG_BYTES
  ) {
    fail('AUTH_JSON_ENVELOPE_INVALID')
  }
  return {
    ciphertext: Buffer.from(envelope.ciphertext),
    nonce: Buffer.from(envelope.nonce),
    tag: Buffer.from(envelope.tag),
    keyVersion: assertKeyVersion(envelope.keyVersion),
  }
}

function serializeJsonPayload(payload: JsonValue): Buffer {
  try {
    assertStrictJsonValue(payload, new Set<object>())
  } catch (error) {
    if (error instanceof AuthenticatedJsonPayloadCipherError) throw error
    fail('AUTH_JSON_PAYLOAD_INVALID')
  }
  let serialized: string
  try {
    serialized = JSON.stringify(payload)
  } catch {
    fail('AUTH_JSON_PAYLOAD_INVALID')
  }
  return Buffer.from(serialized, 'utf8')
}

function parseJsonPayload(plaintext: Buffer): JsonValue {
  let parsed: unknown
  try {
    parsed = JSON.parse(utf8Decoder.decode(plaintext))
  } catch {
    fail('AUTH_JSON_PAYLOAD_INVALID')
  }
  try {
    assertStrictJsonValue(parsed, new Set<object>())
  } catch (error) {
    if (error instanceof AuthenticatedJsonPayloadCipherError) throw error
    fail('AUTH_JSON_PAYLOAD_INVALID')
  }
  return parsed
}

function assertStrictJsonValue(value: unknown, ancestors: Set<object>): asserts value is JsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return
  }
  if (typeof value !== 'object') fail('AUTH_JSON_PAYLOAD_INVALID')
  if (ancestors.has(value)) fail('AUTH_JSON_PAYLOAD_INVALID')
  ancestors.add(value)

  if (Array.isArray(value)) {
    const expectedKeys = new Set([
      ...Array.from({ length: value.length }, (_unused, index) => String(index)),
      'length',
    ])
    const actualKeys = Reflect.ownKeys(value)
    if (
      actualKeys.length !== expectedKeys.size ||
      actualKeys.some((key) => typeof key !== 'string' || !expectedKeys.has(key))
    ) {
      fail('AUTH_JSON_PAYLOAD_INVALID')
    }
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
      if (!descriptor || !('value' in descriptor)) fail('AUTH_JSON_PAYLOAD_INVALID')
      assertStrictJsonValue(descriptor.value, ancestors)
    }
  } else {
    if (!isPlainRecord(value)) fail('AUTH_JSON_PAYLOAD_INVALID')
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') fail('AUTH_JSON_PAYLOAD_INVALID')
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !('value' in descriptor)) {
        fail('AUTH_JSON_PAYLOAD_INVALID')
      }
      assertStrictJsonValue(descriptor.value, ancestors)
    }
  }
  ancestors.delete(value)
}

function validUuid(value: unknown, allowNil: boolean): value is string {
  return (
    typeof value === 'string' &&
    UUID_PATTERN.test(value) &&
    (allowNil || value.toLowerCase() !== NIL_UUID)
  )
}

function validContextToken(value: unknown, maximumCharacters: number): value is string {
  return (
    typeof value === 'string' &&
    value.length <= maximumCharacters &&
    CONTEXT_TOKEN_PATTERN.test(value)
  )
}

function assertKeyVersion(value: unknown): string {
  if (typeof value !== 'string' || !VERSION_PATTERN.test(value)) {
    fail('AUTH_JSON_ENVELOPE_INVALID')
  }
  return value
}

function assertKeyMaterial(value: unknown): string {
  if (typeof value !== 'string' || value.length < 16 || value.length > 4096) {
    fail('AUTH_JSON_KEY_UNAVAILABLE')
  }
  return value
}

function assertMaximumBytes(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 16 * 1024 * 1024) {
    fail('AUTH_JSON_LIMIT_INVALID')
  }
  return value
}

function hasExactKeys(record: object, expected: readonly string[]): boolean {
  const keys = Reflect.ownKeys(record)
  return (
    keys.length === expected.length &&
    keys.every((key) => typeof key === 'string' && expected.includes(key))
  )
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function fail(code: AuthenticatedJsonPayloadCipherErrorCode): never {
  throw new AuthenticatedJsonPayloadCipherError(code)
}
