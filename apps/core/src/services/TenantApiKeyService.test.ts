import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { modelRuntimeCache } from '../ai-runtime/ModelRuntimeCache'
import * as encryption from '../lib/encryption'
import { clearEncryptionKeyRingCachesForTests } from '../security/VersionedKeyRing'
import {
  formatTenantApiKeyResponse,
  InvalidProviderNameError,
  isValidProviderName,
  TenantApiKeyNameConflictError,
  TenantApiKeyService,
  tenantApiKeySemanticRevision,
  type TenantApiKeyRow,
} from './TenantApiKeyService'

describe('tenant API key response redaction', () => {
  it('returns status/fingerprint metadata without encrypted or plaintext key material', () => {
    const row: TenantApiKeyRow = {
      id: 'key-a',
      tenant_id: 'tenant-a',
      provider: 'openai',
      provider_type: 'openai',
      provider_name: 'openai',
      base_url: null,
      key_encrypted: 'encrypted-secret-sentinel',
      key_iv: 'iv-secret-sentinel',
      key_salt: 'salt-secret-sentinel',
      key_tag: 'tag-secret-sentinel',
      key_version: 'api-v2',
      key_last_four: '1234',
      is_active: true,
      last_used_at: null,
      created_at: '2026-07-19T00:00:00.000Z',
      updated_at: '2026-07-19T00:00:00.000Z',
    }

    const response = formatTenantApiKeyResponse(row)
    expect(response).toMatchObject({ scope: 'tenant', key_last_four: '1234', is_active: true })
    expect(JSON.stringify(response)).not.toMatch(
      /encrypted-secret|iv-secret|salt-secret|tag-secret/
    )
    expect(response).not.toHaveProperty('key_encrypted')
    expect(response).not.toHaveProperty('api_key')
  })
})

/**
 * Minimal in-memory stand-in for the Kysely calls the service makes against
 * tenant_api_keys, including the (tenant_id, provider_name) unique constraint
 * that turned an "add a key" into an overwrite.
 */
function createFakeDb(seed: TenantApiKeyRow[] = []) {
  const rows: TenantApiKeyRow[] = [...seed]
  let sequence = 0

  const matches = (row: any, filters: Array<[string, string, unknown]>) =>
    filters.every(([column, op, value]) =>
      op === 'in' ? (value as unknown[]).includes(row[column]) : row[column] === value
    )

  return {
    rows,
    selectFrom() {
      const filters: Array<[string, string, unknown]> = []
      const builder: any = {
        selectAll: () => builder,
        where: (column: string, op: string, value: unknown) => {
          filters.push([column, op, value])
          return builder
        },
        orderBy: () => builder,
        executeTakeFirst: async () => rows.find((row) => matches(row, filters)),
        execute: async () => rows.filter((row) => matches(row, filters)),
      }
      return builder
    },
    insertInto() {
      let pending: any = null
      let conflictUpdate: Record<string, unknown> | null = null
      const builder: any = {
        values: (value: any) => {
          pending = value
          return builder
        },
        onConflict: (callback: (oc: any) => any) => {
          callback({
            columns: () => ({
              doUpdateSet: (update: Record<string, unknown>) => {
                conflictUpdate = update
                return {}
              },
            }),
          })
          return builder
        },
        returningAll: () => builder,
        executeTakeFirstOrThrow: async () => {
          const clash = rows.find(
            (row) =>
              row.tenant_id === pending.tenant_id && row.provider_name === pending.provider_name
          )
          if (clash) {
            if (!conflictUpdate) {
              throw Object.assign(new Error('duplicate key value'), { code: '23505' })
            }
            Object.assign(clash, conflictUpdate)
            return clash
          }
          const inserted = { id: `generated-${++sequence}`, ...pending } as TenantApiKeyRow
          rows.push(inserted)
          return inserted
        },
      }
      return builder
    },
  }
}

