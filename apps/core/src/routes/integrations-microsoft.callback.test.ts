import Fastify, { type FastifyRequest } from 'fastify'
import { expect, it, vi } from 'vitest'
import { microsoftIntegrationRoutes } from './integrations-microsoft'

const fixture = vi.hoisted(() => ({
  account: { id: 'existing', provider_account_id: 'external', config_revision: 3 },
  profile: { initial_sync_products: ['email'], periodic_sync_products: ['contacts'] },
  retained: ['calendar', 'email'],
  exchange: vi.fn(async () => ({})),
  rejected: vi.fn(async (_intent: unknown, cause: unknown) => { throw cause }),
  schedule: vi.fn(),
  sync: vi.fn(async () => ({})),
  config: { id: 'config', version: 2, redirect_uri: 'https://example.test/callback' },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest) => {
    Object.assign(request, { user: { id: 'viewer' }, tenantId: 'workspace' })
  },
}))
vi.mock('../services/OAuthClientConfigService', () => ({
  oauthClientConfigService: {
    getEffectiveConfig: async () => fixture.config,
    getEffectiveConfigById: async () => fixture.config,
  },
}))
vi.mock('../services/MicrosoftAuthService', () => ({
  MICROSOFT_SCOPES: { ALL: [] },
  createMicrosoftAuthService: () => ({
    getAuthUrl: (state: string) => 'https://example.test/?state=' + state,
    exchangeCodeForTokens: fixture.exchange,
    getUserInfo: async () => ({ id: fixture.account.provider_account_id }),
  }),
}))
vi.mock('../services/IntegrationAccountService', () => ({
  integrationAccountService: {
    getOAuthReconnectAccount: async () => fixture.account,
    upsertOAuthAccount: async () => ({ account: fixture.account, wasCreated: false }),
    getAccountAutoSyncProducts: () => fixture.retained,
    updateAccountAutoSyncProducts: fixture.schedule,
  },
}))
vi.mock('../services/IntegrationSyncProfileService', () => ({
  integrationSyncProfileService: {
    getProfile: async () => fixture.profile,
    createConnectIntent: async () => ({ id: 'intent' }),
    recordRejectedAppSecret: fixture.rejected,
    consumeConnectIntent: async () => ({ id: 'intent', payload: { profile: fixture.profile } }),
    upsertProfile: async () => fixture.profile,
  },
}))
vi.mock('../services/IntegrationSyncService', () => ({
  integrationSyncService: { buildRequestFromProfile: () => ({}), runProviderSync: fixture.sync },
}))

it('returns from a bound Microsoft reconnect with the existing products and schedules sync now', async () => {
  const app = Fastify()
  try {
    await app.register(microsoftIntegrationRoutes)
    const redirect = 'http://localhost:3000/settings/integrations?success=microsoft_connected'
    const auth = await app.inject({
      method: 'GET', url: '/api/integrations/microsoft/auth', query: { account_id: 'existing', redirect },
    })
    expect(auth.statusCode).toBe(200)
    const state = new URL(auth.json().url).searchParams.get('state')!
    const url = '/api/integrations/microsoft/callback'
    const query = { state, code: 'fixture' }
    const unbound = await app.inject({ method: 'GET', url, query })
    expect(unbound.headers.location).toContain('invalid_oauth_state')
    expect(fixture.schedule).not.toHaveBeenCalled()
    const before = Date.now()
    const result = await app.inject({
      method: 'GET', url, query, headers: { cookie: String(auth.headers['set-cookie']).split(';')[0] },
    })
    expect(result.statusCode).toBe(302)
    expect(result.headers.location).toBe(redirect)
    expect(fixture.schedule).toHaveBeenCalledWith({
      tenantId: 'workspace', userId: 'viewer', provider: 'microsoft', accountId: 'existing',
      products: ['calendar', 'email'], nextSyncAt: expect.any(Date),
    })
    const next = fixture.schedule.mock.calls[0][0].nextSyncAt.getTime()
    expect(next).toBeGreaterThanOrEqual(before)
    expect(next).toBeLessThanOrEqual(Date.now())
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(fixture.sync).toHaveBeenCalledWith(expect.objectContaining({
      trigger: 'reconnect_resume', connectedAccountId: 'existing',
    }))
  } finally {
    await app.close()
  }
})

it('records a provider refusal on the consumed attempt even before a first account exists', async () => {
  const app = Fastify()
  try {
    await app.register(microsoftIntegrationRoutes)
    const auth = await app.inject({ method: 'GET', url: '/api/integrations/microsoft/auth' })
    const state = new URL(auth.json().url).searchParams.get('state')!
    const cause = { code: 'microsoft_oauth_client_secret_invalid' }
    fixture.exchange.mockRejectedValueOnce(cause)
    const result = await app.inject({
      method: 'GET', url: '/api/integrations/microsoft/callback', query: { state, code: 'fixture' },
      headers: { cookie: String(auth.headers['set-cookie']).split(';')[0] },
    })
    expect(result.headers.location).toContain(cause.code)
    expect(fixture.rejected).toHaveBeenCalledWith(expect.objectContaining({ id: 'intent' }), cause)
  } finally {
    await app.close()
  }
})
