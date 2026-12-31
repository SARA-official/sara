import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const storageDownload = vi.hoisted(() => vi.fn())
vi.mock('../lib/auth', () => ({
  getSupabaseServiceClient: () => ({ storage: { from: () => ({ download: storageDownload }) } }),
}))

import type { Database } from '../config/database'
import { AssetService } from './AssetService'

const TENANT = '00000000-0000-4000-8000-000000000001'
const FOREIGN_TENANT = '00000000-0000-4000-8000-0000000000ff'
const USER = '00000000-0000-4000-8000-00000000000a'
const FOREIGN_USER = '00000000-0000-4000-8000-0000000000aa'
const ACCOUNT = '00000000-0000-4000-8000-00000000000b'
const ASSET = '00000000-0000-4000-8000-00000000000c'
const VERSION = '00000000-0000-4000-8000-00000000000d'
const OTHER_VERSION = '00000000-0000-4000-8000-00000000000e'
const ATTACHMENT = '00000000-0000-4000-8000-00000000000f'
const IMAGE_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
  'base64'
)

interface ImageFixture {
  assetTenantId: string
  assetOwnerId: string
  assetStatus: string
  versionId: string
  versionStatus: string
  versionNumber: number
  currentVersion: number
  mime: string
  filename: string
  sizeBytes: number | null
  noAiUsage: boolean
  deleted: boolean
  internalOnly: boolean
  isMailAttachment: boolean
  emailOwnerId: string
  activeMailboxForActor: boolean
  assetQueryError?: Error
  attachmentStatus: 'pending' | 'ingesting' | 'ready' | 'failed' | 'skipped'
  sourceAvailable: boolean
  sourceUserId: string
  sourceAccountUserId: string
  requestedVersionId: string | null
}

function imageFixture(overrides: Partial<ImageFixture> = {}): ImageFixture {
  return {
    assetTenantId: TENANT,
    assetOwnerId: USER,
    assetStatus: 'processing',
    versionId: VERSION,
    versionStatus: 'processing',
    versionNumber: 1,
    currentVersion: 1,
    mime: 'image/png',
    filename: 'registration.png',
    sizeBytes: IMAGE_BYTES.byteLength,
    noAiUsage: false,
    deleted: false,
    internalOnly: false,
    isMailAttachment: false,
    emailOwnerId: USER,
    activeMailboxForActor: true,
    attachmentStatus: 'pending',
    sourceAvailable: false,
    sourceUserId: USER,
    sourceAccountUserId: USER,
    requestedVersionId: null,
    ...overrides,
  }
}

