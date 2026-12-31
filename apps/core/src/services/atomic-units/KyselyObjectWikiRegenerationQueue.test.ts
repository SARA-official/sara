import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type QueryResult,
} from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import {
  KyselyObjectWikiRegenerationQueue,
  objectWikiRegenerationLockIdentity,
  regenerationJobState,
  type ObjectWikiRegenerationJobRow,
} from './KyselyObjectWikiRegenerationQueue'
import {
  OBJECT_WIKI_REGENERATION_IDLE,
  type ObjectWikiRegenerationRequest,
} from '../semantic-memory/wiki/ObjectWikiRegenerationQueue'

/**
 * The two rules the queue owns that are not a single statement: the SHAPE of the enqueue decision
 * (a page that already has a job is answered without a lock and without a write; a page that does
 * not is decided inside one transaction holding the page's advisory lock), and what one
 * `prepared_job` row means on the page. Whether the lock actually blocks a second session is a
 * property of Postgres, not of this file -- the integration test proves that against a database.
 */

const T0 = Date.parse('2026-09-05T10:00:00.000Z')
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const OBJECT_REF_ID = '33333333-3333-4333-8333-333333333333'

function row(overrides: Partial<ObjectWikiRegenerationJobRow> = {}): ObjectWikiRegenerationJobRow {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    status: 'pending',
    created_at: new Date(T0),
    updated_at: new Date(T0),
    run_after: new Date(T0),
    error_json: null,
    ...overrides,
  }
}

function request(
  overrides: Partial<ObjectWikiRegenerationRequest> = {}
): ObjectWikiRegenerationRequest {
  return {
    tenantId: TENANT_ID,
    objectRefId: OBJECT_REF_ID,
    objectType: 'contact',
    objectId: '44444444-4444-4444-8444-444444444444',
    language: 'en',
    userId: '55555555-5555-4555-8555-555555555555',
    // The dangerous caller: no fingerprint, so the identity is a fresh UUID and the idempotency key
    // differs per call. Nothing but the lock keeps two of these from inserting two jobs.
    fingerprint: null,
    origin: 'read',
    ...overrides,
  }
}

interface Statement {
  readonly sql: string
  readonly parameters: readonly unknown[]
}

/**
 * A Kysely whose driver records every statement plus the transaction boundaries. `DummyDriver` is
 * not enough here: it reports no `begin`, and "inside one transaction" is exactly the claim.
 */
function recordingDb(rows: (sql: string) => readonly unknown[]): {
  db: Kysely<Database>
  log: Statement[]
} {
  const log: Statement[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      log.push({ sql: compiled.sql, parameters: compiled.parameters })
      return { rows: rows(compiled.sql) as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      throw new Error('not streamed')
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {
      log.push({ sql: 'begin', parameters: [] })
    },
    async commitTransaction() {
      log.push({ sql: 'commit', parameters: [] })
    },
    async rollbackTransaction() {
      log.push({ sql: 'rollback', parameters: [] })
    },
    async releaseConnection() {},
    async destroy() {},
  }
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  }
  return { db: new Kysely<Database>({ dialect }), log }
}

describe('object wiki regeneration enqueue shape', () => {
  it('answers a page that already has a job with one read: no transaction, no lock, no write', async () => {
    const { db, log } = recordingDb((sql) => (sql.includes('prepared_job') ? [row()] : []))
    const state = await new KyselyObjectWikiRegenerationQueue(db, () => new Date(T0)).enqueue(
      request()
    )

    expect(state).toMatchObject({ status: 'queued', queued_at: new Date(T0).toISOString() })
    // The whole point of F4: a read reports the pending job and never pushes its start out.
    expect(log.map((statement) => statement.sql)).toHaveLength(1)
    expect(log[0]!.sql).toContain('FROM public.prepared_job')
    expect(log.some((statement) => statement.sql.includes('pg_advisory_xact_lock'))).toBe(false)
    expect(log.some((statement) => statement.sql === 'begin')).toBe(false)
    await db.destroy()
  })

  it('decides to insert inside one transaction that already holds the page lock', async () => {
    // Every statement answers empty, so the run stops at the subject source hash. That is past the
    // part under test: the lock, and the re-read the lock exists to protect, have both happened.
    const { db, log } = recordingDb(() => [])
    await expect(
      new KyselyObjectWikiRegenerationQueue(db, () => new Date(T0)).enqueue(request())
    ).rejects.toThrow('OBJECT_WIKI_REGENERATION_SUBJECT_SOURCE_HASH_MISSING')

    const sql = log.map((statement) => statement.sql)
    const begin = sql.indexOf('begin')
    const lock = sql.findIndex((statement) => statement.includes('pg_advisory_xact_lock'))
    const reread = sql.findIndex(
      (statement, index) => index > lock && statement.includes('FROM public.prepared_job')
    )
    expect(begin).toBeGreaterThanOrEqual(0)
    expect(lock).toBeGreaterThan(begin)
    // The re-read has to be INSIDE the lock: it is what makes the loser of a race see the winner's
    // row instead of inserting a second 103-162 s provider generation for the same page.
    expect(reread).toBeGreaterThan(lock)
    expect(sql[lock]).toContain('hashtextextended')
    expect(log[lock]!.parameters).toEqual([
      objectWikiRegenerationLockIdentity(TENANT_ID, OBJECT_REF_ID, 'en'),
    ])
    await db.destroy()
  })

  it('scopes the lock to one page, so two pages never wait on each other', () => {
    expect(objectWikiRegenerationLockIdentity(TENANT_ID, OBJECT_REF_ID, 'en')).toBe(
      `sara:object-wiki-regeneration:${TENANT_ID}:${OBJECT_REF_ID}:en`
    )
    expect(objectWikiRegenerationLockIdentity(TENANT_ID, OBJECT_REF_ID, 'de')).not.toBe(
      objectWikiRegenerationLockIdentity(TENANT_ID, OBJECT_REF_ID, 'en')
    )
  })
})

