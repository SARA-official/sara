import { createHash, createHmac } from 'node:crypto'
import type { KnowledgeAtomicReadResult, KnowledgeDevelopmentLiteralBasis } from './KnowledgeAtomicReadGateway'

/**
 * Infra-only cache for the compact Development literal basis snapshot.
 *
 * The snapshot stores no delivered payload (no value/qualifiers/source rows):
 * only the admitted order/count basis plus the compact annotations/grouping/
 * notice metadata needed to project a delivered page. The cache key is
 * tenant/user/query/sourceState/delivery revision bound. Eviction, TTL, a
 * Redis outage or a corrupt/stale entry only causes a full recomputation; it
 * never shortens `orderedRefs`/`total` or any delivered page.
 */
export type DevelopmentLiteralBasisSnapshot = KnowledgeDevelopmentLiteralBasis & {
  schema: 1
  /** Revision over query/sourceState/orderedRefs/heads/admissionFailures. */
  basisRevision: string
  /** Cursor revision additionally binding all delivered detail metadata. */
  cursorRevision: string
  textMatches: Record<string, unknown>
  alsoRecordedAs: Record<string, Array<{ ref: string; observed_at: unknown }>>
  currentRefs: string[]
  noticeCounts: { retracted: number; superseded: number }
  ranking?: KnowledgeAtomicReadResult['ranking']
  /** Integrity over the complete compact snapshot including all metadata. */
  integrity?: string
}

export type DevelopmentLiteralBasisCacheKey = {
  tenantId: string
  userId: string
  query: string
  sourceState: string
  /** Delivery revision (source/policy/format/boundary/role), not the basis revision. */
  revision: string
  /** Query-embedding identity: an unavailable/word-only ranking must not reuse another embedding's order. */
  rankingIdentity?: string
}

export interface DevelopmentLiteralBasisRedis {
  get(key: string): Promise<string | null>
  set(key: string, value: string, mode: 'EX', ttlSeconds: number): Promise<unknown>
  del?(key: string): Promise<unknown>
}

export type DevelopmentLiteralBasisRedisProvider =
  | DevelopmentLiteralBasisRedis
  | (() => DevelopmentLiteralBasisRedis | undefined | Promise<DevelopmentLiteralBasisRedis | undefined>)

export type DevelopmentLiteralBasisCacheOptions = {
  redis?: DevelopmentLiteralBasisRedisProvider
  ttlMs?: number
  maxEntries?: number
  maxBytes?: number
  maxEntryBytes?: number
  now?: () => number
  redisTimeoutMs?: number
}

type CacheEntry = { snapshot: DevelopmentLiteralBasisSnapshot; bytes: number; expiresAt: number }

export type DevelopmentLiteralBasisCacheStats = {
  hits: number
  misses: number
  redisHits: number
  writeAttempts: number
  skippedLarge: number
  evictions: number
  redisErrors: number
  corruptEntries: number
}

export function developmentLiteralBasisCacheKey(parts: DevelopmentLiteralBasisCacheKey) {
  return 'sara:devliteral:basis:v1:' + createHash('sha256').update(JSON.stringify([
    parts.tenantId, parts.userId, parts.query, parts.sourceState, parts.revision, parts.rankingIdentity ?? null,
  ])).digest('hex')
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  return '{' + Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, entry]) => JSON.stringify(key) + ':' + canonicalJson(entry)).join(',') + '}'
}

function cacheIntegrityKey(): Buffer {
  const material = process.env.JWT_SECRET || process.env.SUPABASE_JWT_SECRET
    || process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (material.length < 32) throw new Error('Development literal cache integrity secret is not configured.')
  return createHash('sha256').update('sara:devliteral:cache-integrity:v1\0' + material).digest()
}

function snapshotIntegrity(snapshot: Omit<DevelopmentLiteralBasisSnapshot, 'integrity'>): string {
  const { integrity: _integrity, ...rest } = snapshot as DevelopmentLiteralBasisSnapshot
  return createHmac('sha256', cacheIntegrityKey()).update(canonicalJson(rest)).digest('hex')
}

