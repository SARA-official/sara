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
import { EmailGateLane } from './emailGateLane'
import type { LaneModuleOptions } from './types'
import * as gateLease from '../lease'
import { emailGateProductionService } from '../../services/EmailGateProductionService'

describe('Gate transport follows the successful lease', () => {
  afterEach(() => vi.restoreAllMocks())

  it('dispatches past retained terminal jobs, deduplicates the same lease, and admits the next lease', async () => {
    const { lane, options } = captureLane()
    const item = {
      id: 'message', message_id: 'message', tenant_id: 'tenant', lane: 'email.gate' as const,
    }
    // Enough of the existing claim transaction to exercise the actual claim -> dispatch handoff.
    const query: any = {}
    for (const method of ['select', 'where', 'forUpdate', 'set', 'returning']) {
      query[method] = () => query
    }
    query.executeTakeFirst = async () => ({ id: item.id, user_id: 'owner' })
    const db: any = { selectFrom: () => query, updateTable: () => query }
    db.transaction = () => ({ execute: (run: any) => run(db) })
    options.db = db
    vi.spyOn(emailGateProductionService, 'hasRetryableLaneEJudgment').mockResolvedValue(true)
    const firstLease = new Date('2026-10-22T06:10:00Z')
    const secondLease = new Date('2026-10-22T06:20:00Z')
    const claim = vi.spyOn(gateLease, 'claimGateLease')
      .mockResolvedValueOnce({ claimed: true, lease_until: firstLease })
      .mockResolvedValueOnce({ claimed: true, lease_until: secondLease })
    const jobs = new Map<string, unknown>([['email.gate-message', { success: true }]])
    const add = vi.fn(async (_name, data, opts) => {
      if (!jobs.has(opts.jobId)) jobs.set(opts.jobId, data)
      return jobs.get(opts.jobId)
    })
    options.queue = { add } as any

    expect((await lane.claim(item, options)).claimed).toBe(true)
    expect((await lane.dispatch([item], options)).dispatched).toBe(1)
    await lane.dispatch([item], options)
    expect(jobs.size).toBe(2)
    expect(add.mock.calls[0][2].jobId).toBe(add.mock.calls[1][2].jobId)
    expect(add.mock.calls[0][1].lease_until).toBe(firstLease.toISOString())

    expect((await lane.claim(item, options)).claimed).toBe(true)
    await lane.dispatch([item], options)
    expect(jobs.size).toBe(3)
    expect(add.mock.calls[2][2].jobId).not.toBe(add.mock.calls[0][2].jobId)
    // Transport changes do not change the stable durable E retry identity.
    expect(claim.mock.calls.every((args) => args[3] === 'email_gate_lane_e_retry.v1')).toBe(true)
  })

  it('refuses dispatch without a successful lease stamp', async () => {
    const { lane, options } = captureLane()
    const add = vi.fn()
    options.queue = { add } as any
    const result = await lane.dispatch([{
      id: 'message', message_id: 'message', tenant_id: 'tenant', lane: 'email.gate',
    } as any], options)
    expect(result.dispatched).toBe(0)
    expect(result.errors).toHaveLength(1)
    expect(add).not.toHaveBeenCalled()
  })
})

/**
 * Captures the SQL the lane actually compiles. DummyDriver returns no rows, so these tests assert
 * the discovery query itself — which is where the starvation lived.
 */
