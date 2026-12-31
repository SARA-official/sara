import type { VariantBSnapshot } from './onDemandRead'

/**
 * Per-turn prewarm registry for Variant B.
 *
 * The main model request starts immediately. Prewarm runs beside it and writes exactly one
 * explicit snapshot state into this registry. An on-demand read sees preparing until the snapshot
 * is ready, and never mistakes an absent, released, stale or failed snapshot for an empty result.
 */
export interface VariantBPrewarmInput {
  tenantId: string
  threadId: string
  turnId: string
}

export interface VariantBTurnPrewarmEntry {
  key: string
  state: VariantBSnapshot['state']
  snapshot?: VariantBSnapshot
  startedAt: number
  finishedAt?: number
  promise: Promise<VariantBSnapshot>
}

const registry = new Map<string, VariantBTurnPrewarmEntry>()

export function variantBPrewarmKey(input: VariantBPrewarmInput): string {
  return JSON.stringify([input.tenantId, input.threadId, input.turnId])
}

function outageSnapshot(error: unknown): VariantBSnapshot {
  const code = error && typeof error === 'object' && 'code' in error &&
    typeof (error as { code?: unknown }).code === 'string' && /^[A-Z0-9_]{1,80}$/.test((error as { code: string }).code)
    ? (error as { code: string }).code
    : 'VARIANT_B_PREWARM_OUTAGE'
  const message = error instanceof Error && error.message ? error.message : 'prewarm failed'
  return { state: 'outage', error: { code, message, visible: true }, observedAt: new Date().toISOString() }
}

function normalizeSnapshot(value: VariantBSnapshot): VariantBSnapshot {
  return {
    ...value,
    state: value.state ?? 'ready',
    observedAt: value.observedAt ?? new Date().toISOString(),
  }
}

/** Starts prewarm once per turn without awaiting it. Repeated calls share the same promise. */
export function beginVariantBPrewarm(input: {
  key: string
  load: () => Promise<VariantBSnapshot>
}): Promise<VariantBSnapshot> {
  const existing = registry.get(input.key)
  if (existing) return existing.promise
  const entry: VariantBTurnPrewarmEntry = {
    key: input.key,
    state: 'preparing',
    startedAt: Date.now(),
    promise: Promise.resolve({ state: 'preparing' }),
  }
  registry.set(input.key, entry)
  const promise = Promise.resolve()
    .then(() => input.load())
    .then(value => normalizeSnapshot(value), error => outageSnapshot(error))
    .then(snapshot => {
      entry.state = snapshot.state
      entry.snapshot = snapshot
      entry.finishedAt = Date.now()
      return snapshot
    })
  entry.promise = promise
  return promise
}

/** Current snapshot or an explicit preparing state; undefined means no prewarm for this turn. */
export function getVariantBPrewarmSnapshot(key: string): VariantBSnapshot | undefined {
  const entry = registry.get(key)
  if (!entry) return undefined
  if (entry.snapshot) return entry.snapshot
  return { state: entry.state === 'ready' ? 'preparing' : entry.state, observedAt: new Date(entry.startedAt).toISOString() }
}

export function markVariantBPrewarmStale(key: string): void {
  const entry = registry.get(key)
  if (!entry) return
  const stale: VariantBSnapshot = {
    ...(entry.snapshot ?? {}),
    state: 'stale',
    error: { code: 'VARIANT_B_STALE', message: 'snapshot source revision advanced', visible: true },
  }
  entry.state = 'stale'
  entry.snapshot = stale
  entry.promise = Promise.resolve(stale)
}

export function evictVariantBPrewarm(key: string): void {
  const entry = registry.get(key)
  if (!entry) return
  const evicted: VariantBSnapshot = {
    ...(entry.snapshot ?? {}),
    state: 'evicted',
    error: { code: 'VARIANT_B_EVICTED', message: 'snapshot was evicted', visible: true },
  }
  entry.state = 'evicted'
  entry.snapshot = evicted
  entry.promise = Promise.resolve(evicted)
}

/** Releases the per-turn snapshot when the run ends; a later read sees an explicit evicted state. */
export function releaseVariantBPrewarm(key: string): void {
  registry.delete(key)
}

export function resetVariantBPrewarmRegistry(): void {
  registry.clear()
}
