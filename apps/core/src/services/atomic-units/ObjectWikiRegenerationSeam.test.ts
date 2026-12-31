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
import { describe, expect, it, vi } from 'vitest'

import type { ObjectWikiPage } from '@sara/contracts'

import type { Database } from '../../config/database'
import { KyselyObjectWikiRegenerationQueue } from './KyselyObjectWikiRegenerationQueue'
import { ObjectWikiRegenerationRunner } from './ObjectWikiRegenerationRunner'
import {
  OBJECT_WIKI_REGENERATION_JOB_VERSION,
  OBJECT_WIKI_REGENERATION_LANE,
  OBJECT_WIKI_REGENERATION_SOURCE_JOB_TABLE,
  type ObjectWikiRegenerationRequest,
} from '../semantic-memory/wiki/ObjectWikiRegenerationQueue'

/**
 * The seam between the queue and the runner, tested as ONE path.
 *
 * Each side has its own unit test, and each of those tests builds the `prepared_job` row it
 * expects with its own fixture. That is how an internal task shipped: the queue wrote
 * `source_job_table = 'object_ref'`, the runner accepted only `'object_projection_head'`, both
 * suites were green, and every real job settled `permanent_error` on its first attempt with
 * `UNSUPPORTED_OBJECT_WIKI_REGENERATION_JOB`.
 *
 * Here the row is not a fixture. The real `KyselyObjectWikiRegenerationQueue.enqueue` runs against
 * a recording driver, the INSERT the real `PreparedWorkLedgerService.ensure` issues is captured
 * column by column, and THAT row -- lane, job version, source table, source id, payload, exactly
 * as the ledger would have stored it -- is what the real `ObjectWikiRegenerationRunner` is handed
 * as its claimed job. Whether Postgres stores it is the integration test's business; whether the
 * runner accepts what the queue writes is this file's.
 */

const T0 = Date.parse('2026-09-06T09:00:00.000Z')
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const OBJECT_REF_ID = '33333333-3333-4333-8333-333333333333'
const OBJECT_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const PREPARED_JOB_ID = '66666666-6666-4666-8666-666666666666'
const SUBJECT_SOURCE_HASH = 'c'.repeat(64)
const FINGERPRINT = 'a'.repeat(64)

const CLAIM = {
  tenantId: TENANT_ID,
  preparedJobId: PREPARED_JOB_ID,
  workerId: 'heartbeat-worker-1',
  leaseGeneration: 1,
}

function request(
  overrides: Partial<ObjectWikiRegenerationRequest> = {}
): ObjectWikiRegenerationRequest {
  return {
    tenantId: TENANT_ID,
    objectRefId: OBJECT_REF_ID,
    objectType: 'contact',
    objectId: OBJECT_ID,
    language: 'de',
    userId: USER_ID,
    fingerprint: FINGERPRINT,
    origin: 'read',
    ...overrides,
  }
}

/** The columns of one INSERT, keyed by name, with JSON parameters parsed the way Postgres would. */
type InsertedRow = Record<string, unknown>

/**
 * A Kysely whose driver answers the queue's reads and captures the ledger's INSERT. The INSERT is
 * decoded from its compiled form -- `insert into "prepared_job" ("a", "b", ...) values ($1, $2,
 * ...)` with one parameter per column -- so the row is what the ledger wrote, not what a test
 * thinks it wrote.
 */
function enqueueDb(): { db: Kysely<Database>; inserted: () => InsertedRow } {
  let captured: InsertedRow | null = null
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      const { sql } = compiled
      if (sql.startsWith('insert into "prepared_job"')) {
        const columns = /\(([^)]+)\) values/u
          .exec(sql)![1]!
          .split(',')
          .map((column) => column.trim().replace(/^"|"$/gu, ''))
        expect(columns).toHaveLength(compiled.parameters.length)
        captured = Object.fromEntries(
          columns.map((column, index) => {
            const value = compiled.parameters[index]
            const isJson = column.endsWith('_json') && typeof value === 'string'
            return [column, isJson ? JSON.parse(value) : value]
          })
        )
        return { rows: [captured as R] }
      }
      if (sql.includes('FROM public.object_ref')) {
        return { rows: [{ source_hash: SUBJECT_SOURCE_HASH } as R] }
      }
      if (sql.includes('FROM public.prepared_job') && captured) {
        return {
          rows: [
            {
              id: captured.id,
              status: 'pending',
              created_at: new Date(T0),
              updated_at: new Date(T0),
              run_after: new Date(T0),
              error_json: null,
            } as R,
          ],
        }
      }
      return { rows: [] }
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
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  }
  return {
    db: new Kysely<Database>({ dialect }),
    inserted: () => {
      if (!captured) throw new Error('the queue never reached the ledger INSERT')
      return captured
    },
  }
}

/** The runner's claimed-row read, answering the columns the ledger actually inserted. */
function claimedDb(row: InsertedRow) {
  const builder: Record<string, unknown> = {}
  builder.select = vi.fn(() => builder)
  builder.where = vi.fn(() => builder)
  builder.executeTakeFirstOrThrow = vi.fn(async () => ({
    lane: row.lane,
    job_version: row.job_version,
    source_job_table: row.source_job_table,
    source_job_id: row.source_job_id,
    metrics_json: row.metrics_json,
  }))
  return { selectFrom: vi.fn(() => builder) } as never
}

