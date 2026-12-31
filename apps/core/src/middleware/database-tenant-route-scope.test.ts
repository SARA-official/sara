import Fastify, { type RouteShorthandOptions } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  enterDatabaseTenantContext,
  getDatabaseTenantAccessFacts,
  getDatabaseTenantContext,
} from '../services/DatabaseTenantContext'
import { optionalAuth, requireAuth, requirePlatformAdmin, requirePlatformOperator } from './auth'
import { registerDatabaseTenantRouteScope } from './database-tenant-route-scope'

const authMocks = vi.hoisted(() => ({
  verifySupabaseAccessToken: vi.fn(),
  resolveTenantContext: vi.fn(),
}))

vi.mock('../security/SupabaseJwtVerifier', () => ({
  verifySupabaseAccessToken: authMocks.verifySupabaseAccessToken,
}))

vi.mock('../services/TenantAccessService', () => ({
  tenantAccessService: { resolveTenantContext: authMocks.resolveTenantContext },
}))

vi.mock('../services/DatabaseTenantContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/DatabaseTenantContext')>()
  return { ...actual, enterDatabaseTenantContext: vi.fn(actual.enterDatabaseTenantContext) }
})

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '00000000-0000-4000-8000-000000000002'
const platformPreHandler = { preHandler: requirePlatformAdmin } satisfies RouteShorthandOptions
const platformOnRequest = { onRequest: [requireAuth, requirePlatformOperator] } satisfies RouteShorthandOptions

beforeEach(() => {
  vi.clearAllMocks()
  authMocks.verifySupabaseAccessToken.mockResolvedValue({ sub: userId, email: 'owner@example.invalid' })
})

describe('platform database authority for HTTP routes', () => {
  it.each([
    {
      label: 'gives an admin database authority on an admin preHandler route',
      hooks: platformPreHandler, marked: true, isAdmin: true, tenant: tenantId, expected: true,
    },
    {
      label: 'gives an admin database authority on an operator onRequest route',
      hooks: platformOnRequest, marked: true, isAdmin: true, tenant: tenantId, expected: true,
    },
    {
      label: 'gives an admin ordinary database authority on a tenant route',
      hooks: { preHandler: optionalAuth }, marked: false, isAdmin: true, tenant: tenantId, expected: false,
    },
    {
      label: 'preserves platform database authority for an admin without a tenant',
      hooks: { preHandler: requireAuth }, marked: false, isAdmin: true, tenant: null, expected: true,
    },
    {
      label: 'denies a non-admin platform database authority even on a marked route',
      hooks: platformPreHandler, marked: true, isAdmin: false, tenant: tenantId, expected: false,
    },
  ])('$label', async ({ hooks, marked, isAdmin, tenant, expected }) => {
    const tenantRole = tenant ? 'admin' : null
    authMocks.resolveTenantContext.mockResolvedValue({
      tenantId: tenant, tenantRole, isPlatformAdmin: isAdmin, memberships: [],
    })
    const server = Fastify()
    registerDatabaseTenantRouteScope(server)
    server.get('/example', hooks, async (request) => ({
      context: getDatabaseTenantContext(),
      marked: request.routeOptions.config.saraPlatformDatabaseAuthority === true,
      requestIsPlatformAdmin: request.isPlatformAdmin,
      userIsPlatformAdmin: request.user?.is_platform_admin,
    }))

    try {
      const response = await server.inject({ url: '/example', headers: { authorization: 'Bearer fixture' } })
      const context = {
        tenantId: tenant,
        userId,
        tenantRole,
        isPlatformAdmin: expected,
        accessFacts: { isPlatformAdmin: isAdmin, memberships: [] },
        login: expect.objectContaining({ userId, guest: null }),
      }
      expect(enterDatabaseTenantContext).toHaveBeenLastCalledWith(context)
      if (!isAdmin) {
        expect(response.statusCode).toBe(403)
        expect(response.json()).toEqual({ error: 'Forbidden - Platform admin role required' })
        return
      }

      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({
        context, marked, requestIsPlatformAdmin: true, userIsPlatformAdmin: true,
      })
    } finally {
      await server.close()
    }
  })
})

describe('one access decision per request', () => {
  it('reuses the facts an entrance hook laid instead of resolving again', async () => {
    const membership = { tenant_id: tenantId, tenant_name: 'Fixture', role: 'admin' as const }
    authMocks.resolveTenantContext.mockResolvedValue({
      tenantId, tenantRole: 'admin', isPlatformAdmin: false, memberships: [membership],
    })
    const server = Fastify()
    registerDatabaseTenantRouteScope(server)
    server.get('/facts', { preHandler: [requireAuth] }, async () => ({
      own: getDatabaseTenantAccessFacts(userId),
      resolvedCalls: authMocks.resolveTenantContext.mock.calls.length,
    }))

    try {
      const response = await server.inject({ url: '/facts', headers: { authorization: 'Bearer fixture' } })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({
        own: { isPlatformAdmin: false, memberships: [membership] },
        resolvedCalls: 1,
      })
    } finally {
      await server.close()
    }
  })
})
