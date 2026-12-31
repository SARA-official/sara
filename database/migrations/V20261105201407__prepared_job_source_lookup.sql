-- 10.20 measured Demo DB load: ChatAtomicUnitSourceDiscoveryAdapter.readCandidates NOT EXISTS source lookup.
-- Additive, non-unique index only; no row, function, policy or grant changes.
-- Existing V1 Flyway path is transactional and rejects .sql.conf sidecars.
-- On Demo, the governed operator prebuilds this exact index CONCURRENTLY;
-- the V1 wrapper then records this IF NOT EXISTS migration without rebuilding it.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_prepared_job_source_lookup_v1
ON public.prepared_job USING btree (tenant_id, source_job_table, source_job_id);
