import { createHash } from 'node:crypto'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import {
  INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA,
  INTERNAL_TOOL_BROKER_RESULT_KIND,
  TOOL_BROKER_RESULT_RETENTION_POLICY,
} from '../toolbroker/ToolBrokerPersistenceBudget'

const storage = vi.hoisted(() => ({
  upload: vi.fn(),
  download: vi.fn(),
  remove: vi.fn(),
}))

vi.mock('../lib/auth', () => ({
  getSupabaseServiceClient: () => ({
    storage: { from: () => storage },
  }),
}))

import { AssetService } from './AssetService'
import { clearDatabaseTenantContext, enterDatabaseTenantContext } from './DatabaseTenantContext'

const TENANT = '00000000-0000-4000-8000-00000000000a'
const OWNER = '00000000-0000-4000-8000-00000000000b'
const RUN = '00000000-0000-4000-8000-00000000000c'
const VERSION = '00000000-0000-4000-8000-00000000000d'

function scriptedDb(rowsFor: (query: CompiledQuery) => unknown[]) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return { rows: rowsFor(query) }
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

function backingRow(bytes: Buffer, expiresAt = '2026-10-28T00:00:00.000Z') {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return {
    owner_id: OWNER,
    storage_bucket: 'assets',
    storage_path: `${TENANT}/internal/result.json`,
    checksum: sha256,
    size_bytes: bytes.byteLength,
    metadata: {
      schema: INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA,
      internal_only: true,
      internal_kind: INTERNAL_TOOL_BROKER_RESULT_KIND,
      broker_run_id: RUN,
      principal_kind: 'user',
      principal_tenant_id: TENANT,
      principal_user_id: OWNER,
      upload_reservation_id: '00000000-0000-4000-8000-000000000010',
      sha256,
      expires_at: expiresAt,
      retention_policy: TOOL_BROKER_RESULT_RETENTION_POLICY,
    } as Record<string, unknown>,
  }
}

function lifecycle() {
  return {
    reserve: vi.fn(async () => ({
      id: '00000000-0000-4000-8000-000000000010',
      tenantId: TENANT,
      userId: OWNER,
      reservedBytes: 1,
      reservedObjects: 1,
      reservedDrafts: 0,
      expiresAt: new Date('2026-09-28T01:00:00.000Z'),
    })),
    bindPending: vi.fn(async () => undefined),
    settle: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
    finalizeExclusiveInternalReclaimInTransaction: vi.fn(async () => true),
  }
}

