import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ db: null as any, refresh: vi.fn(), config: vi.fn(), connectorRefresh: vi.fn(), identity: vi.fn(), definition: null as any }))
vi.mock('../config/database', () => ({ getDatabase: () => state.db }))
vi.mock('./GoogleAuthService', () => ({ createGoogleAuthService: () => ({ refreshAccessToken: state.refresh }) }))
vi.mock('./MicrosoftAuthService', () => ({ createMicrosoftAuthService: () => ({ refreshAccessToken: state.refresh }) }))
vi.mock('./OAuthClientConfigService', () => ({ oauthClientConfigService: { resolveForAccount: state.config, getEffectiveConfigById: state.config } }))
vi.mock('./PipedriveOAuthService', () => ({ pipedriveOAuthService: { refreshAccessToken: state.connectorRefresh, getCurrentUser: state.identity } }))
vi.mock('../connectors/ConnectorDefinitionRepository', () => ({ ConnectorDefinitionRepository: class { async getPublishedByIdVisibleToTenant() { return state.definition } } }))
vi.mock('../connectors/ConnectorDefinitionCompiler', () => ({ parseConnectorDefinition: (value: unknown) => value }))
vi.mock('./EncryptionService', () => ({ encryptionService: {
  encrypt: vi.fn(async (value: string) => `TEST-cipher:${value}`),
  decrypt: vi.fn(async (value: string) => value.replace(/^TEST-cipher:/u, '')),
} }))
import { connectorAuthFingerprint } from '../connectors/ConnectorAuthFingerprint'
import { IntegrationAccountService } from './IntegrationAccountService'
import { OAuthReconnectRequiredError, OAUTH_RECONNECT_REQUIRED, isOAuthGrantRevoked } from './OAuthReconnectRequired'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const ACCOUNT = '33333333-3333-4333-8333-333333333333'
const databases: Kysely<any>[] = []
afterEach(async () => { for (const db of databases.splice(0)) await db.destroy() })
beforeEach(() => {
  vi.clearAllMocks()
  state.config.mockReset()
  state.refresh.mockReset()
  state.config.mockResolvedValue({ client_id: 'TEST-client', client_secret: 'TEST-secret', redirect_uri: 'https://test.example/callback' })
  state.refresh.mockResolvedValue({ access_token: 'TEST-new-access', expiry_date: Date.now() + 3600_000 })
})

function fixture() {
  const account = { id: ACCOUNT, tenant_id: TENANT, user_id: USER, provider: 'google',
    status: 'active', last_heartbeat_error: null, oauth_client_config_id: 'TEST-config',
    processing_lease_owner: 'TEST-worker', processing_lease_until: new Date() } as any
  const secret = { id: 'TEST-secret-row', integration_account_id: ACCOUNT, secret_kind: 'oauth2', scopes: [],
    expires_at: new Date(0), secret_ciphertext: 'TEST-cipher:' + JSON.stringify({ access_token: 'TEST-old-access', refresh_token: 'TEST-invalid-refresh' }) }
  const queries: CompiledQuery[] = []
  const events: string[] = []
  let releaseLock: (() => void) | undefined
  let held = false
  const waiting: Array<() => void> = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('pg_advisory_xact_lock')) {
      if (held) { events.push('wait'); await new Promise<void>(resolve => waiting.push(resolve)) }
      held = true
      events.push('lock')
      releaseLock = () => { held = false; waiting.shift()?.() }
      return { rows: [] }
    }
    if (query.sql.startsWith('select') && query.sql.includes('"integration_account"')) {
      return { rows: query.parameters.includes(TENANT) && query.parameters.includes(USER) && query.parameters.includes(ACCOUNT) ? [{ ...account }] : [] }
    }
    if (query.sql.startsWith('select') && query.sql.includes('"integration_secret"')) return { rows: [{ ...secret }] }
    if (query.sql.startsWith('update')) {
      const row = query.sql.includes('"integration_secret"') ? secret : account
      for (const match of query.sql.split(' where ')[0]!.matchAll(/"(\w+)" = \$(\d+)/gu)) {
        row[match[1]!] = query.parameters[Number(match[2]) - 1]
      }
      return { rows: [], numAffectedRows: 1n }
    }
    return { rows: [] }
  }, streamQuery: async function* () { throw new Error('unused') } }) as never
  driver.commitTransaction = async () => { events.push('commit'); releaseLock?.(); releaseLock = undefined }
  driver.rollbackTransaction = async () => { events.push('rollback'); releaseLock?.(); releaseLock = undefined }
  state.db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  databases.push(state.db)
  return { service: new IntegrationAccountService(), account, secret, queries, events }
}

