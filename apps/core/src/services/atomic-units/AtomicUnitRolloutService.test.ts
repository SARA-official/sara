import { describe, expect, it, vi } from 'vitest'

import {
  AtomicUnitRolloutService,
  type AtomicUnitGovernedDecisionStore,
  type AtomicUnitGovernedRolloutDecision,
} from './AtomicUnitRolloutService'

const key = {
  tenant_id: 'tenant-1',
  capability_id: 'atomic-context.read',
  capability_version: '1.0.0',
}

function decision(
  overrides: Partial<AtomicUnitGovernedRolloutDecision> = {}
): AtomicUnitGovernedRolloutDecision {
  return {
    ...key,
    decision_id: 'decision-1',
    decision_revision: '7',
    stage: 'shadow',
    governed: true,
    active: true,
    emergency_disabled: false,
    reason: 'Approved for capability-local shadow evaluation.',
    scorecard_id: null,
    scorecard_input_hash: null,
    ...overrides,
  }
}

function service(value: AtomicUnitGovernedRolloutDecision | null) {
  const store: AtomicUnitGovernedDecisionStore = {
    findEffectiveDecision: vi.fn().mockResolvedValue(value),
  }
  return { rollout: new AtomicUnitRolloutService(store), store }
}

describe('AtomicUnitRolloutService', () => {
  it('defaults every exact tenant/capability/version key to disabled', async () => {
    const { rollout, store } = service(null)
    const effective = await rollout.getEffectiveRollout(key)

    expect(effective).toMatchObject({
      ...key,
      stage: 'disabled',
      enabled: false,
      state: 'decision_missing',
      shadow_evaluation_enabled: false,
      materialization_enabled: false,
      consumer_read_enabled: false,
      fallback_allowed: false,
    })
    expect(store.findEffectiveDecision).toHaveBeenCalledWith(key)
    expect(Object.isFrozen(effective)).toBe(true)
  })

  it('fails closed when the governed store is unavailable', async () => {
    const store: AtomicUnitGovernedDecisionStore = {
      findEffectiveDecision: vi.fn().mockRejectedValue(new Error('database unavailable')),
    }
    const effective = await new AtomicUnitRolloutService(store).getEffectiveRollout(key)

    expect(effective).toMatchObject({
      stage: 'disabled',
      state: 'decision_store_unavailable',
      enabled: false,
    })
  })

  it('enables only the role authorized by the governed stage', async () => {
    const { rollout } = service(decision())
    const effective = await rollout.getEffectiveRollout(key)

    expect(effective).toMatchObject({
      stage: 'shadow',
      enabled: true,
      shadow_evaluation_enabled: true,
      fixture_evaluation_enabled: false,
      materialization_enabled: false,
      consumer_read_enabled: false,
      fallback_allowed: false,
      state: 'decision_applied',
    })
    await expect(rollout.isExecutionAllowed(key, 'shadow')).resolves.toBe(true)
    await expect(rollout.isExecutionAllowed(key, 'materializer')).resolves.toBe(false)
    await expect(rollout.isExecutionAllowed(key, 'consumer')).resolves.toBe(false)
  })

  it('enables real materialization only at canary or later', async () => {
    for (const stage of ['canary_read', 'preferred_with_fallback', 'default'] as const) {
      const { rollout } = service(
        decision({
          stage,
          scorecard_id: 'scorecard-1',
          scorecard_input_hash: 'scorecard-hash-1',
        })
      )
      await expect(rollout.isExecutionAllowed(key, 'materializer')).resolves.toBe(true)
    }

    const { rollout } = service(
      decision({
        stage: 'fixture_only',
        scorecard_id: null,
        scorecard_input_hash: null,
      })
    )
    await expect(rollout.isExecutionAllowed(key, 'materializer')).resolves.toBe(false)
  })

  it('rejects a decision for a different capability version', async () => {
    const { rollout } = service(decision({ capability_version: '2.0.0' }))
    const effective = await rollout.getEffectiveRollout(key)

    expect(effective).toMatchObject({
      stage: 'disabled',
      state: 'decision_invalid',
      enabled: false,
    })
  })

  it('requires immutable scorecard identity before a consumer stage can apply', async () => {
    const { rollout } = service(decision({ stage: 'canary_read' }))
    const invalid = await rollout.getEffectiveRollout(key)
    expect(invalid.state).toBe('decision_invalid')

    const { rollout: governed } = service(
      decision({
        stage: 'preferred_with_fallback',
        scorecard_id: 'scorecard-1',
        scorecard_input_hash: 'scorecard-input-hash',
      })
    )
    const effective = await governed.getEffectiveRollout(key)
    expect(effective).toMatchObject({
      stage: 'preferred_with_fallback',
      consumer_read_enabled: true,
      shadow_evaluation_enabled: true,
      fallback_allowed: true,
      scorecard_id: 'scorecard-1',
    })
  })

  it('accepts an immutable operator-authorized live decision without a scorecard', async () => {
    const { rollout } = service(
      decision({
        stage: 'default',
        scorecard_id: null,
        scorecard_input_hash: 'operator-decision-hash',
        scorecard_required: false,
      })
    )

    await expect(rollout.getEffectiveRollout(key)).resolves.toMatchObject({
      stage: 'default',
      state: 'decision_applied',
      materialization_enabled: true,
      consumer_read_enabled: true,
      scorecard_id: null,
    })
  })

  it('makes emergency disable override every governed stage', async () => {
    const { rollout } = service(
      decision({
        stage: 'default',
        emergency_disabled: true,
        scorecard_id: 'scorecard-1',
        scorecard_input_hash: 'scorecard-input-hash',
      })
    )
    const effective = await rollout.getEffectiveRollout(key)

    expect(effective).toMatchObject({
      stage: 'disabled',
      state: 'emergency_disabled',
      emergency_disabled: true,
      enabled: false,
      consumer_read_enabled: false,
    })
  })
})
