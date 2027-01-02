import { createHmac } from 'node:crypto'
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  tenantContext: vi.fn(),
  definition: vi.fn(), resolve: vi.fn(), effectiveConfig: vi.fn(), createIntent: vi.fn(), consumeIntent: vi.fn(),
  exchange: vi.fn(), store: vi.fn(), authorizationUrl: vi.fn(), mapping: vi.fn(),
}))

vi.mock('../config/database', () => ({ getDatabase: () => ({ selectFrom: () => { const query: any = { select: () => query, where: () => query, executeTakeFirst: mocks.mapping }; return query } }) }))
vi.mock('../connectors/ConnectionRepository', () => ({ connectionRepository: { resolveHandle: mocks.resolve } }))
vi.mock('../connectors/ConnectorDefinitionRepository', () => ({
  ConnectorDefinitionRepository: class { getPublishedByIdVisibleToTenant = mocks.definition },
  summarizeConnectorDefinition: vi.fn(),
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: vi.fn(async (request: any) => { request.tenantId = '00000000-0000-4000-8000-000000000001'; request.user = { id: '00000000-0000-4000-8000-000000000002' } }),
  setProtectedResponseNoStore: vi.fn(),
}))
vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceIntegrationCredentials: vi.fn(async () => {}),
}))
vi.mock('../services/IntegrationAccountService', () => ({ integrationAccountService: { storeConnectorOAuthGrant: mocks.store } }))
vi.mock('../services/IntegrationSyncProfileService', () => ({ integrationSyncProfileService: { createConnectorConnectIntent: mocks.createIntent, consumeConnectorConnectIntent: mocks.consumeIntent } }))
vi.mock('../services/OAuthClientConfigService', () => ({
  oauthClientConfigService: { getEffectiveConfigById: mocks.getConfig, getEffectiveConfig: mocks.effectiveConfig },
}))
vi.mock('../services/PipedriveOAuthService', () => ({
  pipedriveOAuthService: { buildAuthorizationUrl: mocks.authorizationUrl, exchangeAuthorizationCode: mocks.exchange },
  PIPEDRIVE_OAUTH_DEFAULT_SCOPES: [],
}))
vi.mock('../services/DatabaseTenantContext', () => ({
  runWithDatabaseTenantContext: mocks.tenantContext,
}))
vi.mock('../utils/publicUrls', () => ({
  getPublicAppUrl: () => 'https://demo.hosted-sara.example',
  resolveOAuthRedirectUri: (value: string) => value,
}))
vi.mock('./connections', () => ({ requestConnectorContext: () => ({ tenant_id: '00000000-0000-4000-8000-000000000001', principal: { kind: 'human', id: '00000000-0000-4000-8000-000000000002', on_behalf_of_user_id: null } }) }))

import { createOAuthBrowserBinding } from '../utils/oauthBrowserBinding'
import { connectorCatalogRoutes } from './connectors'

const signingSecret = 'test-only-pipedrive-state-signing-secret'
const uuidFields = [
  'tenantId', 'userId', 'connectionId', 'legacyConnectionId',
  'oauthClientConfigId', 'connectIntentId',
] as const

function signedState(state: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(state)).toString('base64url')
  const signature = createHmac('sha256', signingSecret).update(payload).digest('base64url')
  return `${payload}.${signature}`
}

