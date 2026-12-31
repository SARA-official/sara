import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'
import { PreparedWorkObservabilityService } from './PreparedWorkObservabilityService'

describe('Prepared work observability', () => {
  let db: Kysely<Database>
  let tenantId: string

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    await ensureTenant(db, tenantId)
  })

  afterEach(async () => {
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('reports bounded tenant and lane metrics without source payloads', async () => {
    const objectRef = await new PreparedObjectMetadataService(db).registerObjectRef({
      tenantId,
      objectType: 'contact',
      objectId: id(),
      sourceKind: 'provider_synced',
      sourceProvider: 'fixture',
      sourcePayload: { revision: 1 },
    })
    const ledger = new PreparedWorkLedgerService(db)
    const ensure = (variant: string, priorityClass: 'p1' | 'p2' | 'p3') =>
      ledger.ensure({
        tenantId,
        objectRefId: objectRef.id,
        lane: 'object.enrich',
        requirementKey: 'metadata',
        requirementVariant: variant,
        sourceHash: objectRef.source_hash,
        jobVersion: `${variant}@1`,
        idempotencyKey: `${variant}:${id()}`,
        priorityClass,
      })

    const completed = await ensure('metrics-completed', 'p2')
    const completedClaim = await ledger.claim({
      tenantId,
      preparedJobId: completed.id,
      workerId: 'metrics-completed-worker',
      leaseSeconds: 60,
    })
    await db
      .updateTable('prepared_job')
      .set({ status: 'completed', lease_owner: null, lease_until: null })
      .where('id', '=', completed.id)
      .where('lease_generation', '=', String(completedClaim.envelope!.leaseGeneration))
      .execute()

    const retry = await ensure('metrics-retry', 'p2')
    const retryClaim = await ledger.claim({
      tenantId,
      preparedJobId: retry.id,
      workerId: 'metrics-retry-worker',
      leaseSeconds: 60,
    })
    await ledger.fail({
      tenantId,
      preparedJobId: retry.id,
      workerId: 'metrics-retry-worker',
      leaseGeneration: retryClaim.envelope!.leaseGeneration,
      error: { code: 'PROVIDER_TIMEOUT' },
    })

    const running = await ensure('metrics-running', 'p3')
    await ledger.claim({
      tenantId,
      preparedJobId: running.id,
      workerId: 'metrics-running-worker',
      leaseSeconds: 60,
    })

    const queued = await ensure('metrics-queued', 'p1')
    const now = new Date()
    await db
      .updateTable('prepared_job')
      .set({ created_at: new Date(now.getTime() - 60_000) })
      .where('id', '=', queued.id)
      .execute()

    const snapshot = await new PreparedWorkObservabilityService(db).snapshot({
      tenantId,
      lanes: ['object.enrich'],
      now,
    })

    expect(snapshot).toMatchObject({
      schema: 'sara.prepared-work.operations.v1',
      tenant_scoped: true,
      lanes: [
        {
          lane: 'prepared.object_enrich',
          queued_count: 2,
          running_count: 1,
          retry_scheduled_count: 1,
          completed_count: 1,
          expired_lease_count: 0,
          retry_classes: { timeout: 1 },
        },
      ],
    })
    expect(snapshot.lanes[0].oldest_queue_age_seconds).toBeGreaterThanOrEqual(59)
    expect(snapshot.lanes[0].oldest_interactive_age_seconds).toBeGreaterThanOrEqual(59)
    expect(JSON.stringify(snapshot)).not.toContain('sourcePayload')
    expect(JSON.stringify(snapshot)).not.toContain('revision')
  })
})
