-- Support the existing thread_ids @> containment lookup (jsonb_path_ops).
-- The maintainer first creates the index CONCURRENTLY on Demo:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_communication_workstream_thread_ids_gin_v1
--   ON public.communication_workstream USING gin (thread_ids jsonb_path_ops);
-- The lookup, row locking, and RLS policies remain unchanged.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_communication_workstream_thread_ids_gin_v1
  ON public.communication_workstream USING gin (thread_ids jsonb_path_ops);
