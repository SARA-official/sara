/**
 * Migration: Base PreparedEvidence retrieval artifacts v1
 *
 * Adds the rebuildable chunk, embedding, and retrieval-index artifacts needed
 * to move a prepared object from verified text to retrieval readiness. The
 * migration is additive, queues no work, and installs synchronous source
 * invalidation without scanning historical content.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.rag_chunk (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL,
  source_text_segment_id UUID NULL REFERENCES public.source_text_segment(id) ON DELETE SET NULL,
  source_hash TEXT NOT NULL,
  chunk_kind TEXT NOT NULL DEFAULT 'source',
  chunk_index INTEGER NOT NULL,
  chunk_text TEXT NOT NULL,
  chunk_hash TEXT NOT NULL,
  language TEXT NULL,
  token_count INTEGER NOT NULL DEFAULT 0,
  sparse_doc TSVECTOR GENERATED ALWAYS AS (
    to_tsvector('simple', COALESCE(chunk_text, ''))
  ) STORED,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  trust_tier TEXT NOT NULL DEFAULT 'tenant_internal',
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  invalidated_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT rag_chunk_object_fkey
    FOREIGN KEY (tenant_id, object_ref_id)
    REFERENCES public.object_ref(tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT rag_chunk_kind_check CHECK (
    chunk_kind IN (
      'source', 'prepared', 'evidence', 'memory', 'graph_summary',
      'provider_record', 'email_thread_summary', 'document_page', 'document_table'
    )
  ),
  CONSTRAINT rag_chunk_index_check CHECK (chunk_index >= 0),
  CONSTRAINT rag_chunk_text_check CHECK (char_length(chunk_text) > 0),
  CONSTRAINT rag_chunk_hash_check CHECK (chunk_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT rag_chunk_token_count_check CHECK (token_count >= 0),
  CONSTRAINT rag_chunk_metadata_check CHECK (jsonb_typeof(metadata_json) = 'object'),
  CONSTRAINT rag_chunk_source_unique UNIQUE (
    tenant_id, object_ref_id, source_hash, chunk_index, chunk_hash
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_chunk_tenant_id_id_unique
  ON public.rag_chunk (tenant_id, id);
CREATE INDEX IF NOT EXISTS idx_rag_chunk_object_current
  ON public.rag_chunk (tenant_id, object_ref_id, chunk_index)
  WHERE is_current = TRUE;
CREATE INDEX IF NOT EXISTS idx_rag_chunk_sparse
  ON public.rag_chunk USING GIN (sparse_doc)
  WHERE is_current = TRUE;

CREATE TABLE IF NOT EXISTS public.prepared_chunk_embedding (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL,
  rag_chunk_id UUID NOT NULL,
  source_hash TEXT NOT NULL,
  embedding_provider TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  embedding_dim INTEGER NOT NULL,
  embedding_version INTEGER NOT NULL DEFAULT 1,
  vector_data VECTOR NOT NULL,
  vector_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready',
  token_count INTEGER NOT NULL DEFAULT 0,
  cost_units NUMERIC(18, 6) NOT NULL DEFAULT 0,
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  invalidated_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prepared_chunk_embedding_object_fkey
    FOREIGN KEY (tenant_id, object_ref_id)
    REFERENCES public.object_ref(tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT prepared_chunk_embedding_chunk_fkey
    FOREIGN KEY (tenant_id, rag_chunk_id)
    REFERENCES public.rag_chunk(tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT prepared_chunk_embedding_dim_check CHECK (embedding_dim > 0),
  CONSTRAINT prepared_chunk_embedding_version_check CHECK (embedding_version > 0),
  CONSTRAINT prepared_chunk_embedding_hash_check CHECK (vector_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT prepared_chunk_embedding_status_check CHECK (
    status IN ('pending', 'ready', 'failed', 'stale', 'deleted')
  ),
  CONSTRAINT prepared_chunk_embedding_cost_check CHECK (
    token_count >= 0 AND cost_units >= 0
  ),
  CONSTRAINT prepared_chunk_embedding_identity_unique UNIQUE (
    tenant_id, rag_chunk_id, embedding_provider, embedding_model, embedding_version
  )
);

CREATE INDEX IF NOT EXISTS idx_prepared_chunk_embedding_object_current
  ON public.prepared_chunk_embedding (
    tenant_id, object_ref_id, embedding_provider, embedding_model, rag_chunk_id
  )
  WHERE is_current = TRUE AND status = 'ready';

CREATE TABLE IF NOT EXISTS public.prepared_retrieval_index_state (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL,
  source_hash TEXT NOT NULL,
  registry_hash TEXT NOT NULL,
  index_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  sparse_chunk_count INTEGER NOT NULL DEFAULT 0,
  dense_embedding_count INTEGER NOT NULL DEFAULT 0,
  embedding_provider TEXT NULL,
  embedding_model TEXT NULL,
  artifact_fingerprint TEXT NULL,
  indexed_at TIMESTAMPTZ NULL,
  invalidated_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prepared_retrieval_index_object_fkey
    FOREIGN KEY (tenant_id, object_ref_id)
    REFERENCES public.object_ref(tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT prepared_retrieval_index_status_check CHECK (
    status IN ('pending', 'ready', 'stale', 'blocked', 'failed')
  ),
  CONSTRAINT prepared_retrieval_index_count_check CHECK (
    sparse_chunk_count >= 0 AND dense_embedding_count >= 0
  ),
  CONSTRAINT prepared_retrieval_index_hash_check CHECK (
    registry_hash ~ '^[a-f0-9]{64}$'
    AND (artifact_fingerprint IS NULL OR artifact_fingerprint ~ '^[a-f0-9]{64}$')
  ),
  CONSTRAINT prepared_retrieval_index_identity_unique UNIQUE (
    tenant_id, object_ref_id, source_hash, registry_hash, index_version
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_prepared_retrieval_index_current_unique
  ON public.prepared_retrieval_index_state (tenant_id, object_ref_id)
  WHERE invalidated_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_prepared_retrieval_index_ready
  ON public.prepared_retrieval_index_state (tenant_id, status, updated_at DESC);

CREATE OR REPLACE FUNCTION public.prepared_retrieval_object_ref_lifecycle_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.source_hash IS NOT DISTINCT FROM OLD.source_hash
     AND NEW.no_ai_usage IS NOT DISTINCT FROM OLD.no_ai_usage
     AND NEW.deleted_at IS NOT DISTINCT FROM OLD.deleted_at THEN
    RETURN NEW;
  END IF;

  IF NEW.no_ai_usage = TRUE OR NEW.deleted_at IS NOT NULL THEN
    DELETE FROM public.prepared_chunk_embedding
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;

    DELETE FROM public.rag_chunk
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;

    DELETE FROM public.prepared_retrieval_index_state
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;
  ELSIF NEW.source_hash IS DISTINCT FROM OLD.source_hash THEN
    UPDATE public.rag_chunk
    SET is_current = FALSE, invalidated_at = NOW(), updated_at = NOW()
    WHERE tenant_id = NEW.tenant_id
      AND object_ref_id = NEW.id
      AND is_current = TRUE;

    UPDATE public.prepared_chunk_embedding
    SET status = 'stale', is_current = FALSE, invalidated_at = NOW(), updated_at = NOW()
    WHERE tenant_id = NEW.tenant_id
      AND object_ref_id = NEW.id
      AND is_current = TRUE;

    UPDATE public.prepared_retrieval_index_state
    SET status = 'stale', invalidated_at = NOW(), updated_at = NOW()
    WHERE tenant_id = NEW.tenant_id
      AND object_ref_id = NEW.id
      AND invalidated_at IS NULL;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.prepared_retrieval_object_ref_lifecycle_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.prepared_retrieval_object_ref_lifecycle_v1() FROM anon;
REVOKE ALL ON FUNCTION public.prepared_retrieval_object_ref_lifecycle_v1() FROM authenticated;
REVOKE ALL ON FUNCTION public.prepared_retrieval_object_ref_lifecycle_v1() FROM sara_app;

DROP TRIGGER IF EXISTS prepared_retrieval_object_ref_lifecycle_v1 ON public.object_ref;
CREATE TRIGGER prepared_retrieval_object_ref_lifecycle_v1
AFTER UPDATE OF source_hash, no_ai_usage, deleted_at ON public.object_ref
FOR EACH ROW
EXECUTE FUNCTION public.prepared_retrieval_object_ref_lifecycle_v1();

ALTER TABLE public.rag_chunk ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rag_chunk FORCE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_chunk_embedding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_chunk_embedding FORCE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_retrieval_index_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_retrieval_index_state FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.rag_chunk TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.prepared_chunk_embedding TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.prepared_retrieval_index_state TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.rag_chunk;
CREATE POLICY sara_app_tenant_isolation ON public.rag_chunk
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_chunk_embedding;
CREATE POLICY sara_app_tenant_isolation ON public.prepared_chunk_embedding
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_retrieval_index_state;
CREATE POLICY sara_app_tenant_isolation ON public.prepared_retrieval_index_state
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_retrieval_index_state;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_chunk_embedding;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.rag_chunk;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.prepared_retrieval_index_state FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.prepared_chunk_embedding FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.rag_chunk FROM sara_app;
DROP TRIGGER IF EXISTS prepared_retrieval_object_ref_lifecycle_v1 ON public.object_ref;
DROP FUNCTION IF EXISTS public.prepared_retrieval_object_ref_lifecycle_v1();
DROP TABLE IF EXISTS public.prepared_retrieval_index_state;
DROP TABLE IF EXISTS public.prepared_chunk_embedding;
DROP TABLE IF EXISTS public.rag_chunk;
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}
