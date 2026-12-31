import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { env } from '../config/env'
import { dbStatementCounterPlugin, measureDbStatements } from '../config/db-statement-counter'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { withStepTimings } from '../ai-employees/canonical/runtime/stepTimings'

// Transport and canonical singleton identity are simulated; product SQL and actor scoping execute unchanged.
// No PostgreSQL listener or provider connection is opened by these unit fixtures.
const canonicalIdentity = vi.hoisted(() => ({ database: undefined as unknown }))
vi.mock('../config/database', () => ({ getDatabase: () => canonicalIdentity.database }))
const transport = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => void>() }))
vi.mock('pg', () => ({ Client: class {
  connection = { stream: { unref() {} } }
  on(event: string, handler: (...args: any[]) => void) { transport.handlers.set(event, handler); return this }
  async connect() {}
  async query() {}
  async end() {}
} }))
import { loadRuntimeConfigurationRevision, readChatInstructionRevision, RUNTIME_CONFIGURATION_CHANGED_CHANNEL,
  subscribeRuntimeConfigurationChanges } from './RuntimeConfigurationRevision'
import { ModelRuntimeCache } from './ModelRuntimeCache'

const tenant = '11111111-1111-4111-8111-111111111111'
const otherTenant = '22222222-2222-4222-8222-222222222222'
const databases: Kysely<any>[] = []
const originalTtl = env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS
function database() {
  const state = { revision: '1:0' as string | null, userRevision: '1:0' as string | null,
    failure: undefined as Error | undefined, queries: [] as CompiledQuery[],
    check: undefined as { scope_key: string; epoch: string; now_ms: string }[] | undefined }
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    state.queries.push(query)
    if (state.failure) throw state.failure
    if (query.sql.includes('runtime_configuration_revision_check')) return { rows: state.check ?? [] }
    return { rows: [{ revision: state.revision, user_revision: state.userRevision, next_boundary_at: null }] }
  } }) as never
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: value => new PostgresIntrospector(value), createQueryCompiler: () => new PostgresQueryCompiler(),
  }, plugins: [dbStatementCounterPlugin] })
  databases.push(db)
  canonicalIdentity.database = db
  return { db, state }
}
function request<T>(work: () => T, userId = 'actor-a', tenantId = tenant) {
  return runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, work)
}
function changed(scope: 'config' | 'user', tenantId: string | null = tenant) {
  transport.handlers.get('notification')!({ channel: RUNTIME_CONFIGURATION_CHANGED_CHANNEL,
    payload: JSON.stringify({ tenant_id: tenantId, scope }) })
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
beforeEach(async () => {
  // Let the mocked LISTEN acknowledgement settle before measuring warm-reader behavior.
  const { db } = database()
  await request(() => loadRuntimeConfigurationRevision(db, tenant))
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(transport.handlers.has('notification')).toBe(true)
})
afterEach(async () => {
  env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS = originalTtl
  await Promise.all(databases.splice(0).map(db => db.destroy()))
})

describe('commit epochs across authenticated request boundaries', () => {
  it('passes each committed change on to a running turn until it ends', () => {
    const seen: (string | null)[] = []
    const stop = subscribeRuntimeConfigurationChanges(tenantId => { seen.push(tenantId) })
    changed('user')
    changed('config', null)
    transport.handlers.get('notification')!({ channel: RUNTIME_CONFIGURATION_CHANGED_CHANNEL, payload: 'unreadable' })
    stop()
    changed('user')
    expect(seen).toEqual([tenant, null, null])
  })

  it('shares a physical cold read and has zero configuration SQL in the next equivalent request', async () => {
    const { db, state } = database()
    const first = await request(() => Promise.all(['model', 'chat_constants', 'capability_graph'].map(scope =>
      loadRuntimeConfigurationRevision(db, tenant, scope as 'model'))))
    expect(new Set(first).size).toBe(1)
    const warm = await measureDbStatements(() => request(() => loadRuntimeConfigurationRevision(db, tenant)))
    expect(warm.value).toBe(first[0])
    expect(warm.snapshot.total).toBe(0)
    expect(state.queries).toHaveLength(1)
  })

  it('keeps private DATA separate and invalidates it on its own committed source change', async () => {
    const { db, state } = database()
    await request(async () => {
      const config = await loadRuntimeConfigurationRevision(db, tenant)
      const data = await loadRuntimeConfigurationRevision(db, tenant, 'chat_user_context')
      state.userRevision = '1:1'; changed('user')
      expect(await loadRuntimeConfigurationRevision(db, tenant, 'chat_user_context')).not.toBe(data)
      expect(await loadRuntimeConfigurationRevision(db, tenant)).toBe(config)
    })
    expect(state.queries).toHaveLength(3)
  })

  it('observes configuration changes within the same request instead of pinning an old stamp', async () => {
    const { db, state } = database()
    await request(async () => {
      const first = await loadRuntimeConfigurationRevision(db, tenant)
      state.revision = '1:1'; changed('config')
      expect(await loadRuntimeConfigurationRevision(db, tenant)).not.toBe(first)
    })
    expect(state.queries).toHaveLength(2)
  })

  it('requires a fresh authoritative read after an unavailable DATA source and allows recovery', async () => {
    const { db, state } = database()
    await request(async () => {
      const first = await loadRuntimeConfigurationRevision(db, tenant, 'chat_user_context')
      state.userRevision = null; changed('user')
      await expect(loadRuntimeConfigurationRevision(db, tenant, 'chat_user_context'))
        .rejects.toThrow('RUNTIME_CONFIGURATION_REVISION_UNAVAILABLE')
      state.userRevision = '1:2'
      expect(await loadRuntimeConfigurationRevision(db, tenant, 'chat_user_context')).not.toBe(first)
    })
  })

  it('separates actors, database authorities and tenants and rejects a mismatched tenant before SQL', async () => {
    const first = database(), second = database()
    await request(async () => {
      await loadRuntimeConfigurationRevision(first.db, tenant)
      await request(() => loadRuntimeConfigurationRevision(first.db, tenant), 'actor-b')
      await loadRuntimeConfigurationRevision(second.db, tenant)
      const before = first.state.queries.length
      await expect(loadRuntimeConfigurationRevision(first.db, otherTenant)).rejects.toThrow('POLICY_TENANT_MISMATCH')
      expect(first.state.queries).toHaveLength(before)
      await request(() => loadRuntimeConfigurationRevision(first.db, otherTenant), 'actor-a', otherTenant)
    })
    expect(first.state.queries).toHaveLength(3)
    expect(second.state.queries).toHaveLength(1)
  })

  it('does not borrow canonical listener hints for an alternate database with the same tenant', async () => {
    const canonical = database(), alternate = database()
    canonicalIdentity.database = canonical.db
    await request(async () => {
      await loadRuntimeConfigurationRevision(canonical.db, tenant)
      const before = await loadRuntimeConfigurationRevision(alternate.db, tenant)
      alternate.state.revision = '1:9' // No notification arrives from this other database.
      expect(await loadRuntimeConfigurationRevision(alternate.db, tenant)).not.toBe(before)
      expect(alternate.state.queries).toHaveLength(2)
      await loadRuntimeConfigurationRevision(canonical.db, tenant)
      expect(canonical.state.queries).toHaveLength(1)
    })
  })

  it('keeps transactions fresh and requires an authenticated actor for private DATA', async () => {
    const { db, state } = database()
    await expect(loadRuntimeConfigurationRevision(db, tenant, 'chat_user_context')).rejects.toThrow('CHAT_USER_CONTEXT_ACTOR_REQUIRED')
    await request(() => db.transaction().execute(async transaction => {
      const first = await loadRuntimeConfigurationRevision(transaction, tenant)
      state.revision = '1:1'
      expect(await loadRuntimeConfigurationRevision(transaction, tenant)).not.toBe(first)
    }))
    expect(state.queries).toHaveLength(2)
  })

  it.each(['driver-error', 'missing-revision'] as const)('fails closed and never replays cached data after %s', async failure => {
    const { db, state } = database()
    await request(async () => {
      await loadRuntimeConfigurationRevision(db, tenant)
      changed('config')
      if (failure === 'driver-error') state.failure = new Error('REVISION_READ_FAILED')
      else state.revision = null
      await expect(loadRuntimeConfigurationRevision(db, tenant)).rejects.toThrow(
        failure === 'driver-error' ? 'REVISION_READ_FAILED' : 'RUNTIME_CONFIGURATION_REVISION_UNAVAILABLE')
      state.failure = undefined; state.revision = '1:2'
      expect(await loadRuntimeConfigurationRevision(db, tenant)).toBe('1:2:unbounded')
    })
    expect(state.queries).toHaveLength(3)
  })

  it('keeps a known revision only while all four counters are equal and its boundary is ahead', async () => {
    const boundary = Date.now() + 60_000
    const known = `1:2:3:4:${boundary}`
    const epochs = { 'config:global': '1', [`config:${tenant}`]: '2', 'instruction:global': '3', [`instruction:${tenant}`]: '4' }
    const answer = async (live: Record<string, string>, now: number, expected: string) => {
      const { db, state } = database()
      state.revision = '1:2'; state.userRevision = '3:5'
      state.check = Object.entries(live).map(([scope_key, epoch]) => ({ scope_key, epoch, now_ms: String(now) }))
      await request(() => db.transaction().execute(async trx =>
        expect(await readChatInstructionRevision(trx, tenant, known)).toBe(expected)))
      return state.queries.filter(query => query.sql.includes('atomic_unit_head')).length
    }
    const full = '1:2:3:5:unbounded'
    expect(await answer(epochs, boundary - 1, known)).toBe(0)
    expect(await answer(epochs, boundary, full)).toBe(1)
    for (const key of Object.keys(epochs)) expect(await answer({ ...epochs, [key]: '9' }, boundary - 1, full)).toBe(1)
    expect(await answer({}, boundary - 1, full)).toBe(1)
  })

  it('compiles scoped writer sums and the same temporal current/contested/reverse memory closure', async () => {
    const { db, state } = database()
    await request(() => loadRuntimeConfigurationRevision(db, tenant, 'chat_user_context'))
    const compiled = state.queries[0]!
    expect(compiled.sql).toContain('sum(epoch)')
    expect(compiled.sql).not.toContain('string_agg')
    for (const table of ['runtime_configuration_epoch', 'atomic_unit_head', 'atomic_unit_transition', 'atomic_unit', 'ai_pricing_version']) {
      expect(compiled.sql).toContain(table)
    }
    expect(compiled.sql).toContain('superseding_unit_id')
    expect(compiled.parameters).toContain(tenant)
    expect(compiled.parameters).toContain('actor-a')
  })

  it('keeps fresh credential/policy validation outside the cached configuration value', async () => {
    const { db } = database(), cache = new ModelRuntimeCache()
    const verdict = deferred<boolean>(), entered = deferred<void>()
    const load = vi.fn(async () => ({ current: 'fresh' }))
    const input = { db, tenantId: tenant, domain: 'runtime' as const, key: 'policy', load }
    await request(async () => {
      await cache.read(input)
      const pending = cache.read({ ...input, valid: async () => { entered.resolve(); return verdict.promise } })
      let complete = false; void pending.then(() => { complete = true })
      await entered.promise
      expect(complete).toBe(false)
      expect(load).toHaveBeenCalledOnce()
      verdict.resolve(false)
      await pending
      expect(load).toHaveBeenCalledTimes(2)
    })
  })

  it('reports all four warm categories with zero configuration SQL or DATA loader calls', async () => {
    env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS = 60_000
    const { db } = database(), cache = new ModelRuntimeCache()
    const inputs = [
      { domain: 'chat_constants' as const, key: 'uconnector_catalog', category: 'connector_overview' },
      { domain: 'chat_constants' as const, key: 'ai_runtime_settings', category: 'utility_settings' },
      { domain: 'chat_constants' as const, key: 'chat_behavior', category: 'personality' },
      { domain: 'runtime' as const, key: ['chat.primary', 'opaque-credential-marker'], category: 'model_selection' },
    ].map(value => ({ ...value, db, tenantId: tenant, load: vi.fn(async () => ({ value: 'current' })) }))
    await request(async () => { for (const input of inputs) await cache.read(input) })
    const metrics: Record<string, number> = {}
    const warm = await measureDbStatements(() => request(() => withStepTimings(metrics, async () => {
      for (const input of inputs) await cache.read(input)
    })))
    expect(warm.snapshot.total).toBe(0)
    for (const input of inputs) {
      expect(metrics[`runtime_cache.${input.category}.hit`]).toBe(1)
      expect(metrics[`runtime_cache.${input.category}.source_loader_calls`]).toBe(0)
      expect(input.load).toHaveBeenCalledOnce()
    }
  })
})