function seedRow(overrides: Partial<TenantApiKeyRow> = {}): TenantApiKeyRow {
  return {
    id: 'existing-openai',
    tenant_id: 'tenant-a',
    provider: 'openai',
    provider_type: 'openai',
    provider_name: 'openai',
    base_url: null,
    key_encrypted: 'original-encrypted',
    key_iv: 'original-iv',
    key_salt: 'original-salt',
    key_tag: 'original-tag',
    key_version: 'api-v2',
    key_last_four: '9999',
    is_active: true,
    last_used_at: null,
    created_at: '2026-07-01T00:00:00.000Z',
    updated_at: '2026-07-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('provider name validation', () => {
  it('accepts slug-safe names and the dotted names the connector service writes', () => {
    expect(isValidProviderName('qwen')).toBe(true)
    expect(isValidProviderName('deepseek')).toBe(true)
    expect(isValidProviderName('uconnector.6f1c0c62-0000-4000-8000-000000000000')).toBe(true)
  })

  it('rejects names that are not slug-safe', () => {
    expect(isValidProviderName('My Qwen')).toBe(false)
    expect(isValidProviderName('')).toBe(false)
    expect(isValidProviderName('-leading-dash')).toBe(false)
    expect(isValidProviderName('UPPER')).toBe(false)
  })
})

