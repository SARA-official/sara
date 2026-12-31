import { describe, expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'

import { whereRunLeaseHeld } from '../../../db/repositories/agentSession'
import { createRunStopState, runStopStateFor, resetRunStopStatesForTest } from './runStopState'

class Cancelled extends Error {}
class LeaseLost extends Error {}

function harness(opts: { maxAgeMs?: number } = {}) {
  let clock = 1_000_000
  let reads = 0
  let cancelled = false
  let leaseExpiresAtMs: number | null = clock + 60_000
  let gate: Promise<void> | null = null
  const state = createRunStopState({
    now: () => clock,
    maxAgeMs: opts.maxAgeMs,
    isStopError: e => e instanceof Cancelled || e instanceof LeaseLost,
    leaseLostError: () => new LeaseLost('lease'),
  })
  const read = async () => {
    reads += 1
    if (gate) await gate
    if (cancelled) throw new Cancelled('cancelled')
    return { leaseExpiresAtMs }
  }
  return {
    state, read,
    get reads() { return reads },
    advance: (ms: number) => { clock += ms },
    cancel: () => { cancelled = true },
    setLease: (v: number | null) => { leaseExpiresAtMs = v },
    clock: () => clock,
    hold: () => { let release!: () => void; gate = new Promise<void>(r => { release = r }); return () => { gate = null; release() } },
  }
}

describe('runStopState', () => {
  it('ten checks within one second cause one read', async () => {
    const h = harness()
    for (let i = 0; i < 10; i += 1) { await h.state.current(h.read); h.advance(90) }
    expect(h.reads).toBe(1)
  })

  it('concurrent callers wait for one shared read', async () => {
    const h = harness()
    const release = h.hold()
    const calls = Array.from({ length: 6 }, () => h.state.current(h.read))
    release()
    await Promise.all(calls)
    expect(h.reads).toBe(1)
  })

  it('a user cancel is visible at the next check after one second at the latest', async () => {
    const h = harness()
    await h.state.current(h.read)
    h.cancel()
    h.advance(1000)
    await expect(h.state.current(h.read)).resolves.toBeDefined() // still inside the 1 s window
    h.advance(1)
    await expect(h.state.current(h.read)).rejects.toBeInstanceOf(Cancelled)
    expect(h.reads).toBe(2)
    // the stop outcome is repeated inside the window without another read
    await expect(h.state.current(h.read)).rejects.toBeInstanceOf(Cancelled)
    expect(h.reads).toBe(2)
  })

  it('an expired lease throws at the next check without a new read', async () => {
    const h = harness()
    h.setLease(h.clock() + 300)
    await h.state.current(h.read)
    h.advance(200)
    await expect(h.state.current(h.read)).resolves.toBeDefined()
    h.advance(100)
    await expect(h.state.current(h.read)).rejects.toBeInstanceOf(LeaseLost)
    expect(h.reads).toBe(1)
  })

  it('does not cache unknown errors', async () => {
    const h = harness()
    let fail = true
    const read = async () => { if (fail) throw new Error('connection reset'); return h.read() }
    await expect(h.state.current(read)).rejects.toThrow('connection reset')
    fail = false
    await expect(h.state.current(read)).resolves.toBeDefined()
  })

  it('two runs do not share a state', () => {
    resetRunStopStatesForTest()
    const make = () => harness().state
    const a = runStopStateFor('t|run-a|w|1', make, () => 1_000_000)
    const b = runStopStateFor('t|run-b|w|1', make, () => 1_000_000)
    const a2 = runStopStateFor('t|run-a|w|1', make, () => 1_000_000)
    expect(a).not.toBe(b)
    expect(a2).toBe(a)
  })

  it('a write still fences the lease in its own statement', () => {
    const db = new Kysely<any>({ dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
      createIntrospector: d => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    const q = whereRunLeaseHeld(db.selectFrom('agent_session_run').selectAll() as any, { owner: 'w', generation: 3 }).compile()
    expect(q.sql).toMatch(/"lease_owner" = \$1/)
    expect(q.sql).toMatch(/"lease_generation" = \$2/)
    expect(q.sql).toMatch(/"lease_expires_at" > statement_timestamp\(\)/)
  })
})
