// The text of a chat upload is taken right after the answer to the browser. The answer never waits for it.
import { getProviderBudgetSource } from '../ai-runtime/usage/budget/ProviderBudgetSourceContext'
import multipart from '@fastify/multipart'
import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'

const TENANT = '00000000-0000-4000-8000-0000000000a1', THREAD = '00000000-0000-4000-8000-0000000000a4'
const ACCESS = vi.hoisted(() => ({ mailboxOwnerUserId: '00000000-0000-4000-8000-0000000000a2', hasActiveMailbox: true }))
const service = vi.hoisted(() => ({
  resumeWorkCaptureUpload: async () => ({ asset_id: 'asset', asset_version_id: 'version', signed_upload_url: 'https://storage.example.org/storage/clip?part=1' }),
  origin: vi.fn(), runUploadTextJobNow: vi.fn(), uploaded: vi.fn(), placeChatUpload: async () => ({ folder_id: 'f' }), getById: async () => ({ id: 'asset' }),
  createGeneratedAssetFromStream: async (input: { stream: AsyncIterable<Buffer> }) => {
    service.origin(getProviderBudgetSource(TENANT))
    service.uploaded(input)
    const { stream } = input
    for await (const _ of stream) { /* read it all */ }
    return { asset_id: 'asset', asset_version_id: 'version', size_bytes: 3, checksum: 'c', mime: 'application/pdf', storage_bucket: 'b', storage_path: 'p', dedup_reused: false, duplicate_check_status: 'complete', duplicate_of: null }
  },
}))
vi.mock('../middleware/auth', () => ({ isTenantAdmin: () => false, requireAuth: async (request: Record<string, unknown>) => {
  request.tenantId = TENANT
  request.user = { id: '00000000-0000-4000-8000-0000000000a2', tenant_id: TENANT }
} }))
vi.mock('../security/serviceRoleKey', () => ({ requireServiceRoleKey: async () => undefined }))
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../config/database-connection-scope', () => ({ withIndependentDatabaseConnectionScope: (work: () => unknown) => work() }))
vi.mock('../config/env', () => ({ env: { SARA_CORE_API_ONLY: true } }))
vi.mock('./runTestProvenance', () => ({ withRequestRunTestProvenance: (_request: unknown, work: () => unknown) => work() }))
vi.mock('../services/prepared-metadata/PreparedObjectReadService', () => ({ resolvePreparedObjectMailboxAccess: async () => ACCESS }))
vi.mock('../services/AssetService', () => ({ assetService: service, LINKABLE_ASSET_ENTITY_TYPES: ['task'], AssetFileNotReadyError: class extends Error {}, StreamedAssetLimitError: class extends Error {} }))
vi.mock('../services/ChatUploadService', () => ({ isChatVisionImageMime: () => false, chatUploadService: { assertThreadAccess: async () => undefined, createDraft: async () => ({ id: 'draft', expires_at: null }) } }))
vi.mock('../services/WorkCaptureService', () => ({ WorkCaptureService: class {} }))
vi.mock('../services/assetTextExtraction', () => ({ resolveAssetTextExtractionSupport: () => ({ supported: true }) }))
vi.mock('../services/AudioPresentationSettingsService', () => ({ AUDIO_PRESENTATION_SETTINGS_LOCATION: '', audioUploadLimitMessage: () => '', audioPresentationSettingsService: { getMaxAudioUpload: async () => ({ bytes: 1000, mb: 1 }) } }))
vi.mock('../settings/upload-limits', () => ({ chatUploadLimitsService: { getTenantPolicy: async () => ({ effective: { maxFileBytes: 1000 } }) } }))
vi.mock('../services/UploadResourceLifecycleService', () => ({ UploadResourceQuotaError: class extends Error {}, chatActiveDraftBytesMaximum: () => 1000, uploadResourceLifecycleService: {
  ensureWorkCaptureReservation: async () => undefined,
  reserve: async () => ({ id: 'r' }), settle: async () => undefined, linkDraft: async () => undefined } }))
import { assetRoutes } from './assets'

async function upload() {
  const app = Fastify()
  await app.register(multipart)
  await app.register(assetRoutes)
  const field = (name: string, value: string) => `--x\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
  const response = await app.inject({ method: 'POST', url: '/api/assets/upload', headers: { 'content-type': 'multipart/form-data; boundary=x' },
    payload: field('usage', 'chat') + field('thread_id', THREAD) + '--x\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\nContent-Type: application/pdf\r\n\r\nabc\r\n--x--\r\n' })
  await app.close()
  return response
}

it('passes the authorized chat to stream creation before a draft or message exists', async () => {
  service.runUploadTextJobNow.mockResolvedValue(undefined)
  const response = await upload()
  expect(response.statusCode, response.body).toBe(201)
  expect(service.origin).toHaveBeenLastCalledWith({ tenantId: TENANT, threadId: THREAD })
  expect(getProviderBudgetSource(TENANT)).toBeUndefined()
})

it.each([['is not finished', () => new Promise(() => {})], ['fails', async () => { throw new Error('gone') }]])('answers the upload also when the reading %s', async (_, reading) => {
  service.runUploadTextJobNow.mockReset().mockImplementation(reading)
  const response = await upload()
  expect(response.statusCode, response.body).toBe(201)
  // The duplicate hint of the upload stays within the mailboxes of the user.
  expect(service.uploaded).toHaveBeenLastCalledWith(expect.objectContaining({ mailbox_access: ACCESS }))
  expect(service.runUploadTextJobNow.mock.calls).toEqual([[{ tenantId: TENANT, assetVersionId: 'version' }]])
})

it.each([
  ['https://assistant.example.org', 200],
  ['http://127.0.0.1:24110', 503],
] as const)('uses only a public HTTPS origin for capture uploads at %s', async (origin, status) => {
  vi.stubEnv('PUBLIC_URL', origin)
  const app = Fastify()
  try {
    await app.register(assetRoutes)
    const result = await app.inject({
      method: 'POST', url: '/api/assets/init-upload',
      payload: { filename: 'clip.webm', mime: 'audio/webm', size: 10, work_capture_id: THREAD },
    })
    expect(result.statusCode).toBe(status)
    if (status === 200) expect(result.json().signed_upload_url).toBe(origin + '/storage/clip?part=1')
    else expect(result.json().code).toBe('UPLOAD_PUBLIC_ORIGIN_UNAVAILABLE')
  } finally {
    vi.unstubAllEnvs()
    await app.close()
  }
})