describe('creating a tenant API key never overwrites an existing name', () => {
  let directory: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sara-tenant-key-ring-'))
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
    clearEncryptionKeyRingCachesForTests()
  })

  afterEach(() => {
    delete process.env.API_KEY_ENCRYPTION_KEYRING_FILE
    clearEncryptionKeyRingCachesForTests()
    rmSync(directory, { recursive: true, force: true })
  })

  it('creates a key when the name is free', async () => {
    const db = createFakeDb()
    const service = new TenantApiKeyService(db as any)

    const created = await service.createTenantApiKey({
      tenantId: 'tenant-a',
      providerType: 'openai',
      providerName: 'qwen',
      apiKey: 'sk-qwen-0123456789',
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    })

    expect(created.provider_name).toBe('qwen')
    expect(db.rows).toHaveLength(1)
  })

  it('allows several OpenAI-compatible keys side by side under distinct names', async () => {
    const db = createFakeDb([seedRow()])
    const service = new TenantApiKeyService(db as any)

    await service.createTenantApiKey({
      tenantId: 'tenant-a',
      providerType: 'openai',
      providerName: 'qwen',
      apiKey: 'sk-qwen-0123456789',
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    })
    await service.createTenantApiKey({
      tenantId: 'tenant-a',
      providerType: 'openai',
      providerName: 'deepseek',
      apiKey: 'sk-deepseek-0123456789',
      baseUrl: 'https://api.deepseek.com/v1',
    })

    expect(db.rows.map((row) => row.provider_name).sort()).toEqual(['deepseek', 'openai', 'qwen'])
  })

  // The incident: an OpenAI-compatible key stored under the generic name
  // 'openai' silently replaced the workspace's real OpenAI key, destroying
  // encrypted material that could not be recovered.
  it('refuses a create that would land on an existing name and leaves that key untouched', async () => {
    const db = createFakeDb([seedRow()])
    const service = new TenantApiKeyService(db as any)

    await expect(
      service.createTenantApiKey({
        tenantId: 'tenant-a',
        providerType: 'openai',
        providerName: 'openai',
        apiKey: 'sk-qwen-0123456789',
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      })
    ).rejects.toBeInstanceOf(TenantApiKeyNameConflictError)

    expect(db.rows).toHaveLength(1)
    expect(db.rows[0]).toMatchObject({
      id: 'existing-openai',
      key_encrypted: 'original-encrypted',
      key_last_four: '9999',
      base_url: null,
    })
  })

  it('names the existing key in the error so the message is actionable', async () => {
    const db = createFakeDb([seedRow()])
    const service = new TenantApiKeyService(db as any)

    const error = (await service
      .createTenantApiKey({
        tenantId: 'tenant-a',
        providerType: 'openai',
        providerName: 'openai',
        apiKey: 'sk-qwen-0123456789',
      })
      .catch((caught: unknown) => caught)) as TenantApiKeyNameConflictError

    expect(error).toBeInstanceOf(TenantApiKeyNameConflictError)
    expect(error.code).toBe('tenant_api_key_name_conflict')
    expect(error.existing).toMatchObject({ id: 'existing-openai', provider_name: 'openai' })
    expect(error.message).toContain('openai')
    expect(error.message).not.toContain('original-encrypted')
  })

  it('scopes the collision to one tenant', async () => {
    const db = createFakeDb([seedRow()])
    const service = new TenantApiKeyService(db as any)

    const created = await service.createTenantApiKey({
      tenantId: 'tenant-b',
      providerType: 'openai',
      providerName: 'openai',
      apiKey: 'sk-other-0123456789',
    })

    expect(created.provider_name).toBe('openai')
    expect(db.rows).toHaveLength(2)
  })

  it('rejects a name that is not slug-safe before touching the database', async () => {
    const db = createFakeDb()
    const service = new TenantApiKeyService(db as any)

    await expect(
      service.createTenantApiKey({
        tenantId: 'tenant-a',
        providerType: 'openai',
        providerName: 'My Qwen Key',
        apiKey: 'sk-qwen-0123456789',
      })
    ).rejects.toBeInstanceOf(InvalidProviderNameError)
    expect(db.rows).toHaveLength(0)
  })

  it('holds the slug contract on the explicit replace path too', async () => {
    const db = createFakeDb([seedRow()])
    const service = new TenantApiKeyService(db as any)

    // Without this, replace_existing on a free name inserts an unaddressable
    // credential rather than replacing anything.
    await expect(
      service.createOrReplaceTenantApiKey({
        tenantId: 'tenant-a',
        providerType: 'openai',
        providerName: 'My Key',
        apiKey: 'sk-qwen-0123456789',
      })
    ).rejects.toBeInstanceOf(InvalidProviderNameError)
    expect(db.rows).toHaveLength(1)
  })

  it('still accepts the dotted names the connector service owns', async () => {
    const db = createFakeDb()
    const service = new TenantApiKeyService(db as any)

    const created = await service.createOrReplaceTenantApiKey({
      tenantId: 'tenant-a',
      providerType: 'uconnector',
      providerName: 'uconnector.6f1c0c62-0000-4000-8000-000000000000',
      apiKey: 'sk-connector-0123456789',
    })

    expect(created.provider_name).toBe('uconnector.6f1c0c62-0000-4000-8000-000000000000')
  })

  it('still replaces when the caller explicitly asks for it', async () => {
    const db = createFakeDb([seedRow()])
    const service = new TenantApiKeyService(db as any)

    const replaced = await service.createOrReplaceTenantApiKey({
      tenantId: 'tenant-a',
      providerType: 'openai',
      providerName: 'openai',
      apiKey: 'sk-rotated-0123456789',
      baseUrl: null,
    })

    expect(db.rows).toHaveLength(1)
    expect(replaced.id).toBe('existing-openai')
    expect(db.rows[0].key_encrypted).not.toBe('original-encrypted')
  })
})

/**
 * The break this covers: a GLM runtime profile is stored with the model
 * registry's provider key, 'zai'. Credentials for the same provider were added
 * before that key existed and are named 'zhipu' — measured on dev, two active
 * rows named 'zhipu' and none named 'zai'. An exact-match lookup therefore
 * reported "no z.ai credential" for a workspace that has one.
 */
