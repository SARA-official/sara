import type { ToolBrokerCapabilityAvailability } from '../../../../toolbroker/types'
import {
  assertToolBrokerCapabilityFallbackRegistry,
  resolveToolBrokerFallbackAccess,
  toolBrokerCapabilityFallbacks,
  type ToolBrokerCohortStage,
  type ToolBrokerFallbackRetirementState,
} from '../../../../toolbroker/governance/CapabilityFallbackRegistry'

export const CANONICAL_AGENT_RAW_CONNECTOR_FALLBACK_POLICY_SCHEMA =
  'sara.canonical-agent.raw-connector-fallback-policy.v1' as const

export interface CanonicalAgentRawConnectorFallbackBinding {
  capability_id: string
  capability_version: string
  fallback_capability_id: string
  fallback_capability_version: string
  fallback_entrypoint: string
  connection_id: string
  resource_key: string
  rollout_stage: ToolBrokerCohortStage
  retirement_decision_id: string | null
  lifecycle: 'active' | 'logically_retired'
  execution_allowed: boolean
  model_visible: false
}

export interface CanonicalAgentRawConnectorFallbackPolicy {
  schema: typeof CANONICAL_AGENT_RAW_CONNECTOR_FALLBACK_POLICY_SCHEMA
  status: 'not_applicable' | 'guarded' | 'blocked'
  graph_snapshot_id: string | null
  bindings: CanonicalAgentRawConnectorFallbackBinding[]
  reason: string
}

export interface CanonicalAgentRawConnectorCallAccess {
  allowed: boolean
  reason: string
  binding: CanonicalAgentRawConnectorFallbackBinding | null
}

function normalizedStage(value: unknown): ToolBrokerCohortStage | null {
  if (value == null) return 'disabled'
  return value === 'disabled' ||
    value === 'shadow' ||
    value === 'canary' ||
    value === 'preferred' ||
    value === 'default'
    ? value
    : null
}

function blockedPolicy(reason: string): CanonicalAgentRawConnectorFallbackPolicy {
  return {
    schema: CANONICAL_AGENT_RAW_CONNECTOR_FALLBACK_POLICY_SCHEMA,
    status: 'blocked',
    graph_snapshot_id: null,
    bindings: [],
    reason,
  }
}

/**
 * Builds the model-independent policy that protects capability-local legacy
 * fallbacks. Exact capability identity and the pinned graph are authoritative;
 * provider names, resource aliases, and user text are deliberately ignored.
 */
