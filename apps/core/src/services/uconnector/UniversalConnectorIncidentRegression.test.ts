import { afterEach, describe, expect, it, vi } from 'vitest'

// Isolate the actual service from database/provider/runtime collaborators. The methods
// under test, record parsing, URL validation and auth fingerprint remain real.
vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../connectors/ConnectionRepository', () => ({ ConnectionRepository: class {
  updateLegacyConnection = vi.fn(async () => ({}))
} }))
vi.mock('../../connectors/ConnectorDefinitionRepository', () => ({ ConnectorDefinitionRepository: class {} }))
vi.mock('../../connectors/ConnectorDefinitionCompiler', () => ({
  parseConnectorDefinition: (value: unknown) => value, compilePublishedConnectorDealUpdate: vi.fn(),
}))
vi.mock('../../connectors/CanonicalConnectorReadResolver', () => ({ CanonicalConnectorReadResolver: class {} }))
vi.mock('../../connectors/ConnectorCredentialResolver', () => ({ ConnectorCredentialResolver: class {} }))
vi.mock('../../connectors/adapters/GenericHttpAdapter', () => ({ GenericHttpAdapter: class {} }))
vi.mock('../DatabaseTenantContext', () => ({ getDatabaseTenantContext: () => null }))
vi.mock('../IntegrationAccountService', () => ({ integrationAccountService: {} }))
vi.mock('../TenantApiKeyService', () => ({ tenantApiKeyService: {}, TenantApiKeyService: class {
  constructor(readonly transaction: unknown) {}
  createOrReplaceTenantApiKey = async () => ({ id: 'replacement-credential' })
} }))
vi.mock('./UniversalConnectorDiscoveryService', () => ({
  universalConnectorDiscoveryService: {}, UniversalConnectorDiscoveryService: class {},
}))
vi.mock('./UniversalConnectorHttpClient', () => ({
  universalConnectorHttpClient: {}, UniversalConnectorHttpClient: class {},
}))
vi.mock('../../toolbroker/writes/contracts', () => ({
  hashToolBrokerWriteValue: vi.fn(), toolBrokerConnectorBindingMechanicsSchema: {},
  toolBrokerUconnectorWriteMechanicsSchema: {}, toolBrokerWriteMechanicsSchema: {},
}))
vi.mock('../../toolbroker/writes/ToolBrokerWriteDispatchFence', () => ({
  KyselyToolBrokerWriteDispatchFenceStore: class {}, matchesToolBrokerWriteDispatchClaim: vi.fn(),
  ToolBrokerWriteDispatchFence: class {},
}))
vi.mock('../../toolbroker/writes/ToolBrokerControlledWriteRuntimePolicy', () => ({
  isToolBrokerControlledWriteEnabled: () => false,
}))
vi.mock('../../toolbroker/writes/errors', () => ({ ToolBrokerWriteError: class extends Error {} }))

import { connectorAuthFingerprint } from '../../connectors/ConnectorAuthFingerprint'
import { operationEffectFingerprint } from './recordUtils'
import { classifyProtectedReadFailure, UniversalConnectorService } from './UniversalConnectorService'

const fixture = () => {
  const connection: any = {
    id: 'connection-1', tenant_id: 'tenant-1', display_name: 'sevDesk',
    base_url: 'https://my.sevdesk.de/api/v1', auth_mode: 'api_key_header',
    auth_header_name: 'Authorization', auth_query_param_name: null, auth_value_template: null,
    credential_api_key_id: 'credential-1', credential_revision: 4,
    auth_state: 'verified', auth_verified_revision: 4, auth_verified_at: '2026-10-18T13:49:34.821Z',
    status: 'connected', canonical_config_revision: 7,
    metadata_json: {}, writes_enabled: true, write_authorization_revision: 3,
    openapi_url: 'https://api.sevdesk.de/openapi.yaml', postman_url: null, docs_url: null,
  }
  connection.auth_config_fingerprint = connectorAuthFingerprint(connection)
  connection.auth_verified_config_fingerprint = connection.auth_config_fingerprint
  const service = new UniversalConnectorService({} as any, {} as any, {} as any) as any
  service.assertConnectionManagementActor = vi.fn()
  service.getConnectionRow = vi.fn(async () => connection)
  service.getConnection = vi.fn(async () => connection)
  service.resolveAuth = vi.fn(async () => ({ apiKey: 'existing-test-credential' }))
  return { connection, service, write: service.connections.updateLegacyConnection }
}