describe('finding the active key for a provider', () => {
  it('resolves a legacy zhipu credential for the registry key zai', async () => {
    const db = createFakeDb([
      seedRow({
        id: 'legacy-zhipu',
        provider_name: 'zhipu',
        base_url: 'https://api.z.ai/api/paas/v4/',
      }),
    ])
    const service = new TenantApiKeyService(db as any)

    const row = await service.findActiveKeyForProvider('tenant-a', 'zai')

    expect(row?.id).toBe('legacy-zhipu')
  })

  // After the one-time rename the same call has to keep working, which is what
  // makes the code safe to deploy before the data change.
  it('resolves a renamed zai credential for the same key', async () => {
    const db = createFakeDb([seedRow({ id: 'renamed-zai', provider_name: 'zai' })])
    const service = new TenantApiKeyService(db as any)

    expect((await service.findActiveKeyForProvider('tenant-a', 'zai'))?.id).toBe('renamed-zai')
    expect((await service.findActiveKeyForProvider('tenant-a', 'zhipu'))?.id).toBe('renamed-zai')
  })

  it('prefers the exact stored name over an alias of it', async () => {
    const db = createFakeDb([
      seedRow({ id: 'legacy-zhipu', provider_name: 'zhipu' }),
      seedRow({ id: 'current-zai', provider_name: 'zai' }),
    ])
    const service = new TenantApiKeyService(db as any)

    expect((await service.findActiveKeyForProvider('tenant-a', 'zai'))?.id).toBe('current-zai')
    expect((await service.findActiveKeyForProvider('tenant-a', 'zhipu'))?.id).toBe('legacy-zhipu')
  })

  it('never crosses into another provider, and skips inactive rows', async () => {
    const db = createFakeDb([
      seedRow({ id: 'legacy-zhipu', provider_name: 'zhipu', is_active: false }),
      seedRow({ id: 'the-deepseek-key', provider_name: 'deepseek' }),
    ])
    const service = new TenantApiKeyService(db as any)

    expect(await service.findActiveKeyForProvider('tenant-a', 'zai')).toBeFalsy()
    expect(await service.findActiveKeyForProvider('tenant-a', 'deepseek')).toBeTruthy()
  })

  it('does not widen a name owned by search settings or the connector', async () => {
    const db = createFakeDb([
      seedRow({ id: 'brave-key', provider_name: 'brave', provider_type: 'brave' }),
    ])
    const service = new TenantApiKeyService(db as any)

    expect((await service.findActiveKeyForProvider('tenant-a', 'brave'))?.id).toBe('brave-key')
    expect(await service.findActiveKeyForProvider('tenant-a', 'serper')).toBeFalsy()
  })

  it('keeps the OpenAI-compatible fallback for the openai name', async () => {
    const db = createFakeDb([
      seedRow({ id: 'compatible', provider_name: 'deepseek', provider_type: 'openai' }),
    ])
    const service = new TenantApiKeyService(db as any)

    expect((await service.findActiveKeyForProvider('tenant-a', 'openai'))?.id).toBe('compatible')
  })
})


describe('Token Plan credential identity', () => {
  it('reuses only the same tenant active Qwen credential on the exact subscription endpoint', async () => {
    const base = 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/'
    const row = seedRow({id:'plan-key',provider_name:'qwen',base_url:base})
    const service = new TenantApiKeyService(createFakeDb([row]) as any)
    expect((await service.findActiveKeyForProvider('tenant-a','tokenplan'))?.id).toBe('plan-key')
    expect((await service.findActiveKeyForProvider('tenant-a','qwen'))?.id).toBe('plan-key')
    expect(await service.findActiveKeyForProvider('tenant-b','tokenplan')).toBeNull()
    const mixed = new TenantApiKeyService(createFakeDb([seedRow({provider_name:'qwen',base_url:'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'}), seedRow({...row,id:'valid-alias',provider_name:'dashscope'})]) as any)
    expect((await mixed.findActiveKeyForProvider('tenant-a','tokenplan'))?.id).toBe('valid-alias')
    for (const override of [
      {base_url:'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'},
      {base_url:'https://api.deepseek.com/v1'},
      {base_url:base+'chat/completions'},
      {base_url:base+'?other=true'},
      {base_url:base.replace('https:','http:')},
      {provider_name:'openai'}, {provider_type:'anthropic'}, {is_active:false},
    ]) {
      const denied = new TenantApiKeyService(createFakeDb([seedRow({...row,...override})]) as any)
      expect(await denied.findActiveKeyForProvider('tenant-a','tokenplan')).toBeNull()
    }
  })
})


