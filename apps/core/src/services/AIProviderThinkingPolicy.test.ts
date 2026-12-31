import { describe, expect, it } from 'vitest'
import { providerAllowsForcedToolChoice, providerThinkingRequestOptions } from './AIProviderThinkingPolicy'

describe('provider thinking policy', () => {
  it.each([
    ['deepseek','deepseek-v4-flash'], ['qwen','qwen3.8-flash'],
    ['tokenplan','deepseek-v4-flash-0731'], ['tokenplan','qwen3.8-flash'], ['tokenplan','glm-5.2'],
  ])('never disables %s/%s thinking just because a tool is required', (resolvedProvider, model) => {
    expect(providerThinkingRequestOptions({resolvedProvider,model,thinkingMode:'provider_default',requiredToolName:'submit_contract'})).toEqual({})
    expect(providerAllowsForcedToolChoice({resolvedProvider,model,thinkingEnabled:true})).toBe(false)
  })
  it('retains explicit workload OFF and allowed forced choice instead of changing that setting', () => {
    expect(providerThinkingRequestOptions({resolvedProvider:'deepseek',thinkingMode:'disabled'})).toEqual({thinking:{type:'disabled'}})
    expect(providerThinkingRequestOptions({resolvedProvider:'qwen',model:'qwen3.8-flash',thinkingMode:'disabled'})).toEqual({enable_thinking:false})
    expect(providerAllowsForcedToolChoice({resolvedProvider:'qwen',model:'qwen3.8-flash',thinkingEnabled:false})).toBe(true)
    expect(providerThinkingRequestOptions({resolvedProvider:'openai',thinkingMode:'disabled'})).toEqual({})
  })
  it('keeps a provider-supported forced choice and does not invent capability facts for unknown SDK models', () => {
    expect(providerAllowsForcedToolChoice({resolvedProvider:'openai',model:'gpt-4.1',thinkingEnabled:true})).toBe(true)
    expect(providerAllowsForcedToolChoice({resolvedProvider:'openai',model:'future-custom-model',thinkingEnabled:true})).toBe(true)
  })
})
