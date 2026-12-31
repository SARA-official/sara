import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearEncryptionKeyRingCachesForTests } from '../security/VersionedKeyRing'
import { decryptApiKey, decryptApiKeyAsync, encryptApiKey } from './encryption'

let directory: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sara-api-key-ring-'))
  const path = join(directory, 'keyring.json')
  writeFileSync(
    path,
    JSON.stringify({
      active: 'api-v2',
      legacy: 'api-v1',
      keys: { 'api-v1': '11'.repeat(32), 'api-v2': '22'.repeat(32) },
    }),
    { mode: 0o600 }
  )
  chmodSync(path, 0o600)
  process.env.API_KEY_ENCRYPTION_KEYRING_FILE = path
  delete process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE
  clearEncryptionKeyRingCachesForTests()
})

afterEach(() => {
  delete process.env.API_KEY_ENCRYPTION_KEYRING_FILE
  clearEncryptionKeyRingCachesForTests()
  rmSync(directory, { recursive: true, force: true })
})

describe('API-key encryption key versions', () => {
  it('decrypts asynchronously with the same exact version and authentication checks', async () => {
    const encrypted = encryptApiKey('provider-secret-value')
    expect(await decryptApiKeyAsync(encrypted.encrypted, encrypted.iv, encrypted.salt,
      encrypted.tag, encrypted.keyVersion)).toBe('provider-secret-value')
    await expect(decryptApiKeyAsync(encrypted.encrypted, encrypted.iv, encrypted.salt,
      encrypted.tag, 'api-v3')).rejects.toThrow('version is not configured')
    await expect(decryptApiKeyAsync(encrypted.encrypted, encrypted.iv, encrypted.salt,
      encrypted.tag, null)).rejects.toThrow()
    const tamperedTag = `${encrypted.tag.startsWith('00') ? '01' : '00'}${encrypted.tag.slice(2)}`
    await expect(decryptApiKeyAsync(encrypted.encrypted, encrypted.iv, encrypted.salt,
      tamperedTag, encrypted.keyVersion)).rejects.toThrow()
  })

  it('writes with the active version and decrypts only that exact version', () => {
    const encrypted = encryptApiKey('provider-secret-value')
    expect(encrypted.keyVersion).toBe('api-v2')
    expect(
      decryptApiKey(
        encrypted.encrypted,
        encrypted.iv,
        encrypted.salt,
        encrypted.tag,
        encrypted.keyVersion
      )
    ).toBe('provider-secret-value')
    expect(() =>
      decryptApiKey(encrypted.encrypted, encrypted.iv, encrypted.salt, encrypted.tag, 'api-v3')
    ).toThrow('version is not configured')
  })

  it('uses only the designated legacy key for unversioned rows', () => {
    const encryptedWithActive = encryptApiKey('provider-secret-value')
    expect(() =>
      decryptApiKey(
        encryptedWithActive.encrypted,
        encryptedWithActive.iv,
        encryptedWithActive.salt,
        encryptedWithActive.tag,
        null
      )
    ).toThrow()
  })

  it('fails closed on an unversioned row after the legacy key is retired', () => {
    const path = process.env.API_KEY_ENCRYPTION_KEYRING_FILE!
    writeFileSync(path, JSON.stringify({ active: 'api-v3', keys: { 'api-v3': '33'.repeat(32) } }), {
      mode: 0o600,
    })
    clearEncryptionKeyRingCachesForTests()
    expect(() => decryptApiKey('00', '00', '00', '00', null)).toThrow(
      'legacy encryption key is not configured'
    )
  })
})
