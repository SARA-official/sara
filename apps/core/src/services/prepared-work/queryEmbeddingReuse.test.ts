import { describe, expect, it, vi } from 'vitest'
import { PreparedEmbeddingService } from './PreparedEmbeddingService'
import { withQueryEmbeddingReuse } from './queryEmbeddingReuse'

const runtime = {
  provider: 'offline', model: 'test-embedding', baseUrl: 'http://127.0.0.1:1', apiKey: 'offline', version: 1,
}
const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000001'

function embeddingService() {
  const service = new PreparedEmbeddingService({} as never, runtime)
  const request = vi.spyOn(service as unknown as { requestEmbeddings: (...args: unknown[]) => Promise<unknown> }, 'requestEmbeddings')
    .mockResolvedValue({ data: [{ index: 0, embedding: [0.25, 0.5, 0.75] }], usage: { total_tokens: 2 } })
  return { service, request }
}

describe('query embedding reuse per question/turn', () => {
  it('embeds one question once inside the reuse scope', async () => {
    const { service, request } = embeddingService()
    await withQueryEmbeddingReuse(async () => {
      const first = await service.embedQuery({ tenantId, userId, query: 'Harness' })
      const second = await service.embedQuery({ tenantId, userId, query: '  Harness  ' })
      expect(first).toEqual(second)
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('does not share embeddings across different questions or scopes', async () => {
    const { service, request } = embeddingService()
    await withQueryEmbeddingReuse(async () => {
      await service.embedQuery({ tenantId, userId, query: 'Harness' })
      await service.embedQuery({ tenantId, userId, query: 'Optimierung' })
    })
    expect(request).toHaveBeenCalledTimes(2)
    await withQueryEmbeddingReuse(async () => {
      await service.embedQuery({ tenantId, userId, query: 'Harness' })
    })
    expect(request).toHaveBeenCalledTimes(3)
  })
})
