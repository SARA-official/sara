import { createCipheriv, createDecipheriv, randomBytes as nodeRandomBytes } from 'node:crypto'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import type {
  EncryptedTenantFingerprintKey,
  FingerprintKeyEncryptionBoundary,
  TenantFingerprintKeyStore,
} from './AtomicUnitFingerprintService'

const ENVELOPE_PREFIX = 'sara.atomic-unit-fingerprint-wrap.v1'
const ALGORITHM = 'aes-256-gcm'
const KEY_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
const MAX_CIPHERTEXT_BYTES = 4096
const AAD_PREFIX = Buffer.from('sara.atomic-unit-fingerprint-key\0', 'utf8')
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface FingerprintWrappingKeyResolver {
  resolve(wrappingKeyVersion: string): Promise<Buffer> | Buffer
}

export interface EncryptedFingerprintKeyEnvelope {
  readonly encryptedKey: Buffer
  readonly nonce: Buffer
  readonly tag: Buffer
}

interface FingerprintKeyDatabaseRow {
  encrypted_key: Buffer
  wrap_nonce: Buffer
  wrap_tag: Buffer
  wrap_key_version: string
  fingerprint_key_version: number
}

interface FingerprintKeyCompareAndSwapRow {
  updated: boolean
}

/**
 * AES-GCM key wrapping boundary. The caller supplies a versioned platform KEK
 * resolver so old versions remain decryptable during an explicit rewrap.
 */
export class Aes256GcmFingerprintKeyEncryptionBoundary implements FingerprintKeyEncryptionBoundary {
  constructor(
    private readonly keyResolver: FingerprintWrappingKeyResolver,
    private readonly randomBytes: (size: number) => Buffer = nodeRandomBytes
  ) {}

  async encrypt(plaintext: string, wrappingKeyVersion: string): Promise<string> {
    const version = requiredVersion(wrappingKeyVersion)
    const key = await this.loadKey(version)
    const nonce = this.randomBytes(NONCE_BYTES)
    if (!Buffer.isBuffer(nonce) || nonce.length !== NONCE_BYTES) {
      key.fill(0)
      nonce.fill?.(0)
      throw new Error('Atomic Unit fingerprint wrapping nonce generation failed closed.')
    }

    try {
      const cipher = createCipheriv(ALGORITHM, key, nonce)
      cipher.setAAD(aad(version))
      const encryptedKey = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
      const tag = cipher.getAuthTag()
      return encodeEncryptedFingerprintKeyEnvelope({ encryptedKey, nonce, tag })
    } finally {
      key.fill(0)
      nonce.fill(0)
    }
  }

  async decrypt(ciphertext: string, wrappingKeyVersion: string): Promise<string> {
    const version = requiredVersion(wrappingKeyVersion)
    const envelope = decodeEncryptedFingerprintKeyEnvelope(ciphertext)
    const key = await this.loadKey(version)
    try {
      const decipher = createDecipheriv(ALGORITHM, key, envelope.nonce)
      decipher.setAAD(aad(version))
      decipher.setAuthTag(envelope.tag)
      return Buffer.concat([decipher.update(envelope.encryptedKey), decipher.final()]).toString(
        'utf8'
      )
    } catch {
      throw new Error('Atomic Unit fingerprint key decryption failed closed.')
    } finally {
      key.fill(0)
    }
  }

  private async loadKey(version: string): Promise<Buffer> {
    const resolved = await this.keyResolver.resolve(version)
    const key = Buffer.from(resolved)
    if (key.length !== KEY_BYTES || key.every((value) => value === 0)) {
      key.fill(0)
      throw new Error('Atomic Unit fingerprint wrapping key is invalid.')
    }
    return key
  }
}

/**
 * Restricted-runtime adapter. It never receives direct table grants; all key
 * reads and mutations pass through tenant-checked SECURITY DEFINER functions.
 */
export class KyselyTenantFingerprintKeyStore implements TenantFingerprintKeyStore {
  // The door creates a fresh store inside each write, even on a borrowed transaction.
  private encryptedRecord?: EncryptedTenantFingerprintKey

  constructor(
    private readonly db: Kysely<Database>,
    private readonly scope?: 'single-write'
  ) {}

  async get(tenantId: string): Promise<EncryptedTenantFingerprintKey | undefined> {
    const normalizedTenantId = requiredTenantId(tenantId)
    if (this.encryptedRecord?.tenantId === normalizedTenantId) return this.encryptedRecord
    const result = await sql<FingerprintKeyDatabaseRow>`
      SELECT *
      FROM public.atomic_unit_get_encrypted_fingerprint_key_v1(
        ${normalizedTenantId}::uuid
      )
    `.execute(this.db)
    const row = result.rows[0]
    const record = row ? fromDatabaseRow(normalizedTenantId, row) : undefined
    if (this.scope === 'single-write') this.encryptedRecord = record
    return record
  }

  async insertIfAbsent(
    record: EncryptedTenantFingerprintKey
  ): Promise<EncryptedTenantFingerprintKey> {
    this.encryptedRecord = undefined
    const validated = validateRecord(record)
    const envelope = decodeEncryptedFingerprintKeyEnvelope(validated.ciphertext)
    const result = await sql<FingerprintKeyDatabaseRow>`
      SELECT *
      FROM public.atomic_unit_put_fingerprint_key_if_absent_v1(
        ${validated.tenantId}::uuid,
        ${envelope.encryptedKey}::bytea,
        ${envelope.nonce}::bytea,
        ${envelope.tag}::bytea,
        ${validated.wrappingKeyVersion}::text,
        ${validated.keyVersion}::integer
      )
    `.execute(this.db)
    const row = result.rows[0]
    if (!row) throw new Error('Atomic Unit fingerprint key insert returned no durable record.')
    return fromDatabaseRow(validated.tenantId, row)
  }

