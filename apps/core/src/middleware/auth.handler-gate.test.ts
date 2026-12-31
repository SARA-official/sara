import Fastify, { type FastifyInstance } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const authMocks = vi.hoisted(() => ({
  verifySupabaseAccessToken: vi.fn(),
  resolveTenantContext: vi.fn(),
}))

vi.mock('../security/SupabaseJwtVerifier', () => ({
  SupabaseJwtVerificationError: class SupabaseJwtVerificationError extends Error {
    constructor(
      message: string,
      readonly code: string
    ) {
      super(message)
    }
  },
  verifySupabaseAccessToken: authMocks.verifySupabaseAccessToken,
}))

vi.mock('../services/TenantAccessService', () => ({
  TenantAccessError: class TenantAccessError extends Error {
    constructor(
      message: string,
      readonly statusCode = 403
    ) {
      super(message)
    }
  },
  tenantAccessService: { resolveTenantContext: authMocks.resolveTenantContext },
}))

import { requireAuth, requirePlatformAdmin } from './auth'
import { registerDatabaseTenantRouteScope } from './database-tenant-route-scope'
import { TenantAccessError } from '../services/TenantAccessService'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '00000000-0000-4000-8000-000000000002'

interface Harness {
  server: FastifyInstance
  handled: () => number
  errors: Error[]
}

/**
 * A real Fastify lifecycle: the entrance hook resolves, the route scope wraps the handler and
 * every route body counts how often it actually ran. A rejected request must leave the count at 0.
 */
function harness(role: 'admin' | 'user' | null): Harness {
  let handlers = 0
  const errors: Error[] = []
  const server = Fastify()
  server.addHook('onError', async (_request, _reply, error) => {
    errors.push(error)
  })
  registerDatabaseTenantRouteScope(server)
  server.get('/protected', { preHandler: [requireAuth] }, async () => {
    handlers += 1
    return { ok: true }
  })
  server.get('/admin', { preHandler: [requireAuth, requirePlatformAdmin] }, async () => {
    handlers += 1
    return { ok: true }
  })

  authMocks.resolveTenantContext.mockResolvedValue({
    tenantId: role ? tenantId : null,
    tenantRole: role,
    isPlatformAdmin: role === 'admin',
    memberships: role ? [{ tenant_id: tenantId, tenant_name: 'Fixture', role }] : [],
  })
  return { server, handled: () => handlers, errors }
}

function expectNoDoubleSend(errors: Error[], statusCode: number): void {
  expect(errors.map((error) => error.message)).toEqual([])
  expect(statusCode).not.toBe(500)
}

beforeEach(() => {
  authMocks.verifySupabaseAccessToken.mockReset()
  authMocks.resolveTenantContext.mockReset()
  authMocks.verifySupabaseAccessToken.mockResolvedValue({
    sub: userId,
    email: 'owner@example.invalid',
  })
})

describe('a rejected request never reaches the route handler', () => {
  it('answers 401 without a login and keeps the handler at 0', async () => {
    const { server, handled, errors } = harness(null)
    try {
      const response = await server.inject({ method: 'GET', url: '/protected' })

      expect(response.statusCode).toBe(401)
      expect(response.json()).toEqual({ error: 'Unauthorized - No token provided' })
      expect(handled()).toBe(0)
      expectNoDoubleSend(errors, response.statusCode)
      expect(authMocks.resolveTenantContext).not.toHaveBeenCalled()
    } finally {
      await server.close()
    }
  })

  it('answers 401 on a role-gated route without a login and keeps the handler at 0', async () => {
    const { server, handled, errors } = harness(null)
    try {
      const response = await server.inject({ method: 'GET', url: '/admin' })

      expect(response.statusCode).toBe(401)
      expect(handled()).toBe(0)
      expectNoDoubleSend(errors, response.statusCode)
    } finally {
      await server.close()
    }
  })

  it('answers 403 for the wrong role and keeps the handler at 0', async () => {
    const { server, handled, errors } = harness('user')
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/admin',
        headers: { authorization: 'Bearer fixture' },
      })

      expect(response.statusCode).toBe(403)
      expect(response.json()).toEqual({ error: 'Forbidden - Platform admin role required' })
      expect(handled()).toBe(0)
      expectNoDoubleSend(errors, response.statusCode)
      // The entrance resolved once; the rejected request never asked a second time.
      expect(authMocks.resolveTenantContext).toHaveBeenCalledTimes(1)
    } finally {
      await server.close()
    }
  })
})

/**
 * The task routes hold the response in a preSerialization hook (it turns the entrance's string
 * error into the structured envelope) and declare only the success status and 400. On Demo
 * 11.12.2026 that combination let the handler answer after a denial and replace 401/403 with 400
 * (`/api/tasks`). This harness is the same shape: the handler runs only if the
 * entrance lets it, and it answers 400 exactly like the task list does when no tenant is present.
 */
