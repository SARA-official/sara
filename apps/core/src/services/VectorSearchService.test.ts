import { describe, expect, it, vi } from 'vitest'
import { VectorSearchService } from './VectorSearchService'

const runtime = {
  tenantId: 'tenant-a',
  auth: {
    apiKey: 'not-used-by-test',
    keyId: '11111111-1111-4111-8111-111111111111',
    providerName: 'openai',
    providerType: 'openai',
  },
  provider: 'openai',
  model: 'text-embedding-3-small',
  supportsBatch: true,
  tier: 'primary' as const,
}

describe('VectorSearchService', () => {
  it('uses the canonical tenant embedding runtime without reconstructing cost', async () => {
    const embeddingService = {
      resolveEmbeddingRuntime: vi.fn().mockResolvedValue(runtime),
      generateEmbeddingVector: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]),
    }
    const service = new VectorSearchService(embeddingService)

    await expect(service.generateEmbedding('hello', 'tenant-a')).resolves.toEqual({
      vector: [0.1, 0.2, 0.3],
      model: 'text-embedding-3-small',
      tokens: null,
      cost: null,
    })
    expect(embeddingService.resolveEmbeddingRuntime).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      tier: 'primary',
    })
    expect(embeddingService.generateEmbeddingVector).toHaveBeenCalledWith(runtime, 'hello')
  })

  it('fails closed when the tenant has no active embedding runtime', async () => {
    const service = new VectorSearchService({
      resolveEmbeddingRuntime: vi.fn().mockResolvedValue(null),
      generateEmbeddingVector: vi.fn(),
    })

    await expect(service.generateEmbedding('hello', 'tenant-a')).rejects.toThrow(
      'TENANT_EMBEDDING_RUNTIME_UNAVAILABLE'
    )
  })
})
