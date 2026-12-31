import { describe, expect, it } from 'vitest'
import {
  assertToolBrokerCapabilityFallbackRegistry,
  buildToolBrokerFallbackMetrics,
  resolveToolBrokerCohortSemantics,
  resolveToolBrokerFallbackAccess,
  toolBrokerCapabilityFallbacks,
} from './CapabilityFallbackRegistry'

describe('Tool Broker capability-local fallback governance', () => {
  it('keeps raw uConnector fallbacks out of every model-facing cohort', () => {
    expect(() => assertToolBrokerCapabilityFallbackRegistry()).not.toThrow()
    expect(toolBrokerCapabilityFallbacks.length).toBeGreaterThan(0)
    expect(toolBrokerCapabilityFallbacks.every((item) => item.model_visible === false)).toBe(true)

    for (const stage of ['disabled', 'shadow', 'canary', 'preferred', 'default'] as const) {
      expect(
        resolveToolBrokerFallbackAccess({
          fallback: toolBrokerCapabilityFallbacks[0]!,
          stage,
        }).model_visible
      ).toBe(false)
    }
  })

  it('gives shadow, canary, preferred, and default distinct execution semantics', () => {
    expect(resolveToolBrokerCohortSemantics('shadow')).toMatchObject({
      shadow_evaluation_only: true,
      user_execution_allowed: false,
      semantic_primary: false,
    })
    expect(resolveToolBrokerCohortSemantics('canary')).toMatchObject({
      user_execution_allowed: true,
      semantic_primary: false,
      semantic_default: false,
    })
    expect(resolveToolBrokerCohortSemantics('preferred')).toMatchObject({
      user_execution_allowed: true,
      semantic_primary: true,
      semantic_default: false,
    })
    expect(resolveToolBrokerCohortSemantics('default')).toMatchObject({
      user_execution_allowed: true,
      semantic_primary: true,
      semantic_default: true,
    })
  })

  it('does not infer retirement from the default rollout stage', () => {
    const fallback = toolBrokerCapabilityFallbacks[0]
    if (!fallback) throw new Error('Expected a governed fallback fixture.')

    expect(resolveToolBrokerFallbackAccess({ fallback, stage: 'default' })).toMatchObject({
      lifecycle: 'active',
      execution_allowed: true,
      reason: 'capability_local_internal_fallback',
    })
  })

  it('uses only an explicit exact-version decision and preserves emergency/debug restoration', () => {
    const fallback = toolBrokerCapabilityFallbacks[0]
    if (!fallback) throw new Error('Expected a governed fallback fixture.')
    const retired = {
      capability_id: fallback.capability_id,
      capability_version: fallback.capability_version,
      fallback_capability_id: fallback.fallback_capability_id,
      fallback_capability_version: fallback.fallback_capability_version,
      decision_id: 'retirement-1',
      action: 'retire' as const,
    }

    expect(
      resolveToolBrokerFallbackAccess({ fallback, stage: 'default', retirementState: retired })
    ).toMatchObject({
      lifecycle: 'logically_retired',
      execution_allowed: false,
    })
    expect(
      resolveToolBrokerFallbackAccess({
        fallback,
        stage: 'default',
        retirementState: retired,
        restoreMode: 'emergency_restore',
      })
    ).toMatchObject({
      lifecycle: 'logically_retired',
      execution_allowed: true,
      model_visible: false,
    })
    expect(
      resolveToolBrokerFallbackAccess({
        fallback,
        stage: 'default',
        retirementState: { ...retired, decision_id: 'restore-1', action: 'restore' },
      })
    ).toMatchObject({ lifecycle: 'active', execution_allowed: true })
  })

  it('reports capability-local fallback and restoration metrics without aggregate hiding', () => {
    expect(
      buildToolBrokerFallbackMetrics({
        semantic_invocations: 90,
        fallback_invocations: 10,
        fallback_successes: 8,
        fallback_failures: 2,
        emergency_restorations: 1,
        debug_restorations: 0,
      })
    ).toMatchObject({
      fallback_rate: 0.1,
      fallback_success_rate: 0.8,
      terminal_fallback_outcomes: 10,
    })
  })
})
