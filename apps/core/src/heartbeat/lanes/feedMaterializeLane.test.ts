import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { DEMO_ASSET_PROCESSING_TENANT_ID } from '../../config/env-loader'
import * as feedLease from '../lease'
import { resolveHeartbeatEmailCanarySnapshot } from '../rollout'
import { FeedMaterializeLane } from './feedMaterializeLane'
import type { LaneModuleOptions } from './types'

const runtime = vi.hoisted(() => ({ value: 'dev' as 'dev' | 'demo' }))
vi.mock('../../config/runtimeEnvironment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config/runtimeEnvironment')>()),
  getCapturedRuntimeEnvironmentIfPresent: () => runtime.value,
}))

// Compile the real SELECT/UPDATE statements without a database or queue connection.
function captureLane(responses: Array<object[] | Error> = []) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  vi.spyOn(driver, 'acquireConnection').mockResolvedValue({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      const response = responses[queries.length - 1] ?? []
      if (response instanceof Error) throw response
      return { rows: response }
    },
    async *streamQuery() {},
  } as never)
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const options = {
    db, queue: {} as never, worker_id: 'worker-1', batch_size: 5, lease_duration_seconds: 120,
  } satisfies LaneModuleOptions
  return { lane: new FeedMaterializeLane(), options, queries }
}

