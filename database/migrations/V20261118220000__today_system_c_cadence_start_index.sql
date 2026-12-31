-- Find the latest cadence start without scanning run history.
-- The maintainer creates this index CONCURRENTLY on Demo before migration.
-- No changes to data, grants, ownership, or row security.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_today_system_c_cadence_start_v1
  ON public.today_system_c_run (tenant_id, user_id, ((run->>'started_at')) DESC)
  WHERE run->>'model_requested' = 'true'
     OR run->>'state' IN ('unchanged', 'skipped_empty');
