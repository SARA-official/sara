import { createHash } from 'crypto'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import { PREPARATION_LANE_REGISTRY_HASH } from './PreparationLaneRegistry'
import { PreparedEmbeddingService } from './PreparedEmbeddingService'
import { assertPreparedSourceCurrent, readPreparedEmailSpeakerGeneration, preparedChunkGenerationMatches } from './PreparedChunkService'

export const PREPARED_RETRIEVAL_INDEX_VERSION = 'prepared-retrieval-index.v1'

export interface PreparedRetrievalIndexResult {
  sparseChunkCount: number
  denseEmbeddingCount: number
  outputFingerprint: string
  provider: string
  model: string
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export class PreparedRetrievalIndexService {
  constructor(private readonly db: Kysely<Database>) {}

  async prepare(input: {
    tenantId: string
    objectRefId: string
    sourceHash: string
    expectedSourceIdentity?: string | null
  }): Promise<PreparedRetrievalIndexResult> {
    const source = await assertPreparedSourceCurrent(this.db, { ...input, use: 'processing' })
    const speakerGeneration = source.object_type === 'email_message'
      ? await readPreparedEmailSpeakerGeneration(this.db, { use: 'processing', tenantId: input.tenantId,
          emailId: source.object_id, sourceOwnerUserId: source.owner_user_id ?? source.creator_user_id }) : null
    const runtime = await new PreparedEmbeddingService(this.db).resolveRuntimeForObject({ ...input, sourceChunks: true })

    const artifacts = await this.db
      .selectFrom('rag_chunk as chunk')
      .leftJoin('prepared_chunk_embedding as embedding', (join) =>
        join
          .onRef('embedding.rag_chunk_id', '=', 'chunk.id')
          .onRef('embedding.tenant_id', '=', 'chunk.tenant_id')
          .onRef('embedding.source_hash', '=', 'chunk.source_hash')
          .on('embedding.embedding_provider', '=', runtime.provider)
          .on('embedding.embedding_model', '=', runtime.model)
          .on('embedding.embedding_version', '=', runtime.version)
          .on('embedding.is_current', '=', true)
          .on('embedding.invalidated_at', 'is', null)
          .on('embedding.status', '=', 'ready')
      )
      .select([
        'chunk.id',
        'chunk.chunk_hash',
        'embedding.vector_hash',
        'embedding.embedding_provider',
        'embedding.embedding_model',
        sql<string | null>`chunk.metadata_json ->> 'native_source_identity'`.as(
          'native_source_identity'
        ),
        sql<string | null>`chunk.metadata_json ->> 'chunker'`.as('chunker'),
        sql<string | null>`chunk.metadata_json ->> 'speaker_generation'`.as('speaker_generation'),
      ])
      .where('chunk.tenant_id', '=', input.tenantId)
      .where('chunk.object_ref_id', '=', input.objectRefId)
      .where('chunk.source_hash', '=', input.sourceHash)
      .where('chunk.owner_kind', '=', 'source')
      .where('chunk.is_current', '=', true)
      .orderBy('chunk.chunk_index', 'asc')
      .execute()
    if (artifacts.length === 0) throw new Error('OUTPUT_MISSING_CHUNKS')
    if (
      artifacts.some(
        (chunk) =>
          !preparedChunkGenerationMatches(source.object_type, chunk, speakerGeneration) ||
          (['email_message', 'asset', 'chat_message'].includes(source.object_type) &&
            chunk.native_source_identity !== source.source_identity)
      )
    ) {
      throw new Error('STALE_SOURCE_CHUNKS')
    }
    if (artifacts.some((row) => !row.vector_hash)) throw new Error('OUTPUT_MISSING_EMBEDDINGS')
    const provider = artifacts[0].embedding_provider!
    const model = artifacts[0].embedding_model!
    if (
      artifacts.some((row) => row.embedding_provider !== provider || row.embedding_model !== model)
    ) {
      throw new Error('SCHEMA_MIXED_EMBEDDING_RUNTIME')
    }

    const outputFingerprint = sha256(
      JSON.stringify(speakerGeneration
        ? [speakerGeneration, artifacts.map((row) => [row.chunk_hash, row.vector_hash])]
        : artifacts.map((row) => [row.chunk_hash, row.vector_hash]))
    )
    const now = new Date()
    await this.db.transaction().execute(async (trx) => {
      await assertPreparedSourceCurrent(trx, { use: 'processing',
        ...input,
        expectedSourceIdentity: source.source_identity,
      })
      if (speakerGeneration && speakerGeneration !== await readPreparedEmailSpeakerGeneration(trx, { use: 'processing',
        tenantId: input.tenantId, emailId: source.object_id,
        sourceOwnerUserId: source.owner_user_id ?? source.creator_user_id,
      })) throw new Error('STALE_EMAIL_SPEAKER_VIEW')
      await trx
        .updateTable('prepared_retrieval_index_state')
        .set({ status: 'stale', invalidated_at: now, updated_at: now })
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', input.objectRefId)
        .where('invalidated_at', 'is', null)
        .where((eb) =>
          eb.or([
            eb('source_hash', '!=', input.sourceHash),
            eb('registry_hash', '!=', PREPARATION_LANE_REGISTRY_HASH),
            eb('index_version', '!=', PREPARED_RETRIEVAL_INDEX_VERSION),
          ])
        )
        .execute()
      await trx
        .insertInto('prepared_retrieval_index_state')
        .values({
          tenant_id: input.tenantId,
          object_ref_id: input.objectRefId,
          source_hash: input.sourceHash,
          registry_hash: PREPARATION_LANE_REGISTRY_HASH,
          index_version: PREPARED_RETRIEVAL_INDEX_VERSION,
          status: 'ready',
          sparse_chunk_count: artifacts.length,
          dense_embedding_count: artifacts.length,
          embedding_provider: provider,
          embedding_model: model,
          artifact_fingerprint: outputFingerprint,
          indexed_at: now,
          invalidated_at: null,
          updated_at: now,
        })
        .onConflict((conflict) =>
          conflict
            .columns([
              'tenant_id',
              'object_ref_id',
              'source_hash',
              'registry_hash',
              'index_version',
            ])
            .doUpdateSet({
              status: 'ready',
              sparse_chunk_count: artifacts.length,
              dense_embedding_count: artifacts.length,
              embedding_provider: provider,
              embedding_model: model,
              artifact_fingerprint: outputFingerprint,
              indexed_at: now,
              invalidated_at: null,
              updated_at: now,
            })
        )
        .execute()
    })
    return {
      sparseChunkCount: artifacts.length,
      denseEmbeddingCount: artifacts.length,
      outputFingerprint,
      provider,
      model,
    }
  }

  async searchExact(input: {
    tenantId: string
    objectRefId: string
    query: string
    limit?: number
  }): Promise<Array<{ id: string; chunkText: string; rank: number }>> {
    const source = await assertPreparedSourceCurrent(this.db, { ...input, use: 'reading' })
    const speakerGeneration = source.object_type === 'email_message'
      ? await readPreparedEmailSpeakerGeneration(this.db, { use: 'reading', tenantId: input.tenantId,
          emailId: source.object_id, sourceOwnerUserId: source.owner_user_id ?? source.creator_user_id }) : null
    const limit = Math.max(1, Math.min(input.limit ?? 5, 20))
    const result = await sql<{ id: string; chunk_text: string; rank: number }>`
      SELECT
        chunk.id::text,
        chunk.chunk_text,
        ts_rank_cd(chunk.sparse_doc, websearch_to_tsquery('simple', ${input.query}))::float8 AS rank
      FROM public.rag_chunk AS chunk
      JOIN public.object_ref AS object_ref
        ON object_ref.tenant_id = chunk.tenant_id
       AND object_ref.id = chunk.object_ref_id
      WHERE chunk.tenant_id = ${input.tenantId}::uuid
        AND chunk.object_ref_id = ${input.objectRefId}::uuid
        AND chunk.is_current = TRUE
        AND (${speakerGeneration}::text IS NULL OR (
          chunk.source_hash = ${source.source_hash}
          AND chunk.metadata_json ->> 'chunker' = 'prepared-chunker.v3.email-speakers'
          AND chunk.metadata_json ->> 'speaker_generation' = ${speakerGeneration}))
        AND object_ref.deleted_at IS NULL
        AND object_ref.no_ai_usage = FALSE
        AND chunk.sparse_doc @@ websearch_to_tsquery('simple', ${input.query})
      ORDER BY rank DESC, chunk.chunk_index ASC
      LIMIT ${limit}
    `.execute(this.db)
    return result.rows.map((row) => ({
      id: row.id,
      chunkText: row.chunk_text,
      rank: Number(row.rank),
    }))
  }
}
