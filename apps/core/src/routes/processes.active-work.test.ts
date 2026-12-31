import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getPage, auth } = vi.hoisted(() => ({
  getPage: vi.fn(),
  auth: {
    signedIn: true,
    tenantId: '11111111-1111-4111-8111-111111111111',
    userId: '22222222-2222-4222-8222-222222222222',
    role: 'user' as 'user' | 'admin',
    platformAdmin: false,
  },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (
    request: {
      tenantId?: string
      tenantRole?: string
      user?: Record<string, unknown>
    },
    reply: { status: (code: number) => { send: (body: object) => void } }
  ) => {
    if (!auth.signedIn) return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = auth.tenantId
    request.tenantRole = auth.role
    request.user = {
      id: auth.userId,
      tenant_id: auth.tenantId,
      tenant_role: auth.role,
      is_platform_admin: auth.platformAdmin,
    }
  },
  requirePlatformOperator: async () => undefined,
  isPlatformAdmin: (user: { is_platform_admin?: boolean } | undefined) =>
    user?.is_platform_admin === true,
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requirePlatformDiagnostics: async () => undefined,
}))

vi.mock('../services/ProcessOverviewService', () => ({ processOverviewService: {} }))
vi.mock('../services/ProcessRecoveryDryRunService', () => ({ processRecoveryDryRunService: {} }))
vi.mock('../services/AssetObjectRecoveryService', () => ({
  MAX_ASSET_STALE_RUNNING_MINUTES: 1440,
  MAX_RECOVERY_LIMIT: 500,
  MIN_ASSET_STALE_RUNNING_MINUTES: 5,
  assetObjectRecoveryService: {},
}))
vi.mock('../services/ActiveWorkProjectionService', () => ({
  activeWorkProjectionService: { getPage },
  decodeActiveWorkCursor: (value: string) =>
    value === 'valid-cursor'
      ? {
          since_at: '2026-10-02T22:00:00.000Z',
          source: 'task',
          id: '33333333-3333-4333-8333-333333333333',
        }
      : null,
}))

import { processRoutes } from './processes'

async function buildApp() {
  const app = Fastify()
  await app.register(processRoutes)
  return app
}

describe('GET /api/processes/active-work', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    auth.signedIn = true
    auth.role = 'user'
    auth.platformAdmin = false
    getPage.mockResolvedValue({
      items: [],
      next_cursor: null,
      has_more: false,
      generated_at: '2026-10-02T23:00:00.000Z',
    })
  })

  it('requires authentication', async () => {
    auth.signedIn = false
    const app = await buildApp()
    try {
      const response = await app.inject({ method: 'GET', url: '/api/processes/active-work' })
      expect(response.statusCode).toBe(401)
      expect(getPage).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })

  it('uses only the authenticated actor and tenant for a page', async () => {
    const app = await buildApp()
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/api/processes/active-work?limit=25&cursor=valid-cursor',
      })
      expect(response.statusCode).toBe(200)
      expect(response.headers['cache-control']).toBe('private, no-store')
      expect(getPage).toHaveBeenCalledWith({
        tenantId: auth.tenantId,
        userId: auth.userId,
        tenantRole: 'user',
        isPlatformAdmin: false,
        limit: 25,
        cursor: {
          since_at: '2026-10-02T22:00:00.000Z',
          source: 'task',
          id: '33333333-3333-4333-8333-333333333333',
        },
      })
    } finally {
      await app.close()
    }
  })

  it('rejects client tenant scope, excessive limits and invalid cursors', async () => {
    const app = await buildApp()
    try {
      for (const query of [
        `tenant_id=44444444-4444-4444-8444-444444444444`,
        'limit=101',
        'cursor=forged',
      ]) {
        const response = await app.inject({
          method: 'GET',
          url: `/api/processes/active-work?${query}`,
        })
        expect(response.statusCode).toBe(400)
      }
      expect(getPage).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })
})
