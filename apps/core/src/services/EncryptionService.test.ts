import { describe, expect, it } from 'vitest'

import type { VersionedKeyRing } from '../security/VersionedKeyRing'
import { EncryptionService, parseGeneralCiphertextEnvelope } from './EncryptionService'

function ring(): VersionedKeyRing {
  const keys: Record<string, string> = {
    'general-v1': 'legacy-general-key',
    'general-v2': 'active-general-key',
  }
  return {
    domain: 'general',
    activeVersion: 'general-v2',
    legacyVersion: 'general-v1',
    source: 'file',
    activeKey: () => keys['general-v2'],
    legacyKey: () => keys['general-v1'],
    keyForVersion: (version) => {
      const key = keys[version]
      if (!key) throw new Error('general encryption key version is not configured')
      return key
    },
  }
}

function legacyBridgeRing(): VersionedKeyRing {
  return {
    domain: 'general',
    activeVersion: 'legacy-env-v1',
    legacyVersion: 'legacy-env-v1',
    source: 'legacy-env-bridge',
    activeKey: () => 'legacy-general-key',
    legacyKey: () => 'legacy-general-key',
    keyForVersion: (version) => {
      if (version === 'legacy-env-v1') return 'legacy-general-key'
      throw new Error('general encryption key version is not configured')
    },
  }
}

function fakePool() {
  let connectCount = 0
  const client = {
    query: async (query: string, values: string[]) => {
      if (query.includes('pgp_sym_encrypt')) {
        return {
          rows: [
            { encrypted: Buffer.from(`${values[1]}\0${values[0]}`, 'utf8').toString('base64') },
          ],
        }
      }
      if (query.includes("decode($1, 'base64')")) {
        const decoded = Buffer.from(values[0], 'base64').toString('utf8')
        const [embeddedKey, plaintext] = decoded.split('\0')
        if (embeddedKey !== values[1]) throw new Error('wrong key')
        return { rows: [{ decrypted: plaintext }] }
      }
      throw new Error('unexpected query')
    },
    release: () => undefined,
  }
  return {
    pool: {
      connect: async () => {
        connectCount += 1
        return client
      },
      on: () => undefined,
      end: async () => undefined,
    },
    connectCount: () => connectCount,
  }
}

describe('EncryptionService versioned envelopes', () => {
  it('writes a versioned envelope and reads its exact active key', async () => {
    const fixture = fakePool()
    const service = new EncryptionService({ pool: fixture.pool as any, keyRing: ring() })
    const ciphertext = await service.encrypt('oauth-secret')
    expect(parseGeneralCiphertextEnvelope(ciphertext)?.keyVersion).toBe('general-v2')
    await expect(service.decrypt(ciphertext)).resolves.toBe('oauth-secret')
  })

  it('preserves the unversioned write format while the legacy bridge is active', async () => {
    const fixture = fakePool()
    const service = new EncryptionService({
      pool: fixture.pool as any,
      keyRing: legacyBridgeRing(),
    })
    const ciphertext = await service.encrypt('shared-reader-compatible-secret')
    expect(parseGeneralCiphertextEnvelope(ciphertext)).toBeNull()
    await expect(service.decrypt(ciphertext)).resolves.toBe('shared-reader-compatible-secret')
  })

  it('reads unversioned ciphertext with only the designated legacy key', async () => {
    const fixture = fakePool()
    const service = new EncryptionService({ pool: fixture.pool as any, keyRing: ring() })
    const legacyPayload = Buffer.from('legacy-general-key\0legacy-secret', 'utf8').toString(
      'base64'
    )
    await expect(service.decrypt(legacyPayload)).resolves.toBe('legacy-secret')
  })

  it('fails closed on an unknown envelope version before opening a DB connection', async () => {
    const fixture = fakePool()
    const service = new EncryptionService({ pool: fixture.pool as any, keyRing: ring() })
    await expect(
      service.decrypt(`sara-general:v1:unknown-v9:${Buffer.from('payload').toString('base64')}`)
    ).rejects.toThrow('version is not configured')
    expect(fixture.connectCount()).toBe(0)
  })

  it('rejects a malformed versioned envelope before opening a DB connection', async () => {
    const fixture = fakePool()
    const service = new EncryptionService({ pool: fixture.pool as any, keyRing: ring() })
    await expect(service.decrypt('sara-general:v1:general-v2:not:an:envelope')).rejects.toThrow(
      'envelope is invalid'
    )
    expect(fixture.connectCount()).toBe(0)
  })
})
