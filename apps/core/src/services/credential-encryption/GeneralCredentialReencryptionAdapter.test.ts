import { createCipheriv, createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import type { VersionedKeyRing } from '../../security/VersionedKeyRing'
import {
  GeneralCredentialReencryptionAdapter,
  type GeneralCredentialCiphertextRow,
  type GeneralCredentialReencryptionRepository,
  type GeneralCredentialStoreKey,
} from './GeneralCredentialReencryptionAdapter'

const tenantId = '10000000-0000-4000-8000-000000000001'
const rowId = '20000000-0000-4000-8000-000000000001'

function envelope(version: string, value: string): string {
  return `sara-general:v1:${version}:${Buffer.from(value).toString('base64')}`
}

function legacyInvitation(value: string): string {
  const iv = Buffer.alloc(12, 9)
  const key = createHash('sha256').update('tenant-bootstrap:legacy-key').digest()
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), ciphertext]).toString(
    'base64url'
  )
}

function ring(): VersionedKeyRing {
  return {
    domain: 'general',
    activeVersion: 'general-v2',
    legacyVersion: 'general-v1',
    source: 'file',
    activeKey: () => 'active-key',
    legacyKey: () => 'legacy-key',
    keyForVersion: (version) => {
      if (version === 'general-v1') return 'legacy-key'
      if (version === 'general-v2') return 'active-key'
      throw new Error('missing version')
    },
  }
}

function cipherAuthority(
  activeVersion = 'general-v2',
  legacyVersion: string | null = 'general-v1'
) {
  return {
    activeKeyVersion: () => activeVersion,
    legacyKeyVersion: () => legacyVersion,
  }
}

function row(input: Partial<GeneralCredentialCiphertextRow> = {}): GeneralCredentialCiphertextRow {
  return {
    id: rowId,
    tenantId,
    ciphertext: envelope('general-v1', 'old'),
    isActive: true,
    ...input,
  }
}

function repository(
  rows: GeneralCredentialCiphertextRow[]
): GeneralCredentialReencryptionRepository {
  return {
    discover: vi.fn(async ({ limit }) => ({
      rows: rows.slice(0, limit).map((candidate) => ({ ...candidate })),
      nextCursor:
        rows.length >= limit ? { after_id: rows[Math.min(limit, rows.length) - 1].id } : null,
    })),
    load: vi.fn(async ({ id, tenantId: targetTenant }) => {
      const found = rows.find(
        (candidate) => candidate.id === id && candidate.tenantId === targetTenant
      )
      return found ? { ...found } : null
    }),
    compareAndSwap: vi.fn(async ({ source, replacement }) => {
      const found = rows.find(
        (candidate) => candidate.id === source.id && candidate.ciphertext === source.ciphertext
      )
      if (!found) return false
      found.ciphertext = replacement
      return true
    }),
  }
}

function adapter(input: {
  storeKey?: GeneralCredentialStoreKey
  rows: GeneralCredentialCiphertextRow[]
}) {
  const cipher = {
    ...cipherAuthority(),
    decrypt: vi.fn(async (ciphertext: string) =>
      Buffer.from(ciphertext.split(':').at(-1)!, 'base64').toString('utf8')
    ),
    encrypt: vi.fn(async (plaintext: string) => envelope('general-v2', plaintext)),
  }
  return {
    cipher,
    repository: repository(input.rows),
    instance: new GeneralCredentialReencryptionAdapter({
      storeKey: input.storeKey ?? 'integration_secret.payload',
      sourceKeyVersion: 'general-v1',
      targetKeyVersion: 'general-v2',
      repository: repository(input.rows),
      keyRing: ring(),
      cipher,
    }),
  }
}

