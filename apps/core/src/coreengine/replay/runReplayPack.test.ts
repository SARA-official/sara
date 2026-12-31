import { describe, expect, test } from 'vitest'
import { runReplayPack } from './runReplayPack'

describe('runReplayPack', () => {
  test('passes when candidates match baseline', () => {
    const summary = runReplayPack([
      {
        label: 'case-1',
        mode: 'strict',
        baseline: {
          label: 'case-1',
          intent: { intent: 'tasks.search', payload: { limit: 5 } },
          anchors: { last_entity_refs: [] },
          policy_gate: 'instant',
          tool_calls: [{ type: 'tasks.search' }],
          execution_status: 'executed',
        },
      },
    ])
    expect(summary.total).toBe(1)
    expect(summary.failures).toEqual([])
  })

  test('fails when candidate drifts', () => {
    const summary = runReplayPack([
      {
        label: 'case-2',
        mode: 'strict',
        baseline: {
          label: 'case-2',
          intent: { intent: 'tasks.search', payload: { limit: 5 } },
          anchors: { last_entity_refs: [] },
          policy_gate: 'instant',
          tool_calls: [{ type: 'tasks.search' }],
          execution_status: 'executed',
        },
        candidate: {
          label: 'case-2',
          intent: { intent: 'timeline.query', payload: { limit: 5 } },
          anchors: { last_entity_refs: [] },
          policy_gate: 'instant',
          tool_calls: [{ type: 'timeline.query' }],
          execution_status: 'executed',
        },
      },
    ])
    expect(summary.total).toBe(1)
    expect(summary.failures.length).toBe(1)
  })
})
