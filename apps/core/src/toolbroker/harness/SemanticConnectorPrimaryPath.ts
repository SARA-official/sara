import type { ToolBrokerCapabilityAvailability } from '../types'

export interface SemanticConnectorPrimaryPathCapability {
  capability_id: string
  capability_version: string
  provider: string
  entities: string[]
  modes: string[]
  connection_id: string
  resource_key: string
  available: boolean
  unavailable_reason: string | null
}

export type SemanticConnectorPrimaryPathDecision =
  | {
      action: 'allow_raw_fallback'
      capabilities: []
    }
  | {
      action: 'require_semantic_broker'
      capabilities: SemanticConnectorPrimaryPathCapability[]
    }

/**
 * This is intentionally a graph-only policy. It does not inspect user text,
 * provider names, operation paths, or guessed business aliases. A raw read is
 * redirected only when the chat's pinned graph already declares a reviewed
 * semantic capability for the exact connection/resource pair.
 */
export function resolveSemanticConnectorPrimaryPath(input: {
  capabilities: ToolBrokerCapabilityAvailability[]
  connectionId: string
  resourceKey: string
}): SemanticConnectorPrimaryPathDecision {
  const capabilities = input.capabilities
    .filter(
      (capability) =>
        capability.connection.id === input.connectionId &&
        capability.resource?.resource_key === input.resourceKey
    )
    .map((capability) => ({
      capability_id: capability.card.id,
      capability_version: capability.card.version,
      provider: capability.card.provider,
      entities: [...capability.card.entities],
      modes: [...capability.card.modes],
      connection_id: capability.connection.id,
      resource_key: capability.resource!.resource_key,
      available: capability.available,
      unavailable_reason: capability.unavailable_reason,
    }))
    .sort((left, right) => {
      const leftKey = `${left.provider}\u0000${left.capability_id}\u0000${left.capability_version}`
      const rightKey = `${right.provider}\u0000${right.capability_id}\u0000${right.capability_version}`
      return leftKey.localeCompare(rightKey)
    })

  return capabilities.length > 0
    ? { action: 'require_semantic_broker', capabilities }
    : { action: 'allow_raw_fallback', capabilities: [] }
}
