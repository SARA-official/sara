/**
 * Versioned pgcrypto encryption boundary for general tenant/runtime secrets.
 *
 * New ciphertext is a TEXT-safe envelope containing only format and key-version
 * metadata around the existing pgcrypto base64 payload. Unversioned ciphertext
 * is read with exactly the designated legacy key.
 */

import { Pool, type PoolClient } from 'pg'
import { withGovernedApplicationName } from '../config/database-runtime'
import { getCapturedRootManagedRuntimeIdentity } from '../config/runtimeEnvironment'
import { getGeneralEncryptionKeyRing, type VersionedKeyRing } from '../security/VersionedKeyRing'

const ENVELOPE_PREFIX = 'sara-general:v1:'
const VERSION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

export interface GeneralCiphertextEnvelope {
  keyVersion: string
  payloadBase64: string
}

export function encodeGeneralCiphertextEnvelope(input: GeneralCiphertextEnvelope): string {
  if (!VERSION_PATTERN.test(input.keyVersion)) {
    throw new Error('general ciphertext key version is invalid')
  }
  const payloadBase64 = input.payloadBase64.replace(/\s+/g, '')
  if (!payloadBase64 || !BASE64_PATTERN.test(payloadBase64)) {
    throw new Error('general ciphertext payload is invalid')
  }
  return `${ENVELOPE_PREFIX}${input.keyVersion}:${payloadBase64}`
}

export function parseGeneralCiphertextEnvelope(
  ciphertext: string
): GeneralCiphertextEnvelope | null {
  if (!ciphertext.startsWith(ENVELOPE_PREFIX)) return null
  const remainder = ciphertext.slice(ENVELOPE_PREFIX.length)
  const separator = remainder.indexOf(':')
  if (separator <= 0 || remainder.indexOf(':', separator + 1) !== -1) {
    throw new Error('general ciphertext envelope is invalid')
  }
  const keyVersion = remainder.slice(0, separator)
  const payloadBase64 = remainder.slice(separator + 1)
  if (!VERSION_PATTERN.test(keyVersion) || !BASE64_PATTERN.test(payloadBase64)) {
    throw new Error('general ciphertext envelope is invalid')
  }
  return { keyVersion, payloadBase64 }
}

interface EncryptionServiceOptions {
  pool?: Pool
  keyRing?: VersionedKeyRing
}

export class EncryptionService {
  private readonly pool: Pool
  private readonly providedKeyRing?: VersionedKeyRing

  constructor(options: EncryptionServiceOptions = {}) {
    const connectionString = process.env.DATABASE_URL
    this.pool =
      options.pool ??
      (connectionString
        ? new Pool({ connectionString: withGovernedApplicationName(connectionString, 'encryption'), max: 5 })
        : new Pool({
            host: process.env.DB_HOST || 'localhost',
            port: parseInt(process.env.DB_PORT || '5432'),
            database: process.env.DB_NAME || 'sara',
            user: process.env.DB_USER || 'postgres',
            password: process.env.DB_PASSWORD,
            application_name: `${getCapturedRootManagedRuntimeIdentity().processName?.trim() || 'sara-core-unmanaged'}:encryption`,
            max: 5,
          }))
    this.providedKeyRing = options.keyRing

    this.pool.on('error', () => {
      console.error('[EncryptionService] Idle Postgres client error')
    })
  }

  private keyRing(): VersionedKeyRing {
    return this.providedKeyRing ?? getGeneralEncryptionKeyRing()
  }

  activeKeyVersion(): string {
    return this.keyRing().activeVersion
  }

  legacyKeyVersion(): string | null {
    return this.keyRing().legacyVersion
  }

  /** Encrypt with the active write key. */
  async encrypt(data: string): Promise<string> {
    const keyRing = this.keyRing()
    const client = await this.pool.connect()
    try {
      const payloadBase64 = await this.encryptBase64(client, data, keyRing.activeKey())
      // Compatibility rollout: every shared-database reader must understand
      // the versioned envelope before any writer can persist one. The explicit
      // legacy env bridge therefore preserves the historical payload format.
      // File-backed key rings are the cutover boundary that enables versioned
      // writes with an exact active key version.
      if (keyRing.source === 'legacy-env-bridge') return payloadBase64
      return encodeGeneralCiphertextEnvelope({
        keyVersion: keyRing.activeVersion,
        payloadBase64,
      })
    } catch {
      throw new Error('Failed to encrypt data')
    } finally {
      client.release()
    }
  }

  /**
   * Decrypt a versioned envelope with its exact key. Legacy unversioned rows use
   * the designated legacy key only; no key probing is allowed.
   */
  async decrypt(encryptedData: string): Promise<string> {
    const keyRing = this.keyRing()
    const envelope = parseGeneralCiphertextEnvelope(encryptedData)
    const key = envelope ? keyRing.keyForVersion(envelope.keyVersion) : keyRing.legacyKey()
    const payload = envelope?.payloadBase64 ?? encryptedData
    const client = await this.pool.connect()
    try {
      if (envelope) {
        return await this.decryptBase64(client, payload, key)
      }
      return await this.decryptLegacyCompatible(client, payload, key)
    } catch {
      throw new Error('Failed to decrypt data')
    } finally {
      client.release()
    }
  }

  private async encryptBase64(client: PoolClient, data: string, key: string): Promise<string> {
    const result = await client.query<{ encrypted: string }>(
      "SELECT encode(extensions.pgp_sym_encrypt($1, $2), 'base64') as encrypted",
      [data, key]
    )
    return result.rows[0].encrypted
  }

  private async decryptLegacyCompatible(
    client: PoolClient,
    encryptedData: string,
    key: string
  ): Promise<string> {
    try {
      return await this.decryptBase64(client, encryptedData, key)
    } catch {
      const legacyResult = await client.query<{ decrypted: string }>(
        'SELECT extensions.pgp_sym_decrypt($1::bytea, $2) as decrypted',
        [encryptedData, key]
      )
      return legacyResult.rows[0].decrypted
    }
  }

  private async decryptBase64(
    client: PoolClient,
    encryptedData: string,
    key: string
  ): Promise<string> {
    const result = await client.query<{ decrypted: string }>(
      "SELECT extensions.pgp_sym_decrypt(decode($1, 'base64'), $2) as decrypted",
      [encryptedData, key]
    )
    return result.rows[0].decrypted
  }

  isConfigured(): boolean {
    try {
      this.keyRing()
      return true
    } catch {
      return false
    }
  }

  async test(): Promise<boolean> {
    try {
      const testData = 'test-message-' + Date.now()
      const encrypted = await this.encrypt(testData)
      return (await this.decrypt(encrypted)) === testData
    } catch {
      return false
    }
  }

  async initialize(): Promise<void> {
    const client = await this.pool.connect()
    try {
      await client.query('CREATE EXTENSION IF NOT EXISTS pgcrypto')
    } catch {
      throw new Error('Failed to initialize pgcrypto extension')
    } finally {
      client.release()
    }
  }

  async close(): Promise<void> {
    await this.pool.end()
  }
}

export const encryptionService = new EncryptionService()
