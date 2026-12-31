import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  account: vi.fn(), definition: vi.fn(), resolve: vi.fn(), capability: vi.fn(), where: vi.fn(),
}))
vi.mock('../config/database', () => ({
  getDatabase: () => ({ selectFrom: () => {
    const query: any = { selectAll: () => query, where: (...args: any[]) => {
      mocks.where(...args)
      return query
    }, executeTakeFirst: mocks.account }
    return query
  } }),
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: any) => {
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.user = { id: '00000000-0000-4000-8000-000000000002' }
  },
  setProtectedResponseNoStore: vi.fn(),
}))
vi.mock('../middleware/settingsCapabilities', () => ({ workspaceCapabilityGranted: mocks.capability }))
vi.mock('../connectors/ConnectionRepository', () => ({ connectionRepository: { resolveHandle: mocks.resolve } }))
vi.mock('../connectors/ConnectorDefinitionRepository', () => ({
  ConnectorDefinitionRepository: class { getPublishedByIdVisibleToTenant = mocks.definition },
}))
vi.mock('../services/TenantApiKeyService', () => ({ tenantApiKeyService: {} }))
vi.mock('../services/uconnector/UniversalConnectorService', () => ({ universalConnectorService: {} }))
vi.mock('../services/IntegrationAccountService', () => ({ integrationAccountService: {} }))
vi.mock('../services/IntegrationSyncService', () => ({ integrationSyncService: {} }))

import { connectionsRoutes } from './connections'

const tenantId = '00000000-0000-4000-8000-000000000001'
const actorId = '00000000-0000-4000-8000-000000000002'
const connectionId = '00000000-0000-4000-8000-000000000003'
const revisionId = '00000000-0000-4000-8000-000000000004'

function account(patch: Record<string, unknown> = {}) {
  return { id: connectionId, provider: null, scope_type: 'tenant', user_id: null,
    connector_key: 'hubspot', connector_definition_revision_id: revisionId, status: 'active', ...patch }
}
function definition(provider = 'hubspot') {
  return { connector_key: provider, owner_scope: 'platform', manifest_json: {
    profile: 'managed', auth_profiles: [{ kind: 'oauth2', provider_profile: provider }],
  } }
}

describe('connection connect uses the pinned OAuth definition', () => {
  let app: ReturnType<typeof Fastify>
  beforeEach(async () => {
    vi.resetAllMocks()
    mocks.account.mockResolvedValue(account())
    mocks.definition.mockResolvedValue(definition())
    mocks.resolve.mockResolvedValue(account())
    mocks.capability.mockReturnValue(true)
    app = Fastify()
    await app.register(connectionsRoutes)
  })
  afterEach(async () => { await app.close() })
  const connect = () => app.inject({ method: 'POST', url: `/api/connections/${connectionId}/connect` })

  it.each(['hubspot', 'pipedrive'])('redirects %s through its existing OAuth start route', async (provider) => {
    mocks.account.mockResolvedValue(account({ connector_key: provider }))
    mocks.definition.mockResolvedValue(definition(provider))
    const response = await connect()
    expect(response.statusCode).toBe(303)
    expect(response.headers.location).toBe(`/api/connectors/oauth/${provider}/start?connection_id=${connectionId}`)
    expect(mocks.where).toHaveBeenCalledWith('tenant_id', '=', tenantId)
    expect(mocks.definition).toHaveBeenCalledWith(tenantId, revisionId)
    expect(mocks.capability).toHaveBeenCalledWith(expect.anything(), 'workspace.integration_credentials.manage')
    expect(mocks.resolve).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({ tenant_id: tenantId, principal: {
        kind: 'human', id: actorId, on_behalf_of_user_id: null,
      } }),
      handle: { kind: 'integration_account', id: connectionId }, use: 'manage',
    }))
  })

  it.each([
    null,
    { ...definition(), manifest_json: { profile: 'managed', auth_profiles: [{ kind: 'bearer' }] } },
    { ...definition(), connector_key: 'pipedrive' },
    { ...definition(), owner_scope: 'tenant' },
  ])('does not redirect an absent, non-OAuth or mismatched definition', async (pinned) => {
    mocks.definition.mockResolvedValue(pinned)
    const response = await connect()
    expect(response.statusCode).toBe(404)
    expect(response.headers.location).toBeUndefined()
    expect(mocks.resolve).not.toHaveBeenCalled()
  })

  it.each([
    { scope_type: 'user', user_id: actorId },
    { user_id: actorId },
    { connector_definition_revision_id: null },
    { status: 'revoked' },
  ])('does not redirect an ineligible connection', async (patch) => {
    mocks.account.mockResolvedValue(account(patch))
    const response = await connect()
    expect(response.statusCode).toBe(patch.scope_type === 'user' ? 409 : 404)
    expect(response.headers.location).toBeUndefined()
    expect(mocks.definition).not.toHaveBeenCalled()
  })

  it('denies a missing workspace capability before resolving the definition', async () => {
    mocks.capability.mockReturnValue(false)
    expect((await connect()).statusCode).toBe(404)
    expect(mocks.resolve).not.toHaveBeenCalled()
    expect(mocks.definition).not.toHaveBeenCalled()
  })

  it('does not redirect when manage access is denied', async () => {
    mocks.resolve.mockRejectedValue(new Error('denied'))
    const response = await connect()
    expect(response.statusCode).toBe(503)
    expect(response.headers.location).toBeUndefined()
    expect(mocks.definition).toHaveBeenCalledWith(tenantId, revisionId)
  })

  it.each(['google', 'microsoft'])('preserves the personal %s reconnect path', async (provider) => {
    mocks.account.mockResolvedValue(account({ provider, scope_type: 'user', user_id: actorId }))
    const response = await connect()
    expect(response.statusCode).toBe(303)
    expect(response.headers.location).toBe(`/api/integrations/${provider}/auth?reconnect_account_id=${connectionId}`)
    expect(mocks.definition).not.toHaveBeenCalled()
  })
})
