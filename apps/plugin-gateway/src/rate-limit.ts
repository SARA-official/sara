/**
 * In-memory token bucket per client key. Memory is bounded: when the table is full, the oldest
 * bucket is evicted, which can only ever grant an evicted client a fresh burst — the table cannot
 * be grown without limit by an attacker rotating keys.
 */
export class TokenBucketLimiter {
  readonly #burst: number
  readonly #perSecond: number
  readonly #maxKeys: number
  readonly #buckets = new Map<string, { tokens: number; updatedAt: number }>()

  constructor(burst: number, perSecond: number, maxKeys = 10_000) {
    this.#burst = burst
    this.#perSecond = perSecond
    this.#maxKeys = maxKeys
  }

  /** Take one token. Returns 0 when allowed, otherwise the whole seconds until the next token. */
  take(key: string, nowMs: number): number {
    let bucket = this.#buckets.get(key)
    if (bucket === undefined) {
      if (this.#buckets.size >= this.#maxKeys) {
        const oldest = this.#buckets.keys().next()
        if (!oldest.done) this.#buckets.delete(oldest.value)
      }
      bucket = { tokens: this.#burst, updatedAt: nowMs }
    } else {
      this.#buckets.delete(key)
      const elapsed = Math.max(0, nowMs - bucket.updatedAt) / 1000
      bucket.tokens = Math.min(this.#burst, bucket.tokens + elapsed * this.#perSecond)
      bucket.updatedAt = nowMs
    }
    this.#buckets.set(key, bucket)
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1
      return 0
    }
    return Math.max(1, Math.ceil((1 - bucket.tokens) / this.#perSecond))
  }

  get size(): number {
    return this.#buckets.size
  }
}
