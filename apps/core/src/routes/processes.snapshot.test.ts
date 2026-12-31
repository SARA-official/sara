import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getOverview, auth } = vi.hoisted(() => ({ getOverview: vi.fn(), auth: {
  signedIn: true, platformAdmin: true,
  tenantId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222',
} }))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!auth.signedIn) return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = auth.tenantId
    request.user = { id: auth.userId, tenant_id: auth.tenantId, tenant_role: 'admin', is_platform_admin: auth.platformAdmin }
  },
  requirePlatformOperator: async () => undefined,
  isPlatformAdmin: (user: any) => user?.is_platform_admin === true,
}))
vi.mock('../middleware/settingsCapabilities', () => ({
  requirePlatformDiagnostics: async (_request: any, reply: any) => {
    if (!auth.platformAdmin) return reply.status(403).send({ error: 'Platform admin required' })
  },
}))
vi.mock('../services/ProcessOverviewSnapshot', () => ({ processOverviewSnapshotService: { getOverview } }))
vi.mock('../services/ActiveWorkProjectionService', () => ({ activeWorkProjectionService: {}, decodeActiveWorkCursor: vi.fn(), decodeCompletedWorkCursor: vi.fn() }))
vi.mock('../services/ProcessRecoveryDryRunService', () => ({ processRecoveryDryRunService: {} }))
vi.mock('../services/AssetObjectRecoveryService', () => ({ MAX_ASSET_STALE_RUNNING_MINUTES: 1440, MAX_RECOVERY_LIMIT: 500, MIN_ASSET_STALE_RUNNING_MINUTES: 5, assetObjectRecoveryService: {} }))
vi.mock('../services/memory/MemoryFirewallService', () => ({ MemoryFirewallService: class {} }))
vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
import { processRoutes } from './processes'

async function request(url = '/api/processes/overview') {
  const app = Fastify()
  await app.register(processRoutes)
  try { return await app.inject({ method: 'GET', url }) } finally { await app.close() }
}

describe('saved process overview route', () => {
  beforeEach(() => { vi.clearAllMocks(); auth.signedIn = true; auth.platformAdmin = true })

  it('requires authentication and platform diagnostics before any saved cross-tenant read', async () => {
    auth.signedIn = false
    expect((await request()).statusCode).toBe(401)
    auth.signedIn = true
    auth.platformAdmin = false // A tenant admin still has no platform diagnostics access.
    expect((await request()).statusCode).toBe(403)
    expect(getOverview).not.toHaveBeenCalled()
  })

  it('preserves query options and the saved timestamp and warnings', async () => {
    const saved = { generated_at: '2026-10-23T17:00:00.000Z', items: [{ process_id: 'a' }],
      summary: { total: 1 }, source_freshness: {}, warnings: [{ source: 'process-overview.snapshot', message: 'Saved snapshot is stale.' }] }
    getOverview.mockResolvedValueOnce(saved)
    const response = await request('/api/processes/overview?tenant_id=33333333-3333-4333-8333-333333333333&family=knowledge.job&classification=required&status=failed&include_legacy=true&include_test_tenants=true')
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual(saved)
    expect(getOverview).toHaveBeenCalledTimes(1)
    expect(getOverview).toHaveBeenCalledWith({ tenantId: '33333333-3333-4333-8333-333333333333',
      isPlatformAdmin: true, includeLegacy: true, includeTestTenants: true,
      family: 'knowledge.job', classification: 'required', status: 'failed' })
  })

  it('returns an explicit not-ready response instead of a fabricated empty overview', async () => {
    getOverview.mockResolvedValueOnce(null)
    const response = await request()
    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({ error: { code: 'PROCESS_OVERVIEW_NOT_READY', message: expect.any(String) } })
    expect(response.json()).not.toHaveProperty('summary')
    expect(getOverview).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid filters before reading the snapshot', async () => {
    expect((await request('/api/processes/overview?status=made-up')).statusCode).toBe(400)
    expect(getOverview).not.toHaveBeenCalled()
  })
})