export function buildCanonicalAgentRawConnectorFallbackPolicy(input: {
  hasConnectedSystems: boolean
  graphSnapshotId: string | null
  capabilities: readonly ToolBrokerCapabilityAvailability[] | null
  retirementStates: readonly ToolBrokerFallbackRetirementState[] | null
}): CanonicalAgentRawConnectorFallbackPolicy {
  if (!input.hasConnectedSystems) {
    return {
      schema: CANONICAL_AGENT_RAW_CONNECTOR_FALLBACK_POLICY_SCHEMA,
      status: 'not_applicable',
      graph_snapshot_id: null,
      bindings: [],
      reason: 'no_connected_systems',
    }
  }

  try {
    assertToolBrokerCapabilityFallbackRegistry()
  } catch {
    return blockedPolicy('fallback_registry_invalid')
  }

  const graphSnapshotId = input.graphSnapshotId?.trim() || null
  if (!graphSnapshotId || !input.capabilities) {
    return blockedPolicy('capability_graph_unavailable')
  }
  if (!input.retirementStates) return blockedPolicy('fallback_retirement_state_unavailable')

  const bindings: CanonicalAgentRawConnectorFallbackBinding[] = []
  const seenBindings = new Set<string>()

  for (const fallback of toolBrokerCapabilityFallbacks) {
    const retirementMatches = input.retirementStates.filter(
      (state) =>
        state.capability_id === fallback.capability_id &&
        state.capability_version === fallback.capability_version &&
        state.fallback_capability_id === fallback.fallback_capability_id &&
        state.fallback_capability_version === fallback.fallback_capability_version
    )
    if (retirementMatches.length > 1) {
      return blockedPolicy('duplicate_fallback_retirement_state')
    }
    const retirementState = retirementMatches[0] ?? null
    const matches = input.capabilities.filter(
      (capability) =>
        capability.card.id === fallback.capability_id &&
        capability.card.version === fallback.capability_version
    )

    for (const capability of matches) {
      const stage = normalizedStage(capability.rollout?.stage)
      const connectionId = capability.connection?.id?.trim()
      const resourceKey = capability.resource?.resource_key?.trim()
      if (
        !stage ||
        !connectionId ||
        !resourceKey ||
        capability.rollout?.capability_id !== fallback.capability_id ||
        capability.rollout?.capability_version !== fallback.capability_version
      ) {
        return blockedPolicy('fallback_binding_ambiguous')
      }

      const access = resolveToolBrokerFallbackAccess({ fallback, stage, retirementState })
      if (access.model_visible !== false) {
        return blockedPolicy('fallback_model_visibility_invalid')
      }

      const bindingKey = [
        fallback.capability_id,
        fallback.capability_version,
        connectionId,
        resourceKey,
      ].join('\u0000')
      if (seenBindings.has(bindingKey)) {
        return blockedPolicy('duplicate_fallback_binding')
      }
      seenBindings.add(bindingKey)
      bindings.push({
        capability_id: fallback.capability_id,
        capability_version: fallback.capability_version,
        fallback_capability_id: fallback.fallback_capability_id,
        fallback_capability_version: fallback.fallback_capability_version,
        fallback_entrypoint: fallback.fallback_entrypoint,
        connection_id: connectionId,
        resource_key: resourceKey,
        rollout_stage: stage,
        retirement_decision_id: retirementState?.decision_id ?? null,
        lifecycle: access.lifecycle,
        execution_allowed: access.execution_allowed,
        model_visible: access.model_visible,
      })
    }
  }

  return {
    schema: CANONICAL_AGENT_RAW_CONNECTOR_FALLBACK_POLICY_SCHEMA,
    status: 'guarded',
    graph_snapshot_id: graphSnapshotId,
    bindings: bindings.sort((left, right) => {
      const leftKey = `${left.capability_id}\u0000${left.capability_version}\u0000${left.connection_id}\u0000${left.resource_key}`
      const rightKey = `${right.capability_id}\u0000${right.capability_version}\u0000${right.connection_id}\u0000${right.resource_key}`
      return leftKey.localeCompare(rightKey)
    }),
    reason: 'exact_version_fallbacks_guarded_by_pinned_graph',
  }
}

export function shouldExposeCanonicalAgentRawConnectorTool(input: {
  policy: CanonicalAgentRawConnectorFallbackPolicy | null | undefined
  hasConnectedSystems: boolean
}): boolean {
  if (!input.hasConnectedSystems) return true
  return input.policy?.status === 'guarded' && Boolean(input.policy.graph_snapshot_id)
}

export function resolveCanonicalAgentRawConnectorCallAccess(input: {
  policy: CanonicalAgentRawConnectorFallbackPolicy | null | undefined
  connectionId: string
  resourceKey: string
}): CanonicalAgentRawConnectorCallAccess {
  const policy = input.policy
  if (!policy || policy.status === 'blocked') {
    return {
      allowed: false,
      reason: policy?.reason ?? 'fallback_policy_missing',
      binding: null,
    }
  }
  if (policy.status === 'not_applicable') {
    return { allowed: true, reason: policy.reason, binding: null }
  }

  const matches = policy.bindings.filter(
    (binding) =>
      binding.connection_id === input.connectionId && binding.resource_key === input.resourceKey
  )
  if (matches.length > 1) {
    return { allowed: false, reason: 'fallback_binding_ambiguous', binding: null }
  }
  const binding = matches[0] ?? null
  if (!binding) {
    return { allowed: true, reason: 'unmodeled_dynamic_resource', binding: null }
  }
  return {
    allowed: false,
    reason:
      binding.lifecycle === 'logically_retired'
        ? 'capability_local_fallback_logically_retired'
        : 'capability_local_fallback_not_model_visible',
    binding,
  }
}
