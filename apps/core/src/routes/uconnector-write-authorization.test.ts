import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'

const mocks = vi.hoisted(() => ({
  updateConnection: vi.fn(),
  getConnection: vi.fn(),
  proposeWritePayload: vi.fn(),
  compareAndSet: vi.fn(),
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1') {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const tenantRole = request.headers['x-test-admin'] === '1' ? 'admin' : 'user'
    request.tenantId = tenantId
    request.tenantRole = tenantRole
    request.user = {
      id: '22222222-2222-4222-8222-222222222222',
      email: 'operator@example.invalid',
      tenant_id: tenantId,
      tenant_role: tenantRole,
    }
  },
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceIntegrationCredentials: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-admin'] !== '1') {
      return reply.status(403).send({
        error: 'Workspace capability required',
        code: 'WORKSPACE_CAPABILITY_REQUIRED',
      })
    }
  },
}))

vi.mock('../services/uconnector/UniversalConnectorService', () => ({
  universalConnectorService: new Proxy(
    {
      updateConnection: mocks.updateConnection,
      getConnection: mocks.getConnection,
      proposeWritePayload: mocks.proposeWritePayload,
    },
    {
      get(target, property) {
        if (property in target) return target[property as keyof typeof target]
        return vi.fn()
      },
    }
  ),
}))

vi.mock('../services/uconnector/UniversalConnectorSetupAssistantService', () => ({
  universalConnectorSetupAssistantService: new Proxy({}, { get: () => vi.fn() }),
}))

vi.mock('./UconnectorWriteAuthorizationService', () => ({
  UconnectorWriteAuthorizationError: class extends Error {
    constructor(
      public readonly code: string,
      message: string,
      public readonly statusCode: number
    ) {
      super(message)
    }
  },
  uconnectorWriteAuthorizationService: { compareAndSet: mocks.compareAndSet },
}))

import { uconnectorRoutes } from './uconnector'

const connectionId = '33333333-3333-4333-8333-333333333333'

async function buildApp() {
  const app = Fastify()
  await app.register(uconnectorRoutes)
  return app
}

describe('uConnector write authorization route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.updateConnection.mockResolvedValue({ id: connectionId, display_name: 'Updated' })
    mocks.getConnection.mockResolvedValue({
      id: connectionId,
      write_access: { enabled: true, revision: 4 },
    })
    mocks.compareAndSet.mockResolvedValue({ changed: true, revision: 4 })
    mocks.proposeWritePayload.mockResolvedValue({ operation_role: 'create' })
  })

  it('rejects ordinary members from tenant-wide connection updates', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/uconnector/connections/${connectionId}`,
      headers: { 'x-test-user': '1' },
      payload: { display_name: 'Updated' },
    })

    expect(response.statusCode).toBe(403)
    expect(mocks.updateConnection).not.toHaveBeenCalled()
    expect(mocks.compareAndSet).not.toHaveBeenCalled()
    await app.close()
  })

  it('allows workspace administrators to update tenant-wide connection settings', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/uconnector/connections/${connectionId}`,
      headers: { 'x-test-user': '1', 'x-test-admin': '1' },
      payload: { display_name: 'Updated' },
    })

    expect(response.statusCode).toBe(200)
    expect(mocks.updateConnection).toHaveBeenCalledOnce()
    expect(mocks.compareAndSet).not.toHaveBeenCalled()
    await app.close()
  })

  it('keeps governed data-plane write proposals on their existing authenticated policy', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: `/api/uconnector/connections/${connectionId}/resources/deals/write-proposal`,
      headers: { 'x-test-user': '1' },
      payload: { operation_role: 'create', intent: 'Create the reviewed deal' },
    })

    expect(response.statusCode).toBe(200)
    expect(mocks.proposeWritePayload).toHaveBeenCalledOnce()
    await app.close()
  })

  it('rejects write authorization changes from non-admin tenant members', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/uconnector/connections/${connectionId}`,
      headers: { 'x-test-user': '1' },
      payload: { writes_enabled: true, expected_write_authorization_revision: 3 },
    })

    expect(response.statusCode).toBe(403)
    expect(mocks.compareAndSet).not.toHaveBeenCalled()
    expect(mocks.updateConnection).not.toHaveBeenCalled()
    await app.close()
  })

  it('requires an exact expected revision and rejects mixed write/non-write patches', async () => {
    const app = await buildApp()
    const missing = await app.inject({
      method: 'PATCH',
      url: `/api/uconnector/connections/${connectionId}`,
      headers: { 'x-test-user': '1', 'x-test-admin': '1' },
      payload: { writes_enabled: true },
    })
    const mixed = await app.inject({
      method: 'PATCH',
      url: `/api/uconnector/connections/${connectionId}`,
      headers: { 'x-test-user': '1', 'x-test-admin': '1' },
      payload: {
        display_name: 'Changed too',
        writes_enabled: true,
        expected_write_authorization_revision: 3,
      },
    })

    expect(missing.statusCode).toBe(400)
    expect(mixed.statusCode).toBe(400)
    expect(mocks.compareAndSet).not.toHaveBeenCalled()
    expect(mocks.updateConnection).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns conflict for a stale revision without modifying connection state', async () => {
    const app = await buildApp()
    const ErrorType = (await import('./UconnectorWriteAuthorizationService'))
      .UconnectorWriteAuthorizationError
    mocks.compareAndSet.mockRejectedValue(
      new ErrorType('WRITE_AUTHORIZATION_REVISION_CONFLICT', 'Revision changed.', 409)
    )
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/uconnector/connections/${connectionId}`,
      headers: { 'x-test-user': '1', 'x-test-admin': '1' },
      payload: { writes_enabled: true, expected_write_authorization_revision: 3 },
    })

    expect(response.statusCode).toBe(409)
    expect(mocks.updateConnection).not.toHaveBeenCalled()
    expect(mocks.getConnection).not.toHaveBeenCalled()
    await app.close()
  })

  it('applies the admin CAS and reads the resulting connection only after success', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/uconnector/connections/${connectionId}`,
      headers: { 'x-test-user': '1', 'x-test-admin': '1' },
      payload: { writes_enabled: true, expected_write_authorization_revision: 3 },
    })

    expect(response.statusCode).toBe(200)
    expect(mocks.compareAndSet).toHaveBeenCalledWith({
      context: expect.objectContaining({
        tenant_id: '11111111-1111-4111-8111-111111111111',
        principal: expect.objectContaining({
          kind: 'human',
          id: '22222222-2222-4222-8222-222222222222',
          on_behalf_of_user_id: null,
        }),
      }),
      tenantId: '11111111-1111-4111-8111-111111111111',
      actorId: '22222222-2222-4222-8222-222222222222',
      connectionId,
      enabled: true,
      expectedRevision: 3,
    })
    expect(mocks.getConnection.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.compareAndSet.mock.invocationCallOrder[0] ?? 0
    )
    expect(mocks.updateConnection).not.toHaveBeenCalled()
    await app.close()
  })
})