function captureLane(): {
  lane: EmailGateLane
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
    lane: new EmailGateLane(),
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

describe('email gate discovery ordering', () => {
  // Discovery returns early unless the Heartbeat tenant rollout gate admits someone, so the gate
  // has to be open for the query to be compiled at all.
  const previousAllowAll = process.env.HEARTBEAT_ALLOW_ALL_TENANTS

  beforeEach(() => {
    process.env.HEARTBEAT_ALLOW_ALL_TENANTS = 'true'
  })

  afterEach(() => {
    if (previousAllowAll === undefined) delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    else process.env.HEARTBEAT_ALLOW_ALL_TENANTS = previousAllowAll
  })

  /**
   * The defect this file exists for: discovery is bounded by `limit(batch_size + 10)`, and
   * `gate_processed_at IS NULL` means the message has never been through the gate. Postgres sorts
   * NULL last under a plain ASC, so once a mailbox held more already-processed messages than the
   * batch size, brand-new mail sat behind all of them and was never discovered.
   */
  it('orders never-processed messages first so new mail cannot starve behind processed rows', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const sql = queries[0].query.sql.toLowerCase()
    expect(sql).toContain('order by')
    expect(sql).toMatch(/order by\s+"gate_processed_at"\s+asc\s+nulls\s+first/)
  })

  it('pre-checks the pipeline ledger and skips the email_message scan when nothing can be retried', async () => {
    const { lane, options, queries } = captureLane()
    expect(await lane.discoverLaneERetries(options)).toEqual({ items: [], has_more: false })
    // DummyDriver returns no candidates, so only the pre-check runs and never touches email_message.
    expect(queries).toHaveLength(1)
    const sql = queries[0].query.sql
    expect(sql).toContain('FROM pipeline_run candidate_run')
    expect(sql).toContain("candidate_run.status IN ('running', 'error')")
    expect(sql).not.toContain('"email_message"')
    expect(queries[0].query.parameters).toContain('email_gate_lane_e_retry.v1')
  })

  it('admits only unfinished legacy runs and carries durable due/permanent retry fences before the discovery limit', async () => {
    const { lane, options, queries } = captureLane()
    await lane.buildDiscoveryQuery(options, true, undefined, [
      { tenant_id: 'tenant-a', email_id: 'message-a' },
    ])?.execute()
    const query = queries[0].query
    expect(query.sql).toContain("unfinished_e.status IN ('running', 'error')")
    expect(query.sql).toContain('unfinished_e.tenant_id = "email_message"."tenant_id"')
    expect(query.sql).toContain('unfinished_e.object_id = "email_message"."id"')
    expect(query.sql).toContain('"email_message"."gate_next_retry_at" <= now()')
    expect(query.sql).toContain("retry_run.status IN ('success', 'permanent_error')")
    expect(query.sql.indexOf('retry_run.status')).toBeLessThan(query.sql.lastIndexOf(' limit '))
    expect(query.parameters).toContain('email_gate_lane_e_retry.v1')
    // The pre-check candidates restrict the scan up front instead of the per-row IN subselect.
    expect(query.sql).toContain('"id" in')
    expect(query.sql).not.toContain('FROM pipeline_run candidate_run')
    expect(query.parameters).toEqual(expect.arrayContaining(['tenant-a', 'message-a']))
  })

  it('keeps the original candidate subselect when no pre-check candidates are supplied', async () => {
    const { lane, options, queries } = captureLane()
    await lane.buildDiscoveryQuery(options, true)?.execute()
    expect(queries[0].query.sql).toContain('FROM pipeline_run candidate_run')
  })

  it('keeps normal discovery free of historical retry and recovery scans', async () => {
    const { lane, options, queries } = captureLane()
    await lane.discover(options)
    expect(queries).toHaveLength(2)
    expect(queries[0].query.sql).not.toContain('unfinished_e')
    expect(queries[0].query.sql).not.toContain('sem_retry')
    expect(queries[0].query.sql).not.toContain('completed_gate')
    options.email_message_scope = { tenant_id: 'tenant', message_id: 'arrival' }
    expect(await lane.discoverLaneERetries(options)).toEqual({ items: [], has_more: false })
    await lane.recover(options)
    expect(queries).toHaveLength(2)
  })

  it('keeps newest-first as the tiebreaker among equally-processed messages', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const sql = queries[0].query.sql.toLowerCase()
    const processedAt = sql.indexOf('"gate_processed_at"')
    const receivedAt = sql.indexOf('"received_at" desc')
    expect(processedAt).toBeGreaterThan(-1)
    expect(receivedAt).toBeGreaterThan(processedAt)
  })

  it('still bounds the batch, so the ordering is what decides who is reached', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    // batch_size 5 + the lane's fixed headroom of 10.
    expect(queries[0].query.sql.toLowerCase()).toContain('limit')
    expect(queries[0].query.parameters).toContain(15)
  })
})

