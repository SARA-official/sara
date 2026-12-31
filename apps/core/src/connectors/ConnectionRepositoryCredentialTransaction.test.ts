import { describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../services/hat-context', () => ({ assertHatBelongsToTenant: vi.fn(), getOrCreateUnassignedHatId: vi.fn() }))
vi.mock('./ConnectorDefinitionRepository', () => ({ ConnectorDefinitionRepository: class {} }))
vi.mock('./ConnectorDefinitionCompiler', () => ({ parseConnectorDefinition: (value: unknown) => value }))
vi.mock('../services/PipedriveOAuthService', () => ({ normalizePipedriveApiDomain: vi.fn(), PIPEDRIVE_OAUTH_DEFAULT_SCOPES: [] }))

import { ConnectionRepository } from './ConnectionRepository'

function fixture(failAccountUpdate = false) {
  const legacy = {
    id: 'connection-1', tenant_id: 'tenant-1', canonical_account_id: 'account-1',
    credential_api_key_id: 'credential-1', credential_revision: 4,
    auth_config_fingerprint: 'fingerprint-4', auth_state: 'verified', status: 'connected',
  }
  const account = { id: 'account-1', tenant_id: 'tenant-1', config_revision: 7,
    scope_type: 'tenant', user_id: null, connector_key: 'legacy.uconnector', provider: null }
  const events: string[] = []
  const patches: Array<{ table: string; patch: any }> = []
  const read = (table: string) => {
    const query: any = {
      selectAll: () => query, where: () => query,
      forUpdate: () => { events.push(`lock:${table}`); return query },
      executeTakeFirst: async () => table === 'uconnector_connection' ? legacy : account,
      executeTakeFirstOrThrow: async () => table === 'uconnector_connection' ? legacy : account,
    }
    return query
  }
  const transaction: any = {
    selectFrom: read,
    updateTable: (table: string) => {
      const query: any = { set: (patch: any) => { patches.push({ table, patch }); return query },
        where: () => query, execute: async () => {
          events.push(`write:${table}`)
          if (failAccountUpdate && table === 'integration_account') throw new Error('forced account update failure')
        },
      }
      return query
    },
  }
  const db: any = { transaction: () => ({ execute: async (callback: (trx: unknown) => Promise<unknown>) => {
    events.push('begin')
    try { const result = await callback(transaction); events.push('commit'); return result }
    catch (error) { events.push('rollback'); throw error }
  } }) }
  const repository = new ConnectionRepository(db) as any
  // Scope authorization is covered by the repository's existing scope tests. This
  // regression targets ordering and transaction ownership of the replacement only.
  repository.assertLegacyActorAndScope = vi.fn()
  return { repository, events, patches, transaction }
}

const input = {
  tenantId: 'tenant-1', actorId: 'user-1', connectionId: 'connection-1', expectedConfigRevision: 7,
  expectedVerificationFence: { credential_api_key_id: 'credential-1', credential_revision: 4,
    auth_config_fingerprint: 'fingerprint-4' },
  expectedAuthState: 'verified', patch: { auth_state: 'unverified', auth_verified_revision: null },
}

describe('atomic uConnector credential replacement', () => {
  it('checks the locked credential and canonical revisions before replacing material', async () => {
    const { repository, events } = fixture()
    const replaceCredential = vi.fn(async () => 'replacement-credential')
    await expect(repository.updateLegacyConnection({ ...input, expectedConfigRevision: 6, replaceCredential }))
      .rejects.toMatchObject({ code: 'CONNECTION_REVISION_CONFLICT' })
    await expect(repository.updateLegacyConnection({ ...input,
      expectedVerificationFence: { ...input.expectedVerificationFence, credential_revision: 3 }, replaceCredential,
    })).rejects.toMatchObject({ code: 'CONNECTION_VERIFICATION_INVALIDATED' })
    expect(replaceCredential).not.toHaveBeenCalled()
    expect(events).not.toContain('commit')
  })

  it('uses the same transaction for material, locator and the single revision increment', async () => {
    const { repository, events, patches, transaction } = fixture()
    const replaceCredential = vi.fn(async (trx: unknown) => {
      expect(trx).toBe(transaction)
      events.push('replace-credential')
      return 'replacement-credential'
    })
    await repository.updateLegacyConnection({ ...input, replaceCredential })
    expect(events).toEqual(['begin', 'lock:uconnector_connection', 'lock:integration_account',
      'replace-credential', 'write:uconnector_connection', 'write:integration_account', 'commit'])
    expect(patches.find((entry) => entry.table === 'uconnector_connection')?.patch).toMatchObject({
      credential_api_key_id: 'replacement-credential', credential_revision: 5, auth_state: 'unverified',
    })
  })

  it('propagates a later write failure through the transaction instead of committing replacement alone', async () => {
    const { repository, events } = fixture(true)
    await expect(repository.updateLegacyConnection({ ...input,
      replaceCredential: async () => { events.push('replace-credential'); return 'replacement-credential' },
    })).rejects.toThrow('forced account update failure')
    expect(events).toContain('replace-credential')
    expect(events.at(-1)).toBe('rollback')
    expect(events).not.toContain('commit')
  })
})
