import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  tenantId: null as string | null,
  userId: null as string | null,
  getQuietHours: vi.fn(),
  setQuietHours: vi.fn(),
}))

vi.mock('../../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!state.tenantId || !state.userId) {
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } })
    }
    request.tenantId = state.tenantId
    request.user = { id: state.userId, tenant_id: state.tenantId } as FastifyRequest['user']
  },
}))

vi.mock('../../services/NotificationService', () => ({
  notificationService: {
    getQuietHours: state.getQuietHours,
    setQuietHours: state.setQuietHours,
  },
}))

import { notificationRoutes } from '../notifications'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const quietHours = {
  timezone: 'Europe/Vienna',
  start_local: '22:00',
  end_local: '07:00',
  days_of_week: [1, 2, 3, 4, 5],
}

async function createServer() {
  const server = Fastify({ logger: false })
  await server.register(notificationRoutes, { prefix: '/api/user/notifications' })
  return server
}

describe('notification quiet-hours routes', () => {
  let server: Awaited<ReturnType<typeof createServer>>

  beforeEach(async () => {
    state.tenantId = TENANT_ID
    state.userId = USER_ID
    state.getQuietHours.mockReset().mockResolvedValue({
      quiet_hours: null,
      active: false,
      invalid: false,
    })
    state.setQuietHours.mockReset().mockImplementation(async (_tenant, _user, policy) => ({
      quiet_hours: policy,
      active: policy !== null,
      invalid: false,
    }))
    server = await createServer()
  })

  afterEach(async () => {
    await server.close()
  })

  it('reads and updates the policy for the authenticated user only', async () => {
    state.getQuietHours.mockResolvedValue({ quiet_hours: quietHours, active: true, invalid: false })
    const read = await server.inject({
      method: 'GET',
      url: '/api/user/notifications/quiet-hours',
    })
    expect(read.statusCode).toBe(200)
    expect(read.json()).toEqual({ quiet_hours: quietHours, active: true, invalid: false })
    expect(state.getQuietHours).toHaveBeenCalledWith(TENANT_ID, USER_ID)

    const update = await server.inject({
      method: 'PATCH',
      url: '/api/user/notifications/quiet-hours',
      payload: { quiet_hours: quietHours },
    })
    expect(update.statusCode).toBe(200)
    expect(state.setQuietHours).toHaveBeenLastCalledWith(TENANT_ID, USER_ID, quietHours)

    const reset = await server.inject({
      method: 'PATCH',
      url: '/api/user/notifications/quiet-hours',
      payload: { quiet_hours: null },
    })
    expect(reset.statusCode).toBe(200)
    expect(state.setQuietHours).toHaveBeenLastCalledWith(TENANT_ID, USER_ID, null)
  })

  it('denies unauthenticated access and rejects client-supplied tenant authority', async () => {
    state.userId = null
    const denied = await server.inject({
      method: 'GET',
      url: '/api/user/notifications/quiet-hours',
    })
    expect(denied.statusCode).toBe(401)
    expect(state.getQuietHours).not.toHaveBeenCalled()

    state.userId = USER_ID
    const spoofed = await server.inject({
      method: 'PATCH',
      url: '/api/user/notifications/quiet-hours',
      payload: {
        tenant_id: '22222222-2222-4222-8222-222222222222',
        quiet_hours: quietHours,
      },
    })
    expect(spoofed.statusCode).toBe(400)
    expect(state.setQuietHours).not.toHaveBeenCalled()
  })

  it('rejects duplicate or out-of-range selected days before reaching the service', async () => {
    const duplicate = await server.inject({
      method: 'PATCH',
      url: '/api/user/notifications/quiet-hours',
      payload: { quiet_hours: { ...quietHours, days_of_week: [1, 1] } },
    })
    const outOfRange = await server.inject({
      method: 'PATCH',
      url: '/api/user/notifications/quiet-hours',
      payload: { quiet_hours: { ...quietHours, days_of_week: [7] } },
    })
    expect(duplicate.statusCode).toBe(400)
    expect(outOfRange.statusCode).toBe(400)
    expect(state.setQuietHours).not.toHaveBeenCalled()
  })
})
