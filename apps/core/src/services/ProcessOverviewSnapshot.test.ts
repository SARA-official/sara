import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProcessOverviewItem, ProcessOverviewOptions } from '../processes/processTypes'
import { ProcessOverviewService, readQueuePendingAge, resolveProcessOverviewQueueNames, type ProcessOverviewSnapshotData } from './ProcessOverviewService'
import { ProcessOverviewSnapshotService } from './ProcessOverviewSnapshot'

const options: ProcessOverviewOptions = { tenantId: null, isPlatformAdmin: true, includeLegacy: false, includeTestTenants: false }
const generatedAt = '2026-10-23T17:00:00.000Z'
function item(id: string, tenant: string | null, name: string | null, status: ProcessOverviewItem['status'], hidden = false): ProcessOverviewItem {
  return { process_id: id, family: hidden ? 'legacy.sync' : tenant ? 'knowledge.job' : 'runtime.worker',
    label: id, scope: tenant ? 'tenant' : 'platform', tenant_id: tenant, tenant_name: name,
    account_id: null, account_label: null, provider: null, status,
    classification: hidden ? 'legacy' : 'required', source_statuses: { runtime: status }, counts: {},
    last_activity_at: generatedAt, oldest_pending_at: null, stale_reason: null,
    last_error_class: null, last_error_message_safe: null,
    owner: { layer: 'runtime', service: 'fixture', queues: [], dbLedgers: [] },
    visibility: { hiddenByDefault: hidden, apiSurfaces: [], uiSurfaces: [] },
    detail_links: {}, recovery: { lane_id: null, dry_run_available: false, dry_run_actions: [],
      expired_lease_recovery: null, lease_table: null, lease_owner_field: null, lease_until_field: null, contract_notes: null }, future_actions: [] }
}
function snapshot(): ProcessOverviewSnapshotData {
  return { generated_at: generatedAt,
    source_freshness: { generated_at: generatedAt,
      db: { ok: true, latest_heartbeat_tick_at: generatedAt, runtime_instances: 1, latest_worker_seen_at: generatedAt, latest_core_seen_at: generatedAt },
      redis: { ok: true, queues_checked: 1 }, registry: { entries: 5 } },
    tenants: [{ tenant_id: 'a', tenant_name: 'Owner', status: 'active' },
      { tenant_id: 'b', tenant_name: 'Other', status: 'active' },
      { tenant_id: 'test', tenant_name: 'Fixture tenant', status: 'active' }],
    items: [item('worker', null, null, 'running'), item('owner-failed', 'a', 'Owner', 'failed'),
      item('other-blocked', 'b', 'Other', 'blocked'), item('fixture-failed', 'test', 'Fixture tenant', 'failed'),
      item('legacy', null, null, 'legacy', true)],
    source_warnings: [{ source: 'redis', message: 'Source warning retained.' }] }
}
function fixture(runtime: 'demo' | 'dev' = 'demo') {
  const stored = new Map<string, string>()
  const redis = { get: vi.fn(async (key: string) => stored.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => { stored.set(key, value); return 'OK' as const }) }
  const canonical = new ProcessOverviewService({} as never)
  const counters = vi.spyOn(canonical as any, 'executeRows').mockResolvedValue([])
  const builder = { buildSnapshot: vi.fn(async () => snapshot()),
    projectSavedSnapshot: vi.fn(canonical.projectSavedSnapshot.bind(canonical)) }
  const notifications = { syncPipelineFindings: vi.fn(async () => {}) }
  const service = new ProcessOverviewSnapshotService({ redis: redis as never, builder, notifications,
    runtimeEnvironment: () => runtime, now: () => Date.parse(generatedAt) + 1_000 })
  return { service, builder, redis, stored, canonical, notifications, counters }
}

