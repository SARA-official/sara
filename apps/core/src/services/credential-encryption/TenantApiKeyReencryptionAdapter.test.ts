import { describe, expect, it, vi } from 'vitest'

import type { EncryptedData } from '../../lib/encryption'
import type { VersionedKeyRing } from '../../security/VersionedKeyRing'
import {
  TenantApiKeyReencryptionAdapter,
  type TenantApiKeyCiphertextReplacement,
  type TenantApiKeyCiphertextRow,
  type TenantApiKeyReencryptionRepository,
} from './TenantApiKeyReencryptionAdapter'

const tenantId = '10000000-0000-4000-8000-000000000001'
const rowId = '20000000-0000-4000-8000-000000000001'

function ring(): VersionedKeyRing {
  return {
    domain: 'api-key',
    activeVersion: 'api-v2',
    legacyVersion: 'api-v1',
    source: 'file',
    activeKey: () => 'b'.repeat(64),
    legacyKey: () => 'a'.repeat(64),
    keyForVersion: (version) => {
      if (version === 'api-v1') return 'a'.repeat(64)
      if (version === 'api-v2') return 'b'.repeat(64)
      throw new Error('missing version')
    },
  }
}

function sourceRow(input: Partial<TenantApiKeyCiphertextRow> = {}): TenantApiKeyCiphertextRow {
  return {
    id: rowId,
    tenantId,
    encrypted: 'old-ciphertext',
    iv: 'old-iv',
    salt: 'old-salt',
    tag: 'old-tag',
    keyVersion: 'api-v1',
    isActive: true,
    ...input,
  }
}

function replacement(): EncryptedData {
  return {
    encrypted: 'new-ciphertext',
    iv: 'new-iv',
    salt: 'new-salt',
    tag: 'new-tag',
    keyVersion: 'api-v2',
  }
}

function repository(
  input: {
    rows?: TenantApiKeyCiphertextRow[]
    compareAndSwap?: (replacement: TenantApiKeyCiphertextReplacement) => boolean
  } = {}
): TenantApiKeyReencryptionRepository {
  const rows = input.rows ?? [sourceRow()]
  return {
    discover: vi.fn(async ({ tenantId: targetTenant, afterId, limit }) => {
      const candidates = rows
        .filter((row) => !targetTenant || row.tenantId === targetTenant)
        .filter((row) => !afterId || row.id > afterId)
        .slice(0, limit)
      return {
        records: candidates.map((row) => ({
          id: row.id,
          tenantId: row.tenantId,
          sourceVersion: row.keyVersion,
        })),
        nextCursor:
          candidates.length === limit ? { after_id: candidates[candidates.length - 1].id } : null,
      }
    }),
    load: vi.fn(async (id, targetTenant) => {
      const found = rows.find(
        (row) => row.id === id && (!targetTenant || row.tenantId === targetTenant)
      )
      return found ? { ...found } : null
    }),
    compareAndSwap: vi.fn(async ({ source, replacement: next }) => {
      const accepted = input.compareAndSwap?.(next) ?? true
      if (accepted) {
        const row = rows.find((candidate) => candidate.id === source.id)
        if (row) Object.assign(row, next)
      }
      return accepted
    }),
  }
}

function adapter(input: {
  repository: TenantApiKeyReencryptionRepository
  decrypt?: () => string
  encrypt?: () => EncryptedData
}): TenantApiKeyReencryptionAdapter {
  return new TenantApiKeyReencryptionAdapter({
    sourceKeyVersion: 'api-v1',
    targetKeyVersion: 'api-v2',
    repository: input.repository,
    keyRing: ring(),
    decrypt: input.decrypt ?? (() => 'plaintext-sentinel'),
    encrypt: input.encrypt ?? replacement,
  })
}

describe('TenantApiKeyReencryptionAdapter', () => {
  it('passes tenant scope, exact source version, legacy designation, and bounded cursor to discovery', async () => {
    const repo = repository()
    const instance = adapter({ repository: repo })
    const page = await instance.discoverPage({
      tenantId,
      cursor: {},
      limit: 100,
    })

    expect(repo.discover).toHaveBeenCalledWith({
      tenantId,
      afterId: null,
      sourceKeyVersion: 'api-v1',
      legacyKeyVersion: 'api-v1',
      limit: 100,
    })
    expect(page.records).toEqual([{ id: rowId, tenantId, sourceVersion: 'api-v1' }])
    expect(() =>
      instance.discoverPage({ tenantId, cursor: { after_id: 'not-a-uuid' }, limit: 10 })
    ).toThrow('cursor is invalid')
  })

  it('decrypts the exact source and atomically swaps all ciphertext components', async () => {
    const repo = repository()
    const decrypt = vi.fn(() => 'plaintext-sentinel')
    const encrypt = vi.fn(() => replacement())
    const instance = adapter({ repository: repo, decrypt, encrypt })

    await expect(
      instance.reencrypt({ id: rowId, tenantId, sourceVersion: 'api-v1' })
    ).resolves.toBe('migrated')
    expect(decrypt).toHaveBeenCalledWith(
      'old-ciphertext',
      'old-iv',
      'old-salt',
      'old-tag',
      'api-v1'
    )
    expect(encrypt).toHaveBeenCalledWith('plaintext-sentinel')
    expect(repo.compareAndSwap).toHaveBeenCalledWith({
      source: expect.objectContaining({ id: rowId, tenantId, keyVersion: 'api-v1' }),
      replacement: replacement(),
    })
  })

  it('classifies inactive and concurrently rotated rows without overwriting them', async () => {
    const inactiveRepository = repository({ rows: [sourceRow({ isActive: false })] })
    await expect(
      adapter({ repository: inactiveRepository }).reencrypt({
        id: rowId,
        tenantId,
        sourceVersion: 'api-v1',
      })
    ).resolves.toBe('inactive_skipped')

    const concurrent = sourceRow()
    const concurrentRepository = repository({
      rows: [concurrent],
      compareAndSwap: () => {
        Object.assign(concurrent, replacement())
        return false
      },
    })
    await expect(
      adapter({ repository: concurrentRepository }).reencrypt({
        id: rowId,
        tenantId,
        sourceVersion: 'api-v1',
      })
    ).resolves.toBe('newly_written')
  })

  it('fails closed on tenant drift, an unexpected source, or a non-target encryptor', async () => {
    const escapedRepository = repository({ rows: [sourceRow({ tenantId: 'other-tenant' })] })
    await expect(
      adapter({ repository: escapedRepository }).reencrypt({
        id: rowId,
        tenantId: null,
        sourceVersion: 'api-v1',
      })
    ).rejects.toThrow('escaped its discovered tenant scope')

    const unexpectedRepository = repository({ rows: [sourceRow({ keyVersion: 'api-v3' })] })
    await expect(
      adapter({ repository: unexpectedRepository }).reencrypt({
        id: rowId,
        tenantId,
        sourceVersion: 'api-v1',
      })
    ).rejects.toThrow('expected source version')

    const repo = repository()
    await expect(
      adapter({
        repository: repo,
        encrypt: () => ({ ...replacement(), keyVersion: 'api-v3' }),
      }).reencrypt({ id: rowId, tenantId, sourceVersion: 'api-v1' })
    ).rejects.toThrow('requested target version')
  })
})