  async compareAndSwap(
    expected: EncryptedTenantFingerprintKey,
    replacement: EncryptedTenantFingerprintKey
  ): Promise<boolean> {
    this.encryptedRecord = undefined
    const prior = validateRecord(expected)
    const next = validateRecord(replacement)
    if (prior.tenantId !== next.tenantId || prior.keyVersion !== next.keyVersion) {
      throw new Error('Atomic Unit fingerprint key rewrap changed immutable key identity.')
    }
    const priorEnvelope = decodeEncryptedFingerprintKeyEnvelope(prior.ciphertext)
    const nextEnvelope = decodeEncryptedFingerprintKeyEnvelope(next.ciphertext)
    const result = await sql<FingerprintKeyCompareAndSwapRow>`
      SELECT public.atomic_unit_compare_and_swap_fingerprint_key_v1(
        ${prior.tenantId}::uuid,
        ${priorEnvelope.encryptedKey}::bytea,
        ${priorEnvelope.nonce}::bytea,
        ${priorEnvelope.tag}::bytea,
        ${prior.wrappingKeyVersion}::text,
        ${prior.keyVersion}::integer,
        ${nextEnvelope.encryptedKey}::bytea,
        ${nextEnvelope.nonce}::bytea,
        ${nextEnvelope.tag}::bytea,
        ${next.wrappingKeyVersion}::text
      ) AS updated
    `.execute(this.db)
    return result.rows[0]?.updated === true
  }
}

export function encodeEncryptedFingerprintKeyEnvelope(
  envelope: EncryptedFingerprintKeyEnvelope
): string {
  const encryptedKey = requiredBuffer(envelope.encryptedKey, 'ciphertext', 1, MAX_CIPHERTEXT_BYTES)
  const nonce = requiredBuffer(envelope.nonce, 'nonce', NONCE_BYTES, NONCE_BYTES)
  const tag = requiredBuffer(envelope.tag, 'authentication tag', TAG_BYTES, TAG_BYTES)
  return [
    ENVELOPE_PREFIX,
    encryptedKey.toString('base64url'),
    nonce.toString('base64url'),
    tag.toString('base64url'),
  ].join('.')
}

export function decodeEncryptedFingerprintKeyEnvelope(
  value: string
): EncryptedFingerprintKeyEnvelope {
  const parts = value.split('.')
  const prefixParts = ENVELOPE_PREFIX.split('.')
  if (
    parts.length !== prefixParts.length + 3 ||
    parts.slice(0, prefixParts.length).join('.') !== ENVELOPE_PREFIX
  ) {
    throw new Error('Atomic Unit fingerprint key envelope format is invalid.')
  }
  const encryptedKey = decodeCanonicalBase64Url(parts[prefixParts.length], 'ciphertext')
  const nonce = decodeCanonicalBase64Url(parts[prefixParts.length + 1], 'nonce')
  const tag = decodeCanonicalBase64Url(parts[prefixParts.length + 2], 'authentication tag')
  return {
    encryptedKey: requiredBuffer(encryptedKey, 'ciphertext', 1, MAX_CIPHERTEXT_BYTES),
    nonce: requiredBuffer(nonce, 'nonce', NONCE_BYTES, NONCE_BYTES),
    tag: requiredBuffer(tag, 'authentication tag', TAG_BYTES, TAG_BYTES),
  }
}

function fromDatabaseRow(
  tenantId: string,
  row: FingerprintKeyDatabaseRow
): EncryptedTenantFingerprintKey {
  return validateRecord({
    tenantId,
    keyVersion: Number(row.fingerprint_key_version),
    wrappingKeyVersion: row.wrap_key_version,
    ciphertext: encodeEncryptedFingerprintKeyEnvelope({
      encryptedKey: row.encrypted_key,
      nonce: row.wrap_nonce,
      tag: row.wrap_tag,
    }),
  })
}

function validateRecord(record: EncryptedTenantFingerprintKey): EncryptedTenantFingerprintKey {
  const tenantId = requiredTenantId(record.tenantId)
  const wrappingKeyVersion = requiredVersion(record.wrappingKeyVersion)
  if (!Number.isInteger(record.keyVersion) || record.keyVersion <= 0) {
    throw new Error('Atomic Unit fingerprint key version is invalid.')
  }
  decodeEncryptedFingerprintKeyEnvelope(record.ciphertext)
  return { ...record, tenantId, wrappingKeyVersion }
}

function requiredTenantId(value: string): string {
  const normalized = value.toLowerCase()
  if (!UUID_PATTERN.test(normalized))
    throw new Error('Atomic Unit fingerprint tenant id is invalid.')
  return normalized
}

function requiredVersion(value: string): string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 128 ||
    value.trim() !== value
  ) {
    throw new Error('Atomic Unit fingerprint wrapping key version is invalid.')
  }
  return value.normalize('NFC')
}

function requiredBuffer(value: Buffer, field: string, minimum: number, maximum: number): Buffer {
  if (!Buffer.isBuffer(value) || value.length < minimum || value.length > maximum) {
    throw new Error(`Atomic Unit fingerprint ${field} is invalid.`)
  }
  return value
}

function decodeCanonicalBase64Url(value: string, field: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error(`Atomic Unit fingerprint ${field} encoding is invalid.`)
  }
  const decoded = Buffer.from(value, 'base64url')
  if (decoded.toString('base64url') !== value) {
    throw new Error(`Atomic Unit fingerprint ${field} encoding is not canonical.`)
  }
  return decoded
}

function aad(wrappingKeyVersion: string): Buffer {
  return Buffer.concat([AAD_PREFIX, Buffer.from(wrappingKeyVersion, 'utf8')])
}
