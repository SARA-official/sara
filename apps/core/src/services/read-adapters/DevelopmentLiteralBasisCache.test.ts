import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  DevelopmentLiteralBasisCache, developmentLiteralBasisCacheKey,
  type DevelopmentLiteralBasisRedis, type DevelopmentLiteralBasisSnapshot,
} from './DevelopmentLiteralBasisCache'

function snapshot(revision = 'basis-rev-1'): DevelopmentLiteralBasisSnapshot {
  const refs = ['atomic_unit:00000000-0000-4000-8000-000000000001', 'atomic_unit:00000000-0000-4000-8000-000000000002']
  return {
    schema: 1, basisRevision: revision, cursorRevision: revision, orderedRefs: refs, total: 2, examined: 10, omitted: 8,
    textFilter: { text: 'Harness', directMatchCount: 2, linkedEvidenceCount: 0, contestedContextCount: 0,
      excludedCount: 8, unassessedCount: 0,
      preTextAdmissionFailuresByReason: { incomplete_assertion: 0, unavailable_required_reference: 0,
        source_policy_or_lineage: 0, incomplete_conflict: 0 } },
    query: 'Harness', sourceState: { served: 'active', inactive_matching: 0, inactive_total: 0 },
    heads: refs.map(ref => [ref, null, null, null]),
    admissionFailures: { incomplete_assertion: 0, unavailable_required_reference: 0,
      source_policy_or_lineage: 0, incomplete_conflict: 0 },
    rejectedRefs: [], textMatches: { [refs[0]]: { kind: 'direct' }, [refs[1]]: { kind: 'direct' } }, alsoRecordedAs: {},
    currentRefs: [refs[0], refs[1]], noticeCounts: { retracted: 0, superseded: 0 },
    ranking: { semanticAvailable: false, indexedCount: 0, eligibleCount: 2, limitations: [] },
  }
}

