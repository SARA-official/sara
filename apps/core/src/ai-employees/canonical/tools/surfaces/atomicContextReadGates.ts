import { createAtomicContextReadRoutingService } from '../../../../services/atomic-units/AtomicContextReadCapability'
import { listAtomicContextProfileContracts } from '../../../../services/atomic-units/AtomicContextProfileContract'
import type { AtomicUnitConsumerCohort } from '../../../../services/atomic-units/AtomicUnitConsumerRoutingService'
import type { AtomicUnitRolloutService } from '../../../../services/atomic-units/AtomicUnitRolloutService'
import {
  CANONICAL_AGENT_ATOMIC_CONTEXT_READ_CAPABILITY_ID,
  CANONICAL_AGENT_ATOMIC_CONTEXT_READ_CAPABILITY_VERSION,
  type CanonicalAgentAtomicContextReadConsumer,
  type CanonicalAgentAtomicContextReadGate,
  type CanonicalAgentAtomicContextReadGateState,
} from '../contracts'

export interface CanonicalAgentAtomicContextReadGateLoadInput {
  tenantId: string
  consumer: CanonicalAgentAtomicContextReadConsumer
  rollout: Pick<AtomicUnitRolloutService, 'getEffectiveRollout'>
  cohort?: AtomicUnitConsumerCohort
}

/**
 * Converts the governed Atomic Unit rollout ledger into exact model-surface
 * grants. The source runtime owns tenant, consumer, cohort, and profile; none
 * of those values can be supplied by the model or a user hint.
 */
export async function loadCanonicalAgentAtomicContextReadGates(
  input: CanonicalAgentAtomicContextReadGateLoadInput
): Promise<readonly CanonicalAgentAtomicContextReadGate[]> {
  const tenantId = input.tenantId.trim()
  if (!tenantId) return Object.freeze([])

  const routing = createAtomicContextReadRoutingService(input.rollout)
  const gates = await Promise.all(
    listAtomicContextProfileContracts().map(async (profile) => {
      let state: CanonicalAgentAtomicContextReadGateState = 'disabled'
      try {
        const route = await routing.resolve({
          tenant_id: tenantId,
          cohort: input.cohort ?? 'control',
          cell_id: profile.cellId,
        })
        state =
          route.rollout.state === 'decision_store_unavailable'
            ? 'undetermined'
            : route.rollout.emergency_disabled
              ? 'revoked'
              : route.primary_read === 'atomic'
                ? 'enabled'
                : route.shadow_read_enabled
                  ? 'shadow'
                  : 'disabled'
      } catch {
        state = 'undetermined'
      }

      return Object.freeze({
        tenant_id: tenantId,
        consumer: input.consumer,
        profile: profile.profile,
        capability_id: CANONICAL_AGENT_ATOMIC_CONTEXT_READ_CAPABILITY_ID,
        capability_version: CANONICAL_AGENT_ATOMIC_CONTEXT_READ_CAPABILITY_VERSION,
        cell_id: profile.cellId,
        state,
      } satisfies CanonicalAgentAtomicContextReadGate)
    })
  )

  return Object.freeze(gates)
}
