-- Latest completed sync per account and product for provider status.
-- The maintainer creates this index CONCURRENTLY on Demo before integration.
-- No owner, grant, RLS, policy, or data changes.
SET LOCAL lock_timeout='5s';
CREATE INDEX IF NOT EXISTS idx_sync_run_provider_status_latest_finished
  ON public.sync_run (tenant_id, user_id, integration_account_id, product, finished_at DESC)
  WHERE status IN ('success', 'partial') AND finished_at IS NOT NULL;
