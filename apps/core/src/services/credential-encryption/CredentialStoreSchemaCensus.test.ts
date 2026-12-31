import { describe, expect, it } from 'vitest'

import {
  CredentialStoreSchemaCensus,
  type CredentialSchemaCatalog,
} from './CredentialStoreSchemaCensus'
import type { CredentialStoreDescriptor } from './storeInventory'

function store(input: Partial<CredentialStoreDescriptor>): CredentialStoreDescriptor {
  return {
    key: 'tenant_api_keys.key',
    domain: 'api_key',
    table: 'tenant_api_keys',
    encryptedColumns: ['key_encrypted', 'key_version'],
    tenantScope: 'direct',
    legacyFormat: 'api_key_aes_gcm_columns',
    deployment: 'active',
    disposition: 'reencrypt',
    ...input,
  }
}

describe('CredentialStoreSchemaCensus', () => {
  it('distinguishes ready, optional absent, and invalid active stores without reading rows', async () => {
    const calls: string[] = []
    const catalog: CredentialSchemaCatalog = {
      relationExists: async (table) => {
        calls.push(`relation:${table}`)
        return table === 'tenant_api_keys'
      },
      listColumns: async (table) => {
        calls.push(`columns:${table}`)
        return ['key_encrypted', 'key_version']
      },
    }
    const census = new CredentialStoreSchemaCensus({} as any, catalog)
    const results = await census.inspect([
      store({}),
      store({
        key: 'integration_credentials.tokens',
        table: 'integration_credentials',
        deployment: 'optional_historical',
      }),
      store({ key: 'required_missing.key', table: 'required_missing' }),
    ])

    expect(results.map((result) => result.state)).toEqual(['ready', 'not_deployed', 'invalid'])
    expect(calls).toEqual([
      'relation:tenant_api_keys',
      'columns:tenant_api_keys',
      'relation:integration_credentials',
      'relation:required_missing',
    ])
  })

  it('marks an existing store invalid when migration metadata is absent', async () => {
    const catalog: CredentialSchemaCatalog = {
      relationExists: async () => true,
      listColumns: async () => ['key_encrypted'],
    }
    const [result] = await new CredentialStoreSchemaCensus({} as any, catalog).inspect([store({})])
    expect(result.state).toBe('invalid')
    expect(result.missingColumns).toEqual(['key_version'])
  })
})
