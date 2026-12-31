import { describe, expect, it, vi } from 'vitest'

import { ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA } from './AtomicUnitRolloutService'
import {
  ATOMIC_UNIT_AU5_CAPABILITIES,
  createAtomicUnitAu5RoutingService,
  resolveAtomicUnitAu5Route,
} from './AtomicUnitAu5Routing'

describe('Atomic Unit AU5 routing', () => {
  it.each(
    Object.keys(ATOMIC_UNIT_AU5_CAPABILITIES) as Array<keyof typeof ATOMIC_UNIT_AU5_CAPABILITIES>
  )('binds %s to its exact default-off capability cell', async (consumer) => {
    const getEffectiveRollout = vi.fn().mockImplementation(async (key) => ({
      schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
      ...key,
      stage: 'disabled',
      enabled: false,
      shadow_evaluation_enabled: false,
      fixture_evaluation_enabled: false,
      consumer_read_enabled: false,
      fallback_allowed: false,
      emergency_disabled: false,
      decision_id: null,
      decision_revision: null,
      scorecard_id: null,
      scorecard_input_hash: null,
      state: 'decision_missing',
      reason: 'No governed decision.',
    }))
    const routing = createAtomicUnitAu5RoutingService({ getEffectiveRollout })

    const route = await resolveAtomicUnitAu5Route(routing, consumer, {
      tenantId: 'tenant-1',
      cohort: 'control',
    })

    expect(route).toMatchObject({ primary_read: 'legacy', shadow_read_enabled: false })
    expect(route.cell.label_key).not.toContain('*')
    expect(route.cell.object_family).not.toContain('all-supported')
    expect(getEffectiveRollout).toHaveBeenCalledWith({
      tenant_id: 'tenant-1',
      capability_id: ATOMIC_UNIT_AU5_CAPABILITIES[consumer].id,
      capability_version: ATOMIC_UNIT_AU5_CAPABILITIES[consumer].version,
    })
  })
})
