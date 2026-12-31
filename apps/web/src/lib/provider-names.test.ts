import { describe, expect, it } from 'vitest'

import {
  PROVIDER_NAME_PATTERN,
  deriveProviderNameFromBaseUrl,
  slugifyProviderName,
  suggestProviderName,
} from './provider-names'

describe('suggestProviderName', () => {
  it('uses the provider type when there is no base URL', () => {
    expect(suggestProviderName('', 'openai')).toBe('openai')
    expect(suggestProviderName('', 'anthropic')).toBe('anthropic')
  })

  it('recognises known OpenAI-compatible hosts', () => {
    expect(suggestProviderName('https://api.deepseek.com/v1', 'openai')).toBe('deepseek')
    expect(suggestProviderName('https://api.z.ai/api/paas/v4/', 'openai')).toBe('zai')
    expect(suggestProviderName('https://openrouter.ai/api/v1', 'openrouter')).toBe('openrouter')
  })

  // The incident: an Aliyun base URL suggested 'openai', which then overwrote
  // the workspace's real OpenAI key.
  it('suggests qwen for an Aliyun compatible-mode endpoint', () => {
    expect(
      suggestProviderName('https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'openai')
    ).toBe('qwen')
  })

  it('never suggests the bare provider type for an unknown custom host', () => {
    expect(suggestProviderName('https://api.example-ai.com/v1', 'openai')).toBe('example-ai')
    expect(suggestProviderName('https://llm.acme.io/v1', 'openai')).not.toBe('openai')
  })

  it('always suggests a name the server will accept', () => {
    for (const url of [
      '',
      'https://api.deepseek.com/v1',
      'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      'https://api.example-ai.com/v1',
      'https://LLM.Acme.IO/v1',
    ]) {
      expect(suggestProviderName(url, 'openai')).toMatch(PROVIDER_NAME_PATTERN)
    }
  })
})

describe('slugifyProviderName', () => {
  it('makes free text safe without rejecting it', () => {
    expect(slugifyProviderName('My Qwen Key')).toBe('my-qwen-key')
    expect(slugifyProviderName('  QWEN  ')).toBe('qwen')
    expect(slugifyProviderName('--leading')).toBe('leading')
  })

  it('caps the length at what the column and the server accept', () => {
    expect(slugifyProviderName('a'.repeat(200))).toHaveLength(64)
  })
})

describe('deriveProviderNameFromBaseUrl', () => {
  it('returns null when nothing usable can be derived', () => {
    expect(deriveProviderNameFromBaseUrl('nonsense')).toBeNull()
    expect(deriveProviderNameFromBaseUrl('https://api.com/v1')).toBeNull()
  })
})
