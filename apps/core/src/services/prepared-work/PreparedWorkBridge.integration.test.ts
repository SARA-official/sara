import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import { priorityClassFromNumeric } from './PreparedWorkLedgerService'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'

describe('Prepared work bridge', () => {
  let db: Kysely<Database>
  let tenantId: string
  let recipeKey: string

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    recipeKey = `prepared-work-test-${id()}`
    await ensureTenant(db, tenantId)
    await db
      .insertInto('object_enrichment_recipe')
      .values({
        recipe_key: recipeKey,
        label: 'Prepared work test recipe',
        prompt_layer: 'deterministic',
        object_types: ['contact'],
        default_enabled: true,
        feature_flag: null,
        model_profile_key: null,
        version: 1,
        description: null,
        config: {},
        is_active: true,
      } as any)
      .execute()
  })

  afterEach(async () => {
    await cleanupTenant(db, tenantId)
    await db.deleteFrom('object_enrichment_recipe').where('recipe_key', '=', recipeKey).execute()
    await db.destroy()
  })

  async function enqueueFixture() {
    const metadata = new PreparedObjectMetadataService(db)
    const objectRef = await metadata.registerObjectRef({
      tenantId,
      objectType: 'contact',
      objectId: id(),
      sourceKind: 'provider_synced',
      sourceProvider: 'fixture',
      sourcePayload: { revision: 1, name: 'Prepared work fixture' },
    })
    const enqueued = await metadata.enqueueObjectEnrichmentDetailed({
      tenantId,
      objectRefId: objectRef.id,
      recipeKey,
      priority: 20,
    })

    expect(enqueued.jobId).toBeTruthy()
    expect(enqueued.preparedJobId).toBeTruthy()
    return { metadata, objectRef, enqueued }
  }

  it('bridges one object-enrichment job to a versioned, idempotent prepared-work row', async () => {
    const { metadata, objectRef, enqueued } = await enqueueFixture()
    const sourceJob = await db
      .selectFrom('object_enrichment_job')
      .select(['id', 'prepared_job_id', 'input_hash'])
      .where('id', '=', enqueued.jobId!)
      .executeTakeFirstOrThrow()
    const prepared = await db
      .selectFrom('prepared_job')
      .selectAll()
      .where('id', '=', enqueued.preparedJobId!)
      .executeTakeFirstOrThrow()

    expect(sourceJob.prepared_job_id).toBe(prepared.id)
    expect(prepared.object_ref_id).toBe(objectRef.id)
    expect(prepared.source_job_table).toBe('object_enrichment_job')
    expect(prepared.source_job_id).toBe(sourceJob.id)
    expect(prepared.lane).toBe('prepared.object_enrich')
    expect(prepared.source_hash).toBe(objectRef.source_hash)
    expect(prepared.priority_class).toBe(priorityClassFromNumeric(20))
    expect(prepared.idempotency_key).toContain(sourceJob.input_hash)

    const discovered = await metadata.discoverPendingJobs(1, { tenantIds: [tenantId] })
    expect(discovered).toHaveLength(1)
    expect(discovered[0]).toMatchObject({
      id: sourceJob.id,
      prepared_job_id: prepared.id,
      prepared_work_id: prepared.id,
      prepared_work_envelope_version: 'prepared-work.v1',
      prepared_work_lane: 'prepared.object_enrich',
      prepared_work_source_hash: objectRef.source_hash,
      prepared_work_idempotency_key: prepared.idempotency_key,
    })
  })

  it('claims and extends matching prepared and source leases before the source job can run', async () => {
    const { metadata, enqueued } = await enqueueFixture()
    const claim = await metadata.claimJob({
      jobId: enqueued.jobId!,
      workerId: 'prepared-work-test-worker',
      leaseSeconds: 60,
    })

    expect(claim.claimed).toBe(true)
    expect(claim.prepared_job_id).toBe(enqueued.preparedJobId)
    expect(claim.lease_generation).toBe(1)

    const extended = await metadata.extendJobLease({
      jobId: enqueued.jobId!,
      workerId: 'prepared-work-test-worker',
      preparedJobId: claim.prepared_job_id!,
      leaseGeneration: claim.lease_generation!,
      leaseSeconds: 120,
    })

    expect(extended).toBeInstanceOf(Date)
    const sourceJob = await db
      .selectFrom('object_enrichment_job')
      .select(['status', 'lease_owner', 'lease_until'])
      .where('id', '=', enqueued.jobId!)
      .executeTakeFirstOrThrow()
    const preparedJob = await db
      .selectFrom('prepared_job')
      .select(['status', 'lease_owner', 'lease_until'])
      .where('id', '=', claim.prepared_job_id!)
      .executeTakeFirstOrThrow()
    expect(sourceJob.status).toBe('running')
    expect(sourceJob.lease_owner).toBe('prepared-work-test-worker')
    expect(sourceJob.lease_until?.toISOString()).toBe(extended?.toISOString())
    expect(preparedJob).toMatchObject({
      status: 'running',
      lease_owner: 'prepared-work-test-worker',
    })
    expect(preparedJob.lease_until?.toISOString()).toBe(extended?.toISOString())
  })

  it('blocks a queued job when no_ai_usage changes after enqueue', async () => {
    const { metadata, objectRef, enqueued } = await enqueueFixture()
    await db
      .updateTable('object_ref')
      .set({ no_ai_usage: true, ai_enrichment_state: 'blocked_by_policy' } as any)
      .where('id', '=', objectRef.id)
      .execute()

    const claim = await metadata.claimJob({
      jobId: enqueued.jobId!,
      workerId: 'prepared-work-test-worker',
      leaseSeconds: 60,
    })

    expect(claim.claimed).toBe(false)
    const sourceJob = await db
      .selectFrom('object_enrichment_job')
      .select(['status', 'skip_reason'])
      .where('id', '=', enqueued.jobId!)
      .executeTakeFirstOrThrow()
    const prepared = await db
      .selectFrom('prepared_job')
      .select(['status'])
      .where('id', '=', enqueued.preparedJobId!)
      .executeTakeFirstOrThrow()

    expect(sourceJob).toMatchObject({
      status: 'skipped',
      skip_reason: 'blocked_by_policy:no_ai_usage',
    })
    expect(prepared.status).toBe('cancelled')
  })

  it('skips stale source-hash work instead of allowing an old job to enrich new source data', async () => {
    const { metadata, objectRef, enqueued } = await enqueueFixture()
    await metadata.registerObjectRef({
      tenantId,
      objectType: 'contact',
      objectId: objectRef.object_id,
      sourceKind: 'provider_synced',
      sourceProvider: 'fixture',
      sourcePayload: { revision: 2, name: 'Prepared work fixture' },
    })

    const claim = await metadata.claimJob({
      jobId: enqueued.jobId!,
      workerId: 'prepared-work-test-worker',
      leaseSeconds: 60,
    })

    expect(claim.claimed).toBe(false)
    const sourceJob = await db
      .selectFrom('object_enrichment_job')
      .select(['status', 'skip_reason'])
      .where('id', '=', enqueued.jobId!)
      .executeTakeFirstOrThrow()
    const prepared = await db
      .selectFrom('prepared_job')
      .select(['status'])
      .where('id', '=', enqueued.preparedJobId!)
      .executeTakeFirstOrThrow()

    expect(sourceJob).toMatchObject({ status: 'skipped', skip_reason: 'source_hash_changed' })
    expect(prepared.status).toBe('cancelled')
  })
})
