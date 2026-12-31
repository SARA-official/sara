import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ createSetupRun: vi.fn() }))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1') {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    request.tenantId = '11111111-1111-4111-8111-111111111111'
    request.user = {
      id: '22222222-2222-4222-8222-222222222222',
      email: 'operator@example.invalid',
      tenant_id: request.tenantId,
      tenant_role: 'admin',
    }
  },
}))
vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceIntegrationCredentials: async () => {},
}))
vi.mock('../services/uconnector/UniversalConnectorService', () => ({
  universalConnectorService: {},
}))
vi.mock('../services/uconnector/UniversalConnectorSetupAssistantService', () => ({
  universalConnectorSetupAssistantService: mocks,
}))

import { uconnectorRoutes } from './uconnector'

const apps: ReturnType<typeof Fastify>[] = []
const payload = {
  display_name: 'TEST 11.4 Public API',
  base_url: 'https://example.invalid/api',
  auth_mode: 'none',
}

async function buildApp() {
  const app = Fastify()
  apps.push(app)
  await app.register(uconnectorRoutes)
  return app
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.createSetupRun.mockResolvedValue({ id: 'test-setup-run' })
})

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
})

describe('uConnector setup-run authentication validation', () => {
  it('creates a keyless setup run without an API key', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/uconnector/setup-runs',
      headers: { 'x-test-user': '1' },
      payload,
    })

    expect(response.statusCode).toBe(201)
    expect(mocks.createSetupRun).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      payload
    )
  })

  it('rejects a supplied API key for a keyless setup run before service execution', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/uconnector/setup-runs',
      headers: { 'x-test-user': '1' },
      payload: { ...payload, api_key: 'TEST-NOT-A-CREDENTIAL' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ code: 'KEYLESS_CONNECTION_REJECTS_KEY' })
    expect(mocks.createSetupRun).not.toHaveBeenCalled()
  })

  it.each(['api_key_header', 'api_key_query', 'bearer', undefined])(
    'still requires an API key for a new connection with auth mode %s',
    async (authMode) => {
      const app = await buildApp()
      const response = await app.inject({
        method: 'POST',
        url: '/api/uconnector/setup-runs',
        headers: { 'x-test-user': '1' },
        payload: { ...payload, auth_mode: authMode },
      })

      expect(response.statusCode).toBe(400)
      expect(response.json()).toMatchObject({ code: 'INVALID_REQUEST' })
      expect(mocks.createSetupRun).not.toHaveBeenCalled()
    }
  )
})
