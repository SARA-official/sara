import { beforeEach, describe, expect, it, vi } from 'vitest'

const gateway = vi.hoisted(() => ({
  generate: vi.fn(),
}))

vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: class {
    generate = gateway.generate
  },
}))

import { getAIWorkloadDefinition } from '../../ai-runtime/workloads/catalog'
import { youtubeModel } from './ModelAdapter'

describe('YouTube model independence', () => {
  beforeEach(() => {
    gateway.generate.mockReset().mockResolvedValue({
      final_text: '{"summary":"ok"}',
      stop_reason: 'stop',
      model: 'youtube-selected-model',
      provider: 'openai',
      trace_id: 'trace-youtube',
      warnings: [],
    })
  })

  it('uses the acting tenant’s YouTube binding independently from Chat', async () => {
    const tenantId = 'tenant-from-server-scope'
    const userId = 'user-from-server-scope'
    const controller = new AbortController()

    const result = await youtubeModel.generate({
      scope: { tenantId, userId, traceId: 'trace-youtube' },
      system: 'system',
      prompt: 'prompt',
      logicalId: 'youtube-request',
      signal: controller.signal,
    })

    expect(gateway.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        workload: 'youtube.analysis',
        runtime_context: expect.objectContaining({
          tenant_id: tenantId,
          user_id: userId,
          runtime_key: 'youtube.analysis',
        }),
      })
    )
    expect(getAIWorkloadDefinition('youtube.analysis').runtime_key).not.toBe(
      getAIWorkloadDefinition('chat.primary').runtime_key
    )
    expect(result.model).toBe('youtube-selected-model')
  })
})