/**
 * Processing lookback — the filter has to be *in* the discovery query.
 *
 * Row-level behaviour (old excluded, recent kept, junk = unlimited) is proven against a real
 * database in `src/tests/heartbeat/email-gate-processing-lookback.integration.spec.ts`. What is
 * asserted here is the part that database cannot show: that the window is applied in SQL, before
 * the batch limit. Discovering first and filtering in TypeScript would look identical row-for-row
 * while quietly re-introducing the starvation the ordering above exists to prevent — old mail would
 * still consume the bounded batch.
 */
describe('email gate discovery processing lookback', () => {
  const previousAllowAll = process.env.HEARTBEAT_ALLOW_ALL_TENANTS

  beforeEach(() => {
    process.env.HEARTBEAT_ALLOW_ALL_TENANTS = 'true'
  })

  afterEach(() => {
    if (previousAllowAll === undefined) delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    else process.env.HEARTBEAT_ALLOW_ALL_TENANTS = previousAllowAll
  })

  it('filters the window inside the discovery query, ahead of the batch limit', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const sql = queries[0].query.sql.toLowerCase()
    expect(sql).toContain('not exists')
    expect(sql).toContain('"user_settings"')
    expect(sql.indexOf('"user_settings"')).toBeLessThan(sql.lastIndexOf(' limit '))
  })

  it('reads the window from the tenant and user who own the message', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const sql = queries[0].query.sql.toLowerCase()
    expect(sql).toContain('"gate_lookback"."tenant_id" = "email_message"."tenant_id"')
    expect(sql).toContain('"gate_lookback"."user_id" = "email_message"."user_id"')
    expect(queries[0].query.parameters).toContain('email_gate_lane_a')
  })

  it('only honours a whole-day window of at least one day', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const sql = queries[0].query.sql
    // Digits-only, no leading zero: `0` and any junk stay unlimited, matching normalizeSettings.
    expect(sql).toContain(`(gate_lookback.value ->> 'processing_lookback_days') ~ '^[1-9][0-9]*$'`)
  })

  it('compares the message age against the stored window in days', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const sql = queries[0].query.sql
    expect(sql).toContain('email_message.received_at < now() -')
    expect(sql).toContain(`interval '1 day'`)
  })
})

/**
 * Semantic-failure requeue.
 *
 * Lane B stamps its `unavailable` failure rows with the *current* config hash, and both re-walk
 * idempotency layers (gate lease claim, gate pipeline_run) key on that hash — so an outage-era
 * failure was permanently invisible to the continuous re-walk. The independent recovery job must therefore
 * compile a bounded requeue-candidate query for rows whose LATEST semantic row is a failure
 * status. DummyDriver returns no rows, so what is asserted here is the query itself: the failure
 * vocabulary, the latest-row predicate, the bound, the drain ordering, and that an empty
 * candidate set stops the sweep before it touches anything (no update statements, no health
 * probe).
 */
describe('email gate semantic-failure requeue', () => {
  const previousAllowAll = process.env.HEARTBEAT_ALLOW_ALL_TENANTS

  beforeEach(() => {
    process.env.HEARTBEAT_ALLOW_ALL_TENANTS = 'true'
  })

  afterEach(() => {
    if (previousAllowAll === undefined) delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    else process.env.HEARTBEAT_ALLOW_ALL_TENANTS = previousAllowAll
  })

  it('compiles a requeue-candidate query for settled rows whose latest semantic row failed', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)
    await lane.recover(options)

    expect(queries.length).toBeGreaterThan(2)
    const sql = queries[2].query.sql.toLowerCase()
    const parameters = queries[2].query.parameters

    // Only settled rows: pending/error rows are already re-walkable via the normal claim.
    expect(sql).toContain('"gate_state" =')
    expect(parameters).toContain('done')

    // The failure vocabulary comes from Lane B, not a local literal.
    expect(sql).toContain('email_semantic')
    expect(parameters).toContain('unavailable')
    expect(parameters).toContain('pending_retry')

    // Only the LATEST semantic row per message decides — an old failure superseded by a
    // completed run must not requeue anything.
    expect(sql).toContain('max(sem_latest.processed_at)')
  })

  it('bounds the requeue batch and drains oldest-walked first', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)
    await lane.recover(options)

    const sql = queries[2].query.sql.toLowerCase()
    // batch_size 5, WITHOUT the discovery query's +10 headroom.
    expect(sql).toContain('limit')
    expect(queries[2].query.parameters).toContain(5)
    // A row that just failed again gets a fresh gate_processed_at and rotates to the back.
    expect(sql).toMatch(/order by\s+"gate_processed_at"\s+asc\s+nulls\s+first/)
  })

  it('keeps the requeue behind the same processing-lookback window as discovery', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)
    await lane.recover(options)

    const sql = queries[2].query.sql.toLowerCase()
    expect(sql).toContain('not exists')
    expect(sql).toContain('"user_settings"')
  })

  it('touches nothing when there are no requeue candidates', async () => {
    const { lane, options, queries } = captureLane()

    await lane.recover(options)

    // Recovery alone compiles the two candidate SELECTs and writes nothing when empty.
    expect(queries).toHaveLength(2)
    for (const query of queries) {
      expect(query.query.sql.toLowerCase().startsWith('select')).toBe(true)
    }
  })
})