it.each(['google', 'microsoft'])('commits %s rejected-grant state, clears the worker lease, and refuses stale retries', async provider => {
  const { service, account, secret, events, queries } = fixture()
  account.provider = provider
  const staleAccount = { ...account }
  const storedCredential = secret.secret_ciphertext
  state.refresh.mockRejectedValue(Object.assign(new Error('provider rejected the TEST grant'), { code: 'invalid_grant' }))
  await expect(service.getValidAccessToken(staleAccount)).rejects.toBeInstanceOf(OAuthReconnectRequiredError)
  expect(events.at(-1)).toBe('commit')
  expect(account).toMatchObject({ status: 'error', last_heartbeat_error: { code: OAUTH_RECONNECT_REQUIRED },
    processing_lease_owner: null, processing_lease_until: null })
  expect(secret.secret_ciphertext).toBe(storedCredential)
  await expect(service.getValidAccessToken(staleAccount)).rejects.toThrow('Posteingang nicht verfügbar: Konto neu verbinden')
  expect(state.refresh).toHaveBeenCalledTimes(1)
  expect(queries.find(q => q.sql.includes('pg_advisory_xact_lock'))?.parameters).toEqual([ACCOUNT])
  expect(queries.find(q => q.sql.startsWith('update "integration_account"'))?.parameters).toEqual(expect.arrayContaining([TENANT, USER, ACCOUNT]))
})

it('keeps the refresh token Microsoft rotates, so the connection does not expire after 90 days', async () => {
  const { service, account, secret } = fixture()
  account.provider = 'microsoft'
  state.refresh.mockResolvedValue({ access_token: 'TEST-new-access', refresh_token: 'TEST-rotated-refresh', expiry_date: Date.now() + 3600_000 })
  await service.getValidAccessToken({ ...account })
  expect(secret.secret_ciphertext).toContain('TEST-rotated-refresh')
})

it('waits on the account transaction, rereads the stored token, and coalesces two forced refreshes', async () => {
  const { service, account, events } = fixture()
  let finishRefresh!: () => void
  let started!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  state.refresh.mockImplementation(async () => {
    started()
    await new Promise<void>(resolve => { finishRefresh = resolve })
    return { access_token: 'TEST-new-access', expiry_date: Date.now() + 3600_000 }
  })
  const first = service.getValidAccessToken({ ...account }, { forceRefresh: true })
  await entered
  const second = service.getValidAccessToken({ ...account }, { forceRefresh: true })
  // Wait for the second SQL lock request, rather than timing the provider call.
  for (let i = 0; i < 100 && !events.includes('wait'); i++) await new Promise(resolve => setImmediate(resolve))
  expect(events).toContain('wait')
  expect(state.refresh).toHaveBeenCalledTimes(1)
  finishRefresh()
  await expect(Promise.all([first, second])).resolves.toEqual(['TEST-new-access', 'TEST-new-access'])
  expect(state.refresh).toHaveBeenCalledTimes(1)
  expect(events).toEqual(['lock', 'wait', 'commit', 'lock', 'commit'])
})

it.each(['google', 'microsoft'])('classifies a %s app secret failure before personal grant errors', async provider => {
  const { service, account } = fixture()
  account.provider = provider
  const code = provider + '_oauth_client_secret_invalid'
  state.refresh.mockRejectedValue(Object.assign(new Error('Failed to refresh access token: invalid_client'), { code }))
  const health = await (service as any).assessProviderCredentialHealth([account])
  expect(health).toMatchObject({ state: 'attention_required', action: 'review_config', code, message: null })
  expect(account.status).toBe('active')
  expect(account.last_heartbeat_error).toBeNull()
})

it('does not mark transient failures or invalid client configuration as a revoked account', async () => {
  const { service, account } = fixture()
  for (const code of ['server_error', 'invalid_client', 'temporarily_unavailable']) {
    state.refresh.mockRejectedValue(Object.assign(new Error('TEST provider unavailable'), { code }))
    await expect(service.getValidAccessToken(account)).rejects.toThrow('TEST provider unavailable')
    expect(account.status).toBe('active')
    expect(account.last_heartbeat_error).toBeNull()
  }
})

it('refuses foreign tenant or owner before decryption, provider configuration, or egress', async () => {
  const { service, account } = fixture()
  await expect(service.getValidAccessToken({ ...account, tenant_id: USER })).rejects.toThrow('Integration account unavailable')
  await expect(service.getValidAccessToken({ ...account, user_id: TENANT })).rejects.toThrow('Integration account unavailable')
  expect(state.config).not.toHaveBeenCalled()
  expect(state.refresh).not.toHaveBeenCalled()
})

