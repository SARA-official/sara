import { randomUUID } from 'node:crypto'

import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { ObjectWikiPage } from '@sara/contracts'

import type { Database } from '../../config/database'
import { migrationSql as preparedWorkLedgerMigration } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260709_prepared_work_ledger_v1'
import { migrationSql as fencingMigration } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_fencing_v1'
import { migrationSql as lifecycleMigration } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_lifecycle_v1'
import { migrationSql as securityMigration } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_security_v1'
import { migrationSql as storageMigration } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_storage_v1'
import { PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import {
  OBJECT_WIKI_REGENERATION_IDLE,
  OBJECT_WIKI_REGENERATION_LANE,
  type ObjectWikiRegenerationRequest,
} from '../semantic-memory/wiki/ObjectWikiRegenerationQueue'
import {
  projectionRehearsalIds,
  seedProjectionRehearsal,
} from './__tests__/AtomicUnitProjectionStore.integration.fixtures'
import { KyselyObjectWikiRegenerationQueue } from './KyselyObjectWikiRegenerationQueue'
import { ObjectWikiRegenerationRunner } from './ObjectWikiRegenerationRunner'

/**
 * The proof the queue's own doc comment promises and never had.
 *
 * Every rule this class owns is a claim about rows in `prepared_job`: one row per page even when
 * two readers race for it, a claimed job that nothing touches, and an idempotency key that the
 * ledger accepts twice. The unit test can only reach the enqueue SHAPE against a recording driver
 * -- whether the advisory lock actually blocks a second session, and whether coalescing survives
 * concurrency, are properties of Postgres. Runs under the rehearsal database the Core integration
 * runner provides (`SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL`); skipped elsewhere.
 */
const databaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const rehearsal = databaseUrl ? describe.sequential : describe.skip
const ids = projectionRehearsalIds()
const { Pool } = pg
const REQUESTING_USER_ID = randomUUID()
const REJECTION = {
  code: 'OBJECT_WIKI_GENERATION_REJECTED',
  message: 'model output failed validation',
}

interface RehearsalPage {
  readonly objectRefId: string
  readonly objectId: string
}

interface PreparedJobProbe {
  readonly id: string
  readonly status: string
  readonly source_job_id: string
  readonly priority_class: string
  readonly created_at: Date
  readonly run_after: Date
}

let adminPool: pg.Pool
let db: Kysely<Database>
/**
 * The injected clock starts at wall clock rather than at a fixed literal, and every test resets it.
 * `PreparedWorkLedgerService.ensure` stamps `created_at` with its own `new Date()`, so a fake epoch
 * would put the two clocks minutes apart in the same row.
 */
let now = new Date()

function queue(): KyselyObjectWikiRegenerationQueue {
  return new KyselyObjectWikiRegenerationQueue(db, () => now)
}

function advance(milliseconds: number): void {
  now = new Date(now.getTime() + milliseconds)
}

/** One fresh subject per test: the page key is (tenant, object_ref, language), so tests share none. */
async function page(): Promise<RehearsalPage> {
  const objectRefId = randomUUID()
  const objectId = randomUUID()
  await adminPool.query(
    `INSERT INTO public.object_ref (
       id, tenant_id, object_type, object_id, source_kind, source_hash,
       source_version, visibility_scope, no_ai_usage
     ) VALUES ($1::uuid, $2::uuid, 'contact', $3::uuid, 'system_created', $4, 1, 'tenant', false)`,
    // Non-null and distinct per page: `enqueue` reads this column and refuses a subject without it,
    // and it is half of the idempotency key.
    [objectRefId, ids.tenantA, objectId, objectRefId.replace(/-/gu, '').repeat(2)]
  )
  return { objectRefId, objectId }
}

function request(
  subject: RehearsalPage,
  overrides: Partial<ObjectWikiRegenerationRequest> = {}
): ObjectWikiRegenerationRequest {
  return {
    tenantId: ids.tenantA,
    objectRefId: subject.objectRefId,
    objectType: 'contact',
    objectId: subject.objectId,
    language: 'en',
    userId: REQUESTING_USER_ID,
    fingerprint: 'f1'.repeat(32),
    origin: 'read',
    ...overrides,
  }
}

/** Every lane row this page has, read outside the class under test. */
async function jobs(subject: RehearsalPage): Promise<readonly PreparedJobProbe[]> {
  const result = await adminPool.query<PreparedJobProbe>(
    `SELECT id::text, status, source_job_id, priority_class, created_at, run_after
     FROM public.prepared_job
     WHERE tenant_id = $1::uuid AND object_ref_id = $2::uuid AND lane = $3
     ORDER BY created_at ASC, id ASC`,
    [ids.tenantA, subject.objectRefId, OBJECT_WIKI_REGENERATION_LANE]
  )
  return result.rows
}

async function setJobStatus(
  jobId: string,
  status: string,
  error: Record<string, string> | null = null
): Promise<void> {
  await adminPool.query(
    `UPDATE public.prepared_job SET status = $2, error_json = $3::jsonb WHERE id = $1::uuid`,
    [jobId, status, error ? JSON.stringify(error) : null]
  )
}

rehearsal('AU6 object wiki regeneration queue on the prepared work ledger', () => {
  beforeAll(async () => {
    adminPool = new Pool({ connectionString: databaseUrl, max: 4 })
    await adminPool.query('BEGIN')
    try {
      // `prepared_job` first: it is the table under test. The four projection migrations follow
      // because the shared rehearsal fixture below seeds the atomic-unit tables they create; the
      // queue itself never reads them. All five are idempotent, so a rehearsal database that
      // already carries them is unaffected.
      for (const migration of [
        preparedWorkLedgerMigration,
        storageMigration,
        fencingMigration,
        securityMigration,
        lifecycleMigration,
      ]) {
        await adminPool.query(migration)
      }
      await adminPool.query('COMMIT')
    } catch (error) {
      await adminPool.query('ROLLBACK')
      throw error
    }
    // Reused rather than reinvented: this fixture already seeds the tenant every `prepared_job.
    // tenant_id` FK needs, and the `object_ref` rows prove the subject FK. Each test still creates
    // its own page.
    await seedProjectionRehearsal(adminPool, ids)
    db = new Kysely<Database>({
      // Four, not two: the concurrency test runs two `enqueue` calls at once, and each holds a
      // connection for its whole transaction while the loser waits on the advisory lock.
      dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl, max: 4 }) }),
    })
  })

  afterAll(async () => {
    await db?.destroy()
    await adminPool?.end()
  })

  it('coalesces every further request for one page into the single row that already exists', async () => {
    const subject = await page()
    now = new Date()
    const first = await queue().enqueue(request(subject))
    expect(first.status).toBe('queued')

    advance(1_000)
    const second = await queue().enqueue(request(subject))
    // Same job, not a second one: the queued_at a page reports must not move under a burst.
    expect(second).toMatchObject({ status: 'queued', queued_at: first.queued_at })

    const stored = await jobs(subject)
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      status: 'pending',
      source_job_id: `${subject.objectRefId}:en`,
      // p2 and not the p4 the lane started with: untracked discovery is one shared window across
      // all lanes, and a p4 job with a deferred start never enters it.
      priority_class: 'p2',
    })

    // The other half of the key. A second language is a different page, so it is a second row --
    // the coalescing above is (tenant, object_ref, language), not (tenant, object_ref).
    advance(1_000)
    await queue().enqueue(request(subject, { language: 'de' }))
    expect((await jobs(subject)).map((job) => job.source_job_id)).toEqual([
      `${subject.objectRefId}:en`,
      `${subject.objectRefId}:de`,
    ])
  })

  it('creates one row when two readers of the same stale page enqueue at the same time', async () => {
    const subject = await page()
    now = new Date()
    // The read path passes `fingerprint: null`, so each call's identity is a fresh UUID and the two
    // idempotency keys differ -- `PreparedWorkLedgerService.ensure` coalesces neither. Before the
    // per-page advisory lock this produced two rows for one page, and each row is a 103-162 s
    // provider generation.
    const [first, second] = await Promise.all([
      queue().enqueue(request(subject, { fingerprint: null })),
      queue().enqueue(request(subject, { fingerprint: null })),
    ])

    expect(await jobs(subject)).toHaveLength(1)
    expect(first.status).toBe('queued')
    expect(second).toMatchObject({ status: 'queued', queued_at: first.queued_at })
  })

  it('leaves a pending job exactly where it is: a read must never push its start out', async () => {
    const subject = await page()
    now = new Date()
    await queue().enqueue(request(subject))
    const [initial] = await jobs(subject)
    // Due immediately. Nothing on the write side enqueues, so there is no burst to wait out -- a
    // delay here would only be time the reader spends on a page it already knows is behind.
    expect(initial!.run_after.getTime()).toBeLessThanOrEqual(now.getTime())

    advance(120_000)
    await queue().enqueue(request(subject))
    const [unchanged] = await jobs(subject)
    // The F4 regression guard: the enqueue path is enqueue-if-absent, so a polled page cannot slide
    // its own rewrite out of reach and sit on "being rewritten" with nothing running.
    expect(unchanged!.run_after.getTime()).toBe(initial!.run_after.getTime())
    expect(unchanged!.id).toBe(initial!.id)
    expect(await jobs(subject)).toHaveLength(1)
  })

  it('neither defers nor duplicates a job a worker has already claimed', async () => {
    const subject = await page()
    now = new Date()
    await queue().enqueue(request(subject))
    const [claimed] = await jobs(subject)
    await setJobStatus(claimed!.id, 'running')

    advance(120_000)
    const state = await queue().enqueue(request(subject))
    expect(state.status).toBe('running')

    const after = await jobs(subject)
    expect(after).toHaveLength(1)
    // A running job is still ACTIVE, so it coalesces like any other: the page reports it and the
    // row is not touched. Nothing may move a start out from under the worker holding the lease.
    expect(after[0]!.run_after.getTime()).toBe(claimed!.run_after.getTime())
  })

  it('keeps a legacy failed action visible to its reader and allows one explicit refresh', async () => {
    const subject = await page()
    const read = request(subject, { fingerprint: null })
    await queue().enqueue(read)
    const [job] = await jobs(subject)
    await adminPool.query(`UPDATE public.prepared_job SET metrics_json = metrics_json - 'object_wiki_page_revision'
      WHERE id = $1::uuid`, [job!.id])
    await setJobStatus(job!.id, 'permanent_error', REJECTION)
    for (const result of await Promise.all([queue().enqueue(read), queue().enqueue(read)])) {
      expect(result).toMatchObject({ status: 'failed', last_error_reason: expect.stringContaining(REJECTION.code) })
    }
    expect(await jobs(subject)).toHaveLength(1)
    expect((await queue().enqueue({ ...read, origin: 'manual' })).status).toBe('queued')
    expect(await queue().enqueue(read)).toMatchObject({
      status: 'queued', last_error_reason: expect.stringContaining(REJECTION.code),
    })
    expect(await jobs(subject)).toHaveLength(2)
  })

  it('does not pin a null-fingerprint failure to a different source revision or reader', async () => {
    for (const change of ['source', 'user']) {
      const subject = await page()
      const read = request(subject, { fingerprint: null })
      await queue().enqueue(read)
      const [job] = await jobs(subject)
      await setJobStatus(job!.id, 'permanent_error', REJECTION)
      expect((await queue().enqueue(read)).status).toBe('failed')
      if (change === 'source') {
        await adminPool.query('UPDATE public.object_ref SET source_hash = $1 WHERE id = $2::uuid',
          ['ab'.repeat(32), subject.objectRefId])
      }
      const next = change === 'user' ? { ...read, userId: randomUUID() } : read
      expect((await queue().enqueue(next)).status).toBe('queued')
      expect(await jobs(subject)).toHaveLength(2)
    }
  })

  it('re-enqueues the same page and fingerprint after a permanent failure without an identity conflict', async () => {
    const subject = await page()
    now = new Date()
    const fingerprint = 'ab'.repeat(32)
    await queue().enqueue(request(subject, { fingerprint }))
    const [job] = await jobs(subject)
    // Three attempts later this is where a rejected generation ends up. Before the source hash
    // moved into the idempotency key, the ledger refused the next `ensure` for this page with
    // PREPARED_WORK_IDEMPOTENCY_CONFLICT -- and because the read path enqueues, every subsequent
    // read of the page threw, with the raw error reaching the model prompt and the UI.
    await setJobStatus(job!.id, 'permanent_error', REJECTION)

    advance(11 * 60_000)
    await expect(queue().enqueue(request(subject, { fingerprint }))).resolves.toMatchObject({ status: 'failed' })
    expect(await jobs(subject)).toHaveLength(1)
    await expect(
      queue().peek({ tenantId: ids.tenantA, objectRefId: subject.objectRefId, language: 'en' })
    ).resolves.toMatchObject({ status: 'failed' })

    // A CHANGED page is different work and does get a new job -- the fingerprint is in the key, so
    // the settled failure blocks a pointless retry of the same input and nothing else.
    advance(1_000)
    const changed = await queue().enqueue(request(subject, { fingerprint: 'cd'.repeat(32) }))
    expect(changed.status).toBe('queued')
    expect(await jobs(subject)).toHaveLength(2)
  })

  it('reports a waiting job, a settled failure and a finished job as the page sees them', async () => {
    now = new Date()

    const waiting = await page()
    await queue().enqueue(request(waiting))
    const [pending] = await jobs(waiting)
    await expect(
      queue().peek({ tenantId: ids.tenantA, objectRefId: waiting.objectRefId, language: 'en' })
    ).resolves.toEqual({
      status: 'queued',
      queued_at: pending!.created_at.toISOString(),
      started_at: null,
      last_error_at: null,
      last_error_reason: null,
    })

    const failed = await page()
    await queue().enqueue(request(failed))
    const [rejected] = await jobs(failed)
    await setJobStatus(rejected!.id, 'permanent_error', REJECTION)
    // A page whose rewrite failed must never look like a page nobody has tried to rewrite, so this
    // one is found by the second lookup, over a status the active index cannot serve.
    await expect(
      queue().peek({ tenantId: ids.tenantA, objectRefId: failed.objectRefId, language: 'en' })
    ).resolves.toMatchObject({
      status: 'failed',
      queued_at: rejected!.created_at.toISOString(),
      started_at: null,
      last_error_reason: `${REJECTION.code}: ${REJECTION.message}`,
    })

    const finished = await page()
    await queue().enqueue(request(finished))
    const [done] = await jobs(finished)
    await setJobStatus(done!.id, 'completed')
    // Completed is not a state the page shows: the wiki itself is the outcome.
    await expect(
      queue().peek({ tenantId: ids.tenantA, objectRefId: finished.objectRefId, language: 'en' })
    ).resolves.toEqual(OBJECT_WIKI_REGENERATION_IDLE)
  })

  it('stops reporting a failure once a later job for the same page completes (0889)', async () => {
    // The measured defect: job d723dcfd completed at 13:41:37Z for the Nora DE page, yet the page
    // kept rendering the EARLIER failed job because `peek()` only ever looked at the newest
    // `permanent_error` row, never at whether something newer had settled the page instead.
    now = new Date()
    const subject = await page()

    await queue().enqueue(request(subject, { fingerprint: 'ab'.repeat(32) }))
    const [firstJob] = await jobs(subject)
    await setJobStatus(firstJob!.id, 'permanent_error', REJECTION)
    await expect(
      queue().peek({ tenantId: ids.tenantA, objectRefId: subject.objectRefId, language: 'en' })
    ).resolves.toMatchObject({ status: 'failed' })

    // A different fingerprint so this is a genuinely new row (created_at strictly later), not the
    // settled failure `enqueue` would otherwise coalesce onto.
    advance(60_000)
    await queue().enqueue(request(subject, { fingerprint: 'cd'.repeat(32) }))
    const [, secondJob] = await jobs(subject)
    await setJobStatus(secondJob!.id, 'completed')

    // The failure is history now: a later job for the same page finished, so the page must go back
    // to idle rather than keep showing the superseded error.
    await expect(
      queue().peek({ tenantId: ids.tenantA, objectRefId: subject.objectRefId, language: 'en' })
    ).resolves.toEqual(OBJECT_WIKI_REGENERATION_IDLE)
  })

  it('keeps reporting a failure that is newer than the last completed job', async () => {
    now = new Date()
    const subject = await page()

    await queue().enqueue(request(subject, { fingerprint: 'ab'.repeat(32) }))
    const [firstJob] = await jobs(subject)
    await setJobStatus(firstJob!.id, 'completed')
    await expect(
      queue().peek({ tenantId: ids.tenantA, objectRefId: subject.objectRefId, language: 'en' })
    ).resolves.toEqual(OBJECT_WIKI_REGENERATION_IDLE)

    advance(60_000)
    await queue().enqueue(request(subject, { fingerprint: 'cd'.repeat(32) }))
    const [, secondJob] = await jobs(subject)
    await setJobStatus(secondJob!.id, 'permanent_error', REJECTION)

    // The newest settled row is the failure, so it must still surface -- a completed job does not
    // permanently silence a later, genuine failure.
    await expect(
      queue().peek({ tenantId: ids.tenantA, objectRefId: subject.objectRefId, language: 'en' })
    ).resolves.toMatchObject({
      status: 'failed',
      queued_at: secondJob!.created_at.toISOString(),
      last_error_reason: `${REJECTION.code}: ${REJECTION.message}`,
    })
  })

  it('runs the row it enqueued through the real claim and the real runner to a completed fence', async () => {
    // Against a database: the queue's INSERT, the ledger's claim, the runner's
    // acceptance and the ledger's completion fence are one path here, with only the provider call
    // replaced. Before the fix the runner refused this row -- its own row -- before any of that.
    const subject = await page()
    now = new Date()
    const fingerprint = 'a'.repeat(64)
    await queue().enqueue(request(subject, { fingerprint }))
    const [stored] = await jobs(subject)
    expect(stored).toMatchObject({ status: 'pending' })

    const ledger = new PreparedWorkLedgerService(db)
    const claim = await ledger.claim({
      tenantId: ids.tenantA,
      preparedJobId: stored!.id,
      workerId: 'seam-worker',
      leaseSeconds: 120,
    })
    expect(claim).toMatchObject({ claimed: true, reason: 'claimed' })

    const regenerate = vi.fn(
      async () =>
        ({
          generation: {
            state: 'current',
            in_progress: false,
            reason: null,
            generated_at: now.toISOString(),
            fingerprint,
            prompt_version: 'object-wiki.v1',
            renderer_version: 'object-wiki-renderer.v1',
            model: { provider: 'anthropic', name: 'claude-sonnet' },
            llm_items_accepted: 1,
            llm_items_dropped: {},
            deterministic_items: 0,
            regeneration: OBJECT_WIKI_REGENERATION_IDLE,
          },
        }) as unknown as ObjectWikiPage
    )
    const result = await new ObjectWikiRegenerationRunner({
      db,
      ledger,
      wiki: { regenerate },
      queue: queue(),
      clock: () => now,
    }).executeClaimed({
      tenantId: ids.tenantA,
      preparedJobId: stored!.id,
      workerId: 'seam-worker',
      leaseGeneration: claim.envelope!.leaseGeneration,
    })

    expect(result).toMatchObject({ preparedJobId: stored!.id, completed: true })
    expect(regenerate).toHaveBeenCalledTimes(1)
    expect(regenerate).toHaveBeenCalledWith(
      expect.objectContaining({ objectId: subject.objectId, language: 'en' }),
      { assessmentRevision: stored!.id, assessmentGeneration: claim.envelope!.leaseGeneration }
    )
    // The fence held: `object_ref.source_hash` still equals the row's `source_hash`, so the ledger
    // completed it, and the page reports nothing pending.
    expect((await jobs(subject))[0]).toMatchObject({ id: stored!.id, status: 'completed' })
    await expect(
      queue().peek({ tenantId: ids.tenantA, objectRefId: subject.objectRefId, language: 'en' })
    ).resolves.toEqual(OBJECT_WIKI_REGENERATION_IDLE)
  })

  it('can answer the page lookup from idx_prepared_job_object instead of scanning the ledger', async () => {
    const subject = await page()
    now = new Date()
    await queue().enqueue(request(subject))

    // The predicate of `latest()`, planned in isolation. The first form of that query filtered on
    // `metrics_json` and was a Parallel Seq Scan of 1,149,235 rows -- 0.9-1.75 s on a path that runs
    // on every stale page read. A rehearsal table holds too few rows for the planner to prefer an
    // index on cost, so the proof is that one EXISTS for this shape at all: with the sequential
    // path priced out, the plan has to name the index rather than fall back to a penalised scan.
    const client = await adminPool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL enable_seqscan = off')
      const explained = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id::text, status, created_at, updated_at, run_after, error_json
         FROM public.prepared_job
         WHERE tenant_id = $1::uuid
           AND object_ref_id = $2::uuid
           AND lane = $3
           AND source_job_id = $4
           AND status IN ('pending', 'retry_scheduled', 'running')
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [
          ids.tenantA,
          subject.objectRefId,
          OBJECT_WIKI_REGENERATION_LANE,
          `${subject.objectRefId}:en`,
        ]
      )
      const plan = explained.rows.map((row) => row['QUERY PLAN']).join('\n')
      expect(plan).toContain('idx_prepared_job_object')
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })
})
