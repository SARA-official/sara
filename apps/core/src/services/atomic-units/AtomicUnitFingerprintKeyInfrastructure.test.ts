import { describe, expect, it } from 'vitest'

import {
  Aes256GcmFingerprintKeyEncryptionBoundary,
  decodeEncryptedFingerprintKeyEnvelope,
  encodeEncryptedFingerprintKeyEnvelope,
  type FingerprintWrappingKeyResolver,
} from './AtomicUnitFingerprintKeyInfrastructure'

class TestKeyring implements FingerprintWrappingKeyResolver {
  constructor(private readonly keys: Readonly<Record<string, Buffer>>) {}

  resolve(version: string): Buffer {
    const key = this.keys[version]
    if (!key) throw new Error(`Unknown test key: ${version}`)
    return Buffer.from(key)
  }
}

const key = Buffer.from('11'.repeat(32), 'hex')
const nonce = Buffer.from('22'.repeat(12), 'hex')
const plaintext = JSON.stringify({
  format: 'sara.atomic-unit-fingerprint-key.v1',
  tenant_id: '11111111-1111-4111-8111-111111111111',
  key_version: 1,
  key_base64: Buffer.from('33'.repeat(32), 'hex').toString('base64'),
})

describe('Atomic Unit fingerprint key infrastructure', () => {
  it('wraps and unwraps a tenant key with version-bound AES-256-GCM', async () => {
    const boundary = new Aes256GcmFingerprintKeyEncryptionBoundary(
      new TestKeyring({ 'kek-v1': key }),
      () => Buffer.from(nonce)
    )

    const ciphertext = await boundary.encrypt(plaintext, 'kek-v1')
    const envelope = decodeEncryptedFingerprintKeyEnvelope(ciphertext)

    expect(envelope.nonce).toEqual(nonce)
    expect(envelope.tag).toHaveLength(16)
    expect(envelope.encryptedKey).not.toEqual(Buffer.from(plaintext))
    await expect(boundary.decrypt(ciphertext, 'kek-v1')).resolves.toBe(plaintext)
  })

  it('fails closed for a wrong KEK version or tampered ciphertext', async () => {
    const boundary = new Aes256GcmFingerprintKeyEncryptionBoundary(
      new TestKeyring({ 'kek-v1': key, 'kek-v2': key }),
      () => Buffer.from(nonce)
    )
    const ciphertext = await boundary.encrypt(plaintext, 'kek-v1')
    await expect(boundary.decrypt(ciphertext, 'kek-v2')).rejects.toThrow('decryption failed closed')

    const envelope = decodeEncryptedFingerprintKeyEnvelope(ciphertext)
    const tampered = Buffer.from(envelope.encryptedKey)
    tampered[0] ^= 0xff
    await expect(
      boundary.decrypt(
        encodeEncryptedFingerprintKeyEnvelope({ ...envelope, encryptedKey: tampered }),
        'kek-v1'
      )
    ).rejects.toThrow('decryption failed closed')
  })

  it('rejects malformed, non-canonical, and incorrectly sized envelopes', () => {
    expect(() => decodeEncryptedFingerprintKeyEnvelope('not-an-envelope')).toThrow(
      'format is invalid'
    )
    expect(() =>
      encodeEncryptedFingerprintKeyEnvelope({
        encryptedKey: Buffer.from('ciphertext'),
        nonce: Buffer.alloc(11),
        tag: Buffer.alloc(16),
      })
    ).toThrow('nonce is invalid')
  })
})
