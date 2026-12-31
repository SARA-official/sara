import { randomUUID } from 'crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260712_prepared_retrieval_pipeline_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient
const tenantA = randomUUID()
const tenantB = randomUUID()
const objectA = randomUUID()
const objectB = randomUUID()
const chunkA = randomUUID()
const chunkB = randomUUID()
const sourceHash = 'a'.repeat(64)
const registryHash = 'b'.repeat(64)

async function seedArtifact(input: {
  tenantId: string
  objectRefId: string
  chunkId: string
  hash: string
}) {
  await client.query(
    `INSERT INTO public.rag_chunk (
       id, tenant_id, object_ref_id, source_hash, chunk_index,
       chunk_text, chunk_hash, token_count
     ) VALUES ($1, $2, $3, $4, 0, 'retrieval rehearsal text', $5, 5)`,
    [input.chunkId, input.tenantId, input.objectRefId, input.hash, 'c'.repeat(64)]
  )
  await client.query(
    `INSERT INTO public.prepared_chunk_embedding (
       tenant_id, object_ref_id, rag_chunk_id, source_hash,
       embedding_provider, embedding_model, embedding_dim, embedding_version,
       vector_data, vector_hash, status
     ) VALUES ($1, $2, $3, $4, 'fixture', 'fixture-v1', 3, 1,
       '[0.1,0.2,0.3]'::vector(3), $5, 'ready')`,
    [input.tenantId, input.objectRefId, input.chunkId, input.hash, 'd'.repeat(64)]
  )
  await client.query(
    `INSERT INTO public.prepared_retrieval_index_state (
       tenant_id, object_ref_id, source_hash, registry_hash, index_version,
       status, sparse_chunk_count, dense_embedding_count, artifact_fingerprint, indexed_at
     ) VALUES ($1, $2, $3, $4, 'fixture-v1', 'ready', 1, 1, $5, NOW())`,
    [input.tenantId, input.objectRefId, input.hash, registryHash, 'e'.repeat(64)]
  )
}

describe('prepared retrieval pipeline migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
    await client.query(migrationSql)
    await client.query(
      `INSERT INTO public.tenant (id, name) VALUES ($1, 'retrieval-a'), ($2, 'retrieval-b')`,
      [tenantA, tenantB]
    )
    await client.query(
      `INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_hash)
       VALUES ($1, $2, 'contact', $3, $7), ($4, $5, 'contact', $6, $7)`,
      [objectA, tenantA, randomUUID(), objectB, tenantB, randomUUID(), sourceHash]
    )
    await seedArtifact({
      tenantId: tenantA,
      objectRefId: objectA,
      chunkId: chunkA,
      hash: sourceHash,
    })
    await seedArtifact({
      tenantId: tenantB,
      objectRefId: objectB,
      chunkId: chunkB,
      hash: sourceHash,
    })
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('is repeatable, force-enables RLS, and keeps the lifecycle function private', async () => {
    const rows = await client.query<{
      table_name: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      sara_app_dml: boolean
    }>(`
      SELECT
        c.relname AS table_name,
        c.relrowsecurity,
        c.relforcerowsecurity,
        has_table_privilege('sara_app', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS sara_app_dml
      FROM pg_class c
      WHERE c.oid IN (
        'public.rag_chunk'::regclass,
        'public.prepared_chunk_embedding'::regclass,
        'public.prepared_retrieval_index_state'::regclass
      )
      ORDER BY c.relname
    `)
    expect(rows.rows).toHaveLength(3)
    expect(rows.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true)
    expect(rows.rows.every((row) => row.sara_app_dml)).toBe(true)

    const privilege = await client.query<{ public_execute: boolean; app_execute: boolean }>(`
      SELECT
        has_function_privilege('public', 'public.prepared_retrieval_object_ref_lifecycle_v1()', 'EXECUTE') AS public_execute,
        has_function_privilege('sara_app', 'public.prepared_retrieval_object_ref_lifecycle_v1()', 'EXECUTE') AS app_execute
    `)
    expect(privilege.rows).toEqual([{ public_execute: false, app_execute: false }])
  })

  it('isolates artifacts by active tenant', async () => {
    await client.query('SET ROLE sara_app')
    await client.query(
      `SELECT
         set_config('app.tenant_id', $1, false),
         set_config('app.user_id', $2, false),
         set_config('app.tenant_role', 'admin', false),
         set_config('app.is_platform_admin', 'false', false)`,
      [tenantA, randomUUID()]
    )
    const visible = await client.query<{ id: string }>(
      `SELECT id::text FROM public.rag_chunk WHERE id IN ($1, $2) ORDER BY id`,
      [chunkA, chunkB]
    )
    await client.query('RESET ROLE')
    expect(visible.rows).toEqual([{ id: chunkA }])
  })

  it('marks changed-source artifacts stale and purges content when no-AI policy is enabled', async () => {
    const changedHash = 'f'.repeat(64)
    await client.query(`UPDATE public.object_ref SET source_hash = $1 WHERE id = $2`, [
      changedHash,
      objectA,
    ])
    const stale = await client.query<{
      chunk_current: boolean
      embedding_status: string
      index_status: string
    }>(
      `SELECT
         chunk.is_current AS chunk_current,
         embedding.status AS embedding_status,
         index_state.status AS index_status
       FROM public.rag_chunk chunk
       JOIN public.prepared_chunk_embedding embedding ON embedding.rag_chunk_id = chunk.id
       JOIN public.prepared_retrieval_index_state index_state
         ON index_state.object_ref_id = chunk.object_ref_id
       WHERE chunk.id = $1`,
      [chunkA]
    )
    expect(stale.rows).toEqual([
      { chunk_current: false, embedding_status: 'stale', index_status: 'stale' },
    ])

    await client.query(`UPDATE public.object_ref SET no_ai_usage = TRUE WHERE id = $1`, [objectA])
    const remaining = await client.query<{ chunks: string; embeddings: string; indexes: string }>(
      `SELECT
         (SELECT count(*)::text FROM public.rag_chunk WHERE object_ref_id = $1) AS chunks,
         (SELECT count(*)::text FROM public.prepared_chunk_embedding WHERE object_ref_id = $1) AS embeddings,
         (SELECT count(*)::text FROM public.prepared_retrieval_index_state WHERE object_ref_id = $1) AS indexes`,
      [objectA]
    )
    expect(remaining.rows).toEqual([{ chunks: '0', embeddings: '0', indexes: '0' }])
  })
})