describe('saved process overview', () => {
  it('updates stored counters before filtering without retaining vanished statuses or changing the snapshot time', async () => {
    const f = fixture()
    const saved = snapshot()
    saved.items.push(item('import.email:a:unknown', 'a', 'Owner', 'unknown'),
      { ...item('import.imap:one', 'a', 'Owner', 'healthy'), account_id: 'one', latest_email_at: null })
    f.builder.buildSnapshot.mockResolvedValue(saved)
    await f.service.refresh()
    const latest = '2026-10-23T17:01:00.000Z'
    f.counters.mockResolvedValue([
      { tenant_id: 'a', tenant_name: 'Owner', account_id: null, status: 'success', count: '10', last_activity_at: latest },
      { tenant_id: 'a', account_id: 'one', count: '3', last_activity_at: latest },
      { tenant_id: 'b', account_id: 'one', count: '99', last_activity_at: latest },
    ])
    const result = await f.service.getOverview({ ...options, tenantId: 'a' })
    expect(result?.generated_at).toBe(generatedAt)
    expect(result?.items.filter(row => row.process_id.startsWith('import.email:'))).toMatchObject([
      { process_id: 'import.email:a:success', counts: { total: 10, completed: 10 }, last_activity_at: latest },
    ])
    expect(result?.items.find(row => row.account_id === 'one')).toMatchObject({
      counts: { total: 3, email_messages: 3 }, latest_email_at: latest, last_activity_at: generatedAt,
    })
    expect(f.counters).toHaveBeenCalledTimes(1)
    expect(f.builder.buildSnapshot).toHaveBeenCalledTimes(1)
  })

  it('reports waiting queues without consumers and measures healthy queues for resolution', async () => {
    const f = fixture(), data = snapshot()
    const base = { read_ok: true, oldest_pending_at: generatedAt, oldest_pending_complete: true, failed_retention: '', expected_outcomes: null }
    data.queues = [
      { ...base, queue_name: 'queue.demo.blocked', consumer_count: 0, counts: { waiting: 3 } },
      { ...base, queue_name: 'queue.demo.consumed', consumer_count: 1, counts: { waiting: 3 } },
      { ...base, queue_name: 'queue.demo.empty', consumer_count: 0, counts: { waiting: 0 } },
    ]
    f.builder.buildSnapshot.mockResolvedValue(data)
    await f.service.refresh()
    expect(f.notifications.syncPipelineFindings).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'platform', environment: 'demo', measuredCodes: [],
      measuredKeys: ['queue-consumer:queue.demo.blocked', 'queue-consumer:queue.demo.consumed', 'queue-consumer:queue.demo.empty'],
      findings: [expect.objectContaining({ code: 'queue_consumer', key: 'queue-consumer:queue.demo.blocked' })],
    }))
    expect((await f.service.getOverview(options))?.queues?.map(q => q.no_consumer_pending)).toEqual([true, false, false])
  })

  it('retains each queue consumer/backlog/age measurement on saved reads without collecting again', async () => {
    const f = fixture(), complete = snapshot()
    complete.queues = [{ queue_name: 'queue.demo.fixture', read_ok: true, consumer_count: 0,
      counts: { waiting: 4, delayed: 1, prioritized: 2 }, oldest_pending_at: generatedAt,
      oldest_pending_complete: true }]
    f.builder.buildSnapshot.mockResolvedValue(complete)
    await f.service.refresh()
    f.builder.buildSnapshot.mockClear()
    expect((await f.service.getOverview(options))?.queues).toEqual([expect.objectContaining({ ...complete.queues![0], no_consumer_pending: true })])
    expect(f.builder.buildSnapshot).not.toHaveBeenCalled()
  })
  it('stores the complete canonical collection and isolates runtime keys', async () => {
    const f = fixture(), complete = snapshot()
    complete.items.push(...Array.from({ length: 1_500 }, (_, n) => item(`source-${n}`, 'a', 'Owner', 'healthy')))
    f.builder.buildSnapshot.mockResolvedValue(complete)
    await f.service.refresh()
    expect(f.builder.buildSnapshot).toHaveBeenCalledTimes(1)
    expect(f.redis.set).toHaveBeenCalledWith('sara:demo:process-overview:snapshot:v1', expect.any(String))
    const saved = JSON.parse([...f.stored.values()][0])
    expect(saved.snapshot.items).toHaveLength(1_505)
    expect(saved.snapshot.tenants).toEqual(complete.tenants)
    const dev = new ProcessOverviewSnapshotService({ redis: f.redis as never, builder: f.builder, runtimeEnvironment: () => 'dev' })
    expect(await dev.getOverview(options)).toBeNull()
    expect(f.builder.buildSnapshot).toHaveBeenCalledTimes(1)
  })

  it('uses the canonical tenant, test-tenant, legacy and value filters, scoped summary and findings', async () => {
    const f = fixture()
    await f.service.refresh()
    f.builder.buildSnapshot.mockClear()
    const all = await f.service.getOverview(options)
    expect(all?.items.map(row => row.process_id)).toEqual(['owner-failed', 'other-blocked', 'worker'])
    expect(all?.summary).toMatchObject({ total: 3, failed_count: 1, blocked_count: 1, running_count: 1 })
    expect(all?.warnings.some(w => w.message.includes('other-blocked'))).toBe(true)
    const scoped = await f.service.getOverview({ ...options, tenantId: 'a', family: 'knowledge.job', classification: 'required', status: 'failed' })
    expect(scoped?.items.map(row => row.process_id)).toEqual(['owner-failed'])
    expect(scoped?.summary).toMatchObject({ total: 1, failed_count: 1, blocked_count: 0 })
    expect(scoped?.warnings).toEqual([{ source: 'redis', message: 'Source warning retained.' }])
    expect((await f.service.getOverview({ ...options, includeLegacy: true, includeTestTenants: true }))?.items).toHaveLength(5)
    // Explicit tenant selection includes that tenant even when its name matches the test pattern.
    expect((await f.service.getOverview({ ...options, tenantId: 'test', family: 'knowledge.job' }))?.items.map(i => i.process_id)).toEqual(['fixture-failed'])
    expect(f.builder.buildSnapshot).not.toHaveBeenCalled()
  })

  it('denies non-platform callers before reading cross-tenant saved data', async () => {
    const f = fixture()
    await expect(f.service.getOverview({ ...options, isPlatformAdmin: false, tenantId: 'a' })).rejects.toThrow('Platform admin required')
    expect(f.redis.get).not.toHaveBeenCalled()
    expect(f.builder.buildSnapshot).not.toHaveBeenCalled()
  })

  it('does no collection for missing, malformed, wrong-runtime or unavailable saved data', async () => {
    const f = fixture()
    expect(await f.service.getOverview(options)).toBeNull()
    for (const raw of ['{broken', '{}', JSON.stringify({ version: 1, runtime_environment: 'dev', snapshot: snapshot() })]) {
      f.redis.get.mockResolvedValueOnce(raw)
      expect(await f.service.getOverview(options)).toBeNull()
    }
    f.redis.get.mockRejectedValueOnce(new Error('Redis unavailable'))
    expect(await f.service.getOverview(options)).toBeNull()
    expect(f.builder.buildSnapshot).not.toHaveBeenCalled()
    expect(f.builder.projectSavedSnapshot).not.toHaveBeenCalled()
  })

  it('keeps the prior complete snapshot if collection fails and labels its original stale timestamp', async () => {
    const f = fixture()
    await f.service.refresh()
    f.builder.buildSnapshot.mockRejectedValueOnce(new Error('Collection failed'))
    await expect(f.service.refresh()).rejects.toThrow('Collection failed')
    expect(f.redis.set).toHaveBeenCalledTimes(1)
    const stale = new ProcessOverviewSnapshotService({ redis: f.redis as never, builder: f.builder,
      runtimeEnvironment: () => 'demo', now: () => Date.parse(generatedAt) + 300_001 })
    const result = await stale.getOverview(options)
    expect(result?.generated_at).toBe(generatedAt)
    expect(result?.source_freshness.generated_at).toBe(generatedAt)
    expect(result?.warnings).toContainEqual(expect.objectContaining({ source: 'process-overview.snapshot', message: expect.stringContaining('older than five minutes') }))
  })

  it('collects every tenant and legacy item through the existing collector for background refresh', async () => {
    const canonical = new ProcessOverviewService({} as never)
    const collect = vi.spyOn(canonical as any, 'getOverviewWithTenantContext').mockResolvedValue(snapshot())
    await canonical.buildSnapshot()
    expect(collect).toHaveBeenCalledWith({ tenantId: null, isPlatformAdmin: true, includeLegacy: true, includeTestTenants: true })
  })
})