describe('GeneralCredentialReencryptionAdapter', () => {
  it('keeps ciphertext out of discovery references and skips already-target rows', async () => {
    const rows = [
      row(),
      row({
        id: '20000000-0000-4000-8000-000000000002',
        ciphertext: envelope('general-v2', 'new'),
      }),
    ]
    const { instance } = adapter({ rows })
    const page = await instance.discoverPage({ tenantId, cursor: {}, limit: 10 })
    expect(page.records).toEqual([{ id: rowId, tenantId, sourceVersion: 'general-v1' }])
    expect(JSON.stringify(page.records)).not.toContain('old')
  })

  it('re-encrypts an active source row with ciphertext compare-and-swap', async () => {
    const rows = [row()]
    const repo = repository(rows)
    const cipher = {
      ...cipherAuthority(),
      decrypt: vi.fn(async () => 'plaintext-sentinel'),
      encrypt: vi.fn(async () => envelope('general-v2', 'plaintext-sentinel')),
    }
    const instance = new GeneralCredentialReencryptionAdapter({
      storeKey: 'integration_oauth_client_config.client_secret',
      sourceKeyVersion: 'general-v1',
      targetKeyVersion: 'general-v2',
      repository: repo,
      keyRing: ring(),
      cipher,
    })
    await expect(
      instance.reencrypt({ id: rowId, tenantId, sourceVersion: 'general-v1' })
    ).resolves.toBe('migrated')
    expect(cipher.decrypt).toHaveBeenCalledWith(envelope('general-v1', 'old'))
    expect(repo.compareAndSwap).toHaveBeenCalledWith(
      expect.objectContaining({
        storeKey: 'integration_oauth_client_config.client_secret',
        source: expect.objectContaining({ id: rowId, tenantId }),
      })
    )
  })

  it('classifies inactive and concurrent target writes without overwriting', async () => {
    const inactive = adapter({ rows: [row({ isActive: false })] }).instance
    await expect(
      inactive.reencrypt({ id: rowId, tenantId, sourceVersion: 'general-v1' })
    ).resolves.toBe('inactive_skipped')

    const rows = [row()]
    const repo = repository(rows)
    repo.compareAndSwap = vi.fn(async () => {
      rows[0].ciphertext = envelope('general-v2', 'concurrent')
      return false
    })
    const concurrent = new GeneralCredentialReencryptionAdapter({
      storeKey: 'integration_telegram_tenant_credential.payload',
      sourceKeyVersion: 'general-v1',
      targetKeyVersion: 'general-v2',
      repository: repo,
      keyRing: ring(),
      cipher: {
        ...cipherAuthority(),
        decrypt: async () => 'plaintext',
        encrypt: async () => envelope('general-v2', 'plaintext'),
      },
    })
    await expect(
      concurrent.reencrypt({ id: rowId, tenantId, sourceVersion: 'general-v1' })
    ).resolves.toBe('newly_written')
  })

  it('uses the invitation compatibility cipher and quarantinable failure path for malformed rows', async () => {
    const rows = [row({ ciphertext: 'legacy-bootstrap-payload' })]
    const repo = repository(rows)
    const cipher = {
      ...cipherAuthority(),
      decrypt: vi.fn(async () => {
        throw new Error('malformed legacy payload')
      }),
      encrypt: vi.fn(async () => envelope('general-v2', 'invitation-token')),
    }
    const instance = new GeneralCredentialReencryptionAdapter({
      storeKey: 'tenant_bootstrap_operation.invitation_token',
      sourceKeyVersion: 'general-v1',
      targetKeyVersion: 'general-v2',
      repository: repo,
      keyRing: ring(),
      cipher,
    })
    await expect(
      instance.reencrypt({ id: rowId, tenantId, sourceVersion: null })
    ).rejects.toMatchObject({ code: 'INVITATION_DECRYPT_FAILED' })

    rows[0].ciphertext = 'sara-general:v1:broken'
    const page = await instance.discoverPage({ tenantId, cursor: {}, limit: 10 })
    expect(page.records[0]?.sourceVersion).toBe('invalid-envelope')
  })

  it('uses its explicit key ring when rotating a historical invitation', async () => {
    const rows = [row({ ciphertext: legacyInvitation('invitation-token') })]
    const repo = repository(rows)
    const cipher = {
      ...cipherAuthority(),
      decrypt: vi.fn(async () => {
        throw new Error('historical invitation should use the compatibility reader')
      }),
      encrypt: vi.fn(async (plaintext: string) => envelope('general-v2', plaintext)),
    }
    const instance = new GeneralCredentialReencryptionAdapter({
      storeKey: 'tenant_bootstrap_operation.invitation_token',
      sourceKeyVersion: 'general-v1',
      targetKeyVersion: 'general-v2',
      repository: repo,
      keyRing: ring(),
      cipher,
    })

    await expect(instance.reencrypt({ id: rowId, tenantId, sourceVersion: null })).resolves.toBe(
      'migrated'
    )
    expect(cipher.decrypt).not.toHaveBeenCalled()
    expect(cipher.encrypt).toHaveBeenCalledWith('invitation-token')
    expect(rows[0].ciphertext).toBe(envelope('general-v2', 'invitation-token'))
  })

  it('rejects a generic adapter whose cipher authority does not match its explicit key ring', () => {
    expect(
      () =>
        new GeneralCredentialReencryptionAdapter({
          storeKey: 'integration_secret.payload',
          sourceKeyVersion: 'general-v1',
          targetKeyVersion: 'general-v2',
          repository: repository([row()]),
          keyRing: ring(),
          cipher: {
            ...cipherAuthority('other-v2', 'general-v1'),
            decrypt: async () => 'plaintext',
            encrypt: async () => envelope('general-v2', 'plaintext'),
          },
        })
    ).toThrow('designated key ring')
  })
})
