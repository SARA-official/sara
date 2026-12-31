-- Allow leakproof text equality to reach sync-run indexes under RLS.
-- Apply in one Flyway transaction during the DM's approved night window.
-- Rewrites the table and rebuilds its indexes; owners, grants and policies stay unchanged.
-- Keep the enum types: other tables still use them.
SET LOCAL lock_timeout = '5s';

DROP INDEX public.idx_sync_run_calendar_latest_success_v1;
DROP INDEX public.idx_sync_run_calendar_latest_failure_v1;

ALTER TABLE public.sync_run
  ALTER COLUMN product TYPE text USING product::text,
  ALTER COLUMN mode TYPE text USING mode::text,
  ADD CONSTRAINT sync_run_product_check CHECK (product IN ('mail', 'contacts', 'calendar')),
  ADD CONSTRAINT sync_run_mode_check CHECK (mode IN ('full', 'delta'));

CREATE INDEX idx_sync_run_calendar_latest_success_v1
  ON public.sync_run USING btree (tenant_id, integration_account_id, started_at DESC)
  WHERE product = 'calendar' AND status = 'success';

CREATE INDEX idx_sync_run_calendar_latest_failure_v1
  ON public.sync_run USING btree (tenant_id, integration_account_id, started_at DESC)
  WHERE product = 'calendar' AND status IN ('error', 'partial');