it('permits explicit re-consent for rejected grants without making them active for sync', async () => {
  const { service, account } = fixture()
  account.status = 'error'
  account.last_heartbeat_error = { code: OAUTH_RECONNECT_REQUIRED }
  expect(await service.getOAuthReconnectAccount(TENANT, USER, 'google', ACCOUNT)).toMatchObject({ id: ACCOUNT, status: 'error' })
  expect(await service.getOAuthReconnectAccount(USER, USER, 'google', ACCOUNT)).toBeNull()
  account.status = 'revoked'
  expect(await service.getOAuthReconnectAccount(TENANT, USER, 'google', ACCOUNT)).toBeNull()
})

it('classifies only grant rejection markers, including wrapped provider errors', () => {
  for (const marker of ['invalid_grant', 'interaction_required', 'consent_required', 'aadsts50173']) {
    expect(isOAuthGrantRevoked(new Error(`Failed to refresh access token: ${marker}`))).toBe(true)
  }
  expect(isOAuthGrantRevoked(new Error('refresh temporarily unavailable'))).toBe(false)
})

// 11.8 S1: the connector path uses the same advisory-lock and committed error semantics.
function connectorFixture(provider: 'pipedrive' | 'hubspot' = 'hubspot') {
  const apiDomain = provider === 'hubspot' ? 'https://api.hubapi.com' : 'https://test.pipedrive.com'
  const scopes = provider === 'hubspot' ? ['crm.objects.contacts.read'] : ['base', 'deals:read', 'contacts:read']
  const account: any = { id: ACCOUNT, tenant_id: TENANT, user_id: null, provider: null,
    connector_key: provider, connector_definition_revision_id: 'TEST-definition',
    status: 'active', deleted_at: null, scope_type: 'tenant', provider_account_id: '123', provider_tenant_id: '123' }
  const config = { id: 'TEST-config', provider, version: 1, fingerprint: 'TEST-fingerprint',
    scope: 'tenant', is_active: true, secret_fingerprint: 'TEST-fingerprint' }
  state.config.mockResolvedValue(config)
  state.definition = { owner_scope: 'platform', connector_key: provider, manifest_json: {
    profile: 'managed', auth_profiles: [{ kind: 'oauth2', provider_profile: provider }], supported_owner_scopes: ['tenant'],
  } }
  const secret: any = { id: 'TEST-secret-row', scopes, expires_at: new Date(0),
    secret_ciphertext: 'TEST-cipher:' + JSON.stringify({ access_token: 'TEST-old-access', refresh_token: 'TEST-refresh' }),
    metadata: { oauth_provider: provider, oauth_client_config_id: config.id, oauth_client_config_version: 1,
      oauth_client_config_fingerprint: config.fingerprint, credential_revision: 1, token_material_revision: 1,
      api_domain: apiDomain, provider_account_id: '123', provider_tenant_id: '123' } }
  const fingerprint = connectorAuthFingerprint({ base_url: apiDomain, auth_mode: 'bearer',
    auth_header_name: null, auth_query_param_name: null, auth_value_template: null })
  const legacy = { canonical_account_id: ACCOUNT, base_url: apiDomain, status: 'connected', auth_mode: 'bearer',
    auth_state: 'verified', credential_api_key_id: null, credential_revision: 1, auth_verified_revision: 1,
    auth_config_fingerprint: fingerprint, auth_verified_config_fingerprint: fingerprint }
  const identity = { providerUserId: '123', providerCompanyId: '123', email: null }
  state.identity.mockResolvedValue(identity)
  state.connectorRefresh.mockReset()
  const refreshed = { accessToken: 'TEST-new-access', refreshToken: 'TEST-new-refresh', apiDomain, scopes,
    expiresAt: new Date(Date.now() + 3600_000), ...(provider === 'hubspot' ? { providerIdentity: identity } : {}) }
  state.connectorRefresh.mockResolvedValue(refreshed)
  const queries: CompiledQuery[] = []
  const events: string[] = []
  let held = false
  const waiting: Array<() => void> = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => {
    let ownsLock = false
    return { executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      if (query.sql.includes('pg_advisory_xact_lock')) {
        if (held) { events.push('wait'); await new Promise<void>(resolve => waiting.push(resolve)) }
        held = true; ownsLock = true; events.push('lock'); return { rows: [] }
      }
      if (query.sql.startsWith('select')) {
        if (query.sql.includes('"integration_account"')) return { rows: query.parameters.includes(TENANT) ? [{ ...account }] : [] }
        if (query.sql.includes('"integration_secret"')) return { rows: [{ ...secret }] }
        if (query.sql.includes('"uconnector_connection"')) return { rows: [legacy] }
        if (query.sql.includes('"integration_oauth_client_config"')) return { rows: [config] }
      }
      if (query.sql.startsWith('update')) {
        const row = query.sql.includes('"integration_secret"') ? secret : account
        for (const match of query.sql.split(' where ')[0]!.matchAll(/"(\w+)" = \$(\d+)/gu)) {
          let value = query.parameters[Number(match[2]) - 1]
          if (match[1] === 'metadata' && typeof value === 'string') value = JSON.parse(value)
          row[match[1]!] = value
        }
        return { rows: [{ id: row.id }], numAffectedRows: 1n }
      }
      return { rows: [] }
    }, streamQuery: async function* () { throw new Error('unused') },
    release: () => { if (ownsLock) { ownsLock = false; held = false; waiting.shift()?.() } } } as any
  }
  driver.commitTransaction = async connection => { events.push('commit'); (connection as any).release() }
  driver.rollbackTransaction = async connection => { events.push('rollback'); (connection as any).release() }
  state.db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  databases.push(state.db)
  return { service: new IntegrationAccountService(), account, secret, queries, events, refreshed,
    input: { tenantId: TENANT, connectionId: ACCOUNT, connectorKey: provider, providerProfile: provider } }
}