function validMetadata(snapshot: DevelopmentLiteralBasisSnapshot): boolean {
  if (!Array.isArray(snapshot.orderedRefs) || snapshot.orderedRefs.some(ref => typeof ref !== 'string')) return false
  if (snapshot.orderedRefs.length !== new Set(snapshot.orderedRefs).size) return false
  const refSet = new Set(snapshot.orderedRefs)
  if (!snapshot.textMatches || typeof snapshot.textMatches !== 'object' || Array.isArray(snapshot.textMatches)) return false
  const textKeys = Object.keys(snapshot.textMatches)
  if (textKeys.length !== refSet.size || textKeys.some(ref => !refSet.has(ref))) return false
  const kinds = new Set(['direct', 'object', 'linked_evidence', 'contested_context'])
  for (const ref of snapshot.orderedRefs) {
    const match = snapshot.textMatches[ref]
    if (!match || typeof match !== 'object' || Array.isArray(match)) return false
    const candidate = match as { kind?: unknown; matching_replacement_refs?: unknown }
    if (typeof candidate.kind !== 'string' || !kinds.has(candidate.kind)) return false
    if (candidate.matching_replacement_refs !== undefined
      && (!Array.isArray(candidate.matching_replacement_refs)
        || candidate.matching_replacement_refs.some(entry => typeof entry !== 'string'))) return false
  }
  if (!snapshot.alsoRecordedAs || typeof snapshot.alsoRecordedAs !== 'object' || Array.isArray(snapshot.alsoRecordedAs)) return false
  for (const [ref, entries] of Object.entries(snapshot.alsoRecordedAs)) {
    if (!refSet.has(ref) || !Array.isArray(entries) || entries.length === 0) return false
    const seen = new Set<string>()
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || typeof entry.ref !== 'string'
        || !(typeof entry.observed_at === 'string' || entry.observed_at === null || entry.observed_at === undefined)
        || seen.has(entry.ref) || entry.ref === ref || refSet.has(entry.ref)) return false
      seen.add(entry.ref)
    }
  }
  if (!Array.isArray(snapshot.currentRefs) || snapshot.currentRefs.some(ref => typeof ref !== 'string')
    || snapshot.currentRefs.length !== new Set(snapshot.currentRefs).size) return false
  if (!snapshot.noticeCounts || typeof snapshot.noticeCounts !== 'object'
    || !Number.isSafeInteger(snapshot.noticeCounts.retracted) || snapshot.noticeCounts.retracted < 0
    || !Number.isSafeInteger(snapshot.noticeCounts.superseded) || snapshot.noticeCounts.superseded < 0
    || snapshot.noticeCounts.retracted + snapshot.noticeCounts.superseded > snapshot.total) return false
  if (snapshot.ranking !== undefined) {
    const ranking = snapshot.ranking as { semanticAvailable?: unknown; indexedCount?: unknown; eligibleCount?: unknown; limitations?: unknown }
    if (!ranking || typeof ranking !== 'object' || typeof ranking.semanticAvailable !== 'boolean'
      || !Number.isSafeInteger(ranking.indexedCount) || !Number.isSafeInteger(ranking.eligibleCount)
      || !Array.isArray(ranking.limitations) || ranking.limitations.some(line => typeof line !== 'string')) return false
  }
  if (!snapshot.sourceState || typeof snapshot.sourceState !== 'object') return false
  if (!snapshot.textFilter || typeof snapshot.textFilter !== 'object') return false
  if (!Array.isArray(snapshot.heads) || snapshot.heads.some(head => !Array.isArray(head) || head.length !== 4
    || typeof head[0] !== 'string' || head[1] !== null && typeof head[1] !== 'string'
    || head[2] !== null && !Number.isSafeInteger(head[2])
    || head[3] !== null && typeof head[3] !== 'string')) return false
  if (snapshot.admissionFailures === null || typeof snapshot.admissionFailures !== 'object'
    || Array.isArray(snapshot.admissionFailures)
    || Object.values(snapshot.admissionFailures).some(count => !Number.isSafeInteger(count) || count < 0)) return false
  if (!Array.isArray(snapshot.rejectedRefs) || snapshot.rejectedRefs.some(ref => typeof ref !== 'string')) return false
  return true
}

function validSnapshot(value: unknown): value is DevelopmentLiteralBasisSnapshot {
  if (!value || typeof value !== 'object') return false
  const snapshot = value as Partial<DevelopmentLiteralBasisSnapshot>
  if (!(snapshot.schema === 1 && typeof snapshot.basisRevision === 'string'
    && typeof snapshot.query === 'string' && Array.isArray(snapshot.orderedRefs)
    && typeof snapshot.total === 'number' && snapshot.total === snapshot.orderedRefs.length
    && typeof snapshot.examined === 'number' && typeof snapshot.omitted === 'number'
    && typeof snapshot.cursorRevision === 'string'
    && typeof snapshot.integrity === 'string')) return false
  if (!validMetadata(snapshot as DevelopmentLiteralBasisSnapshot)) return false
  try {
    return snapshot.integrity === snapshotIntegrity(snapshot as DevelopmentLiteralBasisSnapshot)
  } catch {
    return false
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DEVLITERAL_CACHE_TIMEOUT')), ms)
    promise.then(value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) })
  })
}

export class DevelopmentLiteralBasisCache {
  private readonly redis?: DevelopmentLiteralBasisRedisProvider
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly maxEntryBytes: number
  private readonly now: () => number
  private readonly redisTimeoutMs: number
  private readonly lru = new Map<string, CacheEntry>()
  private bytes = 0
  private readonly counters: DevelopmentLiteralBasisCacheStats = {
    hits: 0, misses: 0, redisHits: 0, writeAttempts: 0, skippedLarge: 0,
    evictions: 0, redisErrors: 0, corruptEntries: 0,
  }

  constructor(options: DevelopmentLiteralBasisCacheOptions = {}) {
    this.redis = options.redis
    this.ttlMs = options.ttlMs ?? 10 * 60_000
    this.maxEntries = options.maxEntries ?? 64
    this.maxBytes = options.maxBytes ?? 32 * 1024 * 1024
    this.maxEntryBytes = options.maxEntryBytes ?? 8 * 1024 * 1024
    this.now = options.now ?? Date.now
    this.redisTimeoutMs = options.redisTimeoutMs ?? 250
  }

