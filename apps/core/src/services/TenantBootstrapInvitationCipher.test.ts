import { createCipheriv, createDecipheriv, createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import type { VersionedKeyRing } from '../security/VersionedKeyRing'
import { EncryptionService } from './EncryptionService'
import {
  assertTenantBootstrapInvitationCipherReady,
  decryptTenantBootstrapInvitationToken,
  encryptTenantBootstrapInvitationToken,
} from './TenantBootstrapInvitationCipher'

function ring(legacy = true, legacyKey = 'legacy-general-key-material'): VersionedKeyRing {
  return {
    domain: 'general',
    activeVersion: 'general-v2',
    legacyVersion: legacy ? 'general-v1' : null,
    source: 'file',
    activeKey: () => 'active-general-key-material',
    legacyKey: () => {
      if (!legacy) throw new Error('general legacy encryption key is not configured')
      return legacyKey
    },
    keyForVersion: (version) => {
      if (version === 'general-v2') return 'active-general-key-material'
      if (legacy && version === 'general-v1') return legacyKey
      throw new Error('general encryption key version is not configured')
    },
  }
}

function bridgeRing(): VersionedKeyRing {
  return {
    domain: 'general',
    activeVersion: 'legacy-env-v1',
    legacyVersion: 'legacy-env-v1',
    source: 'legacy-env-bridge',
    activeKey: () => 'legacy-general-key-material',
    legacyKey: () => 'legacy-general-key-material',
    keyForVersion: (version) => {
      if (version === 'legacy-env-v1') return 'legacy-general-key-material'
      throw new Error('general encryption key version is not configured')
    },
  }
}

function legacyInvitation(token: string, keyMaterial = 'legacy-general-key-material'): string {
  const iv = Buffer.alloc(12, 7)
  const key = createHash('sha256').update(`tenant-bootstrap:${keyMaterial}`).digest()
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), encrypted]).toString('base64url')
}

function historicalInvitationReader(packed: string): string {
  const value = Buffer.from(packed, 'base64url')
  const key = createHash('sha256').update('tenant-bootstrap:legacy-general-key-material').digest()
  const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(1, 13))
  decipher.setAuthTag(value.subarray(13, 29))
  return Buffer.concat([decipher.update(value.subarray(29)), decipher.final()]).toString('utf8')
}

function authority(activeVersion = 'general-v2', legacyVersion: string | null = 'general-v1') {
  return {
    activeKeyVersion: () => activeVersion,
    legacyKeyVersion: () => legacyVersion,
  }
}

function fakePgcryptoPool() {
  const client = {
    query: vi.fn(async (query: string, values: string[]) => {
      if (query.includes('pgp_sym_encrypt')) {
        return {
          rows: [
            { encrypted: Buffer.from(`${values[1]}\0${values[0]}`, 'utf8').toString('base64') },
          ],
        }
      }
      if (query.includes("decode($1, 'base64')")) {
        const [embeddedKey, plaintext] = Buffer.from(values[0], 'base64')
          .toString('utf8')
          .split('\0')
        if (embeddedKey !== values[1]) throw new Error('wrong designated key')
        return { rows: [{ decrypted: plaintext }] }
      }
      throw new Error('unexpected pgcrypto query')
    }),
    release: vi.fn(),
  }
  return {
    connect: vi.fn(async () => client),
    on: vi.fn(),
    end: vi.fn(),
  }
}