function restrictedSchemaHarness(role: 'admin' | 'user' | null): Harness {
  let handlers = 0
  const errors: Error[] = []
  const server = Fastify()
  server.addHook('onError', async (_request, _reply, error) => {
    errors.push(error)
  })
  // The task routes register two preSerialization hooks in one scope (`registerContactWireAliases`
  // and the task envelope normalizer). Two async hooks keep the response pending long enough for
  // the unfixed entrance to call `done()`: with one hook the chain finishes first and hides the bug.
  server.addHook('preSerialization', async (_request, _reply, payload) => payload)
  server.addHook('preSerialization', async (_request, reply, payload) => {
    if (
      (reply.statusCode === 401 || reply.statusCode === 403) &&
      payload !== null &&
      typeof payload === 'object' &&
      'error' in payload &&
      typeof (payload as { error: unknown }).error === 'string'
    ) {
      return {
        error: {
          code: reply.statusCode === 401 ? 'TASK_UNAUTHORIZED' : 'TASK_FORBIDDEN',
          message: (payload as { error: string }).error,
          retryable: false,
        },
      }
    }
    return payload
  })
  registerDatabaseTenantRouteScope(server)
  server.get(
    '/restricted',
    {
      preHandler: [requireAuth],
      schema: {
        response: {
          200: { type: 'array', items: { type: 'object' } },
          400: { type: 'object', properties: { error: { type: 'object' } } },
        },
      },
    },
    async (request, reply) => {
      handlers += 1
      if (!request.tenantId) {
        return reply.status(400).send({
          error: {
            code: 'TASK_TENANT_REQUIRED',
            message: 'Authenticated tenant context is required',
            retryable: false,
          },
        })
      }
      return []
    }
  )

  authMocks.resolveTenantContext.mockResolvedValue({
    tenantId: role ? tenantId : null,
    tenantRole: role,
    isPlatformAdmin: role === 'admin',
    memberships: role ? [{ tenant_id: tenantId, tenant_name: 'Fixture', role }] : [],
  })
  return { server, handled: () => handlers, errors }
}

describe('a denial keeps its status on a route with a restricted response schema', () => {
  it('answers 401 without a login instead of the handler 400', async () => {
    const { server, handled, errors } = restrictedSchemaHarness(null)
    try {
      const response = await server.inject({ method: 'GET', url: '/restricted' })

      expect(response.statusCode).toBe(401)
      expect(response.json()).toEqual({
        error: {
          code: 'TASK_UNAUTHORIZED',
          message: 'Unauthorized - No token provided',
          retryable: false,
        },
      })
      expect(handled()).toBe(0)
      expectNoDoubleSend(errors, response.statusCode)
    } finally {
      await server.close()
    }
  })

  it('answers 403 for a foreign tenant instead of the handler 400', async () => {
    const { server, handled, errors } = restrictedSchemaHarness(null)
    authMocks.resolveTenantContext.mockRejectedValue(
      new TenantAccessError('Requested tenant is not available to this user')
    )
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/restricted',
        headers: { authorization: 'Bearer fixture' },
      })

      expect(response.statusCode).toBe(403)
      expect(response.json()).toEqual({
        error: {
          code: 'TASK_FORBIDDEN',
          message: 'Requested tenant is not available to this user',
          retryable: false,
        },
      })
      expect(handled()).toBe(0)
      expectNoDoubleSend(errors, response.statusCode)
    } finally {
      await server.close()
    }
  })

  it('answers 200 with own data and runs the handler once', async () => {
    const { server, handled, errors } = restrictedSchemaHarness('user')
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/restricted',
        headers: { authorization: 'Bearer fixture' },
      })

      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual([])
      expect(handled()).toBe(1)
      expectNoDoubleSend(errors, response.statusCode)
    } finally {
      await server.close()
    }
  })
})

describe('an allowed request runs once, in the entrance frame', () => {
  it('answers 200 and runs the handler exactly once for an allowed login', async () => {
    const { server, handled, errors } = harness('user')
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/protected',
        headers: { authorization: 'Bearer fixture' },
      })

      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ ok: true })
      expect(handled()).toBe(1)
      expectNoDoubleSend(errors, response.statusCode)
      expect(authMocks.resolveTenantContext).toHaveBeenCalledTimes(1)
    } finally {
      await server.close()
    }
  })

  it('answers 200 on a role-gated route for an admin and runs the handler once', async () => {
    const { server, handled, errors } = harness('admin')
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/admin',
        headers: { authorization: 'Bearer fixture' },
      })

      expect(response.statusCode).toBe(200)
      expect(handled()).toBe(1)
      expectNoDoubleSend(errors, response.statusCode)
      expect(authMocks.resolveTenantContext).toHaveBeenCalledTimes(1)
    } finally {
      await server.close()
    }
  })
})