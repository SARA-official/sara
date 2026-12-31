import { createHash, randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { AssetService } from '../services/AssetService'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { createTenantContextTestDb, createTestDb } from '../tests/heartbeat/test-fixtures'
import { ToolBrokerRunService } from './ToolBrokerRunService'
import {
  TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA,
  TOOL_BROKER_RUN_RESULT_MAX_BYTES,
} from './ToolBrokerPersistenceBudget'

const integrationStorage = vi.hoisted(() => ({
  objects: new Map<string, Buffer>(),
  upload: vi.fn(),
  download: vi.fn(),
  remove: vi.fn(),
}))

vi.mock('../lib/auth', () => ({
  getSupabaseServiceClient: () => ({
    storage: { from: () => integrationStorage },
  }),
}))

const tenantA = randomUUID()
const tenantB = randomUUID()
const requestingUser = randomUUID()
const db = createTestDb()
const tenantDb = createTenantContextTestDb()
const backedBytes = new Map<string, Buffer>()
const service = new ToolBrokerRunService(db as any, {
  async cleanupInternalToolBrokerResults() {
    return { inspected: 0, removed: 0 }
  },
  async persistInternalToolBrokerResult(input) {
    const assetVersionId = randomUUID()
    backedBytes.set(assetVersionId, Buffer.from(input.bytes))
    return {
      assetId: randomUUID(),
      assetVersionId,
      sha256: input.sha256,
      sizeBytes: input.bytes.byteLength,
      expiresAt: input.expiresAt,
      retentionPolicy: input.retentionPolicy,
    }
  },
  async revokeInternalToolBrokerResult(input) {
    return backedBytes.delete(input.assetVersionId)
  },
  async lockInternalToolBrokerResultForPublish() {
    return true
  },
  async readInternalToolBrokerResult(input) {
    const bytes = backedBytes.get(input.assetVersionId)
    if (!bytes) return null
    return {
      bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      expiresAt: new Date('2099-10-28T00:00:00.000Z'),
    }
  },
})
const realAssetService = new AssetService(tenantDb as any)
const realBackingService = new ToolBrokerRunService(tenantDb as any, realAssetService)
const adminPool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

async function withTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  return runWithDatabaseTenantContext(
    {
      tenantId,
      userId: null,
      tenantRole: 'user',
      isPlatformAdmin: false,
    },
    fn
  )
}

async function withTenantPrincipal<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  return runWithDatabaseTenantContext(
    {
      tenantId,
      userId: requestingUser,
      tenantRole: 'user',
      isPlatformAdmin: false,
    },
    fn
  )
}

