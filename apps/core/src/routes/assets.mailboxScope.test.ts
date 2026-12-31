import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * #1294, DAM slice, route wiring: every requireAuth route that reads or changes an existing asset
 * resolves the mailbox scope from the authenticated `request.user.id` -- never from the body or the
 * query -- and hands it to AssetService. Service-role routes keep their tenant-wide semantics.
 */

const TENANT = '00000000-0000-4000-8000-0000000000a1'
const USER = '00000000-0000-4000-8000-0000000000a2'
const ASSET = '00000000-0000-4000-8000-0000000000a3'
const VERSION = '00000000-0000-4000-8000-0000000000a4'
const ACCESS = { tenantId: TENANT, mailboxOwnerUserId: USER, hasActiveMailbox: true }

const mock = vi.hoisted(() => ({
  resolveAccess: vi.fn(),
  mailPredicate: vi.fn(() => ({})),
  mutationTarget: vi.fn(),
  ensureUploadReservation: vi.fn(async () => null),
  coreApiOnly: false,
  service: {
    list: vi.fn(),
    getById: vi.fn(),
    createDownloadUrl: vi.fn(),
    updateAsset: vi.fn(),
    createVersionUpload: vi.fn(),
    softDeleteAsset: vi.fn(),
    softDeleteVersion: vi.fn(),
    observeUploadForFinalize: vi.fn(),
    validateUploadObservation: vi.fn(),
    finalizeUpload: vi.fn(),
    initIngest: vi.fn(),
    finalizeIngest: vi.fn(),
    findDuplicateAsset: vi.fn(),
    processPendingJobs: vi.fn(),
  },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: {
    tenantId?: string
    user?: { id: string; email: string; tenant_id: string }
  }) => {
    request.tenantId = TENANT
    request.user = { id: USER, email: 'test@example.invalid', tenant_id: TENANT }
  },
}))
vi.mock('../security/serviceRoleKey', () => ({ requireServiceRoleKey: async () => undefined }))
vi.mock('../config/database', () => ({
  getDatabase: () => ({
    selectFrom: () => {
      const query = {
        select: () => query,
        where: () => query,
        executeTakeFirst: mock.mutationTarget,
      }
      return query
    },
  }),
}))
vi.mock('../config/env', () => ({
  env: {
    get SARA_CORE_API_ONLY() {
      return mock.coreApiOnly
    },
  },
}))
vi.mock('../services/prepared-metadata/PreparedObjectReadService', () => ({
  resolvePreparedObjectMailboxAccess: mock.resolveAccess,
  mailAttachmentAssetAccessPredicate: mock.mailPredicate,
}))
vi.mock('../services/AssetService', () => ({
  assetService: mock.service,
  LINKABLE_ASSET_ENTITY_TYPES: ['task'],
  AssetNotFoundError: class AssetNotFoundError extends Error {
    statusCode = 404
    code = 'NOT_FOUND'
  },
  StreamedAssetLimitError: class StreamedAssetLimitError extends Error {},
}))
vi.mock('../services/ChatUploadService', () => ({
  chatUploadService: {},
  isChatVisionImageMime: (mime: string) =>
    ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mime),
}))
vi.mock('../services/assetTextExtraction', () => ({
  resolveAssetTextExtractionSupport: vi.fn(),
}))
// Capture upload handlers are outside these mailbox route checks. Keep their unrelated
// preparation graph out of a test that mocks the prepared read module at the route boundary.
vi.mock('../services/WorkCaptureService', () => ({ WorkCaptureService: class {} }))
vi.mock('../settings/upload-limits', () => ({ chatUploadLimitsService: {} }))
vi.mock('../services/UploadResourceLifecycleService', () => ({
  UploadResourceQuotaError: class UploadResourceQuotaError extends Error {},
  uploadResourceLifecycleService: {
    getReservationForAsset: vi.fn(async () => null),
    ensureWorkCaptureReservation: mock.ensureUploadReservation,
  },
}))

import { assetRoutes, isChatRasterUploadCandidate } from './assets'

async function buildApp() {
  const app = Fastify()
  await app.register(assetRoutes)
  await app.ready()
  return app
}