/**
 * Measured live 2026-08-17: 8,567 rows sit in `gate_state='processing'` with
 * leases that expired between 2026-03-22 and 2026-04-09, all with `gate_attempts = 1`. They are
 * unreachable by every existing path — discovery excludes `processing`, the live
 * `heartbeat_claim_gate_lease` has no expired-lease branch, and the item-37 sweep only looks at
 * `gate_state='done'`. A lease without a recovery fence, the same defect class as the feed lane
 * (item 38) and the enrich lane's discovery/claim mismatch.
 *
 * These assert the fence, not the one-time repair: the repair clears today's rows, the fence is
 * what stops the trap re-arming.
 */
describe('email gate abandoned-lease requeue', () => {
  const previousAllowAll = process.env.HEARTBEAT_ALLOW_ALL_TENANTS

  beforeEach(() => {
    process.env.HEARTBEAT_ALLOW_ALL_TENANTS = 'true'
  })

  afterEach(() => {
    if (previousAllowAll === undefined) delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    else process.env.HEARTBEAT_ALLOW_ALL_TENANTS = previousAllowAll
  })

  it('compiles a recovery query that looks for processing rows, which discovery itself refuses', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)
    await lane.recover(options)

    expect(queries.length).toBeGreaterThan(3)
    const sql = queries[3].query.sql.toLowerCase()
    expect(sql).toContain('"gate_state" =')
    expect(queries[3].query.parameters).toContain('processing')
    // The discovery query (queries[0]) must still EXCLUDE processing — the sweep is the only
    // path that may look at it.
    expect(queries[0].query.sql.toLowerCase()).toContain('"gate_state" !=')
  })

  it('only reclaims leases stale by several lease-lengths, so a live worker is never raced', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)
    await lane.recover(options)

    // lease_duration_seconds is 120 and the multiplier is 3, so the cutoff must be at least
    // 360s in the past — never `now`. A cutoff at now would race a worker mid-write.
    const cutoff = queries[3].query.parameters.find((p) => p instanceof Date) as Date | undefined
    expect(cutoff).toBeInstanceOf(Date)
    expect(Date.now() - (cutoff as Date).getTime()).toBeGreaterThanOrEqual(360 * 1000)
  })

  it('bounds the sweep and drains oldest-first', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)
    await lane.recover(options)

    const sql = queries[3].query.sql.toLowerCase()
    expect(sql).toContain('limit')
    // batch_size 5, WITHOUT discovery's +10 headroom.
    expect(queries[3].query.parameters).toContain(5)
    expect(sql).toMatch(/order by\s+"gate_processed_at"\s+asc\s+nulls\s+first/)
  })

  it('keeps the sweep behind the same processing-lookback window as discovery', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)
    await lane.recover(options)

    const sql = queries[3].query.sql.toLowerCase()
    expect(sql).toContain('not exists')
    expect(sql).toContain('"user_settings"')
  })
})

