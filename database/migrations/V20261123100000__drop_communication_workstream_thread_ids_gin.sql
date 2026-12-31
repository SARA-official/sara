-- Remove the unused index after the maintainer drops it concurrently.
-- Before Flyway: DROP INDEX CONCURRENTLY IF EXISTS public.idx_communication_workstream_thread_ids_gin_v1;
-- Rollback outside Flyway: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_communication_workstream_thread_ids_gin_v1 ON public.communication_workstream USING gin (thread_ids jsonb_path_ops);
SET LOCAL lock_timeout = '5s';
DROP INDEX IF EXISTS public.idx_communication_workstream_thread_ids_gin_v1;
