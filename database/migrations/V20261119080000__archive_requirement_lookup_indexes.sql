-- Create concurrently on Demo before transactional Flyway records it:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_prepared_requirement_archive_candidates_v1
--   ON public.prepared_object_requirement (id) INCLUDE (updated_at)
--   WHERE NOT is_current AND state IN ('stale', 'tombstoned')
--     AND blocker_code IS DISTINCT FROM 'SOURCE_POLICY_REPROCESS_REQUIRED';
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_prepared_job_requirement_global_v1
--   ON public.prepared_job (requirement_id) WHERE requirement_id IS NOT NULL;
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_prepared_requirement_archive_candidates_v1
  ON public.prepared_object_requirement (id) INCLUDE (updated_at)
  WHERE NOT is_current AND state IN ('stale', 'tombstoned')
    AND blocker_code IS DISTINCT FROM 'SOURCE_POLICY_REPROCESS_REQUIRED';
CREATE INDEX IF NOT EXISTS idx_prepared_job_requirement_global_v1
  ON public.prepared_job (requirement_id) WHERE requirement_id IS NOT NULL;
