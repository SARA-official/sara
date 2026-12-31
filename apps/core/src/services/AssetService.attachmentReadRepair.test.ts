import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { Database } from '../config/database'

const registration = vi.hoisted(() => ({ registerAssetById: vi.fn(async () => undefined), registerEmailDerivedAssetById: vi.fn(async () => undefined) }))
vi.mock('./prepared-metadata', async importOriginal => ({
  ...(await importOriginal<typeof import('./prepared-metadata')>()), preparedObjectRegistrationService: registration,
}))
const storage = vi.hoisted(() => ({ download: vi.fn(), upload: vi.fn(), listBuckets: vi.fn(), createBucket: vi.fn() }))
vi.mock('../config/env', async () => ({ ...(await import('../config/env-loader')),
  env: { SARA_CORE_API_ONLY: true, SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: '2026-10-01T00:00:00Z' } }))
vi.mock('../lib/auth', () => ({ getSupabaseServiceClient: () => ({ storage: {
  from: () => storage, listBuckets: storage.listBuckets, createBucket: storage.createBucket,
} }) }))

import { AssetService } from './AssetService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-000000000002'
const ASSET = '00000000-0000-4000-8000-000000000003'
const VERSION = '00000000-0000-4000-8000-000000000004'
const ACCOUNT = '00000000-0000-4000-8000-000000000005'
const ATTACHMENT = '00000000-0000-4000-8000-000000000006'
const input = { tenantId: TENANT, userId: USER, assetId: ASSET, assetVersionId: VERSION }
const databases: Kysely<Database>[] = []
const deletionBenchResults: unknown[] = []
afterAll(() => {
  if (process.env.C2A_BENCH_OUTPUT && deletionBenchResults.length) {
    writeFileSync(process.env.C2A_BENCH_OUTPUT, JSON.stringify(deletionBenchResults, null, 2), { mode: 0o600 })
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  storage.download.mockResolvedValue({ data: null, error: { message: 'Object not found', statusCode: '404' } })
  storage.upload.mockResolvedValue({ data: { path: 'owned/attachment.txt' }, error: null })
  storage.listBuckets.mockResolvedValue({ data: [{ id: 'assets', name: 'assets' }], error: null })
})
afterEach(async () => { for (const db of databases.splice(0)) await db.destroy() })

const sourceRow = { email_attachment_id: ATTACHMENT, mime_type: 'text/plain', source_provider: 'google',
  source_account_id: ACCOUNT, provider_message_id: 'message-owned', provider_attachment_id: 'attachment-owned',
  received_at: '2026-10-20T12:00:00Z', sent_at: '2026-10-20T11:59:00Z' }

function fixture(options: { source?: Record<string, unknown> | null; tenant?: string; user?: string; status?: string; readBoundary?: boolean; releaseChecks?: boolean[]; background?: { received_at: string | null; sent_at: string | null } | null } = {}) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
    queries.push(q)
    if (q.sql.includes('email_index_attachment_release_v1')) return { rows: options.releaseChecks?.shift() ? [{
      id: ATTACHMENT, email_message_id: 'message-a', source_provider: 'google', source_account_id: ACCOUNT, source_object_id: 'source-a',
      provider_message_id: 'provider-message-a', provider_attachment_id: 'provider-attachment-a', release_source_hash: 'a'.repeat(64),
    }] : [] }
    if (options.releaseChecks && q.sql.includes('from "asset_processing_jobs"')) return { rows: [] }
    if (q.sql.includes('pg_advisory_lock')) return { rows: [{}] }
    if (q.sql.includes('pg_advisory_unlock')) return { rows: [{}] }
    if (options.readBoundary && /FROM public.integration_account ia/i.test(q.sql)) return { rows: [{ id: ACCOUNT }] }
    if (options.readBoundary && q.sql.startsWith('select')) {
      if (q.sql.includes('from "assets"')) return { rows: [{ id: ASSET, tenant_id: TENANT, owner_id: USER,
        title: 'TEST C2a attachment', original_filename: 'TEST C2a.pdf', mime: 'application/pdf',
        status: 'processing', current_version: 1, no_ai_usage: false, mail_attachment_asset: true }] }
      if (q.sql.includes('from "asset_versions"')) return { rows: [{ id: VERSION, asset_id: ASSET,
        version_number: 1, filename: 'TEST C2a.pdf', mime: 'application/pdf', status: 'processing' }] }
      if (q.sql.includes('from "asset_text"')) return { rows: [] }
    }
    if ('background' in options && q.sql.startsWith('select')) {
      if (q.sql.includes('from "email_attachment"')) return { rows: [{ id: ATTACHMENT, tenant_id: TENANT, user_id: USER,
        asset_id: ASSET, asset_version_id: VERSION, email_message_id: 'message-a', mime_type: 'text/plain' }] }
      if (q.sql.includes('from "asset_versions"')) return { rows: [{ id: VERSION, filename: 'attachment.txt', mime: 'text/plain',
        storage_bucket: 'assets', storage_path: 'owned/attachment.txt' }] }
      if (q.sql.includes('from "email_message"')) return { rows: options.background ? [options.background] : [] }
    }
    if (q.sql.startsWith('select')) {
      const bound = (alias: string, column: string) => {
        const match = q.sql.match(new RegExp(`"${alias}"\\."${column}" = \\$(\\d+)`))
        return match ? q.parameters[Number(match[1]) - 1] : undefined
      }
      const permitted = bound('ea', 'tenant_id') === (options.tenant ?? TENANT) &&
        bound('ea', 'user_id') === (options.user ?? USER) && bound('ia', 'status') === (options.status ?? 'active')
      return { rows: options.source === null || !permitted ? [] : [options.source ?? sourceRow] }
    }
    return { rows: [], numAffectedRows: 1n }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  databases.push(db)
  const service = new AssetService(db)
  const fetch = vi.spyOn(service as any, 'fetchAttachmentBytes').mockResolvedValue({ bytes: Buffer.from('owned attachment bytes\n'), mime: 'text/plain', filename: 'attachment.txt' })
  const finalize = vi.spyOn(service, 'finalizeIngest').mockResolvedValue({})
  const access = vi.fn(async () => ({ filename: 'attachment.txt', mime: 'text/plain', storage_bucket: 'assets', storage_path: 'owned/attachment.txt' }))
  return { service, fetch, finalize, access, queries, repair: () => (service as any).repairMissingMailAttachmentForRead(input, access) }
}