function currentPage(): ObjectWikiPage {
  return {
    generation: {
      state: 'current',
      in_progress: false,
      reason: null,
      generated_at: '2026-09-06T09:02:00.000Z',
      fingerprint: FINGERPRINT,
      prompt_version: 'object-wiki.v1',
      renderer_version: 'object-wiki-renderer.v1',
      model: { provider: 'anthropic', name: 'claude-sonnet' },
      llm_items_accepted: 12,
      llm_items_dropped: {},
      deterministic_items: 3,
      regeneration: {
        status: 'none',
        units_newer_than_page: 0,
        queued_at: null,
        started_at: null,
        last_error_at: null,
        last_error_reason: null,
      },
    },
  } as unknown as ObjectWikiPage
}

function ledger() {
  return {
    complete: vi.fn().mockResolvedValue(true),
    fail: vi.fn().mockResolvedValue('failed'),
    extendLease: vi.fn().mockResolvedValue(new Date(T0 + 900_000)),
  }
}

async function enqueuedRow(overrides: Partial<ObjectWikiRegenerationRequest> = {}) {
  const { db, inserted } = enqueueDb()
  const state = await new KyselyObjectWikiRegenerationQueue(db, () => new Date(T0)).enqueue(
    request(overrides)
  )
  await db.destroy()
  expect(state.status).toBe('queued')
  return inserted()
}

describe('object wiki regeneration: what the queue enqueues, the runner runs', () => {
  it('runs the row the real enqueue path writes, through to a completed ledger fence', async () => {
    const row = await enqueuedRow()
    // The columns the runner's acceptance reads, as the ledger stored them. Asserted by name so a
    // regression reads as "the queue now writes X" rather than as an opaque rejection below.
    expect(row).toMatchObject({
      lane: OBJECT_WIKI_REGENERATION_LANE,
      job_version: OBJECT_WIKI_REGENERATION_JOB_VERSION,
      source_job_table: OBJECT_WIKI_REGENERATION_SOURCE_JOB_TABLE,
      source_job_id: `${OBJECT_REF_ID}:de`,
      object_ref_id: OBJECT_REF_ID,
      source_hash: SUBJECT_SOURCE_HASH,
    })

    const led = ledger()
    const wiki = { regenerate: vi.fn().mockResolvedValue(currentPage()) }
    const runner = new ObjectWikiRegenerationRunner({
      db: claimedDb(row),
      ledger: led,
      wiki,
      queue: { enqueue: vi.fn(), peek: vi.fn() },
      clock: () => new Date(T0),
    })

    const result = await runner.executeClaimed(CLAIM)

    // The job the queue wrote is the job the runner ran: accepted, generated for the subject the
    // payload carries, and completed under the fence. Before this seam existed, the first line
    // below threw UNSUPPORTED_OBJECT_WIKI_REGENERATION_JOB on every real job.
    expect(result).toMatchObject({ preparedJobId: PREPARED_JOB_ID, completed: true })
    expect(wiki.regenerate).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      userId: USER_ID,
      objectType: 'contact',
      objectId: OBJECT_ID,
      language: 'de',
    })
    expect(led.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        ...CLAIM,
        metrics: expect.objectContaining({ outcome: 'regenerated', origin: 'read' }),
      })
    )
    expect(led.fail).not.toHaveBeenCalled()
  })

  it('runs an item-action job too, which carries no fingerprint and a fresh identity', async () => {
    // The other producer shape: `fingerprint: null` puts a random UUID in the idempotency key and
    // `requested_fingerprint: null` in the payload. The runner must accept it and must not ask for
    // a follow-up on the strength of a fingerprint that was never recorded.
    const row = await enqueuedRow({ fingerprint: null, origin: 'item_action' })
    const led = ledger()
    const queue = { enqueue: vi.fn(), peek: vi.fn() }
    const runner = new ObjectWikiRegenerationRunner({
      db: claimedDb(row),
      ledger: led,
      wiki: { regenerate: vi.fn().mockResolvedValue(currentPage()) },
      queue,
      clock: () => new Date(T0),
    })

    const result = await runner.executeClaimed(CLAIM)

    expect(result.completed).toBe(true)
    expect(result.metrics).toMatchObject({
      origin: 'item_action',
      requested_fingerprint: null,
      followup_requested: false,
    })
    expect(queue.enqueue).not.toHaveBeenCalled()
  })

  it('still refuses the same row once its source table names something foreign', async () => {
    // The negative half, on the real row rather than a fixture: only the column under test
    // changes, everything else is what the queue wrote, and the reason is the one the classifier
    // settles permanently on the first attempt.
    const row = await enqueuedRow()
    const led = ledger()
    const wiki = { regenerate: vi.fn() }
    const runner = new ObjectWikiRegenerationRunner({
      db: claimedDb({ ...row, source_job_table: 'object_projection_head' }),
      ledger: led,
      wiki,
      queue: { enqueue: vi.fn(), peek: vi.fn() },
      clock: () => new Date(T0),
    })

    await expect(runner.executeClaimed(CLAIM)).rejects.toThrow(
      'UNSUPPORTED_OBJECT_WIKI_REGENERATION_JOB'
    )
    expect(wiki.regenerate).not.toHaveBeenCalled()
    expect(led.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ message: 'UNSUPPORTED_OBJECT_WIKI_REGENERATION_JOB' }),
      })
    )
    expect(led.complete).not.toHaveBeenCalled()
  })
})