afterEach(() => vi.restoreAllMocks())

describe('uConnector incident: verification survives an effective no-op', () => {
  it('preserves proof and write authorization after the complete unchanged settings payload', async () => {
    const { connection, service, write } = fixture()
    await service.updateConnection('tenant-1', 'user-1', 'connection-1', {
      display_name: 'sevDesk v2', base_url: ' https://my.sevdesk.de/api/v1/ ',
      auth_mode: 'api_key_header', auth_header_name: 'authorization',
      auth_query_param_name: null, auth_value_template: null, api_key: null,
      openapi_url: connection.openapi_url,
    })
    const { patch, replaceCredential } = write.mock.calls[0][0]
    expect(patch.display_name).toBe('sevDesk v2')
    expect(patch).not.toHaveProperty('auth_state')
    expect(patch).not.toHaveProperty('auth_verified_at')
    expect(patch).not.toHaveProperty('auth_config_fingerprint')
    expect(patch).not.toHaveProperty('writes_enabled')
    expect(replaceCredential).toBeUndefined()
  })

  it('does not rotate an identically re-entered key or case-only static header', async () => {
    const { connection, service, write } = fixture()
    connection.metadata_json = { static_headers_json: { 'X-Version': '2' } }
    await service.updateConnection('tenant-1', 'user-1', 'connection-1', {
      api_key: ' existing-test-credential ', static_headers_json: { 'x-version': '2' },
    })
    expect(write.mock.calls[0][0].patch).not.toHaveProperty('auth_state')
    expect(write.mock.calls[0][0].replaceCredential).toBeUndefined()
  })

  it.each([
    { base_url: 'https://other.example.com/api' },
    { auth_header_name: 'X-Api-Key' },
    { auth_value_template: 'Bearer {api_key}' },
    { static_headers_json: { 'X-Version': '2' } },
    { api_key: 'new-test-credential' },
  ])('invalidates actual authentication changes and disables prior writes: %j', async (patch) => {
    const { service, write } = fixture()
    await service.updateConnection('tenant-1', 'user-1', 'connection-1', patch)
    expect(write.mock.calls[0][0].patch).toMatchObject({
      auth_state: 'unverified', auth_verified_revision: null, auth_verified_at: null,
      writes_enabled: false, write_authorization_revision: 4,
    })
  })

  it('includes effective static headers in the verification fence', async () => {
    const { connection, service, write } = fixture()
    await service.updateConnection('tenant-1', 'user-1', 'connection-1', { static_headers_json: { 'X-Version': '2' } })
    expect(write.mock.calls[0][0].patch.auth_config_fingerprint).not.toBe(connection.auth_config_fingerprint)
    expect(connectorAuthFingerprint({ ...connection, static_headers_json: { 'X-Version': '2' } }))
      .toBe(connectorAuthFingerprint({ ...connection, static_headers_json: { 'x-version': '2' } }))
  })

  it('rejects invalid auth and write-enabling requests before any credential mutation', async () => {
    const { service, write } = fixture()
    await expect(service.updateConnection('tenant-1', 'user-1', 'connection-1', {
      api_key: 'new-test-credential', auth_header_name: null,
    })).rejects.toThrow(/Auth header name is required/)
    await expect(service.updateConnection('tenant-1', 'user-1', 'connection-1', {
      api_key: 'new-test-credential', writes_enabled: true,
    })).rejects.toThrow(/only after the connection is verified/)
    expect(write).not.toHaveBeenCalled()
  })
})

