import { describe, expect, it } from 'vitest'
import type { ProviderModelCapability } from './api/ai-runtime'
import { reasoningEffortChoices } from './ai-thinking-level'

const capability = {
  provider: 'fixture',
  model: 'current-model',
  supportsThinking: false,
  supportsReasoning: true,
  supportedThinkingModes: [],
  supportedReasoningEfforts: ['low', 'medium', 'high', 'max', 'xhigh'],
  thinkingLevels: [
    { level: 'low', param: 'reasoning_effort', value: 'low' },
    { level: 'high', param: 'reasoning_effort', value: 'high' },
  ],
} as ProviderModelCapability

describe('capability-declared effort choices', () => {
  it('keeps the declared owner level and its provider-native value distinct', () => {
    expect(
      reasoningEffortChoices({
        ...capability,
        thinkingLevels: [{ level: 'max', param: 'reasoning_effort', value: 'xhigh' }],
      })
    ).toEqual([{ level: 'max', value: 'xhigh' }])
  })
  it('does not convert budget choices into effort values or invent missing levels', () => {
    expect(reasoningEffortChoices(null)).toEqual([])
    expect(reasoningEffortChoices({ ...capability, thinkingLevels: [] })).toEqual([])
    expect(
      reasoningEffortChoices({
        ...capability,
        thinkingLevels: [{ level: 'high', param: 'thinking_budget', value: 4096 }],
      })
    ).toEqual([])
  })
})
