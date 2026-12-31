-- Three pipeline_run indexes that serve no read (Demo, measured 2026-11-13, stats since the
-- 2026-10-26 postmaster start): idx_pipeline_run_tenant_key (263 MB, 0 scans) is column-for-column,
-- opclass-for-opclass equal to uq_pipeline_run_tenant_key (tenant_id, idempotency_key), which stays and
-- keeps enforcing the claim uniqueness; idx_pipeline_run_worker (9 MB) and idx_pipeline_run_worker_started
-- (15 MB) have 0 scans and no statement filters pipeline_run by worker_id except together with the primary key.
-- No constraint, FK or other object depends on them. No row, function, policy or grant changes.
-- DROP INDEX takes a short ACCESS EXCLUSIVE lock on pipeline_run. The governed operator drops the three
-- exact indexes beforehand with DROP INDEX CONCURRENTLY (cannot run in Flyway's transaction); transactional
-- Flyway then records these IF EXISTS drops as no-ops. Without the pre-step the drops run here, fail fast
-- on lock_timeout instead of queueing behind heartbeat writers, and the migration is simply re-run.
SET LOCAL lock_timeout = '2s';

DROP INDEX IF EXISTS public.idx_pipeline_run_tenant_key;
DROP INDEX IF EXISTS public.idx_pipeline_run_worker_started;
DROP INDEX IF EXISTS public.idx_pipeline_run_worker;