describe('uConnector incident: supported failure diagnosis', () => {
  it('does not let speculative Bearer 401s override configured-transport path failures', () => {
    expect(classifyProtectedReadFailure([
      { auth: 'configured', authenticated_status: 400 },
      { auth: 'bearer', authenticated_status: 401 },
    ], 'configured')).toMatchObject({ state: 'indeterminate', code: 'PROTECTED_READ_CANDIDATES_INVALID' })
    expect(classifyProtectedReadFailure([
      { auth: 'configured', authenticated_status: 401 },
      { auth: 'configured', error: 'timeout' },
    ], 'configured').state).toBe('indeterminate')
    expect(classifyProtectedReadFailure([
      { auth: 'configured', authenticated_status: 401 },
    ], 'configured').state).toBe('rejected')
  })

  it('retains an earlier proven permissions failure after later inconclusive 403s', () => {
    expect(classifyProtectedReadFailure([
      { auth: 'configured', authenticated_status: 403, anonymous_status: 401 },
      { auth: 'configured', authenticated_status: 403, anonymous_status: 403 },
    ], 'configured').state).toBe('limited_permissions')
  })

  it('keeps all safe current candidates and excludes actions and missing required inputs', async () => {
    const { service } = fixture()
    service.listResources = vi.fn(async () => [
      ...Array.from({ length: 15 }, (_, index) => ({ resource_key: `r${index}`, operations_json: [
        { method: 'GET', path: `/Collection${index}`, operation_id: `getCollection${index}` },
      ] })),
      { resource_key: 'unsafe', operations_json: [{ method: 'GET', path: '/Invoice/sendAllInvoices' }] },
      { resource_key: 'incomplete', operations_json: [{ method: 'GET', path: '/Report', schema_json: {
        parameters: [{ name: 'year', in: 'query', required: true }],
      } }] },
    ])
    const result = await service.connectionVerificationCandidates('tenant-1', 'connection-1', {})
    expect(result.candidates).toHaveLength(15)
    expect(result.candidates.every((candidate: any) => candidate.resource_key.startsWith('r'))).toBe(true)
  })
})

