import { describe, expect, it, vi } from 'vitest'

import { TenantAccessCache } from './TenantAccessCache'

interface Facts {
  owner: string
  generation: number
}

/** Controllable stand-in for the cache's monotonic clock. */
function clock(start = 1_000) {
  let value = start
  return {
    now: () => value,
    advance: (ms: number) => {
      value += ms
    },
  }
}

function facts(owner: string, generation = 1): Facts {
  return { owner, generation }
}

describe('TenantAccessCache', () => {
  describe('isolation between subjects', () => {
    it('never serves one key the value loaded for another', async () => {
      const time = clock()
      const cache = new TenantAccessCache<Facts>({ ttlMs: 30_000, now: time.now })

      const alice = await cache.resolve('alice', async () => facts('alice'))
      const bob = await cache.resolve('bob', async () => facts('bob'))

      expect(alice.owner).toBe('alice')
      expect(bob.owner).toBe('bob')

      // Both are now warm. A second read of each must still return its own value,
      // and must not have been overwritten by the other subject's load.
      await expect(
        cache.resolve('alice', async () => {
          throw new Error('must not reload')
        })
      ).resolves.toEqual(facts('alice'))
      await expect(
        cache.resolve('bob', async () => {
          throw new Error('must not reload')
        })
      ).resolves.toEqual(facts('bob'))
    })

    it('runs a separate load per key even when the keys are requested together', async () => {
      const time = clock()
      const cache = new TenantAccessCache<Facts>({ ttlMs: 30_000, now: time.now })
      const load = vi.fn(async (owner: string) => facts(owner))

      const [alice, bob, carol] = await Promise.all([
        cache.resolve('alice', () => load('alice')),
        cache.resolve('bob', () => load('bob')),
        cache.resolve('carol', () => load('carol')),
      ])

      expect(load).toHaveBeenCalledTimes(3)
      expect([alice.owner, bob.owner, carol.owner]).toEqual(['alice', 'bob', 'carol'])
    })

    it('does not let one key evict another out of its own entry', async () => {
      const time = clock()
      const cache = new TenantAccessCache<Facts>({ ttlMs: 30_000, maxEntries: 2, now: time.now })

      await cache.resolve('alice', async () => facts('alice'))
      await cache.resolve('bob', async () => facts('bob'))
      await cache.resolve('carol', async () => facts('carol'))

      // Bounded to 2 entries: the oldest was dropped, but nothing was ever mixed.
      expect(cache.stats().entries).toBeLessThanOrEqual(2)
      const reload = vi.fn(async () => facts('alice', 2))
      const alice = await cache.resolve('alice', reload)
      expect(alice.owner).toBe('alice')
    })
  })

  describe('revocation cannot outlive the TTL', () => {
    it('stops serving a stored value the moment it is older than the TTL', async () => {
      const time = clock()
      const cache = new TenantAccessCache<Facts>({ ttlMs: 30_000, now: time.now })

      await cache.resolve('alice', async () => facts('alice', 1))

      time.advance(29_999)
      await expect(cache.resolve('alice', async () => facts('alice', 2))).resolves.toEqual(
        facts('alice', 1)
      )

      // At exactly the TTL the entry is already expired: expiry is `expiresAt > now`,
      // so the boundary tick reloads rather than serving one more stale read.
      time.advance(1)
      await expect(cache.resolve('alice', async () => facts('alice', 2))).resolves.toEqual(
        facts('alice', 2)
      )
    })

    it('expires on elapsed time alone, with no timer and no process liveness assumption', async () => {
      const time = clock()
      const cache = new TenantAccessCache<Facts>({ ttlMs: 30_000, now: time.now })
      await cache.resolve('alice', async () => facts('alice', 1))

      // Simulate a long-lived process: hours pass with no other cache activity,
      // no sweeper runs, nothing touches the entry.
      time.advance(6 * 60 * 60 * 1_000)

      const load = vi.fn(async () => facts('alice', 2))
      await expect(cache.resolve('alice', load)).resolves.toEqual(facts('alice', 2))
      expect(load).toHaveBeenCalledTimes(1)
    })

    it('reads no cache at all when the TTL is zero', async () => {
      const cache = new TenantAccessCache<Facts>({ ttlMs: 0 })
      const load = vi.fn(async () => facts('alice'))

      await cache.resolve('alice', load)
      await cache.resolve('alice', load)
      await cache.resolve('alice', load)

      expect(load).toHaveBeenCalledTimes(3)
      expect(cache.enabled).toBe(false)
    })
  })

  describe('explicit invalidation', () => {
    it('drops a key on demand so a change does not have to wait out the TTL', async () => {
      const time = clock()
      const cache = new TenantAccessCache<Facts>({ ttlMs: 30_000, now: time.now })

      await cache.resolve('alice', async () => facts('alice', 1))
      cache.invalidateUser('alice')

      await expect(cache.resolve('alice', async () => facts('alice', 2))).resolves.toEqual(
        facts('alice', 2)
      )
    })

    it('invalidates only the named key', async () => {
      const time = clock()
      const cache = new TenantAccessCache<Facts>({ ttlMs: 30_000, now: time.now })

      await cache.resolve('alice', async () => facts('alice', 1))
      await cache.resolve('bob', async () => facts('bob', 1))
      cache.invalidateUser('alice')

      await expect(
        cache.resolve('bob', async () => {
          throw new Error('bob must still be cached')
        })
      ).resolves.toEqual(facts('bob', 1))
    })

    it('is not undone by a load that was already in flight when it happened', async () => {
      const time = clock()
      const cache = new TenantAccessCache<Facts>({ ttlMs: 30_000, now: time.now })

      let release: (value: Facts) => void = () => undefined
      const slow = new Promise<Facts>((resolve) => {
        release = resolve
      })

      // A read starts, sees the pre-revocation state, and is still in flight.
      const inflight = cache.resolve('alice', () => slow)

      // The membership is revoked while that read is outstanding.
      cache.invalidateUser('alice')

      release(facts('alice', 1))
      await expect(inflight).resolves.toEqual(facts('alice', 1))

      // The stale read must not have become the cached answer for anyone else.
      const load = vi.fn(async () => facts('alice', 2))
      await expect(cache.resolve('alice', load)).resolves.toEqual(facts('alice', 2))
      expect(load).toHaveBeenCalledTimes(1)
    })

    it('clears every key on invalidateAll, including in-flight loads', async () => {
      const time = clock()
      const cache = new TenantAccessCache<Facts>({ ttlMs: 30_000, now: time.now })

      await cache.resolve('alice', async () => facts('alice', 1))
      let release: (value: Facts) => void = () => undefined
      const inflight = cache.resolve(
        'bob',
        () =>
          new Promise<Facts>((resolve) => {
            release = resolve
          })
      )

      cache.invalidateAll()
      release(facts('bob', 1))
      await inflight

      const aliceLoad = vi.fn(async () => facts('alice', 2))
      const bobLoad = vi.fn(async () => facts('bob', 2))
      await expect(cache.resolve('alice', aliceLoad)).resolves.toEqual(facts('alice', 2))
      await expect(cache.resolve('bob', bobLoad)).resolves.toEqual(facts('bob', 2))
      expect(aliceLoad).toHaveBeenCalledTimes(1)
      expect(bobLoad).toHaveBeenCalledTimes(1)
    })
  })

  describe('single-flight loading', () => {
    it('collapses a concurrent burst for one key into a single load', async () => {
      const time = clock()
      const cache = new TenantAccessCache<Facts>({ ttlMs: 30_000, now: time.now })

      let release: (value: Facts) => void = () => undefined
      const load = vi.fn(
        () =>
          new Promise<Facts>((resolve) => {
            release = resolve
          })
      )

      // A page view fans out into 17 authenticated calls against a cold cache.
      const burst = Promise.all(Array.from({ length: 17 }, () => cache.resolve('alice', load)))
      release(facts('alice'))
      const results = await burst

      expect(load).toHaveBeenCalledTimes(1)
      expect(results.every((r) => r.owner === 'alice')).toBe(true)
    })

    it('does not cache a failed load, and lets the next caller retry', async () => {
      const time = clock()
      const cache = new TenantAccessCache<Facts>({ ttlMs: 30_000, now: time.now })

      await expect(
        cache.resolve('alice', async () => {
          throw new Error('database unavailable')
        })
      ).rejects.toThrow('database unavailable')

      const load = vi.fn(async () => facts('alice'))
      await expect(cache.resolve('alice', load)).resolves.toEqual(facts('alice'))
      expect(load).toHaveBeenCalledTimes(1)
    })
  })
})
