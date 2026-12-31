import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { beginCandidatePhase, timeCandidatePhase, withCandidatePhaseTimings, type CandidatePhaseTimes } from './candidate-phase-timings'
import { installPoolAcquisitionTimings, installPoolStatementCounting } from './database-runtime'
import { installTenantContextPoolHardening } from './tenant-context-pool'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'

const durations = (times: CandidatePhaseTimes, kind: string) => Object.keys(times).filter(key => key.includes(kind) && key.endsWith('_duration_ms'))
function assertPairs(times: CandidatePhaseTimes) {
  for (const key of Object.keys(times).filter(key => key.endsWith('_started_at'))) {
    const prefix = key.slice(0, -'_started_at'.length)
    expect(Date.parse(String(times[`${prefix}_finished_at`]))).toBeGreaterThanOrEqual(Date.parse(String(times[key])))
    expect(times[`${prefix}_duration_ms`]).toBeGreaterThanOrEqual(0)
  }
}

describe('memory-pass candidate measurements', () => {
  it('returns the original promise without a candidate scope', async () => {
    const value = {}, pending = Promise.resolve(value)
    expect(timeCandidatePhase('outside', () => pending)).toBe(pending)
    await expect(pending).resolves.toBe(value)
  })
  it('isolates concurrent passes, retains failed spans and identical values/errors, closes detached work', async () => {
    const a: CandidatePhaseTimes = {}, b: CandidatePhaseTimes = {}
    const value = {}, cause = new Error('private content never stored')
    let late!: () => void
    await Promise.all([
      withCandidatePhaseTimings(a, async () => {
        expect(await timeCandidatePhase('known_memory', async () => value)).toBe(value)
        late = beginCandidatePhase('detached')!
      }),
      withCandidatePhaseTimings(b, async () => {
        await expect(timeCandidatePhase('embed_query', async () => { throw cause })).rejects.toBe(cause)
      }),
    ])
    const before = { ...a }
    late()
    expect(a).toEqual(before)
    expect(beginCandidatePhase('outside')).toBeNull()
    expect(durations(a, 'known_memory')).toHaveLength(1)
    expect(durations(a, 'embed_query')).toHaveLength(0)
    expect(durations(b, 'known_memory')).toHaveLength(0)
    expect(durations(b, 'embed_query')).toHaveLength(1)
    expect(Object.entries(b).filter(([key]) => key.endsWith('_failed'))).toEqual([['candidates_embed_query_1_failed', 1]])
    assertPairs(b)
    expect(JSON.stringify([a, b])).not.toContain(cause.message)
  })

  it('observes physical checkout and SQL promise/callback outcomes without changing pg contracts', async () => {
    const result = { rows: [{ value: 'private parameter' }] }, cause = new Error('private failure')
    let pending = Promise.resolve(result)
    const receiver = {}, release = vi.fn()
    const client: any = { query: function (this: unknown, ...args: any[]) {
      expect(this).toBe(client)
      const callback = args.at(-1)
      if (typeof callback === 'function') { callback.call(receiver, null, result); return undefined }
      return pending
    } }
    const connected = Promise.resolve(client)
    const pool: any = Object.assign(new EventEmitter(), { connect: () => connected })
    installPoolAcquisitionTimings(pool)
    installPoolStatementCounting(pool)
    pool.emit('connect', client)
    const times: CandidatePhaseTimes = {}
    await withCandidatePhaseTimings(times, () => timeCandidatePhase('source_messages', async () => {
      expect(pool.connect()).toBe(connected)
      expect(await connected).toBe(client)
      expect(client.query('select $1', ['private parameter'])).toBe(pending)
      expect(await pending).toBe(result)
      const callback = vi.fn(function (this: unknown, ...args: unknown[]) {
        expect(this).toBe(receiver)
        expect(args).toEqual([null, result])
      })
      expect(client.query('select $1', ['private parameter'], callback)).toBeUndefined()
      expect(callback).toHaveBeenCalledOnce()
      pending = Promise.reject(cause)
      expect(client.query('select $1')).toBe(pending)
      await expect(pending).rejects.toBe(cause)
    }))
    expect(release).not.toHaveBeenCalled()
    expect(durations(times, 'db_acquire')).toHaveLength(1)
    expect(durations(times, 'sql')).toHaveLength(3)
    expect(Object.keys(times).filter(key => key.endsWith('_failed'))).toHaveLength(1)
    assertPairs(times)
    expect(JSON.stringify(times)).not.toMatch(/private|select/)
  })

  it('captures checkout callback/synchronous errors and query callback/synchronous errors', async () => {
    const cause = new Error('failed'), receiver = {}, client = {}, release = () => {}
    const pool: any = Object.assign(new EventEmitter(), { connect: function (callback: any) {
      if (!callback) throw cause
      callback.call(receiver, cause, client, release)
    } })
    installPoolAcquisitionTimings(pool)
    installPoolStatementCounting(pool)
    const queryClient: any = { query: (...args: any[]) => {
      const callback = args.at(-1)
      if (typeof callback !== 'function') throw cause
      callback.call(receiver, cause)
    } }
    pool.emit('connect', queryClient)
    const times: CandidatePhaseTimes = {}
    await withCandidatePhaseTimings(times, async () => {
      const callback = vi.fn(function (this: unknown, ...args: unknown[]) {
        expect(this).toBe(receiver)
        expect(args).toEqual([cause, client, release])
      })
      pool.connect(callback)
      expect(callback).toHaveBeenCalledOnce()
      expect(() => pool.connect()).toThrow(cause)
      const queryCallback = vi.fn(function (this: unknown, error: unknown) {
        expect(this).toBe(receiver)
        expect(error).toBe(cause)
      })
      queryClient.query('select', queryCallback)
      expect(queryCallback).toHaveBeenCalledOnce()
      expect(() => queryClient.query('select')).toThrow(cause)
    })
    expect(durations(times, 'db_acquire')).toHaveLength(2)
    expect(durations(times, 'sql')).toHaveLength(2)
    expect(Object.keys(times).filter(key => key.endsWith('_failed'))).toHaveLength(4)
    assertPairs(times)
  })

  it('keeps RLS application and release clearing intact and excludes detached clearing from block SQL', async () => {
    const seen: any[] = [], result = { rows: [] }
    const client: any = { query: async (...args: any[]) => { seen.push(args); return result } }
    const pool: any = Object.assign(new EventEmitter(), { end: () => {}, connect: () => {} })
    installPoolStatementCounting(pool)
    // Only privileged pools clear a known context on release.
    installTenantContextPoolHardening(pool, { privilegedPool: true })
    pool.emit('connect', client)
    const times: CandidatePhaseTimes = {}
    await withCandidatePhaseTimings(times, () => runWithDatabaseTenantContext({tenantId: 'tenant', userId: 'actor'}, async () => {
      expect(await timeCandidatePhase('known_memory', () => client.query('select 1'))).toBe(result)
      pool.emit('release', null, client)
    }))
    expect(seen).toHaveLength(3)
    expect(seen[0][0].values).toEqual(['tenant', 'actor', '', 'false', ''])
    expect(seen[1]).toEqual(['select 1'])
    expect(seen[2][0].values).toEqual(['', '', '', 'false', ''])
    expect(durations(times, 'rls_setup')).toHaveLength(1)
    expect(durations(times, 'sql')).toHaveLength(2)
    assertPairs(times)
    expect(JSON.stringify(times)).not.toMatch(/actor|select|set_config/)
  })
})
