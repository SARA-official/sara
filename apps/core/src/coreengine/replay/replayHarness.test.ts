import { describe, expect, test } from 'vitest'
import { compareReplayArtifacts } from './replayHarness'

const baseline = {
  label: 'follow-up-email-anchor',
  intent: { intent: 'email.thread_body_excerpt', payload: { thread_id: 't-1' } },
  anchors: {
    last_email_thread_id: 't-1',
    last_entity_refs: [{ entity_type: 'email_thread', entity_id: 't-1' }],
  },
  policy_gate: 'instant' as const,
  tool_calls: [{ type: 'email.thread_body_excerpt', payload: { thread_id: 't-1' } }],
  execution_status: 'executed' as const,
  semantic_keys: ['thread:t-1'],
}

describe('compareReplayArtifacts', () => {
  test('strict mode passes for identical artifacts', () => {
    const result = compareReplayArtifacts(baseline, baseline, 'strict')
    expect(result.ok).toBe(true)
    expect(result.reasons).toEqual([])
  })

  test('strict mode fails on tool sequence drift', () => {
    const result = compareReplayArtifacts(
      baseline,
      {
        ...baseline,
        tool_calls: [{ type: 'workspace.latest_tasks_and_mails', payload: { limit: 5 } }],
      },
      'strict'
    )
    expect(result.ok).toBe(false)
    expect(result.reasons).toContain('tool_sequence_mismatch')
  })

  test('tolerant mode accepts payload changes when decision class is stable', () => {
    const result = compareReplayArtifacts(
      baseline,
      {
        ...baseline,
        tool_calls: [{ type: 'email.thread_body_excerpt', payload: { thread_id: 't-2' } }],
        semantic_keys: ['thread:t-1'],
      },
      'tolerant'
    )
    expect(result.ok).toBe(true)
  })

  test('tolerant mode fails when semantic outcome drifts', () => {
    const result = compareReplayArtifacts(
      baseline,
      {
        ...baseline,
        semantic_keys: ['thread:t-9'],
      },
      'tolerant'
    )
    expect(result.ok).toBe(false)
    expect(result.reasons).toContain('semantic_result_mismatch')
  })
})
