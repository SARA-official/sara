import { createHmac } from 'node:crypto'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import sharp from 'sharp'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const download = vi.hoisted(() => vi.fn())
vi.mock('../config/env', () => ({
  env: { JWT_SECRET: 'signed-download-test-secret-long-enough' },
  workerQueueGateValues: [],
  heartbeatLaneGateValues: [],
  preparedAdvanceWorkLaneGateValues: [],
}))
vi.mock('../lib/auth', () => ({
  getSupabaseServiceClient: () => ({ storage: { from: () => ({ download }) } }),
}))

import type { Database } from '../config/database'
import { env } from '../config/env'
import { AssetService } from './AssetService'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'

const TENANT = '00000000-0000-4000-8000-00000000000a'
const FOREIGN_TENANT = '00000000-0000-4000-8000-00000000000b'
const ASSET = '00000000-0000-4000-8000-00000000000c'
const VERSION = '00000000-0000-4000-8000-00000000000d'
const DERIVATIVE = '00000000-0000-4000-8000-00000000000f'
const BYTES = Buffer.from('%PDF-1.7\n')
const THUMB_BYTES = Buffer.from('RIFF1234WEBPthumbnail')
const OWNER = '00000000-0000-4000-8000-00000000000e'
const GRANTEE = '00000000-0000-4000-8000-000000000020'

