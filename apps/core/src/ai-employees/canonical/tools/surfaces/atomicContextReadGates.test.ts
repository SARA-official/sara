import { describe, expect, it, vi } from 'vitest'

import {
  ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
  type AtomicUnitEffectiveRollout,
  type AtomicUnitRolloutKey,
} from '../../../../services/atomic-units/AtomicUnitRolloutService'
import { loadCanonicalAgentAtomicContextReadGates } from './atomicContextReadGates'

const tenantId = '10000000-0000-4000-8000-000000000001'

type Stage = 'disabled' | 'shadow' | 'canary_read' | 'preferred_with_fallback' | 'default'

function effective(
  key: Readonly<AtomicUnitRolloutKey>,
  stage: Stage,
  emergencyDisabled = false
): AtomicUnitEffectiveRollout {
  const enabled = stage !== 'disabled'
  const consumerReadEnabled = ['canary_read', 'preferred_with_fallback', 'default'].includes(stage)
  return {
    schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
    ...key,
    stage,
    enabled,
    shadow_evaluation_enabled: [
      'shadow',
      'canary_read',
      'preferred_with_fallback',
      'default',
    ].includes(stage),
    fixture_evaluation_enabled: false,
    materialization_enabled: consumerReadEnabled,
    consumer_read_enabled: consumerReadEnabled,
    fallback_allowed: stage === 'preferred_with_fallback',
    emergency_disabled: emergencyDisabled,
    decision_id: enabled ? 'decision-1' : null,
    decision_revision: enabled ? '1' : null,
    scorecard_id: consumerReadEnabled ? 'scorecard-1' : null,
    scorecard_input_hash: consumerReadEnabled ? 'hash-1' : null,
    state: emergencyDisabled ? ('emergency_disabled' as const) : ('decision_applied' as const),
    reason: 'test',
  }
}

describe('Canonical agent runtime Atomic Context surface gate loader', () => {
  it('derives exact profile states from the governed rollout and keeps control canaries hidden', async () => {
    const getEffectiveRollout = vi.fn(async (key: Readonly<AtomicUnitRolloutKey>) => {
      if (key.capability_id.endsWith('.current')) return effective(key, 'default')
      if (key.capability_id.endsWith('.decisions')) return effective(key, 'shadow')
      if (key.capability_id.endsWith('.timeline')) return effective(key, 'canary_read')
      if (key.capability_id.endsWith('.evidence')) return effective(key, 'default', true)
      return effective(key, 'disabled')
    })

    const gates = await loadCanonicalAgentAtomicContextReadGates({
      tenantId,
      consumer: 'chat',
      rollout: { getEffectiveRollout },
    })

    expect(gates).toHaveLength(8)
    expect(gates.find((gate) => gate.profile === 'current')).toMatchObject({
      tenant_id: tenantId,
      consumer: 'chat',
      cell_id: 'au4.context-read.current.v1',
      state: 'enabled',
    })
    expect(gates.find((gate) => gate.profile === 'decisions')?.state).toBe('shadow')
    expect(gates.find((gate) => gate.profile === 'timeline')?.state).toBe('shadow')
    expect(gates.find((gate) => gate.profile === 'evidence')?.state).toBe('revoked')
    expect(gates.find((gate) => gate.profile === 'open_loops')?.state).toBe('disabled')
    expect(getEffectiveRollout).toHaveBeenCalledWith({
      tenant_id: tenantId,
      capability_id: 'atomic-context.read.profile.current',
      capability_version: '1.0.0',
    })
  })

  it('keeps an invalid cross-tenant rollout result undetermined for only that profile', async () => {
    const getEffectiveRollout = vi.fn(async (key: Readonly<AtomicUnitRolloutKey>) =>
      effective(
        key.capability_id.endsWith('.current')
          ? { ...key, tenant_id: '10000000-0000-4000-8000-000000000099' }
          : key,
        'default'
      )
    )

    const gates = await loadCanonicalAgentAtomicContextReadGates({
      tenantId,
      consumer: 'task',
      rollout: { getEffectiveRollout },
    })

    expect(gates.find((gate) => gate.profile === 'current')?.state).toBe('undetermined')
    expect(gates.find((gate) => gate.profile === 'decisions')?.state).toBe('enabled')
    expect(gates.every((gate) => gate.consumer === 'task' && gate.tenant_id === tenantId)).toBe(
      true
    )
  })

  it('preserves a rejected rollout probe as undetermined without carrying its raw error', async () => {
    const rawErrorPayload = 'RAW_ATOMIC_ROLLOUT_DATABASE_STACKTRACE_0932'
    const gates = await loadCanonicalAgentAtomicContextReadGates({
      tenantId,
      consumer: 'chat',
      rollout: {
        getEffectiveRollout: vi.fn(async () => {
          throw new Error(rawErrorPayload)
        }),
      },
    })

    expect(gates).toHaveLength(8)
    expect(gates.every((gate) => gate.state === 'undetermined')).toBe(true)
    expect(JSON.stringify(gates)).not.toContain(rawErrorPayload)
  })

  it('preserves a resolved decision-store failure as undetermined', async () => {
    const gates = await loadCanonicalAgentAtomicContextReadGates({
      tenantId,
      consumer: 'chat',
      rollout: {
        getEffectiveRollout: vi.fn(async (key: Readonly<AtomicUnitRolloutKey>) => ({
          ...effective(key, 'disabled'),
          state: 'decision_store_unavailable' as const,
          reason: 'RAW_ATOMIC_DECISION_STORE_FAILURE_0932',
        })),
      },
    })

    expect(gates.every((gate) => gate.state === 'undetermined')).toBe(true)
    expect(JSON.stringify(gates)).not.toContain('RAW_ATOMIC_DECISION_STORE_FAILURE_0932')
  })
})
