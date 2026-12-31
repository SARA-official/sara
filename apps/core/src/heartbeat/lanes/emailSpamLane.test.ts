import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type Dialect,
  type LogEvent,
} from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import * as spamLease from '../lease'
import { EmailSpamLane } from './emailSpamLane'
import type { LaneModuleOptions } from './types'

/**
 * Captures the SQL the lane actually compiles. DummyDriver returns no rows, so these tests assert
 * the queries themselves — which is where the missing fence lived. Same harness as the gate lane's
 * equivalent suite, deliberately, so the two fences stay comparable.
 */
function captureLane(): {
  lane: EmailSpamLane
  options: LaneModuleOptions
  queries: Array<Extract<LogEvent, { level: 'query' }>>
} {
  const queries: Array<Extract<LogEvent, { level: 'query' }>> = []
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  }
  const db = new Kysely<Database>({
    dialect,
    log(event) {
      if (event.level === 'query') queries.push(event)
    },
  })
  return {
    lane: new EmailSpamLane(),
    options: {
      db,
      queue: {} as never,
      worker_id: 'worker-1',
      batch_size: 5,
      lease_duration_seconds: 120,
    } as unknown as LaneModuleOptions,
    queries,
  }
}

/**
 * The defect this suite exists for.
 *
 * `heartbeat_claim_spam_lease` admits only `spam_state='pending'` or `'error'` with a due retry.
 * Nothing — no database function, no application path — writes `spam_state` back to `'pending'`.
 * So a row that reaches `'processing'` and loses its worker is unreachable forever. Measured
 * 2026-09-09 on an allowlisted tenant: 2,827 such rows, the oldest stale since 2026-03. That is
 * silent data loss, not a backlog.
 */
describe('email spam abandoned-lease requeue', () => {
  const previousAllowAll = process.env.HEARTBEAT_ALLOW_ALL_TENANTS

  beforeEach(() => {
    process.env.HEARTBEAT_ALLOW_ALL_TENANTS = 'true'
  })

  afterEach(() => {
    if (previousAllowAll === undefined) delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    else process.env.HEARTBEAT_ALLOW_ALL_TENANTS = previousAllowAll
  })

  it('compiles a second query that looks for processing rows, which discovery itself refuses', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    expect(queries.length).toBeGreaterThan(1)
    const sweep = queries[1].query
    expect(sweep.sql.toLowerCase()).toContain('"spam_state" =')
    expect(sweep.parameters).toContain('processing')

    // Discovery itself must still never look at 'processing'. The fence is the only path that may:
    // widening discovery instead would let the lane re-dispatch a row a live worker still holds.
    expect(queries[0].query.parameters).not.toContain('processing')
  })

  it('only reclaims leases stale by several lease-lengths, so a live worker is never raced', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)
    // Read the clock after the lane did: its cutoff is its own `now` minus 360s, and that `now` is
    // never later than this one. A clock read before the call was later only when both fell in
    // the same millisecond, so the old bound failed whenever discover crossed one.
    const after = Date.now()

    const cutoffs = queries[1].query.parameters.filter((p): p is Date => p instanceof Date)
    expect(cutoffs.length).toBeGreaterThan(0)
    // lease_duration_seconds is 120 and the multiplier is 3, so the cutoff is at least 360s back.
    const newest = Math.max(...cutoffs.map((d) => d.getTime()))
    expect(after - newest).toBeGreaterThanOrEqual(360_000)
  })

  it('bounds the sweep by the recovery window, inside the SQL', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const sql = queries[1].query.sql
    expect(sql).toContain("'abandoned_lease_recovery_days'")
    expect(sql.toLowerCase()).toContain('spam_lease_until >=')
  })

  /**
   * The load-bearing test, and the one that differs from the gate lane on purpose.
   *
   * The gate lane defaults this window to 60 days, which was safe there because its stuck cohort
   * was older than that. Measured on THIS lane 2026-09-09: of 2,827 orphaned rows (leases 27 to
   * 171 days stale), 2,823 are younger than 60 days. Shipping the gate's default here would release
   * 2,823 rows on the first tick after deploy — reproducing, in a different lane, exactly the
   * unattended data release that the gate's window was added to prevent.
   *
   * 7 releases 0 of the measured backlog and still recovers everything a fence is for.
   */
  it('defaults to 7 days, not the gate lane 60, and binds it as a parameter', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    expect(queries[1].query.parameters).toContain(7)
    expect(queries[1].query.parameters).not.toContain(60)
  })

  it('applies the default in SQL, so a tenant with no settings row is bounded too', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    // The safe value must be what you get when nothing is configured. Defaulting only in a
    // settings normaliser leaves the SQL unbounded for exactly the tenants nobody configured.
    expect(queries[1].query.sql.toLowerCase()).toContain('coalesce')
  })

  it('keeps 0 meaning unlimited, as the deliberate release lever', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const sql = queries[1].query.sql.toLowerCase()
    expect(sql).toContain('nullif')
    expect(sql).toContain("'-infinity'")
  })

  it('never lets a failing sweep cost the lane its normal dispatch', async () => {
    const { lane, options } = captureLane()
    const realDb = options.db
    let calls = 0
    // Fail only the sweep's query, leaving normal discovery intact. Transport is faked; the lane's
    // own logic is the real thing.
    const failingDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === 'selectFrom') {
          return (...args: unknown[]) => {
            calls += 1
            if (calls > 1) throw new Error('sweep exploded')
            return (
              target as never as Record<string, (...a: unknown[]) => unknown>
            ).selectFrom.apply(target, args)
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })

    const result = await lane.discover({ ...options, db: failingDb } as LaneModuleOptions)

    expect(calls).toBeGreaterThan(1)
    expect(result).toBeDefined()
    expect(Array.isArray(result.items)).toBe(true)
  })
})