describe('credential authority stays fresh when the configuration stamp is unchanged', () => {
  function fixedStampCache() {
    const saved = new Map<string, any>()
    return vi.spyOn(modelRuntimeCache, 'read').mockImplementation(async (input: any) => {
      const key = JSON.stringify(input.key)
      if (saved.has(key) && await input.valid(saved.get(key))) return structuredClone(saved.get(key))
      const value = await input.load()
      saved.set(key, structuredClone(value))
      return value
    })
  }

  it('hashes every semantic row field deterministically but excludes last-used bookkeeping', () => {
    const original = seedRow()
    expect(tenantApiKeySemanticRevision(Object.fromEntries(Object.entries(original).reverse()) as TenantApiKeyRow))
      .toBe(tenantApiKeySemanticRevision(original))
    expect(tenantApiKeySemanticRevision({ ...original, last_used_at: new Date(), updated_at: new Date() }))
      .toBe(tenantApiKeySemanticRevision(original))
    for (const key of Object.keys(original).filter(key => key !== 'last_used_at' && key !== 'updated_at')) {
      const changed = { ...original, [key]: key === 'is_active' ? false : `changed-${key}` }
      expect(tenantApiKeySemanticRevision(changed), key).not.toBe(tenantApiKeySemanticRevision(original))
    }
    expect(tenantApiKeySemanticRevision(null)).toBe(tenantApiKeySemanticRevision(undefined))
    expect(tenantApiKeySemanticRevision(null)).not.toBe(tenantApiKeySemanticRevision(original))
    expect(tenantApiKeySemanticRevision(original)).toMatch(/^[a-f0-9]{64}$/)
  })

  it('freshly resolves canonical provider rows across rotation, disable, delete and newly added keys', async () => {
    const cache = fixedStampCache(), db = createFakeDb(), service = new TenantApiKeyService(db as any)
    try {
      expect(await service.findActiveKeyForProvider('tenant-a', 'openai')).toBeNull()
      db.rows.push(seedRow())
      expect((await service.findActiveKeyForProvider('tenant-a', 'openai'))?.id).toBe('existing-openai')
      db.rows[0]!.key_encrypted = 'rotated-ciphertext'
      expect((await service.findActiveKeyForProvider('tenant-a', 'openai'))?.key_encrypted).toBe('rotated-ciphertext')
      db.rows[0]!.is_active = false
      expect(await service.findActiveKeyForProvider('tenant-a', 'openai')).toBeNull()
      db.rows[0]!.is_active = true
      expect((await service.findActiveKeyForProvider('tenant-a', 'openai'))?.is_active).toBe(true)
      db.rows.splice(0)
      expect(await service.findActiveKeyForProvider('tenant-a', 'openai')).toBeNull()
    } finally { cache.mockRestore() }
  })

  it('uses the canonical ID reader before replaying decrypted material and keeps the API envelope', async () => {
    const cache = fixedStampCache(), db = createFakeDb([seedRow()])
    const decrypt = vi.spyOn(encryption, 'decryptApiKey').mockImplementation(value => `decoded:${value}`)
    const service = new TenantApiKeyService(db as any)
    try {
      const first = await service.getTenantApiKey('tenant-a', 'existing-openai')
      expect(Object.keys(first).sort()).toEqual(['apiKey', 'baseUrl', 'row'])
      expect(first.apiKey).toBe('decoded:original-encrypted')
      db.rows[0]!.last_used_at = new Date()
      db.rows[0]!.updated_at = new Date()
      expect((await service.getTenantApiKey('tenant-a', 'existing-openai')).apiKey).toBe(first.apiKey)
      expect(decrypt).toHaveBeenCalledOnce()
      db.rows[0]!.key_encrypted = 'rotated-ciphertext'
      expect((await service.getTenantApiKey('tenant-a', 'existing-openai')).apiKey).toBe('decoded:rotated-ciphertext')
      expect(decrypt).toHaveBeenCalledTimes(2)
      db.rows.splice(0)
      await expect(service.getTenantApiKey('tenant-a', 'existing-openai')).rejects.toThrow('API key not found')
    } finally { cache.mockRestore(); decrypt.mockRestore() }
  })
})
