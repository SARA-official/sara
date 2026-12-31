import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../../config/env', () => ({
  env: new Proxy({ SARA_CORE_API_ONLY: true }, { get: (target, key) => target[key as keyof typeof target] ?? false }),
  workerQueueGateValues: ['asset_extract'],
  heartbeatLaneGateValues: ['email'],
  preparedAdvanceWorkLaneGateValues: ['email'],
  DEMO_ASSET_PROCESSING_TENANT_ID: '00000000-0000-4000-8000-000000000001',
}))
import { buildSessionTranscriptWithProvenance } from './context'

describe('presentation revision conversation references', () => {
  it('keeps references visible without asserting the stored artifact type', () => {
    const transcript = buildSessionTranscriptWithProvenance({
      steps: [],
      chatMessages: [
        {
          id: 'message-id',
          thread_id: 'thread-id',
          role: 'system',
          content: null,
          reasoning_content: null,
          used_snippets: null,
          sources: null,
          semantic_type: 'artifact_revision',
          message_params: {
            artifact_ref: 'art_2kdxj3fmqh8n7bpzq4sw6v',
            artifact_revision_ref: '99999999-9999-4999-8999-999999999999',
          },
          agent_session_id: null,
          agent_session_run_id: null,
          created_at: new Date('2026-10-11T08:00:00.000Z'),
        },
      ],
    })
    expect(transcript.messages[0]?.content).toContain(
      '[artifact artifact_ref=art_2kdxj3fmqh8n7bpzq4sw6v revision_ref=99999999-9999-4999-8999-999999999999]'
    )
    expect(transcript.messages[0]?.content).not.toContain('[presentation')
  })
})