describe('Immediate spam handoff', () => {
  it('refuses an immediate mail scope when the tenant rollout is disabled', async () => {
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'false')
    vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', '')
    const { lane, options, queries } = captureLane()
    options.email_message_scope = { tenant_id: 'blocked-tenant', message_id: 'arrival-mail' }
    expect((await lane.discover(options)).items).toEqual([])
    expect(queries).toHaveLength(0)
  })

  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

  it('scopes canonical discovery to the exact tenant/mail and does not sweep history', async () => {
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'true')
    const { lane, options, queries } = captureLane()
    options.email_message_scope = { tenant_id: 'arrival-tenant', message_id: 'arrival-mail' }
    await lane.discover(options)
    expect(queries).toHaveLength(1)
    expect(queries[0].query.parameters).toEqual(expect.arrayContaining(['arrival-tenant', 'arrival-mail', 'active', 'pending']))
    expect(queries[0].query.sql).toContain('"tenant_id" =')
    expect(queries[0].query.sql).toContain('"id" =')
  })

  it('shares a claim generation with the tick, passes retained jobs and admits a later lease', async () => {
    const { lane, options } = captureLane()
    const first = new Date('2026-10-22T10:00:00Z')
    const next = new Date('2026-10-22T10:05:00Z')
    vi.spyOn(spamLease, 'claimSpamLease')
      .mockResolvedValueOnce({ claimed: true, lease_until: first })
      .mockResolvedValueOnce({ claimed: true, lease_until: next })
    const item = { id: 'mail', message_id: 'mail', tenant_id: 'tenant', lane: 'email.spam_scan' as const }
    const jobs = new Map<string, unknown>([['email.spam_scan-mail', 'retained']])
    const add = vi.fn(async (_name, data, opts) => {
      if (!jobs.has(opts.jobId)) jobs.set(opts.jobId, data)
    })
    options.queue = { add } as any
    expect((await lane.claim(item, options)).claimed).toBe(true)
    await lane.dispatch([item], options)
    await lane.dispatch([item], options)
    expect(jobs.size).toBe(2)
    expect(add.mock.calls[0][1].lease_until).toBe(first.toISOString())
    expect((await lane.claim(item, options)).claimed).toBe(true)
    await lane.dispatch([item], options)
    expect(jobs.size).toBe(3)
  })
})