// Load the real Broker graph while the file is collected: cold, it takes longer than any hook or test may.
await import('../toolbroker/internal/InternalCapabilityExecutors')
await import('../ai-employees/canonical/tools/executor/toolBrokerTools')

describe('on-demand owned mail attachment byte repair', () => {
  it.each([404, 410])('C2a harness captures the canonical terminal read result for provider HTTP %s', async status => {
    const { repair, fetch, finalize, queries } = fixture({ readBoundary: true })
    fetch.mockRejectedValueOnce({ response: { status }, message: 'provider fixture: attachment absent' })
    const failure = await repair()
    const update = queries.find(q => q.sql.startsWith('update "email_attachment"'))!
    const storedReason = update.parameters.find(value => value && typeof value === 'object' &&
      (value as { code?: string }).code === 'ATTACHMENT_DELETED_AT_PROVIDER')
    expect(storedReason).toEqual({ code: 'ATTACHMENT_DELETED_AT_PROVIDER', message: 'The attachment was deleted at the provider.' })
    expect(update.parameters).toEqual(expect.arrayContaining([TENANT, USER, ASSET, VERSION, ATTACHMENT]))
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(storage.upload).not.toHaveBeenCalled()
    expect(finalize).not.toHaveBeenCalled()

    // Feed the real repair result through the production tool formatter, not a test renderer.
    const bridge = vi.spyOn(AssetService.prototype, 'ensureDocumentTextForRead').mockResolvedValue(failure)
    let toolResultText: string
    try {
      const { SaraAssetTextReadInternalExecutor } = await import('../toolbroker/internal/InternalCapabilityExecutors')
      const { formatToolBrokerError } = await import('../ai-employees/canonical/tools/executor/toolBrokerTools')
      const db = databases.at(-1)!
      try {
        await new SaraAssetTextReadInternalExecutor(db).execute({ tenantId: TENANT, requestedBy: USER,
          surface: 'chat', chatThreadId: '00000000-0000-4000-8000-000000000007',
          intent: { operation: 'read', entity: 'asset', mode: 'read', asset_id: ASSET, asset_version_id: VERSION },
        } as Parameters<InstanceType<typeof SaraAssetTextReadInternalExecutor>['execute']>[0])
        throw new Error('Expected the canonical Broker executor to report provider deletion')
      } catch (error: any) {
        expect(error.code).toBe('ASSET_TEXT_UNAVAILABLE')
        toolResultText = formatToolBrokerError(error)
      }
      expect(JSON.parse(toolResultText)).toMatchObject({ error_code: 'ASSET_TEXT_UNAVAILABLE', message: expect.stringContaining(failure.reason!),
        // A terminally unreadable source is not an empty search and must not invite a retry.
        runtime_retryable: false, planner_retryable: false })
      expect(bridge).toHaveBeenCalledTimes(1)
    } finally { bridge.mockRestore() }

    const terminal = fixture({ source: { ...sourceRow, dam_error: storedReason } })
    expect(await terminal.repair()).toEqual(failure)
    expect(terminal.fetch).not.toHaveBeenCalled()
    expect(storage.upload).not.toHaveBeenCalled()
    expect(terminal.queries.some(q => /^(insert|update|delete)/i.test(q.sql))).toBe(false)
    deletionBenchResults.push({ providerStatus: status, storedReason, toolResultText,
      providerCalls: fetch.mock.calls.length, terminalProviderCalls: terminal.fetch.mock.calls.length,
      storageUploads: storage.upload.mock.calls.length })
  })

  it.each(['google', 'microsoft'])('repairs the owned %s attachment in its existing version without creating assets', async provider => {
    const { repair, fetch, finalize, access, queries } = fixture({ source: { ...sourceRow, source_provider: provider } })
    expect(await repair()).toEqual({ available: true })
    expect(fetch).toHaveBeenCalledWith(TENANT, { email_attachment_id: ATTACHMENT, source_provider: provider,
      source_account_id: ACCOUNT, provider_message_id: 'message-owned', provider_attachment_id: 'attachment-owned' }, 'text/plain')
    expect(storage.upload).toHaveBeenCalledWith('owned/attachment.txt', expect.any(Buffer), { contentType: 'text/plain', upsert: false })
    expect(finalize).toHaveBeenCalledWith({ tenant_id: TENANT, asset_id: ASSET, asset_version_id: VERSION,
      actual_size: Buffer.byteLength('owned attachment bytes\n'), detected_mime: 'text/plain',
      checksum: createHash('sha256').update('owned attachment bytes\n').digest('hex') }, { skipBackgroundPreparation: false })
    expect(access).toHaveBeenCalledTimes(3)
    const source = queries.find(q => q.sql.includes('from "email_attachment" as "ea"'))!
    for (const expression of [
      '"eas"."tenant_id" = "ea"."tenant_id"', '"eas"."user_id" = "ea"."user_id"',
      '"em"."tenant_id" = "ea"."tenant_id"', '"em"."user_id" = "ea"."user_id"',
      '"ia"."tenant_id" = "eas"."tenant_id"', '"ia"."user_id" = "eas"."user_id"',
      'ia.provider = eas.source_provider::text', '"ea"."deleted_at" is null', '"em"."deleted_at" is null',
    ]) expect(source.sql).toContain(expression)
    expect(source.parameters).toEqual(expect.arrayContaining([TENANT, USER, ASSET, VERSION, 'active', 'google', 'microsoft']))
    expect(queries.some(q => /^(insert|delete)/i.test(q.sql))).toBe(false)
    expect(queries.at(-1)?.sql).toContain('pg_advisory_unlock')
  })

  it.each([
    ['missing source', { source: null }], ['foreign tenant', { tenant: 'foreign' }],
    ['foreign user', { user: 'foreign' }], ['revoked account', { status: 'revoked' }],
  ] as const)('does not contact the provider for %s', async (_label, options) => {
    const { repair, fetch, finalize, queries } = fixture(options)
    expect(await repair()).toMatchObject({ available: false, reason: expect.stringContaining('source is unavailable') })
    expect(fetch).not.toHaveBeenCalled()
    expect(storage.upload).not.toHaveBeenCalled()
    expect(finalize).not.toHaveBeenCalled()
    expect(queries.some(q => /^(insert|update|delete)/i.test(q.sql))).toBe(false)
    expect(queries.at(-1)?.sql).toContain('pg_advisory_unlock')
  })

  it.each([404, 410, 403])('persists the distinct provider failure for HTTP %s', async status => {
    const { repair, fetch, finalize, queries } = fixture()
    fetch.mockRejectedValueOnce({ response: { status }, message: 'provider failure' })
    const code = status === 403 ? 'ATTACHMENT_ACCESS_DENIED' : 'ATTACHMENT_DELETED_AT_PROVIDER'
    expect(await repair()).toMatchObject({ available: false, reason: expect.stringContaining(code) })
    const update = queries.find(q => q.sql.startsWith('update "email_attachment"'))!
    expect(update).toBeDefined()
    expect(update.parameters).toContainEqual(expect.objectContaining({ code }))
    expect(update.parameters).toEqual(expect.arrayContaining([TENANT, USER, ASSET, VERSION, ATTACHMENT]))
    expect(update.sql).toContain('"deleted_at" is null')
    expect(finalize).not.toHaveBeenCalled()
    expect(storage.upload).not.toHaveBeenCalled()
    expect(queries.at(-1)?.sql).toContain('pg_advisory_unlock')
  })

  it('rechecks storage under the lock and reuses existing bytes without provider acquisition', async () => {
    const { repair, fetch, finalize, queries } = fixture()
    storage.download.mockImplementationOnce(async () => {
      expect(queries.at(-1)?.sql).toContain('pg_advisory_lock')
      return { data: new Blob(['already stored']), error: null }
    })
    expect(await repair()).toEqual({ available: true })
    expect(fetch).not.toHaveBeenCalled()
    expect(finalize).not.toHaveBeenCalled()
    expect(storage.upload).not.toHaveBeenCalled()
    expect(queries.filter(q => q.sql.includes('from "email_attachment"'))).toHaveLength(0)
  })

  it('repairs missing bytes when storage returns the observed untyped HTTP 400 instead of a not-found message', async () => {
    const { repair, fetch, finalize } = fixture()
    storage.download.mockResolvedValueOnce({ data: null,
      error: { name: 'StorageUnknownError', message: '{}', originalError: { status: 400 } } })
    expect(await repair()).toEqual({ available: true })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(storage.upload).toHaveBeenCalledWith('owned/attachment.txt', expect.any(Buffer), { contentType: 'text/plain', upsert: false })
    expect(finalize).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['old received mail', '2026-09-01T00:00:00Z', '2026-10-20T00:00:00Z', true],
    ['old sent-only mail', null, '2026-09-01T00:00:00Z', true],
    ['new mail', '2026-10-20T00:00:00Z', '2026-09-01T00:00:00Z', false],
  ] as const)('uses original mail timestamp to control background preparation for %s', async (_label, received_at, sent_at, skip) => {
    const { repair, finalize } = fixture({ source: { ...sourceRow, received_at, sent_at } })
    expect(await repair()).toEqual({ available: true })
    expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ asset_version_id: VERSION }), { skipBackgroundPreparation: skip })
  })

  it('keeps the winning stored object metadata when a concurrent upload already created its bytes', async () => {
    const { repair, finalize, queries } = fixture()
    storage.upload.mockResolvedValueOnce({ data: null, error: { message: 'The resource already exists', statusCode: '409' } })
    expect(await repair()).toEqual({ available: true })
    expect(storage.upload).toHaveBeenCalledWith('owned/attachment.txt', expect.any(Buffer), { contentType: 'text/plain', upsert: false })
    expect(finalize).not.toHaveBeenCalled()
    expect(queries.some(q => /^(insert|update|delete)/i.test(q.sql))).toBe(false)
    expect(queries.at(-1)?.sql).toContain('pg_advisory_unlock')
  })

  it('rechecks access after acquisition before writing storage', async () => {
    const { repair, access, finalize } = fixture()
    access.mockResolvedValueOnce({ filename: 'attachment.txt', mime: 'text/plain', storage_bucket: 'assets', storage_path: 'owned/attachment.txt' })
      .mockRejectedValueOnce({ statusCode: 403, message: 'access revoked' })
    expect(await repair()).toMatchObject({ available: false, reason: expect.stringContaining('ATTACHMENT_ACCESS_DENIED') })
    expect(storage.upload).not.toHaveBeenCalled()
    expect(finalize).not.toHaveBeenCalled()
  })

  it('reuses the persisted terminal provider-deletion reason without another provider request', async () => {
    const { repair, fetch, queries } = fixture({ source: { ...sourceRow,
      dam_error: { code: 'ATTACHMENT_DELETED_AT_PROVIDER', message: 'The attachment was deleted at the provider.' } } })
    expect(await repair()).toMatchObject({ available: false, reason: expect.stringContaining('ATTACHMENT_DELETED_AT_PROVIDER') })
    expect(fetch).not.toHaveBeenCalled()
    expect(storage.upload).not.toHaveBeenCalled()
    expect(queries.some(q => q.sql.startsWith('update'))).toBe(false)
  })

  it.each([true, false])('finalizeIngest preserves persistence while suppressing all background hooks only when requested (skip=%s)', async skip => {
    const { service, finalize, queries } = fixture()
    finalize.mockRestore()
    vi.spyOn(service as any, 'getAssetVersionForFinalize').mockResolvedValue({
      version: { filename: 'attachment.txt', mime: 'text/plain', version_number: 1 }, asset: { mime: 'text/plain' },
    })
    vi.spyOn(service as any, 'insertAuditLog').mockResolvedValue(undefined)
    vi.spyOn(service, 'getById').mockResolvedValue({ id: ASSET } as any)
    const enqueue = vi.spyOn(service as any, 'enqueuePostUploadJobs').mockResolvedValue(undefined)
    const knowledge = vi.spyOn(service as any, 'queueAssetKnowledgeRefresh').mockImplementation(() => undefined)
    await service.finalizeIngest({ tenant_id: TENANT, asset_id: ASSET, asset_version_id: VERSION,
      actual_size: 5, detected_mime: 'text/plain' }, { skipBackgroundPreparation: skip })
    expect(queries.filter(q => q.sql.startsWith('update')).map(q => q.sql.split(' ')[1])).toEqual(['"asset_versions"', '"assets"'])
    expect(enqueue).toHaveBeenCalledTimes(skip ? 0 : 1)
    expect(registration.registerAssetById).toHaveBeenCalledTimes(skip ? 0 : 1)
    expect(knowledge).toHaveBeenCalledTimes(skip ? 0 : 1)
  })

})


