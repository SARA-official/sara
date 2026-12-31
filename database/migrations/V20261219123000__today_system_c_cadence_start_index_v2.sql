-- DB-PERF WP3: make lastCadenceStart an index lookup instead of scanning every owner run.
-- SystemCService.lastCadenceStart selects max(run->>'started_at') for
-- systemCEditorialAttempt rows whose run has model_requested='true' or state in
-- ('unchanged','skipped_empty','deferred'). The v1 index omitted 'deferred' and
-- included RUN_IN_PROGRESS/CLAIM_RELEASED receipts, so the query could not use it
-- and scanned all owner rows (Demo: 9,693 calls, mean 1,111 ms, 117k buffer
-- hits/call). This v2 predicate mirrors the query and excludes claim receipts.
-- The maintainer creates this index CONCURRENTLY on Demo before migration; CREATE
-- INDEX IF NOT EXISTS is then a no-op. The superseded v1 index is removed.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_today_system_c_cadence_start_v2
  ON public.today_system_c_run (tenant_id, user_id, ((run->>'started_at')) DESC)
  WHERE split_part(coalesce(run->'limitations'->>0, ''), ':', 1) NOT IN ('RUN_IN_PROGRESS', 'CLAIM_RELEASED')
    AND (run->>'model_requested' = 'true'
         OR run->>'state' IN ('unchanged', 'skipped_empty', 'deferred'));
DROP INDEX IF EXISTS idx_today_system_c_cadence_start_v1;