describe('object wiki regeneration peek', () => {
  // `peek()` issues at most two `prepared_job` reads, in order: the ACTIVE-statuses lookup, then
  // (only when nothing is active) the SETTLED-statuses lookup. Each test below stubs those two
  // reads by call order -- this file's driver applies no WHERE/ORDER/LIMIT of its own and ignores
  // the requested status list, so it cannot tell "queried for permanent_error alone" apart from
  // "queried for permanent_error and completed"; the integration test proves that filtering, and
  // `latest()`'s `ORDER BY created_at DESC, id DESC LIMIT 1`, against a real database.
  //
  // Only the first case below -- "reports idle when the newest settled job completed after an
  // earlier failure (0889)" -- is a genuine regression test: verified against the pre-fix `peek()`
  // (which queried `['permanent_error']` alone), it returned `status: 'queued'` instead of the
  // correct `'none'`, because the pre-fix code still received this stub's completed row on its
  // second call (the stub does not look at what was asked for) and passed it straight into
  // `regenerationJobState`, which has no `completed` branch and fell through to the
  // pending/retry_scheduled default. The other two cases below ("reports the failure when it is
  // newer than the last completed job" and "reports idle when the page has never had a job") pass
  // unchanged against the pre-fix code too -- a bare failure row or no rows at all reads the same
  // way regardless of which status list was queried, so the old code and the new code agree on
  // both inputs. They stay as guards against a future regression in this method, not as evidence
  // that this PR's fix changed their outcome.
  function twoCallDb(secondCallRows: readonly unknown[]): Kysely<Database> {
    let call = 0
    const { db } = recordingDb(() => {
      call += 1
      return call === 1 ? [] : secondCallRows
    })
    return db
  }

  it('reports idle when the newest settled job completed after an earlier failure (0889)', async () => {
    const db = twoCallDb([
      row({
        id: '66666666-6666-4666-8666-666666666666',
        status: 'completed',
        created_at: new Date(T0 + 120_000),
        updated_at: new Date(T0 + 125_000),
      }),
    ])
    const state = await new KyselyObjectWikiRegenerationQueue(db, () => new Date(T0)).peek({
      tenantId: TENANT_ID,
      objectRefId: OBJECT_REF_ID,
      language: 'en',
    })
    // Idle, not the earlier failure: a completed job that supersedes a failure is history, not
    // state. This is the exact shape of issue 0889 (job d723dcfd, the Nora DE page).
    expect(state).toEqual({
      status: 'none',
      queued_at: null,
      started_at: null,
      last_error_at: null,
      last_error_reason: null,
    })
    await db.destroy()
  })

  it('reports the failure when it is newer than the last completed job', async () => {
    const db = twoCallDb([
      row({
        id: '77777777-7777-4777-8777-777777777777',
        status: 'permanent_error',
        created_at: new Date(T0 + 300_000),
        updated_at: new Date(T0 + 305_000),
        error_json: { code: 'MODEL_FAILED', message: 'the page writer returned no content' },
      }),
    ])
    const state = await new KyselyObjectWikiRegenerationQueue(db, () => new Date(T0)).peek({
      tenantId: TENANT_ID,
      objectRefId: OBJECT_REF_ID,
      language: 'en',
    })
    expect(state).toMatchObject({
      status: 'failed',
      last_error_at: new Date(T0 + 305_000).toISOString(),
      last_error_reason: 'MODEL_FAILED: the page writer returned no content',
    })
    await db.destroy()
  })

  it('reports idle when the page has never had a job', async () => {
    const db = twoCallDb([])
    const state = await new KyselyObjectWikiRegenerationQueue(db, () => new Date(T0)).peek({
      tenantId: TENANT_ID,
      objectRefId: OBJECT_REF_ID,
      language: 'en',
    })
    expect(state).toBe(OBJECT_WIKI_REGENERATION_IDLE)
    await db.destroy()
  })
})

describe('object wiki regeneration job state', () => {
  it('reports a waiting job as queued, with the time it was first enqueued', () => {
    expect(regenerationJobState(row())).toEqual({
      status: 'queued',
      queued_at: new Date(T0).toISOString(),
      started_at: null,
      last_error_at: null,
      last_error_reason: null,
    })
  })

  it('reports a claimed job as running, and the claim as its start', () => {
    const state = regenerationJobState(
      row({ status: 'running', updated_at: new Date(T0 + 61_000) })
    )
    expect(state.status).toBe('running')
    expect(state.started_at).toBe(new Date(T0 + 61_000).toISOString())
  })

  it('reports a terminal failure as failed, with its reason, so the page is never silently stale', () => {
    const state = regenerationJobState(
      row({
        status: 'permanent_error',
        updated_at: new Date(T0 + 300_000),
        error_json: { code: 'MODEL_FAILED', message: 'the page writer returned no content' },
      })
    )
    expect(state).toMatchObject({
      status: 'failed',
      last_error_at: new Date(T0 + 300_000).toISOString(),
      last_error_reason: 'MODEL_FAILED: the page writer returned no content',
    })
  })

  it('keeps the error visible on a scheduled retry: coming back is not the same as having worked', () => {
    const state = regenerationJobState(
      row({ status: 'retry_scheduled', error_json: { code: 'TIMEOUT' } })
    )
    expect(state.status).toBe('queued')
    expect(state.last_error_reason).toBe('TIMEOUT')
  })
})