describe('background mail attachment ingest cost boundary', () => {
  it.each([
    { label: 'old mail', background: { received_at: '2026-09-01T00:00:00Z', sent_at: '2026-09-01T00:00:00Z' }, localOnly: true },
    { label: 'unknown mail timestamp', background: null, localOnly: true },
    { label: 'new mail', background: { received_at: '2026-10-20T00:00:00Z', sent_at: '2026-10-20T00:00:00Z' }, localOnly: false },
  ])('downloads $label while keeping its allowed enrichment path', async ({ background, localOnly }) => {
    const { service, finalize, fetch, queries } = fixture({ background })
    const local = vi.spyOn(service as any, 'ensureUploadedDocumentTextForRead').mockResolvedValue({ available: true })
    await (service as any).processAttachmentIngestJob('job-a', { email_attachment_id: ATTACHMENT,
      source_provider: 'google', source_account_id: ACCOUNT, provider_message_id: 'provider-message-a',
      provider_attachment_id: 'provider-attachment-a' })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(storage.upload).toHaveBeenCalledWith('owned/attachment.txt', expect.any(Buffer), { contentType: 'text/plain', upsert: false })
    expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: TENANT, asset_id: ASSET,
      asset_version_id: VERSION }), { skipBackgroundPreparation: localOnly })
    expect(local).toHaveBeenCalledTimes(localOnly ? 1 : 0)
    expect(registration.registerEmailDerivedAssetById).toHaveBeenCalledTimes(localOnly ? 0 : 1)
    if (localOnly) expect(local).toHaveBeenCalledWith({ tenantId: TENANT, userId: USER, assetId: ASSET, assetVersionId: VERSION })
    const message = queries.find(query => query.sql.includes('from "email_message"'))!
    expect(message.parameters).toEqual(['message-a', TENANT, USER])
    expect(message.sql).toContain('"deleted_at" is null')
    expect(queries.some(query => query.sql.startsWith('insert'))).toBe(false)
  })
})


