import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { PreparedObjectRequirementService } from './PreparedObjectRequirementService'
import { PreparedRetrievalIndexService } from './PreparedRetrievalIndexService'
import { PreparedRetrievalPipelineService } from './PreparedRetrievalPipelineService'

describe('Prepared retrieval pipeline', () => {
  let db: Kysely<Database>
  let tenantId: string
  let objectRefId: string
  const sourceHash = '1'.repeat(64)

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    objectRefId = id()
    await ensureTenant(db, tenantId)
    process.env.LOCAL_EMBEDDING_BASE_URL = 'http://prepared-embedding.test/v1'
    process.env.LOCAL_EMBEDDING_API_KEY = 'fixture-key'
    process.env.LOCAL_EMBEDDING_MODEL = 'fixture-embedding-v1'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] }
        const inputs = payload.input ?? []
        return new Response(
          JSON.stringify({
            data: inputs.map((value, index) => ({
              index,
              embedding: [value.length / 100, index + 0.25, 1],
            })),
            usage: { total_tokens: inputs.length * 10 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      })
    )

    const ownerId = id()
    const assetId = id()
    const assetVersionId = id()
    const now = new Date()
    await db
      .insertInto('assets')
      .values({
        id: assetId,
        tenant_id: tenantId,
        owner_id: ownerId,
        title: 'Prepared retrieval fixture',
        description: null,
        original_filename: 'prepared-retrieval.txt',
        mime: 'text/plain',
        size_bytes: 256,
        read_only: false,
        no_ai_usage: false,
        current_version: 1,
        status: 'ready',
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .insertInto('asset_versions')
      .values({
        id: assetVersionId,
        asset_id: assetId,
        version_number: 1,
        storage_bucket: 'assets',
        storage_path: `tests/${assetVersionId}/prepared-retrieval.txt`,
        filename: 'prepared-retrieval.txt',
        mime: 'text/plain',
        size_bytes: 256,
        checksum: 'fixture-checksum',
        metadata: {},
        status: 'ready',
        created_by: ownerId,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .insertInto('asset_text')
      .values({
        asset_version_id: assetVersionId,
        text_plain:
          'Project Aurora reference marker. This prepared evidence fixture verifies chunking, dense embeddings, and sparse retrieval without broad scans.',
        text_source: 'txt',
        confidence: 1,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await sql`
      INSERT INTO object_ref (id, tenant_id, object_type, object_id, source_hash, no_ai_usage)
      VALUES (${objectRefId}, ${tenantId}, 'asset', ${assetId}, ${sourceHash}, FALSE)
    `.execute(db)

    const textRequirement = await new PreparedObjectRequirementService(db).ensureGeneration({
      tenantId,
      objectRefId,
      requirementKey: 'text',
      laneId: 'prepared.asset_extract',
      laneVariant: 'native',
      reason: 'fixture_text_ready',
      configVersion: 'fixture-extraction-v1',
    })
    await db
      .updateTable('prepared_object_requirement')
      .set({
        state: 'satisfied',
        freshness_status: 'current',
        dependency_status: 'ready',
        retry_status: 'not_applicable',
        readiness_status: 'ready',
        output_fingerprint: '2'.repeat(64),
        output_verified_at: now,
        satisfied_at: now,
      })
      .where('id', '=', textRequirement.id)
      .execute()
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('reaches retrieval readiness through chunk, embedding, and index jobs', async () => {
    const pipeline = new PreparedRetrievalPipelineService(db)
    const result = await pipeline.runToReady({
      tenantId,
      objectRefId,
      workerId: `fixture-${id()}`,
      priorityClass: 'p0',
    })

    expect(result.readiness).toMatchObject({
      status: 'ready',
      tracked: true,
      missing: [],
      satisfied: ['text', 'chunks', 'embeddings', 'retrieval_index'],
    })
    expect(result.executed.map((step) => step.lane)).toEqual([
      'prepared.chunk',
      'prepared.embedding',
      'prepared.retrieval_index',
    ])
    const exact = await new PreparedRetrievalIndexService(db).searchExact({
      tenantId,
      objectRefId,
      query: 'Project Aurora',
    })
    expect(exact).toHaveLength(1)
    expect(exact[0].chunkText).toContain('Project Aurora')

    const replay = await pipeline.runToReady({
      tenantId,
      objectRefId,
      workerId: `fixture-replay-${id()}`,
    })
    expect(replay.readiness.status).toBe('ready')
    expect(replay.executed).toEqual([])
  })

  it('purges retrievable content immediately when no-AI policy is enabled', async () => {
    await new PreparedRetrievalPipelineService(db).runToReady({
      tenantId,
      objectRefId,
      workerId: `fixture-${id()}`,
    })
    await db
      .updateTable('object_ref')
      .set({ no_ai_usage: true })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRefId)
      .execute()
    const [chunks, embeddings, indexes] = await Promise.all([
      db
        .selectFrom('rag_chunk')
        .select(({ fn }) => fn.countAll<number>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('object_ref_id', '=', objectRefId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('prepared_chunk_embedding')
        .select(({ fn }) => fn.countAll<number>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('object_ref_id', '=', objectRefId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('prepared_retrieval_index_state')
        .select(({ fn }) => fn.countAll<number>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('object_ref_id', '=', objectRefId)
        .executeTakeFirstOrThrow(),
    ])
    expect([Number(chunks.count), Number(embeddings.count), Number(indexes.count)]).toEqual([
      0, 0, 0,
    ])
  })
})