  stats() { return { ...this.counters, entries: this.lru.size, bytes: this.bytes } }
  clearLocal() { this.lru.clear(); this.bytes = 0 }

  private remove(key: string) {
    const entry = this.lru.get(key)
    if (!entry) return
    this.lru.delete(key)
    this.bytes -= entry.bytes
  }

  private touch(key: string, entry: CacheEntry) {
    this.lru.delete(key)
    this.lru.set(key, entry)
  }

  private putLocal(key: string, snapshot: DevelopmentLiteralBasisSnapshot, bytes: number) {
    this.remove(key)
    while (this.lru.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
      const oldest = this.lru.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.remove(oldest)
      this.counters.evictions++
    }
    this.lru.set(key, { snapshot, bytes, expiresAt: this.now() + this.ttlMs })
    this.bytes += bytes
  }

  private async redisClient(): Promise<DevelopmentLiteralBasisRedis | undefined> {
    if (!this.redis) return undefined
    try {
      return typeof this.redis === 'function' ? await this.redis() : this.redis
    } catch {
      this.counters.redisErrors++
      return undefined
    }
  }

  async get(parts: DevelopmentLiteralBasisCacheKey): Promise<DevelopmentLiteralBasisSnapshot | undefined> {
    const key = developmentLiteralBasisCacheKey(parts)
    const local = this.lru.get(key)
    if (local) {
      if (local.expiresAt > this.now()) {
        const snapshot = validSnapshot(local.snapshot) ? local.snapshot : undefined
        if (snapshot) {
          this.touch(key, local)
          this.counters.hits++
          return snapshot
        }
        this.remove(key)
        this.counters.corruptEntries++
      } else {
        this.remove(key)
      }
    }
    this.counters.misses++
    const redis = await this.redisClient()
    if (!redis) return undefined
    try {
      const encoded = await withTimeout(Promise.resolve(redis.get(key)), this.redisTimeoutMs)
      if (encoded === null || encoded === undefined) return undefined
      const snapshot = JSON.parse(encoded) as unknown
      if (!validSnapshot(snapshot)) {
        this.counters.corruptEntries++
        await withTimeout(Promise.resolve(redis.del?.(key) ?? undefined), this.redisTimeoutMs).catch(() => undefined)
        return undefined
      }
      const bytes = Buffer.byteLength(encoded, 'utf8')
      if (bytes <= this.maxEntryBytes) this.putLocal(key, snapshot, bytes)
      this.counters.redisHits++
      return snapshot
    } catch {
      this.counters.redisErrors++
      return undefined
    }
  }

  async set(parts: DevelopmentLiteralBasisCacheKey, snapshot: DevelopmentLiteralBasisSnapshot) {
    const key = developmentLiteralBasisCacheKey(parts)
    this.counters.writeAttempts++
    let encoded: string
    let sealed: DevelopmentLiteralBasisSnapshot
    try {
      sealed = { ...snapshot, integrity: snapshotIntegrity(snapshot) }
      if (!validSnapshot(sealed)) {
        this.counters.corruptEntries++
        return
      }
      encoded = JSON.stringify(sealed)
    } catch {
      this.counters.redisErrors++
      return
    }
    const bytes = Buffer.byteLength(encoded, 'utf8')
    if (bytes > this.maxEntryBytes) {
      this.counters.skippedLarge++
      return
    }
    this.putLocal(key, sealed, bytes)
    const redis = await this.redisClient()
    if (!redis) return
    try {
      await withTimeout(Promise.resolve(redis.set(key, encoded, 'EX', Math.max(1, Math.ceil(this.ttlMs / 1000)))),
        this.redisTimeoutMs)
    } catch {
      this.counters.redisErrors++
    }
  }

  async delete(parts: DevelopmentLiteralBasisCacheKey) {
    const key = developmentLiteralBasisCacheKey(parts)
    this.remove(key)
    const redis = await this.redisClient()
    if (!redis?.del) return
    try {
      await withTimeout(Promise.resolve(redis.del(key)), this.redisTimeoutMs)
    } catch {
      this.counters.redisErrors++
    }
  }
}

let defaultCache: DevelopmentLiteralBasisCache | undefined

export function getDevelopmentLiteralBasisCache(): DevelopmentLiteralBasisCache {
  if (!defaultCache) {
    defaultCache = new DevelopmentLiteralBasisCache({
      // Production Redis is the existing Core connection; tests without a URL stay in-process.
      redis: async () => {
        if (!process.env.REDIS_URL) return undefined
        const { getRedisConnection } = await import('../../config/redis')
        return getRedisConnection() as unknown as DevelopmentLiteralBasisRedis
      },
    })
  }
  return defaultCache
}

/** Tests only: a fresh module-level cache (focused integration/unit tests). */
export function resetDevelopmentLiteralBasisCacheForTests() {
  defaultCache = undefined
}
