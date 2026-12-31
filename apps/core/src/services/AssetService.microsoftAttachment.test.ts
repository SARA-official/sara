import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const graph = vi.hoisted(() => ({
  metadata: vi.fn(),
  raw: vi.fn(),
  paths: [] as string[],
  responseTypes: [] as string[],
  clientOptions: [] as any[],
}))
const getValidAccessToken = vi.hoisted(() => vi.fn())
vi.mock('../config/env', () => ({ env: {} }))
vi.mock('../lib/auth', () => ({ getSupabaseServiceClient: vi.fn() }))
vi.mock('./IntegrationAccountService', () => ({
  integrationAccountService: { getValidAccessToken },
}))
vi.mock('./MicrosoftEmailService', () => ({
  createProtectedMicrosoftMailClient: (options: any) => {
    graph.clientOptions.push(options)
    return {
      api: (path: string) => {
        graph.paths.push(path)
        if (path.endsWith('/$value')) {
          return {
            responseType: (type: string) => {
              graph.responseTypes.push(type)
              return { get: graph.raw }
            },
          }
        }
        return { get: graph.metadata }
      },
    }
  },
}))

import type { Database } from '../config/database'
import { AssetService } from './AssetService'

const TENANT = 'tenant-test-id'
const ACCOUNT = '00000000-0000-4000-8000-00000000000a'
const VERSION = '00000000-0000-4000-8000-00000000000b'
const JOB = '00000000-0000-4000-8000-00000000000c'
const payload = {
  email_attachment_id: '00000000-0000-4000-8000-00000000000d',
  source_provider: 'microsoft' as const,
  source_account_id: ACCOUNT,
  provider_message_id: 'message-test-id',
  provider_attachment_id: 'attachment-test-id',
}

function scriptedDb() {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.sql.includes('from "integration_account"')) {
          return { rows: [{ id: ACCOUNT, tenant_id: TENANT }] }
        }
        if (query.sql.includes('update "asset_processing_jobs"')) {
          return { rows: [{ id: JOB }] }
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

async function fetch(service: AssetService, mimeHint?: string | null) {
  return (
    service as unknown as {
      fetchMicrosoftAttachment: (
        tenantId: string,
        input: typeof payload,
        mime?: string | null
      ) => Promise<{ bytes: Buffer; mime: string | null; filename: string | null }>
    }
  ).fetchMicrosoftAttachment(TENANT, payload, mimeHint)
}

function responseWithChunks(chunks: Uint8Array[], headers: Record<string, string> = {}) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    }),
    { status: 200, headers }
  )
}

beforeEach(() => {
  graph.metadata.mockReset()
  graph.raw.mockReset()
  graph.paths.length = 0
  graph.responseTypes.length = 0
  graph.clientOptions.length = 0
  getValidAccessToken.mockReset()
  getValidAccessToken.mockResolvedValue('test-access-token')
})

