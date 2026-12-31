import { describe, expect, it } from 'vitest'
import { normalizeProviderKey } from '../ai-runtime/capabilities/providerCapabilities'
import {
  deriveProviderNameFromBaseUrl,
  detectProviderFromModel,
  detectProviderName,
} from './ApiKeyService'

describe('detectProviderName', () => {
  it('keeps the provider type when there is no custom base URL', () => {
    expect(detectProviderName(undefined, 'openai')).toBe('openai')
    expect(detectProviderName(null, 'openrouter')).toBe('openrouter')
  })

  it('recognises the hosts that already have keys in the field', () => {
    expect(detectProviderName('https://api.z.ai/api/paas/v4/', 'openai')).toBe('zai')
    expect(detectProviderName('https://open.bigmodel.cn/api/paas/v4/', 'openai')).toBe('zai')
    expect(detectProviderName('https://api.deepseek.com/v1', 'openai')).toBe('deepseek')
    expect(detectProviderName('https://openrouter.ai/api/v1', 'openrouter')).toBe('openrouter')
    expect(detectProviderName('https://api.openai.com/v1', 'openai')).toBe('openai')
  })

  // The incident: an Aliyun compatible-mode base URL was unrecognised, so the
  // name fell back to the provider type 'openai' and the upsert overwrote the
  // workspace's real OpenAI key.
  it('names an Aliyun compatible-mode endpoint qwen, not openai', () => {
    expect(
      detectProviderName('https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'openai')
    ).toBe('qwen')
    expect(
      detectProviderName(
        'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
        'openai'
      )
    ).toBe('qwen')
  })

  it('never collapses an unknown OpenAI-compatible host onto the provider type', () => {
    for (const url of [
      'https://api.example-ai.com/v1',
      'https://llm.internal.acme.io/v1',
      'https://inference.somevendor.net/openai/v1',
    ]) {
      expect(detectProviderName(url, 'openai')).not.toBe('openai')
    }
  })

  it('falls back to the provider type only when no host slug can be derived', () => {
    expect(detectProviderName('not a url', 'openai')).toBe('openai')
  })
})

describe('detectProviderFromModel', () => {
  // Credentials are resolved from the model id alone, so a model whose provider
  // is not recognised here silently borrows another provider's key. That is the
  // same failure as the incident, one layer down.
  it('routes every registered Qwen model to the qwen credential, never to openai', () => {
    for (const model of ['qwen3.8-max', 'qwen3.7-plus', 'qwen3.8-flash']) {
      expect(detectProviderFromModel(model), model).toBe('qwen')
    }
  })

  it('still routes the other known families to their own credential', () => {
    expect(detectProviderFromModel('gpt-4.1')).toBe('openai')
    expect(detectProviderFromModel('deepseek-v4-flash')).toBe('deepseek')
    expect(detectProviderFromModel('glm-4.5')).toBe('zai')
    expect(detectProviderFromModel('claude-sonnet-4')).toBe('anthropic')
    expect(detectProviderFromModel('z-ai/glm-5.2')).toBe('openrouter')
  })

  // A GLM runtime profile is persisted with the provider the registry
  // normalises to ('zai'), while the override path names the provider from the
  // model id. When those two disagreed, the same model resolved a credential
  // one way and reported it missing the other way.
  it('names glm the same provider the registry normalises a profile to', () => {
    expect(detectProviderFromModel('glm-4.5')).toBe(normalizeProviderKey('zhipu'))
    expect(detectProviderName('https://api.z.ai/api/paas/v4/', 'openai')).toBe(
      detectProviderFromModel('glm-4.5')
    )
  })
})

describe('deriveProviderNameFromBaseUrl', () => {
  it('slugs the meaningful host label', () => {
    expect(deriveProviderNameFromBaseUrl('https://api.moonshot.cn/v1')).toBe('moonshot')
    expect(deriveProviderNameFromBaseUrl('https://api.example-ai.com/v1')).toBe('example-ai')
    expect(deriveProviderNameFromBaseUrl('https://www.vendor.org/v1')).toBe('vendor')
  })

  it('returns null when the URL cannot be parsed or yields nothing usable', () => {
    expect(deriveProviderNameFromBaseUrl('not a url')).toBeNull()
    expect(deriveProviderNameFromBaseUrl('https://api.com/v1')).toBeNull()
  })

  it('only ever produces slug-safe names', () => {
    for (const url of [
      'https://api.example-ai.com/v1',
      'https://llm.internal.acme.io/v1',
      'https://api.moonshot.cn/v1',
    ]) {
      expect(deriveProviderNameFromBaseUrl(url)).toMatch(/^[a-z0-9][a-z0-9._-]{0,63}$/)
    }
  })
})
