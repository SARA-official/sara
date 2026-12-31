-- 1.16: binary-quantized ANN candidates, followed by exact cosine re-ranking.
-- Additive index only. The operator prebuilds this index CONCURRENTLY on Demo
-- outside :20-:35; Flyway then records IF NOT EXISTS in its normal transaction.
-- For the concurrent prebuild use maintenance_work_mem=512MB and
-- max_parallel_maintenance_workers=0 (parallel build exhausted /dev/shm in the experiment).
SET LOCAL lock_timeout = '2s';
CREATE INDEX IF NOT EXISTS idx_prepared_chunk_embedding_bq_hnsw_oa3s_v1
ON public.prepared_chunk_embedding
USING hnsw ((binary_quantize(vector_data::vector(1536))::bit(1536)) bit_hamming_ops)
WITH (m = 16, ef_construction = 64)
WHERE is_current AND status = 'ready' AND invalidated_at IS NULL
  AND embedding_provider = 'openai' AND embedding_model = 'text-embedding-3-small'
  AND embedding_dim = 1536 AND vector_dims(vector_data) = 1536;