describe('uConnector incident: current resources and sevDesk pagination', () => {
  it('validates the exact proposal snapshot and required list binding before writing an activation', async () => {
    const { service } = fixture()
    service.getResourceRow = vi.fn(async () => ({ id: 'resource-1', discovery_run_id: 'new-run',
      operations_json: [{ method: 'GET', path: '/Invoice/{id}' }],
    }))
    service.getActivationRow = vi.fn(async () => null)
    service.db = { insertInto: vi.fn(), updateTable: vi.fn() }
    await expect(service.activateResourceInTransaction('tenant-1', 'user-1', 'connection-1', 'invoice', {
      external_id_path: 'id', expected_discovery_run_id: 'old-run',
    })).rejects.toMatchObject({ code: 'DISCOVERY_PROPOSAL_STALE' })
    await expect(service.activateResourceInTransaction('tenant-1', 'user-1', 'connection-1', 'invoice', {
      external_id_path: 'id', expected_discovery_run_id: 'new-run',
    })).rejects.toThrow(/A list operation is required/)
    expect(service.db.insertInto).not.toHaveBeenCalled()
    expect(service.db.updateTable).not.toHaveBeenCalled()
  })

  it('runs activation under the same connection lock/transaction as discovery publication', async () => {
    const { service } = fixture()
    const events: string[] = []
    const query: any = { select: () => query, where: () => query,
      forUpdate: () => { events.push('lock'); return query }, executeTakeFirstOrThrow: async () => ({ id: 'connection-1' }) }
    const transaction = { selectFrom: () => query }
    service.db = { transaction: () => ({ execute: async (callback: any) => callback(transaction) }) }
    const activate = vi.spyOn(UniversalConnectorService.prototype as any, 'activateResourceInTransaction')
      .mockImplementation(async function (this: any) {
        expect(this.db).toBe(transaction)
        events.push('activate')
        return { activation: { id: 'activation-1' } }
      })
    await service.activateResource('tenant-1', 'user-1', 'connection-1', 'invoice', { external_id_path: 'id' })
    expect(events).toEqual(['lock', 'activate'])
    expect(activate).toHaveBeenCalledOnce()
  })

  function snapshotFixture() {
    const { service, connection } = fixture()
    const events: string[] = []
    const currentRun = { id: 'current-run', created_at: new Date('2026-10-18T13:00:00Z') }
    const trx: any = {
      selectFrom: (table: string) => {
        const query: any = { selectAll: () => query, select: () => query, where: () => query,
          forUpdate: () => { events.push('lock-connection'); return query },
          executeTakeFirstOrThrow: async () => table === 'uconnector_connection' ? connection : currentRun }
        return query
      },
      insertInto: () => {
        const query: any = { values: () => query, onConflict: () => query,
          execute: async () => { events.push('upsert-resource') } }
        return query
      },
      updateTable: () => {
        const query: any = { set: () => query, where: () => query,
          execute: async () => { events.push('publish-completed') } }
        return query
      },
      deleteFrom: vi.fn(),
    }
    service.db = { transaction: () => ({ execute: async (callback: any) => {
      events.push('begin')
      try { await callback(trx); events.push('commit') }
      catch (error) { events.push('rollback'); throw error }
    } }) }
    service.latestSuccessfulDiscovery = vi.fn(async () => null)
    return { service, connection, events, trx }
  }

  it('publishes the completed run in the same transaction after all resource upserts, without deletion', async () => {
    const { service, connection, events, trx } = snapshotFixture()
    await service.replaceResources('tenant-1', 'connection-1', 'current-run', [
      { resource_key: 'invoice', display_name: 'Invoice', source_type: 'openapi' },
      { resource_key: 'contact', display_name: 'Contact', source_type: 'openapi' },
    ], service.discoveryConfigurationFingerprint(connection))
    expect(events).toEqual(['begin', 'lock-connection', 'upsert-resource', 'upsert-resource', 'publish-completed', 'commit'])
    expect(trx.deleteFrom).not.toHaveBeenCalled()
  })

  it('does not let an old in-flight discovery overwrite a newer snapshot or changed connection', async () => {
    const { service, events } = snapshotFixture()
    service.latestSuccessfulDiscovery.mockResolvedValue({ id: 'later-run', created_at: new Date('2026-10-18T13:01:00Z') })
    await expect(service.replaceResources('tenant-1', 'connection-1', 'current-run', [
      { resource_key: 'invoices', display_name: 'Old MOCO invoices', source_type: 'openapi' },
    ])).rejects.toMatchObject({ code: 'DISCOVERY_SUPERSEDED' })
    await expect(service.replaceResources('tenant-1', 'connection-1', 'current-run', [
      { resource_key: 'invoices', display_name: 'Old MOCO invoices', source_type: 'openapi' },
    ], 'different-configuration')).rejects.toMatchObject({ code: 'DISCOVERY_CONFIGURATION_CHANGED' })
    expect(events).not.toContain('upsert-resource')
    expect(events).not.toContain('publish-completed')
  })

  it('exposes superseded resources only through the explicit history option', async () => {
    const { service, connection } = fixture()
    const rows = [
      { id: 'old', resource_key: 'invoices', discovery_run_id: 'moco-run', operations_json: [], raw_json: {}, schema_json: {} },
      { id: 'current', resource_key: 'invoice', discovery_run_id: 'sevdesk-run', operations_json: [], raw_json: {}, schema_json: {} },
    ]
    const query: any = { selectAll: () => query, where: () => query, orderBy: () => query, execute: async () => rows }
    service.db = { selectFrom: () => query }
    service.publishedDefinitionForRow = vi.fn(async () => null)
    service.latestSuccessfulDiscovery = vi.fn(async () => ({ id: 'sevdesk-run', source_type: 'openapi', source_url: connection.openapi_url }))
    expect((await service.listResources('tenant-1', 'connection-1')).map((row: any) => row.resource_key)).toEqual(['invoice'])
    const history = await service.listResources('tenant-1', 'connection-1', { include_superseded: true })
    expect(history).toHaveLength(2)
    expect(history[0]).toMatchObject({ discovery_current: false, superseded_by_discovery_run_id: 'sevdesk-run' })
  })

  it('returns exact offsets from objects/total and leaves unproven completeness unknown', async () => {
    const { service } = fixture()
    const operation = { method: 'GET', path: '/Invoice' }
    service.getResourceRow = vi.fn(async () => ({ resource_key: 'invoice', operations_json: [operation] }))
    service.assertConnectionUsable = vi.fn()
    service.recordProviderReadSuccess = vi.fn()
    service.http = { fetchPath: vi.fn(async () => ({ ok: true, status: 200,
      data: { total: '157', objects: [{ id: '101' }, { id: '102' }] },
    })) }
    const result = await service.executeReadOperation('tenant-1', 'connection-1', 'invoice', {
      operation, query_params: { offset: 100, countAll: true },
    })
    expect(result.records).toHaveLength(2)
    expect(result.response.page_info).toEqual({ has_more: true, next_offset: 102, total: 157 })
    service.http.fetchPath.mockResolvedValue({ ok: true, status: 200, data: { objects: [{ id: '1' }] } })
    const unknown = await service.executeReadOperation('tenant-1', 'connection-1', 'invoice', { operation })
    expect(unknown.response.page_info.has_more).toBeNull()
  })

  it('rejects invented or action GET reads before the provider is called', async () => {
    const { service } = fixture()
    const action = { method: 'GET', path: '/Invoice/sendAllInvoices' }
    service.getResourceRow = vi.fn(async () => ({ resource_key: 'invoice', operations_json: [action] }))
    service.assertConnectionUsable = vi.fn()
    service.http = { fetchPath: vi.fn() }
    await expect(service.executeReadOperation('tenant-1', 'connection-1', 'invoice', { operation: action }))
      .rejects.toThrow(/CONNECTOR_READ_OPERATION_UNSAFE/)
    await expect(service.executeReadOperation('tenant-1', 'connection-1', 'invoice', {
      operation: { method: 'GET', path: '/Undeclared' },
    })).rejects.toThrow(/CONNECTOR_READ_OPERATION_UNAVAILABLE/)
    expect(service.http.fetchPath).not.toHaveBeenCalled()
  })
})