function arrayBuffer(bytes: Buffer): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function scriptedDb(fixture: ImageFixture) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        const text = query.sql.toLowerCase()
        const parameters = query.parameters as unknown[]
        const has = (value: unknown) => parameters.includes(value)

        if (text.includes('from public.integration_account ia')) {
          return {
            rows:
              fixture.activeMailboxForActor && has(TENANT) && has(USER) ? [{ id: ACCOUNT }] : [],
          }
        }

        if (text.includes('from "email_attachment" as "ea"')) {
          const ownerScoped = text.includes('"eas"."user_id" =') && has(USER)
          const accountScoped = text.includes('"ia"."user_id" =') && has(USER)
          const sourceIdentityBound =
            text.includes('"ea"."asset_id" =') &&
            text.includes('"ea"."asset_version_id" =') &&
            has(ASSET) &&
            has(fixture.versionId)
          const sourceAllowed =
            fixture.sourceAvailable &&
            fixture.isMailAttachment &&
            fixture.attachmentStatus !== 'ready' &&
            fixture.attachmentStatus !== 'failed' &&
            fixture.attachmentStatus !== 'skipped' &&
            fixture.sourceUserId === USER &&
            fixture.sourceAccountUserId === USER
          if (!sourceAllowed) return { rows: [] }
          if ((!ownerScoped && fixture.sourceUserId !== USER) || !accountScoped) {
            return {
              rows: [
                {
                  email_attachment_id: ATTACHMENT,
                  filename: fixture.filename,
                  mime_type: fixture.mime,
                  size_bytes: fixture.sizeBytes,
                  source_provider: 'google',
                  source_account_id: ACCOUNT,
                  provider_message_id: 'provider-message-id',
                  provider_attachment_id: 'provider-attachment-id',
                },
              ],
            }
          }
          return sourceIdentityBound
            ? {
                rows: [
                  {
                    email_attachment_id: ATTACHMENT,
                    filename: fixture.filename,
                    mime_type: fixture.mime,
                    size_bytes: fixture.sizeBytes,
                    source_provider: 'google',
                    source_account_id: ACCOUNT,
                    provider_message_id: 'provider-message-id',
                    provider_attachment_id: 'provider-attachment-id',
                  },
                ],
              }
            : { rows: [] }
        }

        if (text.includes('"av"."storage_bucket"')) {
          const readable = ['ready', 'processing'].includes(fixture.versionStatus)
          const inTenant = fixture.assetTenantId === TENANT && has(TENANT)
          const exactVersion = fixture.versionId === VERSION && has(VERSION)
          return readable && inTenant && exactVersion && !fixture.deleted && !fixture.internalOnly
            ? {
                rows: [
                  {
                    storage_bucket: 'assets',
                    storage_path: 'private/asset/version.png',
                    checksum: null,
                  },
                ],
              }
            : { rows: [] }
        }

        if (text.includes('from "assets" as "a"')) {
          if (fixture.assetQueryError) throw fixture.assetQueryError
          const hasTenantFilter = text.includes('"a"."tenant_id" =') && has(TENANT)
          const hasAssetFilter = text.includes('"a"."id" =') && has(ASSET)
          const hasNoAiFilter = text.includes('"a"."no_ai_usage" =') && has(false)
          const hasDeletedFilter = text.includes('"a"."deleted_at" is null')
          const hasInternalFence = text.includes('internal_version.metadata ->>')
          const hasMailboxFence = text.includes('owned_message.user_id') && has(USER)
          const hasPinnedVersion =
            text.includes('"av"."id" =') &&
            fixture.requestedVersionId !== null &&
            has(fixture.requestedVersionId)
          const hasCurrentVersion = text.includes('"av"."version_number" = "a"."current_version"')
          const invalidFixture =
            (fixture.assetTenantId !== TENANT && hasTenantFilter) ||
            (fixture.noAiUsage && hasNoAiFilter) ||
            (fixture.deleted && hasDeletedFilter) ||
            (fixture.internalOnly && hasInternalFence) ||
            (fixture.isMailAttachment && fixture.emailOwnerId !== USER && hasMailboxFence) ||
            (fixture.requestedVersionId !== null &&
              hasPinnedVersion &&
              fixture.requestedVersionId !== fixture.versionId) ||
            (fixture.requestedVersionId === null &&
              hasCurrentVersion &&
              fixture.currentVersion !== fixture.versionNumber)
          if (!hasAssetFilter || invalidFixture) return { rows: [] }
          return {
            rows: [
              {
                asset_id: ASSET,
                asset_status: fixture.assetStatus,
                asset_mime: fixture.mime,
                original_filename: fixture.filename,
                asset_version_id: fixture.versionId,
                asset_version_status: fixture.versionStatus,
                version_mime: fixture.mime,
                version_filename: fixture.filename,
                version_size_bytes: fixture.sizeBytes,
                is_mail_attachment: fixture.isMailAttachment,
              },
            ],
          }
        }

        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used here')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

beforeEach(() => {
  storageDownload.mockReset()
  storageDownload.mockResolvedValue({
    data: { size: IMAGE_BYTES.byteLength, arrayBuffer: async () => arrayBuffer(IMAGE_BYTES) },
    error: null,
  })
})

