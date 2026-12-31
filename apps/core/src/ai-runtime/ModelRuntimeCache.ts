import { Kysely } from 'kysely'
import { serialize } from 'node:v8'
import { createHash } from 'node:crypto'
import { env } from '../config/env'
import { loadRuntimeConfigurationRevision } from './RuntimeConfigurationRevision'
import { getDatabaseTenantContext, type DatabaseTenantContext } from '../services/DatabaseTenantContext'
import { currentStepTimingsSnapshot, recordStepTiming } from '../ai-employees/canonical/runtime/stepTimings'

// CPU diagnostics must not charge async crypto worker threads to the event-loop caller.
// Node20 remains supported; omit CPU samples there instead of inventing a zero.
const threadCpuUsage = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage.bind(process) : undefined

type Domain = 'profile' | 'credential' | 'endpoint' | 'runtime' | 'chat_constants' | 'chat_user_context'
type Entry = { revision: string; expiresAt: number; value: unknown; shared: boolean }
type TraceCategory = 'connector_overview' | 'utility_settings' | 'personality' | 'model_selection' | 'chat_user_context'

function traceCategory(domain: Domain, key: unknown): TraceCategory | undefined {
  if (domain === 'chat_user_context') return 'chat_user_context'
  if (domain === 'profile' || domain === 'runtime') return 'model_selection'
  if (domain !== 'chat_constants') return undefined
  if (key === 'uconnector_catalog') return 'connector_overview'
  if (key === 'ai_runtime_settings') return 'utility_settings'
  if (key === 'chat_behavior' || (Array.isArray(key) && key[0] === 'active_owner_prefix')) return 'personality'
  return undefined
}

function recordCacheRead(category: TraceCategory | undefined, hit: boolean, validations = 0, joined = false): Record<string, number> | undefined {
  if (!category) return
  const previous = currentStepTimingsSnapshot()
  // Only fixed category names and numeric counts enter runtime_timings, never cache keys/values.
  for (const [metric, count] of Object.entries({ hit: hit ? 1 : 0, miss: hit ? 0 : 1, source_loader_calls: hit ? 0 : 1, validation_calls: validations, singleflight_join: joined ? 1 : 0 })) {
    const key = `runtime_cache.${category}.${metric}`
    recordStepTiming(key, (previous[key] ?? 0) + count)
  }
  return previous
}

// Fixed numeric diagnostics only; no actor, cache key, DATA or revision value is emitted.
function recordUserContextMissReason(category: TraceCategory | undefined,
  reason: 'bypass' | 'key_unserializable' | 'absent' | 'revision_changed' | 'expired' |
    'validation_rejected' | 'not_published_revision_changed'): void {
  if (category !== 'chat_user_context') return
  const metric = `runtime_cache.chat_user_context.miss_reason_${reason}`
  const previous = currentStepTimingsSnapshot()
  recordStepTiming(metric, (previous[metric] ?? 0) + 1)
}

/** Diagnostic fingerprints only: never emit identity, binding DATA, credentials or revisions. */
function debugCacheMiss(tenantId: string, actor: DatabaseTenantContext | null,
  domain: Domain, key: unknown, reason: string): void {
  const hashes = Object.fromEntries(Object.entries({
    tenantId, userId: actor?.userId, tenantRole: actor?.tenantRole,
    isPlatformAdmin: actor?.isPlatformAdmin,
    canonicalAgentOperation: actor?.canonicalAgentOperation, domain, key,
  }).map(([name, value]) => {
    let bytes: Buffer
    try { bytes = serialize(value) }
    catch { bytes = serialize('unserializable') }
    return [name, createHash('sha256').update(bytes).digest('hex')]
  }))
  console.debug('[ModelRuntimeCache key miss]', JSON.stringify({ reason, hashes }))
}

/** Object.freeze does not protect Date/Map/Set internals. Those retain isolated copies. */
function freezePlainData(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === null || typeof value !== 'object') return true
  if (seen.has(value)) return true
  const prototype = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false
  seen.add(value)
  let plain = true
  for (const child of Object.values(value)) if (!freezePlainData(child, seen)) plain = false
  Object.freeze(value)
  return plain
}

/** Configuration and actor-bound Chat DATA. No Redis or cached authorization decisions. */
export class ModelRuntimeCache {
  private readonly entries = new WeakMap<object, Map<string, Entry>>()
  private readonly pending = new WeakMap<object, Map<string, Promise<Entry>>>()

  constructor(private readonly revision = (db: Kysely<any>, tenantId: string, domain: Domain, fresh = false) =>
    loadRuntimeConfigurationRevision(db, tenantId,
      domain === 'chat_constants' || domain === 'chat_user_context' ? domain : 'model', { fresh })) {}

