import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'

const poolMocks = vi.hoisted(() => ({ db: {}, getStrict: vi.fn() }))
vi.mock('../config/platform-admin-pool', async () => {
  const actual = await vi.importActual<typeof import('../config/platform-admin-pool')>(
    '../config/platform-admin-pool'
  )
  return { ...actual, getPlatformAdminDatabaseStrict: poolMocks.getStrict }
})
import { PlatformAdminPoolUnavailableError } from '../config/platform-admin-pool'

const serviceMocks = vi.hoisted(() => ({
  listTenants: vi.fn(),
  preview: vi.fn(),
  execute: vi.fn(),
  getOperation: vi.fn(),
  retry: vi.fn(),
  claimInvitation: vi.fn(),
  getTenantDetail: vi.fn(),
  getDeletionPreview: vi.fn(),
  revealTenantInvitation: vi.fn(),
  replaceTenantInvitation: vi.fn(),
  deleteUnusedTenant: vi.fn(),
}))

vi.mock('../services/TenantBootstrapService', () => ({
  TenantBootstrapService: vi.fn(function () {
    return serviceMocks
  }),
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1') {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    request.user = {
      id: '22222222-2222-4222-8222-222222222222',
      email: 'operator@example.invalid',
      role: request.headers['x-test-platform-admin'] === '1' ? 'platform_admin' : 'admin',
    }
  },
  requirePlatformAdmin: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.user?.role !== 'platform_admin') {
      return reply.status(403).send({ error: 'Forbidden - platform admin required' })
    }
  },
}))

import { adminTenantRoutes } from './admin-tenants'

async function buildApp() {
  const app = Fastify()
  await app.register(adminTenantRoutes)
  return app
}

function platformHeaders(extra: Record<string, string> = {}) {
  return { 'x-test-user': '1', 'x-test-platform-admin': '1', ...extra }
}

