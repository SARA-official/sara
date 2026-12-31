import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260712_prepared_retrieval_pipeline_v1'

describe('prepared retrieval pipeline migration', () => {
  it('creates tenant-scoped retrieval artifacts without historical backfill', () => {
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.rag_chunk')
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.prepared_chunk_embedding')
    expect(migrationSql).toContain(
      'CREATE TABLE IF NOT EXISTS public.prepared_retrieval_index_state'
    )
    expect(migrationSql).toContain('ALTER TABLE public.rag_chunk FORCE ROW LEVEL SECURITY')
    expect(migrationSql).toContain('public.app_can_access_tenant(tenant_id)')
    expect(migrationSql).toContain('REVOKE ALL ON FUNCTION')
    expect(migrationSql).not.toMatch(/INSERT\s+INTO\s+public\.rag_chunk\s+SELECT/i)
    expect(migrationSql).not.toMatch(/FROM\s+public\.asset_text\s*(?:;|\n)/i)
  })

  it('installs current sparse and dense artifact indexes and a lifecycle trigger', () => {
    expect(migrationSql).toContain('idx_rag_chunk_sparse')
    expect(migrationSql).toContain('idx_prepared_chunk_embedding_object_current')
    expect(migrationSql).toContain('idx_prepared_retrieval_index_current_unique')
    expect(migrationSql).toContain('prepared_retrieval_object_ref_lifecycle_v1')
    expect(migrationSql).toContain("status = 'stale'")
    expect(migrationSql).toContain('DELETE FROM public.prepared_chunk_embedding')
    expect(rollbackSql).toContain('DROP TABLE IF EXISTS public.rag_chunk')
  })
})
