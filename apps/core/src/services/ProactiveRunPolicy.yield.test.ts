import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import type { Database } from '../config/database'
import { DatabaseConnectionScope, RequestConnectionProvider } from '../config/database-connection-scope'
import { proactiveYieldThen, proactiveYieldToInteractive, type ProactiveYieldDependencies } from './ProactiveRunPolicy'

const EPOCH = new Date('2026-11-03T12:00:00Z').getTime()
function fixture() {
  const queries: CompiledQuery[] = []
  let active = true
  let updatedAt = EPOCH
  let checkedOut = 0
  const root = {
    provideConnection: async <T>(work: (connection: any) => Promise<T>): Promise<T> => {
      checkedOut++
      try { return await work(connection) } finally { checkedOut-- }
    },
  }
  const provider = new RequestConnectionProvider(root)
  const connection = {
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      return { rows: active && updatedAt > Date.now() - 300_000 ? [{ id: 'other-thread-turn' }] : [] }
    },
    streamQuery: async function* () { throw new Error('No streaming in the pause query') },
  }
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    ...connection,
    executeQuery: (query: CompiledQuery) => provider.provideConnection(client => client.executeQuery(query)),
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const stampProgress = vi.fn(async (_pausedMs: number, _resumed: boolean) => {})
  const throwIfStopped = vi.fn(async () => {})
  const deps: ProactiveYieldDependencies = { db, tenantId: 'tenant', requestedByUserId: 'owner',
    threadId: 'b-thread', runId: 'b-run', stampProgress, throwIfStopped }
  return { deps, queries, stampProgress, throwIfStopped, setActive: (value: boolean) => { active = value },
    refresh: () => { updatedAt = Date.now() }, checkedOut: () => checkedOut }
}