describe('uConnector public API authentication', () => {
  const publicFixture = () => {
    const result = fixture()
    Object.assign(result.connection, {
      auth_mode: 'none', auth_header_name: null, credential_api_key_id: null,
      credential_revision: 0, auth_state: 'unverified', status: 'draft', writes_enabled: false,
    })
    result.connection.auth_config_fingerprint = connectorAuthFingerprint(result.connection)
    const operation: any = { method: 'GET', path: '/store/inventory' }
    operation.effect_assessment = {
      schema: 'sara.uconnector.operation_effect.v1', id: 'TEST-read-assessment',
      operation_fingerprint: operationEffectFingerprint(operation), effects: ['read'],
      authorization: { enabled: true, revision: 0 },
    }
    result.service.listResources = vi.fn(async () => [{ resource_key: 'inventory', operations_json: [operation] }])
    return result
  }

  it('creates a public connection unverified, without credentials and with writes disabled', async () => {
    const { service } = publicFixture()
    service.connections.createLegacyConnection = vi.fn()
    await service.createConnection('tenant-1', 'user-1', {
      display_name: 'TEST public API', base_url: 'https://public.example.com/api', auth_mode: 'none',
    })
    expect(service.connections.createLegacyConnection.mock.calls[0][0].row).toMatchObject({
      auth_mode: 'none', credential_api_key_id: null, credential_revision: 0,
      auth_state: 'unverified', writes_enabled: false,
    })
  })

  it('verifies the first successful safe GET with one anonymous call and a fenced proof', async () => {
    const { service } = publicFixture()
    service.markConnectionVerification = vi.fn(async () => true)
    service.http.fetchPath = vi.fn(async () => ({ ok: true, status: 200 }))
    await expect(service.testConnection('tenant-1', 'connection-1')).resolves.toMatchObject({
      ok: true, overall_status: 'connected', auth_mode: 'none',
    })
    expect(service.resolveAuth).not.toHaveBeenCalled()
    expect(service.http.fetchPath).toHaveBeenCalledTimes(1)
    expect(service.http.fetchPath.mock.calls[0][2].auth).toMatchObject({ mode: 'none', apiKey: null })
    expect(service.markConnectionVerification).toHaveBeenLastCalledWith(
      'tenant-1', 'connection-1', 'verified', expect.objectContaining({
        probe: expect.objectContaining({ path: '/store/inventory', anonymous_status: 200 }),
        expected: expect.objectContaining({ credentialApiKeyId: null, credentialRevision: 0 }),
      })
    )
  })

  it('does not treat an unreachable public endpoint as verified', async () => {
    const { service } = publicFixture()
    service.markConnectionVerification = vi.fn(async () => true)
    service.http.fetchPath = vi.fn(async () => { throw new Error('TEST unreachable') })
    await expect(service.testConnection('tenant-1', 'connection-1')).resolves.toMatchObject({
      ok: false, overall_status: 'unreachable', error_code: 'PROVIDER_UNREACHABLE',
    })
    expect(service.http.fetchPath).toHaveBeenCalledTimes(1)
  })

  it('retains the unverified state after a public configuration change and rejects writes', async () => {
    const { service, write } = publicFixture()
    await service.updateConnection('tenant-1', 'user-1', 'connection-1', {
      base_url: 'https://other.example.com/api',
    })
    expect(write.mock.calls[0][0].patch).toMatchObject({
      auth_state: 'unverified', credential_api_key_id: null, credential_revision: 0,
    })
    write.mockClear()
    await expect(service.updateConnection('tenant-1', 'user-1', 'connection-1', {
      writes_enabled: true,
    })).rejects.toMatchObject({ code: 'CONNECTION_KEYLESS_WRITES_DISABLED', statusCode: 400 })
    expect(write).not.toHaveBeenCalled()
  })
})
