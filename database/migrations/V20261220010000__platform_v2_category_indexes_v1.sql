-- Platform v2 category indexes (DBperf, 2026-12-19/20).
-- Additive only: two partial/composite indexes for measured category read paths.
-- No row, column, grant, owner, RLS policy or existing data is changed; no query is
-- rewritten here. Evidence: internal notes,
-- internal notes and
-- internal notes
--
-- The proposed today_system_c_run expression index was removed before commit: the current
-- SystemCService.dirtyPaceState query compares (run->>'started_at')::timestamptz (a STABLE
-- cast), so PostgreSQL cannot use an index on the text expression run->>'started_at'. It
-- would only help after a Lead/Chat query rewrite to canonical text bounds, which is not
-- part of this change. The isolated proof records the negative plan evidence.
--
-- 1. agent_session_step task-create receipt (task adapter originatingChatFields):
--    the tenant/tool/status/result predicate is fixed to task_create/completed/success
--    in the query; the partial index narrows the tenant's step rows to that candidate
--    population before the exact result_json::text LIKE and run/session/turn joins.
--    It does not index or change the LIKE or the result JSON.
--    Reversal: DROP INDEX CONCURRENTLY IF EXISTS public.idx_agent_session_step_task_create_receipt_v1;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_session_step_task_create_receipt_v1
  ON public.agent_session_step (tenant_id, tool_key, status, result_status)
  WHERE tool_key = 'task_create'
    AND status = 'completed'
    AND result_status = 'success';

-- 2. email_thread subject lookup (EmailThreadingService heuristic fallback):
--    the user/account/subject equality plus deleted_at IS NULL partial predicate matches
--    the query; last_message_at DESC serves ORDER BY and the INCLUDE columns carry the
--    remaining filters/selection (source_provider, id, date-window fallback columns) so no
--    heap fetch is needed where the visibility map permits it. source_provider stays out of
--    the key because enum_eq is LEAKPROOF only after S13 is applied by a superuser (Demo);
--    the selective subject equality must not depend on that for index use under forced RLS.
--    Reversal: DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_thread_subject_lookup_v1;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_thread_subject_lookup_v1
  ON public.email_thread
    (tenant_id, user_id, source_account_id, subject_canonical, last_message_at DESC)
  INCLUDE (source_provider, id, first_message_at, created_at)
  WHERE deleted_at IS NULL;
