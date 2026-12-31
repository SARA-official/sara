import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { serviceMocks, authState } = vi.hoisted(() => ({
  serviceMocks: {
    getRuns: vi.fn(),
    listRuns: vi.fn(),
    getSessionPreview: vi.fn(),
  },
  authState: { tenantId: '11111111-1111-4111-8111-111111111111', userId: undefined as string | undefined },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: vi.fn(async (request: { tenantId?: string; user?: { id: string } }) => {
    request.tenantId = authState.tenantId
    if (authState.userId) request.user = { id: authState.userId }
  }),
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceRuntimeDiagnostics: vi.fn(async () => undefined),
  requireWorkspaceRuntimeProcess: vi.fn(async () => undefined),
}))

vi.mock('../services/AgentRuntimeService', () => ({ agentRuntimeService: {} }))
vi.mock('../services/AgentSessionService', () => ({
  agentSessionService: {
    getRuns: serviceMocks.getRuns,
    listRuns: serviceMocks.listRuns,
    getSessionPreview: serviceMocks.getSessionPreview,
  },
}))

import { agentRuntimeRoutes } from './agent-runtime'

const sessionId = '22222222-2222-4222-8222-222222222222'
const attackerTenantId = '33333333-3333-4333-8333-333333333333'

async function buildApp() {
  const app = Fastify()
  await app.register(agentRuntimeRoutes)
  return app
}

describe('agent runtime runs route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authState.userId = undefined
    serviceMocks.getSessionPreview.mockResolvedValue({ sessions: [] })
    serviceMocks.getRuns.mockResolvedValue([{ id: 'legacy-run' }])
    serviceMocks.listRuns.mockResolvedValue({ runs: [], next_cursor: null, has_more: false })
  })

  it('keeps the per-session { runs } contract unchanged', async () => {
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/api/system/agent-runtime/runs?sessionId=${sessionId}&tenantId=${attackerTenantId}`,
      })

      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ runs: [{ id: 'legacy-run' }] })
      expect(serviceMocks.getRuns).toHaveBeenCalledWith(authState.tenantId, sessionId)
      expect(serviceMocks.listRuns).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })

  it('uses authenticated tenant context and forwards server-side filters for the list mode', async () => {
    authState.userId = '44444444-4444-4444-8444-444444444444'
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/api/system/agent-runtime/runs?tenantId=${attackerTenantId}&userId=${sessionId}&source=task&status=failed&cursor=cursor-token&limit=25`,
      })

      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ runs: [], next_cursor: null, has_more: false })
      expect(serviceMocks.listRuns).toHaveBeenCalledWith({
        tenantId: authState.tenantId,
        userId: authState.userId,
        source: 'task',
        status: 'failed',
        cursor: 'cursor-token',
        limit: 25,
      })
      expect(serviceMocks.getRuns).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })
  it('passes only the authenticated actor into private session preview visibility', async () => {
    authState.userId = '44444444-4444-4444-8444-444444444444'
    const app = await buildApp()
    try {
      const response = await app.inject({ method: 'GET',
        url: `/api/system/agent-runtime/session-preview?userId=${sessionId}` })
      expect(response.statusCode).toBe(200)
      expect(serviceMocks.getSessionPreview).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: authState.tenantId, userId: authState.userId,
      }))
    } finally { await app.close() }
  })

})
