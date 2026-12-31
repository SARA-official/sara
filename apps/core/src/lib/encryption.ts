/**
 * Encryption Library
 *
 * Provides AES-256-GCM encryption for API keys and other sensitive data.
 * Uses Node.js crypto module with authenticated encryption.
 */

import crypto from 'crypto'
import { getApiKeyEncryptionKeyRing } from '../security/VersionedKeyRing'

/**
 * Encryption algorithm
 */
const ALGORITHM = 'aes-256-gcm'

/**
 * IV length (bytes)
 */
const IV_LENGTH = 16

/**
 * Salt length (bytes)
 */
const SALT_LENGTH = 32

/**
 * Encrypted data result
 */
export interface EncryptedData {
  encrypted: string
  iv: string
  salt: string
  tag: string
  keyVersion: string
}

/**
 * Encrypt data using AES-256-GCM
 *
 * @param plaintext - Data to encrypt
 * @returns Encrypted data with IV, salt, and auth tag
 */
export function encryptApiKey(plaintext: string): EncryptedData {
  const keyRing = getApiKeyEncryptionKeyRing()
  const encryptionKey = keyRing.activeKey()

  // Generate random IV and salt
  const iv = crypto.randomBytes(IV_LENGTH)
  const salt = crypto.randomBytes(SALT_LENGTH)

  // Derive key from password and salt using PBKDF2
  const key = crypto.pbkdf2Sync(
    encryptionKey,
    salt,
    100000, // iterations
    32, // key length (bytes)
    'sha256'
  )

  // Create cipher
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv)

  // Encrypt data
  let encrypted = cipher.update(plaintext, 'utf8', 'hex')
  encrypted += cipher.final('hex')

  // Get authentication tag
  const tag = cipher.getAuthTag()

  return {
    encrypted,
    iv: iv.toString('hex'),
    salt: salt.toString('hex'),
    tag: tag.toString('hex'),
    keyVersion: keyRing.activeVersion,
  }
}

/**
 * Decrypt data using AES-256-GCM
 *
 * @param encrypted - Encrypted data
 * @param iv - Initialization vector (hex)
 * @param salt - Salt (hex)
 * @param tag - Authentication tag (hex)
 * @returns Decrypted plaintext
 */
export function decryptApiKey(
  encrypted: string,
  iv: string,
  salt: string,
  tag: string,
  keyVersion?: string | null
): string {
  const keyRing = getApiKeyEncryptionKeyRing()
  const encryptionKey = keyVersion ? keyRing.keyForVersion(keyVersion) : keyRing.legacyKey()

  // Convert hex strings to buffers
  const ivBuffer = Buffer.from(iv, 'hex')
  const saltBuffer = Buffer.from(salt, 'hex')
  const tagBuffer = Buffer.from(tag, 'hex')

  // Derive key from password and salt using PBKDF2
  const key = crypto.pbkdf2Sync(
    encryptionKey,
    saltBuffer,
    100000, // iterations
    32, // key length (bytes)
    'sha256'
  )

  return decryptWithKey(encrypted, ivBuffer, tagBuffer, key)
}

/** Runtime resolution derives cold keys off the event loop; version and GCM checks stay exact. */
export async function decryptApiKeyAsync(
  encrypted: string,
  iv: string,
  salt: string,
  tag: string,
  keyVersion?: string | null
): Promise<string> {
  const keyRing = getApiKeyEncryptionKeyRing()
  const encryptionKey = keyVersion ? keyRing.keyForVersion(keyVersion) : keyRing.legacyKey()
  const key = await new Promise<Buffer>((resolve, reject) => {
    crypto.pbkdf2(encryptionKey, Buffer.from(salt, 'hex'), 100000, 32, 'sha256', (error, derived) => {
      if (error) reject(error)
      else resolve(derived)
    })
  })
  return decryptWithKey(encrypted, Buffer.from(iv, 'hex'), Buffer.from(tag, 'hex'), key)
}

function decryptWithKey(encrypted: string, iv: Buffer, tag: Buffer, key: Buffer): string {
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv)
  decipher.setAuthTag(tag)

  // Decrypt data
  let decrypted = decipher.update(encrypted, 'hex', 'utf8')
  decrypted += decipher.final('utf8')

  return decrypted
}

/**
 * Get last 4 characters of API key for display
 *
 * @param apiKey - API key (plaintext)
 * @returns Last 4 characters
 */
export function getKeyLastFour(apiKey: string): string {
  return apiKey.slice(-4)
}

/**
 * Mask API key for display (show only last 4 digits)
 *
 * @param apiKey - API key (plaintext)
 * @param provider - Provider name (for prefix)
 * @returns Masked key (e.g., sk-•••••••4f3a)
 */
export function maskApiKey(apiKey: string, provider: string = ''): string {
  const lastFour = getKeyLastFour(apiKey)

  // Determine prefix based on provider
  let prefix = ''
  if (provider === 'openai') {
    prefix = 'sk-'
  } else if (provider === 'anthropic') {
    prefix = 'sk-ant-'
  } else if (apiKey.startsWith('sk-')) {
    prefix = 'sk-'
  }

  return `${prefix}•••••••${lastFour}`
}

/**
 * Generate a random encryption key for development/testing
 *
 * WARNING: Never use this in production!
 */
export function generateDevKey(): string {
  return crypto.randomBytes(32).toString('hex')
}
