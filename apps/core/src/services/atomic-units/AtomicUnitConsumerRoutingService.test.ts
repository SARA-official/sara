import { describe, expect, it, vi } from 'vitest'

import {
  ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
  type AtomicUnitEffectiveRollout,
  type AtomicUnitRolloutStage,
} from './AtomicUnitRolloutService'
import {
  AtomicUnitConsumerRoutingService,
  type AtomicUnitConsumerRouteCell,
} from './AtomicUnitConsumerRoutingService'

const cell: AtomicUnitConsumerRouteCell = {
  cell_id: 'initiative-context-current',
  consumer_key: 'initiative.context-panel',
  object_family: 'initiative',
  profile_key: 'initiative.current.v1',
  label_key: 'initiative.current_status',
  source_class: 'prepared',
  capability_id: 'atomic-context.read.initiative.current',
  capability_version: '1.0.0',
}

function effective(stage: AtomicUnitRolloutStage): AtomicUnitEffectiveRollout {
  const consumerReadEnabled = ['canary_read', 'preferred_with_fallback', 'default'].includes(stage)
  return {
    schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
    tenant_id: 'tenant-1',
    capability_id: cell.capability_id,
    capability_version: cell.capability_version,
    stage,
    enabled: stage !== 'disabled' && stage !== 'retired',
    shadow_evaluation_enabled: [
      'shadow',
      'canary_read',
      'preferred_with_fallback',
      'default',
    ].includes(stage),
    fixture_evaluation_enabled: stage === 'fixture_only',
    materialization_enabled: consumerReadEnabled,
    consumer_read_enabled: consumerReadEnabled,
    fallback_allowed: stage === 'preferred_with_fallback',
    emergency_disabled: false,
    decision_id: stage === 'disabled' ? null : 'decision-1',
    decision_revision: stage === 'disabled' ? null : '1',
    scorecard_id: consumerReadEnabled ? 'scorecard-1' : null,
    scorecard_input_hash: consumerReadEnabled ? 'hash-1' : null,
    state: stage === 'disabled' ? 'decision_missing' : 'decision_applied',
    reason: 'test',
  }
}

function service(stage: AtomicUnitRolloutStage) {
  const getEffectiveRollout = vi.fn().mockResolvedValue(effective(stage))
  return {
    service: new AtomicUnitConsumerRoutingService({ getEffectiveRollout }, [cell]),
    getEffectiveRollout,
  }
}

describe('AtomicUnitConsumerRoutingService', () => {
  it.each(['disabled', 'fixture_only', 'retired'] as const)(
    'keeps legacy primary when the exact cell is %s',
    async (stage) => {
      const { service: routing } = service(stage)
      const result = await routing.resolve({
        tenant_id: 'tenant-1',
        cohort: 'control',
        cell_id: cell.cell_id,
      })

      expect(result.primary_read).toBe('legacy')
      expect(result.shadow_read_enabled).toBe(false)
      expect(result.fallback_allowed).toBe(false)
    }
  )

  it('keeps legacy primary and enables an observational read in shadow', async () => {
    const { service: routing } = service('shadow')
    const result = await routing.resolve({
      tenant_id: 'tenant-1',
      cohort: 'control',
      cell_id: cell.cell_id,
    })

    expect(result.primary_read).toBe('legacy')
    expect(result.shadow_read_enabled).toBe(true)
    expect(result.fallback_allowed).toBe(false)
  })

  it('selects an atomic canary read only for the server-selected canary cohort', async () => {
    const { service: routing } = service('canary_read')

    const control = await routing.resolve({
      tenant_id: 'tenant-1',
      cohort: 'control',
      cell_id: cell.cell_id,
    })
    const canary = await routing.resolve({
      tenant_id: 'tenant-1',
      cohort: 'canary',
      cell_id: cell.cell_id,
    })

    expect(control.primary_read).toBe('legacy')
    expect(control.shadow_read_enabled).toBe(true)
    expect(canary.primary_read).toBe('atomic')
    expect(canary.shadow_read_enabled).toBe(false)
  })

  it('preserves fallback only for the preferred-with-fallback stage', async () => {
    const preferred = await service('preferred_with_fallback').service.resolve({
      tenant_id: 'tenant-1',
      cohort: 'control',
      cell_id: cell.cell_id,
    })
    const defaultRoute = await service('default').service.resolve({
      tenant_id: 'tenant-1',
      cohort: 'control',
      cell_id: cell.cell_id,
    })

    expect(preferred).toMatchObject({ primary_read: 'atomic', fallback_allowed: true })
    expect(defaultRoute).toMatchObject({ primary_read: 'atomic', fallback_allowed: false })
  })

  it('uses only the immutable capability identity bound to the server-owned cell', async () => {
    const { service: routing, getEffectiveRollout } = service('shadow')
    await routing.resolve({
      tenant_id: ' tenant-1 ',
      cohort: 'control',
      cell_id: cell.cell_id,
    })

    expect(getEffectiveRollout).toHaveBeenCalledWith({
      tenant_id: 'tenant-1',
      capability_id: cell.capability_id,
      capability_version: cell.capability_version,
    })
  })

  it('rejects unknown route cells before consulting rollout state', async () => {
    const { service: routing, getEffectiveRollout } = service('default')

    await expect(
      routing.resolve({ tenant_id: 'tenant-1', cohort: 'control', cell_id: 'not-registered' })
    ).rejects.toThrow('Atomic Unit consumer route cell is not registered')
    expect(getEffectiveRollout).not.toHaveBeenCalled()
  })

  it('fails closed when rollout storage returns a stale exact cell identity', async () => {
    const getEffectiveRollout = vi.fn().mockResolvedValue({
      ...effective('default'),
      capability_version: '0.9.0',
    })
    const routing = new AtomicUnitConsumerRoutingService({ getEffectiveRollout }, [cell])

    await expect(
      routing.resolve({ tenant_id: 'tenant-1', cohort: 'control', cell_id: cell.cell_id })
    ).rejects.toThrow('Atomic Unit rollout identity does not match the exact consumer cell')
  })

  it.each(Object.keys(cell))('rejects wildcard route-cell field %s', (field) => {
    const wildcardCell = { ...cell, [field]: '*' }

    expect(
      () => new AtomicUnitConsumerRoutingService({ getEffectiveRollout: vi.fn() }, [wildcardCell])
    ).toThrow(`Atomic Unit consumer route cells must be exact: ${field}`)
  })

  it('rejects duplicate server-owned route-cell ids', () => {
    expect(
      () =>
        new AtomicUnitConsumerRoutingService({ getEffectiveRollout: vi.fn() }, [cell, { ...cell }])
    ).toThrow('Atomic Unit consumer route cell ids must be unique.')
  })
})
