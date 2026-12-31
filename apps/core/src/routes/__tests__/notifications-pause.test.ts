import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ValidationError } from '../../utils/errors'

const state = vi.hoisted(() => ({
  tenantId: null as string | null,
  userId: null as string | null,
  getDeliveryPause: vi.fn(),
  setDeliveryPause: vi.fn(),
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
    getDeliveryPause: state.getDeliveryPause,
    setDeliveryPause: state.setDeliveryPause,
  },
}))

import { notificationRoutes } from '../notifications'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '33333333-3333-4333-8333-333333333333'

async function createServer() {
  const server = Fastify({ logger: false })
  await server.register(notificationRoutes, { prefix: '/api/user/notifications' })
  return server
}

describe('notification delivery pause routes', () => {
  let server: Awaited<ReturnType<typeof createServer>>

  beforeEach(async () => {
    state.tenantId = TENANT_ID
    state.userId = USER_ID
    state.getDeliveryPause.mockReset().mockResolvedValue({ pause_until: null, active: false })
    state.setDeliveryPause.mockReset().mockImplementation(async (_tenant, _user, pauseUntil) => ({
      pause_until: pauseUntil,
      active: pauseUntil !== null,
    }))
    server = await createServer()
  })

  afterEach(async () => {
    await server.close()
  })

  it('GET returns the current authenticated user policy at the canonical route', async () => {
    state.getDeliveryPause.mockResolvedValue({
      pause_until: '2026-10-01T12:00:00.000Z',
      active: true,
    })
    const response = await server.inject({
      method: 'GET',
      url: '/api/user/notifications/delivery-pause',
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ pause_until: '2026-10-01T12:00:00.000Z', active: true })
    expect(state.getDeliveryPause).toHaveBeenCalledWith(TENANT_ID, USER_ID)
  })

  it('PATCH accepts clear and a pause timestamp but rejects extra authority fields', async () => {
    const clear = await server.inject({
      method: 'PATCH',
      url: '/api/user/notifications/delivery-pause',
      payload: { pause_until: null },
    })
    expect(clear.statusCode).toBe(200)
    expect(clear.json()).toEqual({ pause_until: null, active: false })
    expect(state.setDeliveryPause).toHaveBeenLastCalledWith(TENANT_ID, USER_ID, null)

    const pause = await server.inject({
      method: 'PATCH',
      url: '/api/user/notifications/delivery-pause',
      payload: { pause_until: '2026-10-01T12:00:00.000Z' },
    })
    expect(pause.statusCode).toBe(200)
    expect(state.setDeliveryPause).toHaveBeenLastCalledWith(
      TENANT_ID,
      USER_ID,
      '2026-10-01T12:00:00.000Z'
    )

    const spoofed = await server.inject({
      method: 'PATCH',
      url: '/api/user/notifications/delivery-pause',
      payload: { tenant_id: '22222222-2222-4222-8222-222222222222', pause_until: null },
    })
    expect(spoofed.statusCode).toBe(400)
    expect(state.setDeliveryPause).toHaveBeenCalledTimes(2)
  })

  it('requires authenticated tenant and user context', async () => {
    state.userId = null
    const response = await server.inject({
      method: 'GET',
      url: '/api/user/notifications/delivery-pause',
    })

    expect(response.statusCode).toBe(401)
    expect(state.getDeliveryPause).not.toHaveBeenCalled()
  })

  it('maps a policy validation failure to a client error', async () => {
    state.setDeliveryPause.mockRejectedValueOnce(
      new ValidationError('pause_until must be canonical UTC ISO.', 'pause_until')
    )
    const response = await server.inject({
      method: 'PATCH',
      url: '/api/user/notifications/delivery-pause',
      payload: { pause_until: '2026-09-27T12:00:00.000Z' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: { code: 'VALIDATION_ERROR', message: 'pause_until must be canonical UTC ISO.' },
    })
  })
})
