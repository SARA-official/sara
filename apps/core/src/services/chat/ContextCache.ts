/**
 * Context Cache
 *
 * Redis-based caching layer for resolved context bundles.
 * Improves performance by avoiding redundant database queries.
 *
 * Cache Strategy:
 * - Legacy key: `context:legacy:v1:{tenant_id}:{context_type}:{context_id}:{mode}`
 * - Atomic key: exact user, policy, cohort, rollout, and generation scope
 * - TTL: 300 seconds (5 minutes)
 * - Debounce: Snapshot refresh prevented for 60 seconds
 */

import { createHash } from 'node:crypto'

import { redisService } from '../RedisService'
import { ResolvedContextBundle, ContextType, ContextMode } from './types'

export const CONTEXT_CACHE_ENTRY_SCHEMA = 'sara.chat-context-cache-entry.v2' as const

export interface LegacyContextCacheKey {
  kind: 'legacy'
  tenant_id: string
  context_type: ContextType
  context_id: string | null
  mode: ContextMode
}

export interface AtomicContextCacheKey {
  kind: 'atomic'
  tenant_id: string
  user_id: string | null
  context_type: ContextType
  context_id: string | null
  mode: ContextMode
  visibility_scope_hash: string
  visibility_policy_hash: string
  cohort: 'control' | 'canary'
  request_hash: string
  unit_set_hash: string
  prepared_generation_ref: string
  route: Readonly<{
    cell_id: string
    consumer_key: string
    object_family: string
    profile_key: string
    label_key: string
    source_class: string
    capability_id: string
    capability_version: string
    primary_read: 'legacy' | 'atomic'
    shadow_read_enabled: boolean
    fallback_allowed: boolean
    rollout_stage: string
    rollout_state: string
    rollout_decision_id: string | null
    rollout_decision_revision: string | null
    consumer_read_enabled: boolean
    emergency_disabled: boolean
  }>
}

export type ContextCacheKey = LegacyContextCacheKey | AtomicContextCacheKey

export interface CacheEntry {
  schema: typeof CONTEXT_CACHE_ENTRY_SCHEMA
  kind: ContextCacheKey['kind']
  scope_hash: string
  atomic_scope: AtomicContextCacheKey | null
  bundle: ResolvedContextBundle
  cached_at: Date | string
  hit_count: number
}

export interface ContextCacheClient {
  get(key: Readonly<ContextCacheKey>): Promise<ResolvedContextBundle | null>
  set(key: Readonly<ContextCacheKey>, bundle: ResolvedContextBundle): Promise<void>
}

function stableHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/**
 * Context Cache Service
 *
 * Manages Redis caching for context resolution results.
 */
export class ContextCache {
  private readonly CACHE_TTL = 300 // 5 minutes
  private readonly DEBOUNCE_TTL = 60 // 1 minute

  /**
   * Generate cache key
   *
   * @param tenantId - Tenant ID
   * @param contextType - Context type
   * @param contextId - Context ID (null for NONE type)
   * @param mode - Context mode
   * @returns Cache key
   */
  private generateKey(input: Readonly<ContextCacheKey>): string {
    const contextPart = input.context_id || 'none'
    if (input.kind === 'legacy') {
      return `context:legacy:v1:${input.tenant_id}:${input.context_type}:${contextPart}:${input.mode}`
    }
    return `context:atomic:v1:${input.tenant_id}:${input.context_type}:${contextPart}:${input.mode}:${stableHash(input)}`
  }

  /**
   * Generate debounce key for snapshot refresh
   *
   * @param tenantId - Tenant ID
   * @param entityType - Entity type
   * @param entityId - Entity ID
   * @returns Debounce key
   */
  private generateDebounceKey(tenantId: string, entityType: ContextType, entityId: string): string {
    return `snapshot_debounce:${tenantId}:${entityType}:${entityId}`
  }

  /**
   * Get cached context bundle
   *
   * @param tenantId - Tenant ID
   * @param contextType - Context type
   * @param contextId - Context ID
   * @param mode - Context mode
   * @returns Cached bundle or null
   */
  async get(input: Readonly<ContextCacheKey>): Promise<ResolvedContextBundle | null> {
    try {
      const redis = redisService.getRedis()
      const key = this.generateKey(input)
      const cached = await redis.get(key)

      if (!cached) {
        return null
      }

      const entry = JSON.parse(cached) as CacheEntry
      const scopeHash = stableHash(input)
      if (
        entry.schema !== CONTEXT_CACHE_ENTRY_SCHEMA ||
        entry.kind !== input.kind ||
        entry.scope_hash !== scopeHash ||
        (input.kind === 'atomic' && JSON.stringify(entry.atomic_scope) !== JSON.stringify(input))
      ) {
        return null
      }
      entry.hit_count++

      // Update hit count asynchronously
      redis.set(key, JSON.stringify(entry), 'EX', this.CACHE_TTL).catch(() => {})

      return {
        ...entry.bundle,
        metadata: {
          ...entry.bundle.metadata,
          resolved_at: new Date(String(entry.bundle.metadata.resolved_at)),
          cache_hit: true,
        },
      }
    } catch (error) {
      console.error('[ContextCache] Error getting cache:', error)
      return null
    }
  }

