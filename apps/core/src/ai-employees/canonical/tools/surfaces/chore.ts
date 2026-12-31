import {
  resolveCanonicalAgentToolSurface,
  type CanonicalAgentToolSurfaceCapabilities,
} from './resolver'

export function getCanonicalAgentChoreToolDefinitions(
  capabilities: CanonicalAgentToolSurfaceCapabilities = {},
  tenantId?: string
) {
  return resolveCanonicalAgentToolSurface({
    sourceType: 'chore',
    tenantId,
    capabilities,
  }).tools
}

export const canonicalAgentChoreToolDefinitions = getCanonicalAgentChoreToolDefinitions()
