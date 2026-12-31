import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ rewires: [] as unknown[] }))

vi.mock('../middleware/auth', () => {
  const authenticate = async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1') {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    request.user = {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'operator@example.test',
      tenant_id: '22222222-2222-4222-8222-222222222222',
      role: request.headers['x-test-admin'] === '1' ? 'admin' : 'user',
    }
    request.tenantId = '22222222-2222-4222-8222-222222222222'
  }

  return {
    requireAuth: authenticate,
    requireAdminHook: async (request: FastifyRequest, reply: FastifyReply) => {
      await authenticate(request, reply)
      if (reply.sent) return
      if (request.user?.role !== 'admin') {
        return reply.status(403).send({ error: 'Forbidden - Admin role required' })
      }
    },
  }
})

vi.mock('../coreengine/registry/teamRegistry', () => ({
  emitTeamRewired: async (input: unknown) => {
    state.rewires.push(input)
  },
  getTeamStatus: async (tenantId: string) => ({ tenant_id: tenantId, status: 'ready' }),
}))

import { systemTeamRoutes } from './system-team'

describe('system team manual rewire authorization', () => {
  beforeEach(() => {
    state.rewires = []
  })

  it('rejects a non-admin tenant user without emitting a rewire', async () => {
    const app = Fastify()
    await app.register(systemTeamRoutes)

    const response = await app.inject({
      method: 'POST',
      url: '/api/system/team/rewire',
      headers: { 'x-test-user': '1' },
      payload: { reason: 'manual-check' },
    })

    expect(response.statusCode).toBe(403)
    expect(state.rewires).toEqual([])
    await app.close()
  })

  it('allows an authenticated tenant admin to emit the manual rewire', async () => {
    const app = Fastify()
    await app.register(systemTeamRoutes)

    const response = await app.inject({
      method: 'POST',
      url: '/api/system/team/rewire',
      headers: { 'x-test-user': '1', 'x-test-admin': '1' },
      payload: { reason: 'manual-check' },
    })

    expect(response.statusCode).toBe(200)
    expect(state.rewires).toEqual([
      {
        tenant_id: '22222222-2222-4222-8222-222222222222',
        reason: 'manual-check',
        changed_entities: undefined,
      },
    ])
    await app.close()
  })
})
