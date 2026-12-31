import { beforeEach, describe, expect, it, vi } from 'vitest'

const redis = vi.hoisted(() => {
  const values = new Map<string, string>()
  return {
    values,
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      values.set(key, value)
      return 'OK'
    }),
    del: vi.fn(async (key: string) => (values.delete(key) ? 1 : 0)),
    keys: vi.fn(async () => [] as string[]),
    exists: vi.fn(async () => 0),
  }
})

vi.mock('../RedisService', () => ({
  redisService: { getRedis: () => redis },
}))

import { ContextCache, type AtomicContextCacheKey } from './ContextCache'
import {
  ClaimSource,
  ContextIntent,
  ContextMode,
  ContextTier,
  ContextType,
  type ResolvedContextBundle,
} from './types'

const bundle: ResolvedContextBundle = {
  context_type: ContextType.PROJECT,
  context_id: 'project-1',
  intent: ContextIntent.RESEARCH,
  tier: ContextTier.TIER_3,
  claims: [
    {
      id: 'atomic:1',
      relevance: 1,
      source: ClaimSource.RAG,
      tier: ContextTier.TIER_3,
      entity_ref: { type: ContextType.PROJECT, id: 'project-1' },
      text: 'Atomic context',
    },
  ],
  token_count: 4,
  metadata: {
    resolved_at: new Date('2026-07-14T09:00:00.000Z'),
    cache_hit: false,
    snapshot_used: false,
    rag_used: true,
  },
}

function atomicKey(overrides: Partial<AtomicContextCacheKey> = {}): AtomicContextCacheKey {
  return {
    kind: 'atomic',
    tenant_id: 'tenant-1',
    user_id: 'user-1',
    context_type: ContextType.PROJECT,
    context_id: 'project-1',
    mode: ContextMode.EXTENDED,
    visibility_scope_hash: 'request-scope-1',
    visibility_policy_hash: 'policy-1',
    cohort: 'control',
    request_hash: 'request-1',
    unit_set_hash: 'unit-set-1',
    prepared_generation_ref: 'prepared-1',
    route: {
      cell_id: 'au5.c10.chat-context-tier3.v1',
      consumer_key: 'chat-context-resolver.tier-3',
      object_family: 'chat-context-subject',
      profile_key: 'chat-context.tier-3.v1',
      label_key: 'atomic-unit.chat-context',
      source_class: 'current-policy-visible-lineage',
      capability_id: 'atomic-units.chat-context-tier3',
      capability_version: '1.0.0',
      primary_read: 'atomic',
      shadow_read_enabled: false,
      fallback_allowed: false,
      rollout_stage: 'default',
      rollout_state: 'decision_applied',
      rollout_decision_id: 'decision-1',
      rollout_decision_revision: '1',
      consumer_read_enabled: true,
      emergency_disabled: false,
    },
    ...overrides,
  }
}

describe('ContextCache exact Atomic scope', () => {
  beforeEach(() => {
    redis.values.clear()
    vi.clearAllMocks()
  })

  it('accepts only the exact user/policy/cohort/decision/generation key', async () => {
    const cache = new ContextCache()
    const exact = atomicKey()
    await cache.set(exact, bundle)

    await expect(cache.get(exact)).resolves.toMatchObject({
      claims: bundle.claims,
      metadata: { cache_hit: true },
    })
    const variants = [
      atomicKey({ user_id: 'user-2' }),
      atomicKey({ visibility_scope_hash: 'request-scope-2' }),
      atomicKey({ visibility_policy_hash: 'policy-2' }),
      atomicKey({ cohort: 'canary' }),
      atomicKey({ prepared_generation_ref: 'prepared-2' }),
      atomicKey({ route: { ...exact.route, rollout_decision_revision: '2' } }),
      atomicKey({ route: { ...exact.route, emergency_disabled: true } }),
    ]
    for (const variant of variants) {
      await expect(cache.get(variant)).resolves.toBeNull()
    }
    expect(new Set(redis.get.mock.calls.map(([key]) => key)).size).toBe(variants.length + 1)
  })

  it('keeps the feature-off legacy namespace separate from Atomic entries', async () => {
    const cache = new ContextCache()
    const legacyKey = {
      kind: 'legacy' as const,
      tenant_id: 'tenant-1',
      context_type: ContextType.PROJECT,
      context_id: 'project-1',
      mode: ContextMode.EXTENDED,
    }
    await cache.set(legacyKey, bundle)

    await expect(cache.get(legacyKey)).resolves.toMatchObject({
      metadata: { cache_hit: true },
    })
    await expect(cache.get(atomicKey())).resolves.toBeNull()
    expect([...redis.values.keys()]).toEqual([
      'context:legacy:v1:tenant-1:project:project-1:extended',
    ])
  })
})