describe('DAM asset routes pass the requesting user mailbox scope', () => {
  it('asks for a duplicate only within the mailboxes of the requesting user', async () => {
    mock.resolveAccess.mockResolvedValue(ACCESS)
    mock.service.findDuplicateAsset.mockResolvedValue({ status: 'none', matches: [], matches_count: 0 })
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: '/api/assets/duplicate-check',
      payload: { filename: 'brief.pdf', size_bytes: 10, mime: 'application/pdf' } })
    expect(response.statusCode).toBe(200)
    expect(mock.service.findDuplicateAsset).toHaveBeenCalledWith(expect.objectContaining({ actor_id: USER, mailbox_access: ACCESS }))
    await app.close()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mock.coreApiOnly = false
    mock.resolveAccess.mockResolvedValue(ACCESS)
    mock.mutationTarget.mockResolvedValue({ id: ASSET })
    for (const fn of Object.values(mock.service)) fn.mockResolvedValue({ items: [] })
    mock.service.observeUploadForFinalize.mockResolvedValue({
      size_bytes: 1,
      checksum_sha256: 'a'.repeat(64),
      mime: 'application/pdf',
      storage_bucket: 'assets',
      storage_path: 'p',
    })
  })

  it('scopes list, detail, download, patch, version, delete and finalize to request.user.id', async () => {
    const app = await buildApp()
    const calls: Array<[string, string, Record<string, unknown> | undefined, () => unknown]> = [
      ['GET', '/api/assets?limit=5', undefined, () => mock.service.list.mock.calls[0]?.[0]],
      ['GET', `/api/assets/${ASSET}`, undefined, () => mock.service.getById.mock.calls[0]?.[2]],
      [
        'GET',
        `/api/assets/${ASSET}/download`,
        undefined,
        () => mock.service.createDownloadUrl.mock.calls[0]?.[0],
      ],
      [
        'PATCH',
        `/api/assets/${ASSET}`,
        { title: 'x' },
        () => mock.service.updateAsset.mock.calls[0]?.[0],
      ],
      [
        'POST',
        `/api/assets/${ASSET}/version`,
        { filename: 'a.pdf', mime: 'application/pdf', size: 1 },
        () => mock.service.createVersionUpload.mock.calls[0]?.[0],
      ],
      [
        'DELETE',
        `/api/assets/${ASSET}`,
        undefined,
        () => mock.service.softDeleteAsset.mock.calls[0]?.[0],
      ],
      [
        'DELETE',
        `/api/assets/${ASSET}/version/2`,
        undefined,
        () => mock.service.softDeleteVersion.mock.calls[0]?.[0],
      ],
      [
        'POST',
        '/api/assets/finalize-upload',
        { asset_id: ASSET, asset_version_id: VERSION, actual_size: 1 },
        () => mock.service.observeUploadForFinalize.mock.calls[0]?.[0],
      ],
      [
        'POST',
        '/api/assets/finalize-upload',
        { asset_id: ASSET, asset_version_id: VERSION, actual_size: 1 },
        () => mock.service.finalizeUpload.mock.calls[0]?.[0],
      ],
    ]

    for (const [method, url, payload, received] of calls) {
      vi.clearAllMocks()
      mock.resolveAccess.mockResolvedValue(ACCESS)
      const response = await app.inject({
        method: method as 'GET',
        url,
        ...(payload ? { payload } : {}),
      })
      expect(response.statusCode, `${method} ${url}`).toBeLessThan(400)
      // The owner keeps their own attachments whatever the mailbox connection status.
      expect(mock.resolveAccess, `${method} ${url}`).toHaveBeenCalledWith(expect.anything(), {
        tenantId: TENANT,
        userId: USER,
        use: 'reading',
        humanAssetRead: true,
        allowReadGrants: method === 'GET',
      })
      expect(received(), `${method} ${url}`).toMatchObject({ mailbox_access: ACCESS })
    }
    await app.close()
  })

  it('never takes the scope from the request body or query', async () => {
    const app = await buildApp()
    const forged = { tenantId: TENANT, mailboxOwnerUserId: 'forged', hasActiveMailbox: true }

    await app.inject({
      method: 'GET',
      url: `/api/assets?mailbox_access=${encodeURIComponent(JSON.stringify(forged))}`,
    })
    await app.inject({
      method: 'PATCH',
      url: `/api/assets/${ASSET}`,
      payload: { title: 'x', mailbox_access: forged },
    })

    expect(mock.service.list.mock.calls[0]?.[0].mailbox_access).toEqual(ACCESS)
    expect(mock.service.updateAsset.mock.calls[0]?.[0].mailbox_access).toEqual(ACCESS)
    await app.close()
  })

  it.each([
    ['PATCH', `/api/assets/${ASSET}`, { title: 'overwrite' }],
    [
      'POST',
      `/api/assets/${ASSET}/version`,
      { filename: 'a.pdf', mime: 'application/pdf', size: 1 },
    ],
    ['DELETE', `/api/assets/${ASSET}`, undefined],
    ['DELETE', `/api/assets/${ASSET}/version/2`, undefined],
    [
      'POST',
      '/api/assets/finalize-upload',
      { asset_id: ASSET, asset_version_id: VERSION, actual_size: 1 },
    ],
  ] as const)(
    'refuses a granted reader on %s %s before any AssetService, storage or mutation work',
    async (method, url, payload) => {
      const app = await buildApp()
      // The reader may own another active mailbox. Target authority must still be owner-only.
      mock.resolveAccess.mockResolvedValue({ ...ACCESS, allowReadGrants: false })
      mock.mutationTarget.mockResolvedValue(undefined)
      const response = await app.inject({ method, url, ...(payload ? { payload } : {}) })
      expect(response.statusCode).toBe(404)
      expect(mock.resolveAccess).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ userId: USER, allowReadGrants: false })
      )
      expect(mock.mailPredicate).toHaveBeenCalledWith(
        { tenantId: 'assets.tenant_id', assetId: 'assets.id' },
        expect.objectContaining({ allowReadGrants: false })
      )
      for (const fn of Object.values(mock.service)) expect(fn).not.toHaveBeenCalled()
      expect(mock.ensureUploadReservation).not.toHaveBeenCalled()
      await app.close()
    }
  )

  it('leaves the service-role ingest and job routes unscoped', async () => {
    const app = await buildApp()

    await app.inject({
      method: 'POST',
      url: '/api/assets/init-ingest',
      payload: {
        tenant_id: TENANT,
        owner_id: USER,
        filename: 'a.pdf',
        mime: 'application/pdf',
      },
    })
    await app.inject({
      method: 'POST',
      url: '/api/assets/finalize-ingest',
      payload: {
        tenant_id: TENANT,
        asset_id: ASSET,
        asset_version_id: VERSION,
        actual_size: 1,
      },
    })
    await app.inject({ method: 'POST', url: '/api/assets/jobs/process', payload: {} })

    expect(mock.service.initIngest).toHaveBeenCalledTimes(1)
    expect(mock.service.finalizeIngest).toHaveBeenCalledTimes(1)
    expect(mock.service.processPendingJobs).toHaveBeenCalledTimes(1)
    expect(mock.service.initIngest.mock.calls[0]?.[0]).not.toHaveProperty('mailbox_access')
    expect(mock.service.finalizeIngest.mock.calls[0]?.[0]).not.toHaveProperty('mailbox_access')
    expect(mock.resolveAccess).not.toHaveBeenCalled()
    await app.close()
  })

  it('blocks manual job processing in API-only Core without calling the DAM service', async () => {
    mock.coreApiOnly = true
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/assets/jobs/process',
      payload: {},
    })

    expect(response.statusCode).toBe(403)
    expect(mock.service.processPendingJobs).not.toHaveBeenCalled()
    await app.close()
  })
})

describe('chat upload raster admission', () => {
  it('admits only supported raster extensions and MIME or byte-sniff fallback', () => {
    for (const [filename, mime] of [
      ['picture.png', 'image/png'],
      ['picture.jpg', 'image/jpeg'],
      ['picture.jpeg', 'image/jpeg'],
      ['picture.gif', 'image/gif'],
      ['picture.webp', 'image/webp'],
      ['picture.png', 'application/octet-stream'],
    ]) {
      expect(isChatRasterUploadCandidate(filename, mime)).toBe(true)
    }

    for (const [filename, mime] of [
      ['picture.svg', 'image/svg+xml'],
      ['picture.avif', 'image/avif'],
      ['picture.png', 'application/pdf'],
      ['picture.png', 'audio/mpeg'],
      ['document.pdf', 'application/octet-stream'],
    ]) {
      expect(isChatRasterUploadCandidate(filename, mime)).toBe(false)
    }
  })
})
