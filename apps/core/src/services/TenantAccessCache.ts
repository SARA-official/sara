/**
 * Tenant Access Cache
 *
 * Short-lived, in-process cache for the two facts that decide a caller's tenant
 * access: whether the caller is a platform admin, and which tenants the caller is
 * a member of. Every authenticated request needs both, and before this cache both
 * were read from the database on every single request.
 *
 * Deliberate design constraints, because this sits on an access-control path:
 *
 * - The cache key is the subject id and nothing else. A user id cannot address
 *   another user's entry, so cross-user leakage is impossible by construction
 *   rather than by convention.
 * - Only the raw membership facts are cached. Tenant selection, the platform-admin
 *   escalation branch and the "requested tenant is not available to this user"
 *   rejection all still run on every request, against the cached facts. The cache
 *   never decides an outcome; it only supplies the inputs.
 * - Expiry is absolute from the moment the entry was stored, and it is checked on
 *   read. A long-running process cannot keep serving a revoked membership: the
 *   entry stops being served the instant it is older than the TTL, with no timer,
 *   sweeper or liveness assumption involved.
 * - Time is read from a monotonic source, so a backwards wall-clock adjustment
 *   cannot silently extend a TTL.
 * - Entries can be dropped by key at any time via `invalidateUser`, which is the
 *   hook a membership or role write uses to make a change take effect immediately
 *   instead of waiting out the TTL.
 *
 * Nothing here is tenant-scoped state: an entry is a user's own membership list,
 * so it cannot carry one tenant's data into another tenant's request.
 */

import { performance } from 'node:perf_hooks'

export interface TenantAccessCacheOptions {
  /** Absolute lifetime of an entry, in milliseconds. `0` disables caching entirely. */
  ttlMs: number
  /** Hard bound on retained entries so a long-lived process cannot grow without limit. */
  maxEntries?: number
  /** Monotonic millisecond clock. Injectable for tests. */
  now?: () => number
}

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

interface InflightEntry<T> {
  promise: Promise<T>
}

/** Identifies the invalidation state a load started from. */
interface LoadStamp {
  epoch: number
  generation: number
}

export interface TenantAccessCacheStats {
  hits: number
  misses: number
  loads: number
  coalesced: number
  invalidations: number
  entries: number
}

const DEFAULT_MAX_ENTRIES = 5_000

function monotonicNow(): number {
  return performance.now()
}

/**
 * A keyed, TTL-bounded, explicitly invalidatable cache with single-flight loading.
 *
 * Single-flight matters as much as the TTL here: one page view fans out into more
 * than a dozen authenticated calls that all arrive within a few hundred
 * milliseconds. Without coalescing, a cold cache would still let every one of them
 * issue its own pair of queries before the first result was stored.
 */
export class TenantAccessCache<T> {
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly now: () => number

  private readonly entries = new Map<string, CacheEntry<T>>()
  private readonly inflight = new Map<string, InflightEntry<T>>()
  /**
   * Bumped whenever a key is invalidated. A load that started before an
   * invalidation must not write its result afterwards, or the invalidation would
   * be silently undone by a read that predates the change it was meant to pick up.
   */
  private readonly generations = new Map<string, number>()
  /**
   * The same guard for `invalidateAll`. A per-key counter cannot cover it: a key
   * that has never been invalidated has no counter to bump, so a load in flight
   * for such a key would write straight through the clear.
   */
  private epoch = 0

  private hits = 0
  private misses = 0
  private loads = 0
  private coalesced = 0
  private invalidations = 0

  constructor(options: TenantAccessCacheOptions) {
    this.ttlMs = Math.max(0, Math.floor(options.ttlMs))
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES))
    this.now = options.now ?? monotonicNow
  }

  get enabled(): boolean {
    return this.ttlMs > 0
  }

  /**
   * Return the cached value for `key`, or load and store it.
   *
   * `load` is invoked at most once per key per in-flight window; concurrent
   * callers for the same key join the same promise.
   */
  async resolve(key: string, load: () => Promise<T>): Promise<T> {
    if (!this.enabled) {
      this.misses += 1
      this.loads += 1
      return load()
    }

    const cached = this.entries.get(key)
    if (cached) {
      if (cached.expiresAt > this.now()) {
        this.hits += 1
        return cached.value
      }
      this.entries.delete(key)
    }

    const pending = this.inflight.get(key)
    if (pending) {
      this.coalesced += 1
      return pending.promise
    }

    this.misses += 1
    this.loads += 1

    const stamp: LoadStamp = { epoch: this.epoch, generation: this.generations.get(key) ?? 0 }
    const promise = load().then((value) => {
      // Drop the result on the floor if the key was invalidated while this load
      // was in flight. The caller that triggered it still gets the value it read;
      // it just does not become the answer for anyone else.
      if (this.isCurrent(key, stamp)) {
        this.store(key, value)
      }
      return value
    })

    const record: InflightEntry<T> = { promise }
    this.inflight.set(key, record)
    promise
      .catch(() => undefined)
      .finally(() => {
        if (this.inflight.get(key) === record) {
          this.inflight.delete(key)
        }
      })

    return promise
  }

  /**
   * Drop the entry for `key` and disown any load already in flight for it.
   *
   * This is the growth path towards invalidation on write: a membership or role
   * change calls this with the affected user id and the next request re-reads,
   * instead of the change waiting out the TTL.
   */
  invalidateUser(key: string): void {
    this.invalidations += 1
    this.entries.delete(key)
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1)
    this.inflight.delete(key)
  }

  /** Drop every entry. Used by tests and by any process-wide access reset. */
  invalidateAll(): void {
    this.invalidations += 1
    this.entries.clear()
    this.inflight.clear()
    this.generations.clear()
    this.epoch += 1
  }

  private isCurrent(key: string, stamp: LoadStamp): boolean {
    return this.epoch === stamp.epoch && (this.generations.get(key) ?? 0) === stamp.generation
  }

  stats(): TenantAccessCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      loads: this.loads,
      coalesced: this.coalesced,
      invalidations: this.invalidations,
      entries: this.entries.size,
    }
  }

  resetStats(): void {
    this.hits = 0
    this.misses = 0
    this.loads = 0
    this.coalesced = 0
    this.invalidations = 0
  }

  private store(key: string, value: T): void {
    this.pruneExpired()
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      // Map iterates in insertion order, so the first key is the oldest write.
      const oldest = this.entries.keys().next()
      if (!oldest.done) {
        this.entries.delete(oldest.value)
      }
    }
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs })
  }

  private pruneExpired(): void {
    const now = this.now()
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key)
      }
    }
  }
}
