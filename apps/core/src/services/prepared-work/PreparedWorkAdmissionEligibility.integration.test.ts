import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sql, type ControlledTransaction, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import { PreparedWorkAdmissionService } from './PreparedWorkAdmissionService'
import { PreparedLaneExecutionService } from './PreparedLaneExecutionService'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

/** Real SQL regression: invalid waiting history must never occupy a discoverable queue position. */
describe('discovery-qualified prepared queue positions (Z-248)', () => {
  let rootDb: Kysely<Database>
  let db: ControlledTransaction<Database>
  let tenantId: string
  let foreignTenantId: string
  const now = new Date('2026-10-23T18:00:00Z')
  const cutoff = new Date('2026-09-29T08:20:00Z')
  beforeEach(async () => {
    rootDb = createTestDb()
    db = await rootDb.startTransaction().execute()
    tenantId = `f${id().slice(1)}`
    foreignTenantId = `0${id().slice(1)}`
    await tenantContext(tenantId)
    await ensureTenant(db, tenantId)
    await tenantContext(foreignTenantId)
    await ensureTenant(db, foreignTenantId)
    await tenantContext(tenantId)
  })
  afterEach(async () => {
    try {
      // Epoch writer triggers require the tenant to exist throughout their transaction.
      // Roll back isolated fixture data instead of invoking a synthetic tenant deletion.
      if (db && !db.isRolledBack) await db.rollback().execute()
    } finally { await rootDb.destroy() }
  })

  async function tenantContext(owner: string) {
    await sql`SELECT set_config('app.tenant_id', ${owner}, true),
      set_config('app.is_platform_admin', 'true', true)`.execute(db)
  }

  it.each([
    ['prepared.chunk', 'chunks'],
    ['prepared.retrieval_index', 'retrieval_index'],
  ] as const)('counts only the same current visible %s work as discovery, retaining real queue limits', async (lane, requirementKey) => {
    const ledger = new PreparedWorkLedgerService(db)
    async function job(owner = tenantId, offsetSeconds = -120) {
      await tenantContext(owner)
      const ref = await new PreparedObjectMetadataService(db).registerObjectRef({
        tenantId: owner, objectType: 'company', objectId: id(), sourceKind: 'provider_synced',
        sourceProvider: 'queue-eligibility-fixture', sourcePayload: { id: id() },
      })
      await db.updateTable('object_ref').set({ created_at: new Date('2026-10-01T10:00:00Z') })
        .where('id', '=', ref.id).execute()
      const work = await ledger.ensure({
        tenantId: owner, objectRefId: ref.id, lane, requirementKey,
        sourceHash: ref.source_hash, sourceVersion: ref.source_version, processingRevision: 'fixture.v1',
        admissionPolicyRevision: 'fixture-policy.v1', admissionPolicyHash: 'a'.repeat(64),
        jobVersion: lane === 'prepared.chunk' ? 'prepared-chunker.v2.complete' : 'prepared-retrieval-index.v1', idempotencyKey: id(), priorityClass: 'p3',
      })
      await db.updateTable('prepared_object_requirement').set({ state: 'pending', policy_status: 'allowed' })
        .where('id', '=', work.requirementId!).execute()
      await db.updateTable('prepared_job').set({
        created_at: new Date(now.getTime() + offsetSeconds * 1000),
        run_after: new Date(now.getTime() + offsetSeconds * 1000),
      }).where('id', '=', work.id).execute()
      return { ...work, refId: ref.id }
    }
    const mutations = [
      { requirement: { is_current: false } },
      { requirement: { state: 'waiting_dependency' } },
      { requirement: { policy_status: 'blocked_policy' } },
      { ref: { deleted_at: now } },
      { ref: { no_ai_usage: true } },
      { ref: { source_hash: 'changed-source' } },
      { requirement: { source_hash: 'changed-requirement-source' } },
      { ref: { source_version: 2 } },
      { requirement: { source_version: 2 } },
      { requirement: { processing_revision: 'fixture.v2' } },
      { requirement: { admission_policy_revision: 'fixture-policy.v2' } },
      { requirement: { admission_policy_hash: 'b'.repeat(64) } },
      { ref: { created_at: new Date('2026-09-28T10:00:00Z') } },
    ]
    for (const mutation of mutations) {
      const older = await job()
      if (mutation.requirement) await db.updateTable('prepared_object_requirement')
        .set(mutation.requirement as never).where('id', '=', older.requirementId!).execute()
      if (mutation.ref) await db.updateTable('object_ref')
        .set(mutation.ref as never).where('id', '=', older.refId).execute()
    }
    const foreign = await job(foreignTenantId)
    const eligibleAhead = await job()
    const candidate = await job(tenantId, -60)
    const scope = { tenantIds: [tenantId], lanes: [lane], sourceCutoffAt: cutoff, now }
    const admission = new PreparedWorkAdmissionService(db)
    const first = await admission.evaluate({ tenantId, preparedJobId: candidate.id, enforceQueueLimits: true, ...scope })
    expect(first).toMatchObject({ admitted: true, counts: { tenantAhead: 1, globalAhead: 1 } })
    const discovery = new PreparedLaneExecutionService(db)
    expect((await discovery.discoverRunnable({ ...scope, limit: 100 })).map(row => row.id))
      .toEqual([eligibleAhead.id, candidate.id])
    // The foreign source is independently eligible, so its exclusion proves the rollout scope.
    expect((await discovery.discoverRunnable({ ...scope, tenantIds: [foreignTenantId], limit: 10 })).map(row => row.id))
      .toEqual([foreign.id])
    await db.updateTable('object_ref').set({ no_ai_usage: true }).where('id', '=', eligibleAhead.refId).execute()
    const unblocked = await admission.evaluate({ tenantId, preparedJobId: candidate.id, enforceQueueLimits: true, ...scope })
    expect(unblocked).toMatchObject({ admitted: true, counts: { tenantAhead: 0, globalAhead: 0 } })
    expect((await discovery.discoverRunnable({ ...scope, limit: 100 })).map(row => row.id)).toEqual([candidate.id])
  })
})