const originalJwt = process.env.JWT_SECRET
beforeAll(() => { process.env.JWT_SECRET = 'synthetic-development-literal-cache-integrity-32' })
afterAll(() => { if (originalJwt === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = originalJwt })

const keyParts = { tenantId: 'tenant', userId: 'user', query: 'Harness', sourceState: 'auto', revision: 'source:1|policy:1' }

function fakeRedis(options: { fail?: boolean } = {}) {
  const values = new Map<string, string>()
  const redis: DevelopmentLiteralBasisRedis = {
    get: async (key) => {
      if (options.fail) throw new Error('redis down')
      return values.get(key) ?? null
    },
    set: async (key, value) => {
      if (options.fail) throw new Error('redis down')
      values.set(key, value)
      return 'OK'
    },
    del: async (key) => {
      if (options.fail) throw new Error('redis down')
      return values.delete(key) ? 1 : 0
    },
  }
  return { redis, values }
}

describe('DevelopmentLiteralBasisCache', () => {
  it('keys by tenant, user, query, sourceState and delivery revision', () => {
    const base = developmentLiteralBasisCacheKey(keyParts)
    expect(base).toMatch(/^sara:devliteral:basis:v1:[0-9a-f]{64}$/)
    for (const changed of [{ tenantId: 'other' }, { userId: 'other' }, { query: 'Wissen' }, { sourceState: 'active' }, { revision: 'source:2' }]) {
      expect(developmentLiteralBasisCacheKey({ ...keyParts, ...changed })).not.toBe(base)
    }
  })

  it('reuses a worker-independent Redis snapshot across two cache instances (miss then hit)', async () => {
    const { redis } = fakeRedis()
    const first = new DevelopmentLiteralBasisCache({ redis })
    const second = new DevelopmentLiteralBasisCache({ redis })
    expect(await first.get(keyParts)).toBeUndefined()
    await first.set(keyParts, snapshot())
    const hit = await second.get(keyParts)
    expect(hit?.basisRevision).toBe('basis-rev-1')
    expect(hit?.orderedRefs).toHaveLength(2)
    expect(first.stats().misses).toBe(1)
    expect(second.stats().redisHits).toBe(1)
    expect(second.stats().hits).toBe(0)
  })

  it('keeps the snapshot compact (no payload/secret fields) and stores all ordered refs', async () => {
    const { redis, values } = fakeRedis()
    const cache = new DevelopmentLiteralBasisCache({ redis })
    await cache.set(keyParts, snapshot())
    const encoded = [...values.values()][0]!
    expect(encoded).not.toMatch(/value_json|qualifiers_json|value_ciphertext|sources"/)
    const parsed = JSON.parse(encoded) as DevelopmentLiteralBasisSnapshot
    expect(parsed.orderedRefs).toHaveLength(2)
    expect(parsed.total).toBe(2)
  })

  it('falls back to recomputation on Redis outage and never truncates the computed result', async () => {
    const { redis } = fakeRedis({ fail: true })
    const cache = new DevelopmentLiteralBasisCache({ redis })
    expect(await cache.get(keyParts)).toBeUndefined()
    await cache.set(keyParts, snapshot())
    // Same worker may still reuse its complete local entry; a worker with an
    // empty local cache recomputes on the Redis outage instead of failing.
    expect((await cache.get(keyParts))?.orderedRefs).toHaveLength(2)
    const otherWorker = new DevelopmentLiteralBasisCache({ redis })
    expect(await otherWorker.get(keyParts)).toBeUndefined()
    expect(cache.stats().redisErrors).toBeGreaterThan(0)
  })

  it('evicts only cache infrastructure entries (LRU/TTL), never a result field', async () => {
    let now = 1_000
    const cache = new DevelopmentLiteralBasisCache({ maxEntries: 1, ttlMs: 1_000, now: () => now })
    await cache.set(keyParts, snapshot('rev-a'))
    await cache.set({ ...keyParts, query: 'Wissen' }, snapshot('rev-b'))
    expect(await cache.get(keyParts)).toBeUndefined()
    expect((await cache.get({ ...keyParts, query: 'Wissen' }))?.orderedRefs).toHaveLength(2)
    now = 3_000
    expect(await cache.get({ ...keyParts, query: 'Wissen' })).toBeUndefined()
    expect(cache.stats().evictions).toBeGreaterThan(0)
  })

  it('rejects forged page metadata even when the basis itself is valid', async () => {
    const mutations: Array<[string, (snapshot: any) => void]> = [
      ['text_match kind', snapshot => { snapshot.textMatches[snapshot.orderedRefs[0]].kind = 'object' }],
      ['text_match extra key', snapshot => { snapshot.textMatches['atomic_unit:99999999-9999-4999-8999-999999999999'] = { kind: 'direct' } }],
      ['also_recorded_as forged', snapshot => { snapshot.alsoRecordedAs[snapshot.orderedRefs[0]] = [{ ref: snapshot.orderedRefs[1], observed_at: null }] }],
      ['currentRefs forged', snapshot => { snapshot.currentRefs = ['atomic_unit:99999999-9999-4999-8999-999999999999'] }],
      ['noticeCounts forged', snapshot => { snapshot.noticeCounts.superseded = 99 }],
      ['ranking forged', snapshot => { snapshot.ranking.limitations = ['forged limitation'] }],
    ]
    for (const [label, mutate] of mutations) {
      const { redis, values } = fakeRedis()
      const writer = new DevelopmentLiteralBasisCache({ redis })
      await writer.set(keyParts, snapshot())
      const key = [...values.keys()][0]!
      const forged = JSON.parse(values.get(key)!) as any
      mutate(forged)
      values.set(key, JSON.stringify(forged))
      const reader = new DevelopmentLiteralBasisCache({ redis })
      expect(await reader.get(keyParts), label).toBeUndefined()
      expect(reader.stats().corruptEntries, label).toBeGreaterThan(0)
    }
  })

  it('handles concurrent workers/keys without mixing snapshots or truncating orders', async () => {
    const { redis } = fakeRedis()
    const workers = [new DevelopmentLiteralBasisCache({ redis }), new DevelopmentLiteralBasisCache({ redis })]
    const parts = [0, 1, 2].map(index => ({ ...keyParts, query: `Frage ${index}`, revision: `r:${index}` }))
    await Promise.all(parts.map(async (part, index) => {
      await Promise.all([
        workers[0]!.set(part, snapshot(`basis-${index}`)),
        workers[1]!.get(part),
        workers[0]!.get(part),
      ])
    }))
    const results = await Promise.all(parts.flatMap(part => workers.map(worker => worker.get(part))))
    for (const result of results) {
      expect(result?.orderedRefs).toHaveLength(2)
      expect(result?.total).toBe(2)
      expect(result?.basisRevision).toMatch(/^basis-\d$/u)
    }
    expect(results.map(result => result?.basisRevision)).toEqual([
      'basis-0', 'basis-0', 'basis-1', 'basis-1', 'basis-2', 'basis-2',
    ])
  })

  it('rejects a corrupt/stale snapshot (revision/order mismatch) and omits oversized entries', async () => {
    const { redis, values } = fakeRedis()
    const cache = new DevelopmentLiteralBasisCache({ redis, maxEntryBytes: 10_000 })
    await cache.set(keyParts, snapshot())
    const key = [...values.keys()][0]!
    const corrupt = JSON.parse(values.get(key)!) as DevelopmentLiteralBasisSnapshot
    corrupt.orderedRefs = corrupt.orderedRefs.slice(0, 1)
    values.set(key, JSON.stringify(corrupt))
    const reader = new DevelopmentLiteralBasisCache({ redis })
    expect(await reader.get(keyParts)).toBeUndefined()
    expect(reader.stats().corruptEntries).toBeGreaterThan(0)
    const huge = new DevelopmentLiteralBasisCache({ maxEntries: 1, maxEntryBytes: 100 })
    await huge.set(keyParts, snapshot())
    expect(huge.stats().skippedLarge).toBe(1)
    expect(await huge.get(keyParts)).toBeUndefined()
  })
})
