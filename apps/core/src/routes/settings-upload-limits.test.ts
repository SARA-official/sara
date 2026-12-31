import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  settingsUploadLimitsRoutes,
  type ChatUploadLimitsRouteService,
} from './settings-upload-limits'

const MiB = 1024 * 1024
const response = {
  schemaVersion: 1 as const,
  effective: {
    maxFilesPerMessage: 50,
    maxAggregateBytes: 250 * MiB,
    maxFileBytes: 30 * MiB,
  },
  fields: {
    maxFilesPerMessage: {
      value: 50,
      source: 'product_default' as const,
      tenantOverride: null,
      platformDefault: 50,
      platformMaximum: 50,
      hardCeiling: 50,
    },
    maxAggregateBytes: {
      value: 250 * MiB,
      source: 'product_default' as const,
      tenantOverride: null,
      platformDefault: 250 * MiB,
      platformMaximum: 250 * MiB,
      hardCeiling: 250 * MiB,
    },
    maxFileBytes: {
      value: 30 * MiB,
      source: 'product_default' as const,
      tenantOverride: null,
      platformDefault: 30 * MiB,
      platformMaximum: 30 * MiB,
      hardCeiling: 30 * MiB,
    },
  },
  tenantOverrides: {
    maxFilesPerMessage: null,
    maxAggregateBytes: null,
    maxFileBytes: null,
  },
  tenantRevision: null,
  platformDefaults: {
    maxFilesPerMessage: 50,
    maxAggregateBytes: 250 * MiB,
    maxFileBytes: 30 * MiB,
  },
  platformMaximums: {
    maxFilesPerMessage: 50,
    maxAggregateBytes: 250 * MiB,
    maxFileBytes: 30 * MiB,
  },
  platformRevision: null,
  hardCeilings: {
    maxFilesPerMessage: 50,
    maxAggregateBytes: 250 * MiB,
    maxFileBytes: 30 * MiB,
  },
  editable: false,
}

describe('settingsUploadLimitsRoutes', () => {
  const usageService = {
    getTenantUsage: vi.fn(async () => ({
      schemaVersion: 1,
      measuredAt: '2026-07-18T00:00:00.000Z',
      usage: { storageLogicalBytes: 42, reclaimFailed: 0 },
      quotas: { storageLogicalBytes: 1024 },
    })),
  }
  const service: ChatUploadLimitsRouteService = {
    getTenantPolicy: vi.fn(async () => response),
    updateTenantPolicy: vi.fn(async () => response),
    getPlatformPolicy: vi.fn(async () => response),
    updatePlatformPolicy: vi.fn(async () => response),
  }
  let app = Fastify()

  beforeEach(async () => {
    vi.clearAllMocks()
    app = Fastify()
    app.decorateRequest('user', undefined)
    app.decorateRequest('tenantId', undefined)
    const authenticate = async (request: FastifyRequest, _reply: FastifyReply) => {
      request.user = { id: 'user-1', tenant_id: 'tenant-1' } as FastifyRequest['user']
      request.tenantId = 'tenant-1'
    }
    await app.register(settingsUploadLimitsRoutes, {
      service,
      usageService,
      guards: {
        tenantRead: authenticate,
        tenantManage: authenticate,
        platformRead: authenticate,
        platformManage: authenticate,
      },
    })
  })

  afterEach(async () => {
    await app.close()
  })

  it('returns tenant-scoped effective limits without exposing an editor contract', async () => {
    const result = await app.inject({ method: 'GET', url: '/api/settings/limits/chat-upload' })

    expect(result.statusCode).toBe(200)
    expect(service.getTenantPolicy).toHaveBeenCalledWith({ tenantId: 'tenant-1', editable: false })
    expect(result.json().effective.maxFileBytes).toBe(30 * MiB)
  })

  it('returns tenant-scoped measured upload usage without content', async () => {
    const result = await app.inject({ method: 'GET', url: '/api/settings/limits/upload-usage' })

    expect(result.statusCode).toBe(200)
    expect(usageService.getTenantUsage).toHaveBeenCalledWith('tenant-1')
    expect(result.json()).toEqual(
      expect.objectContaining({
        schemaVersion: 1,
        usage: expect.objectContaining({ storageLogicalBytes: 42, reclaimFailed: 0 }),
      })
    )
  })

  it('normalizes and forwards a reasoned optimistic tenant patch', async () => {
    const result = await app.inject({
      method: 'PATCH',
      url: '/api/settings/limits/chat-upload',
      payload: {
        expected_revision: 2,
        reason: 'Lower workspace file size',
        values: { maxFileBytes: 10 * MiB },
      },
    })

    expect(result.statusCode).toBe(200)
    expect(service.updateTenantPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        actorId: 'user-1',
        patch: {
          expectedRevision: 2,
          reason: 'Lower workspace file size',
          values: { maxFileBytes: 10 * MiB },
        },
      })
    )
  })

  it('maps stale revisions to conflict', async () => {
    vi.mocked(service.updatePlatformPolicy).mockRejectedValueOnce(
      Object.assign(new Error('stale'), { code: 'STALE_SETTING_REVISION' })
    )
    const result = await app.inject({
      method: 'PATCH',
      url: '/api/admin/settings/limits/chat-upload',
      payload: {
        expected_revision: 1,
        reason: 'Change platform default',
        values: { maxFilesPerMessage: 20 },
      },
    })

    expect(result.statusCode).toBe(409)
  })
})
