import { describe, expect, it } from 'vitest'

import { decideWorkloadModel, resolveChatUtilityFallbackModel } from './modelPolicy'

describe('decideWorkloadModel', () => {
  it('leaves the model to the stored setting when the caller names none', () => {
    for (const nothing of [null, undefined, '  '])
      expect(decideWorkloadModel(nothing)).toEqual({ model: null, source: 'workload_binding' })
  })

  it('hands a caller model through, so a workload that forbids one can reject it loudly', () => {
    expect(decideWorkloadModel('caller-model')).toEqual({ model: 'caller-model', source: 'caller_override' })
  })

  it('never sends a retired model id', () => {
    expect(decideWorkloadModel('gpt-4o-mini')).toEqual({ model: null, source: 'workload_binding' })
  })
})

describe('request-only Utility fallback selection', () => {
  it.each([
    ['qwen3.8-flash', 'qwen3.8-flash', null],
    ['qwen3.8-flash', 'tokenplan/qwen3.8-flash', null],
    ['tokenplan/qwen3.8-flash', 'qwen3.8-flash', null],
    ['qwen3.8-flash', 'deepseek-v4-flash', 'deepseek-v4-flash'],
    ['tokenplan/deepseek-v4.1-flash', 'tokenplan/deepseek-v4.1-flash', null],
    ['qwen3.8-flash', null, null],
  ] as const)('uses the stored fallback, and none when it is the failing model itself (%s/%s)', (primaryModel, auxiliaryFallbackModel, expected) => {
    expect(resolveChatUtilityFallbackModel({ primaryModel, auxiliaryFallbackModel })).toBe(expected)
  })
})
