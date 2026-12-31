import {
  resolveCanonicalAgentToolSurface,
  type CanonicalAgentToolSurfaceCapabilities,
} from './resolver'

export function getCanonicalAgentTaskToolDefinitions(
  capabilities: CanonicalAgentToolSurfaceCapabilities = {},
  tenantId?: string
) {
  return resolveCanonicalAgentToolSurface({
    sourceType: 'task',
    tenantId,
    capabilities,
  }).tools
}

export const canonicalAgentTaskToolDefinitions = getCanonicalAgentTaskToolDefinitions()
