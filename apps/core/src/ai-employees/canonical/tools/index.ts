import { findCanonicalAgentToolRegistryEntry } from './registry'
import type { RegisteredInternalWriteName } from '../../../toolbroker/writes/PlannerReportCapability'
import { canonicalAgentToolSchemas, type CanonicalAgentToolName } from './schemas'

export * from './schemas'
export * from './metadata'
export * from './definitions'
export * from './registry'
export * from './contracts'
export * from './rendering'
export * from './scopes'

export function getCanonicalAgentToolSchema(name: CanonicalAgentToolName | RegisteredInternalWriteName) {
  const schema = findCanonicalAgentToolRegistryEntry(name)?.schema
    ?? new Map(Object.entries(canonicalAgentToolSchemas)).get(name)
  if (!schema) throw new Error(`Canonical agent runtime schema not found: ${name}`)
  return schema
}
