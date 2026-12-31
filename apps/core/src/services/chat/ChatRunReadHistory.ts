/** The run pins its capture contract; the existing Broker ledger owns the actual reads. */
const READ_HISTORY_SCHEMA = 'sara.chat-run.read-history.v1'

export function initializeRunReadHistory(snapshot: Record<string, unknown> | null | undefined) {
  return { ...snapshot, read_history: { schema: READ_HISTORY_SCHEMA,
    sources: 'tool_broker_run', knowledge: 'tool_broker_run' } }
}

/** Legacy rows without a capture receipt must not acquire an invented empty history. */
export function hasRecordedRunReadHistory(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false
  const receipt = (snapshot as Record<string, unknown>).read_history
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return false
  const value = receipt as Record<string, unknown>
  return value.schema === READ_HISTORY_SCHEMA && value.sources === 'tool_broker_run'
    && value.knowledge === 'tool_broker_run'
}
