import { describe, expect, it, vi } from 'vitest'

import { ClaimSource, ContextTier, ContextType, type ContextClaim } from '../chat/types'
import {
  AtomicUnitCanonicalAgentContextInjectionService,
  type AtomicUnitCanonicalAgentContextInput,
} from './AtomicUnitCanonicalAgentContextInjectionService'
import {
  AtomicUnitChatContextDualReadService,
  AtomicUnitChatContextPolicyDeniedError,
  atomicUnitChatVisibilityScopeHash,
  type AtomicUnitChatContextRequest,
} from './AtomicUnitChatContextDualReadService'
import { createAtomicUnitAu5RoutingService } from './AtomicUnitAu5Routing'
import {
  AtomicUnitRolloutService,
  type AtomicUnitGovernedRolloutDecision,
} from './AtomicUnitRolloutService'

const request: AtomicUnitChatContextRequest = {
  request_id: 'request-1',
  tenant_id: 'tenant-1',
  user_id: 'user-1',
  context_type: ContextType.PROJECT,
  context_id: 'project-1',
  query: 'What is current?',
  as_of: '2026-07-24T08:00:00.000Z',
  visibility_scope_hash: atomicUnitChatVisibilityScopeHash({
    tenantId: 'tenant-1',
    userId: 'user-1',
    contextType: ContextType.PROJECT,
    contextId: 'project-1',
  }),
  max_items: 10,
  max_tokens: 400,
}

function claim(id: string): ContextClaim {
  return {
    id,
    relevance: 1,
    source: ClaimSource.RAG,
    tier: ContextTier.TIER_3,
    entity_ref: { type: ContextType.PROJECT, id: 'project-1' },
    text: id,
    metadata: { policy_visible: true },
  }
}

function decision(
  capabilityId: string,
  stage: 'default' | 'preferred_with_fallback',
  emergencyDisabled = false,
  revision = '1'
): AtomicUnitGovernedRolloutDecision {
  return {
    tenant_id: 'tenant-1',
    capability_id: capabilityId,
    capability_version: '1.0.0',
    decision_id: `decision-${capabilityId}`,
    decision_revision: revision,
    stage,
    governed: true,
    active: true,
    emergency_disabled: emergencyDisabled,
    reason: emergencyDisabled ? 'Emergency disable test' : 'Enabled test cell',
    scorecard_id: 'scorecard-1',
    scorecard_input_hash: 'scorecard-hash-1',
  }
}

function routingWith(
  findEffectiveDecision: (
    key: Readonly<{ tenant_id: string; capability_id: string; capability_version: string }>
  ) => Promise<Readonly<AtomicUnitGovernedRolloutDecision> | null>
) {
  return createAtomicUnitAu5RoutingService(new AtomicUnitRolloutService({ findEffectiveDecision }))
}

const context: AtomicUnitCanonicalAgentContextInput = {
  schema: 'sara.atomic-context-result.v1',
  units: [],
  contradictions: [],
  coverage: { status: 'unavailable', limitations: [] },
  omissions: { total_count: 0 },
  continuation_ref: null,
}

describe('AU4 Wave-0 default-off and one-step fallback contract', () => {
  it('executes no Atomic read when governed decisions are absent', async () => {
    const routing = routingWith(async () => null)
    const atomicRead = vi.fn()
    const legacyClaims = [claim('legacy')]
    const legacyRead = vi.fn().mockResolvedValue(legacyClaims)
    const dualRead = new AtomicUnitChatContextDualReadService(
      { read: atomicRead },
      { persist: vi.fn() },
      routing
    )
    const result = await dualRead.resolve({
      request,
      cohort: 'control',
      legacy_read: legacyRead,
    })

    const contextRead = vi.fn().mockResolvedValue(context)
    const injection = await new AtomicUnitCanonicalAgentContextInjectionService(
      routing
    ).buildFromReader({
      tenant_id: 'tenant-1',
      cohort: 'control',
      prompt_budget_chars: 48_000,
      read_context: contextRead,
    })

    expect(result.claims).toBe(legacyClaims)
    expect(result).toMatchObject({ primary: 'legacy', rollout_stage: 'disabled' })
    expect(atomicRead).not.toHaveBeenCalled()
    expect(legacyRead).toHaveBeenCalledOnce()
    expect(injection).toMatchObject({ enabled: false, items: [], rollout_stage: 'disabled' })
    expect(contextRead).not.toHaveBeenCalled()
  })

  it('discards an in-flight Atomic result when emergency disable changes the route', async () => {
    let call = 0
    const routing = routingWith(async (key) => {
      call += 1
      return decision(key.capability_id, 'default', call > 1, call > 1 ? '2' : '1')
    })
    const atomicRead = vi.fn().mockResolvedValue([claim('atomic')])
    const legacyClaims = [claim('legacy')]
    const legacyRead = vi.fn().mockResolvedValue(legacyClaims)
    const result = await new AtomicUnitChatContextDualReadService(
      { read: atomicRead },
      { persist: vi.fn() },
      routing
    ).resolve({
      request,
      cohort: 'control',
      legacy_read: legacyRead,
    })

    expect(atomicRead).toHaveBeenCalledOnce()
    expect(legacyRead).toHaveBeenCalledOnce()
    expect(result).toMatchObject({
      primary: 'legacy',
      claims: legacyClaims,
      atomic_error: 'ATOMIC_ROLLOUT_STALE',
      fallback_reason: 'ATOMIC_ROLLOUT_STALE',
      rollout_stage: 'disabled',
    })
  })

  it('never falls back to legacy after a policy denial', async () => {
    const routing = routingWith(async (key) =>
      decision(key.capability_id, 'preferred_with_fallback')
    )
    const legacyRead = vi.fn()
    const service = new AtomicUnitChatContextDualReadService(
      {
        read: vi.fn().mockRejectedValue(new AtomicUnitChatContextPolicyDeniedError()),
      },
      { persist: vi.fn() },
      routing
    )

    await expect(
      service.resolve({
        request,
        cohort: 'control',
        legacy_read: legacyRead,
      })
    ).rejects.toBeInstanceOf(AtomicUnitChatContextPolicyDeniedError)
    expect(legacyRead).not.toHaveBeenCalled()
  })
})
