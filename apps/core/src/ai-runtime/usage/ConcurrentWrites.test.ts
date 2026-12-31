import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnectionScope } from '../../config/database-connection-scope'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { ConcurrentWrites, readTogether } from './ConcurrentWrites'

const actor = (userId: string) => ({ tenantId: '00000000-0000-4000-8000-000000000001', userId, tenantRole: 'admin', isPlatformAdmin: false })
const scopes: DatabaseConnectionScope[] = []
function scope() { const created = new DatabaseConnectionScope(4); scopes.push(created); return created }
afterEach(async () => { await Promise.all(scopes.splice(0).map(item => item.close())) })

describe('ConcurrentWrites', () => {
  it('sends twelve waiting calls as one statement and answers each with its own row', async () => {
    const execute = vi.fn(async (inputs: number[]) => inputs.map(input => input * 10))
    const writes = new ConcurrentWrites(execute)
    const results = await scope().run(() => Promise.all(Array.from({ length: 12 }, (_, i) => writes.run(i))))
    expect(execute).toHaveBeenCalledOnce()
    expect(results).toEqual(Array.from({ length: 12 }, (_, i) => i * 10))
  })

  it('collects what arrives during a statement and never holds a call back for company', async () => {
    const release: (() => void)[] = []
    const execute = vi.fn((inputs: string[]) => new Promise<string[]>(resolve => { release.push(() => resolve(inputs)) }))
    const writes = new ConcurrentWrites(execute)
    await scope().run(async () => {
      const first = writes.run('a')
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1))
      const later = [writes.run('b'), writes.run('c')]
      release[0]!()
      await first
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2))
      release[1]!()
      expect(await Promise.all(later)).toEqual(['b', 'c'])
    })
    expect(execute.mock.calls.map(call => call[0])).toEqual([['a'], ['b', 'c']])
  })

  it('gives a failed row its own error and keeps the others', async () => {
    const execute = vi.fn(async (inputs: number[]) => {
      if (inputs.includes(2)) throw new Error('row 2 refused')
      return inputs
    })
    const writes = new ConcurrentWrites(execute)
    const results = await scope().run(() => Promise.allSettled([1, 2, 3].map(input => writes.run(input))))
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    expect(await scope().run(() => writes.run(4))).toBe(4)
  })

  it('never mixes actors, scopes or work outside a scope', async () => {
    const execute = vi.fn(async (inputs: string[]) => inputs)
    const writes = new ConcurrentWrites(execute)
    const shared = scope()
    await Promise.all([
      runWithDatabaseTenantContext(actor('00000000-0000-4000-8000-000000000002'), () => shared.run(() => writes.run('one'))),
      runWithDatabaseTenantContext(actor('00000000-0000-4000-8000-000000000003'), () => shared.run(() => writes.run('two'))),
      runWithDatabaseTenantContext(actor('00000000-0000-4000-8000-000000000002'), () => scope().run(() => writes.run('three'))),
      writes.run('four'), writes.run('five'),
    ])
    expect(execute.mock.calls.every(call => call[0].length === 1)).toBe(true)
  })
})

describe('readTogether', () => {
  it('answers twelve callers that ask at the same moment with one read', async () => {
    const load = vi.fn(async () => 'policy')
    const results = await scope().run(() => Promise.all(Array.from({ length: 12 }, () => readTogether({}, 'policy', 'a', load))))
    expect(new Set(results)).toEqual(new Set(['policy']))
    // Each caller passed its own database object above, so nothing may be shared yet.
    expect(load).toHaveBeenCalledTimes(12)
    const db = {}
    load.mockClear()
    await scope().run(() => Promise.all(Array.from({ length: 12 }, () => readTogether(db, 'policy', 'a', load))))
    expect(load).toHaveBeenCalledOnce()
  })

  it('never answers with a read that began before the question', async () => {
    let stored: string | null = 'key'
    const release: (() => void)[] = []
    const load = vi.fn(() => { const seen = stored; return new Promise<string | null>(resolve => { release.push(() => resolve(seen)) }) })
    const db = {}
    await scope().run(async () => {
      const before = readTogether(db, 'credential', 'typesafe', load)
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1))
      stored = null // the key is revoked while the first read is on its way
      const after = [1, 2, 3].map(() => readTogether(db, 'credential', 'typesafe', load))
      release[0]!()
      expect(await before).toBe('key')
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2))
      release[1]!()
      expect(await Promise.all(after)).toEqual([null, null, null])
      const later = readTogether(db, 'credential', 'typesafe', load)
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(3))
      release[2]!()
      expect(await later).toBeNull()
    })
  })

  it('keeps questions, actors and errors apart', async () => {
    const load = vi.fn(async (key: string) => { if (key === 'broken') throw new Error('read failed'); return key })
    const db = {}, shared = scope()
    const ask = (key: string) => readTogether(db, 'setting', key, () => load(key))
    const results = await shared.run(() => Promise.allSettled(['a', 'broken', 'a', 'broken', 'b'].map(ask)))
    expect(results.map(result => result.status === 'fulfilled' ? result.value : (result.reason as Error).message))
      .toEqual(['a', 'read failed', 'a', 'read failed', 'b'])
    expect(load).toHaveBeenCalledTimes(3)
    load.mockClear()
    await Promise.all(['2', '3'].map(id => runWithDatabaseTenantContext(actor('00000000-0000-4000-8000-00000000000' + id),
      () => shared.run(() => ask('a')))))
    expect(load).toHaveBeenCalledTimes(2)
  })
})
