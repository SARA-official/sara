import { describe, expect, it, vi } from 'vitest'

import type { AtomicUnitEffectiveRollout } from '../atomic-units/AtomicUnitRolloutService'
import { EmailAtomicUnitMaterializationRolloutFence } from './EmailAtomicUnitMaterializationRolloutFence'

const KEY = Object.freeze({
  tenant_id: '11111111-1111-4111-8111-111111111111',
  capability_id: 'atomic-units.email-message-extraction',
  capability_version: '1.0.0',
})

function rollout(overrides: Partial<AtomicUnitEffectiveRollout> = {}): AtomicUnitEffectiveRollout {
  return {
    schema: 'sara.atomic-unit-effective-rollout.v1',
    ...KEY,
    stage: 'canary_read',
    enabled: true,
    shadow_evaluation_enabled: true,
    fixture_evaluation_enabled: false,
    materialization_enabled: true,
    consumer_read_enabled: true,
    fallback_allowed: false,
    emergency_disabled: false,
    decision_id: 'decision-1',
    decision_revision: '1',
    scorecard_id: 'scorecard-1',
    scorecard_input_hash: 'a'.repeat(64),
    state: 'decision_applied',
    reason: 'test',
    ...overrides,
  }
}

function fixture(effective: AtomicUnitEffectiveRollout) {
  const transaction = {} as never
  const internals = {
    withSharedTransaction: vi.fn(
      async (_lockKey: string, operation: (trx: never) => Promise<unknown>) =>
        operation(transaction)
    ),
    getEffectiveRollout: vi.fn().mockResolvedValue(effective),
  }
  return {
    fence: new EmailAtomicUnitMaterializationRolloutFence({} as never, internals as never),
    internals,
    transaction,
  }
}

describe('EmailAtomicUnitMaterializationRolloutFence', () => {
  it('uses the canonical rollout identity and holds the shared transaction through provider egress', async () => {
    const { fence, internals, transaction } = fixture(rollout())
    const provider = vi.fn().mockResolvedValue('result')

    await expect(fence.withProviderEgressFence(KEY, provider)).resolves.toEqual({
      status: 'allowed',
      value: 'result',
    })

    expect(internals.withSharedTransaction).toHaveBeenCalledWith(KEY, expect.any(Function))
    expect(internals.getEffectiveRollout).toHaveBeenCalledWith(transaction, KEY)
    expect(provider).toHaveBeenCalledOnce()
    expect(internals.getEffectiveRollout.mock.invocationCallOrder[0]).toBeLessThan(
      provider.mock.invocationCallOrder[0]
    )
  })

  it.each([
    ['disabled', rollout({ materialization_enabled: false, state: 'emergency_disabled' })],
    [
      'unavailable',
      rollout({
        materialization_enabled: false,
        state: 'decision_store_unavailable',
        decision_id: null,
        decision_revision: null,
        scorecard_id: null,
        scorecard_input_hash: null,
      }),
    ],
  ] as const)('fails closed as %s without provider egress', async (status, effective) => {
    const { fence } = fixture(effective)
    const provider = vi.fn()

    await expect(fence.withProviderEgressFence(KEY, provider)).resolves.toEqual({ status })
    expect(provider).not.toHaveBeenCalled()
  })

  it('propagates lock infrastructure failure without provider egress', async () => {
    const { fence, internals } = fixture(rollout())
    const provider = vi.fn()
    internals.withSharedTransaction.mockRejectedValueOnce(new Error('lock unavailable'))

    await expect(fence.withProviderEgressFence(KEY, provider)).rejects.toThrow('lock unavailable')
    expect(provider).not.toHaveBeenCalled()
  })
})
