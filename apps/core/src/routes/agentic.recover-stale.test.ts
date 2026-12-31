import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const RUN_ID = '22222222-2222-4222-8222-222222222222'

const serviceMocks = vi.hoisted(() => ({
  requeueStaleRuns: vi.fn(),
  getExecutionPreflight: vi.fn(),
  getRunDetail: vi.fn(),
  processRunStep: vi.fn(),
  listProcessQueue: vi.fn(),
}))

vi.mock('../services/AgenticEngineService', () => ({
  agenticEngineService: serviceMocks,
}))

vi.mock('../capabilities', () => ({
  capabilityEngineService: { repairStaleBuildRun: vi.fn() },
}))

// Minimal stand-ins for the real guards. `requireAuth` sets `request.user`/`request.tenantId`
// from test headers instead of a real session; `requireTenantAdmin` mirrors the real
// `isTenantAdmin` decision (platform admin or tenant-scoped `admin` role) without pulling in the
// full auth module (which reaches a live database at import time via `getDatabase()`).
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1') {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    request.user = {
      id: '33333333-3333-4333-8333-333333333333',
      email: 'member@example.invalid',
      tenant_id: TENANT_ID,
      role: request.headers['x-test-tenant-admin'] === '1' ? 'admin' : 'member',
      is_platform_admin: request.headers['x-test-platform-admin'] === '1',
    } as any
    request.tenantId = TENANT_ID
  },
  requireTenantAdmin: async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user as any
    const isTenantAdmin = Boolean(user?.is_platform_admin) || user?.role === 'admin'
    if (!isTenantAdmin) {
      return reply.status(403).send({ error: 'Forbidden - Tenant admin role required' })
    }
  },
  // Imported by settingsCapabilities, which agentic.ts now loads; unused by this route.
  requirePlatformAdmin: async () => undefined,
  setProtectedResponseNoStore: () => undefined,
}))

import { agenticRoutes } from './agentic'

async function buildApp() {
  const app = Fastify()
  await app.register(agenticRoutes, { prefix: '/api/agentic' })
  return app
}

describe('POST /api/agentic/recover-stale', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    serviceMocks.requeueStaleRuns.mockResolvedValue({
      scanned: 3,
      requeued: 2,
      run_ids: [RUN_ID],
      stale_before: '2026-09-25T00:00:00.000Z',
    })
  })

  it('rejects unauthenticated requests', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/agentic/recover-stale' })

    expect(res.statusCode).toBe(401)
    expect(serviceMocks.requeueStaleRuns).not.toHaveBeenCalled()
    await app.close()
  })

  it('refuses an ordinary tenant member with 403', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/api/agentic/recover-stale',
      headers: { 'x-test-user': '1' },
    })

    expect(res.statusCode).toBe(403)
    expect(serviceMocks.requeueStaleRuns).not.toHaveBeenCalled()
    await app.close()
  })

  it('no longer accepts GET (route removed, not just re-guarded)', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/api/agentic/recover-stale',
      headers: { 'x-test-user': '1', 'x-test-tenant-admin': '1' },
    })

    expect(res.statusCode).toBe(404)
    expect(serviceMocks.requeueStaleRuns).not.toHaveBeenCalled()
    await app.close()
  })

  it('lets a tenant admin requeue stale runs scoped to their own tenant only', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/api/agentic/recover-stale?older_than_ms=120000&limit=50',
      headers: { 'x-test-user': '1', 'x-test-tenant-admin': '1' },
    })

    expect(res.statusCode).toBe(200)
    expect(serviceMocks.requeueStaleRuns).toHaveBeenCalledTimes(1)
    expect(serviceMocks.requeueStaleRuns).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      olderThanMs: 120000,
      limit: 50,
    })
    expect(res.json()).toMatchObject({ requeued: 2 })
    await app.close()
  })

  it('also lets a platform admin requeue, still scoped to the caller tenant', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/api/agentic/recover-stale',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
    })

    expect(res.statusCode).toBe(200)
    expect(serviceMocks.requeueStaleRuns).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      olderThanMs: undefined,
      limit: undefined,
    })
    await app.close()
  })
})
