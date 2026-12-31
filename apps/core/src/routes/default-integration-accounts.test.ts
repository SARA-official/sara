import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { authState } = vi.hoisted(() => ({
  authState: { userId: 'user-1', tenantId: 'tenant-1' } as {
    userId?: string
    tenantId?: string
  },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    request.user = authState.userId
      ? ({ id: authState.userId, tenant_id: authState.tenantId } as FastifyRequest['user'])
      : undefined
    request.tenantId = authState.tenantId
  },
}))

import { defaultIntegrationAccountRoutes } from './default-integration-accounts'

function settings() {
  return {
    schema: 'sara.integration-default-accounts.v1',
    defaults: {
      calendar: { account_id: null, state: 'unset' },
      mail: { account_id: null, state: 'unset' },
      board: { board_id: null, state: 'unset' },
    },
    accounts: { calendar: [], mail: [] },
    boards: [],
  }
}

async function buildApp(service: {
  getSettings: ReturnType<typeof vi.fn>
  updateSettings: ReturnType<typeof vi.fn>
}) {
  const app = Fastify()
  app.decorateRequest('user', undefined)
  app.decorateRequest('tenantId', undefined)
  await app.register(async (instance) =>
    defaultIntegrationAccountRoutes(instance, { service: service as never })
  )
  return app
}

describe('defaultIntegrationAccountRoutes', () => {
  let app: Awaited<ReturnType<typeof buildApp>>
  const service = { getSettings: vi.fn(), updateSettings: vi.fn() }

  beforeEach(async () => {
    vi.clearAllMocks()
    authState.userId = 'user-1'
    authState.tenantId = 'tenant-1'
    service.getSettings.mockResolvedValue(settings())
    service.updateSettings.mockResolvedValue(settings())
    app = await buildApp(service)
  })

  afterEach(async () => {
    await app.close()
  })

  it('reads defaults for the authenticated tenant and user', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/integrations/default-accounts' })

    expect(response.statusCode).toBe(200)
    expect(service.getSettings).toHaveBeenCalledWith('tenant-1', 'user-1')
  })

  it('updates only the provided defaults and ignores client-supplied owner identifiers', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/integrations/default-accounts',
      payload: {
        tenant_id: 'foreign-tenant',
        user_id: 'foreign-user',
        mail_account_id: '00000000-0000-4000-8000-000000000003',
        default_board_id: '00000000-0000-4000-8000-000000000004',
      },
    })

    expect(response.statusCode).toBe(400)
    expect(service.updateSettings).not.toHaveBeenCalled()

    const valid = await app.inject({
      method: 'PATCH',
      url: '/api/integrations/default-accounts',
      payload: {
        mail_account_id: '00000000-0000-4000-8000-000000000003',
        default_board_id: '00000000-0000-4000-8000-000000000004',
      },
    })

    expect(valid.statusCode).toBe(200)
    expect(service.updateSettings).toHaveBeenCalledWith('tenant-1', 'user-1', {
      mail_account_id: '00000000-0000-4000-8000-000000000003',
      default_board_id: '00000000-0000-4000-8000-000000000004',
    })
  })

  it('rejects empty and malformed patches', async () => {
    const empty = await app.inject({
      method: 'PATCH',
      url: '/api/integrations/default-accounts',
      payload: {},
    })
    const malformed = await app.inject({
      method: 'PATCH',
      url: '/api/integrations/default-accounts',
      payload: { calendar_account_id: 'not-an-id' },
    })

    expect(empty.statusCode).toBe(400)
    expect(malformed.statusCode).toBe(400)
    expect(service.updateSettings).not.toHaveBeenCalled()
  })
})
