-- Avoid scanning each account's complete sync history for calendar availability.
-- Matches the existing latest-success / later-failure LATERAL queries under tenant RLS.
-- Additive indexes only; no query, row, policy, role or result-shape change.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_sync_run_calendar_latest_success_v1
  ON public.sync_run USING btree (tenant_id, integration_account_id, started_at DESC)
  WHERE product = 'calendar' AND status = 'success';

CREATE INDEX IF NOT EXISTS idx_sync_run_calendar_latest_failure_v1
  ON public.sync_run USING btree (tenant_id, integration_account_id, started_at DESC)
  WHERE product = 'calendar' AND status IN ('error', 'partial');
