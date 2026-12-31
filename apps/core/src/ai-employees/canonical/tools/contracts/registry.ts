import {
  canonicalAgentNativeToolDefinitions,
  type CanonicalAgentToolDefinition,
} from '../definitions'
import type { CanonicalAgentToolMetadata } from '../metadata'
import type { CanonicalAgentRegistryToolName } from '../registry'

export interface CanonicalAgentToolContract {
  name: CanonicalAgentRegistryToolName
  description: string
  metadata: CanonicalAgentToolMetadata
  definition: CanonicalAgentToolDefinition
}

const definitionsByName = new Map(
  canonicalAgentNativeToolDefinitions.map((definition) => [
    definition.name,
    definition,
  ])
)

export function getCanonicalAgentToolContract(
  name: CanonicalAgentRegistryToolName
): CanonicalAgentToolContract {
  const definition = definitionsByName.get(name)
  if (!definition) {
    throw new Error(`Canonical agent runtime tool definition not found: ${name}`)
  }

  return {
    name,
    description: definition.description,
    metadata: definition.metadata,
    definition,
  }
}

export function listCanonicalAgentToolContracts(
  names: CanonicalAgentRegistryToolName[] = canonicalAgentNativeToolDefinitions.map(
    (definition) => definition.name
  )
): CanonicalAgentToolContract[] {
  return names.map((name) => getCanonicalAgentToolContract(name))
}