/**
 * The recency bound on the abandoned-lease sweep.
 *
 * The sweep shipped unbounded and immediately began draining an 8,567-row historical cohort
 * unattended, performing a data release that was reserved as an operator step. These pin the two
 * properties that keep the fence and the release separate.
 */
describe('email gate abandoned-lease recovery window', () => {
  const previousAllowAll = process.env.HEARTBEAT_ALLOW_ALL_TENANTS

  beforeEach(() => {
    process.env.HEARTBEAT_ALLOW_ALL_TENANTS = 'true'
  })

  afterEach(() => {
    if (previousAllowAll === undefined) delete process.env.HEARTBEAT_ALLOW_ALL_TENANTS
    else process.env.HEARTBEAT_ALLOW_ALL_TENANTS = previousAllowAll
  })

  it('bounds the sweep by the configured window, inside the SQL', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)
    await lane.recover(options)

    const sql = queries[3].query.sql
    expect(sql).toContain("'abandoned_lease_recovery_days'")
    expect(sql.toLowerCase()).toContain('gate_lease_until >=')
  })

  it('emits the recovery-window check as one boolean predicate', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)
    await lane.recover(options)

    const sql = queries[3].query.sql
    expect(sql).not.toMatch(
      /gate_lease_until\s*>=\s*coalesce\([\s\S]*?'-infinity'::timestamptz\s*\)\s*=\s*\$\d+/i
    )
  })

  /**
   * The load-bearing one. A tenant with no settings row must get the DEFAULT window, not "no
   * bound" — the safe value has to be what you get when nothing is configured. Defaulting only
   * in normalizeSettings would leave the SQL unbounded for exactly the tenants nobody configured,
   * which is the incident that happened.
   */
  it('applies the default window in SQL, so an unconfigured tenant is bounded too', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)
    await lane.recover(options)

    const sql = queries[3].query.sql
    expect(sql.toLowerCase()).toContain('coalesce')
    // The default is bound as a parameter rather than inlined, and it must be the real default.
    expect(queries[3].query.parameters).toContain(60)
  })

  it('keeps 0 meaning unlimited, as the deliberate release lever', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)
    await lane.recover(options)

    const sql = queries[3].query.sql.toLowerCase()
    // NULLIF(days, 0) -> NULL -> the COALESCE floors the comparison at -infinity, admitting every
    // abandoned row. Without this, 0 would mean "reclaim nothing" and the lever would silently
    // invert.
    expect(sql).toContain('nullif')
    expect(sql).toContain("'-infinity'")
  })
})


describe('Immediate gate handoff', () => {
  it('refuses an immediate mail scope when the tenant rollout is disabled', async () => {
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'false')
    vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', '')
    const { lane, options, queries } = captureLane()
    options.email_message_scope = { tenant_id: 'blocked-tenant', message_id: 'arrival-mail' }
    expect((await lane.discover(options)).items).toEqual([])
    expect(queries).toHaveLength(0)
  })

  afterEach(() => vi.unstubAllEnvs())
  it('keeps canonical spam/history predicates and scopes the mail before limiting, without recovery sweeps', async () => {
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'true')
    const { lane, options, queries } = captureLane()
    options.email_message_scope = { tenant_id: 'arrival-tenant', message_id: 'arrival-mail' }
    await lane.discover(options)
    expect(queries).toHaveLength(1)
    expect(queries[0].query.parameters).toEqual(expect.arrayContaining(['arrival-tenant', 'arrival-mail', 'inbound', 'done']))
    expect(queries[0].query.sql).toContain('"spam_state" =')
    expect(queries[0].query.sql).toContain('prior_gate.status')
    expect(queries[0].query.sql).toContain('"tenant_id" =')
    expect(queries[0].query.sql).toContain('"id" =')
  })
})

