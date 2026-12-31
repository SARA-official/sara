import { getToolBrokerCapabilityOwner } from '../governance/CapabilityOwnershipRegistry'
import {
  toolBrokerRolloutStages,
  type ToolBrokerEffectiveRollout,
  type ToolBrokerRolloutStage,
} from './types'

export type ToolBrokerRolloutExecutionRole = 'user' | 'fixture' | 'shadow' | 'live_smoke'

export interface EffectiveRolloutCapabilityRef {
  capabilityId: string
  capabilityVersion: string
}

export interface EffectiveRolloutDecision {
  id: string
  to_stage: ToolBrokerRolloutStage
  emergency_disabled: boolean
  reason: string
}

export function isToolBrokerRolloutStage(value: unknown): value is ToolBrokerRolloutStage {
  return typeof value === 'string' && (toolBrokerRolloutStages as readonly string[]).includes(value)
}

function defaultDeniedRollout(
  capability: EffectiveRolloutCapabilityRef,
  reason: string,
  managed = false
): ToolBrokerEffectiveRollout {
  return {
    capability_id: capability.capabilityId,
    capability_version: capability.capabilityVersion,
    managed,
    stage: null,
    execution_allowed: false,
    emergency_disabled: false,
    decision_id: null,
    reason,
  }
}

export function evaluateToolBrokerEffectiveRollout(
  capability: EffectiveRolloutCapabilityRef,
  row: EffectiveRolloutDecision | null,
  executionRole: ToolBrokerRolloutExecutionRole
): ToolBrokerEffectiveRollout {
  const owner = getToolBrokerCapabilityOwner(capability.capabilityId, capability.capabilityVersion)
  if (!owner) {
    return defaultDeniedRollout(
      capability,
      'The capability is not registered in canonical Tool Broker ownership governance.'
    )
  }
  if (owner.exposure === 'fixture_only' && executionRole !== 'fixture') {
    return defaultDeniedRollout(
      capability,
      'The capability is restricted to controlled fixture replay and is not user-visible.',
      true
    )
  }
  if (!row || !isToolBrokerRolloutStage(row.to_stage)) {
    if (owner.governance === 'legacy_compatibility') {
      return {
        capability_id: capability.capabilityId,
        capability_version: capability.capabilityVersion,
        managed: false,
        stage: null,
        execution_allowed: true,
        emergency_disabled: false,
        decision_id: null,
        reason: null,
      }
    }
    if (owner.authorization === 'verified_connection_read') {
      return {
        capability_id: capability.capabilityId,
        capability_version: capability.capabilityVersion,
        managed: true,
        stage: null,
        execution_allowed: true,
        emergency_disabled: false,
        decision_id: null,
        reason:
          'Safe reads are authorized by the tenant connection and its verified provider access.',
      }
    }
    return defaultDeniedRollout(
      capability,
      'The capability is default-denied until an applied rollout decision enables this exact version.',
      true
    )
  }

  const emergencyDisabled = Boolean(row.emergency_disabled)
  const verifiedConnectionRead = owner.authorization === 'verified_connection_read'
  const executionAllowedForStage =
    row.to_stage === 'disabled'
      ? false
      : verifiedConnectionRead
        ? true
        : row.to_stage === 'shadow'
          ? executionRole === 'shadow'
          : row.to_stage === 'canary' || row.to_stage === 'preferred' || row.to_stage === 'default'
  return {
    capability_id: capability.capabilityId,
    capability_version: capability.capabilityVersion,
    managed: true,
    stage: row.to_stage,
    execution_allowed: !emergencyDisabled && executionAllowedForStage,
    emergency_disabled: emergencyDisabled,
    decision_id: row.id,
    reason: row.reason,
  }
}