describe('AssetService.readImageForModel', () => {
  it('reads an authorized stored processing raster version after asset and mailbox scoping', async () => {
    const fixture = imageFixture()
    const { db, queries } = scriptedDb(fixture)
    const result = await new AssetService(db).readImageForModel({
      tenantId: TENANT,
      userId: USER,
      assetId: ASSET,
    })

    expect(result).toMatchObject({
      mime: 'image/png',
      assetId: ASSET,
      assetVersionId: VERSION,
      filename: 'registration.png',
    })
    expect(result?.bytes.equals(IMAGE_BYTES)).toBe(true)
    expect(storageDownload).toHaveBeenCalledOnce()
    const assetLookup = queries.find(
      (query) =>
        query.sql.toLowerCase().includes('from "assets" as "a"') &&
        !query.sql.toLowerCase().includes('"av"."storage_bucket"')
    )
    expect(assetLookup?.sql).toContain('"a"."no_ai_usage" =')
    expect(assetLookup?.sql).toContain('internal_version.metadata ->>')
    expect(assetLookup?.sql).toContain('owned_message.user_id')
    expect(assetLookup?.parameters).toContain(USER)
    expect(assetLookup?.sql).toContain('owned_attachment.tenant_id =')
    expect(assetLookup?.parameters).toContain(TENANT)
    expect(assetLookup?.parameters).not.toContain('a.tenant_id')
  })

  it('logs only a safe SQLSTATE class when the model image read fails closed', async () => {
    const secretMarker = 'do-not-log-connection-string'
    const databaseError = Object.assign(new Error(`invalid uuid ${secretMarker}`), {
      code: '22P02',
    })
    const { db } = scriptedDb(imageFixture({ assetQueryError: databaseError }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      const result = await new AssetService(db).readImageForModel({
        tenantId: TENANT,
        userId: USER,
        assetId: ASSET,
      })

      expect(result).toBeNull()
      expect(warn).toHaveBeenCalledWith('[AssetService] Failed to read image for model', {
        failure_class: '22P02',
      })
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secretMarker)
    } finally {
      warn.mockRestore()
    }
  })

  it('reads only the exact owner-mailbox source for a pending ingest without storage writes', async () => {
    const fixture = imageFixture({
      assetStatus: 'ingesting',
      versionStatus: 'uploading',
      isMailAttachment: true,
      sourceAvailable: true,
    })
    const { db, queries } = scriptedDb(fixture)
    const service = new AssetService(db)
    const fetch = vi
      .spyOn(service as any, 'fetchAttachmentBytes')
      .mockResolvedValue({ bytes: IMAGE_BYTES, mime: 'image/png', filename: 'registration.png' })
    const result = await service.readImageForModel({
      tenantId: TENANT,
      userId: USER,
      assetId: ASSET,
      assetVersionId: VERSION,
    })

    expect(result).toMatchObject({
      mime: 'image/png',
      assetId: ASSET,
      assetVersionId: VERSION,
    })
    expect(fetch).toHaveBeenCalledWith(
      TENANT,
      {
        email_attachment_id: ATTACHMENT,
        source_provider: 'google',
        source_account_id: ACCOUNT,
        provider_message_id: 'provider-message-id',
        provider_attachment_id: 'provider-attachment-id',
      },
      'image/png',
      20 * 1024 * 1024
    )
    expect(storageDownload).not.toHaveBeenCalled()
    const sourceLookup = queries.find((query) =>
      query.sql.toLowerCase().includes('from "email_attachment" as "ea"')
    )
    expect(sourceLookup?.sql).toContain('"ea"."asset_version_id" =')
    expect(sourceLookup?.sql).toContain('"eas"."user_id" =')
    expect(sourceLookup?.sql).toContain('"ia"."status" =')
    expect(sourceLookup?.sql).toContain('"em"."provider_message_id" =')
    expect(sourceLookup?.parameters).toContain(VERSION)
    expect(sourceLookup?.parameters).toContain(USER)
  })

  it.each([
    ['foreign tenant', imageFixture({ assetTenantId: FOREIGN_TENANT })],
    ['foreign mailbox owner', imageFixture({ isMailAttachment: true, emailOwnerId: FOREIGN_USER })],
    ['AI-excluded asset', imageFixture({ noAiUsage: true })],
    ['internal-only asset', imageFixture({ internalOnly: true })],
    ['deleted asset', imageFixture({ deleted: true })],
    [
      'a mismatched pinned version',
      imageFixture({
        assetStatus: 'ingesting',
        versionStatus: 'uploading',
        isMailAttachment: true,
        sourceAvailable: true,
        requestedVersionId: OTHER_VERSION,
      }),
    ],
  ])('refuses %s before storage or provider access', async (_name, fixture) => {
    const { db } = scriptedDb(fixture)
    const service = new AssetService(db)
    const fetch = vi.spyOn(service as any, 'fetchAttachmentBytes')
    const result = await service.readImageForModel({
      tenantId: TENANT,
      userId: USER,
      assetId: ASSET,
      ...(fixture.requestedVersionId ? { assetVersionId: fixture.requestedVersionId } : {}),
    })

    expect(result).toBeNull()
    expect(storageDownload).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects a raster whose declared MIME does not match the decoded image format', async () => {
    const fixture = imageFixture({ mime: 'image/jpeg' })
    const { db } = scriptedDb(fixture)
    const result = await new AssetService(db).readImageForModel({
      tenantId: TENANT,
      userId: USER,
      assetId: ASSET,
    })

    expect(result).toBeNull()
    expect(storageDownload).toHaveBeenCalledOnce()
  })
})
