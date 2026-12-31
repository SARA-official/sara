import { describe, expect, it, vi } from 'vitest'

import { ClaimSource, ContextTier, ContextType, type ContextClaim } from '../chat/types'
import {
  AtomicUnitChatContextDualReadService,
  atomicUnitChatVisibilityScopeHash,
  compareAtomicUnitChatContext,
  type AtomicUnitChatContextRequest,
} from './AtomicUnitChatContextDualReadService'
import type { AtomicUnitConsumerRouteDecision } from './AtomicUnitConsumerRoutingService'
import { ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA } from './AtomicUnitRolloutService'

const request: AtomicUnitChatContextRequest = {
  request_id: 'request-1',
  tenant_id: 'tenant-1',
  user_id: 'user-1',
  context_type: ContextType.PROJECT,
  context_id: 'project-1',
  query: 'What was decided?',
  as_of: '2026-07-13T12:00:00.000Z',
  visibility_scope_hash: atomicUnitChatVisibilityScopeHash({
    tenantId: 'tenant-1',
    userId: 'user-1',
    contextType: ContextType.PROJECT,
    contextId: 'project-1',
  }),
  max_items: 5,
  max_tokens: 200,
}

function claim(id: string, fingerprint = 'same'): ContextClaim {
  return {
    id,
    relevance: 1,
    source: ClaimSource.RAG,
    tier: ContextTier.TIER_3,
    entity_ref: { type: ContextType.PROJECT, id: 'project-1' },
    text: `private prose ${id}`,
    metadata: {
      label_key: 'decision.current',
      semantic_fingerprint: fingerprint,
      source_lineage_hashes: ['lineage-1'],
      coverage_hash: 'coverage-1',
      policy_visible: true,
    },
  }
}

function route(
  primaryRead: 'legacy' | 'atomic',
  options: {
    shadow?: boolean
    fallback?: boolean
    stage?: AtomicUnitConsumerRouteDecision['rollout']['stage']
    revision?: string | null
  } = {}
): AtomicUnitConsumerRouteDecision {
  const stage = options.stage ?? (primaryRead === 'atomic' ? 'default' : 'disabled')
  const enabled = stage !== 'disabled' && stage !== 'retired'
  return {
    schema: 'sara.atomic-unit-consumer-route.v1',
    tenant_id: 'tenant-1',
    cell: {
      cell_id: 'au5.c10.chat-context-tier3.v1',
      consumer_key: 'chat-context-resolver.tier-3',
      object_family: 'chat-context-subject',
      profile_key: 'chat-context.tier-3.v1',
      label_key: 'atomic-unit.chat-context',
      source_class: 'current-policy-visible-lineage',
      capability_id: 'atomic-units.chat-context-tier3',
      capability_version: '1.0.0',
    },
    cohort: 'control',
    primary_read: primaryRead,
    shadow_read_enabled: options.shadow ?? false,
    fallback_allowed: options.fallback ?? false,
    rollout: {
      schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
      tenant_id: 'tenant-1',
      capability_id: 'atomic-units.chat-context-tier3',
      capability_version: '1.0.0',
      stage,
      enabled,
      shadow_evaluation_enabled: options.shadow ?? false,
      fixture_evaluation_enabled: false,
      materialization_enabled: primaryRead === 'atomic',
      consumer_read_enabled: primaryRead === 'atomic',
      fallback_allowed: options.fallback ?? false,
      emergency_disabled: false,
      decision_id: enabled ? 'decision-1' : null,
      decision_revision: options.revision ?? (enabled ? '1' : null),
      scorecard_id: primaryRead === 'atomic' ? 'scorecard-1' : null,
      scorecard_input_hash: primaryRead === 'atomic' ? 'scorecard-hash-1' : null,
      state: enabled ? 'decision_applied' : 'decision_missing',
      reason: 'test route',
    },
  }
}