describe('feed abandoned-lease recovery (25.1 S1)', () => {
  beforeEach(() => {
    runtime.value = 'dev'
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'false')
    vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', DEMO_ASSET_PROCESSING_TENANT_ID)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-16T20:00:00Z'))
  })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers() })

  it('bounds recovery oldest-first and repeats every admission and stale-lease condition in UPDATE', async () => {
    runtime.value = 'demo'
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', DEMO_ASSET_PROCESSING_TENANT_ID)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', '2026-10-01T00:00:00Z')
    const { lane, options, queries } = captureLane([
      [], [{ tenant_id: DEMO_ASSET_PROCESSING_TENANT_ID, id: 'abandoned' }], [],
    ])
    await lane.discover(options)
    expect(queries).toHaveLength(3)
    const [normal, sweep, update] = queries
    expect(normal.parameters).not.toContain('processing')
    expect(normal.parameters).toContain('error')
    expect(normal.sql).toContain('"feed_next_retry_at" <=')
    expect(sweep.sql).toContain('order by "feed_lease_until" asc limit')
    expect(sweep.parameters.at(-1)).toBe(5)
    // Identical full predicate: the UPDATE rechecks concurrent claims, deletion, eligibility,
    // tenant rollout and source cutoff instead of trusting the earlier SELECT's IDs.
    const predicate = sweep.sql.split(' where ')[1].split(' order by ')[0]
    const normalize = (sql: string) => sql.replace(/\$\d+/g, '?')
    expect(normalize(update.sql)).toContain(normalize(predicate))
    for (const query of [sweep, update]) {
      expect(query.parameters).toEqual(expect.arrayContaining([
        DEMO_ASSET_PROCESSING_TENANT_ID, 'active', 'completed', 'processing',
        new Date('2026-10-01T00:00:00Z'), new Date('2026-11-16T19:54:00Z'),
      ]))
      // Strict < excludes NULL, exact threshold and fresh leases; there is no lower bound
      // on lease age, so the October backlog remains reachable.
      expect(query.sql).toContain('"feed_lease_until" <')
      expect(query.sql).not.toContain('"feed_lease_until" >=')
      expect(query.sql).not.toContain('"feed_lease_until" is null')
      expect(query.sql).toContain('"deleted_at" is null')
      expect(query.sql).toContain('superseded_by_message_id')
    }
    expect(update.sql).toContain('set "feed_state" =')
    expect(update.sql).not.toContain('"feed_attempts" =')
    expect(update.sql).not.toContain('"feed_next_retry_at" =')
    expect(update.parameters).toContain('pending')
    expect(update.parameters).toContain('abandoned')
  })

  it('does no discovery or recovery when rollout denies the tenant', async () => {
    vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', '')
    const { lane, options, queries } = captureLane()
    expect(await lane.discover(options)).toEqual({ items: [], has_more: false })
    expect(queries).toHaveLength(0)
  })

  it.each(['active', 'killed'] as const)('keeps the immutable canary cohort fence during %s recovery', async (status) => {
    const { lane, options, queries } = captureLane([
      [], [{ tenant_id: DEMO_ASSET_PROCESSING_TENANT_ID, id: 'cohort-mail' }], [],
    ])
    await lane.discover({ ...options, email_canary_snapshot: {
      ...resolveHeartbeatEmailCanarySnapshot(null),
      status, targetTenantId: DEMO_ASSET_PROCESSING_TENANT_ID,
      stageCeiling: 'feed', messageIds: ['cohort-mail'], cohortSize: 1,
    } })
    for (const query of queries) {
      expect(query.sql).toContain('"tenant_id" !=')
      if (status === 'active') {
        expect(query.sql).toContain('"id" in')
        expect(query.parameters).toContain('cohort-mail')
      } else {
        // The candidate transport is synthetic; even a returned row cannot bypass this fence.
        if (!query.sql.startsWith('update')) expect(query.parameters).not.toContain('cohort-mail')
      }
    }
  })

  it('keeps an immediate mail handoff scoped and does not sweep history', async () => {
    const { lane, options, queries } = captureLane()
    await lane.discover({ ...options, email_message_scope: {
      tenant_id: DEMO_ASSET_PROCESSING_TENANT_ID, message_id: 'arrival',
    } })
    expect(queries).toHaveLength(1)
    expect(queries[0].parameters).toContain('arrival')
  })

  it.each([false, true])('preserves normal discovery if recovery fails (update=%s)', async (failUpdate) => {
    const normal = [{ tenant_id: DEMO_ASSET_PROCESSING_TENANT_ID, id: 'normal' }]
    const failure = new Error('recovery unavailable')
    const responses = failUpdate
      ? [normal, [{ tenant_id: DEMO_ASSET_PROCESSING_TENANT_ID, id: 'stale' }], failure]
      : [normal, failure]
    const { lane, options } = captureLane(responses)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await lane.discover(options)
    expect(result.items.map((item) => item.id)).toEqual(['normal'])
    expect(log).toHaveBeenCalledOnce()
  })

  it('uses the actual claimed expiry to pass retained jobs and deduplicate the same lease', async () => {
    const { lane, options } = captureLane()
    const first = new Date('2026-11-16T20:02:00Z')
    const next = new Date('2026-11-16T20:07:00Z')
    vi.spyOn(feedLease, 'claimFeedLease')
      .mockResolvedValueOnce({ claimed: true, lease_until: first })
      .mockResolvedValueOnce({ claimed: true, lease_until: next })
    const item = { id: 'mail', message_id: 'mail', tenant_id: DEMO_ASSET_PROCESSING_TENANT_ID,
      lane: 'feed.materialize' as const }
    const jobs = new Map<string, unknown>([['feed.materialize-mail', 'retained']])
    const add = vi.fn(async (_name, data, opts) => {
      if (!jobs.has(opts.jobId)) jobs.set(opts.jobId, data)
    })
    options.queue = { add } as never
    expect((await lane.claim(item, options)).claimed).toBe(true)
    expect((await lane.dispatch([item], options)).dispatched).toBe(1)
    await lane.dispatch([item], options)
    expect(jobs.size).toBe(2)
    expect(add.mock.calls[0][1].lease_until).toBe(first.toISOString())
    expect(add.mock.calls[0][2].jobId).toBe(`feed.materialize-mail-lease-${first.getTime()}`)
    await lane.claim(item, options)
    await lane.dispatch([item], options)
    expect(jobs.size).toBe(3)
    expect(add.mock.calls[2][1].lease_until).toBe(next.toISOString())
  })

  it('refuses dispatch without a claimed lease instead of fabricating a generation', async () => {
    const { lane, options } = captureLane()
    const add = vi.fn()
    options.queue = { add } as never
    const item = { id: 'mail', message_id: 'mail', tenant_id: 'tenant', lane: 'feed.materialize' as const }
    const result = await lane.dispatch([item], options)
    expect(result.dispatched).toBe(0)
    expect(result.errors[0].error).toContain('claimed lease expiry')
    expect(add).not.toHaveBeenCalled()
  })
})
