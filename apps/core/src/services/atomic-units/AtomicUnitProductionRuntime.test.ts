import { describe, expect, it, vi } from 'vitest'

import { ContextTier, ContextType } from '../chat/types'
import {
  RETRIEVAL_FUSION_RESULT_VERSION,
  RETRIEVAL_FUSION_VERSION,
  RETRIEVAL_GATEWAY_REQUEST_VERSION,
  RETRIEVAL_GATEWAY_RESULT_VERSION,
  type RetrievalGatewayResult,
} from '../retrieval/RetrievalGatewayContracts'
import { composeAtomicUnitProductionRuntime } from './AtomicUnitProductionRuntime'
import {
  ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
  type AtomicUnitEffectiveRollout,
  type AtomicUnitRolloutKey,
} from './AtomicUnitRolloutService'

const tenantId = '10000000-0000-4000-8000-000000000001'

function effective(key: Readonly<AtomicUnitRolloutKey>): AtomicUnitEffectiveRollout {
  return {
    schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
    ...key,
    stage: 'disabled' as const,
    enabled: false,
    shadow_evaluation_enabled: false,
    fixture_evaluation_enabled: false,
    materialization_enabled: false,
    consumer_read_enabled: false,
    fallback_allowed: false,
    emergency_disabled: false,
    decision_id: null,
    decision_revision: null,
    scorecard_id: null,
    scorecard_input_hash: null,
    state: 'decision_missing' as const,
    reason: 'default off',
  }
}

function legacyResult(): RetrievalGatewayResult {
  return {
    schema: RETRIEVAL_GATEWAY_RESULT_VERSION,
    status: 'success',
    request: {
      capability_id: 'search',
      profile_id: 'chat',
      mode: 'search',
      source_scope: 'prepared_objects',
      budget_profile: 'fast',
      noise_policy: 'chat_default',
    },
    execution: {
      requested_branches: [],
      completed_branches: [],
      duration_ms: 1,
      budget_ms: 100,
      budget_exhausted: false,
      background_continuation_allowed: false,
      raw_body_scan_executed: false,
      provider_payloads_included: false,
      scores_are_calibrated_confidence: false,
    },
    fusion: {
      schema: RETRIEVAL_FUSION_RESULT_VERSION,
      status: 'success',
      fusion: {
        version: RETRIEVAL_FUSION_VERSION,
        algorithm: 'weighted_reciprocal_rank_fusion',
        rrf_k: 60,
        branch_weights: { sparse: 1, dense: 1, graph: 1, atomic: 1 },
        scores_are_calibrated_confidence: false,
      },
      results: [],
      coverage: {
        complete_for_request: true,
        requested_branches: [],
        completed_branches: [],
        partial_branches: [],
        failed_branches: [],
        timed_out_branches: [],
        cancelled_branches: [],
        missing_branches: [],
        branch_coverage: [],
        candidate_count_before_limit: 0,
        returned_count: 0,
        omitted_count: 0,
        gaps: [],
      },
      exclusions: [],
      branch_failures: [],
      limitations: [],
    },
    evidence_packs: [],
    coverage_gaps: [],
    exclusions: [],
    limitations: [],
  }
}

describe('Atomic Unit production runtime composition', () => {
  it('keeps chat and retrieval exactly legacy with no Atomic work while default-off', async () => {
    const existing = legacyResult()
    const atomicChatRead = vi.fn()
    const gatewayRetrieve = vi.fn().mockResolvedValue(existing)
    const runtime = composeAtomicUnitProductionRuntime({
      rollout: { getEffectiveRollout: vi.fn(async (key) => effective(key)) },
      atomicContext: { read: vi.fn() },
      atomicChat: { read: atomicChatRead },
      retrieval: { retrieve: gatewayRetrieve },
      shadowMetrics: { persist: vi.fn() },
    })
    const legacyClaims = [
      {
        id: 'legacy',
        relevance: 1,
        source: 'rag',
        tier: ContextTier.TIER_3,
        entity_ref: { type: ContextType.PROJECT, id: tenantId },
        text: 'legacy',
      },
    ] as const
    const chat = await runtime.chatContext.resolve({
      request: {
        request_id: 'request-1',
        tenant_id: tenantId,
        user_id: null,
        context_type: ContextType.PROJECT,
        context_id: tenantId,
        query: 'q',
        as_of: '2026-07-14T00:00:00.000Z',
        visibility_scope_hash: 'scope',
        max_items: 5,
        max_tokens: 100,
      },
      cohort: 'control',
      legacy_read: vi.fn().mockResolvedValue(legacyClaims),
    })
    const retrieval = await runtime.retrievalGateway.retrieve({
      schema: RETRIEVAL_GATEWAY_REQUEST_VERSION,
      tenant_id: tenantId,
      capability_id: 'search',
      profile_id: 'chat',
      mode: 'search',
      query: 'q',
      source_scope: 'prepared_objects',
      noise_policy: 'chat_default',
      budget_profile: 'fast',
    })

    expect(chat.claims).toBe(legacyClaims)
    expect(retrieval).toBe(existing)
    expect(atomicChatRead).not.toHaveBeenCalled()
    expect(gatewayRetrieve).toHaveBeenCalledOnce()
    expect(gatewayRetrieve.mock.calls[0]?.[1]).toMatchObject({ atomic: { admitted: false } })
  })

  it('injects bounded Canonical agent runtime context only for an enabled immutable test decision', async () => {
    const getEffectiveRollout = vi.fn(
      async (key: Readonly<AtomicUnitRolloutKey>): Promise<AtomicUnitEffectiveRollout> => ({
        ...effective(key),
        stage: 'default' as const,
        enabled: true,
        materialization_enabled: true,
        consumer_read_enabled: true,
        decision_id: 'decision-1',
        decision_revision: '1',
        scorecard_id: 'scorecard-1',
        scorecard_input_hash: 'scorecard-hash-1',
        state: 'decision_applied' as const,
      })
    )
    const runtime = composeAtomicUnitProductionRuntime({
      rollout: { getEffectiveRollout },
      atomicContext: { read: vi.fn() },
      atomicChat: { read: vi.fn() },
      retrieval: { retrieve: vi.fn().mockResolvedValue(legacyResult()) },
      shadowMetrics: { persist: vi.fn() },
    })

    const result = await runtime.canonicalAgentContext.build({
      tenant_id: tenantId,
      cohort: 'control',
      prompt_budget_chars: 8_000,
      context: {
        schema: 'sara.atomic-context-result.v1',
        units: [
          {
            unit_id: 'unit-1',
            label_key: 'decision.current',
            rendered_value: 'A'.repeat(4_000),
            trust: 'user_context',
            source_refs: ['message:1'],
          },
        ],
        contradictions: [],
        coverage: { status: 'complete', limitations: [] },
        omissions: { total_count: 0 },
        continuation_ref: null,
      },
    })

    expect(result.enabled).toBe(true)
    expect(result.prompt_budget_cap_chars).toBe(2_000)
    expect(
      result.items.reduce((total, item) => total + item.content.length, 0)
    ).toBeLessThanOrEqual(2_000)
    expect(result.rollout_cell_id).toBe('au5.c11.canonical-agent-context.v1')
  })
})
