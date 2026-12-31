-- 10.20 measured Demo DB load: IntegrationAccountService.finalizeAbandonedSyncRuns account/product cutoff.
-- Additive, non-unique index only; no row, function, policy or grant changes.
-- Existing V1 Flyway path is transactional and rejects .sql.conf sidecars.
-- On Demo, the governed operator prebuilds this exact index CONCURRENTLY;
-- the V1 wrapper then records this IF NOT EXISTS migration without rebuilding it.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_sync_run_unfinished_lookup_v1
ON public.sync_run USING btree (tenant_id, integration_account_id, product, started_at) WHERE finished_at IS NULL;
