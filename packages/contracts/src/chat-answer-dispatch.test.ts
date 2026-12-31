import { describe, expect, it } from 'vitest'
import { chatAnswerDispatchSchema, readChatAnsweredBy } from './chat-contract'

describe('saved answer failover metadata', () => {
  it.each([
    { model: 'DeepSeek Flash', reason: 'PROVIDER_HTTP_ERROR' },
    { model: 'DeepSeek Flash', model_id: 'deepseek-v4-flash', provider: 'deepseek', reason: 'PROVIDER_HTTP_ERROR', http_status: 401 },
    { model: 'DeepSeek Flash', model_id: 'deepseek-v4-flash', provider: 'deepseek', reason: 'PROVIDER_STREAM_INTERRUPTED', http_status: null },
  ])('preserves new status/ID fields and accepts old records: %j', failedOverFrom => {
    const dispatch = { provider: 'qwen', model: 'qwen3.8-max', promptVersion: 'prompt-v1', failedOverFrom }
    expect(chatAnswerDispatchSchema.parse(dispatch)).toEqual(dispatch)
    const receipt = { provider: 'qwen', model: 'qwen3.8-max', model_label: 'Qwen Max',
      preset: null, prompt_id: 'prompt-v1', thinking_enabled: null, thinking_effort: null,
      thinking_budget: null, failed_over_from: failedOverFrom }
    expect(readChatAnsweredBy(JSON.stringify(receipt))).toEqual(receipt)
  })
})