describe('non-inbound mail terminal traces', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('closes non-inbound traces outside the lookback while keeping inbound discovery fenced', async () => {
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'true')
    const { lane, options, queries } = captureLane()
    const connection = await import('../../db/connection')
    const resolver = vi.spyOn(connection, 'resolveTenantConnection').mockReturnValue(options.db)
    try {
      await lane.discover(Object.assign(options, { email_repository_tenant_id: 'owner-tenant' }))
      expect(queries[0].query.sql).toContain('gate_lookback')
      const completion = queries.find(({ query }) => query.sql.includes('non_inbound_candidates'))
      expect(completion).toBeDefined()
      expect(completion!.query.sql).not.toContain('gate_lookback')
    } finally {
      resolver.mockRestore()
    }
  })

  it('excludes received mail from the bounded skip update and keeps tenant admission before the limit', async () => {
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'false')
    vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', 'owner-tenant')
    const { lane, options, queries } = captureLane()
    await lane.discover(options)
    expect(queries).toHaveLength(2)
    const { sql, parameters } = queries[1].query
    expect(sql).toContain('"message_kind"')
    expect(sql).toMatch(/END != \$\d+/)
    expect(parameters).toContain('received')
    expect(parameters).toContain('owner-tenant')
    expect(sql.indexOf('"tenant_id" in')).toBeLessThan(sql.indexOf(' limit '))
    expect(sql).toContain('"deleted_at" is null')
    expect(sql).toContain('"gate_state" =')
    expect(parameters).toContain('pending')
    expect(sql).toContain('order by "received_at" asc, "id" asc limit')
    expect(parameters).toContain(options.batch_size)
    expect(sql).toContain('for update skip locked')
    expect(sql).toContain('"non_inbound_candidates"."tenant_id" = "email_message"."tenant_id"')
    expect(sql).toContain('"non_inbound_candidates"."id" = "email_message"."id"')
    expect(sql).toContain('"gate_state" =')
    expect(sql).toContain('"ai_processing_state" =')
    expect(sql).toContain('"feed_state" =')
    expect(parameters.filter((value) => value === 'skipped')).toHaveLength(3)
    expect(sql).toContain("'skipped_reason', 'non_inbound_message'")
    expect(sql).toContain("COALESCE(flags->'triage_step_status', '{}'::jsonb)")
  })
})

describe('pre-cutoff gate completion (25.1 S2)', () => {
  it('bounds the owner-only update and preserves processing and released mail', async () => {
    const { options, queries } = captureLane()
    const owner = '00000000-0000-4000-8000-000000000001'
    const connection = await import('../../db/connection')
    const repository = await import('../../db/repositories/emailMessage')
    const resolver = vi.spyOn(connection, 'resolveTenantConnection').mockReturnValue(options.db)
    try {
      await repository.closePreCutoffGateCandidates(
        { ...options, batch_size: 500, email_repository_tenant_id: owner },
        { now: new Date(), demoOwnerTenantId: owner, sourceCutoff: new Date('2026-09-29T08:20:00Z'),
          tenantGate: { allowAllTenants: false, tenantAllowlist: new Set([owner]), defaultDenied: false },
          emailCanaryScope: { mode: 'unrestricted' }, denied: false } as any,
      )
      const query = queries.find(({ query }) => query.sql.includes('pre_cutoff_candidates'))!.query
      expect(query.parameters).toContain(200)
      expect(query.sql).toContain('for update skip locked')
      expect(query.sql).not.toContain('gate_lookback')
      expect(query.sql).toContain('COALESCE(email_message.received_at, email_message.sent_at) <')
      expect(query.sql).toContain('email_index_release')
      expect(query.parameters.filter((p) => p === 'pending').length).toBeGreaterThanOrEqual(2)
      expect(query.sql).toContain("CASE WHEN ai_processing_state = 'pending'")
      expect(query.sql).toContain("CASE WHEN feed_state = 'pending'")
      expect(query.sql).toContain("'before_processing_cutoff'")
      expect(query.parameters).toContain('2026-09-29T08:20:00.000Z')
      const before = queries.length
      await repository.closePreCutoffGateCandidates(
        { ...options, email_repository_tenant_id: 'another-tenant' },
        { now: new Date(), demoOwnerTenantId: owner, sourceCutoff: new Date(),
          tenantGate: { allowAllTenants: true, tenantAllowlist: new Set(), defaultDenied: false },
          emailCanaryScope: { mode: 'unrestricted' }, denied: false } as any,
      )
      expect(queries).toHaveLength(before)
    } finally {
      resolver.mockRestore()
    }
  })
})
