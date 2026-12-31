import { describe, expect, it } from 'vitest'
import { KnowledgeEmbeddingService } from './KnowledgeEmbeddingService'
import { KnowledgeGenerationService } from './KnowledgeGenerationService'
import {
  TenantEffectiveAISettingsResolver,
  type TenantSettingReader,
} from './TenantEffectiveAISettingsResolver'

describe('knowledge runtime tenant-effective settings', () => {
  it('feeds generation and embedding from the same explicit tenant value', async () => {
    const reads: Array<{ tenantId: string; key: string }> = []
    const reader: TenantSettingReader = {
      async getSetting<T>(tenantId: string, key: string): Promise<T | null> {
        reads.push({ tenantId, key })
        if (tenantId !== 'tenant-job' || key !== 'ai_runtime') return null
        return {
          knowledge_generation_temperature: 0.35,
          knowledge_generation_max_tokens: 3072,
          knowledge_generation_enabled: true,
          knowledge_embeddings_enabled: true,
          knowledge_embedding_provider_name: 'openai',
          knowledge_embedding_model: 'tenant-embedding',
        } as T
      },
    }
    const resolver = new TenantEffectiveAISettingsResolver(reader)
    const generation = new KnowledgeGenerationService({} as any, resolver)
    const embedding = new KnowledgeEmbeddingService({} as any, resolver)

    const generationSettings = await generation.resolveKnowledgeRuntimeSettings('tenant-job')
    const embeddingSettings = await embedding.resolveEmbeddingRuntimeSettings('tenant-job')

    expect(generationSettings).toMatchObject({
      knowledgeGenerationTemperature: 0.35,
      knowledgeGenerationMaxTokens: 3072,
      knowledgeGenerationEnabled: true,
      knowledgeEmbeddingsEnabled: true,
      knowledgeEmbeddingProviderName: 'openai',
      knowledgeEmbeddingModel: 'tenant-embedding',
    })
    expect(embeddingSettings).toEqual({
      enabled: true,
      providerName: 'openai',
      model: 'tenant-embedding',
    })
    expect(reads).toEqual([
      { tenantId: 'tenant-job', key: 'ai_runtime' },
      { tenantId: 'tenant-job', key: 'ai_runtime' },
    ])
  })
})