describe('platform tenant administration routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    poolMocks.getStrict.mockReturnValue({ db: poolMocks.db, mode: 'role' })
    serviceMocks.listTenants.mockResolvedValue({
      items: [],
      next_cursor: null,
      totals: { all: 0, active: 0, suspended: 0, bootstrap_issues: 0 },
    })
    serviceMocks.preview.mockResolvedValue({
      preview_id: '33333333-3333-4333-8333-333333333333',
      preview_token: 'signed-preview-token-value-that-is-long-enough',
      preview_hash: 'a'.repeat(64),
    })
    serviceMocks.execute.mockResolvedValue({
      id: '44444444-4444-4444-8444-444444444444',
      status: 'succeeded',
    })
    serviceMocks.getTenantDetail.mockResolvedValue({ id: '88888888-8888-4888-8888-888888888888' })
    serviceMocks.revealTenantInvitation.mockResolvedValue({
      token: 'pending-token',
      expires_at: '2026-08-04T00:00:00.000Z',
    })
    serviceMocks.replaceTenantInvitation.mockResolvedValue({
      token: 'replacement-token',
      expires_at: '2026-08-04T00:00:00.000Z',
    })
    serviceMocks.deleteUnusedTenant.mockResolvedValue({
      id: '99999999-9999-4999-8999-999999999999',
      tenant_id: '88888888-8888-4888-8888-888888888888',
      tenant_name: 'Unused tenant',
      deleted_at: '2026-07-21T00:00:00.000Z',
    })
  })

  it('rejects ordinary users and tenant administrators server-side', async () => {
    const app = await buildApp()
    const unauthenticated = await app.inject({ method: 'GET', url: '/api/admin/tenants' })
    const tenantAdmin = await app.inject({
      method: 'POST',
      url: '/api/admin/tenants/bootstrap/preview',
      headers: { 'x-test-user': '1' },
      payload: { name: 'Acme', owner_email: 'owner@example.test', owner_role: 'admin' },
    })

    expect(unauthenticated.statusCode).toBe(401)
    expect(tenantAdmin.statusCode).toBe(403)
    expect(serviceMocks.preview).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns a no-store pure preview to a platform administrator', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/tenants/bootstrap/preview',
      headers: platformHeaders(),
      payload: { name: ' Acme ', owner_email: 'OWNER@example.test', owner_role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(serviceMocks.preview).toHaveBeenCalledWith({
      name: 'Acme',
      ownerEmail: 'OWNER@example.test',
    })
    expect(serviceMocks.execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('requires a UUID idempotency key before execution', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/tenants/bootstrap',
      headers: platformHeaders(),
      payload: {
        preview_token: 'signed-preview-token-value-that-is-long-enough',
        preview_hash: 'a'.repeat(64),
        audit_reason: 'New customer onboarding',
        confirmed_name: 'Acme',
      },
    })

    expect(response.statusCode).toBe(400)
    expect(response.json().code).toBe('IDEMPOTENCY_KEY_REQUIRED')
    expect(serviceMocks.execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('executes with server-derived actor and request identity', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/tenants/bootstrap',
      headers: platformHeaders({ 'idempotency-key': '55555555-5555-4555-8555-555555555555' }),
      payload: {
        preview_token: 'signed-preview-token-value-that-is-long-enough',
        preview_hash: 'a'.repeat(64),
        audit_reason: 'New customer onboarding',
        confirmed_name: 'Acme',
      },
    })

    expect(response.statusCode).toBe(201)
    expect(serviceMocks.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: '22222222-2222-4222-8222-222222222222',
        idempotencyKey: '55555555-5555-4555-8555-555555555555',
        reason: 'New customer onboarding',
        requestId: expect.any(String),
      })
    )
    await app.close()
  })

  it('accepts tenant creation without a human-authored audit note', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/tenants/bootstrap',
      headers: platformHeaders({ 'idempotency-key': '66666666-6666-4666-8666-666666666666' }),
      payload: {
        preview_token: 'signed-preview-token-value-that-is-long-enough',
        preview_hash: 'a'.repeat(64),
        confirmed_name: 'Acme',
      },
    })

    expect(response.statusCode).toBe(201)
    expect(serviceMocks.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: '22222222-2222-4222-8222-222222222222',
        reason: undefined,
      })
    )
    await app.close()
  })

  it('returns accepted while a bootstrap operation is incomplete', async () => {
    serviceMocks.execute.mockResolvedValueOnce({
      id: '44444444-4444-4444-8444-444444444444',
      status: 'partial',
    })
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/tenants/bootstrap',
      headers: platformHeaders({ 'idempotency-key': '77777777-7777-4777-8777-777777777777' }),
      payload: {
        preview_token: 'signed-preview-token-value-that-is-long-enough',
        preview_hash: 'a'.repeat(64),
        confirmed_name: 'Acme',
      },
    })

    expect(response.statusCode).toBe(202)
    await app.close()
  })

  it('guards tenant lifecycle details with platform authority', async () => {
    const app = await buildApp()
    const tenantId = '88888888-8888-4888-8888-888888888888'
    const forbidden = await app.inject({
      method: 'GET',
      url: `/api/admin/tenants/${tenantId}`,
      headers: { 'x-test-user': '1' },
    })
    const allowed = await app.inject({
      method: 'GET',
      url: `/api/admin/tenants/${tenantId}`,
      headers: platformHeaders(),
    })

    expect(forbidden.statusCode).toBe(403)
    expect(allowed.statusCode).toBe(200)
    expect(allowed.headers['cache-control']).toBe('no-store')
    expect(serviceMocks.getTenantDetail).toHaveBeenCalledWith(
      tenantId,
      '22222222-2222-4222-8222-222222222222'
    )
    await app.close()
  })

  it('reveals pending invitations without requiring a human-authored reason', async () => {
    const app = await buildApp()
    const tenantId = '88888888-8888-4888-8888-888888888888'
    const response = await app.inject({
      method: 'POST',
      url: `/api/admin/tenants/${tenantId}/owner-invitation/reveal`,
      headers: platformHeaders(),
      payload: {},
    })

    expect(response.statusCode).toBe(200)
    expect(serviceMocks.revealTenantInvitation).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId, internalNote: undefined })
    )
    await app.close()
  })

  it('requires idempotency and exact-name confirmation for guarded deletion', async () => {
    const app = await buildApp()
    const tenantId = '88888888-8888-4888-8888-888888888888'
    const missingKey = await app.inject({
      method: 'POST',
      url: `/api/admin/tenants/${tenantId}/deletion`,
      headers: platformHeaders(),
      payload: { expected_name: 'Unused tenant' },
    })
    const allowed = await app.inject({
      method: 'POST',
      url: `/api/admin/tenants/${tenantId}/deletion`,
      headers: platformHeaders({
        'idempotency-key': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }),
      payload: { expected_name: 'Unused tenant' },
    })

    expect(missingKey.statusCode).toBe(400)
    expect(allowed.statusCode).toBe(200)
    expect(serviceMocks.deleteUnusedTenant).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        expectedName: 'Unused tenant',
        idempotencyKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      })
    )
    await app.close()
  })
})

it('returns a visible 503 when the strict administrator pool is unavailable', async () => {
  poolMocks.getStrict.mockImplementation(() => {
    throw new PlatformAdminPoolUnavailableError()
  })
  const app = await buildApp()
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/tenants',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
    })
    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({
      code: 'PLATFORM_ADMIN_POOL_UNAVAILABLE',
      error: expect.stringContaining('PLATFORM_ADMIN_DATABASE_URL'),
    })
  } finally {
    await app.close()
  }
})
