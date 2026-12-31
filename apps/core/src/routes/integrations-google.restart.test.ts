import Fastify from 'fastify'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const fixtures = vi.hoisted(() => ({
  authenticated: true,
  tenantId: 'owned-tenant',
  userId: 'owned-user',
  account: {
    id: 'owned-account', tenantId: 'owned-tenant', userId: 'owned-user', status: 'active',
  },
  getActiveAccount: vi.fn(),
  restart: vi.fn(),
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!fixtures.authenticated) return reply.status(401).send({ error: 'Unauthorized' })
    request.user = { id: fixtures.userId, tenant_id: 'untrusted-user-fallback' }
    request.tenantId = fixtures.tenantId
  },
}))
vi.mock('../services/IntegrationAccountService', () => ({
  integrationAccountService: {
    getActiveAccount: fixtures.getActiveAccount,
    setHeartbeatSyncForAccount: fixtures.restart,
  },
}))
vi.mock('../services/GoogleAuthService', () => ({ createGoogleAuthService: vi.fn() }))
vi.mock('../services/OAuthClientConfigService', () => ({ oauthClientConfigService: {} }))
vi.mock('../services/IntegrationSyncProfileService', () => ({ integrationSyncProfileService: {} }))
vi.mock('../services/IntegrationSyncService', () => ({ integrationSyncService: {} }))

import { googleIntegrationRoutes } from './integrations-google'

const app = Fastify()
beforeEach(() => {
  vi.clearAllMocks()
  fixtures.authenticated = true
  fixtures.tenantId = 'owned-tenant'
  fixtures.userId = 'owned-user'
  fixtures.account.status = 'active'
  fixtures.restart.mockResolvedValue(undefined)
  fixtures.getActiveAccount.mockImplementation(async (tenantId, userId, provider, accountId) => {
    const account = fixtures.account
    return tenantId === account.tenantId && userId === account.userId &&
      provider === 'google' && accountId === account.id && account.status === 'active'
      ? account : null
  })
})
afterAll(async () => { await app.close() })

await app.register(googleIntegrationRoutes)

function restart(payload?: Record<string, string>) {
  return app.inject({
    method: 'POST', url: '/api/integrations/google/accounts/owned-account/restart', payload,
  })
}

describe('Google account sync restart authorization', () => {
  it('rejects unauthenticated requests before looking up an account', async () => {
    fixtures.authenticated = false
    expect((await restart()).statusCode).toBe(401)
    expect(fixtures.getActiveAccount).not.toHaveBeenCalled()
    expect(fixtures.restart).not.toHaveBeenCalled()
  })

  it.each(['user', 'tenant', 'inactive'])('denies a %s scope mismatch', async (scope) => {
    if (scope === 'user') fixtures.userId = 'foreign-user'
    if (scope === 'tenant') fixtures.tenantId = 'foreign-tenant'
    if (scope === 'inactive') fixtures.account.status = 'disconnected'
    expect((await restart()).statusCode).toBe(404)
    expect(fixtures.getActiveAccount).toHaveBeenCalledWith(
      fixtures.tenantId, fixtures.userId, 'google', 'owned-account'
    )
    expect(fixtures.restart).not.toHaveBeenCalled()
  })

  it('dispatches the owned active account using verified actor scope and a server-owned reset', async () => {
    const response = await restart({ tenantId: 'foreign-tenant', userId: 'foreign-user' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ success: true, scheduled: true })
    expect(fixtures.restart).toHaveBeenCalledTimes(1)
    expect(fixtures.restart).toHaveBeenCalledWith({
      tenantId: 'owned-tenant', userId: 'owned-user', provider: 'google',
      accountId: 'owned-account', enabled: true, resetSyncTokens: true,
    })
  })

  it('returns the stable busy response without exposing internal details', async () => {
    fixtures.restart.mockRejectedValue(Object.assign(new Error('private fixture detail'), {
      code: 'SYNC_BUSY', statusCode: 409,
    }))
    const response = await restart()
    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({ error: 'SYNC_BUSY' })
    expect(response.body).not.toContain('private fixture detail')
  })

  it('contains unexpected errors behind a stable code', async () => {
    fixtures.restart.mockRejectedValue(new Error('private fixture detail'))
    const response = await restart()
    expect(response.statusCode).toBe(500)
    expect(response.json()).toEqual({ error: 'GOOGLE_SYNC_RESTART_FAILED' })
  })
})
