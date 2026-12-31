import { describe, expect, it } from 'vitest'
import { hasRecordedRunReadHistory, initializeRunReadHistory } from './ChatRunReadHistory'

describe('new run read capture receipt', () => {
  it('adds a fresh capture receipt while preserving the pinned tool scope without mutating it', () => {
    const scope = { tools: [{ name: 'fixture' }], hash: 'fixture-hash' }
    const recorded = initializeRunReadHistory(scope)
    expect(scope).not.toHaveProperty('read_history')
    expect(recorded.tools).toBe(scope.tools)
    expect(recorded.hash).toBe(scope.hash)
    expect(hasRecordedRunReadHistory(recorded)).toBe(true)
    expect(hasRecordedRunReadHistory(initializeRunReadHistory(null))).toBe(true)
    expect(hasRecordedRunReadHistory(initializeRunReadHistory(undefined))).toBe(true)
  })
  it.each([null, [], {}, { read_history: true }, { read_history: { schema: 'other' } },
    { read_history: { schema: 'sara.chat-run.read-history.v1', sources: 'tool_broker_run' } }])(
    'does not backfill an absent, invalid or incomplete legacy receipt %j', scope => {
      expect(hasRecordedRunReadHistory(scope)).toBe(false)
    })
})