describe('AssetService Microsoft attachment acquisition', () => {
  it('returns exact raw MIME bytes for an itemAttachment without contentBytes', async () => {
    const mime = Buffer.from('From: sender@example.test\r\nSubject: hello\r\n\r\nBody\r\n')
    graph.metadata.mockResolvedValue({
      '@odata.type': '#microsoft.graph.itemAttachment',
      name: 'forwarded.eml',
    })
    graph.raw.mockResolvedValue(
      responseWithChunks([mime.subarray(0, 17), mime.subarray(17)], {
        'content-type': 'message/rfc822',
      })
    )
    const { db, queries } = scriptedDb()
    const result = await fetch(new AssetService(db))

    expect(graph.clientOptions[0]).toMatchObject({
      accessToken: 'test-access-token',
      tenantId: TENANT,
      messageId: payload.provider_message_id,
      attachmentId: payload.provider_attachment_id,
      maxBytes: Math.ceil((50 * 1024 * 1024) / 3) * 4 + 1024 * 1024,
    })
    expect(result.bytes.equals(mime)).toBe(true)
    expect(result).toMatchObject({ mime: 'message/rfc822', filename: 'forwarded.eml' })
    expect(graph.paths).toEqual([
      '/me/messages/message-test-id/attachments/attachment-test-id',
      '/me/messages/message-test-id/attachments/attachment-test-id/$value',
    ])
    expect(graph.responseTypes).toEqual(['raw'])
    expect(queries[0]?.sql).toContain('"tenant_id" =')
    expect(queries[0]?.parameters).toEqual([TENANT, ACCOUNT])
  })

  it('uses raw MIME when message/rfc822 is known from the stored attachment', async () => {
    graph.metadata.mockResolvedValue({ name: 'forwarded.eml' })
    graph.raw.mockResolvedValue(responseWithChunks([Buffer.from('From: x\r\n\r\ny')]))
    const result = await fetch(new AssetService(scriptedDb().db), 'message/rfc822')
    expect(result.mime).toBe('message/rfc822')
    expect(result.bytes.toString()).toBe('From: x\r\n\r\ny')
    expect(graph.raw).toHaveBeenCalledOnce()
  })

  it.each([
    ['application/octet-stream', Buffer.from([0, 1, 2, 127, 255])],
    ['message/rfc822', Buffer.from('From: file@example.test\r\n\r\nMail\r\n')],
  ] as const)('keeps a valid %s fileAttachment on the contentBytes path', async (mime, source) => {
    graph.metadata.mockResolvedValue({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: 'source.bin',
      contentType: mime,
      contentBytes: source.toString('base64'),
    })
    const result = await fetch(new AssetService(scriptedDb().db))
    expect(result.bytes.equals(source)).toBe(true)
    expect(result).toMatchObject({ mime, filename: 'source.bin' })
    expect(graph.raw).not.toHaveBeenCalled()
  })

  it('classifies deterministic missing contentBytes as immediate nonretryable job failure', async () => {
    graph.metadata.mockResolvedValue({ '@odata.type': '#microsoft.graph.fileAttachment' })
    const { db, queries } = scriptedDb()
    const service = new AssetService(db)
    let failure: unknown
    try {
      await fetch(service)
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      name: 'NonRetryableAssetIngestError',
      code: 'MICROSOFT_ATTACHMENT_CONTENT_MISSING',
    })
    vi.spyOn(service as any, 'finalizeAssetVersionStatus').mockResolvedValue(undefined)
    await (service as any).markProcessingJobFailure(
      {
        id: JOB,
        asset_version_id: VERSION,
        attempts: 1,
        max_attempts: 3,
        locked_by: 'worker',
      },
      failure
    )
    const update = queries.find((query) => query.sql.includes('update "asset_processing_jobs"'))!
    expect(update.parameters).toContain('dead_letter')
    expect(update.parameters).not.toContain('failed')
    expect(
      update.parameters.some((parameter) =>
        JSON.stringify(parameter).includes('MICROSOFT_ATTACHMENT_CONTENT_MISSING')
      )
    ).toBe(true)
  })

  it.each([
    [
      { '@odata.type': '#microsoft.graph.fileAttachment', contentBytes: 'not-base64!' },
      'MICROSOFT_ATTACHMENT_CONTENT_INVALID',
      null,
    ],
    [
      { '@odata.type': '#microsoft.graph.referenceAttachment' },
      'MICROSOFT_ATTACHMENT_UNSUPPORTED_TYPE',
      'message/rfc822',
    ],
  ])(
    'rejects invalid or unsupported attachment bytes without retry',
    async (attachment, code, mimeHint) => {
      graph.metadata.mockResolvedValue(attachment)
      await expect(fetch(new AssetService(scriptedDb().db), mimeHint)).rejects.toMatchObject({
        name: 'NonRetryableAssetIngestError',
        code,
      })
      expect(graph.raw).not.toHaveBeenCalled()
    }
  )

  it('cancels raw acquisition when the stream exceeds 50 MiB despite a small header', async () => {
    graph.metadata.mockResolvedValue({ '@odata.type': '#microsoft.graph.itemAttachment' })
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(25 * 1024 * 1024))
        controller.enqueue(new Uint8Array(25 * 1024 * 1024 + 1))
      },
      cancel() {
        cancelled = true
      },
    })
    graph.raw.mockResolvedValue(
      new Response(body, {
        headers: { 'content-length': '1' },
      })
    )
    await expect(fetch(new AssetService(scriptedDb().db))).rejects.toMatchObject({
      code: 'MICROSOFT_ATTACHMENT_TOO_LARGE',
    })
    expect(cancelled).toBe(true)
  })

  it('leaves a raw Graph 503 response retryable', async () => {
    graph.metadata.mockResolvedValue({ '@odata.type': '#microsoft.graph.itemAttachment' })
    graph.raw.mockResolvedValue(new Response(null, { status: 503 }))
    const { db, queries } = scriptedDb()
    const service = new AssetService(db)
    let failure: unknown
    try {
      await fetch(service)
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      name: 'Error',
      message: 'Microsoft raw attachment request failed (HTTP 503)',
    })
    vi.spyOn(service as any, 'finalizeAssetVersionStatus').mockResolvedValue(undefined)
    await (service as any).markProcessingJobFailure(
      {
        id: JOB,
        asset_version_id: VERSION,
        attempts: 1,
        max_attempts: 3,
        locked_by: 'worker',
      },
      failure
    )
    const update = queries.find((query) => query.sql.includes('update "asset_processing_jobs"'))!
    expect(update.parameters).toContain('failed')
    expect(update.parameters).not.toContain('dead_letter')
  })
})
