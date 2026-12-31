import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { KnowledgeFragmentService } from './KnowledgeFragmentService'

const { generateEmbedding } = vi.hoisted(() => ({ generateEmbedding: vi.fn() }))
vi.mock('./VectorSearchService', () => ({
  getVectorSearchService: () => ({ generateEmbedding }),
}))

beforeEach(() => { generateEmbedding.mockReset() })

describe('legacy vector search corpus admission', () => {
  it('returns an empty scoped corpus without requiring a provider or writing usage', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    const service = new KnowledgeFragmentService(db)
    await expect(service.vectorSearch('Ormavo', 'tenant-owner', {
      scope: 'contact', reference_id: 'contact-owner',
    })).resolves.toEqual([])
    expect(generateEmbedding).not.toHaveBeenCalled()
    expect(queries).toHaveLength(1)
    expect(queries[0]!.sql).toContain('"tenant_id" = $1')
    expect(queries[0]!.sql).toContain('"embedding" is not null')
    expect(queries[0]!.sql).toContain('"scope" = $2')
    expect(queries[0]!.sql).toContain('"reference_id" = $3')
    expect(queries[0]!.parameters).toEqual(['tenant-owner', 'contact', 'contact-owner', 1])
  })

  it('preserves the unavailable-runtime error for a nonempty corpus', async () => {
    const { db, queries } = createRecordingKysely(() => [{ id: 'fragment-a' }])
    const service = new KnowledgeFragmentService(db)
    generateEmbedding.mockRejectedValue(new Error('TENANT_EMBEDDING_RUNTIME_UNAVAILABLE'))
    await expect(service.vectorSearch('Ormavo', 'tenant-owner')).rejects.toThrow(
      'TENANT_EMBEDDING_RUNTIME_UNAVAILABLE',
    )
    expect(generateEmbedding).toHaveBeenCalledWith('Ormavo', 'tenant-owner')
    expect(queries).toHaveLength(1)
  })
})