describe('released signal attachment execution', () => {
  const payload = { email_attachment_id: ATTACHMENT, source_provider: 'google', source_account_id: ACCOUNT,
    provider_message_id: 'provider-message-a', provider_attachment_id: 'provider-attachment-a', index_release_source_hash: 'a'.repeat(64) }
  const owner = <T>(fn: () => T) => runWithDatabaseTenantContext({ tenantId: TENANT, userId: USER, tenantRole: 'worker' }, fn)
  const old = { received_at: '2020-01-01T00:00:00Z', sent_at: null }

  it('fetches an approved historical signal through the canonical ingest and preparation path', async () => {
    const { service, fetch, finalize } = fixture({ background: old, releaseChecks: [true, true, true] })
    await owner(() => (service as any).processAttachmentIngestJob('job-signal', payload))
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(storage.upload).toHaveBeenCalledTimes(1)
    expect(finalize).toHaveBeenCalledWith(expect.anything(), { skipBackgroundPreparation: false })
    expect(registration.registerEmailDerivedAssetById).toHaveBeenCalledTimes(1)
  })

  it.each([
    { label: 'before provider fetch', checks: [false], fetches: 0, uploads: 0 },
    { label: 'after fetch before storage', checks: [true, false], fetches: 1, uploads: 0 },
    { label: 'after storage before publication', checks: [true, true, false], fetches: 1, uploads: 1 },
  ])('rejects revocation $label without publishing a ready attachment', async ({ checks, fetches, uploads }) => {
    const { service, fetch, finalize, queries } = fixture({ background: old, releaseChecks: checks })
    await expect(owner(() => (service as any).processAttachmentIngestJob('job-signal', payload)))
      .rejects.toMatchObject({ code: 'EMAIL_INDEX_RELEASE_REVOKED' })
    expect(fetch).toHaveBeenCalledTimes(fetches)
    expect(storage.upload).toHaveBeenCalledTimes(uploads)
    expect(finalize).not.toHaveBeenCalled()
    expect(registration.registerEmailDerivedAssetById).not.toHaveBeenCalled()
    expect(queries.some(q => q.parameters.includes('ready'))).toBe(false)
    expect(queries.some(q => q.parameters.includes('skipped'))).toBe(true)
  })

  it('refuses a stale source pointer and a foreign actor before provider fetch', async () => {
    for (const foreign of [false, true]) {
      const { service, fetch } = fixture({ background: old, releaseChecks: [true] })
      await expect(runWithDatabaseTenantContext({ tenantId: TENANT, userId: foreign ? ACCOUNT : USER }, () =>
        (service as any).processAttachmentIngestJob('job-signal', { ...payload,
          provider_attachment_id: foreign ? payload.provider_attachment_id : 'stale-pointer' })))
        .rejects.toMatchObject({ code: 'EMAIL_INDEX_RELEASE_REVOKED' })
      expect(fetch).not.toHaveBeenCalled()
    }
  })

  it('stores the exact approval hash on the existing attachment job without fetching inline', async () => {
    const { service, fetch, queries } = fixture({ background: old, releaseChecks: [true, true] })
    vi.spyOn(service, 'initIngest').mockResolvedValue({ asset_id: ASSET, asset_version_id: VERSION,
      dedup_reused: false, version_status: 'uploading' } as any)
    await owner(() => service.prepareEmailAttachmentIngest({ ...payload, tenant_id: TENANT, user_id: USER,
      email_message_id: 'message-a', source_object_id: 'source-a', filename: 'signal.txt', mime: 'text/plain', size_bytes: 10 }))
    const inserted = queries.find(q => q.sql.startsWith('insert into "asset_processing_jobs"'))!
    expect(inserted).toBeDefined()
    expect(inserted.parameters).toContainEqual(expect.objectContaining({ index_release_source_hash: payload.index_release_source_hash,
      email_attachment_id: ATTACHMENT, provider_attachment_id: payload.provider_attachment_id }))
    expect(fetch).not.toHaveBeenCalled()
    expect(storage.upload).not.toHaveBeenCalled()
  })

  it('checks release before creating assets or queueing a job', async () => {
    const { service, queries } = fixture({ background: old, releaseChecks: [false] })
    const init = vi.spyOn(service, 'initIngest')
    await expect(owner(() => service.prepareEmailAttachmentIngest({ ...payload, tenant_id: TENANT, user_id: USER,
      email_message_id: 'message-a', source_object_id: 'source-a', filename: 'signal.txt', mime: 'text/plain', size_bytes: 10 })))
      .rejects.toMatchObject({ code: 'EMAIL_INDEX_RELEASE_REVOKED' })
    expect(init).not.toHaveBeenCalled()
    expect(queries.some(q => q.sql.startsWith('insert'))).toBe(false)
  })
})
