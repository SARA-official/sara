-- 1.117. On Demo pre-apply the column and backfill separately, then prebuild
-- the index CONCURRENTLY outside minutes 20 to 35 (see V20261107063000).
-- Flyway also catches source rows written during the prebuild.
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.prepared_chunk_embedding ADD COLUMN IF NOT EXISTS object_type text;

-- FORCE RLS hides existing rows from the migration owner. Follow V20261210213000
-- with transaction-local access only to the columns needed by this backfill.
GRANT SELECT (id) ON public.object_ref TO sara_rls_definer;
GRANT SELECT (tenant_id, id, object_ref_id, owner_kind) ON public.rag_chunk TO sara_rls_definer;
GRANT SELECT (tenant_id, rag_chunk_id, object_ref_id, object_type), UPDATE (object_type)
  ON public.prepared_chunk_embedding TO sara_rls_definer;
SET LOCAL ROLE sara_rls_definer;

-- A unit's object_ref describes its lineage. Only original source chunks
-- carry the source type, even when a unit was extracted from a chat.
UPDATE public.prepared_chunk_embedding AS e
SET object_type = ref.object_type
FROM public.rag_chunk AS chunk
JOIN public.object_ref AS ref
  ON ref.tenant_id = chunk.tenant_id AND ref.id = chunk.object_ref_id
WHERE e.tenant_id = chunk.tenant_id AND e.rag_chunk_id = chunk.id
  AND e.object_ref_id = ref.id AND chunk.owner_kind = 'source'
  AND e.object_type IS NULL;

SET LOCAL ROLE sara_migration_admin;
REVOKE SELECT (id) ON public.object_ref FROM sara_rls_definer;
REVOKE SELECT (tenant_id, id, object_ref_id, owner_kind) ON public.rag_chunk FROM sara_rls_definer;
REVOKE SELECT (tenant_id, rag_chunk_id, object_ref_id, object_type), UPDATE (object_type)
  ON public.prepared_chunk_embedding FROM sara_rls_definer;

CREATE INDEX IF NOT EXISTS idx_prepared_chunk_embedding_chat_bq_hnsw_oa3s_v1
ON public.prepared_chunk_embedding
USING hnsw ((binary_quantize(vector_data::vector(1536))::bit(1536)) bit_hamming_ops)
WITH (m = 16, ef_construction = 64)
WHERE object_type = 'chat_message'
  AND is_current AND status = 'ready' AND invalidated_at IS NULL
  AND embedding_provider = 'openai' AND embedding_model = 'text-embedding-3-small'
  AND embedding_dim = 1536 AND vector_dims(vector_data) = 1536;