  /**
   * Set cached context bundle
   *
   * @param tenantId - Tenant ID
   * @param contextType - Context type
   * @param contextId - Context ID
   * @param mode - Context mode
   * @param bundle - Bundle to cache
   */
  async set(input: Readonly<ContextCacheKey>, bundle: ResolvedContextBundle): Promise<void> {
    try {
      const redis = redisService.getRedis()
      const key = this.generateKey(input)
      const entry: CacheEntry = {
        schema: CONTEXT_CACHE_ENTRY_SCHEMA,
        kind: input.kind,
        scope_hash: stableHash(input),
        atomic_scope: input.kind === 'atomic' ? { ...input, route: { ...input.route } } : null,
        bundle,
        cached_at: new Date().toISOString(),
        hit_count: 0,
      }

      await redis.set(key, JSON.stringify(entry), 'EX', this.CACHE_TTL)
    } catch (error) {
      console.error('[ContextCache] Error setting cache:', error)
    }
  }

  /**
   * Invalidate cache for a specific context
   *
   * @param tenantId - Tenant ID
   * @param contextType - Context type
   * @param contextId - Context ID
   */
  async invalidate(tenantId: string, contextType: ContextType, contextId: string): Promise<void> {
    try {
      const redis = redisService.getRedis()
      // Invalidate all modes for this context
      const modes = [ContextMode.STANDARD, ContextMode.EXTENDED, ContextMode.MINIMAL]

      await Promise.all(
        modes.map((mode) => {
          const key = this.generateKey({
            kind: 'legacy',
            tenant_id: tenantId,
            context_type: contextType,
            context_id: contextId,
            mode,
          })
          return redis.del(key)
        })
      )
      const atomicKeys = await redis.keys(
        `context:atomic:v1:${tenantId}:${contextType}:${contextId}:*`
      )
      if (atomicKeys.length > 0) await Promise.all(atomicKeys.map((key) => redis.del(key)))
    } catch (error) {
      console.error('[ContextCache] Error invalidating cache:', error)
    }
  }

  /**
   * Check if snapshot refresh is debounced
   *
   * @param tenantId - Tenant ID
   * @param entityType - Entity type
   * @param entityId - Entity ID
   * @returns true if refresh is debounced (should skip)
   */
  async isRefreshDebounced(
    tenantId: string,
    entityType: ContextType,
    entityId: string
  ): Promise<boolean> {
    try {
      const redis = redisService.getRedis()
      const key = this.generateDebounceKey(tenantId, entityType, entityId)
      const exists = await redis.exists(key)
      return exists > 0
    } catch (error) {
      console.error('[ContextCache] Error checking debounce:', error)
      return false
    }
  }

  /**
   * Set debounce flag for snapshot refresh
   *
   * @param tenantId - Tenant ID
   * @param entityType - Entity type
   * @param entityId - Entity ID
   */
  async setRefreshDebounce(
    tenantId: string,
    entityType: ContextType,
    entityId: string
  ): Promise<void> {
    try {
      const redis = redisService.getRedis()
      const key = this.generateDebounceKey(tenantId, entityType, entityId)
      await redis.set(key, '1', 'EX', this.DEBOUNCE_TTL)
    } catch (error) {
      console.error('[ContextCache] Error setting debounce:', error)
    }
  }

  /**
   * Clear all cache for a tenant
   *
   * @param tenantId - Tenant ID
   */
  async clearTenant(tenantId: string): Promise<void> {
    try {
      const redis = redisService.getRedis()
      const keyGroups = await Promise.all([
        redis.keys(`context:legacy:v1:${tenantId}:*`),
        redis.keys(`context:atomic:v1:${tenantId}:*`),
        redis.keys(`context:${tenantId}:*`),
      ])
      const keys = [...new Set(keyGroups.flat())]

      if (keys.length > 0) {
        await Promise.all(keys.map((key) => redis.del(key)))
      }
    } catch (error) {
      console.error('[ContextCache] Error clearing tenant cache:', error)
    }
  }

  /**
   * Get cache statistics
   *
   * @param tenantId - Tenant ID
   * @returns Cache stats
   */
  async getStats(tenantId: string): Promise<{
    total_keys: number
    sample_entries: CacheEntry[]
  }> {
    try {
      const redis = redisService.getRedis()
      const keyGroups = await Promise.all([
        redis.keys(`context:legacy:v1:${tenantId}:*`),
        redis.keys(`context:atomic:v1:${tenantId}:*`),
      ])
      const keys = [...new Set(keyGroups.flat())]

      const sample_entries: CacheEntry[] = []

      // Sample up to 10 entries
      for (const key of keys.slice(0, 10)) {
        const cached = await redis.get(key)
        if (cached) {
          sample_entries.push(JSON.parse(cached))
        }
      }

      return {
        total_keys: keys.length,
        sample_entries,
      }
    } catch (error) {
      console.error('[ContextCache] Error getting stats:', error)
      return {
        total_keys: 0,
        sample_entries: [],
      }
    }
  }
}

// Export singleton instance
export const contextCache = new ContextCache()
