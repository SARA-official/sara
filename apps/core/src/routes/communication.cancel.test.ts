import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  cancelJob: vi.fn(),
  signedIn: true,
  tenantId: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
  tenantAdmin: false,
}))

vi.mock('../middleware/auth', () => ({
  isTenantAdmin: () => mocks.tenantAdmin,
  requireAuth: async (
    request: { tenantId?: string; user?: Record<string, unknown> },
    reply: { status: (code: number) => { send: (body: object) => void } }
  ) => {
    if (!mocks.signedIn) return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = mocks.tenantId
    request.user = { id: mocks.userId, tenant_id: mocks.tenantId }
  },
}))
vi.mock('../services/CommunicationRebuildJobService', () => ({
  communicationRebuildJobService: { cancelJob: mocks.cancelJob },
}))

import { communicationRoutes } from './communication'

const jobId = '33333333-3333-4333-8333-333333333333'

async function buildApp() {
  const app = Fastify()
  await app.register(communicationRoutes)
  return app
}

describe('POST /api/communication/rebuild/jobs/:id/cancel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.signedIn = true
    mocks.tenantAdmin = false
    mocks.cancelJob.mockResolvedValue({
      outcome: 'cancelled',
      job: { id: jobId, status: 'cancelled', metadata_json: { private_subject: 'secret' } },
    })
  })

  it('requires authentication', async () => {
    mocks.signedIn = false
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/communication/rebuild/jobs/${jobId}/cancel`,
      })
      expect(response.statusCode).toBe(401)
      expect(mocks.cancelJob).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })

  it('binds cancellation to the authenticated tenant and actor, ignoring forged scope', async () => {
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/communication/rebuild/jobs/${jobId}/cancel?tenant_id=44444444-4444-4444-8444-444444444444`,
      })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toMatchObject({ success: true, outcome: 'cancelled' })
      expect(response.body).not.toContain('private_subject')
      expect(mocks.cancelJob).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: mocks.tenantId,
          userId: mocks.userId,
          jobId,
          canManageTenantJobs: false,
          actor: expect.objectContaining({ actorId: mocks.userId, actorType: 'user' }),
        })
      )
    } finally {
      await app.close()
    }
  })

  it('passes authenticated tenant-admin authority without trusting query parameters', async () => {
    mocks.tenantAdmin = true
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/communication/rebuild/jobs/${jobId}/cancel?tenant_id=foreign&admin=false`,
      })
      expect(response.statusCode).toBe(200)
      expect(mocks.cancelJob).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: mocks.tenantId,
          userId: mocks.userId,
          canManageTenantJobs: true,
        })
      )
    } finally {
      await app.close()
    }
  })

  it('does not disclose an inaccessible job', async () => {
    mocks.cancelJob.mockResolvedValue({ outcome: 'not_found', job: null })
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/communication/rebuild/jobs/${jobId}/cancel`,
      })
      expect(response.statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })
})
