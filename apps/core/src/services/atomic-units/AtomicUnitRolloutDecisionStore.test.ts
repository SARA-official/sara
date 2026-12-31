import { describe, expect, it, vi } from 'vitest'

import { AtomicUnitToolBrokerDecisionStore } from './AtomicUnitRolloutDecisionStore'

const key = {
  tenant_id: '11111111-1111-4111-8111-111111111111',
  capability_id: 'atomic-units.initiative-shadow',
  capability_version: '1.0.0',
}

describe('AtomicUnitToolBrokerDecisionStore', () => {
  it('uses the bounded execution reader when the canonical service supplies it', async () => {
    const rollout = {
      getCurrentAppliedDecision: vi.fn().mockResolvedValue(null),
      getExecutionAppliedDecision: vi.fn().mockResolvedValue(null),
    }
    await expect(new AtomicUnitToolBrokerDecisionStore(rollout).findEffectiveDecision(key)).resolves.toBeNull()
    expect(rollout.getExecutionAppliedDecision).toHaveBeenCalledWith(key.tenant_id, key.capability_id, key.capability_version)
    expect(rollout.getCurrentAppliedDecision).not.toHaveBeenCalled()
  })

  it('maps the canonical Tool Broker shadow decision into an AU decision', async () => {
    const rollout = {
      getCurrentAppliedDecision: vi.fn().mockResolvedValue({
        id: 'decision-1',
        decision_sequence: '9',
        capability_id: key.capability_id,
        capability_version: key.capability_version,
        from_stage: 'disabled',
        to_stage: 'shadow',
        decision: 'applied',
        emergency_disabled: false,
        scorecard_id: null,
        reason: 'Allowlisted AU2 canary.',
        evidence: {},
        decision_hash: 'a'.repeat(64),
        created_at: '2026-07-12T10:00:00.000Z',
      }),
    }

    await expect(
      new AtomicUnitToolBrokerDecisionStore(rollout as never).findEffectiveDecision(key)
    ).resolves.toEqual({
      ...key,
      decision_id: 'decision-1',
      decision_revision: '9',
      stage: 'shadow',
      governed: true,
      active: true,
      emergency_disabled: false,
      reason: 'Allowlisted AU2 canary.',
      scorecard_id: null,
      scorecard_required: true,
      scorecard_input_hash: 'a'.repeat(64),
    })
  })

  it('preserves scorecard-free operator activation from immutable rollout evidence', async () => {
    const rollout = {
      getCurrentAppliedDecision: vi.fn().mockResolvedValue({
        id: 'decision-live',
        decision_sequence: '10',
        capability_id: 'atomic-units.chat-explicit-materialization',
        capability_version: '1.0.0',
        from_stage: null,
        to_stage: 'default',
        decision: 'applied',
        emergency_disabled: false,
        scorecard_id: null,
        reason: 'Explicit platform activation.',
        evidence: { transition: { target_scorecard_required: false } },
        decision_hash: 'b'.repeat(64),
        created_at: '2026-07-15T20:00:00.000Z',
      }),
    }

    await expect(
      new AtomicUnitToolBrokerDecisionStore(rollout as never).findEffectiveDecision({
        ...key,
        capability_id: 'atomic-units.chat-explicit-materialization',
      })
    ).resolves.toMatchObject({
      stage: 'default',
      scorecard_id: null,
      scorecard_required: false,
      scorecard_input_hash: 'b'.repeat(64),
    })
  })

  it('returns no decision when the shared rollout ledger has no applied row', async () => {
    const rollout = { getCurrentAppliedDecision: vi.fn().mockResolvedValue(null) }
    await expect(
      new AtomicUnitToolBrokerDecisionStore(rollout as never).findEffectiveDecision(key)
    ).resolves.toBeNull()
  })
})