function signedToken(
  tenantId: string,
  thumbnail = false,
  overrides: Record<string, unknown> = {}
): string {
  const secret = env.JWT_SECRET || env.SUPABASE_JWT_SECRET || env.SUPABASE_SERVICE_ROLE_KEY || ''
  const body = Buffer.from(
    JSON.stringify({
      tenant_id: tenantId,
      asset_id: ASSET,
      asset_version_id: VERSION,
      version_number: 1,
      filename: 'invoice.pdf',
      ...(thumbnail ? { variant: 'thumb_256', derivative_id: DERIVATIVE } : {}),
      exp: Math.floor(Date.now() / 1000) + 60,
      ...overrides,
    })
  ).toString('base64url')
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`
}

function scriptedDb(
  derivative?: Record<string, unknown>,
  state: {
    assetStatus?: string
    versionStatus?: string
    storageBucket?: string
    storagePath?: string
    mailGrantActive?: boolean
    ownsAnotherMailbox?: boolean
    chatLinked?: boolean
    sharedThread?: boolean
    mime?: string
  } = {}
) {
  const contexts: Array<string | null | undefined> = []
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        const tenant = getDatabaseTenantContext()?.tenantId
        contexts.push(tenant)
        if (
          state.chatLinked &&
          query.sql.includes('from "assets"') &&
          !query.sql.includes('from "assets" as "a"') &&
          query.parameters.includes(ASSET) &&
          query.parameters.includes(TENANT)
        ) {
          return {
            rows: [{ id: ASSET, tenant_id: TENANT, current_version: 1, work_capture_id: null }],
          }
        }
        // The authorized asset query also contains these sources. Only the standalone query returns thread ids.
        if (query.sql.trimStart().startsWith('SELECT d.thread_id FROM chat_upload_draft')) {
          return {
            rows: state.chatLinked ? [{ thread_id: '00000000-0000-4000-8000-000000000030' }] : [],
          }
        }
        if (query.sql.includes('from "chat_threads"')) {
          return {
            rows:
              state.sharedThread || query.parameters.includes(OWNER)
                ? [{ id: '00000000-0000-4000-8000-000000000030' }]
                : [],
          }
        }
        if (query.sql.includes('SELECT ia.id')) {
          return {
            rows: state.mailGrantActive || state.ownsAnotherMailbox ? [{ id: VERSION }] : [],
          }
        }
        if (query.sql.includes('from "asset_derivatives"')) {
          return {
            rows:
              tenant === TENANT &&
              derivative &&
              query.parameters.includes(VERSION) &&
              query.parameters.includes(DERIVATIVE)
                ? [derivative]
                : [],
          }
        }
        const allowed =
          tenant === TENANT &&
          query.parameters.includes(TENANT) &&
          query.parameters.includes(ASSET) &&
          query.parameters.includes(VERSION) &&
          !(query.sql.includes('public.email_attachment') && state.mailGrantActive === false)
        return {
          rows: allowed
            ? [
                {
                  asset_id: ASSET,
                  tenant_id: TENANT,
                  asset_version_id: VERSION,
                  asset_status: state.assetStatus ?? 'ready',
                  version_status: state.versionStatus ?? 'ready',
                  current_version: 1,
                  storage_bucket: state.storageBucket ?? 'assets',
                  storage_path: state.storagePath ?? `tenant/${TENANT}/asset/${ASSET}/invoice.pdf`,
                  filename: 'invoice.pdf',
                  mime: state.mime ?? 'application/pdf',
                  size_bytes: BYTES.byteLength,
                },
              ]
            : [],
        }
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
  return { db, contexts, queries }
}

function scriptedListDb(
  assets: Array<Record<string, unknown>>,
  versions: Array<Record<string, unknown>>,
  derivatives: Array<Record<string, unknown>> = []
) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.sql.includes('from "assets"')) return { rows: assets }
        if (query.sql.includes('from "asset_versions"')) return { rows: versions }
        if (query.sql.includes('from "asset_derivatives"')) return { rows: derivatives }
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
  download.mockReset()
  download.mockResolvedValue({
    data: {
      arrayBuffer: async () =>
        BYTES.buffer.slice(BYTES.byteOffset, BYTES.byteOffset + BYTES.byteLength),
    },
    error: null,
  })
})

describe('AssetService signed file download tenant scope', () => {
  it('signs only scoped, ready current PNG/JPEG source bytes within 256 KiB from the page batch', async () => {
    const now = new Date('2026-10-02T00:00:00.000Z')
    const cases = [
      {
        id: ASSET,
        mime: 'image/png',
        size: 256 * 1024,
        status: 'ready',
        versionStatus: 'ready',
        signed: true,
      },
      {
        id: '00000000-0000-4000-8000-000000000011',
        mime: 'image/jpeg',
        size: null,
        status: 'ready',
        versionStatus: 'ready',
        signed: false,
      },
      {
        id: '00000000-0000-4000-8000-000000000012',
        mime: 'image/png',
        size: 256 * 1024 + 1,
        status: 'ready',
        versionStatus: 'ready',
        signed: false,
      },
      {
        id: '00000000-0000-4000-8000-000000000013',
        mime: 'image/jpeg',
        size: 120,
        status: 'processing',
        versionStatus: 'ready',
        signed: false,
      },
      {
        id: '00000000-0000-4000-8000-000000000014',
        mime: 'image/png',
        size: 120,
        status: 'ready',
        versionStatus: 'processing',
        signed: false,
      },
      {
        id: '00000000-0000-4000-8000-000000000015',
        mime: 'application/pdf',
        size: 120,
        status: 'ready',
        versionStatus: 'ready',
        signed: false,
      },
    ] as const
    const assets = cases.map((item) => ({
      id: item.id,
      tenant_id: TENANT,
      mime: item.mime,
      size_bytes: 120,
      status: item.status,
      current_version: 2,
      created_at: now,
      is_mail_attachment: false,
    }))
    const versions = cases.map((item) => ({
      id: item.id === ASSET ? VERSION : item.id,
      asset_id: item.id,
      version_number: 2,
      filename: `${item.id}.png`,
      mime: item.mime,
      size_bytes: item.size,
      status: item.versionStatus,
      created_at: now,
    }))
    const { db, queries } = scriptedListDb(assets, versions)
    const service = new AssetService(db)
    const mailbox_access = { use: 'reading' as const, tenantId: TENANT, mailboxOwnerUserId: OWNER, hasActiveMailbox: true }

    const page = await service.list({ tenant_id: TENANT, mailbox_access })
    for (const [index, item] of cases.entries()) {
      expect(Boolean(page.items[index]?.original_image_url), item.id).toBe(item.signed)
    }
    const url = new URL(page.items[0]!.original_image_url)
    expect(url.pathname).toBe(`/api/assets/${ASSET}/file`)
    const token = url.searchParams.get('token')!
    const payload = JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8'))
    expect(payload).toMatchObject({
      tenant_id: TENANT,
      asset_id: ASSET,
      asset_version_id: VERSION,
      version_number: 2,
    })
    expect(payload.exp - Math.floor(Date.now() / 1000)).toBeGreaterThan(290)
    expect(payload.exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(300)
    expect(page.items[0]).not.toHaveProperty('storage_path')
    expect(queries).toHaveLength(6) // scoped page, metadata batches, one bounded derivative batch
    expect(queries[0]!.parameters).toContain(OWNER)
    expect(queries[0]!.parameters).toContain(TENANT)

    const internalPage = await service.list({ tenant_id: TENANT })
    expect(internalPage.items.every((item) => !('original_image_url' in item))).toBe(true)
    expect(internalPage.items.every((item) => !('thumbnail_image_url' in item))).toBe(true)
  })

  it('signs only generated current-version thumbnails, never historical passthrough rows', async () => {
    const legacyAsset = '00000000-0000-4000-8000-000000000010'
    const assets = [ASSET, legacyAsset].map((id) => ({
      id,
      tenant_id: TENANT,
      mime: 'image/jpeg',
      size_bytes: 500_000,
      status: 'ready',
      current_version: 2,
      created_at: new Date(),
      is_mail_attachment: false,
    }))
    const versions = [ASSET, legacyAsset].map((id) => ({
      id: id === ASSET ? VERSION : legacyAsset,
      asset_id: id,
      version_number: 2,
      filename: 'photo.jpg',
      mime: 'image/jpeg',
      size_bytes: 500_000,
      status: 'ready',
      created_at: new Date(),
    }))
    const derivatives = [
      {
        id: DERIVATIVE,
        asset_version_id: VERSION,
        variant: 'thumb_256',
        status: 'ready',
        mime: 'image/webp',
        width: 256,
        height: 170,
        size_bytes: '12000',
        metadata: { mode: 'sharp_webp_resize' },
      },
      {
        id: legacyAsset,
        asset_version_id: legacyAsset,
        variant: 'thumb_256',
        status: 'ready',
        mime: 'image/webp',
        width: 256,
        height: 170,
        size_bytes: '12000',
        metadata: { mode: 'passthrough_copy' },
      },
    ]
    const { db, queries } = scriptedListDb(assets, versions, derivatives)
    const service = new AssetService(db)
    const page = await service.list({
      tenant_id: TENANT,
      mailbox_access: { use: 'reading' as const, tenantId: TENANT, mailboxOwnerUserId: OWNER, hasActiveMailbox: true },
    })
    expect(page.items[0]?.thumbnail_image_url).toBeTruthy()
    expect(page.items[1]).not.toHaveProperty('thumbnail_image_url')
    expect(page.items.every((item) => !('original_image_url' in item))).toBe(true)
    const token = new URL(page.items[0]!.thumbnail_image_url).searchParams.get('token')!
    const payload = JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8'))
    expect(payload).toMatchObject({
      tenant_id: TENANT,
      asset_id: ASSET,
      asset_version_id: VERSION,
      variant: 'thumb_256',
      derivative_id: DERIVATIVE,
    })
    const batch = queries.find((query) => query.sql.includes('from "asset_derivatives"'))!
    expect(batch.parameters).toContain('thumb_256')
    expect(batch.parameters).toContain(VERSION)
    expect(batch.parameters).toContain(legacyAsset)
  })

  it('serves only the exact signed, current-version generated derivative', async () => {
    download.mockResolvedValue({ data: new Blob([THUMB_BYTES]), error: null })
    const derivative = {
      id: DERIVATIVE,
      asset_version_id: VERSION,
      variant: 'thumb_256',
      storage_bucket: 'assets',
      storage_path: 'tenant/thumb_256.webp',
      status: 'ready',
      mime: 'image/webp',
      width: 256,
      height: 170,
      size_bytes: String(THUMB_BYTES.byteLength),
      metadata: { mode: 'sharp_webp_resize' },
    }
    const { db, contexts, queries } = scriptedDb(derivative)
    const service = new AssetService(db)
    const file = await runWithDatabaseTenantContext({ tenantId: null }, () =>
      service.getDownloadFileByToken({ asset_id: ASSET, token: signedToken(TENANT, true) })
    )
    expect(contexts).toEqual([TENANT, TENANT])
    expect(file).toMatchObject({
      filename: 'thumb_256.webp',
      mime: 'image/webp',
      is_thumbnail: true,
    })
    expect(queries[1]!.parameters).toEqual(
      expect.arrayContaining([VERSION, DERIVATIVE, 'thumb_256'])
    )
    expect(download).toHaveBeenCalledOnce()

    const wrongVersionNumber = scriptedDb(derivative)
    await expect(
      new AssetService(wrongVersionNumber.db).getDownloadFileByToken({
        asset_id: ASSET,
        token: signedToken(TENANT, true, { version_number: 2 }),
      })
    ).rejects.toThrow('Asset file not found')
    expect(download).toHaveBeenCalledOnce()

    const legacy = scriptedDb({ ...derivative, metadata: { mode: 'passthrough_copy' } })
    await expect(
      new AssetService(legacy.db).getDownloadFileByToken({
        asset_id: ASSET,
        token: signedToken(TENANT, true),
      })
    ).rejects.toThrow('Asset file not found')
    expect(download).toHaveBeenCalledOnce()

    const wrongDerivative = scriptedDb(derivative)
    await expect(
      new AssetService(wrongDerivative.db).getDownloadFileByToken({
        asset_id: ASSET,
        token: signedToken(TENANT, true, {
          derivative_id: '00000000-0000-4000-8000-000000000099',
        }),
      })
    ).rejects.toThrow('Asset file not found')
    expect(download).toHaveBeenCalledOnce()

    const staleVersion = scriptedDb(derivative)
    await expect(
      new AssetService(staleVersion.db).getDownloadFileByToken({
        asset_id: ASSET,
        token: signedToken(TENANT, true, {
          asset_version_id: '00000000-0000-4000-8000-000000000098',
        }),
      })
    ).rejects.toThrow('Asset file not found')
    // Base already binds the signed version and refuses stale thumbnails before storage.
    expect(staleVersion.queries[0]!.sql).toContain('"av"."version_number" = $')
    expect(staleVersion.queries[0]!.parameters).toContain('00000000-0000-4000-8000-000000000098')
    expect(download).toHaveBeenCalledOnce()
  })

  it('reads the signed version under its verified tenant when the public route has no request tenant', async () => {
    const { db, contexts } = scriptedDb()
    const service = new AssetService(db)
    const result = await runWithDatabaseTenantContext({ tenantId: null }, () =>
      service.getDownloadFileByToken({ asset_id: ASSET, token: signedToken(TENANT) })
    )
    expect(contexts).toEqual([TENANT])
    expect(result.bytes.equals(BYTES)).toBe(true)
    expect(result.mime).toBe('application/pdf')
    expect(download).toHaveBeenCalledOnce()
  })

  it('serves original bytes while the signed current version is still ingesting', async () => {
    const { db, contexts } = scriptedDb(undefined, {
      assetStatus: 'ingesting',
      versionStatus: 'uploading',
    })
    const result = await runWithDatabaseTenantContext({ tenantId: null }, () =>
      new AssetService(db).getDownloadFileByToken({ asset_id: ASSET, token: signedToken(TENANT) })
    )
    expect(result.bytes.equals(BYTES)).toBe(true)
    expect(contexts).toEqual([TENANT])
    expect(download).toHaveBeenCalledOnce()
  })

  it('returns not-ready only for a confirmed missing in-progress original', async () => {
    const storageResponse = new Response(
      JSON.stringify({ statusCode: 404, error: 'not_found', message: '{}' }),
      { status: 400 }
    )
    download.mockResolvedValue({
      data: null,
      error: { message: '{}', originalError: storageResponse },
    })
    const { db, contexts } = scriptedDb(undefined, {
      assetStatus: 'ingesting',
      versionStatus: 'uploading',
    })
    await expect(
      runWithDatabaseTenantContext({ tenantId: null }, () =>
        new AssetService(db).getDownloadFileByToken({ asset_id: ASSET, token: signedToken(TENANT) })
      )
    ).rejects.toMatchObject({
      name: 'AssetFileNotReadyError',
      code: 'ASSET_FILE_NOT_READY',
      statusCode: 409,
    })
    expect(contexts).toEqual([TENANT])
    expect(storageResponse.bodyUsed).toBe(false)
    expect(download).toHaveBeenCalledOnce()

    download.mockClear()
    const noLocator = scriptedDb(undefined, {
      assetStatus: 'ingesting',
      versionStatus: 'uploading',
      storagePath: '',
    })
    await expect(
      new AssetService(noLocator.db).getDownloadFileByToken({
        asset_id: ASSET,
        token: signedToken(TENANT),
      })
    ).rejects.toMatchObject({ code: 'ASSET_FILE_NOT_READY', statusCode: 409 })
    expect(download).not.toHaveBeenCalled()
  })

  it('keeps ready missing sources distinct from opaque storage outages', async () => {
    const missing = new Response(JSON.stringify({ statusCode: 404, error: 'not_found' }), {
      status: 400,
    })
    download.mockResolvedValue({ data: null, error: { message: '{}', originalError: missing } })
    await expect(
      new AssetService(scriptedDb().db).getDownloadFileByToken({
        asset_id: ASSET,
        token: signedToken(TENANT),
      })
    ).rejects.toMatchObject({ name: 'AssetNotFoundError', statusCode: 404 })

    const outage = new Response(JSON.stringify({ statusCode: 503, error: 'unavailable' }), {
      status: 503,
    })
    download.mockResolvedValue({ data: null, error: { message: '{}', originalError: outage } })
    await expect(
      new AssetService(
        scriptedDb(undefined, { assetStatus: 'ingesting', versionStatus: 'uploading' }).db
      ).getDownloadFileByToken({ asset_id: ASSET, token: signedToken(TENANT) })
    ).rejects.toMatchObject({ message: '{}' })
  })

  it('cannot read the asset with a valid token for another tenant', async () => {
    const { db, contexts } = scriptedDb()
    const service = new AssetService(db)
    await expect(
      runWithDatabaseTenantContext({ tenantId: null }, () =>
        service.getDownloadFileByToken({ asset_id: ASSET, token: signedToken(FOREIGN_TENANT) })
      )
    ).rejects.toThrow('Asset file not found')
    expect(contexts).toEqual([FOREIGN_TENANT])
    expect(download).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'rechecks the same grant-dependent token before original/thumbnail storage after revoke (thumbnail=%s)',
    async (thumbnail) => {
      if (thumbnail) download.mockResolvedValue({ data: new Blob([THUMB_BYTES]), error: null })
      const derivative = {
        id: DERIVATIVE,
        asset_version_id: VERSION,
        variant: 'thumb_256',
        storage_bucket: 'assets',
        storage_path: 'tenant/thumb_256.webp',
        status: 'ready',
        mime: 'image/webp',
        width: 256,
        height: 170,
        size_bytes: String(THUMB_BYTES.byteLength),
        metadata: { mode: 'sharp_webp_resize' },
      }
      const state = { mailGrantActive: true, ownsAnotherMailbox: true }
      const { db, queries, contexts } = scriptedDb(derivative, state)
      const service = new AssetService(db)
      const token = signedToken(TENANT, thumbnail, {
        user_id: GRANTEE,
        mailbox_read_grant_required: true,
      })
      await expect(
        runWithDatabaseTenantContext({ tenantId: null }, () =>
          service.getDownloadFileByToken({ asset_id: ASSET, token })
        )
      ).resolves.toHaveProperty('bytes')
      expect(download).toHaveBeenCalledOnce()
      const source = queries.find((query) => query.sql.includes('from "assets"'))!
      expect(source.sql).toContain('public.tenant_settings mailbox_read_setting')
      expect(source.parameters).toContain(GRANTEE)
      expect(contexts.every((tenant) => tenant === TENANT)).toBe(true)
      download.mockClear()
      queries.length = 0
      state.mailGrantActive = false
      await expect(
        runWithDatabaseTenantContext({ tenantId: null }, () =>
          service.getDownloadFileByToken({ asset_id: ASSET, token })
        )
      ).rejects.toThrow('Asset file not found')
      expect(download).not.toHaveBeenCalled()
      expect(queries.some((query) => query.sql.includes('from "asset_derivatives"'))).toBe(false)
      expect(queries.find((query) => query.sql.includes('from "assets"'))!.sql).toContain(
        'public.tenant_settings mailbox_read_setting'
      )
    }
  )

  it('keeps an unflagged owner/ordinary bearer token independent of grant revocation', async () => {
    const { db, queries } = scriptedDb(undefined, { mailGrantActive: false })
    await expect(
      new AssetService(db).getDownloadFileByToken({
        asset_id: ASSET,
        token: signedToken(TENANT, false, { user_id: OWNER }),
      })
    ).resolves.toHaveProperty('bytes')
    expect(download).toHaveBeenCalledOnce()
    expect(queries).toHaveLength(1)
    expect(queries[0]!.sql).not.toContain('public.tenant_settings')
  })

  it.each([
    { mailbox_read_grant_required: true },
    { mailbox_read_grant_required: true, user_id: 'not-a-user-id' },
    { mailbox_read_grant_required: false, user_id: GRANTEE },
    { mailbox_read_grant_required: 'yes', user_id: GRANTEE },
  ])(
    'refuses malformed signed grant-token authority before any read or storage %j',
    async (overrides) => {
      const { db, queries } = scriptedDb()
      await expect(
        new AssetService(db).getDownloadFileByToken({
          asset_id: ASSET,
          token: signedToken(TENANT, false, overrides),
        })
      ).rejects.toThrow('Invalid download token')
      expect(queries).toEqual([])
      expect(download).not.toHaveBeenCalled()
    }
  )

  it.each([true, false])(
    'binds grant authority on list/detail/download tokens only when the selected read depends on a grant (%s)',
    async (grantRequired) => {
      const now = new Date('2026-10-13T00:00:00Z')
      const asset = {
        id: ASSET,
        tenant_id: TENANT,
        owner_id: OWNER,
        mime: 'image/png',
        size_bytes: 120,
        status: 'ready',
        current_version: 1,
        created_at: now,
        updated_at: now,
        work_capture_id: null,
        is_mail_attachment: true,
        mailbox_read_grant_required: grantRequired,
      }
      const version = {
        id: VERSION,
        asset_id: ASSET,
        version_number: 1,
        filename: 'mail.png',
        mime: 'image/png',
        size_bytes: 120,
        status: 'ready',
        created_at: now,
      }
      const derivative = {
        id: DERIVATIVE,
        asset_version_id: VERSION,
        variant: 'thumb_256',
        status: 'ready',
        mime: 'image/webp',
        width: 256,
        height: 170,
        size_bytes: '12000',
        metadata: { mode: 'sharp_webp_resize' },
      }
      const { db, queries } = scriptedListDb([asset], [version], [derivative])
      const service = new AssetService(db)
      Object.assign(service, { insertAuditLog: async () => undefined })
      const mailbox_access = {
        tenantId: TENANT,
        use: 'reading' as const,
        mailboxOwnerUserId: grantRequired ? GRANTEE : OWNER,
        hasActiveMailbox: true,
      }
      const result = await runWithDatabaseTenantContext(
        { tenantId: TENANT, userId: OWNER },
        async () => {
          const list = await service.list({ tenant_id: TENANT, mailbox_access })
          const detail = await service.getById(TENANT, ASSET, { mailbox_access })
          const explicit = await service.createDownloadUrl({
            tenant_id: TENANT,
            actor_id: OWNER,
            asset_id: ASSET,
            mailbox_access,
          })
          return { list, detail, explicit }
        }
      )
      const urls = [
        result.list.items[0].original_image_url,
        result.list.items[0].thumbnail_image_url,
        result.detail.thumbnail_image_url,
        result.explicit.url,
      ]
      for (const [index, url] of urls.entries()) {
        expect(url).toBeTruthy()
        const token = new URL(url).searchParams.get('token')!
        const payload = JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8'))
        if (grantRequired)
          expect(payload).toMatchObject({ mailbox_read_grant_required: true, user_id: GRANTEE })
        else {
          expect(payload).not.toHaveProperty('mailbox_read_grant_required')
          if (index === 2) expect(payload).not.toHaveProperty('user_id')
          else expect(payload.user_id).toBe(OWNER)
        }
      }
      expect(result.list.items[0]).not.toHaveProperty('mailbox_read_grant_required')
      expect(result.detail).not.toHaveProperty('mailbox_read_grant_required')
      const lookups = queries.filter((query) => query.sql.includes('from "assets"'))
      expect(lookups).toHaveLength(3)
      for (const query of lookups) {
        expect(query.sql).toContain('"mailbox_read_grant_required"')
        expect(query.sql).toContain('readable_mailbox.user_id')
        expect(query.parameters).toContain(mailbox_access.mailboxOwnerUserId)
      }
    }
  )

  it('rejects an invalid token before entering a tenant or reading storage', async () => {
    const { db, contexts, queries } = scriptedDb()
    const service = new AssetService(db)
    await expect(
      service.getDownloadFileByToken({ asset_id: ASSET, token: 'invalid.token' })
    ).rejects.toThrow('Invalid download token')
    expect(contexts).toEqual([])
    expect(queries).toEqual([])
    expect(download).not.toHaveBeenCalled()
  })
})

describe('chat attachment signed file membership', () => {
  it('allows owner bytes and denies the same URL to a nonmember, an anonymous reader, and a foreign tenant before storage', async () => {
    const { db } = scriptedDb(undefined, { chatLinked: true })
    const service = new AssetService(db)
    const token = signedToken(TENANT, false, { user_id: OWNER })
    await expect(
      service.getDownloadFileByToken({ asset_id: ASSET, token, user_id: OWNER, tenant_id: TENANT })
    ).resolves.toMatchObject({ bytes: BYTES })
    download.mockClear()
    await expect(
      service.createDownloadUrl({ asset_id: ASSET, tenant_id: TENANT, actor_id: GRANTEE })
    ).rejects.toMatchObject({ code: 'CHAT_PERMISSION_DENIED', statusCode: 403 })
    for (const actor of [
      { user_id: GRANTEE, tenant_id: TENANT },
      {},
      { user_id: OWNER, tenant_id: FOREIGN_TENANT },
    ]) {
      await expect(
        service.getDownloadFileByToken({ asset_id: ASSET, token, ...actor })
      ).rejects.toMatchObject({ code: 'CHAT_PERMISSION_DENIED', statusCode: 403 })
    }
    expect(download).not.toHaveBeenCalled()
  })

  it('signs the thumbnail of a chat image only behind the same membership check as the original', async () => {
    const { db } = scriptedDb(undefined, { chatLinked: true })
    await expect(
      new AssetService(db).createDownloadUrl({
        asset_id: ASSET, tenant_id: TENANT, actor_id: GRANTEE, variant: 'thumb_256',
      })
    ).rejects.toMatchObject({ code: 'CHAT_PERMISSION_DENIED', statusCode: 403 })
  })

  it('signs the ready thumbnail of the current version and refuses when there is none', async () => {
    const asset = { id: ASSET, tenant_id: TENANT, current_version: 1, status: 'ready', work_capture_id: null }
    const version = { id: VERSION, asset_id: ASSET, version_number: 1, status: 'ready', filename: 'foto.png' }
    const thumbnail = {
      id: DERIVATIVE, asset_version_id: VERSION, variant: 'thumb_256', status: 'ready', mime: 'image/webp',
      width: 118, height: 256, size_bytes: 900, metadata: { mode: 'sharp_webp_resize' },
    }
    const ask = (versions: Array<Record<string, unknown>>, derivatives: Array<Record<string, unknown>>) =>
      new AssetService(scriptedListDb([asset], versions, derivatives).db).createDownloadUrl({
        asset_id: ASSET, tenant_id: TENANT, actor_id: OWNER, variant: 'thumb_256',
      })
    const token = new URL((await ask([version], [thumbnail])).url).searchParams.get('token')!
    expect(JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8'))).toMatchObject({
      variant: 'thumb_256', derivative_id: DERIVATIVE, user_id: OWNER,
    })
    await expect(ask([version], [])).rejects.toThrow('Asset file not found')
    await expect(ask([{ ...version, version_number: 2 }], [thumbnail])).rejects.toThrow('Asset file not found')
  })

  it('signs and serves a preview only behind the same membership checks as the original', async () => {
    const { db } = scriptedDb(undefined, { chatLinked: true, mime: 'image/png' })
    const service = new AssetService(db)
    await expect(
      service.createDownloadUrl({ asset_id: ASSET, tenant_id: TENANT, actor_id: GRANTEE, variant: 'preview' })
    ).rejects.toMatchObject({ code: 'CHAT_PERMISSION_DENIED', statusCode: 403 })
    const token = signedToken(TENANT, false, { user_id: OWNER, variant: 'preview' })
    for (const actor of [{ user_id: GRANTEE, tenant_id: TENANT }, {}, { user_id: OWNER, tenant_id: FOREIGN_TENANT }]) {
      await expect(
        service.getDownloadFileByToken({ asset_id: ASSET, token, ...actor })
      ).rejects.toMatchObject({ code: 'CHAT_PERMISSION_DENIED', statusCode: 403 })
    }
    expect(download).not.toHaveBeenCalled()
  })

  it('signs a preview for an image that has no stored derivative', async () => {
    const asset = { id: ASSET, tenant_id: TENANT, current_version: 1, status: 'processing', work_capture_id: null }
    const version = { id: VERSION, asset_id: ASSET, version_number: 1, status: 'uploaded', filename: 'foto.png' }
    const { url } = await new AssetService(scriptedListDb([asset], [version], []).db).createDownloadUrl({
      asset_id: ASSET, tenant_id: TENANT, actor_id: OWNER, variant: 'preview',
    })
    const token = new URL(url).searchParams.get('token')!
    const payload = JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8'))
    expect(payload).toMatchObject({ variant: 'preview', user_id: OWNER })
    expect(payload).not.toHaveProperty('derivative_id')
  })

  it('makes the preview from the original: at most 1280 px, upright; a small or unreadable one stays as it is', async () => {
    const read = async (bytes: Buffer, mime: string) => {
      download.mockResolvedValue({ data: new Blob([new Uint8Array(bytes)]), error: null })
      const { db } = scriptedDb(undefined, { mime })
      return new AssetService(db).getDownloadFileByToken({
        asset_id: ASSET, token: signedToken(TENANT, false, { variant: 'preview' }),
      })
    }
    const noise = (width: number, height: number) =>
      sharp({ create: { width, height, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 20 } } })
    const large = await noise(1600, 2400).withMetadata({ orientation: 6 }).jpeg().toBuffer()
    const preview = await read(large, 'image/jpeg')
    expect(preview).toMatchObject({ mime: 'image/webp', filename: 'preview.webp', size_bytes: preview.bytes.byteLength })
    expect(preview.bytes.byteLength).toBeLessThan(large.byteLength)
    expect(await sharp(preview.bytes).metadata()).toMatchObject({ format: 'webp', width: 1280, height: 853 })

    const small = await noise(200, 100).png().toBuffer()
    expect(await read(small, 'image/png')).toMatchObject({ bytes: small, mime: 'image/png' })
    const broken = Buffer.from('not a picture')
    expect(await read(broken, 'image/png')).toMatchObject({ bytes: broken, mime: 'image/png' })
    // A browser cannot show a TIFF, so even a small one is converted.
    expect(await read(await noise(200, 100).tiff().toBuffer(), 'image/tiff')).toMatchObject({ mime: 'image/webp' })
  })

  it('allows an authenticated tenant-visible conversation reader', async () => {
    const { db } = scriptedDb(undefined, { chatLinked: true, sharedThread: true })
    await expect(
      new AssetService(db).getDownloadFileByToken({
        asset_id: ASSET,
        token: signedToken(TENANT, false, { user_id: OWNER }),
        user_id: GRANTEE,
        tenant_id: TENANT,
      })
    ).resolves.toMatchObject({ bytes: BYTES })
    expect(download).toHaveBeenCalledOnce()
  })
})
