import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT = '00000000-0000-4000-8000-0000000000a1'
const USER = '00000000-0000-4000-8000-0000000000a2'
const JOB = '00000000-0000-4000-8000-0000000000a3'

const mock = vi.hoisted(() => ({
  tenant: '00000000-0000-4000-8000-0000000000a1',
  user: '00000000-0000-4000-8000-0000000000a2',
  tenantAdmin: false,
  cancelTextExtractionJob: vi.fn(),
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: {
    tenantId?: string
    tenantRole?: string
    user?: { id: string; tenant_id: string; tenant_role?: string }
  }) => {
    request.tenantId = mock.tenant
    request.tenantRole = mock.tenantAdmin ? 'admin' : 'member'
    request.user = {
      id: mock.user,
      tenant_id: mock.tenant,
      tenant_role: mock.tenantAdmin ? 'admin' : 'member',
    }
  },
  isTenantAdmin: (user?: { tenant_role?: string }) => user?.tenant_role === 'admin',
}))
vi.mock('../security/serviceRoleKey', () => ({ requireServiceRoleKey: async () => undefined }))
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../config/env', () => ({ env: { SARA_CORE_API_ONLY: false } }))
vi.mock('../services/prepared-metadata/PreparedObjectReadService', () => ({
  resolvePreparedObjectMailboxAccess: vi.fn(),
}))
vi.mock('../services/AssetService', () => ({
  assetService: { cancelTextExtractionJob: mock.cancelTextExtractionJob },
  AssetFileNotReadyError: class AssetFileNotReadyError extends Error {},
  StreamedAssetLimitError: class StreamedAssetLimitError extends Error {},
}))
vi.mock('../services/ChatUploadService', () => ({ chatUploadService: {} }))
vi.mock('../services/assetTextExtraction', () => ({
  resolveAssetTextExtractionSupport: vi.fn(),
}))
vi.mock('../settings/upload-limits', () => ({ chatUploadLimitsService: {} }))
vi.mock('../services/UploadResourceLifecycleService', () => ({
  UploadResourceQuotaError: class UploadResourceQuotaError extends Error {},
  uploadResourceLifecycleService: { getReservationForAsset: vi.fn(async () => null) },
}))

import { assetRoutes } from './assets'

async function buildApp() {
  const app = Fastify()
  await app.register(assetRoutes)
  await app.ready()
  return app
}

describe('POST /api/assets/processing-jobs/:id/cancel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mock.tenantAdmin = false
    mock.cancelTextExtractionJob.mockResolvedValue({ status: 'cancelled' })
  })

  it('uses authenticated tenant and owner identity, not client-supplied scope', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: `/api/assets/processing-jobs/${JOB}/cancel?tenant_id=00000000-0000-4000-8000-0000000000ff`,
      payload: {
        tenant_id: '00000000-0000-4000-8000-0000000000ff',
        actor_id: '00000000-0000-4000-8000-0000000000ff',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ id: JOB, status: 'failed', cancelled: true })
    expect(mock.cancelTextExtractionJob).toHaveBeenCalledWith({
      tenantId: TENANT,
      jobId: JOB,
      actorId: USER,
      allowTenantAdmin: false,
    })
    await app.close()
  })

  it('allows a same-tenant tenant admin to invoke the scoped cancellation service', async () => {
    mock.tenantAdmin = true
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: `/api/assets/processing-jobs/${JOB}/cancel`,
    })

    expect(response.statusCode).toBe(200)
    expect(mock.cancelTextExtractionJob).toHaveBeenCalledWith({
      tenantId: TENANT,
      jobId: JOB,
      actorId: USER,
      allowTenantAdmin: true,
    })
    await app.close()
  })

  it('masks foreign tenant and non-owner jobs as not found', async () => {
    mock.cancelTextExtractionJob.mockResolvedValue({ status: 'not_found' })
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: `/api/assets/processing-jobs/${JOB}/cancel`,
    })

    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ error: 'Processing job not found' })
    await app.close()
  })

  it('reports terminal jobs as conflicts instead of claiming cancellation', async () => {
    mock.cancelTextExtractionJob.mockResolvedValue({ status: 'not_cancellable' })
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: `/api/assets/processing-jobs/${JOB}/cancel`,
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({ error: 'Processing job is no longer active' })
    await app.close()
  })
})
