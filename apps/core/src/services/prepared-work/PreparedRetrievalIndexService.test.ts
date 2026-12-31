import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { PreparedRetrievalIndexService } from './PreparedRetrievalIndexService'

const { source, generation } = vi.hoisted(() => ({ source: vi.fn(), generation: vi.fn() }))
vi.mock('./PreparedChunkService', () => ({
  assertPreparedSourceCurrent: source,
  readPreparedEmailSpeakerGeneration: generation,
  preparedChunkGenerationMatches: (
    _type: string,
    chunk: { speaker_generation: string },
    value: string
  ) => chunk.speaker_generation === value,
}))
vi.mock('./PreparedEmbeddingService', () => ({
  PreparedEmbeddingService: class {
    async resolveRuntimeForObject() {
      return { provider: 'test', model: 'test', version: 1 }
    }
  },
}))

const input = {
  tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  objectRefId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  sourceHash: 'legacy-source-hash',
}
beforeEach(() => {
  vi.resetAllMocks()
  source.mockResolvedValue({
    object_type: 'email_message',
    object_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    owner_user_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    source_identity: 'native-email',
    source_hash: input.sourceHash,
  })
})

describe('email speaker retrieval index generation', () => {
  it('does not mark the index ready if attribution changes before its write transaction', async () => {
    generation.mockResolvedValueOnce('before').mockResolvedValue('after')
    const { db, queries } = createRecordingKysely(() => [
      {
        id: 'chunk',
        chunk_hash: 'hash',
        vector_hash: 'vector',
        embedding_provider: 'test',
        embedding_model: 'test',
        chunker: 'prepared-chunker.v3.email-speakers',
        native_source_identity: 'native-email',
        speaker_generation: 'before',
      },
    ])
    await expect(new PreparedRetrievalIndexService(db).prepare(input)).rejects.toThrow(
      'STALE_EMAIL_SPEAKER_VIEW'
    )
    expect(queries.some((query) => query.sql.includes('prepared_retrieval_index_state'))).toBe(
      false
    )
    await db.destroy()
  })

  it('restricts exact email search to the authorized current speaker generation', async () => {
    generation.mockResolvedValue('current-generation')
    const { db, queries } = createRecordingKysely(() => [])
    expect(
      await new PreparedRetrievalIndexService(db).searchExact({ ...input, query: 'question' })
    ).toEqual([])
    expect(source).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ tenantId: input.tenantId, objectRefId: input.objectRefId })
    )
    expect(queries[0].sql).toContain("chunk.metadata_json ->> 'speaker_generation'")
    expect(queries[0].parameters).toContain('current-generation')
    expect(queries[0].parameters).toContain(input.sourceHash)
    await db.destroy()
  })
})