it.each(['hubspot', 'pipedrive'] as const)('11.8 refreshes %s through the pinned tenant profile and stores encrypted material', async provider => {
  const { service, input, secret, queries } = connectorFixture(provider)
  await expect(service.getValidConnectorOAuthCredential(input)).resolves.toMatchObject({ accessToken: 'TEST-new-access', credentialRevision: 1 })
  expect(secret.secret_ciphertext).toMatch(/^TEST-cipher:/u)
  expect(secret.metadata.token_material_revision).toBe(2)
  expect(new Date(secret.expires_at).getTime()).toBeGreaterThan(Date.now())
  expect(state.connectorRefresh).toHaveBeenCalledTimes(1)
  expect(queries.find(q => q.sql.includes('pg_advisory_xact_lock'))?.parameters).toEqual([ACCOUNT])
  expect(state.identity).toHaveBeenCalledTimes(provider === 'pipedrive' ? 1 : 0)
})

it('11.8 commits HubSpot invalid_grant as OAUTH_RECONNECT_REQUIRED and refuses a stale retry', async () => {
  const { service, input, secret, account, events } = connectorFixture()
  const original = secret.secret_ciphertext
  state.connectorRefresh.mockRejectedValue(Object.assign(new Error('TEST revoked grant'), { code: 'invalid_grant' }))
  await expect(service.getValidConnectorOAuthCredential(input)).rejects.toBeInstanceOf(OAuthReconnectRequiredError)
  expect(account).toMatchObject({ status: 'error', last_heartbeat_error: { code: OAUTH_RECONNECT_REQUIRED } })
  expect(events.at(-1)).toBe('commit')
  expect(secret.secret_ciphertext).toBe(original)
  await expect(service.getValidConnectorOAuthCredential(input)).rejects.toBeInstanceOf(OAuthReconnectRequiredError)
  expect(state.connectorRefresh).toHaveBeenCalledTimes(1)
})

it('11.8 serializes parallel HubSpot refreshes and reuses the first stored result', async () => {
  const { service, input, refreshed, events } = connectorFixture()
  let finish!: () => void
  let started!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  state.connectorRefresh.mockImplementation(async () => { started(); await new Promise<void>(resolve => { finish = resolve }); return refreshed })
  const first = service.getValidConnectorOAuthCredential(input)
  await entered
  const second = service.getValidConnectorOAuthCredential(input)
  for (let i = 0; i < 100 && !events.includes('wait'); i++) await new Promise(resolve => setImmediate(resolve))
  expect(events).toContain('wait')
  finish()
  await expect(Promise.all([first, second])).resolves.toHaveLength(2)
  expect(state.connectorRefresh).toHaveBeenCalledTimes(1)
})

it('11.8 refuses a foreign tenant and changed profile/config/scope before provider egress', async () => {
  const { service, input, secret } = connectorFixture()
  await expect(service.getValidConnectorOAuthCredential({ ...input, tenantId: USER })).rejects.toThrow('unavailable')
  secret.metadata.oauth_provider = 'pipedrive'
  await expect(service.getValidConnectorOAuthCredential(input)).rejects.toThrow('incomplete or inconsistent')
  secret.metadata.oauth_provider = 'hubspot'
  secret.scopes = ['crm.objects.contacts.write']
  await expect(service.getValidConnectorOAuthCredential(input)).rejects.toThrow('incomplete or inconsistent')
  expect(state.connectorRefresh).not.toHaveBeenCalled()
})
