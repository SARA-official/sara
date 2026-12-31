-- Latest successful product sync without scanning the run history.
-- The maintainer creates this index CONCURRENTLY on Demo before integration.
-- No owner, grant, RLS, policy, or data changes.
SET LOCAL lock_timeout='5s';
CREATE INDEX IF NOT EXISTS idx_sync_run_latest_success_v1
  ON public.sync_run (tenant_id, user_id, integration_account_id, product, finished_at DESC)
  WHERE status='success' AND error IS NULL AND finished_at IS NOT NULL;