describe('queue age collection', () => {
  it('includes actual worker queues while excluding every non-Demo queue from Demo reads', () => {
    expect(resolveProcessOverviewQueueNames('demo',
      ['queue.demo.heartbeat.tick.v2', 'queue.learner', 'queue.production.ai_employee.run'],
      ['queue.demo.workplanner.model', 'queue.demo.heartbeat.tick.v2', 'queue.dev.ai_employee.run']))
      .toEqual(['queue.demo.heartbeat.tick.v2', 'queue.demo.workplanner.model'])
    expect(resolveProcessOverviewQueueNames('dev', ['queue.learner'], ['queue.dev.workplanner.model']))
      .toEqual(['queue.dev.workplanner.model', 'queue.learner'])
  })

  function queueFixture(ids: string[][], timestamps: Record<string, string | null>) {
    const multi = { lrange: vi.fn(), zrange: vi.fn(), exec: vi.fn(async () => ids.map(values => [null, values])) }
    multi.lrange.mockReturnValue(multi); multi.zrange.mockReturnValue(multi)
    const batches: string[][] = []
    const client = { multi: vi.fn(() => multi), pipeline: vi.fn(() => {
      const keys: string[] = []; batches.push(keys)
      const pipeline = { hget: vi.fn((key: string, field: string) => { expect(field).toBe('timestamp'); keys.push(key); return pipeline }),
        exec: vi.fn(async () => keys.map(key => [null, timestamps[key] ?? null])) }
      return pipeline
    }) }
    return { queue: { client: Promise.resolve(client), toKey: (id: string) => id } as never, multi, batches }
  }

  it('reads all pending states and finds an oldest job outside the former three-job sample', async () => {
    const f = queueFixture([['new', 'newer', 'newest', 'old'], ['paused'], ['delayed'], ['priority'], ['child']],
      { new: '4000', newer: '5000', newest: '6000', old: '1000', paused: '3000', delayed: '2500', priority: '2000', child: '3500' })
    expect(await readQueuePendingAge(f.queue)).toEqual({ oldest_pending_at: '1970-01-01T00:00:01.000Z', oldest_pending_complete: true })
    expect(f.multi.lrange).toHaveBeenCalledWith('wait', 0, -1)
    expect(f.multi.lrange).toHaveBeenCalledWith('paused', 0, -1)
    expect(f.multi.zrange).toHaveBeenCalledWith('delayed', 0, -1)
    expect(f.multi.zrange).toHaveBeenCalledWith('prioritized', 0, -1)
    expect(f.multi.zrange).toHaveBeenCalledWith('waiting-children', 0, -1)
  })

  it('does not claim a complete oldest timestamp when a captured job disappeared', async () => {
    const f = queueFixture([['gone', 'remaining'], [], [], []], { remaining: '2000' })
    expect(await readQueuePendingAge(f.queue)).toEqual({ oldest_pending_at: '1970-01-01T00:00:02.000Z', oldest_pending_complete: false })
  })

  it('bounds timestamp pipelines without truncating a large queue', async () => {
    const ids = Array.from({ length: 205 }, (_, n) => String(n + 1))
    const f = queueFixture([ids, [], [], []], Object.fromEntries(ids.map(id => [id, '1000'])))
    expect((await readQueuePendingAge(f.queue)).oldest_pending_complete).toBe(true)
    expect(f.batches.map(batch => batch.length)).toEqual([100, 100, 5])
  })
})