describe('Pipedrive OAuth callback state boundary', () => {
  let app: ReturnType<typeof Fastify>
  let state: Record<string, unknown>
  let cookie: string

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.stubEnv('OAUTH_STATE_SECRET', signingSecret)
    mocks.getConfig.mockResolvedValue(null)
    mocks.tenantContext.mockImplementation(async (_context, callback) => callback())
    const binding = createOAuthBrowserBinding('pipedrive')
    cookie = `${binding.cookieName}=${binding.cookieValue}`
    state = {
      ...Object.fromEntries(uuidFields.map((field, index) => [
        field, `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      ])),
      expectedConfigRevision: 1,
      oauthClientConfigVersion: 1,
      redirectUri: 'https://demo.hosted-sara.example/api/connectors/oauth/pipedrive/callback',
      browserBindingFlowId: binding.flowId,
      browserBindingDigest: binding.digest,
      exp: Date.now() + 60_000,
    }
    app = Fastify()
    await app.register(connectorCatalogRoutes)
  })

  afterEach(async () => {
    await app.close()
    vi.unstubAllEnvs()
  })

  function callback(token = signedState(state), browserCookie = cookie) {
    return app.inject({
      method: 'GET',
      url: `/api/connectors/oauth/pipedrive/callback?${new URLSearchParams({ state: token, error: 'access_denied' })}`,
      headers: { cookie: browserCookie },
    })
  }

  it('completes the HubSpot start and callback with the pinned profile/config/intent', async () => {
    const account = { id: state.connectionId, provider: null, scope_type: 'tenant', user_id: null,
      connector_key: 'hubspot', connector_definition_revision_id: 'TEST-revision', config_revision: 1, status: 'active' }
    const config = { id: state.oauthClientConfigId, version: 1, provider: 'hubspot', scope: 'tenant',
      redirect_uri: 'https://demo.hosted-sara.example/api/connectors/oauth/hubspot/callback' }
    mocks.resolve.mockResolvedValue(account)
    mocks.definition.mockResolvedValue({ connector_key: 'hubspot', owner_scope: 'platform',
      manifest_json: { profile: 'managed', auth_profiles: [{ kind: 'oauth2', provider_profile: 'hubspot' }] } })
    mocks.mapping.mockResolvedValue({ id: state.legacyConnectionId })
    mocks.effectiveConfig.mockResolvedValue(config)
    mocks.createIntent.mockResolvedValue({ id: state.connectIntentId })
    mocks.authorizationUrl.mockImplementation(({ state }) => `https://app.hubspot.com/oauth/authorize?state=${encodeURIComponent(state)}`)
    const start = await app.inject({ method: 'GET', url: `/api/connectors/oauth/hubspot/start?connection_id=${account.id}` })
    expect(start.statusCode).toBe(200)
    expect(mocks.effectiveConfig).toHaveBeenCalledWith(state.tenantId, 'hubspot')
    expect(mocks.authorizationUrl).toHaveBeenCalledWith(expect.objectContaining({ scopes: ['crm.objects.contacts.read'] }))
    const token = new URL(start.json().url).searchParams.get('state')!
    const issuedState = JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString())
    expect(issuedState).toMatchObject({ providerProfile: 'hubspot', connectorKey: 'hubspot', connectionId: account.id })
    const issuedCookie = String(start.headers['set-cookie']).split(';')[0]!
    expect(start.headers['set-cookie']).toContain('Path=/api/connectors/oauth/hubspot/callback')
    mocks.getConfig.mockResolvedValue(config)
    mocks.consumeIntent.mockResolvedValue({ status: 'consumed', payload: {
      connectionId: account.id, expectedConfigRevision: 1, oauthClientConfigId: config.id, oauthClientConfigVersion: 1,
    } })
    mocks.exchange.mockResolvedValue({ accessToken: 'TEST-access', refreshToken: 'TEST-refresh',
      scopes: ['crm.objects.contacts.read'], apiDomain: 'https://api.hubapi.com', expiresAt: new Date(),
      providerIdentity: { providerUserId: '123', providerCompanyId: '123', email: null } })
    const response = await app.inject({ method: 'GET',
      url: `/api/connectors/oauth/hubspot/callback?${new URLSearchParams({ state: token, code: 'TEST-code' })}`,
      headers: { cookie: issuedCookie } })
    expect(response.statusCode).toBe(302)
    expect(response.headers.location).toContain('hubspot_connected')
    expect(mocks.store).toHaveBeenCalledWith(expect.objectContaining({ providerProfile: 'hubspot', connectorKey: 'hubspot',
      tenantId: state.tenantId, connectionId: account.id, oauthClientConfigId: config.id, providerAccountId: '123' }))
    expect(mocks.consumeIntent).toHaveBeenCalledWith(expect.objectContaining({ connectorKey: 'hubspot', intentId: state.connectIntentId }))
  })

  it('accepts the HubSpot profile with its own browser cookie', async () => {
    const binding = createOAuthBrowserBinding('hubspot')
    state.providerProfile = 'hubspot'
    state.connectorKey = 'hubspot'
    state.browserBindingFlowId = binding.flowId
    state.browserBindingDigest = binding.digest
    const response = await app.inject({
      method: 'GET',
      url: `/api/connectors/oauth/hubspot/callback?${new URLSearchParams({ state: signedState(state), error: 'access_denied' })}`,
      headers: { cookie: `${binding.cookieName}=${binding.cookieValue}` },
    })
    expect(response.statusCode).toBe(302)
    expect(mocks.getConfig).toHaveBeenCalledWith(state.tenantId, 'hubspot', state.oauthClientConfigId)
  })

  it('rejects a signed state replayed on another connector before reading any credentials', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/connectors/oauth/hubspot/callback?${new URLSearchParams({ state: signedState(state) })}`,
      headers: { cookie },
    })
    expect(response.headers.location).toContain('invalid_oauth_state')
    expect(mocks.getConfig).not.toHaveBeenCalled()
  })

  it('accepts valid signed UUIDs and browser binding before checking persisted configuration', async () => {
    const response = await callback()
    expect(response.statusCode).toBe(302)
    expect(response.headers.location).toContain('pipedrive_oauth_config_changed')
    expect(mocks.getConfig).toHaveBeenCalledWith(state.tenantId, 'pipedrive', state.oauthClientConfigId)
    expect(mocks.tenantContext).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: state.tenantId, userId: state.userId, isPlatformAdmin: false,
    }), expect.any(Function))
  })

  it.each(uuidFields)('rejects a signed malformed %s before entering tenant context', async (field) => {
    state[field] = 'invalid-id'
    const response = await callback()
    expect(response.headers.location).toContain('invalid_oauth_state')
    expect(mocks.tenantContext).not.toHaveBeenCalled()
  })

  it.each(['expired', 'tampered', 'missing-browser-binding'] as const)(
    'rejects %s state before entering tenant context', async (failure) => {
      if (failure === 'expired') state.exp = Date.now() - 1
      let token = signedState(state)
      if (failure === 'tampered') {
        const payload = Buffer.from(JSON.stringify({ ...state, expectedConfigRevision: 2 })).toString('base64url')
        token = `${payload}.${token.split('.')[1]}`
      }
      const response = await callback(token, failure === 'missing-browser-binding' ? '' : cookie)
      expect(response.headers.location).toContain('invalid_oauth_state')
      expect(mocks.tenantContext).not.toHaveBeenCalled()
      expect(mocks.getConfig).not.toHaveBeenCalled()
    }
  )
})
