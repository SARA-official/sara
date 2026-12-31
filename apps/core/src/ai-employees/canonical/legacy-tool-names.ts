import { normalizeLegacyToolName as normalizeToolName } from '@sara/contracts'
import type { CanonicalAgentRegistryToolName } from './tools/registry'

export { LEGACY_TOOL_NAMES_BY_CANONICAL, withLegacyToolNames } from '@sara/contracts'

export const normalizeLegacyToolName: <T extends string>(name: T) => T | CanonicalAgentRegistryToolName =
  normalizeToolName