describe('45-second collector snapshot cache', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
  it('coalesces concurrent collections, preserves the original timestamp and expires after 45 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(generatedAt)
    const service = new ProcessOverviewService({} as never)
    let resolve!: (value: ProcessOverviewSnapshotData) => void
    const collect = vi.spyOn(service as any, 'getOverviewWithTenantContext')
      .mockImplementationOnce(() => new Promise<ProcessOverviewSnapshotData>(r => { resolve = r }))
      .mockResolvedValue(snapshot())
    const first = service.buildSnapshot(), second = service.buildSnapshot()
    expect(collect).toHaveBeenCalledTimes(1)
    resolve(snapshot()); await Promise.all([first, second])
    vi.setSystemTime(Date.parse(generatedAt) + 44_999)
    expect((await service.buildSnapshot()).generated_at).toBe(generatedAt)
    expect(collect).toHaveBeenCalledTimes(1)
    vi.setSystemTime(Date.parse(generatedAt) + 45_000)
    await service.buildSnapshot(); expect(collect).toHaveBeenCalledTimes(2)
  })
  it('expires a stuck in-flight collection instead of holding all future refreshes forever', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(generatedAt)
    const service = new ProcessOverviewService({} as never)
    let resolve!: (value: ProcessOverviewSnapshotData) => void
    const collect = vi.spyOn(service as any, 'getOverviewWithTenantContext')
      .mockImplementationOnce(() => new Promise<ProcessOverviewSnapshotData>(r => { resolve = r }))
      .mockResolvedValue(snapshot())
    const old = service.buildSnapshot()
    vi.setSystemTime(Date.parse(generatedAt) + 45_000)
    await service.buildSnapshot(); expect(collect).toHaveBeenCalledTimes(2)
    resolve(snapshot()); await old
    await service.buildSnapshot(); expect(collect).toHaveBeenCalledTimes(2)
  })
  it('isolates tenant and privilege scopes while sharing collection across display filters', async () => {
    const service = new ProcessOverviewService({} as never)
    const collect = vi.spyOn(service as any, 'getOverviewWithTenantContext').mockResolvedValue(snapshot())
    await service.getOverview({ ...options, tenantId: 'a' })
    const filtered = await service.getOverview({ ...options, tenantId: 'a', status: 'failed' })
    expect(filtered.items.map(row => row.process_id)).toEqual(['owner-failed'])
    expect(collect).toHaveBeenCalledTimes(1)
    await service.getOverview({ ...options, tenantId: 'b' })
    await service.getOverview({ ...options, tenantId: 'a', isPlatformAdmin: false })
    await service.getOverview({ ...options, tenantId: 'a', includeTestTenants: true })
    await service.buildSnapshot()
    expect(collect).toHaveBeenCalledTimes(5)
  })
  it('does not retain failed collection or caller mutations', async () => {
    const service = new ProcessOverviewService({} as never)
    const collect = vi.spyOn(service as any, 'getOverviewWithTenantContext')
      .mockRejectedValueOnce(new Error('Collection failed')).mockResolvedValue(snapshot())
    await expect(service.buildSnapshot()).rejects.toThrow('Collection failed')
    const first = await service.buildSnapshot(); first.items.splice(0); first.source_warnings.splice(0)
    const second = await service.buildSnapshot()
    expect(second.items).toHaveLength(5); expect(second.source_warnings).toHaveLength(1)
    expect(collect).toHaveBeenCalledTimes(2)
  })
  it('compiles the pipeline filter with a native UUID parameter rather than a text-cast column', async () => {
    const service = new ProcessOverviewService({} as never)
    vi.spyOn(service as any, 'tableExists').mockResolvedValue(true)
    let query: any
    vi.spyOn(service as any, 'executeRows').mockImplementation(async q => { query = q; return [] })
    await (service as any).readPipelineRuns('00000000-0000-4000-8000-000000000001', [])
    const { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } = await import('kysely')
    const db = new Kysely({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
      createIntrospector: d => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() } })
    try {
      const compiled = query.compile(db)
      expect(compiled.sql).toContain('p.tenant_id = $1::uuid')
      expect(compiled.sql).not.toContain('p.tenant_id::text =')
    } finally { await db.destroy() }
  })
})
