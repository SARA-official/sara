import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../middleware/auth', () => ({ requireAuth: vi.fn() }))

import type { AuthUser } from '../middleware/auth'
import { decisionObservationRoutes } from './decision-observations'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'

async function testAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (request.headers.authorization !== 'Bearer valid') {
    await reply.status(401).send({ error: 'Unauthorized' })
    return
  }
  const user: AuthUser = {
    id: USER,
    email: 'observer@example.invalid',
    tenant_id: TENANT,
    tenant_role: 'user',
    role: 'user',
    is_platform_admin: false,
  }
  request.user = user
  request.tenantId = TENANT
}

describe('decision observation routes', () => {
  it('lists the authenticated tenant read contract without exposing rationale or user identity', async () => {
    const list = vi.fn(async () => [
      {
        decisionId: '33333333-3333-4333-8333-333333333333',
        family: 'approval' as const,
        occurredAt: new Date('2026-08-14T12:00:00.000Z'),
        actualChoice: 'approved',
        objectRefs: ['permission_request:approval-1'],
      },
    ])
    const app = Fastify()
    await app.register(decisionObservationRoutes, {
      authPreHandler: testAuth,
      service: { list },
    })

    const response = await app.inject({
      method: 'GET',
      url: '/api/decision-observations?limit=20',
      headers: { authorization: 'Bearer valid' },
    })

    expect(response.statusCode).toBe(200)
    expect(list).toHaveBeenCalledWith({ tenantId: TENANT, limit: 20 })
    expect(response.json()).toEqual({
      schema: 'sara.decision-observation.list.v1',
      observations: [
        {
          decision_id: '33333333-3333-4333-8333-333333333333',
          family: 'approval',
          occurred_at: '2026-08-14T12:00:00.000Z',
          actual_choice: 'approved',
          object_refs: ['permission_request:approval-1'],
        },
      ],
    })
    expect(response.body).not.toContain('rationale')
    expect(response.body).not.toContain(USER)
    await app.close()
  })

  it('does not accept tenant identity from an unauthenticated request', async () => {
    const list = vi.fn()
    const app = Fastify()
    await app.register(decisionObservationRoutes, {
      authPreHandler: testAuth,
      service: { list },
    })

    const response = await app.inject({
      method: 'GET',
      url: `/api/decision-observations?limit=20&tenant_id=${TENANT}`,
    })

    expect(response.statusCode).toBe(401)
    expect(list).not.toHaveBeenCalled()
    await app.close()
  })
})