describe('AssetService internal Tool Broker result backing', () => {
  beforeEach(() => {
    enterDatabaseTenantContext({
      tenantId: TENANT,
      userId: OWNER,
      tenantRole: 'user',
      isPlatformAdmin: false,
    })
    storage.upload.mockReset().mockResolvedValue({ data: {}, error: null })
    storage.download.mockReset()
    storage.remove.mockReset().mockResolvedValue({ data: {}, error: null })
  })

  afterEach(() => {
    clearDatabaseTenantContext()
  })

  it('excludes the internal marker from list, detail, chat placement, and generated reuse', async () => {
    const { db, queries } = scriptedDb(() => [])
    const service = new AssetService(db)

    await service.list({ tenant_id: TENANT, limit: 10 })
    await expect(service.getById(TENANT, '00000000-0000-4000-8000-00000000000e')).rejects.toThrow(
      'Asset not found'
    )
    await expect(
      service.placeChatUpload({
        tenant_id: TENANT,
        actor_id: OWNER,
        asset_id: '00000000-0000-4000-8000-00000000000e',
        thread_id: '00000000-0000-4000-8000-00000000000f',
      })
    ).rejects.toThrow('Asset not found')
    await expect(
      service.findGeneratedAssetByChecksum({
        tenant_id: TENANT,
        filename: 'tool-broker-result.json',
        mime: 'application/json',
        checksum: 'a'.repeat(64),
      })
    ).resolves.toBeNull()

    const assetQueries = queries.filter((query) => query.sql.includes('from "assets"'))
    expect(assetQueries).toHaveLength(4)
    for (const query of assetQueries) {
      expect(query.sql.toLowerCase()).toContain('not exists')
      expect(query.sql).toContain('public.asset_versions')
      expect(query.parameters).toContain(INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA)
    }
  })

  it('writes the exact bytes and only the internal asset plus immutable version rows', async () => {
    const { db, queries } = scriptedDb((query) =>
      query.sql.startsWith('update "asset') ? [{ id: VERSION }] : []
    )
    const quota = lifecycle()
    const service = new AssetService(db, quota)
    const bytes = Buffer.from(JSON.stringify({ records: ['exact', 'bytes'] }), 'utf8')
    const sha256 = createHash('sha256').update(bytes).digest('hex')

    const persisted = await service.persistInternalToolBrokerResult({
      tenantId: TENANT,
      principal: { kind: 'user', userId: OWNER },
      brokerRunId: RUN,
      bytes,
      sha256,
      expiresAt: new Date('2099-10-28T00:00:00.000Z'),
      retentionPolicy: TOOL_BROKER_RESULT_RETENTION_POLICY,
    })

    expect(storage.upload).toHaveBeenCalledTimes(1)
    expect(storage.upload.mock.calls[0]?.[1]).toEqual(bytes)
    expect(persisted).toMatchObject({ sha256, sizeBytes: bytes.byteLength })
    expect(queries.slice(0, 2).map((query) => query.sql.replaceAll('"', ''))).toEqual([
      expect.stringMatching(/^insert into assets /),
      expect.stringMatching(/^insert into asset_versions /),
    ])
    const compiled = queries
      .map((query) => `${query.sql} ${JSON.stringify(query.parameters)}`)
      .join('\n')
    expect(compiled).toContain(INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA)
    expect(compiled).toContain(TOOL_BROKER_RESULT_RETENTION_POLICY)
    expect(compiled).not.toMatch(/object_ref|asset_audit_log|asset_processing_job|knowledge/i)
    expect(quota.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        bytes: bytes.byteLength,
        drafts: 0,
        resourceClass: 'tool_broker_result_backing',
      })
    )
    expect(quota.bindPending).toHaveBeenCalledTimes(1)
    expect(quota.settle).toHaveBeenCalledWith(
      expect.objectContaining({ observedBytes: bytes.byteLength, checksum: sha256 })
    )
    expect(quota.release).not.toHaveBeenCalled()
    expect(queries[0]?.parameters).toContain('uploading')
    expect(queries[1]?.parameters).toContain('uploading')
  })

  it('binds a headless backing to the exact run without recording a lifecycle user', async () => {
    const { db, queries } = scriptedDb((query) =>
      query.sql.startsWith('update "asset') ? [{ id: VERSION }] : []
    )
    const quota = lifecycle()
    const service = new AssetService(db, quota)
    const bytes = Buffer.from('{"headless":true}', 'utf8')

    await service.persistInternalToolBrokerResult({
      tenantId: TENANT,
      principal: { kind: 'run', brokerRunId: RUN },
      brokerRunId: RUN,
      bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      expiresAt: new Date('2099-10-28T00:00:00.000Z'),
      retentionPolicy: TOOL_BROKER_RESULT_RETENTION_POLICY,
    })

    expect(quota.reserve).toHaveBeenCalledWith(expect.objectContaining({ userId: null }))
    expect(quota.settle).toHaveBeenCalledWith(expect.objectContaining({ userId: null }))
    expect(queries[0]?.parameters).toContain(RUN)
    expect(queries[1]?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principal_kind: 'run',
          principal_tenant_id: TENANT,
          principal_run_id: RUN,
          retention_policy: TOOL_BROKER_RESULT_RETENTION_POLICY,
        }),
        RUN,
      ])
    )
  })

  it('fails closed before storage when a run principal marker is missing or foreign', async () => {
    const bytes = Buffer.from('{"headless":true}', 'utf8')
    const row = backingRow(bytes)
    row.owner_id = RUN
    row.metadata = {
      ...row.metadata,
      principal_kind: 'run',
      principal_run_id: RUN,
      principal_tenant_id: '00000000-0000-4000-8000-000000000099',
    }
    const { db } = scriptedDb((query) =>
      query.sql.includes('inner join "asset_versions"') ? [row] : []
    )
    const service = new AssetService(db)

    await expect(
      service.readInternalToolBrokerResult({
        tenantId: TENANT,
        assetVersionId: VERSION,
        expectedPrincipal: { kind: 'run', brokerRunId: RUN },
        expectedBrokerRunId: RUN,
        expectedSha256: row.checksum,
      })
    ).resolves.toBeNull()
    expect(storage.download).not.toHaveBeenCalled()
  })

  it('leaves a tracked pending row and releases quota when upload fails', async () => {
    const { db, queries } = scriptedDb(() => [])
    const quota = lifecycle()
    const service = new AssetService(db, quota)
    const revoke = vi.spyOn(service, 'revokeInternalToolBrokerResult').mockResolvedValue(true)
    const bytes = Buffer.from('{"pending":true}', 'utf8')
    storage.upload.mockResolvedValueOnce({
      data: null,
      error: { message: 'storage unavailable' },
    })

    await expect(
      service.persistInternalToolBrokerResult({
        tenantId: TENANT,
        principal: { kind: 'user', userId: OWNER },
        brokerRunId: RUN,
        bytes,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        expiresAt: new Date('2099-10-28T00:00:00.000Z'),
        retentionPolicy: TOOL_BROKER_RESULT_RETENTION_POLICY,
      })
    ).rejects.toThrow('storage unavailable')

    expect(queries.slice(0, 2).every((query) => query.parameters.includes('uploading'))).toBe(true)
    expect(quota.bindPending).toHaveBeenCalledTimes(1)
    expect(quota.settle).not.toHaveBeenCalled()
    expect(quota.release).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: 'internal_tool_broker_upload_failed' })
    )
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith(
      expect.objectContaining({
        storageWriteObserved: true,
        preserveLateCleanupMarker: true,
        uploadTerminalAcknowledged: false,
      })
    )
  })

  it('retains retry ownership when an attempted upload fails without a terminal acknowledgement', async () => {
    const { db, queries } = scriptedDb((query) =>
      query.sql.startsWith('update "asset_versions"') ? [{ id: VERSION }] : []
    )
    const quota = lifecycle()
    const service = new AssetService(db, quota)
    const revoke = vi.spyOn(service, 'revokeInternalToolBrokerResult').mockResolvedValue(false)
    storage.upload.mockRejectedValueOnce(new Error('provider request timed out'))
    const bytes = Buffer.from('{"uncertain":true}', 'utf8')

    await expect(
      service.persistInternalToolBrokerResult({
        tenantId: TENANT,
        principal: { kind: 'user', userId: OWNER },
        brokerRunId: RUN,
        bytes,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        expiresAt: new Date('2099-10-28T00:00:00.000Z'),
        retentionPolicy: TOOL_BROKER_RESULT_RETENTION_POLICY,
      })
    ).rejects.toThrow('provider request timed out')

    expect(revoke).toHaveBeenCalledWith(
      expect.objectContaining({
        storageWriteObserved: true,
        preserveLateCleanupMarker: true,
        uploadTerminalAcknowledged: false,
      })
    )
    expect(storage.remove).toHaveBeenCalledTimes(1)
    const versionUpdates = queries.filter((query) =>
      query.sql.startsWith('update "asset_versions"')
    )
    expect(versionUpdates.some((query) => query.sql.includes('late_storage_cleanup_pending'))).toBe(
      true
    )
    expect(
      versionUpdates.some((query) =>
        query.sql.includes("metadata - 'late_storage_cleanup_pending'")
      )
    ).toBe(false)
  })

  it('records late-upload retry ownership before compensating storage removal', async () => {
    const { db, queries } = scriptedDb((query) =>
      query.sql.startsWith('update "asset_versions"') ? [{ id: VERSION }] : []
    )
    const quota = lifecycle()
    quota.settle.mockRejectedValueOnce(new Error('reservation expired'))
    const service = new AssetService(db, quota)
    const revoke = vi.spyOn(service, 'revokeInternalToolBrokerResult').mockResolvedValue(false)
    storage.remove.mockImplementationOnce(async () => {
      expect(
        queries.some(
          (query) =>
            query.sql.startsWith('update "asset_versions"') &&
            query.sql.includes('late_storage_cleanup_pending')
        )
      ).toBe(true)
      return { data: {}, error: null }
    })
    const bytes = Buffer.from('{"late":true}', 'utf8')

    await expect(
      service.persistInternalToolBrokerResult({
        tenantId: TENANT,
        principal: { kind: 'user', userId: OWNER },
        brokerRunId: RUN,
        bytes,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        expiresAt: new Date('2099-10-28T00:00:00.000Z'),
        retentionPolicy: TOOL_BROKER_RESULT_RETENTION_POLICY,
      })
    ).rejects.toThrow('reservation expired')

    expect(storage.remove).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith(
      expect.objectContaining({
        storageWriteObserved: true,
        uploadTerminalAcknowledged: true,
      })
    )
    const versionUpdates = queries.filter((query) =>
      query.sql.startsWith('update "asset_versions"')
    )
    expect(versionUpdates[0]?.sql).toContain('late_storage_cleanup_pending')
    expect(versionUpdates.at(-1)?.sql).toContain("metadata - 'late_storage_cleanup_pending'")
  })

  it('returns exact content only while marker, retention, and checksum remain valid', async () => {
    const bytes = Buffer.from('{"answer":"exact"}', 'utf8')
    const row = backingRow(bytes)
    const { db, queries } = scriptedDb((query) =>
      query.sql.includes('inner join "asset_versions"') ? [row] : []
    )
    const service = new AssetService(db)
    storage.download.mockResolvedValue({ data: { arrayBuffer: async () => bytes }, error: null })

    await expect(
      service.readInternalToolBrokerResult({
        tenantId: TENANT,
        assetVersionId: VERSION,
        expectedPrincipal: { kind: 'user', userId: OWNER },
        expectedBrokerRunId: RUN,
        expectedSha256: row.checksum,
        now: new Date('2026-09-28T00:00:00.000Z'),
      })
    ).resolves.toEqual({
      bytes,
      sha256: row.checksum,
      expiresAt: new Date('2026-10-28T00:00:00.000Z'),
    })
    const readQuery = queries[0]!
    expect(readQuery.sql).toContain('"a"."tenant_id" =')
    expect(readQuery.sql).toContain('"a"."read_only" =')
    expect(readQuery.sql).toContain('"a"."no_ai_usage" =')
    expect(readQuery.sql).toContain('"a"."status" =')
    expect(readQuery.sql).toContain('"a"."deleted_at" is null')
    expect(readQuery.sql).toContain('"av"."id" =')
    expect(readQuery.sql).toContain('"av"."status" =')
    expect(readQuery.sql).toContain('"av"."deleted_at" is null')
    expect(readQuery.sql).toContain("av.metadata ->> 'schema'")
    expect(readQuery.sql).toContain("av.metadata ->> 'internal_kind'")
    expect(readQuery.sql).toContain("av.metadata ->> 'internal_only' = 'true'")
    expect(readQuery.parameters).toEqual(
      expect.arrayContaining([
        TENANT,
        VERSION,
        INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA,
        INTERNAL_TOOL_BROKER_RESULT_KIND,
      ])
    )

    storage.download.mockClear()
    await expect(
      service.readInternalToolBrokerResult({
        tenantId: TENANT,
        assetVersionId: VERSION,
        expectedPrincipal: { kind: 'user', userId: OWNER },
        expectedBrokerRunId: '00000000-0000-4000-8000-000000000099',
        now: new Date('2026-09-28T00:00:00.000Z'),
      })
    ).resolves.toBeNull()
    await expect(
      service.readInternalToolBrokerResult({
        tenantId: TENANT,
        assetVersionId: VERSION,
        expectedPrincipal: { kind: 'user', userId: OWNER },
        expectedSha256: 'f'.repeat(64),
        now: new Date('2026-09-28T00:00:00.000Z'),
      })
    ).resolves.toBeNull()
    await expect(
      service.readInternalToolBrokerResult({
        tenantId: TENANT,
        assetVersionId: VERSION,
        expectedPrincipal: { kind: 'user', userId: OWNER },
        expectedBrokerRunId: RUN,
        now: new Date('2026-10-28T00:00:00.000Z'),
      })
    ).resolves.toBeNull()
    expect(storage.download).not.toHaveBeenCalled()

    storage.download.mockResolvedValue({
      data: { arrayBuffer: async () => Buffer.from('{"answer":"tampered"}') },
      error: null,
    })
    await expect(
      service.readInternalToolBrokerResult({
        tenantId: TENANT,
        assetVersionId: VERSION,
        expectedPrincipal: { kind: 'user', userId: OWNER },
        expectedBrokerRunId: RUN,
        expectedSha256: row.checksum,
        now: new Date('2026-09-28T00:00:00.000Z'),
      })
    ).resolves.toBeNull()
  })

  it('cleans expired references and grace-aged orphans but retains active referenced content', async () => {
    const now = new Date('2026-09-28T00:00:00.000Z')
    const old = new Date('2026-09-27T20:00:00.000Z')
    const rows = [
      {
        tenant_id: TENANT,
        asset_version_id: 'expired',
        created_at: old,
        referenced: true,
        metadata: { expires_at: '2026-09-27T23:59:59.000Z' },
      },
      {
        tenant_id: TENANT,
        asset_version_id: 'orphan',
        created_at: old,
        referenced: false,
        metadata: { expires_at: '2026-10-28T00:00:00.000Z' },
      },
      {
        tenant_id: TENANT,
        asset_version_id: 'active',
        created_at: old,
        referenced: true,
        metadata: { expires_at: '2026-10-28T00:00:00.000Z' },
      },
      {
        tenant_id: TENANT,
        asset_version_id: 'late-upload',
        created_at: new Date('2026-09-27T23:59:59.000Z'),
        referenced: false,
        metadata: {
          expires_at: '2026-10-28T00:00:00.000Z',
          late_storage_cleanup_pending: true,
        },
      },
      {
        tenant_id: TENANT,
        asset_version_id: 'late-upload-not-due',
        created_at: new Date('2026-09-27T23:59:59.000Z'),
        referenced: false,
        metadata: {
          expires_at: '2026-10-28T00:00:00.000Z',
          late_storage_cleanup_pending: true,
          late_storage_cleanup_after: '2026-09-28T01:00:00.000Z',
        },
      },
    ]
    const { db, queries } = scriptedDb((query) =>
      query.sql.includes('result_backing_asset_version_id') ? rows : []
    )
    const service = new AssetService(db)
    const revoke = vi.spyOn(service, 'revokeInternalToolBrokerResult').mockResolvedValue(true)

    await expect(
      service.cleanupInternalToolBrokerResults({ tenantId: TENANT, now })
    ).resolves.toEqual({
      inspected: 5,
      removed: 3,
      failed: 0,
    })
    expect(revoke.mock.calls.map(([input]) => input.assetVersionId)).toEqual([
      'expired',
      'orphan',
      'late-upload',
    ])
    expect(revoke.mock.calls.map(([input]) => input.tenantId)).toEqual([TENANT, TENANT, TENANT])
    expect(
      revoke.mock.calls.find(([input]) => input.assetVersionId === 'late-upload')?.[0]
    ).toMatchObject({ preserveLateCleanupMarker: true })
    expect(queries[0]?.sql).toContain('length(av.metadata ->>')
    expect(queries[0]?.sql.toLowerCase()).toContain('and not (exists')
    expect(queries[0]?.sql).toContain('"a"."tenant_id" =')
    expect(queries[0]?.parameters).toContain(TENANT)
  })

  it('discovers deleted late-upload markers for the scheduled tenant sweep', async () => {
    const { db, queries } = scriptedDb(() => [])
    const service = new AssetService(db, lifecycle())

    await expect(
      service.findInternalToolBrokerResultCleanupBatchForTenant({
        tenantId: TENANT,
        now: new Date('2026-09-28T00:00:00.000Z'),
        limit: 10,
      })
    ).resolves.toBeNull()

    expect(queries[0]?.sql).toContain('"av"."deleted_at" is null')
    expect(queries[0]?.sql).toContain("av.metadata ->> 'late_storage_cleanup_pending' = 'true'")
    expect(queries[0]?.sql).toContain("av.metadata ->> 'late_storage_cleanup_after' <=")
    expect(queries[0]?.sql).toContain('"a"."tenant_id" =')
    expect(queries[0]?.parameters).toContain(TENANT)
  })

  it('bounds the tenant-scoped cleanup probe before Heartbeat performs cleanup', async () => {
    const { db, queries } = scriptedDb(() => [
      { id: '00000000-0000-4000-8000-000000000021' },
      { id: '00000000-0000-4000-8000-000000000022' },
    ])
    const service = new AssetService(db, lifecycle())

    await expect(
      service.findInternalToolBrokerResultCleanupBatchForTenant({
        tenantId: TENANT,
        now: new Date('2026-09-28T00:00:00.000Z'),
        limit: 10,
      })
    ).resolves.toEqual({ tenantId: TENANT, candidateCount: 2 })
    expect(queries[0]?.sql).toContain('"a"."tenant_id" =')
    expect(queries[0]?.sql).toContain('order by COALESCE')
    expect(queries[0]?.sql).toContain('limit')
    expect(queries[0]?.parameters).toContain(TENANT)
    expect(queries[0]?.parameters).toContain(10)
  })

  it('keeps a freshly referenced backing but reclaims the same reference after expiry', async () => {
    const bytes = Buffer.from('{"expired":true}', 'utf8')
    const row = {
      asset_id: '00000000-0000-4000-8000-000000000011',
      owner_id: OWNER,
      storage_bucket: 'assets',
      storage_path: `${TENANT}/internal/expired.json`,
      size_bytes: bytes.byteLength,
      checksum: createHash('sha256').update(bytes).digest('hex'),
      mime: 'application/json',
      metadata: backingRow(bytes, '2026-09-28T00:00:00.000Z').metadata,
    }
    let deleted = false
    const { db, queries } = scriptedDb((query) => {
      if (query.sql.includes('inner join "asset_versions"')) return deleted ? [] : [row]
      if (query.sql.includes('from "tool_broker_run"')) return [{ id: RUN }]
      if (query.sql.startsWith('update "asset_versions"')) deleted = true
      return []
    })
    const quota = lifecycle()
    const service = new AssetService(db, quota)

    await expect(
      service.revokeInternalToolBrokerResult({ tenantId: TENANT, assetVersionId: VERSION })
    ).resolves.toBe(false)
    expect(storage.remove).not.toHaveBeenCalled()

    await expect(
      service.revokeInternalToolBrokerResult({
        tenantId: TENANT,
        assetVersionId: VERSION,
        now: new Date('2026-09-28T00:00:01.000Z'),
        allowReferencedIfExpired: true,
      })
    ).resolves.toBe(true)
    expect(storage.remove).toHaveBeenCalledWith([row.storage_path])
    expect(quota.finalizeExclusiveInternalReclaimInTransaction).toHaveBeenCalledTimes(1)
    expect(
      queries.find((query) => query.sql.includes('inner join "asset_versions"'))?.sql
    ).toContain('for update')

    // Revoke won the version lock and marked it deleted, so a later publication validation fails.
    await expect(
      service.lockInternalToolBrokerResultForPublish({
        executor: db,
        tenantId: TENANT,
        assetVersionId: VERSION,
        expectedBrokerRunId: RUN,
        expectedSha256: row.checksum,
        expectedPrincipal: { kind: 'user', userId: OWNER },
      })
    ).resolves.toBe(false)
  })

  it('makes storage removal failure visible and keeps the database row retryable', async () => {
    const bytes = Buffer.from('{"retry":true}', 'utf8')
    const row = {
      asset_id: '00000000-0000-4000-8000-000000000011',
      owner_id: OWNER,
      storage_bucket: 'assets',
      storage_path: `${TENANT}/internal/retry.json`,
      size_bytes: bytes.byteLength,
      checksum: createHash('sha256').update(bytes).digest('hex'),
      mime: 'application/json',
      metadata: backingRow(bytes, '2026-09-27T00:00:00.000Z').metadata,
    }
    const { db, queries } = scriptedDb((query) => {
      if (query.sql.includes('inner join "asset_versions"')) return [row]
      if (query.sql.includes('from "tool_broker_run"')) return []
      return []
    })
    const quota = lifecycle()
    const service = new AssetService(db, quota)
    storage.remove.mockResolvedValueOnce({ data: null, error: { message: 'provider down' } })

    await expect(
      service.revokeInternalToolBrokerResult({
        tenantId: TENANT,
        assetVersionId: VERSION,
        now: new Date('2026-09-28T00:00:00.000Z'),
        allowReferencedIfExpired: true,
      })
    ).rejects.toThrow('storage removal failed')
    expect(quota.finalizeExclusiveInternalReclaimInTransaction).not.toHaveBeenCalled()
    expect(queries.some((query) => query.sql.startsWith('update "asset_versions"'))).toBe(false)
  })

  it('keeps the late-upload tombstone discoverable after a scheduled storage probe', async () => {
    const bytes = Buffer.from('{"late-probe":true}', 'utf8')
    const marked = backingRow(bytes, '2026-10-28T00:00:00.000Z')
    const row = {
      asset_id: '00000000-0000-4000-8000-000000000011',
      owner_id: OWNER,
      storage_bucket: 'assets',
      storage_path: `${TENANT}/internal/late-probe.json`,
      size_bytes: bytes.byteLength,
      checksum: marked.checksum,
      mime: 'application/json',
      metadata: {
        ...marked.metadata,
        late_storage_cleanup_pending: true,
        late_storage_cleanup_after: '2026-09-27T23:00:00.000Z',
      },
    }
    const { db, queries } = scriptedDb((query) => {
      if (query.sql.includes('inner join "asset_versions"')) return [row]
      if (query.sql.includes('from "tool_broker_run"')) return []
      return []
    })
    const service = new AssetService(db, lifecycle())

    await expect(
      service.revokeInternalToolBrokerResult({
        tenantId: TENANT,
        assetVersionId: VERSION,
        now: new Date('2026-09-28T00:00:00.000Z'),
        preserveLateCleanupMarker: true,
      })
    ).resolves.toBe(true)
    const versionUpdate = queries.find((query) => query.sql.startsWith('update "asset_versions"'))
    expect(versionUpdate?.sql).toContain('late_storage_cleanup_after')
    expect(versionUpdate?.sql).not.toContain("metadata - 'late_storage_cleanup_pending'")
  })

  it('counts only tenant-scoped internal late-cleanup tombstones older than the alert threshold', async () => {
    const { db, queries } = scriptedDb((query) =>
      query.sql.includes('count(*)') ? [{ count: '2' }] : []
    )
    const service = new AssetService(db, lifecycle())
    const olderThan = new Date('2026-09-21T00:00:00.000Z')

    await expect(
      service.countAgedInternalToolBrokerLateCleanupTombstonesForTenant({
        tenantId: TENANT,
        olderThan,
      })
    ).resolves.toBe(2)

    expect(queries).toHaveLength(1)
    expect(queries[0]?.sql).toContain('"a"."tenant_id" = $1')
    expect(queries[0]?.sql).toContain('"av"."deleted_at" <')
    expect(queries[0]?.sql).toContain('late_storage_cleanup_pending')
    expect(queries[0]?.parameters).toContain(TENANT)
    expect(queries[0]?.parameters).toContain(olderThan)
    expect(queries[0]?.parameters).toContain(INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA)
  })

  it('preserves the first tombstone time across an hourly cleanup retry beyond seven days', async () => {
    const bytes = Buffer.from('{"aged-late-cleanup":true}', 'utf8')
    const marked = backingRow(bytes, '2026-10-28T00:00:00.000Z')
    const cleanupNow = new Date('2026-09-28T00:00:00.000Z')
    const alertThreshold = new Date('2026-09-21T00:00:00.000Z')
    let tombstonedAt = new Date('2026-09-20T00:00:00.000Z')
    const row = {
      asset_id: '00000000-0000-4000-8000-000000000011',
      owner_id: OWNER,
      storage_bucket: 'assets',
      storage_path: `${TENANT}/internal/aged-late-cleanup.json`,
      size_bytes: bytes.byteLength,
      checksum: marked.checksum,
      mime: 'application/json',
      metadata: {
        ...marked.metadata,
        late_storage_cleanup_pending: true,
        late_storage_cleanup_after: '2026-09-20T01:00:00.000Z',
      },
      version_status: 'deleted',
    }
    const { db, queries } = scriptedDb((query) => {
      if (query.sql.includes('count(*)')) {
        return [{ count: tombstonedAt < alertThreshold ? '1' : '0' }]
      }
      if (query.sql.includes('inner join "asset_versions"')) return [row]
      if (query.sql.includes('from "tool_broker_run"')) return []
      if (
        query.sql.startsWith('update "asset_versions"') &&
        /"deleted_at" = \$\d+/.test(query.sql)
      ) {
        // Model the pre-fix direct assignment: an hourly retry made the marker young again.
        tombstonedAt = cleanupNow
      }
      return []
    })
    const service = new AssetService(db, lifecycle())

    await expect(
      service.revokeInternalToolBrokerResult({
        tenantId: TENANT,
        assetVersionId: VERSION,
        now: cleanupNow,
        preserveLateCleanupMarker: true,
      })
    ).resolves.toBe(true)
    await expect(
      service.countAgedInternalToolBrokerLateCleanupTombstonesForTenant({
        tenantId: TENANT,
        olderThan: alertThreshold,
      })
    ).resolves.toBe(1)

    const versionUpdate = queries.find((query) => query.sql.startsWith('update "asset_versions"'))
    expect(versionUpdate?.sql.toLowerCase()).toContain('coalesce(deleted_at')
    expect(tombstonedAt).toEqual(new Date('2026-09-20T00:00:00.000Z'))
  })

  it('keeps an uploading version discoverable when the scheduled sweep wins the race', async () => {
    const bytes = Buffer.from('{"in-flight":true}', 'utf8')
    const marked = backingRow(bytes, '2026-10-28T00:00:00.000Z')
    const row = {
      asset_id: '00000000-0000-4000-8000-000000000011',
      owner_id: OWNER,
      storage_bucket: 'assets',
      storage_path: `${TENANT}/internal/in-flight.json`,
      size_bytes: bytes.byteLength,
      checksum: marked.checksum,
      mime: 'application/json',
      metadata: marked.metadata,
      version_status: 'uploading',
    }
    const { db, queries } = scriptedDb((query) => {
      if (query.sql.includes('inner join "asset_versions"')) return [row]
      if (query.sql.includes('from "tool_broker_run"')) return []
      return []
    })
    const service = new AssetService(db, lifecycle())

    await expect(
      service.revokeInternalToolBrokerResult({
        tenantId: TENANT,
        assetVersionId: VERSION,
        now: new Date('2026-09-28T00:00:00.000Z'),
      })
    ).resolves.toBe(true)
    const versionUpdate = queries.find((query) => query.sql.startsWith('update "asset_versions"'))
    expect(versionUpdate?.sql).toContain('late_storage_cleanup_pending')
    expect(versionUpdate?.sql).toContain('late_storage_cleanup_after')
    expect(versionUpdate?.sql.toLowerCase()).toContain('coalesce(deleted_at')
    expect(versionUpdate?.sql).not.toContain("metadata - 'late_storage_cleanup_pending'")
  })

  it('clears an uploading tombstone after the live uploader acknowledges terminal success', async () => {
    const bytes = Buffer.from('{"acknowledged":true}', 'utf8')
    const marked = backingRow(bytes, '2026-10-28T00:00:00.000Z')
    const row = {
      asset_id: '00000000-0000-4000-8000-000000000011',
      owner_id: OWNER,
      storage_bucket: 'assets',
      storage_path: `${TENANT}/internal/acknowledged.json`,
      size_bytes: bytes.byteLength,
      checksum: marked.checksum,
      mime: 'application/json',
      metadata: {
        ...marked.metadata,
        late_storage_cleanup_pending: true,
        late_storage_cleanup_after: '2026-09-28T00:00:00.000Z',
      },
      version_status: 'uploading',
    }
    const { db, queries } = scriptedDb((query) => {
      if (query.sql.includes('inner join "asset_versions"')) return [row]
      if (query.sql.includes('from "tool_broker_run"')) return []
      return []
    })
    const service = new AssetService(db, lifecycle())

    await expect(
      service.revokeInternalToolBrokerResult({
        tenantId: TENANT,
        assetVersionId: VERSION,
        now: new Date('2026-09-28T00:00:00.000Z'),
        uploadTerminalAcknowledged: true,
      })
    ).resolves.toBe(true)
    const versionUpdate = queries.find((query) => query.sql.startsWith('update "asset_versions"'))
    expect(versionUpdate?.sql).toContain("metadata - 'late_storage_cleanup_pending'")
    expect(versionUpdate?.sql).not.toContain("'{late_storage_cleanup_pending}'")
    expect(versionUpdate?.sql.toLowerCase()).toContain('coalesce(deleted_at')
  })

  it('publishes only a ready, unexpired, quota-settled marker under a version row lock', async () => {
    const bytes = Buffer.from('{"publish":true}', 'utf8')
    const marked = backingRow(bytes)
    const row = {
      asset_id: '00000000-0000-4000-8000-000000000011',
      owner_id: OWNER,
      metadata: marked.metadata,
      checksum: marked.checksum,
    }
    const { db, queries } = scriptedDb((query) => {
      if (query.sql.includes('inner join "asset_versions"')) return [row]
      if (query.sql.includes('from "upload_limit_reservation"')) {
        return [{ id: marked.metadata.upload_reservation_id }]
      }
      return []
    })
    const service = new AssetService(db, lifecycle())

    await expect(
      service.lockInternalToolBrokerResultForPublish({
        executor: db,
        tenantId: TENANT,
        assetVersionId: VERSION,
        expectedBrokerRunId: RUN,
        expectedSha256: marked.checksum,
        expectedPrincipal: { kind: 'user', userId: OWNER },
        now: new Date('2026-09-28T00:00:00.000Z'),
      })
    ).resolves.toBe(true)
    expect(queries[0]?.sql).toContain('for update')
    expect(queries[1]?.parameters).toEqual(
      expect.arrayContaining([
        marked.metadata.upload_reservation_id,
        TENANT,
        row.asset_id,
        VERSION,
        'settled',
      ])
    )

    row.metadata = { ...row.metadata, expires_at: '2026-09-27T00:00:00.000Z' }
    await expect(
      service.lockInternalToolBrokerResultForPublish({
        executor: db,
        tenantId: TENANT,
        assetVersionId: VERSION,
        expectedBrokerRunId: RUN,
        expectedSha256: marked.checksum,
        expectedPrincipal: { kind: 'user', userId: OWNER },
        now: new Date('2026-09-28T00:00:00.000Z'),
      })
    ).resolves.toBe(false)
  })

  it('reports storage failures and rotates a failed oldest row without stopping later cleanup', async () => {
    const now = new Date('2026-09-28T00:00:00.000Z')
    const candidates = ['poisoned', 'later'].map((assetVersionId) => ({
      tenant_id: TENANT,
      asset_version_id: assetVersionId,
      created_at: new Date('2026-09-27T20:00:00.000Z'),
      referenced: false,
      metadata: { expires_at: 'malformed' },
    }))
    const { db, queries } = scriptedDb((query) =>
      query.sql.includes('result_backing_asset_version_id') ? candidates : []
    )
    const service = new AssetService(db, lifecycle())
    const revoke = vi
      .spyOn(service, 'revokeInternalToolBrokerResult')
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValueOnce(true)

    await expect(
      service.cleanupInternalToolBrokerResults({ tenantId: TENANT, now, limit: 2 })
    ).resolves.toEqual({ inspected: 2, removed: 1, failed: 1 })
    expect(revoke.mock.calls.map(([input]) => input.assetVersionId)).toEqual(['poisoned', 'later'])
    expect(revoke.mock.calls.every(([input]) => input.allowReferencedIfExpired === true)).toBe(true)
    expect(queries[0]?.sql).toContain('cleanup_last_failed_at')
    expect(
      queries.some(
        (query) =>
          query.sql.startsWith('update "asset_versions"') &&
          query.sql.includes('cleanup_failure_count')
      )
    ).toBe(true)
  })
})
