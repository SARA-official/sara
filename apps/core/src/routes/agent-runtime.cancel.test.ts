import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OperationError } from '../utils/errors'

const { serviceMocks, authState } = vi.hoisted(() => ({
  serviceMocks: { cancelSession: vi.fn() },
  authState: {
    tenantId: '11111111-1111-4111-8111-111111111111',
    actorUserId: '33333333-3333-4333-8333-333333333333',
    tenantRole: 'user',
  },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: vi.fn(async (request: any) => {
    request.tenantId = authState.tenantId
    request.tenantRole = authState.tenantRole
    request.user = { id: authState.actorUserId, tenant_id: authState.tenantId }
  }),
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceRuntimeDiagnostics: vi.fn(async () => undefined),
  requireWorkspaceRuntimeProcess: vi.fn(async () => undefined),
  workspaceCapabilityGranted: vi.fn((request: any) => request.tenantRole === 'admin'),
}))

vi.mock('../services/AgentRuntimeService', () => ({ agentRuntimeService: {} }))
vi.mock('../services/AgentSessionService', () => ({
  agentSessionService: { cancelSession: serviceMocks.cancelSession },
}))

import { agentRuntimeRoutes } from './agent-runtime'

const sessionId = '22222222-2222-4222-8222-222222222222'
const attackerTenantId = '44444444-4444-4444-8444-444444444444'

async function buildApp() {
  const app = Fastify()
  await app.register(agentRuntimeRoutes)
  return app
}

describe('agent runtime session cancellation route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authState.tenantRole = 'user'
    serviceMocks.cancelSession.mockResolvedValue({
      session_id: sessionId,
      status: 'cancelled',
      run_id: null,
      already_cancelled: false,
    })
  })

  it('uses the authenticated actor and tenant, not caller-supplied tenant data', async () => {
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/system/agent-runtime/sessions/${sessionId}/cancel`,
        payload: { tenant_id: attackerTenantId, actor_user_id: attackerTenantId },
      })

      expect(response.statusCode).toBe(200)
      expect(serviceMocks.cancelSession).toHaveBeenCalledWith({
        tenantId: authState.tenantId,
        sessionId,
        actorUserId: authState.actorUserId,
        tenantAdmin: false,
      })
    } finally {
      await app.close()
    }
  })

  it('passes the authenticated same-tenant admin capability to the service', async () => {
    authState.tenantRole = 'admin'
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/system/agent-runtime/sessions/${sessionId}/cancel`,
      })

      expect(response.statusCode).toBe(200)
      expect(serviceMocks.cancelSession).toHaveBeenCalledWith({
        tenantId: authState.tenantId,
        sessionId,
        actorUserId: authState.actorUserId,
        tenantAdmin: true,
      })
    } finally {
      await app.close()
    }
  })

  it('returns a focused forbidden response when source ownership cannot be proven', async () => {
    serviceMocks.cancelSession.mockRejectedValue(
      new OperationError(
        'Only the source owner or a workspace administrator may cancel this session',
        'FORBIDDEN',
        403
      )
    )
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/system/agent-runtime/sessions/${sessionId}/cancel`,
      })

      expect(response.statusCode).toBe(403)
      expect(response.json()).toMatchObject({ code: 'FORBIDDEN' })
    } finally {
      await app.close()
    }
  })

  it('keeps direct chat sessions on the source-specific cancellation action', async () => {
    serviceMocks.cancelSession.mockRejectedValue(
      new OperationError(
        'Use the source-specific chat cancellation action for this session',
        'SOURCE_CANCEL_REQUIRED',
        409
      )
    )
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/system/agent-runtime/sessions/${sessionId}/cancel`,
      })

      expect(response.statusCode).toBe(409)
      expect(response.json()).toMatchObject({ code: 'SOURCE_CANCEL_REQUIRED' })
    } finally {
      await app.close()
    }
  })
})