afterEach(() => vi.useRealTimers())
describe('9.16 cooperative B yield', () => {
  it('invokes the ordinary Chat boundary immediately, with the identical promise and no DB or timers', async () => {
    const f = fixture()
    const result = Promise.resolve(true)
    let invoked = 0
    const next = () => { invoked++; return result }
    expect(proactiveYieldThen(null, f.deps, next)).toBe(result)
    await proactiveYieldToInteractive(null, f.deps)
    expect(invoked).toBe(1)
    expect(f.queries).toHaveLength(0)
    expect(f.throwIfStopped).not.toHaveBeenCalled()
    expect(f.stampProgress).not.toHaveBeenCalled()
  })

  it('uses server-owned tenant/user, another thread, live status and DB-clock freshness in one query', async () => {
    const f = fixture(); f.setActive(false)
    await proactiveYieldToInteractive({}, f.deps)
    expect(f.queries).toHaveLength(1)
    expect(f.queries[0].sql).toContain('"tenant_id" = $1 and "requested_by_user_id" = $2 and "thread_id" != $3')
    expect(f.queries[0].sql).toContain('"status" in ($4, $5, $6)')
    expect(f.queries[0].parameters).toEqual(['tenant', 'owner', 'b-thread', 'queued', 'dispatching', 'running'])
    expect(f.queries[0].sql).toContain('"updated_at" > clock_timestamp() - interval \'5 minutes\'')
    expect(f.stampProgress).not.toHaveBeenCalled()
  })

  it('keeps the next action once, releases pool clients while waiting, stamps each 15s, then resumes', async () => {
    vi.useFakeTimers(); vi.setSystemTime(EPOCH)
    const f = fixture(), next = vi.fn(async () => 'same-next-action')
    const outer = new DatabaseConnectionScope()
    const result = outer.run(() => proactiveYieldThen({}, f.deps, next))
    await vi.advanceTimersByTimeAsync(45_000)
    expect(next).not.toHaveBeenCalled()
    expect(f.checkedOut()).toBe(0)
    expect(f.stampProgress.mock.calls).toEqual([[0, false], [15_000, false], [30_000, false], [45_000, false]])
    f.setActive(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await result).toBe('same-next-action')
    await outer.close()
    expect(next).toHaveBeenCalledOnce()
    expect(f.stampProgress).toHaveBeenLastCalledWith(46_000, true)
    expect(f.checkedOut()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('propagates the canonical stop/lease error within one poll and never invokes the next action', async () => {
    vi.useFakeTimers(); vi.setSystemTime(EPOCH)
    const f = fixture(), next = vi.fn(async () => true)
    const result = proactiveYieldThen({}, f.deps, next)
    const stopped = new Error('canonical user cancellation')
    const assertion = expect(result).rejects.toBe(stopped)
    await vi.advanceTimersByTimeAsync(500)
    f.throwIfStopped.mockRejectedValue(stopped)
    await vi.advanceTimersByTimeAsync(500)
    await assertion
    expect(next).not.toHaveBeenCalled()
    expect(f.checkedOut()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not discard work if a progress stamp fails, and stamps again after 15 seconds', async () => {
    vi.useFakeTimers(); vi.setSystemTime(EPOCH)
    const f = fixture(), next = vi.fn(async () => true)
    f.stampProgress.mockRejectedValueOnce(new Error('progress publication failed'))
    const result = proactiveYieldThen({}, f.deps, next)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(f.stampProgress).toHaveBeenCalledTimes(2)
    expect(next).not.toHaveBeenCalled()
    f.setActive(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await result).toBe(true)
    expect(next).toHaveBeenCalledOnce()
  })

  it('resumes when a dead turn becomes five minutes old instead of pausing forever', async () => {
    vi.useFakeTimers(); vi.setSystemTime(EPOCH)
    const f = fixture(), next = vi.fn(async () => true)
    const result = proactiveYieldThen({}, f.deps, next)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(await result).toBe(true)
    expect(next).toHaveBeenCalledOnce()
    expect(f.stampProgress).toHaveBeenLastCalledWith(300_000, true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('has no pause deadline while the interactive turn remains fresh', async () => {
    vi.useFakeTimers(); vi.setSystemTime(EPOCH)
    const f = fixture(), next = vi.fn(async () => true)
    const result = proactiveYieldThen({}, f.deps, next)
    for (let index = 0; index < 12; index++) {
      f.refresh()
      await vi.advanceTimersByTimeAsync(60_000)
    }
    expect(next).not.toHaveBeenCalled()
    expect(f.stampProgress).toHaveBeenLastCalledWith(720_000, false)
    f.setActive(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await result).toBe(true)
    expect(next).toHaveBeenCalledOnce()
  })
})

// Execute the actual outer dependency initializer and inner iteration-boundary call.
// The canonical stop fence lives inside the runtime try block, not beside the initializer.
describe('9.16 production boundary lexical scope', () => {
  it.each([null, {}])('passes the inner canonical stop fence across the outer dependency factory (%s)', async binding => {
    const source = readFileSync(new URL('../ai-employees/canonical/runtime/loop.ts', import.meta.url), 'utf8')
    const line = source.split('\n').find(line => line.includes('; const yieldDeps = '))!
    const initializer = line.slice(line.indexOf('; const yieldDeps = ') + 2)
    const boundary = source.split('\n').find(line => line.includes('if (await timeStepAwait(`${roundTimingPrefix}.boundary_ms`'))!
      .match(/if \(await (timeStepAwait\(.*)\) \{/)![1]
    const f = fixture(); f.setActive(false)
    const fence = vi.fn(async () => {})
    const next = vi.fn(async () => 'boundary continued')
    const args = { db: f.deps.db, normalizedInput: { tenantId: 'tenant', requestedByUserId: 'owner' },
      sourceRuntime: { sourceEntityId: 'b-thread' }, run: { id: 'run' }, sessionBootstrap: { session: { id: 'session' } },
      emitChatWorkingStateEvent: vi.fn(async () => {}), proactiveBinding: binding, proactiveYieldThen,
      timeStepAwait: (_key: string, work: () => Promise<unknown>) => work(),
      applyRedirectsAtIterationBoundary: next, fence }
    const javascript = ts.transpileModule(`async function wired() {
      ${initializer}
      try {
        const throwIfStopped = fence;
        const iteration = 0, roundTimingPrefix = 'turn.round.1';
        return await ${boundary};
      } finally {}
    }`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
    const execute = new Function(...Object.keys(args), `${javascript}; return wired()`)
    expect(await execute(...Object.values(args))).toBe('boundary continued')
    expect(next).toHaveBeenCalledOnce()
    expect(next).toHaveBeenCalledWith(1)
    expect(fence).toHaveBeenCalledTimes(binding ? 1 : 0)
  })
})
