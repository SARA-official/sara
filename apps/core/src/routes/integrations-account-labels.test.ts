import Fastify from 'fastify'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  authenticated: true,
  list: vi.fn(),
  status: vi.fn(),
}))
vi.mock('../middleware/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../middleware/auth')>(),
  requireAuth: async (request: any, reply: any) => {
    if (!state.authenticated) return reply.status(401).send({ error: 'Unauthorized' })
    request.user = { id: 'actor', tenant_id: 'legacy-tenant' }
    request.tenantId = 'selected-tenant'
  },
}))
vi.mock('../services/IntegrationAccountService', () => ({
  integrationAccountService: { getActiveAccounts: state.list, getProviderStatus: state.status },
}))
vi.mock('./connections', () => ({ requestConnectionUseAuthorizer: vi.fn(), requestConnectorContext: vi.fn() }))
vi.mock('../services/ContactService', () => ({ contactService: {} }))
import { integrationRoutes } from './integrations'

const app = Fastify()
await app.register(integrationRoutes)
afterAll(() => app.close())
afterEach(() => { vi.clearAllMocks() })
beforeEach(() => { state.authenticated = true })

describe('stored integration labels', () => {
  it('uses the authenticated tenant and actor once, returns only labels and never computes provider status', async () => {
    state.list.mockResolvedValueOnce([
      { id: 'a1', provider: 'imap', account_label: 'Work', account_email: 'work@example.test', status: 'active', token: 'must-not-leave-service', capabilities: { private: true } },
      { id: 'a2', provider: 'google', account_label: null, account_email: 'other@example.test', status: 'active' },
    ])
    const response = await app.inject({ url: '/api/integrations/status?view=labels&tenant_id=foreign&user_id=foreign' })
    expect(response.statusCode).toBe(200)
    expect(state.list).toHaveBeenCalledTimes(1)
    expect(state.list).toHaveBeenCalledWith('selected-tenant', 'actor')
    expect(state.status).not.toHaveBeenCalled()
    expect(response.json().integrations.imap.accounts).toEqual([
      { id: 'a1', label: 'Work', email: 'work@example.test', status: 'active' },
    ])
    expect(response.json().integrations.microsoft.accounts).toEqual([])
    expect(response.body).not.toContain('must-not-leave-service')
    expect(response.body).not.toContain('capabilities')
  })
  it('denies anonymous requests without reading accounts', async () => {
    state.authenticated = false
    expect((await app.inject({ url: '/api/integrations/status?view=labels' })).statusCode).toBe(401)
    expect(state.list).not.toHaveBeenCalled()
  })
  it('reports a failed stored read as an error rather than an empty account list', async () => {
    state.list.mockRejectedValueOnce(new Error('Unavailable'))
    expect((await app.inject({ url: '/api/integrations/status?view=labels' })).statusCode).toBe(500)
    expect(state.status).not.toHaveBeenCalled()
  })
})