describe('AtomicUnitChatContextDualReadService', () => {
  it('does not execute or persist a shadow read when the exact route is disabled', async () => {
    const atomic = { read: vi.fn() }
    const metrics = { persist: vi.fn() }
    const legacyRead = vi.fn().mockResolvedValue([claim('legacy')])
    const service = new AtomicUnitChatContextDualReadService(atomic, metrics, {
      resolve: vi.fn().mockResolvedValue(route('legacy')),
    })

    const result = await service.resolve({ request, cohort: 'control', legacy_read: legacyRead })

    expect(result).toMatchObject({ primary: 'legacy', shadow_executed: false })
    expect(atomic.read).not.toHaveBeenCalled()
    expect(metrics.persist).not.toHaveBeenCalled()
  })

  it('uses the identical frozen request for both reads and keeps legacy primary', async () => {
    const seen: Readonly<AtomicUnitChatContextRequest>[] = []
    const legacy = [claim('legacy')]
    const atomic = [claim('atomic')]
    const metrics = { persist: vi.fn().mockResolvedValue(undefined) }
    const service = new AtomicUnitChatContextDualReadService(
      {
        read: vi.fn(async (value) => {
          seen.push(value)
          return atomic
        }),
      },
      metrics,
      { resolve: vi.fn().mockResolvedValue(route('legacy', { shadow: true, stage: 'shadow' })) }
    )
    const result = await service.resolve({
      request,
      cohort: 'control',
      legacy_read: vi.fn(async (value) => {
        seen.push(value)
        return legacy
      }),
    })

    expect(seen).toHaveLength(2)
    expect(seen[0]).toBe(seen[1])
    expect(Object.isFrozen(seen[0])).toBe(true)
    expect(result.claims).toBe(legacy)
    expect(metrics.persist).toHaveBeenCalledOnce()
  })

  it('persists only bounded structural hashes and counts', () => {
    const metric = compareAtomicUnitChatContext({
      request,
      legacy: [claim('legacy', 'legacy-value')],
      atomic: [claim('atomic', 'atomic-value')],
    })
    const encoded = JSON.stringify(metric)

    expect(metric.diffs[0].diff_class).toBe('value_conflict')
    expect(encoded).not.toContain('private prose')
    expect(encoded).not.toContain(request.query)
    expect(encoded).not.toContain(request.context_id)
    expect(metric.request_profile_hash).toMatch(/^[a-f0-9]{64}$/)
  })

  it('records an Atomic failure without changing the legacy result', async () => {
    const legacy = [claim('legacy')]
    const metrics = { persist: vi.fn().mockResolvedValue(undefined) }
    const service = new AtomicUnitChatContextDualReadService(
      { read: vi.fn().mockRejectedValue(new Error('atomic unavailable')) },
      metrics,
      { resolve: vi.fn().mockResolvedValue(route('legacy', { shadow: true, stage: 'shadow' })) }
    )

    const result = await service.resolve({
      request,
      cohort: 'control',
      legacy_read: vi.fn().mockResolvedValue(legacy),
    })

    expect(result.claims).toBe(legacy)
    expect(result.atomic_error).toBe('atomic unavailable')
    expect(metrics.persist).toHaveBeenCalledWith(
      expect.objectContaining({ atomic_status: 'failed', atomic_error_code: 'atomic unavailable' })
    )
  })

  it('keeps legacy primary when route or metric storage is unavailable', async () => {
    const legacy = [claim('legacy')]
    const routeFailure = new AtomicUnitChatContextDualReadService(
      { read: vi.fn() },
      { persist: vi.fn() },
      { resolve: vi.fn().mockRejectedValue(new Error('ledger offline')) }
    )
    const routeResult = await routeFailure.resolve({
      request,
      cohort: 'control',
      legacy_read: vi.fn().mockResolvedValue(legacy),
    })

    const metricFailure = new AtomicUnitChatContextDualReadService(
      { read: vi.fn().mockResolvedValue([claim('atomic')]) },
      { persist: vi.fn().mockRejectedValue(new Error('metric store offline')) },
      { resolve: vi.fn().mockResolvedValue(route('legacy', { shadow: true, stage: 'shadow' })) }
    )
    const metricResult = await metricFailure.resolve({
      request,
      cohort: 'control',
      legacy_read: vi.fn().mockResolvedValue(legacy),
    })

    expect(routeResult).toMatchObject({
      claims: legacy,
      shadow_executed: false,
      atomic_error: 'ATOMIC_ROUTE_UNAVAILABLE',
    })
    expect(metricResult).toMatchObject({
      claims: legacy,
      shadow_executed: true,
      metric_error: 'metric store offline',
    })
  })

  it('uses only Atomic claims when the exact cell is primary', async () => {
    const legacyRead = vi.fn().mockResolvedValue([claim('legacy')])
    const atomicClaims = [claim('atomic')]
    const service = new AtomicUnitChatContextDualReadService(
      { read: vi.fn().mockResolvedValue(atomicClaims) },
      { persist: vi.fn() },
      {
        resolve: vi.fn().mockResolvedValue(route('atomic', { stage: 'default', revision: '7' })),
      }
    )

    const result = await service.resolve({ request, cohort: 'control', legacy_read: legacyRead })

    expect(result).toMatchObject({
      primary: 'atomic',
      claims: atomicClaims,
      shadow_executed: false,
      fallback_reason: null,
      rollout_cell_id: 'au5.c10.chat-context-tier3.v1',
    })
    expect(legacyRead).not.toHaveBeenCalled()
  })

  it('falls back once on Atomic availability failure only when the exact cell allows it', async () => {
    const legacyClaims = [claim('legacy')]
    const legacyRead = vi.fn().mockResolvedValue(legacyClaims)
    const service = new AtomicUnitChatContextDualReadService(
      { read: vi.fn().mockRejectedValue(new Error('atomic unavailable')) },
      { persist: vi.fn() },
      {
        resolve: vi
          .fn()
          .mockResolvedValue(
            route('atomic', { fallback: true, stage: 'preferred_with_fallback', revision: '8' })
          ),
      }
    )

    const result = await service.resolve({ request, cohort: 'control', legacy_read: legacyRead })

    expect(result).toMatchObject({
      primary: 'legacy',
      claims: legacyClaims,
      fallback_reason: 'ATOMIC_CONTEXT_READ_FAILED',
      rollout_cell_id: 'au5.c10.chat-context-tier3.v1',
    })
    expect(legacyRead).toHaveBeenCalledOnce()
  })

  it('discards Atomic claims when the rollout fence changes before exposure', async () => {
    const legacyClaims = [claim('legacy')]
    const legacyRead = vi.fn().mockResolvedValue(legacyClaims)
    const routing = {
      resolve: vi
        .fn()
        .mockResolvedValueOnce(route('atomic', { stage: 'default', revision: '7' }))
        .mockResolvedValueOnce(route('legacy')),
    }
    const service = new AtomicUnitChatContextDualReadService(
      { read: vi.fn().mockResolvedValue([claim('atomic')]) },
      { persist: vi.fn() },
      routing
    )

    const result = await service.resolve({ request, cohort: 'control', legacy_read: legacyRead })

    expect(result).toMatchObject({
      primary: 'legacy',
      claims: legacyClaims,
      atomic_error: 'ATOMIC_ROLLOUT_STALE',
      fallback_reason: 'ATOMIC_ROLLOUT_STALE',
      rollout_stage: 'disabled',
    })
    expect(legacyRead).toHaveBeenCalledOnce()
  })
})