  async read<T>(input: {
    db: Kysely<any>
    tenantId: string
    domain: Domain
    key: unknown
    load: () => Promise<T>
    valid?: (value: T) => boolean | Promise<boolean>
  }): Promise<T> {
    const category = traceCategory(input.domain, input.key)
    let validations = 0
    let validationCpuMicros = 0
    const validate = async (value: T): Promise<boolean> => {
      if (!input.valid) return true
      validations = 1
      // Measure synchronous validation work without charging another async request's CPU.
      const start = threadCpuUsage?.()
      const decision = input.valid(value)
      const elapsed = start ? threadCpuUsage!(start) : undefined
      if (elapsed) validationCpuMicros += elapsed.user + elapsed.system
      return decision
    }
    const load = () => {
      recordCacheRead(category, false, validations)
      return input.load()
    }
    const actor = getDatabaseTenantContext()
    const recordMiss = (reason: Parameters<typeof recordUserContextMissReason>[1]) => {
      recordUserContextMissReason(category, reason)
      debugCacheMiss(input.tenantId, actor, input.domain, input.key, reason)
    }
    // One environment setting owns the configuration-cache lifetime and its 60s rollback.
    const ttl = env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS
    // Transaction snapshots must never populate a process-wide cache, nor may a cached result
    // bypass a different tenant scope. Test/injected lightweight repositories stay uncached.
    if (ttl === 0 || !(input.db instanceof Kysely) || input.db.isTransaction ||
      (actor?.tenantId && actor.tenantId !== input.tenantId)) {
      recordMiss('bypass')
      return load()
    }
    let entries = this.entries.get(input.db)
    if (!entries) this.entries.set(input.db, entries = new Map())
    let key: string
    try {
      // Preserve undefined state overrides, Dates and other binding inputs JSON would conflate.
      // Dispatch/lease identities vary per run; cached DATA is bound to the authenticated
      // tenant/user/role/admin only. Fresh valid callbacks still own every authority decision.
      key = serialize([input.tenantId, actor?.userId, actor?.tenantRole,
        actor?.isPlatformAdmin, input.domain, input.key]).toString('base64')
    } catch {
      recordMiss('key_unserializable')
      return load()
    }
    // A healthy commit-notification listener reuses actor-bound epoch DATA across requests.
    // Fresh credential/policy valid callbacks remain outside that memo and fail closed.
    const revision = await this.revision(input.db, input.tenantId, input.domain)
    const now = Date.now()
    const cached = entries.get(key)
    if (!cached) recordMiss('absent')
    else if (cached.revision !== revision) recordMiss('revision_changed')
    else if (cached.expiresAt <= now) recordMiss('expired')
    let reusable = !!cached && cached.revision === revision && cached.expiresAt > now
    if (reusable && input.valid) {
      // Fresh authority reads are separate from cached DATA loader reads.
      reusable = await validate(cached!.value as T)
      if (!reusable) recordMiss('validation_rejected')
    }
    const deliver = (entry: Entry, joined = false): T => {
      const cpu = threadCpuUsage?.()
      const value = (entry.shared ? entry.value : structuredClone(entry.value)) as T
      const previous = recordCacheRead(category, true, validations, joined)
      if (category === 'chat_user_context' && cpu) {
        const elapsed = threadCpuUsage!(cpu)
        const metric = 'runtime_cache.chat_user_context.hit_cpu_max_ms'
        recordStepTiming(metric, Math.max(previous?.[metric] ?? 0, (elapsed.user + elapsed.system + validationCpuMicros) / 1000))
      }
      if (category === 'chat_user_context') recordStepTiming('runtime_cache.chat_user_context.hit_cpu_supported', threadCpuUsage ? 1 : 0)
      return value
    }
    if (reusable) return deliver(cached!)
    entries.delete(key)
    let pending = this.pending.get(input.db)
    if (!pending) this.pending.set(input.db, pending = new Map())
    // Database, tenant, authenticated actor, domain, inputs AND generation fence each flight.
    const flightKey = serialize([key, revision]).toString('base64')
    const previous = pending.get(flightKey)
    if (previous) {
      const result = await previous
      // A different caller may have binding conditions or need a fresh credential/policy
      // allow/deny read. Sharing DATA must never share that caller's authority decision.
      if (result.value !== undefined && result.revision === revision &&
          revision === await this.revision(input.db, input.tenantId, input.domain)) {
        if (await validate(result.value as T)) return deliver(result, true)
      }
      // Undefined is a non-caching result (e.g. loadIfMissing:false), not a negative result
      // that can suppress another caller's loader. Invalid conditions load independently.
      return this.read(input)
    }
    const flight = (async (): Promise<Entry> => {
      const value = await load()
      // The existing healthy LISTEN memo answers this check without another SQL read.
      // An invalidation, expired boundary or lost transport still forces authority SQL.
      const unchanged = revision === await this.revision(input.db, input.tenantId, input.domain)
      if (value !== undefined && !unchanged) recordMiss('not_published_revision_changed')
      const snapshot = value === undefined ? undefined : structuredClone(value)
      const largeData = input.domain === 'chat_user_context' ||
        (input.domain === 'chat_constants' && input.key === 'uconnector_catalog')
      // The configured reuse lifetime starts when the completed snapshot is published.
      // A slow loader must not install a snapshot whose TTL has already elapsed.
      const shared = largeData && freezePlainData(snapshot)
      const publishedAt = Date.now()
      const entry: Entry = { revision: unchanged ? revision : '', expiresAt: publishedAt + ttl,
        value: snapshot, shared }
      if (value !== undefined && unchanged) {
        for (const [oldKey, old] of entries) if (old.expiresAt <= publishedAt) entries.delete(oldKey)
        // Eviction only recomputes DATA; it never hides a result or drops an authority check.
        while (entries.size >= 256) entries.delete(entries.keys().next().value!)
        entries.set(key, entry)
      }
      return entry
    })()
    pending.set(flightKey, flight)
    try {
      const result = await flight
      // Large DATA is isolated/frozen once, including for its first consumer. Small or
      // exotic values preserve the previous mutable-copy contract.
      return (result.shared ? result.value : structuredClone(result.value)) as T
    } finally {
      if (pending.get(flightKey) === flight) pending.delete(flightKey)
    }
  }
}

export const modelRuntimeCache = new ModelRuntimeCache()