describe('tenant bootstrap invitation encryption bridge', () => {
  it('writes and reads the new versioned general-domain envelope', async () => {
    const cipher = {
      ...authority(),
      encrypt: async (value: string) =>
        `sara-general:v1:general-v2:${Buffer.from(value).toString('base64')}`,
      decrypt: async (value: string) =>
        Buffer.from(value.split(':').at(-1)!, 'base64').toString('utf8'),
    }
    const packed = await encryptTenantBootstrapInvitationToken('invitation-token', cipher, ring())
    expect(packed).toMatch(/^sara-general:v1:general-v2:/)
    await expect(decryptTenantBootstrapInvitationToken(packed, cipher, ring())).resolves.toBe(
      'invitation-token'
    )
  })

  it('preserves the historical invitation format while the legacy bridge is active', async () => {
    const cipher = {
      ...authority('legacy-env-v1', 'legacy-env-v1'),
      encrypt: vi.fn(async () => {
        throw new Error('generic encryption must not be used by the bridge writer')
      }),
      decrypt: vi.fn(async () => {
        throw new Error('generic decryption must not be used for the historical payload')
      }),
    }
    const packed = await encryptTenantBootstrapInvitationToken(
      'bridge-invitation-token',
      cipher,
      bridgeRing()
    )

    expect(packed).not.toMatch(/^sara-general:/)
    expect(historicalInvitationReader(packed)).toBe('bridge-invitation-token')
    await expect(decryptTenantBootstrapInvitationToken(packed, cipher, bridgeRing())).resolves.toBe(
      'bridge-invitation-token'
    )
    expect(cipher.encrypt).not.toHaveBeenCalled()
    expect(cipher.decrypt).not.toHaveBeenCalled()
  })

  it('reads the unversioned pgcrypto format emitted by the first bridge release', async () => {
    const packed = Buffer.from('pgcrypto-regression-payload', 'utf8').toString('base64')
    const cipher = {
      ...authority('legacy-env-v1', 'legacy-env-v1'),
      encrypt: async () => '',
      decrypt: vi.fn(async (value: string) => {
        if (value !== packed) throw new Error('unexpected ciphertext')
        return 'regression-invitation-token'
      }),
    }

    await expect(decryptTenantBootstrapInvitationToken(packed, cipher, bridgeRing())).resolves.toBe(
      'regression-invitation-token'
    )
    expect(cipher.decrypt).toHaveBeenCalledWith(packed)
  })

  it('reads the bespoke legacy envelope with only the designated legacy key', async () => {
    const cipher = { ...authority(), encrypt: async () => '', decrypt: async () => '' }
    await expect(
      decryptTenantBootstrapInvitationToken(legacyInvitation('legacy-token'), cipher, ring())
    ).resolves.toBe('legacy-token')
  })

  it('fails closed on a legacy envelope after legacy-key retirement', async () => {
    const cipher = {
      ...authority('general-v2', null),
      encrypt: async () => '',
      decrypt: async () => '',
    }
    await expect(
      decryptTenantBootstrapInvitationToken(legacyInvitation('legacy-token'), cipher, ring(false))
    ).rejects.toMatchObject({ code: 'INVITATION_DECRYPT_FAILED' })
  })

  it('fails closed on wrong legacy and unknown version material', async () => {
    const cipher = {
      ...authority(),
      encrypt: async () => '',
      decrypt: vi.fn(async () => {
        throw new Error('general encryption key version is not configured')
      }),
    }
    await expect(
      decryptTenantBootstrapInvitationToken(
        legacyInvitation('legacy-token'),
        cipher,
        ring(true, 'wrong-legacy-key-material')
      )
    ).rejects.toMatchObject({ code: 'INVITATION_DECRYPT_FAILED' })
    await expect(
      decryptTenantBootstrapInvitationToken(
        `sara-general:v1:unknown-v9:${Buffer.from('payload').toString('base64')}`,
        cipher,
        ring()
      )
    ).rejects.toMatchObject({ code: 'INVITATION_DECRYPT_FAILED' })
  })

  it('fails the readiness assertion when compatible cipher material is unavailable', async () => {
    const cipher = {
      ...authority(),
      encrypt: vi.fn(async () => {
        throw new Error('missing encryption material')
      }),
      decrypt: vi.fn(async () => ''),
    }

    await expect(assertTenantBootstrapInvitationCipherReady(cipher, ring())).rejects.toMatchObject({
      code: 'BOOTSTRAP_CRYPTO_UNAVAILABLE',
      statusCode: 503,
    })
    expect(cipher.decrypt).not.toHaveBeenCalled()

    const missingBridgeKey = {
      ...bridgeRing(),
      activeKey: () => {
        throw new Error('missing active key')
      },
      legacyKey: () => {
        throw new Error('missing legacy key')
      },
    }
    await expect(
      assertTenantBootstrapInvitationCipherReady(cipher, missingBridgeKey)
    ).rejects.toMatchObject({
      code: 'BOOTSTRAP_CRYPTO_UNAVAILABLE',
      statusCode: 503,
    })
  })

  it('rejects unversioned and wrong-version writes from a file-backed cipher', async () => {
    const unversioned = {
      ...authority(),
      encrypt: vi.fn(async () => Buffer.from('payload').toString('base64')),
      decrypt: vi.fn(async () => 'invitation-token'),
    }
    await expect(
      encryptTenantBootstrapInvitationToken('invitation-token', unversioned, ring())
    ).rejects.toThrow('active versioned envelope')
    await expect(
      assertTenantBootstrapInvitationCipherReady(unversioned, ring())
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_CRYPTO_UNAVAILABLE' })

    const wrongVersion = {
      ...authority(),
      encrypt: vi.fn(
        async () => `sara-general:v1:general-v1:${Buffer.from('payload').toString('base64')}`
      ),
      decrypt: vi.fn(async () => 'invitation-token'),
    }
    await expect(
      encryptTenantBootstrapInvitationToken('invitation-token', wrongVersion, ring())
    ).rejects.toThrow('active versioned envelope')
  })

  it('uses the real pgcrypto cipher boundary and only its designated legacy key', async () => {
    const keyRing = ring()
    const cipher = new EncryptionService({ pool: fakePgcryptoPool() as any, keyRing })
    const packed = await encryptTenantBootstrapInvitationToken('pgcrypto-token', cipher, keyRing)

    expect(packed).toMatch(/^sara-general:v1:general-v2:/)
    await expect(decryptTenantBootstrapInvitationToken(packed, cipher, keyRing)).resolves.toBe(
      'pgcrypto-token'
    )

    const legacyPayload = Buffer.from(
      'legacy-general-key-material\0legacy-pgcrypto-token',
      'utf8'
    ).toString('base64')
    await expect(
      decryptTenantBootstrapInvitationToken(legacyPayload, cipher, keyRing)
    ).resolves.toBe('legacy-pgcrypto-token')

    const activeKeyPayload = Buffer.from(
      'active-general-key-material\0must-not-fallback',
      'utf8'
    ).toString('base64')
    await expect(
      decryptTenantBootstrapInvitationToken(activeKeyPayload, cipher, keyRing)
    ).rejects.toMatchObject({ code: 'INVITATION_DECRYPT_FAILED' })
  })

  it('rejects a generic cipher whose key-version authority differs from the supplied ring', async () => {
    const mismatched = {
      ...authority('other-v2', 'general-v1'),
      encrypt: vi.fn(
        async () => `sara-general:v1:general-v2:${Buffer.from('payload').toString('base64')}`
      ),
      decrypt: vi.fn(async () => 'invitation-token'),
    }

    await expect(
      encryptTenantBootstrapInvitationToken('invitation-token', mismatched, ring())
    ).rejects.toThrow('designated key ring')
    await expect(
      decryptTenantBootstrapInvitationToken(
        `sara-general:v1:general-v2:${Buffer.from('payload').toString('base64')}`,
        mismatched,
        ring()
      )
    ).rejects.toMatchObject({ code: 'INVITATION_DECRYPT_FAILED' })
  })
})
