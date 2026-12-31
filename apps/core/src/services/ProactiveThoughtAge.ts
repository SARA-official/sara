import type { ProactiveThought, StoredThought } from './ProactiveThoughtService'

// Detail cursors use character offsets in the serialized record. Keep the child key
// in its original position when translating between the stored and internal shapes.
export function fromStoredThought(stored: StoredThought): ProactiveThought {
  if (!Object.hasOwn(stored, 'thoughts')) return stored
  return Object.fromEntries(Object.entries(stored).map(([key, value]) =>
    [key === 'thoughts' ? 'unverifiedFindings' : key, value])) as ProactiveThought
}

export function toStoredThought(thought: ProactiveThought): StoredThought {
  if (!Object.hasOwn(thought, 'unverifiedFindings')) return thought
  return Object.fromEntries(Object.entries(thought).map(([key, value]) =>
    [key === 'unverifiedFindings' ? 'thoughts' : key, value])) as StoredThought
}

export function thoughtProgressAge(thought: ProactiveThought, asOf: number): number | null {
  // Older thoughts without an update date can establish age only when no progress was recorded.
  const unstarted = !thought.progress && !thought.findings?.length && !thought.unverifiedFindings?.length
  const since = Date.parse(thought.last_progress_at ?? (unstarted ? thought.origin.at : ''))
  return Number.isFinite(since) && Number.isFinite(asOf) ? Math.max(0, (asOf - since) / 86_400_000) : null
}
