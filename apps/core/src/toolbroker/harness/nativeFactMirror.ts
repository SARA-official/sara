import type { CanonicalAgentVerifiedFactInput } from './CanonicalAgentContextBuilder'

/** Internal projection proof shared by the Builder and the compatibility bundle renderer. */
export function isPairedNativeVerifiedFact(entry: CanonicalAgentVerifiedFactInput): boolean {
  if (typeof entry === 'string' || entry.trust !== 'external_observation') return false
  const paired = entry.paired_native_tool_use_id
  if (typeof paired !== 'string' || paired.length === 0 || paired.length > 300 ||
      paired !== paired.trim()) return false
  const ref = `evidence:${paired}`, childPrefix = `${ref}/read/`
  const childIndex = entry.ref?.startsWith(childPrefix) ? entry.ref.slice(childPrefix.length) : null
  return entry.ref === ref || (childIndex !== null && /^(?:0|[1-9][0-9]*)$/.test(childIndex))
}

