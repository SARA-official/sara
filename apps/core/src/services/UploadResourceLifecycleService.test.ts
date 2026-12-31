import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import {
  DEFAULT_UPLOAD_RESOURCE_QUOTAS,
  INTERNAL_TOOL_BROKER_BACKING_QUOTAS,
  TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX,
  UploadResourceLifecycleService,
  UploadResourceQuotaError,
  assertUploadResourceCapacity,
} from './UploadResourceLifecycleService'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-000000000002'

function quotaDb(internal: {
  stored_bytes?: number
  stored_objects?: number
  reserved_bytes?: number
  reserved_objects?: number
  ingress_bytes?: number
  active_requests?: number
  reservation_tenant_ids?: string[]
  stale_oldest_pending_at?: Date | null
}) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        const normalized = query.sql.toLowerCase()
        if (normalized.includes('as stored_bytes')) {
          return {
            rows: [
              {
                stored_bytes: internal.stored_bytes ?? 0,
                stored_objects: internal.stored_objects ?? 0,
                reserved_bytes: internal.reserved_bytes ?? 0,
                reserved_objects: internal.reserved_objects ?? 0,
                ingress_bytes: internal.ingress_bytes ?? 0,
                active_requests: internal.active_requests ?? 0,
              },
            ],
          }
        }
        if (normalized.includes('as draft_bytes')) {
          return {
            rows: [{ bytes: 0, draft_bytes: 0, objects: 0, drafts: 0, requests: 0 }],
          }
        }
        if (normalized.includes('from chat_upload_draft')) {
          return { rows: [{ count: 0, bytes: 0 }] }
        }
        if (
          normalized.includes('select "tenant_id"') &&
          normalized.includes('from "upload_limit_usage_event"')
        ) {
          return {
            rows: (internal.reservation_tenant_ids ?? []).map((tenant_id) => ({ tenant_id })),
          }
        }
        if (
          (normalized.includes('min("updated_at")') || normalized.includes('min(updated_at)')) &&
          normalized.includes('from "upload_limit_reservation"')
        ) {
          return { rows: [{ oldest_pending_at: internal.stale_oldest_pending_at ?? null }] }
        }
        if (normalized.includes('from upload_limit_usage_event')) {
          return { rows: [{ bytes: 0 }] }
        }
        if (
          normalized.includes('from asset_versions version') &&
          normalized.includes('count(*) as objects')
        ) {
          return { rows: [{ bytes: 0, objects: 0 }] }
        }
        if (normalized.startsWith('insert into "upload_limit_reservation"')) {
          return {
            rows: [
              {
                id: '00000000-0000-4000-8000-000000000003',
                tenant_id: TENANT,
                user_id: USER,
                reserved_bytes: 1,
                reserved_objects: 1,
                reserved_drafts: 0,
                expires_at: new Date('2099-01-01T00:00:00.000Z'),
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

function reclaimDb(state: 'reserved' | 'settled' | 'released' | 'expired') {
  const queries: CompiledQuery[] = []
  let lifecycleState: string | null = null
  let settledEventWritten = false
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (
          query.sql.includes('from "upload_limit_reservation"') &&
          query.sql.includes('for update')
        ) {
          return {
            rows: [
              {
                id: 'reservation-1',
                idempotency_key: `${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}version-1`,
                tenant_id: TENANT,
                user_id: USER,
                asset_id: 'asset-1',
                asset_version_id: 'version-1',
                state,
                reserved_bytes: 100,
                reserved_objects: 1,
                reserved_drafts: 0,
              },
            ],
          }
        }
        if (
          query.sql.includes('from "upload_limit_usage_event"') &&
          query.parameters.includes('settled')
        ) {
          return { rows: settledEventWritten ? [{ id: 'settled-event-1' }] : [] }
        }
        if (
          query.sql.includes('from "upload_resource_lifecycle"') &&
          query.sql.includes('for update')
        ) {
          return {
            rows: lifecycleState ? [{ id: 'lifecycle-1', state: lifecycleState }] : [],
          }
        }
        if (query.sql.startsWith('insert into "upload_resource_lifecycle"')) {
          lifecycleState = 'reclaimed'
          return { rows: [{ id: 'lifecycle-1' }] }
        }
        if (
          query.sql.startsWith('insert into "upload_limit_usage_event"') &&
          query.parameters.includes('settled')
        ) {
          settledEventWritten = true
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

function stalePendingDb(state: 'reserved' | 'expired' = 'expired') {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (
          query.sql.includes('from "upload_limit_reservation"') &&
          query.sql.includes('for update')
        ) {
          return {
            rows: [
              {
                id: 'reservation-1',
                idempotency_key: `${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}version-1`,
                tenant_id: TENANT,
                user_id: USER,
                asset_id: 'asset-1',
                asset_version_id: 'version-1',
                state,
                reserved_bytes: 100,
                reserved_objects: 1,
                reserved_drafts: 0,
                expires_at: new Date('2026-09-27T00:00:00.000Z'),
              },
            ],
          }
        }
        if (query.sql.includes('inner join "assets" as "asset"')) {
          return { rows: [{ storage_bucket: 'assets', storage_path: 'late/result.json' }] }
        }
        if (
          query.sql.includes('from "upload_limit_reservation"') &&
          !query.sql.includes('for update')
        ) {
          return { rows: [{ id: 'reservation-1' }] }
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

describe('assertUploadResourceCapacity', () => {
  it('permits the exact quota boundary', () => {
    expect(() =>
      assertUploadResourceCapacity({
        key: 'tenant.storage.logical_bytes',
        current: 70,
        requested: 30,
        maximum: 100,
        unit: 'bytes',
      })
    ).not.toThrow()
  })

  it('rejects one unit above the quota with a stable safe contract', () => {
    try {
      assertUploadResourceCapacity({
        key: 'chat.upload.concurrent_requests',
        current: 4,
        requested: 1,
        maximum: 4,
        unit: 'requests',
      })
      throw new Error('expected quota rejection')
    } catch (error) {
      expect(error).toBeInstanceOf(UploadResourceQuotaError)
      expect(error).toMatchObject({
        code: 'UPLOAD_RESOURCE_QUOTA_EXCEEDED',
        limitKey: 'chat.upload.concurrent_requests',
        effectiveValue: 4,
        currentOrReservedValue: 5,
        unit: 'requests',
      })
    }
  })
})

describe('Tool Broker backing upload admission', () => {
  const reserveInput = {
    tenantId: TENANT,
    userId: USER,
    idempotencyKey: `${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}test`,
    bytes: 1,
    drafts: 0 as const,
    resourceClass: 'tool_broker_result_backing' as const,
  }

  it('preserves explicit headroom in every shared quota dimension', () => {
    expect(INTERNAL_TOOL_BROKER_BACKING_QUOTAS.storageLogicalBytes).toBeLessThan(
      DEFAULT_UPLOAD_RESOURCE_QUOTAS.storageLogicalBytes
    )
    expect(INTERNAL_TOOL_BROKER_BACKING_QUOTAS.storageObjectCount).toBeLessThan(
      DEFAULT_UPLOAD_RESOURCE_QUOTAS.storageObjectCount
    )
    expect(INTERNAL_TOOL_BROKER_BACKING_QUOTAS.dailyIngressBytes).toBeLessThan(
      DEFAULT_UPLOAD_RESOURCE_QUOTAS.dailyIngressBytes
    )
    expect(INTERNAL_TOOL_BROKER_BACKING_QUOTAS.concurrentRequests).toBeLessThan(
      DEFAULT_UPLOAD_RESOURCE_QUOTAS.concurrentRequests
    )
  })

  it.each([
    [
      'tool_broker.backing.logical_bytes',
      { stored_bytes: INTERNAL_TOOL_BROKER_BACKING_QUOTAS.storageLogicalBytes },
    ],
    [
      'tool_broker.backing.object_count',
      { stored_objects: INTERNAL_TOOL_BROKER_BACKING_QUOTAS.storageObjectCount },
    ],
    [
      'tool_broker.backing.ingress_bytes_per_day',
      { ingress_bytes: INTERNAL_TOOL_BROKER_BACKING_QUOTAS.dailyIngressBytes },
    ],
    [
      'tool_broker.backing.concurrent_requests',
      { active_requests: INTERNAL_TOOL_BROKER_BACKING_QUOTAS.concurrentRequests },
    ],
  ] as const)('rejects the %s subcap under the shared advisory lock', async (key, usage) => {
    const { db, queries } = quotaDb(usage)
    const service = new UploadResourceLifecycleService(db as any)

    await expect(service.reserve(reserveInput)).rejects.toMatchObject({ limitKey: key })
    const lockIndex = queries.findIndex((query) => query.sql.includes('pg_advisory_xact_lock'))
    const internalIndex = queries.findIndex((query) => query.sql.includes('stored_bytes'))
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    expect(internalIndex).toBeGreaterThan(lockIndex)
    expect(
      queries.some((query) => query.sql.startsWith('insert into "upload_limit_reservation"'))
    ).toBe(false)
  })

  it('counts active internal reservations against the internal ingress cap', async () => {
    const { db } = quotaDb({
      ingress_bytes: INTERNAL_TOOL_BROKER_BACKING_QUOTAS.dailyIngressBytes - 1,
      reserved_bytes: 1,
    })
    await expect(
      new UploadResourceLifecycleService(db as any).reserve(reserveInput)
    ).rejects.toMatchObject({ limitKey: 'tool_broker.backing.ingress_bytes_per_day' })
  })

  it('rejects resource-class and idempotency-namespace mismatches before database access', async () => {
    const { db, queries } = quotaDb({})
    const service = new UploadResourceLifecycleService(db as any)

    await expect(service.reserve({ ...reserveInput, resourceClass: undefined })).rejects.toThrow(
      'resource class and idempotency namespace must match'
    )
    await expect(
      service.reserve({ ...reserveInput, idempotencyKey: 'ordinary-upload' })
    ).rejects.toThrow('resource class and idempotency namespace must match')
    expect(queries).toHaveLength(0)
  })

  it('admits and records the internal reservation only after lock and subcap checks', async () => {
    const { db, queries } = quotaDb({})
    await expect(
      new UploadResourceLifecycleService(db as any).reserve(reserveInput)
    ).resolves.toMatchObject({ tenantId: TENANT, reservedObjects: 1 })
    const lockIndex = queries.findIndex((query) => query.sql.includes('pg_advisory_xact_lock'))
    const internalIndex = queries.findIndex((query) => query.sql.includes('stored_bytes'))
    const insertIndex = queries.findIndex((query) =>
      query.sql.startsWith('insert into "upload_limit_reservation"')
    )
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    expect(internalIndex).toBeGreaterThan(lockIndex)
    expect(insertIndex).toBeGreaterThan(internalIndex)
  })
})

describe('exclusive internal reclaim accounting', () => {
  const input = {
    reservationId: 'reservation-1',
    tenantId: TENANT,
    userId: USER,
    assetId: 'asset-1',
    assetVersionId: 'version-1',
    bucket: 'assets',
    path: `${TENANT}/asset-1/1/result.json`,
    observedBytes: 100,
    checksum: 'a'.repeat(64),
    observedMime: 'application/json',
    retentionUntil: new Date('2026-10-28T00:00:00.000Z'),
    reasonCode: 'internal_tool_broker_retention_reclaimed',
    storageWriteObserved: true,
  }

  it('accounts crash-after-upload bytes before recording the exclusive object reclaimed', async () => {
    const { db, queries } = reclaimDb('reserved')
    const service = new UploadResourceLifecycleService(db as any)

    await expect(
      db
        .transaction()
        .execute((trx) => service.finalizeExclusiveInternalReclaimInTransaction(trx as any, input))
    ).resolves.toBe(true)
    expect(
      queries.some(
        (query) =>
          query.sql.startsWith('update "upload_limit_reservation"') &&
          query.parameters.includes('settled')
      )
    ).toBe(true)
    const usageEvents = queries.filter((query) =>
      query.sql.startsWith('insert into "upload_limit_usage_event"')
    )
    expect(usageEvents).toHaveLength(2)
    expect(usageEvents.flatMap((query) => query.parameters)).toEqual(
      expect.arrayContaining(['settled', 'reclaimed'])
    )
    expect(
      queries.some(
        (query) =>
          query.sql.startsWith('insert into "upload_resource_lifecycle"') &&
          query.parameters.includes('reclaimed')
      )
    ).toBe(true)
  })

  it('accepts an already released failed upload without inventing settled ingress', async () => {
    const { db, queries } = reclaimDb('released')
    const service = new UploadResourceLifecycleService(db as any)
    await expect(
      db.transaction().execute((trx) =>
        service.finalizeExclusiveInternalReclaimInTransaction(trx as any, {
          ...input,
          storageWriteObserved: false,
        })
      )
    ).resolves.toBe(true)
    expect(
      queries.some((query) => query.sql.startsWith('insert into "upload_limit_usage_event"'))
    ).toBe(false)
    expect(
      queries.some((query) => query.sql.startsWith('insert into "upload_resource_lifecycle"'))
    ).toBe(false)
  })

  it('charges an expired possibly-written Broker upload before reclaim', async () => {
    const { db, queries } = reclaimDb('expired')
    const service = new UploadResourceLifecycleService(db as any)

    await expect(
      db
        .transaction()
        .execute((trx) => service.finalizeExclusiveInternalReclaimInTransaction(trx as any, input))
    ).resolves.toBe(true)
    const usageEvents = queries.filter((query) =>
      query.sql.startsWith('insert into "upload_limit_usage_event"')
    )
    expect(usageEvents).toHaveLength(2)
    expect(usageEvents.flatMap((query) => query.parameters)).toEqual(
      expect.arrayContaining([
        'settled',
        'internal_storage_conservatively_observed_after_expiry',
        'reclaimed',
      ])
    )
  })

  it('keeps repeated late-storage probes idempotent in lifecycle and usage accounting', async () => {
    const { db, queries } = reclaimDb('expired')
    const service = new UploadResourceLifecycleService(db as any)

    await expect(
      db
        .transaction()
        .execute((trx) => service.finalizeExclusiveInternalReclaimInTransaction(trx as any, input))
    ).resolves.toBe(true)
    await expect(
      db
        .transaction()
        .execute((trx) => service.finalizeExclusiveInternalReclaimInTransaction(trx as any, input))
    ).resolves.toBe(true)

    const usageEvents = queries.filter((query) =>
      query.sql.startsWith('insert into "upload_limit_usage_event"')
    )
    expect(usageEvents).toHaveLength(2)
    expect(usageEvents.flatMap((query) => query.parameters)).toEqual(
      expect.arrayContaining(['settled', 'reclaimed'])
    )
    expect(
      queries.filter((query) => query.sql.startsWith('insert into "upload_resource_lifecycle"'))
    ).toHaveLength(1)
    expect(
      queries.filter((query) => query.sql.startsWith('update "upload_resource_lifecycle"'))
    ).toHaveLength(0)
  })
})

describe('scheduled stale Tool Broker upload cleanup', () => {
  it('pages platform-visible reservation tenants then probes Broker staleness tenant-scoped', async () => {
    const oldestPendingAt = new Date('2026-09-27T23:00:00.000Z')
    const laterTenant = '22222222-2222-4222-8222-222222222222'
    const { db, queries } = quotaDb({
      reservation_tenant_ids: [TENANT, laterTenant],
      stale_oldest_pending_at: oldestPendingAt,
    })
    const service = new UploadResourceLifecycleService(db as any)

    await expect(
      service.listUploadReservationTenantPage({
        afterTenantId: null,
        limit: 1,
      })
    ).resolves.toEqual({ tenantIds: [TENANT], nextAfterTenantId: TENANT })
    await expect(
      service.findStaleToolBrokerBackingForTenant({
        tenantId: TENANT,
        now: new Date('2026-09-28T00:00:00.000Z'),
      })
    ).resolves.toEqual({ tenantId: TENANT, oldestPendingAt })
    const platformQuery = queries[0]!
    expect(platformQuery.sql).toContain('from "upload_limit_usage_event"')
    expect(platformQuery.sql).not.toContain('upload_limit_reservation')
    expect(platformQuery.sql).toContain('"reservation_id" is not null')
    expect(platformQuery.sql).toContain('group by "tenant_id"')
    expect(platformQuery.sql).toContain('order by "tenant_id" asc')
    expect(platformQuery.parameters).toContain(2)
    const tenantQuery = queries[1]!
    expect(tenantQuery.sql).toContain('from "upload_limit_reservation"')
    expect(tenantQuery.sql).toContain('"tenant_id" =')
    expect(tenantQuery.sql).toContain('"idempotency_key" like')
    expect(tenantQuery.sql).toContain('"expires_at" <=')
    expect(tenantQuery.sql).toContain('"released_at" is null')
    expect(tenantQuery.parameters).toEqual(
      expect.arrayContaining([TENANT, `${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}%`])
    )
  })

  it('keeps a failed stale storage removal retryable without a future reserve', async () => {
    const { db, queries } = stalePendingDb()
    const storage = { remove: vi.fn() }
    storage.remove
      .mockRejectedValueOnce(new Error('provider down'))
      .mockResolvedValueOnce(undefined)
    const service = new UploadResourceLifecycleService(db as any, storage)
    const input = {
      tenantIds: [TENANT],
      limit: 25,
      now: new Date('2026-09-28T00:00:00.000Z'),
      resourceClass: 'tool_broker_result_backing' as const,
    }

    await expect(service.expireStalePendingUploads(input)).resolves.toEqual({
      expired: 1,
      reclaimed: 0,
      failed: 1,
    })
    await expect(service.expireStalePendingUploads(input)).resolves.toEqual({
      expired: 1,
      reclaimed: 1,
      failed: 0,
    })
    expect(storage.remove).toHaveBeenCalledTimes(2)
    const candidateQueries = queries.filter(
      (query) =>
        query.sql.includes('from "upload_limit_reservation"') && !query.sql.includes('for update')
    )
    expect(candidateQueries).not.toHaveLength(0)
    expect(
      candidateQueries.every((query) =>
        query.parameters.includes(`${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}%`)
      )
    ).toBe(true)
    expect(
      queries.some(
        (query) =>
          query.sql.startsWith('update "upload_limit_reservation"') &&
          query.parameters.includes(null)
      )
    ).toBe(true)
    expect(
      queries.some(
        (query) =>
          query.sql.startsWith('update "upload_limit_reservation"') &&
          query.parameters.some((value) => value instanceof Date)
      )
    ).toBe(true)
  })

  it('leaves a post-grace retry marker before removing an expired in-flight Broker path', async () => {
    const { db, queries } = stalePendingDb('reserved')
    const storage = { remove: vi.fn(async () => undefined) }
    const service = new UploadResourceLifecycleService(db as any, storage)

    await expect(
      service.expireStalePendingUploads({
        tenantIds: [TENANT],
        limit: 1,
        now: new Date('2026-09-28T00:00:00.000Z'),
        resourceClass: 'tool_broker_result_backing',
      })
    ).resolves.toEqual({ expired: 1, reclaimed: 1, failed: 0 })

    const versionUpdate = queries.find((query) => query.sql.startsWith('update "asset_versions"'))
    expect(versionUpdate?.sql).toContain('late_storage_cleanup_pending')
    expect(versionUpdate?.sql).toContain('late_storage_cleanup_after')
    expect(versionUpdate?.parameters).toContain('2026-09-28T01:00:00.000Z')
    expect(storage.remove).toHaveBeenCalledWith('assets', ['late/result.json'])
  })
})
