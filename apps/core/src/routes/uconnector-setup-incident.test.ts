import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'

const mocks = vi.hoisted(() => ({
  createSetupRun: vi.fn(), listResources: vi.fn(), log: vi.fn(),
}))

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1') return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = '11111111-1111-4111-8111-111111111111'
    request.user = { id: '22222222-2222-4222-8222-222222222222',
      email: 'operator@example.invalid', tenant_id: request.tenantId, tenant_role: 'admin' }
  },
}))
vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceIntegrationCredentials: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-admin'] !== '1') return reply.status(403).send({ code: 'WORKSPACE_CAPABILITY_REQUIRED' })
  },
}))
vi.mock('./connections', () => ({ requestConnectorContext: vi.fn(), requestConnectionUseAuthorizer: vi.fn() }))
vi.mock('../services/IntegrationAccountService', () => ({ integrationAccountService: {} }))
vi.mock('../services/uconnector/UniversalConnectorService', () => ({
  universalConnectorService: { listResources: mocks.listResources },
}))
vi.mock('../services/uconnector/UniversalConnectorSetupAssistantService', () => ({
  universalConnectorSetupAssistantService: { createSetupRun: mocks.createSetupRun },
}))
vi.mock('./UconnectorWriteAuthorizationService', () => ({
  UconnectorWriteAuthorizationError: class extends Error {}, uconnectorWriteAuthorizationService: {},
}))

import { uconnectorRoutes } from './uconnector'

const connectionId = '33333333-3333-4333-8333-333333333333'
const headers = { 'x-test-user': '1', 'x-test-admin': '1' }
const input = { display_name: 'sevDesk', base_url: 'https://my.sevdesk.de/api/v1' }

async function withApp(run: (app: ReturnType<typeof Fastify>) => Promise<void>) {
  const app = Fastify()
  app.addHook('onRequest', async (request) => { request.log.error = mocks.log })
  await app.register(uconnectorRoutes)
  try { await run(app) } finally { await app.close() }
}

describe('uConnector setup and resource route incident contracts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.createSetupRun.mockResolvedValue({ connection: { id: connectionId }, run: { id: 'setup-1' } })
    mocks.listResources.mockResolvedValue([])
  })

  it('allows a stored credential reference while preserving every configured auth field', async () => {
    await withApp(async (app) => {
      const response = await app.inject({ method: 'POST', url: '/api/uconnector/setup-runs', headers,
        payload: { ...input, connection_id: connectionId, auth_mode: 'api_key_header',
          auth_header_name: 'Authorization', auth_value_template: 'Token {api_key}' } })
      expect(response.statusCode).toBe(201)
      expect(mocks.createSetupRun).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222', expect.objectContaining({
          connection_id: connectionId, auth_mode: 'api_key_header', auth_header_name: 'Authorization',
          auth_value_template: 'Token {api_key}',
        }))
      expect(mocks.createSetupRun.mock.calls[0][2].api_key).toBeUndefined()
      expect(mocks.createSetupRun.mock.calls[0][2].static_headers_json).toBeUndefined()
    })
  })

  it('requires a credential for a new connection before creating any state', async () => {
    await withApp(async (app) => {
      const response = await app.inject({ method: 'POST', url: '/api/uconnector/setup-runs', headers, payload: input })
      expect(response.statusCode).toBe(400)
      expect(mocks.createSetupRun).not.toHaveBeenCalled()
    })
  })

  it('retains authorization and tenant boundaries for setup creation', async () => {
    await withApp(async (app) => {
      const anonymous = await app.inject({ method: 'POST', url: '/api/uconnector/setup-runs', payload: input })
      const member = await app.inject({ method: 'POST', url: '/api/uconnector/setup-runs',
        headers: { 'x-test-user': '1' }, payload: { ...input, api_key: 'synthetic-test-key' } })
      expect(anonymous.statusCode).toBe(401)
      expect(member.statusCode).toBe(403)
      expect(mocks.createSetupRun).not.toHaveBeenCalled()
    })
  })

  it.each([['', false], ['?include_superseded=false', false], ['?include_superseded=true', true]])(
    'passes an explicit resource history flag for %s', async (query, includeSuperseded) => {
      await withApp(async (app) => {
        const response = await app.inject({ method: 'GET', url: `/api/uconnector/connections/${connectionId}/resources${query}`, headers })
        expect(response.statusCode).toBe(200)
        expect(mocks.listResources).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', connectionId,
          { include_superseded: includeSuperseded })
      })
    }
  )

  it('rejects an invalid history flag before listing resources', async () => {
    await withApp(async (app) => {
      const response = await app.inject({ method: 'GET', url: `/api/uconnector/connections/${connectionId}/resources?include_superseded=1`, headers })
      expect(response.statusCode).toBe(400)
      expect(mocks.listResources).not.toHaveBeenCalled()
    })
  })

  it.each(['CONNECTION_REVISION_CONFLICT', 'DISCOVERY_PROPOSAL_STALE', 'RESOURCE_DISCOVERY_SUPERSEDED',
    'RESOURCE_OPERATION_SUPERSEDED', 'DISCOVERY_CONFIGURATION_CHANGED', 'DISCOVERY_SUPERSEDED'])(
    'reports %s as a recoverable conflict instead of an internal server failure', async (code) => {
      mocks.listResources.mockRejectedValueOnce(Object.assign(new Error('Discovery changed; reload and review.'), { code, statusCode: 409 }))
      await withApp(async (app) => {
        const response = await app.inject({ method: 'GET', url: `/api/uconnector/connections/${connectionId}/resources`, headers })
        expect(response.statusCode).toBe(409)
        expect(response.json()).toEqual({ error: 'Discovery changed; reload and review.', code })
      })
    }
  )

  it('keeps useful error diagnostics while redacting a synthetic credential from logs and HTTP', async () => {
    const syntheticSecret = 'synthetic-test-key-never-live'
    mocks.createSetupRun.mockRejectedValueOnce(new Error(`Invalid upstream api_key=${syntheticSecret}`))
    await withApp(async (app) => {
      const response = await app.inject({ method: 'POST', url: '/api/uconnector/setup-runs', headers,
        payload: { ...input, connection_id: connectionId } })
      expect(response.statusCode).toBe(400)
      expect(response.body).toContain('[redacted]')
      expect(response.body).not.toContain(syntheticSecret)
      expect(mocks.log).toHaveBeenCalledWith(expect.objectContaining({
        err: expect.objectContaining({ name: 'Error', message: expect.stringContaining('Invalid upstream') }),
      }), 'Failed to create uConnector setup run')
      expect(JSON.stringify(mocks.log.mock.calls)).not.toContain(syntheticSecret)
    })
  })
})