describe('ToolBrokerRunService DB lifecycle', () => {
  beforeAll(async () => {
    integrationStorage.upload.mockImplementation(async (path: string, bytes: Buffer) => {
      integrationStorage.objects.set(path, Buffer.from(bytes))
      return { data: {}, error: null }
    })
    integrationStorage.download.mockImplementation(async (path: string) => {
      const bytes = integrationStorage.objects.get(path)
      return bytes
        ? { data: new Blob([Uint8Array.from(bytes)]), error: null }
        : { data: null, error: { message: 'not found' } }
    })
    integrationStorage.remove.mockImplementation(async (paths: string[]) => {
      for (const path of paths) integrationStorage.objects.delete(path)
      return { data: {}, error: null }
    })
    await adminPool.query(`INSERT INTO auth.users (id) VALUES ($1)`, [requestingUser])
    await adminPool.query(`INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4)`, [
      tenantA,
      `broker-run-a-${tenantA.slice(0, 8)}`,
      tenantB,
      `broker-run-b-${tenantB.slice(0, 8)}`,
    ])
  })

  afterAll(async () => {
    // The governed runner destroys this isolated clone. Do not attempt a cascading fixture delete:
    // upload_limit_usage_event is intentionally append-only, including for the database owner.
    await adminPool.end()
    await db.destroy()
    await tenantDb.destroy()
  })

  it('persists idempotent lifecycle transitions, ordered events, and tenant isolation', async () => {
    const serverRunLineage = { kind: 'evaluation_run' as const, runId: randomUUID() }
    const created = await withTenant(tenantA, () =>
      service.create({
        tenantId: tenantA,
        serverRunLineage,
        idempotencyKey: 'semantic-read-1',
        surface: 'chat',
        capabilityId: 'moco.invoice.latest_n',
        capabilityVersion: '1.0.0',
        adapterKey: 'moco.invoice.latest_n',
        adapterVersion: '1.0.0',
        normalizedSchemaVersion: 'invoice.preview.v1',
        intent: { operation: 'read', entity: 'invoice', mode: 'latest_n', count: 3 },
      })
    )
    const duplicate = await withTenant(tenantA, () =>
      service.create({
        tenantId: tenantA,
        serverRunLineage,
        idempotencyKey: 'semantic-read-1',
        surface: 'chat',
        capabilityId: 'moco.invoice.latest_n',
        capabilityVersion: '1.0.0',
        normalizedSchemaVersion: 'invoice.preview.v1',
        intent: { operation: 'read', entity: 'invoice', mode: 'latest_n', count: 3 },
      })
    )

    expect(duplicate.id).toBe(created.id)

    await withTenant(tenantA, () =>
      service.transition({
        tenantId: tenantA,
        runId: created.id,
        from: ['created'],
        to: 'planning',
      })
    )
    await withTenant(tenantA, () =>
      service.appendEvent({
        tenantId: tenantA,
        runId: created.id,
        category: 'semantic_progress',
        eventType: 'capability.resolved',
        status: 'running',
        safeDetail: { capability_id: 'moco.invoice.latest_n' },
      })
    )
    await withTenant(tenantA, () =>
      service.transition({
        tenantId: tenantA,
        runId: created.id,
        from: ['planning'],
        to: 'completed',
        result: { records: [] },
        coverage: { status: 'complete_for_request' },
        metrics: { provider_latency_ms: 10 },
      })
    )

    const completed = await withTenant(tenantA, () => service.get(tenantA, created.id))
    const events = await withTenant(tenantA, () => service.listEvents(tenantA, created.id))
    const hiddenFromTenantB = await withTenant(tenantB, () => service.get(tenantB, created.id))

    expect(completed).toMatchObject({
      status: 'completed',
      result_json: { records: [] },
      coverage_json: { status: 'complete_for_request' },
      metrics_json: { provider_latency_ms: 10 },
    })
    expect(completed?.started_at).toBeInstanceOf(Date)
    expect(completed?.completed_at).toBeInstanceOf(Date)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      category: 'semantic_progress',
      event_type: 'capability.resolved',
    })
    expect(hiddenFromTenantB).toBeUndefined()
  })

  it('handles repeated cancellation requests idempotently', async () => {
    const run = await withTenant(tenantA, () =>
      service.create({
        tenantId: tenantA,
        idempotencyKey: 'semantic-read-cancel',
        surface: 'chat',
        capabilityId: 'moco.invoice.latest_n',
        capabilityVersion: '1.0.0',
        normalizedSchemaVersion: 'invoice.preview.v1',
        intent: { operation: 'read', entity: 'invoice', mode: 'latest_n', count: 3 },
      })
    )
    const first = await withTenant(tenantA, () => service.requestCancellation(tenantA, run.id))
    const second = await withTenant(tenantA, () => service.requestCancellation(tenantA, run.id))

    expect(first.status).toBe('cancel_requested')
    expect(second.status).toBe('cancel_requested')
    expect(first.cancel_requested_at).toBeInstanceOf(Date)
  })

  it('bounds and redacts run results and progress events at the persistence boundary', async () => {
    const run = await withTenant(tenantA, () =>
      service.create({
        tenantId: tenantA,
        requestedBy: requestingUser,
        idempotencyKey: 'semantic-read-oversized-result',
        surface: 'chat',
        capabilityId: 'moco.invoice.latest_n',
        capabilityVersion: '1.0.0',
        normalizedSchemaVersion: 'invoice.preview.v1',
        intent: { operation: 'read', entity: 'invoice', mode: 'latest_n', count: 3 },
      })
    )
    await withTenant(tenantA, () =>
      service.appendEvent({
        tenantId: tenantA,
        runId: run.id,
        category: 'diagnostic',
        eventType: 'provider.payload',
        status: 'running',
        safeDetail: {
          authorization: 'Bearer secret-that-must-not-persist',
          payload: 'event'.repeat(20_000),
        },
      })
    )
    await withTenant(tenantA, () =>
      service.transition({
        tenantId: tenantA,
        runId: run.id,
        from: ['created'],
        to: 'completed',
        result: {
          records: Array.from({ length: 2_000 }, (_, index) => ({
            ref: `invoice:${index % 100}`,
            api_key: 'secret-that-must-not-persist',
            raw: 'provider-payload'.repeat(100),
          })),
          next_cursor: 'next-page',
          has_more: true,
        },
      })
    )

    const persisted = await withTenant(tenantA, () => service.get(tenantA, run.id))
    const events = await withTenant(tenantA, () => service.listEvents(tenantA, run.id))
    const resultSerialized = JSON.stringify(persisted?.result_json)
    const eventSerialized = JSON.stringify(events[0]?.safe_detail_json)

    expect(Buffer.byteLength(resultSerialized, 'utf8')).toBeLessThanOrEqual(
      TOOL_BROKER_RUN_RESULT_MAX_BYTES
    )
    expect(persisted?.result_json).toMatchObject({
      schema: TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA,
      status: 'partial',
      resume: { cursor: 'next-page', has_more: true },
      backing: {
        asset_version_id: expect.any(String),
        sha256: expect.any(String),
        size_bytes: expect.any(Number),
      },
    })
    const backing = (persisted?.result_json as any).backing
    const exact = backedBytes.get(backing.asset_version_id)
    expect(exact).toBeDefined()
    expect(createHash('sha256').update(exact!).digest('hex')).toBe(backing.sha256)
    expect(exact?.byteLength).toBe(backing.size_bytes)
    expect(exact?.toString('utf8')).not.toContain('secret-that-must-not-persist')
    expect(exact?.toString('utf8')).toContain('provider-payload')
    expect(resultSerialized).not.toContain('secret-that-must-not-persist')
    expect(resultSerialized).not.toContain('provider-payload')
    expect(eventSerialized).not.toContain('secret-that-must-not-persist')
  })

  it('serializes real backing publication against revoke and settles quota under Schema V1', async () => {
    integrationStorage.remove.mockClear()
    const run = await withTenantPrincipal(tenantA, () =>
      realBackingService.create({
        tenantId: tenantA,
        requestedBy: requestingUser,
        idempotencyKey: `real-backing-race-${randomUUID()}`,
        surface: 'chat',
        capabilityId: 'moco.invoice.latest_n',
        capabilityVersion: '1.0.0',
        adapterKey: 'moco.invoice.latest_n',
        adapterVersion: '1.0.0',
        normalizedSchemaVersion: 'invoice.preview.v1',
        intent: { operation: 'read', entity: 'invoice', mode: 'latest_n', count: 3 },
      })
    )

    let releasePublication!: () => void
    const publicationGate = new Promise<void>((resolve) => {
      releasePublication = resolve
    })
    let reportLockAcquired!: () => void
    const lockAcquired = new Promise<void>((resolve) => {
      reportLockAcquired = resolve
    })
    let assetVersionId: string | null = null
    const originalLock =
      realAssetService.lockInternalToolBrokerResultForPublish.bind(realAssetService)
    const lockSpy = vi
      .spyOn(realAssetService, 'lockInternalToolBrokerResultForPublish')
      .mockImplementation(async (input) => {
        const publishable = await originalLock(input)
        assetVersionId = input.assetVersionId
        reportLockAcquired()
        await publicationGate
        return publishable
      })

    const exactResult = {
      records: [{ ref: 'invoice:real-race', summary: 'provider-result'.repeat(8_000) }],
    }
    const transition = withTenantPrincipal(tenantA, () =>
      realBackingService.transition({
        tenantId: tenantA,
        runId: run.id,
        from: ['created'],
        to: 'completed',
        result: exactResult,
      })
    )

    try {
      await new Promise<void>((resolve, reject) => {
        void lockAcquired.then(resolve, reject)
        void transition.catch(reject)
      })
      expect(assetVersionId).toEqual(expect.any(String))
      const revoke = withTenantPrincipal(tenantA, () =>
        realAssetService.revokeInternalToolBrokerResult({
          tenantId: tenantA,
          assetVersionId: assetVersionId!,
        })
      )
      await expect(
        Promise.race([
          revoke.then(() => 'resolved'),
          new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 75)),
        ])
      ).resolves.toBe('blocked')

      releasePublication()
      const completed = await transition
      await expect(revoke).resolves.toBe(false)
      const backing = (completed.result_json as any).backing
      expect(backing.asset_version_id).toBe(assetVersionId)

      const lifecycle = await adminPool.query(
        `SELECT reservation.state AS reservation_state, lifecycle.state AS lifecycle_state
           FROM public.upload_limit_reservation reservation
           JOIN public.upload_resource_lifecycle lifecycle
             ON lifecycle.reservation_id = reservation.id
          WHERE reservation.asset_version_id = $1`,
        [assetVersionId]
      )
      expect(lifecycle.rows).toEqual([
        expect.objectContaining({ reservation_state: 'settled', lifecycle_state: 'ready' }),
      ])
      expect(integrationStorage.remove).not.toHaveBeenCalled()

      const sameTenantRead = await withTenantPrincipal(tenantA, () =>
        realAssetService.readInternalToolBrokerResult({
          tenantId: tenantA,
          assetVersionId: assetVersionId!,
          expectedBrokerRunId: run.id,
          expectedSha256: backing.sha256,
          expectedPrincipal: { kind: 'user', userId: requestingUser },
        })
      )
      expect(JSON.parse(sameTenantRead!.bytes.toString('utf8'))).toEqual(exactResult)
      await expect(
        withTenantPrincipal(tenantB, () =>
          realAssetService.readInternalToolBrokerResult({
            tenantId: tenantA,
            assetVersionId: assetVersionId!,
            expectedBrokerRunId: run.id,
            expectedSha256: backing.sha256,
            expectedPrincipal: { kind: 'user', userId: requestingUser },
          })
        )
      ).resolves.toBeNull()
    } finally {
      releasePublication()
      lockSpy.mockRestore()
    }
  })

  it('reports why a legacy run cannot perform an exact snapshot replay', async () => {
    const run = await withTenant(tenantA, () =>
      service.create({
        tenantId: tenantA,
        idempotencyKey: 'semantic-read-legacy-replay',
        surface: 'chat',
        capabilityId: 'moco.invoice.latest_n',
        capabilityVersion: '1.0.0',
        normalizedSchemaVersion: 'invoice.preview.v1',
        intent: { operation: 'read', entity: 'invoice', mode: 'latest_n', count: 3 },
      })
    )

    await expect(
      withTenant(tenantA, () => service.getReplayReadiness(tenantA, run.id))
    ).resolves.toEqual(
      expect.objectContaining({
        exact_replay: 'unavailable',
        code: 'CAPABILITY_SNAPSHOT_NOT_PINNED',
        capability_graph_snapshot: null,
      })
    )
  })
})
