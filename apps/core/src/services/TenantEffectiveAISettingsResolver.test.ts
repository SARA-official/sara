import { describe, expect, it } from 'vitest'
import { SearchService } from './SearchService'
import {
  TenantEffectiveAISettingsResolver,
  type TenantSettingReader,
} from './TenantEffectiveAISettingsResolver'

class MutableTenantSettings implements TenantSettingReader {
  readonly values = new Map<string, unknown>()
  readonly reads: Array<{ tenantId: string; key: string }> = []

  async getSetting<T>(tenantId: string, key: string): Promise<T | null> {
    this.reads.push({ tenantId, key })
    return (this.values.get(`${tenantId}:${key}`) as T | undefined) ?? null
  }

  set(tenantId: string, key: string, value: unknown): void {
    this.values.set(`${tenantId}:${key}`, value)
  }
}

describe('TenantEffectiveAISettingsResolver', () => {
  it('isolates search provider policy by tenant in the same process', async () => {
    const settings = new MutableTenantSettings()
    settings.set('tenant-a', 'search_provider', { provider: 'brave' })
    settings.set('tenant-b', 'search_provider', { provider: 'serper' })
    const service = new SearchService(new TenantEffectiveAISettingsResolver(settings))

    await expect(service.resolveTenantPolicy('tenant-a')).resolves.toEqual({
      provider: 'brave',
      source: 'tenant_override',
    })
    await expect(service.resolveTenantPolicy('tenant-b')).resolves.toEqual({
      provider: 'serper',
      source: 'tenant_override',
    })
  })

  it('re-reads committed values for each request instead of caching tenant authority', async () => {
    const settings = new MutableTenantSettings()
    const resolver = new TenantEffectiveAISettingsResolver(settings)
    settings.set('tenant-a', 'search_provider', { provider: 'brave' })

    await expect(resolver.resolveSearchPolicy('tenant-a')).resolves.toMatchObject({
      provider: 'brave',
    })
    settings.set('tenant-a', 'search_provider', { provider: 'serper' })
    await expect(resolver.resolveSearchPolicy('tenant-a')).resolves.toMatchObject({
      provider: 'serper',
    })
    expect(settings.reads).toHaveLength(2)
  })

  it('normalizes one tenant AI runtime value for generation and embedding consumers', async () => {
    const settings = new MutableTenantSettings()
    settings.set('tenant-a', 'ai_runtime', {
      default_model: ' tenant-default ',
      fallback_model: ' tenant-fallback ',
      auxiliary_model: ' tenant-auxiliary ',
      auxiliary_fallback_model: ' tenant-auxiliary-fallback ',
      knowledge_generation_model: ' tenant-generator ',
      knowledge_generation_temperature: 1.5,
      knowledge_generation_max_tokens: 99999,
      knowledge_generation_enabled: false,
      knowledge_embeddings_enabled: true,
      knowledge_embedding_provider_name: ' OpenAI ',
      knowledge_embedding_model: ' text-embedding-tenant ',
      voice_input_model: ' tenant-voice-input ',
    })
    const resolver = new TenantEffectiveAISettingsResolver(settings)

    await expect(resolver.resolveAIRuntimeSettings('tenant-a')).resolves.toEqual({
      fallbackModel: 'tenant-fallback',
      auxiliaryFallbackModel: 'tenant-auxiliary-fallback',
      knowledgeGenerationTemperature: 1,
      knowledgeGenerationMaxTokens: 16384,
      knowledgeGenerationEnabled: false,
      knowledgeEmbeddingsEnabled: true,
      knowledgeEmbeddingProviderName: 'openai',
      knowledgeEmbeddingModel: 'text-embedding-tenant',
      voiceInputModel: 'tenant-voice-input',
      source: 'tenant_override',
    })
  })

  it('leaves fallbackModel null unless the tenant chose one', async () => {
    const settings = new MutableTenantSettings()
    settings.set('tenant-a', 'ai_runtime', { default_model: 'tenant-default' })
    const resolver = new TenantEffectiveAISettingsResolver(settings)

    // No fallback means a failed turn stays failed: nothing silently answers for the
    // model the tenant actually chose.
    await expect(resolver.resolveAIRuntimeSettings('tenant-a')).resolves.toMatchObject({
      fallbackModel: null,
    })
  })

  it('keeps the auxiliary fallback separate from the chat fallback', async () => {
    const settings = new MutableTenantSettings()
    settings.set('tenant-a', 'ai_runtime', {
      default_model: 'tenant-default',
      fallback_model: 'tenant-chat-fallback',
    })
    const resolver = new TenantEffectiveAISettingsResolver(settings)

    // The auxiliary tier does not inherit the chat fallback: background work runs on a cheaper
    // model on purpose, and a chat-grade outage decision must not silently reshape its cost.
    await expect(resolver.resolveAIRuntimeSettings('tenant-a')).resolves.toMatchObject({
      fallbackModel: 'tenant-chat-fallback',
      auxiliaryFallbackModel: null,
    })
  })

  it('fails closed when a request or job omits tenant context', async () => {
    const resolver = new TenantEffectiveAISettingsResolver(new MutableTenantSettings())
    const search = new SearchService(resolver)

    await expect(resolver.resolveAIRuntimeSettings('')).rejects.toThrow('Tenant context')
    await expect(search.search({ query: 'security' }, { tenantId: '' })).rejects.toThrow(
      'tenant context'
    )
  })
})
