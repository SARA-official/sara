import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { cleanupTenant, createTenantContextTestDb, createTestDb, ensureTenant, id, createIntegrationAccount, createEmailMessage } from '../../tests/heartbeat/test-fixtures'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import { PreparedObjectRequirementService } from './PreparedObjectRequirementService'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'
import { PreparedWorkAdmissionService, preparedWorkHasActiveLease } from './PreparedWorkAdmissionService'

describe('PreparedWorkLedgerService recipe-bound deterministic claim budgets', () => {
  let db: Kysely<Database>
  let tenantId: string
  const workerId = 'deterministic-budget-fixture'
  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    await ensureTenant(db, tenantId)
    await db.insertInto('object_enrichment_recipe').values({
      recipe_key: 'deterministic.object_ref_v1', label: 'Deterministic claim budget fixture',
      prompt_layer: 'deterministic', object_types: ['company'], default_enabled: true,
      feature_flag: null, model_profile_key: null, version: 1, config: {}, is_active: true,
    } as never).onConflict((oc) => oc.column('recipe_key').doUpdateSet({
      prompt_layer: 'deterministic', model_profile_key: null, feature_flag: null,
      object_types: ['company'], version: 1, is_active: true,
    })).execute()
  })
  afterEach(async () => {
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })
  async function metadataJobs(count: number, owner = tenantId) {
    const service = new PreparedObjectMetadataService(db)
    const jobs: Array<{ workId: string; metadataId: string; refId: string }> = []
    for (let index = 0; index < count; index++) {
      const ref = await service.registerObjectRef({
        tenantId: owner, objectType: 'company', objectId: id(), sourceKind: 'provider_synced',
        sourceProvider: 'isolated-fixture', sourcePayload: { revision: index },
      })
      const job = await service.enqueueObjectEnrichmentDetailed({
        tenantId: owner, objectRefId: ref.id, recipeKey: 'deterministic.object_ref_v1', priority: 60,
      })
      expect(job.preparedJobId).toBeTruthy()
      expect(job.jobId).toBeTruthy()
      jobs.push({ workId: job.preparedJobId!, metadataId: job.jobId!, refId: ref.id })
    }
    return jobs
  }
  const claim = (ledger: PreparedWorkLedgerService, preparedJobId: string, owner = tenantId) =>
    ledger.claim({ tenantId: owner, preparedJobId, workerId, leaseSeconds: 120 })

  async function sameRank(jobs: Array<{ workId: string; refId: string }>) {
    const now = new Date()
    await db.updateTable('prepared_job').set({ priority_class: 'p3',
      created_at: new Date(now.getTime() - 3_600_000), run_after: new Date(now.getTime() - 60_000) })
      .where('id', 'in', jobs.map((job) => job.workId)).execute()
  }

  async function expectQueueOrder(expected: Array<{ workId: string }>) {
    const admission = new PreparedWorkAdmissionService(db)
    for (let index = 0; index < expected.length; index++) {
      const result = await admission.evaluate({ tenantId, preparedJobId: expected[index]!.workId, enforceQueueLimits: true })
      expect(result.counts.tenantAhead).toBe(index)
      expect(result.counts.globalAhead).toBe(index)
      expect(result.admitted).toBe(index < 10)
    }
  }

  it('offers newest deterministic sources before LIMIT with matching admission positions, while promotion wins over recency', async () => {
    const jobs = await metadataJobs(12)
    await sameRank(jobs)
    for (let index = 0; index < jobs.length; index++) {
      await db.updateTable('object_ref').set({ created_at: new Date(Date.UTC(2026, 9, 1, 0, index)) })
        .where('id', '=', jobs[index]!.refId).execute()
    }
    const service = new PreparedObjectMetadataService(db)
    const newest = jobs.slice().reverse()
    expect((await service.discoverPendingJobs(3, { tenantIds: [tenantId] })).map((job) => job.prepared_job_id))
      .toEqual(newest.slice(0, 3).map((job) => job.workId))
    await expectQueueOrder(newest)
    await db.updateTable('prepared_job').set({ priority_class: 'p5', created_at: new Date(Date.now() - 5 * 86_400_000) })
      .where('id', '=', jobs[0]!.workId).execute()
    const aged = [jobs[0]!, ...newest.filter((job) => job.workId !== jobs[0]!.workId)]
    expect((await service.discoverPendingJobs(3, { tenantIds: [tenantId] })).map((job) => job.prepared_job_id))
      .toEqual(aged.slice(0, 3).map((job) => job.workId))
    await expectQueueOrder(aged)
  })

  it('uses canonical received then sent time with microsecond precision, unknown times last and stable ties', async () => {
    const jobs = await metadataJobs(6)
    await sameRank(jobs)
    const userId = id()
    const accountId = await createIntegrationAccount(db, { tenantId, userId })
    const times = [
      ["2026-10-16T10:00:00.123456Z", "2026-10-18T10:00:00Z"],
      ["2026-10-16T10:00:00.123457Z", null],
      ["2026-10-16T10:00:00.123457Z", null],
      [null, "2026-10-15T10:00:00Z"], [null, null],
    ]
    for (let index = 0; index < jobs.length; index++) {
      const messageId = index < times.length
        ? await createEmailMessage(db, { tenantId, userId, accountId }) : id()
      if (index < times.length) await sql`UPDATE public.email_message
        SET received_at = ${times[index]![0]}::timestamptz, sent_at = ${times[index]![1]}::timestamptz,
            updated_at = '2100-01-01'::timestamptz WHERE id = ${messageId}::uuid`.execute(db)
      await db.updateTable('object_ref').set({ object_type: 'email_message', object_id: messageId,
        created_at: new Date('2100-01-01T00:00:00Z') }).where('id', '=', jobs[index]!.refId).execute()
    }
    const ties = jobs.slice(1, 3).sort((a, b) => a.workId.localeCompare(b.workId))
    const unknown = jobs.slice(4).sort((a, b) => a.workId.localeCompare(b.workId))
    const expected = [...ties, jobs[0]!, jobs[3]!, ...unknown]
    const service = new PreparedObjectMetadataService(db)
    expect((await service.discoverPendingJobs(20, { tenantIds: [tenantId] })).map((job) => job.prepared_job_id))
      .toEqual(expected.map((job) => job.workId))
    await expectQueueOrder(expected)
    // A cutoff still excludes sent-only/unknown/missing messages by canonical arrival, not ref time.
    expect((await service.discoverPendingJobs(20, { tenantIds: [tenantId], sourceCutoffAt: new Date('2026-10-16T00:00:00Z') }))
      .map((job) => job.prepared_job_id)).toEqual([...ties, jobs[0]!].map((job) => job.workId))
  })

  it('keeps model relative order despite forged recipe metrics and explicitly groups known deterministic arrival within the same aged rank', async () => {
    const jobs = await metadataJobs(3)
    await sameRank(jobs)
    const key = `recency-model-${id()}`
    const recipe = await db.insertInto('object_enrichment_recipe').values({ recipe_key: key,
      label: 'Recency model fixture', prompt_layer: 'agentic', object_types: ['company'],
      default_enabled: true, feature_flag: null, model_profile_key: 'isolated-fixture-model',
      version: 1, config: {}, is_active: true } as never).returning('id').executeTakeFirstOrThrow()
    for (let index = 0; index < 2; index++) {
      const job = jobs[index]!
      await db.updateTable('object_enrichment_job').set({ recipe_id: recipe.id }).where('id', '=', job.metadataId).execute()
      const work = await db.selectFrom('prepared_job').select('requirement_id').where('id', '=', job.workId).executeTakeFirstOrThrow()
      await db.updateTable('prepared_object_requirement').set({ lane_variant: `${key}@1` }).where('id', '=', work.requirement_id!).execute()
      await db.updateTable('prepared_job').set({ job_version: `${key}@1`,
        run_after: new Date(Date.now() - (2 - index) * 60_000),
        metrics_json: { recipe_key: 'deterministic.object_ref_v1', deterministic: true } }).where('id', '=', job.workId).execute()
      await db.updateTable('object_ref').set({ created_at: new Date(Date.UTC(2026, 9, 17 + index)) })
        .where('id', '=', job.refId).execute()
    }
    const expected = [jobs[2]!, jobs[0]!, jobs[1]!]
    expect((await new PreparedObjectMetadataService(db).discoverPendingJobs(20, { tenantIds: [tenantId] }))
      .map((job) => job.prepared_job_id)).toEqual(expected.map((job) => job.workId))
    await expectQueueOrder(expected)
  })

  it('does not grant a recency key to malformed source bindings or a different recipe version despite raw claims', async () => {
    const jobs = await metadataJobs(3)
    await sameRank(jobs)
    await db.updateTable('prepared_job').set({ source_job_id: 'deterministic.object_ref_v1',
      run_after: new Date(Date.now() - 120_000),
      metrics_json: { deterministic: true, recipe_key: 'deterministic.object_ref_v1' } })
      .where('id', '=', jobs[0]!.workId).execute()
    await db.updateTable('prepared_job').set({ job_version: 'deterministic.object_ref_v1@999' })
      .where('id', '=', jobs[1]!.workId).execute()
    for (const job of jobs.slice(0, 2)) await db.updateTable('object_ref')
      .set({ created_at: new Date('2100-01-01T00:00:00Z') }).where('id', '=', job.refId).execute()
    await db.updateTable('object_ref').set({ created_at: new Date('2000-01-01T00:00:00Z') })
      .where('id', '=', jobs[2]!.refId).execute()
    const expected = [jobs[2]!, jobs[0]!, jobs[1]!]
    expect((await new PreparedObjectMetadataService(db).discoverPendingJobs(20, { tenantIds: [tenantId] }))
      .map((job) => job.prepared_job_id)).toEqual(expected.map((job) => job.workId))
    await expectQueueOrder(expected)
  })

  it('uses a strict database statement-clock lease boundary, including exact equality', async () => {
    const result = await sql<{ kind: string; active: boolean | null }>`
      SELECT kind, ${preparedWorkHasActiveLease()} AS active
      FROM (VALUES
        ('null', NULL::timestamptz),
        ('expired', statement_timestamp() - interval '1 microsecond'),
        ('equal', statement_timestamp()),
        ('future', statement_timestamp() + interval '1 microsecond')
      ) AS leases(kind, lease_until)
    `.execute(db)
    expect(result.rows).toEqual([
      { kind: 'null', active: null }, { kind: 'expired', active: false },
      { kind: 'equal', active: false }, { kind: 'future', active: true },
    ])
    await db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('prepared-work-admission-global', 0))`.execute(trx)
      // A lease can expire after transaction start, including while waiting for admission.
      await sql`SELECT pg_sleep(0.02)`.execute(trx)
      const elapsed = await sql<{ active: boolean }>`
        SELECT ${preparedWorkHasActiveLease()} AS active
        FROM (SELECT transaction_timestamp() + interval '1 millisecond' AS lease_until) AS leases
      `.execute(trx)
      expect(elapsed.rows[0]?.active).toBe(false)
    })
  })

  it.each([
    ['canonical', 'prepared.object_enrich', false],
    ['canonical legacy', 'prepared.object_enrich', true],
    ['alias legacy', 'object.enrich', true],
    ['alias current', 'object.enrich', false],
    ['tracked other lane', 'prepared.atomic_unit', false],
  ])('ignores null and expired %s running leases but counts future leases without changing queued/ahead counts', async (_name, lane, legacy) => {
    const [candidate, ...running] = await metadataJobs(4)
    if (lane === 'prepared.atomic_unit') await db.updateTable('prepared_job').set({ lane })
      .where('id', '=', candidate!.workId).execute()
    for (let index = 0; index < running.length; index++) {
      await db.updateTable('prepared_job').set({ status: 'running', lane,
        ...(legacy ? { requirement_id: null } : {}),
        lease_until: index === 0 ? null : sql<Date>`statement_timestamp() - interval '1 day'`,
      }).where('id', '=', running[index]!.workId).execute()
    }
    const admission = new PreparedWorkAdmissionService(db)
    // An old caller clock must not make an expired lease active or expire a current one.
    const input = { tenantId, preparedJobId: candidate!.workId, now: new Date('2000-01-01T00:00:00Z') }
    const idle = await admission.evaluate(input)
    expect(idle).toMatchObject({ admitted: true, counts: { tenantRunning: 0, globalRunning: 0 } })
    await db.updateTable('prepared_job').set({ lease_until: sql<Date>`statement_timestamp() + interval '1 day'` })
      .where('id', '=', running[0]!.workId).execute()
    const active = await admission.evaluate(input)
    expect((await admission.evaluate({ ...input, now: new Date('2100-01-01T00:00:00Z') })).counts.tenantRunning).toBe(1)
    expect(active.counts).toMatchObject({ tenantRunning: 1, globalRunning: 1,
      tenantQueued: idle.counts.tenantQueued, globalQueued: idle.counts.globalQueued,
      tenantAhead: idle.counts.tenantAhead, globalAhead: idle.counts.globalAhead })
    const states = await db.selectFrom('prepared_job').select(['status', 'lease_until'])
      .where('id', 'in', running.map((job) => job.workId)).execute()
    expect(states.every((row) => row.status === 'running')).toBe(true)
  })

  it.skipIf(process.env.SARA_INTEGRATION_RUNTIME_ROLE !== 'sara_app')(
    'classifies four exact deterministic claims under the actual sara_app platform-worker tick context', async () => {
      const jobs = await metadataJobs(5)
      const runtime = createTenantContextTestDb()
      try {
        await runWithDatabaseTenantContext({ tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true }, async () => {
          const identity = await sql<{ role: string; platform_admin: boolean; select_grant: boolean;
            update_grant: boolean; update_policy: string }>`SELECT current_user AS role,
            public.app_is_platform_admin() AS platform_admin,
            has_table_privilege(current_user, 'public.object_enrichment_recipe', 'SELECT') AS select_grant,
            has_table_privilege(current_user, 'public.object_enrichment_recipe', 'UPDATE') AS update_grant,
            (SELECT qual FROM pg_policies WHERE schemaname='public' AND tablename='object_enrichment_recipe'
              AND policyname='sara_app_sensitive_global_update') AS update_policy`.execute(runtime)
          expect(identity.rows[0]).toMatchObject({ role: 'sara_app', platform_admin: true, select_grant: true, update_grant: true })
          expect(identity.rows[0].update_policy).toContain('app_is_platform_admin()')
          console.info('metadata admission tick authority', identity.rows[0])
          const ledger = new PreparedWorkLedgerService(runtime)
          const results = await Promise.all(jobs.map(job => claim(ledger, job.workId)))
          expect(results.filter(result => result.claimed)).toHaveLength(4)
          expect(results.filter(result => !result.claimed)).toHaveLength(1)
          console.info('metadata admission deterministic claims', results.map(result => result.claimed))
        })
      } finally { await runtime.destroy() }
    })

  it.skipIf(process.env.SARA_INTEGRATION_RUNTIME_ROLE !== 'sara_app')(
    'keeps model fallback at one per tenant and two global under the actual sara_app platform-worker tick context', async () => {
      const owners = [tenantId, id(), id()]
      for (const owner of owners.slice(1)) await ensureTenant(db, owner)
      const runtime = createTenantContextTestDb()
      try {
        const allJobs = []
        for (const [index, owner] of owners.entries()) {
          for (const job of await metadataJobs(index === 0 ? 2 : 1, owner)) allJobs.push({ ...job, owner })
        }
        const key = `restricted-model-${id()}`
        const recipe = await db.insertInto('object_enrichment_recipe').values({ recipe_key: key,
          label: 'Restricted claim fixture', prompt_layer: 'agentic', object_types: ['company'],
          default_enabled: true, feature_flag: null, model_profile_key: 'fixture-model',
          version: 1, config: {}, is_active: true } as never).returning('id').executeTakeFirstOrThrow()
        for (const job of allJobs) {
          await db.updateTable('object_enrichment_job').set({ recipe_id: recipe.id }).where('id', '=', job.metadataId).execute()
          const work = await db.selectFrom('prepared_job').select('requirement_id').where('id', '=', job.workId).executeTakeFirstOrThrow()
          await db.updateTable('prepared_object_requirement').set({ lane_variant: `${key}@1` }).where('id', '=', work.requirement_id!).execute()
          await db.updateTable('prepared_job').set({ job_version: `${key}@1`, metrics_json: {
            recipe_key: 'deterministic.object_ref_v1', deterministic: true } }).where('id', '=', job.workId).execute()
        }
        await runWithDatabaseTenantContext({ tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true }, async () => {
          const identity = await sql<{ role: string; platform_admin: boolean }>`SELECT current_user AS role,
            public.app_is_platform_admin() AS platform_admin`.execute(runtime)
          expect(identity.rows).toEqual([{ role: 'sara_app', platform_admin: true }])
          const ledger = new PreparedWorkLedgerService(runtime)
          const results = await Promise.all(allJobs.map(job => claim(ledger, job.workId, job.owner)))
          expect(results.filter(result => result.claimed)).toHaveLength(2)
          expect(results.slice(0, 2).filter(result => result.claimed).length).toBeLessThanOrEqual(1)
          console.info('metadata admission model fallback claims', results.map(result => result.claimed))
        })
      } finally {
        await runtime.destroy()
        for (const owner of owners.slice(1)) await cleanupTenant(db, owner)
      }
    })

  it('admits exactly four concurrent claims, refuses the fifth, and frees no slot for a stale lease completion', async () => {
    const jobs = await metadataJobs(5)
    const ledger = new PreparedWorkLedgerService(db)
    const results = await Promise.all(jobs.map((job) => claim(ledger, job.workId)))
    expect(results.filter((result) => result.claimed)).toHaveLength(4)
    expect(results.filter((result) => !result.claimed)).toHaveLength(1)
    const running = results.find((result) => result.claimed)!.envelope!
    const waiting = jobs[results.findIndex((result) => !result.claimed)]!
    expect(await ledger.complete({ tenantId, preparedJobId: running.id, workerId,
      leaseGeneration: running.leaseGeneration + 1 })).toBe(false)
    expect((await claim(ledger, waiting.workId)).claimed).toBe(false)
    expect(await ledger.releaseUnstartedClaim({ tenantId, preparedJobId: running.id, workerId,
      leaseGeneration: running.leaseGeneration, reason: 'isolated-capacity-fixture' })).toBe(true)
    expect((await claim(ledger, waiting.workId)).claimed).toBe(true)
  })

  it('preserves the four-job global ceiling across tenants', async () => {
    const ledger = new PreparedWorkLedgerService(db)
    const jobs = await metadataJobs(4)
    expect((await Promise.all(jobs.map((job) => claim(ledger, job.workId)))).every((result) => result.claimed)).toBe(true)
    const otherTenant = id()
    await ensureTenant(db, otherTenant)
    try {
      const [waiting] = await metadataJobs(1, otherTenant)
      expect((await claim(ledger, waiting!.workId, otherTenant)).claimed).toBe(false)
    } finally {
      await cleanupTenant(db, otherTenant)
    }
  })

  it.each(['missing-requirement', 'old-registry', 'alias'])('serializes parallel legacy %s metadata claims at one per tenant', async (kind) => {
    const jobs = await metadataJobs(2)
    for (const job of jobs) await db.updateTable('prepared_job').set(kind === 'old-registry'
      ? { lane_registry_hash: 'prior-registry' }
      : { requirement_id: null, ...(kind === 'alias' ? { lane: 'object.enrich' } : {}) })
      .where('id', '=', job.workId).execute()
    const ledger = new PreparedWorkLedgerService(db)
    const results = await Promise.all(jobs.map((job) => claim(ledger, job.workId)))
    expect(results.filter((result) => result.claimed)).toHaveLength(1)
    expect(results.filter((result) => !result.claimed)).toHaveLength(1)
  })

  it('counts a running legacy alias against trusted canonical capacity and keeps generic candidates at one', async () => {
    const jobs = await metadataJobs(5)
    await db.updateTable('prepared_job').set({ requirement_id: null, lane: 'object.enrich' })
      .where('id', '=', jobs[0]!.workId).execute()
    const ledger = new PreparedWorkLedgerService(db)
    expect((await claim(ledger, jobs[0]!.workId)).claimed).toBe(true)
    const results = await Promise.all(jobs.slice(1).map((job) => claim(ledger, job.workId)))
    expect(results.filter((result) => result.claimed)).toHaveLength(3)
    const refused = jobs[1 + results.findIndex((result) => !result.claimed)]!
    await db.updateTable('prepared_job').set({ requirement_id: null }).where('id', '=', refused.workId).execute()
    expect((await claim(ledger, refused.workId)).claimed).toBe(false)
  })

  it('keeps the global legacy metadata ceiling at two across canonical and alias tenants', async () => {
    const others = [id(), id()]
    for (const owner of others) await ensureTenant(db, owner)
    try {
      const owners = [tenantId, ...others]
      const jobs = await Promise.all(owners.map(async (owner, index) => {
        const [job] = await metadataJobs(1, owner)
        await db.updateTable('prepared_job').set({ requirement_id: null,
          lane: index === 1 ? 'object.enrich' : 'prepared.object_enrich' })
          .where('id', '=', job!.workId).execute()
        return { ...job!, owner }
      }))
      const ledger = new PreparedWorkLedgerService(db)
      const results = await Promise.all(jobs.map((job) => claim(ledger, job.workId, job.owner)))
      expect(results.filter((result) => result.claimed)).toHaveLength(2)
      expect(results.filter((result) => !result.claimed)).toHaveLength(1)
    } finally {
      for (const owner of others) await cleanupTenant(db, owner)
    }
  })

  it('keeps the one-job tenant ceiling for an actual model recipe even with deterministic claims in raw metrics', async () => {
    const jobs = await metadataJobs(2)
    const key = `model-budget-fixture-${id()}`
    const recipe = await db.insertInto('object_enrichment_recipe').values({
      recipe_key: key, label: 'Model claim budget fixture', prompt_layer: 'agentic',
      object_types: ['company'], default_enabled: true, feature_flag: null,
      model_profile_key: 'isolated-fixture-model', version: 1, config: {}, is_active: true,
    } as never).returning('id').executeTakeFirstOrThrow()
    for (const job of jobs) {
      await db.updateTable('object_enrichment_job').set({ recipe_id: recipe.id }).where('id', '=', job.metadataId).execute()
      const work = await db.selectFrom('prepared_job').select('requirement_id').where('id', '=', job.workId).executeTakeFirstOrThrow()
      await db.updateTable('prepared_object_requirement').set({ lane_variant: `${key}@1` }).where('id', '=', work.requirement_id!).execute()
      await db.updateTable('prepared_job').set({ job_version: `${key}@1`,
        metrics_json: { recipe_key: 'deterministic.object_ref_v1', deterministic: true } }).where('id', '=', job.workId).execute()
    }
    const ledger = new PreparedWorkLedgerService(db)
    const results = await Promise.all(jobs.map((job) => claim(ledger, job.workId)))
    expect(results.filter((result) => result.claimed)).toHaveLength(1)
    expect(results.filter((result) => !result.claimed)).toHaveLength(1)
  })
})

describe('PreparedWorkLedgerService atomic continuation checkpoint', () => {
  let db: Kysely<Database>
  let tenantId: string
  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    await ensureTenant(db, tenantId)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })
  async function fixture() {
    const source = await new PreparedObjectMetadataService(db).registerObjectRef({
      tenantId,
      objectType: 'contact',
      objectId: id(),
      sourceKind: 'provider_synced',
      sourceProvider: 'fixture',
      sourcePayload: { revision: 1 },
    })
    const ledger = new PreparedWorkLedgerService(db)
    const job = await ledger.ensure({
      tenantId,
      objectRefId: source.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'checkpoint-test@1',
      sourceHash: source.source_hash,
      sourceVersion: source.source_version,
      processingRevision: 'checkpoint-revision-1',
      jobVersion: 'checkpoint-test@1',
      idempotencyKey: `checkpoint:${id()}`,
      maxAttempts: 3,
    })
    const claim = await ledger.claim({
      tenantId,
      preparedJobId: job.id,
      workerId: 'checkpoint-worker',
      leaseSeconds: 120,
    })
    expect(claim.claimed).toBe(true)
    const input = {
      tenantId,
      preparedJobId: job.id,
      workerId: 'checkpoint-worker',
      leaseGeneration: claim.envelope!.leaseGeneration,
      sourceHash: source.source_hash,
      sourceVersion: source.source_version,
      processingRevision: 'checkpoint-revision-1',
      expectedCheckpointVersion: 0,
      metrics: { source_complete: false, continuation: { source_id: source.id, next_offset: 100 } },
    }
    const row = () =>
      db
        .selectFrom('prepared_job')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', job.id)
        .executeTakeFirstOrThrow()
    return { source, ledger, job, input, row }
  }
  it('atomically stores metadata and yields a pending requirement without completion', async () => {
    const f = await fixture()
    expect(await f.ledger.yieldCheckpoint(f.input)).toBe(true)
    expect(await f.row()).toMatchObject({
      status: 'pending',
      attempt: 0,
      lease_owner: null,
      lease_until: null,
      metrics_json: {
        checkpoint_version: 1,
        source_complete: false,
        continuation: { next_offset: 100 },
      },
    })
    const requirement = await db
      .selectFrom('prepared_object_requirement')
      .selectAll()
      .where('id', '=', f.job.requirementId!)
      .executeTakeFirstOrThrow()
    expect(requirement).toMatchObject({ state: 'pending', readiness_status: 'unprepared' })
    expect(await f.ledger.yieldCheckpoint(f.input)).toBe(false)
  })
  it.each(['tenant', 'lease', 'checkpoint', 'hash', 'revision', 'version', 'expired'])(
    'rejects a stale or foreign %s fence without checkpoint mutation',
    async (pole) => {
      const f = await fixture()
      const input = { ...f.input }
      if (pole === 'tenant') input.tenantId = id()
      if (pole === 'lease') input.leaseGeneration += 1
      if (pole === 'checkpoint') input.expectedCheckpointVersion += 1
      if (pole === 'hash') input.sourceHash = 'different'
      if (pole === 'revision') input.processingRevision = 'different'
      if (pole === 'version') input.sourceVersion += 1
      if (pole === 'expired')
        await db
          .updateTable('prepared_job')
          .set({ lease_until: new Date(0) })
          .where('id', '=', f.job.id)
          .execute()
      expect(await f.ledger.yieldCheckpoint(input)).toBe(false)
      expect((await f.row()).metrics_json).not.toHaveProperty('checkpoint_version')
    }
  )
  it.each(['revoked', 'edited', 'deleted', 'superseded'])(
    'rejects current source/requirement %s state',
    async (pole) => {
      const f = await fixture()
      if (pole === 'superseded')
        await db
          .updateTable('prepared_object_requirement')
          .set({ is_current: false })
          .where('id', '=', f.job.requirementId!)
          .execute()
      else
        await db
          .updateTable('object_ref')
          .set(
            pole === 'revoked'
              ? { no_ai_usage: true }
              : pole === 'deleted'
                ? { deleted_at: new Date() }
                : { source_hash: 'edited-source', source_version: 2 }
          )
          .where('id', '=', f.source.id)
          .execute()
      expect(await f.ledger.yieldCheckpoint(f.input)).toBe(false)
      expect((await f.row()).metrics_json).not.toHaveProperty('checkpoint_version')
    }
  )
  it('preserves prior failure attempts across more successful slices than maxAttempts', async () => {
    const f = await fixture()
    // Two prior failures plus this running claim; successful slicing must not erase those failures.
    await db
      .updateTable('prepared_job')
      .set({ attempt: 3, error_json: { code: 'EARLIER_PROVIDER_ERROR' } })
      .where('id', '=', f.job.id)
      .execute()
    for (let part = 0; part < 6; part += 1) {
      const current = await f.row()
      expect(
        await f.ledger.yieldCheckpoint({
          ...f.input,
          leaseGeneration: Number(current.lease_generation),
          expectedCheckpointVersion: part,
          metrics: { continuation: { next_offset: (part + 1) * 100 } },
        })
      ).toBe(true)
      const persisted = await f.row()
      expect(persisted.attempt).toBe(2)
      expect(persisted.max_attempts).toBe(3)
      expect(persisted.error_json).toEqual({ code: 'EARLIER_PROVIDER_ERROR' })
      const claim = await f.ledger.claim({
        tenantId,
        preparedJobId: f.job.id,
        workerId: 'checkpoint-worker',
        leaseSeconds: 120,
      })
      expect(claim.claimed).toBe(true)
      expect(claim.envelope!.attempt).toBe(3)
    }
    expect((await f.row()).metrics_json).toMatchObject({ checkpoint_version: 6 })
  })
  it('rolls back checkpoint and job state if the requirement transition fails', async () => {
    const f = await fixture()
    vi.spyOn(PreparedObjectRequirementService.prototype, 'markPending').mockResolvedValueOnce(false)
    await expect(f.ledger.yieldCheckpoint(f.input)).rejects.toThrow(
      'PREPARED_WORK_CHECKPOINT_REQUIREMENT_FENCE_REJECTED'
    )
    expect(await f.row()).toMatchObject({ status: 'running', attempt: 1 })
    expect((await f.row()).metrics_json).not.toHaveProperty('checkpoint_version')
  })
  it('uses the caller transaction and rolls back with it instead of nesting transactions', async () => {
    const f = await fixture()
    await expect(
      db.transaction().execute(async (trx) => {
        expect(await new PreparedWorkLedgerService(trx).yieldCheckpoint(f.input)).toBe(true)
        throw new Error('ROLLBACK_OUTER')
      })
    ).rejects.toThrow('ROLLBACK_OUTER')
    expect((await f.row()).status).toBe('running')
    expect((await f.row()).metrics_json).not.toHaveProperty('checkpoint_version')
  })
  it('allows exactly one concurrent yield for the same lease and checkpoint', async () => {
    const f = await fixture()
    const results = await Promise.all([
      f.ledger.yieldCheckpoint(f.input),
      f.ledger.yieldCheckpoint(f.input),
    ])
    expect(results.sort()).toEqual([false, true])
    expect((await f.row()).metrics_json).toMatchObject({ checkpoint_version: 1 })
  })
  it('never overwrites a concurrent failure with a stale checkpoint', async () => {
    const f = await fixture()
    const [yielded] = await Promise.all([
      f.ledger.yieldCheckpoint(f.input),
      f.ledger.fail({
        tenantId,
        preparedJobId: f.job.id,
        workerId: 'checkpoint-worker',
        leaseGeneration: f.input.leaseGeneration,
        error: { code: 'SOURCE_INVALID', message: 'SOURCE_INVALID' },
        retryAt: null,
      }),
    ])
    const persisted = await f.row()
    expect(persisted.status).toBe(yielded ? 'pending' : 'permanent_error')
    expect(persisted.metrics_json.checkpoint_version).toBe(yielded ? 1 : undefined)
  })
  it('serializes against requirement-then-job policy invalidation without a lock-order cycle', async () => {
    const f = await fixture()
    const invalidate = db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('prepared_object_requirement')
        .select('id')
        .where('id', '=', f.job.requirementId!)
        .forUpdate()
        .executeTakeFirstOrThrow()
      await trx
        .updateTable('prepared_object_requirement')
        .set({ is_current: false, state: 'stale' })
        .where('id', '=', f.job.requirementId!)
        .execute()
      await trx
        .updateTable('prepared_job')
        .set({ status: 'cancelled', lease_owner: null, lease_until: null })
        .where('id', '=', f.job.id)
        .execute()
    })
    await Promise.all([invalidate, f.ledger.yieldCheckpoint(f.input)])
    expect((await f.row()).status).toBe('cancelled')
  })
  it('cannot checkpoint a job already completed or claimed by a newer lease', async () => {
    const f = await fixture()
    await db
      .updateTable('prepared_job')
      .set({ status: 'completed', lease_owner: null, lease_until: null })
      .where('id', '=', f.job.id)
      .execute()
    expect(await f.ledger.yieldCheckpoint(f.input)).toBe(false)
    expect((await f.row()).metrics_json).not.toHaveProperty('checkpoint_version')
  })
})
