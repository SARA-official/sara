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
const upload = vi.hoisted(() => vi.fn())
vi.mock('../config/env', () => ({ env: {} }))
vi.mock('../lib/auth', () => ({
  getSupabaseServiceClient: () => ({ storage: { from: () => ({ download, upload }) } }),
}))

import type { Database } from '../config/database'
import { AssetService } from './AssetService'

const TENANT = '00000000-0000-4000-8000-00000000000a'
const ASSET = '00000000-0000-4000-8000-00000000000b'
const VERSION = '00000000-0000-4000-8000-00000000000c'
const JOB = '00000000-0000-4000-8000-00000000000d'

function scriptedDb(mime: string, sizeBytes: number, currentVersion = 1) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.sql.includes('from "asset_versions" as "av"')) {
          return {
            rows: [
              {
                id: VERSION,
                version_number: 1,
                storage_bucket: 'assets',
                storage_path: `tenant/${TENANT}/asset/${ASSET}/v/1/source`,
                mime,
                size_bytes: sizeBytes,
                current_version: currentVersion,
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

async function process(service: AssetService) {
  await (
    service as unknown as {
      processImageThumbnailJob: (row: {
        id: string
        tenant_id: string
        asset_id: string
        asset_version_id: string
      }) => Promise<void>
    }
  ).processImageThumbnailJob({
    id: JOB,
    tenant_id: TENANT,
    asset_id: ASSET,
    asset_version_id: VERSION,
  })
}

async function recordFailure(service: AssetService, failure: unknown) {
  await (service as any).markProcessingJobFailure(
    {
      id: JOB,
      asset_version_id: VERSION,
      job_type: 'image_transform',
      payload: { source: 'thumbnail_backfill' },
      attempts: 1,
      max_attempts: 3,
    },
    failure
  )
}

function jobErrorParameters(queries: CompiledQuery[]) {
  const update = queries.find((query) => query.sql.includes('update "asset_processing_jobs"'))!
  return { status: update.parameters, serialized: JSON.stringify(update.parameters) }
}

beforeEach(() => {
  download.mockReset()
  upload.mockReset()
  upload.mockResolvedValue({ error: null })
})

describe('AssetService image thumbnail processor', () => {
  it.each(['png', 'jpeg', 'webp', 'svg', 'gif', 'avif', 'tiff'] as const)(
    'uploads genuine bounded WebP from a generated %s image',
    async (format) => {
      const source =
        format === 'svg'
          ? Buffer.from(
              '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><rect width="1200" height="800" fill="#4488cc"/></svg>'
            )
          : await sharp({
              create: { width: 1200, height: 800, channels: 3, background: '#4488cc' },
            })
              [format]()
              .toBuffer()
      download.mockResolvedValue({ data: new Blob([new Uint8Array(source)]), error: null })
      const { db, queries } = scriptedDb(
        format === 'svg' ? 'image/svg+xml' : `image/${format}`,
        source.byteLength
      )
      await process(new AssetService(db))

      expect(download).toHaveBeenCalledOnce()
      expect(upload).toHaveBeenCalledOnce()
      const [path, bytes, options] = upload.mock.calls[0]!
      expect(path).toContain('/derived/thumb_256.webp')
      expect(options).toMatchObject({ contentType: 'image/webp', upsert: true })
      const output = Buffer.from(bytes)
      expect(output.subarray(0, 4).toString()).toBe('RIFF')
      expect(output.subarray(8, 12).toString()).toBe('WEBP')
      expect(output.byteLength).toBeGreaterThan(0)
      expect(output.byteLength).toBeLessThanOrEqual(256 * 1024)
      const metadata = await sharp(output).metadata()
      expect(metadata).toMatchObject({ format: 'webp', width: 256, height: 171 })

      const records = queries.filter((query) =>
        query.sql.includes('insert into "asset_derivatives"')
      )
      expect(records).toHaveLength(3)
      expect(records[0]!.parameters).toContain('ready')
      expect(records[0]!.parameters).toContain('image/webp')
      expect(
        records[0]!.parameters.some((parameter) =>
          JSON.stringify(parameter).includes('sharp_webp_resize')
        )
      ).toBe(true)
      for (const skipped of records.slice(1)) {
        expect(skipped.parameters).toContain('skipped')
        expect(skipped.parameters).not.toContain('image/webp')
      }
      expect(
        queries.find((query) => query.sql.includes('from "asset_versions" as "av"'))?.parameters
      ).toEqual(expect.arrayContaining([TENANT, ASSET, VERSION]))
    }
  )

  it.each([
    { mime: 'image/heic', size: 100, bytes: null, reason: 'unsupported_image_format' },
    {
      mime: 'image/jpeg',
      size: 20 * 1024 * 1024 + 1,
      bytes: null,
      reason: 'input_size_out_of_bounds',
    },
    {
      mime: 'image/jpeg',
      size: 12,
      bytes: Buffer.from('not a jpeg'),
      reason: 'invalid_or_unsupported_image',
    },
  ])('skips $reason without fake WebP bytes', async ({ mime, size, bytes, reason }) => {
    if (bytes) download.mockResolvedValue({ data: new Blob([bytes]), error: null })
    const { db, queries } = scriptedDb(mime, size)
    await process(new AssetService(db))
    expect(upload).not.toHaveBeenCalled()
    expect(download).toHaveBeenCalledTimes(bytes ? 1 : 0)
    const record = queries.find((query) => query.sql.includes('insert into "asset_derivatives"'))!
    expect(record.parameters).toContain('skipped')
    expect(record.parameters).not.toContain('image/webp')
    expect(record.parameters.some((parameter) => JSON.stringify(parameter).includes(reason))).toBe(
      true
    )
  })

  it.each([
    '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"/>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"><image href="file:///etc/passwd"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"><rect style="fill:url(https://example.invalid/a.svg)"/></svg>',
  ])('skips unsafe SVG references before upload', async (svg) => {
    const source = Buffer.from(svg)
    download.mockResolvedValue({ data: new Blob([new Uint8Array(source)]), error: null })
    const { db, queries } = scriptedDb('image/svg+xml', source.byteLength)
    await process(new AssetService(db))
    expect(upload).not.toHaveBeenCalled()
    const record = queries.find((query) => query.sql.includes('insert into "asset_derivatives"'))!
    expect(record.parameters).toContain('skipped')
    expect(
      record.parameters.some((parameter) =>
        JSON.stringify(parameter).includes('unsafe_svg_references')
      )
    ).toBe(true)
  })

  it('skips animated GIF instead of silently taking its first frame', async () => {
    const oneFrame = Buffer.from(
      'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAEALAAAAAABAAEAAAIBRAA7',
      'base64'
    )
    const frame = oneFrame.indexOf(Buffer.from([0x21, 0xf9]))
    const source = Buffer.concat([
      oneFrame.subarray(0, oneFrame.length - 1),
      oneFrame.subarray(frame, oneFrame.length - 1),
      Buffer.from([0x3b]),
    ])
    expect((await sharp(source).metadata()).pages).toBe(2)
    download.mockResolvedValue({ data: new Blob([new Uint8Array(source)]), error: null })
    const { db, queries } = scriptedDb('image/gif', source.byteLength)
    await process(new AssetService(db))
    expect(upload).not.toHaveBeenCalled()
    const record = queries.find((query) => query.sql.includes('insert into "asset_derivatives"'))!
    expect(record.parameters).toContain('skipped')
    expect(
      record.parameters.some((parameter) =>
        JSON.stringify(parameter).includes('animated_or_multipage_image')
      )
    ).toBe(true)
  })

  it('dead-letters only the exact bounded storage body not_found/404 after one attempt', async () => {
    const response = new Response(
      JSON.stringify({ statusCode: 404, error: 'not_found', message: '{}' }),
      { status: 400, headers: { 'content-type': 'application/json', 'content-length': '1' } }
    )
    download.mockResolvedValue({ data: null, error: { message: '{}', originalError: response } })
    const { db, queries } = scriptedDb('image/png', 512)
    const service = new AssetService(db)
    let failure: unknown
    try {
      await process(service)
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      name: 'ThumbnailProcessingError',
      code: 'THUMBNAIL_SOURCE_NOT_FOUND',
      failureClass: 'source_missing',
      retryable: false,
      httpStatus: 400,
      storageStatus: 404,
    })
    expect(response.bodyUsed).toBe(false)
    expect(upload).not.toHaveBeenCalled()
    await recordFailure(service, failure)
    const saved = jobErrorParameters(queries)
    expect(saved.status).toContain('dead_letter')
    expect(saved.serialized).toContain('THUMBNAIL_SOURCE_NOT_FOUND')
    expect(saved.serialized).toContain('source_missing')
    expect(saved.serialized).toContain('"retryable":false')
    expect(saved.serialized).toContain('"http_status":400')
    expect(saved.serialized).toContain('"storage_status":404')
  })

  it('keeps other storage responses retryable with safe typed metadata', async () => {
    const response = new Response(
      JSON.stringify({ statusCode: 503, error: 'unavailable', message: 'private storage detail' }),
      { status: 503 }
    )
    download.mockResolvedValue({ data: null, error: { message: '{}', originalError: response } })
    const { db, queries } = scriptedDb('image/png', 512)
    const service = new AssetService(db)
    let failure: unknown
    try {
      await process(service)
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      code: 'THUMBNAIL_SOURCE_DOWNLOAD_FAILED',
      failureClass: 'storage',
      retryable: true,
      httpStatus: 503,
      storageStatus: 503,
    })
    await recordFailure(service, failure)
    const saved = jobErrorParameters(queries)
    expect(saved.status).toContain('failed')
    expect(saved.status).not.toContain('dead_letter')
    expect(saved.serialized).toContain('THUMBNAIL_SOURCE_DOWNLOAD_FAILED')
    expect(saved.serialized).toContain('"retryable":true')
    expect(saved.serialized).not.toContain('private storage detail')
  })

  it('keeps an outer HTTP 503 retryable even if its body claims not_found/404', async () => {
    const response = new Response(JSON.stringify({ statusCode: 404, error: 'not_found' }), {
      status: 503,
    })
    download.mockResolvedValue({ data: null, error: { message: '{}', originalError: response } })
    await expect(process(new AssetService(scriptedDb('image/png', 512).db))).rejects.toMatchObject({
      code: 'THUMBNAIL_SOURCE_DOWNLOAD_FAILED',
      retryable: true,
      httpStatus: 503,
      storageStatus: 404,
    })
  })

  it('cancels an oversized error stream despite a deceptive small Content-Length', async () => {
    let reads = 0
    let cancelled = false
    const response = {
      status: 400,
      bodyUsed: false,
      headers: { get: () => '1' },
      clone: () => ({
        body: {
          getReader: () => ({
            read: async () => {
              reads += 1
              return { done: false, value: new Uint8Array(5000) }
            },
            cancel: () => {
              cancelled = true
              return new Promise<void>(() => undefined)
            },
          }),
        },
      }),
    }
    download.mockResolvedValue({ data: null, error: { message: '{}', originalError: response } })
    await expect(process(new AssetService(scriptedDb('image/png', 512).db))).rejects.toMatchObject({
      code: 'THUMBNAIL_SOURCE_DOWNLOAD_FAILED',
      retryable: true,
    })
    expect(reads).toBe(1)
    expect(cancelled).toBe(true)
  })

  it('types thrown network and upload failures without persisting raw provider text', async () => {
    download.mockRejectedValueOnce(new Error('private source path and credential'))
    const network = scriptedDb('image/png', 512)
    const networkService = new AssetService(network.db)
    let networkFailure: unknown
    try {
      await process(networkService)
    } catch (error) {
      networkFailure = error
    }
    expect(networkFailure).toMatchObject({
      code: 'THUMBNAIL_SOURCE_DOWNLOAD_FAILED',
      retryable: true,
    })
    await recordFailure(networkService, networkFailure)
    expect(jobErrorParameters(network.queries).serialized).not.toContain('private source path')

    const source = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#557799' },
    })
      .png()
      .toBuffer()
    download.mockResolvedValue({ data: new Blob([new Uint8Array(source)]), error: null })
    upload.mockResolvedValue({ error: { message: 'private upload path', status: 503 } })
    const uploadDb = scriptedDb('image/png', source.byteLength)
    const uploadService = new AssetService(uploadDb.db)
    let uploadFailure: unknown
    try {
      await process(uploadService)
    } catch (error) {
      uploadFailure = error
    }
    expect(uploadFailure).toMatchObject({
      code: 'THUMBNAIL_UPLOAD_FAILED',
      failureClass: 'storage',
      retryable: true,
      httpStatus: 503,
    })
    await recordFailure(uploadService, uploadFailure)
    const saved = jobErrorParameters(uploadDb.queries)
    expect(saved.status).toContain('failed')
    expect(saved.serialized).not.toContain('private upload path')
  })

  it('records a safe retryable code for unexpected image processor failures', async () => {
    const { db, queries } = scriptedDb('image/png', 512)
    await recordFailure(new AssetService(db), new Error('private path'))
    const saved = jobErrorParameters(queries)
    expect(saved.status).toContain('failed')
    expect(saved.serialized).toContain('THUMBNAIL_PROCESSING_FAILED')
    expect(saved.serialized).toContain('unexpected')
    expect(saved.serialized).not.toContain('private path')
  })
})
