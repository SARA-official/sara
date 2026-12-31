import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { authorityMocks, authState } = vi.hoisted(() => ({
  authorityMocks: { executeHumanCancel: vi.fn() },
  authState: {
    tenantId: '11111111-1111-4111-8111-111111111111',
    actorUserId: '33333333-3333-4333-8333-333333333333',
  },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: vi.fn(async (request: any) => {
    request.tenantId = authState.tenantId
    request.user = { id: authState.actorUserId, tenant_id: authState.tenantId }
  }),
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceRuntimeDiagnostics: vi.fn(async () => undefined),
  requireWorkspaceRuntimeProcess: vi.fn(async () => undefined),
  workspaceCapabilityGranted: vi.fn(() => false),
}))

vi.mock('../coreengine/subprocessPersistencePorts', () => ({
  coreEngineSubprocessAuthority: authorityMocks,
}))
vi.mock('../services/AgentRuntimeService', () => ({ agentRuntimeService: {} }))
vi.mock('../services/AgentSessionService', () => ({ agentSessionService: {} }))

import { agentRuntimeRoutes } from './agent-runtime'

const subprocessId = '22222222-2222-4222-8222-222222222222'

async function buildApp() {
  const app = Fastify()
  await app.register(agentRuntimeRoutes)
  return app
}

describe('agent runtime task-bound subprocess cancellation route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authorityMocks.executeHumanCancel.mockResolvedValue({
      status: 'cancelled',
      actionLogId: '44444444-4444-4444-8444-444444444444',
      cancellationResultId: '55555555-5555-4555-8555-555555555555',
      subprocessId,
      taskId: '66666666-6666-4666-8666-666666666666',
      ownerEmployeeId: '77777777-7777-4777-8777-777777777777',
      reason: 'human_requested',
      cancellationVersion: 1,
      idempotencyKey: 'a'.repeat(64),
      correlationId: `${subprocessId}:subprocess.human_cancel:33333333-3333-4333-8333-333333333333`,
    })
  })

  it('rejects body-supplied identity fields', async () => {
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/system/agent-runtime/subprocesses/${subprocessId}/cancel`,
        payload: { tenantId: '99999999-9999-4999-8999-999999999999' },
      })

      expect(response.statusCode).toBe(400)
      expect(authorityMocks.executeHumanCancel).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })

  it('sends only server-authenticated identity and defaults reason when body is omitted', async () => {
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/system/agent-runtime/subprocesses/${subprocessId}/cancel`,
      })

      expect(response.statusCode).toBe(200)
      expect(authorityMocks.executeHumanCancel).toHaveBeenCalledWith({
        type: 'coreengine.subprocess.human_cancel',
        command: {
          tenantId: authState.tenantId,
          actorUserId: authState.actorUserId,
          subprocessId,
          reason: 'human_requested',
        },
      })
    } finally {
      await app.close()
    }
  })

  it('preserves an explicit human reason and maps an authority denial to forbidden', async () => {
    authorityMocks.executeHumanCancel.mockResolvedValue({
      status: 'rejected',
      code: 'SUBPROCESS_FORBIDDEN',
      message: 'not authorized',
      idempotencyKey: 'a'.repeat(64),
      correlationId: 'correlation',
    })
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/system/agent-runtime/subprocesses/${subprocessId}/cancel`,
        payload: { reason: 'Please stop this task.' },
      })

      expect(response.statusCode).toBe(403)
      expect(authorityMocks.executeHumanCancel).toHaveBeenCalledWith({
        type: 'coreengine.subprocess.human_cancel',
        command: {
          tenantId: authState.tenantId,
          actorUserId: authState.actorUserId,
          subprocessId,
          reason: 'Please stop this task.',
        },
      })
    } finally {
      await app.close()
    }
  })
})
