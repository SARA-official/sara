-- Schema V1 / migration train 17: indexed history for the existing WorkGate review owner.
-- Frozen intent contract: {type: 'agent_coordination.review.*', command: {workRef: 'task:<uuid>'}}.
-- CoreEngineWorkGateAuthority remains the writer; this creates no review registry or data rows.
-- Ordinary CREATE INDEX is transactional under Flyway. Its SHARE table lock permits SELECT,
-- but conflicts with writes while building. The measured table is approximately 6,000 rows;
-- lock_timeout bounds acquisition to 2s and statement_timeout bounds the complete build to 30s.
-- CONCURRENTLY is intentionally not used: it cannot execute in Flyway's normal transaction.
-- No grants, owners, existing rows, RLS policies or FORCE RLS flags are changed.
-- Verify: pg_indexes shows the exact four key expressions and four-intent partial predicate;
-- tenant/workRef newest-first lookups use this index on representative review history.
-- Under sara_app RLS this is a per-tenant review scan; revisit issue 2008 above ~10k review actions.
-- Rollback (separately authorized): DROP INDEX public.idx_action_log_work_gate_review_history;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE INDEX idx_action_log_work_gate_review_history
ON public.action_log USING btree (
  tenant_id,
  (intent_json #>> '{command,workRef}'),
  created_at DESC,
  id DESC
)
WHERE intent_json ->> 'type' IN (
  'agent_coordination.review.request',
  'agent_coordination.review.accept',
  'agent_coordination.review.reject',
  'agent_coordination.review.request_revision'
);

COMMENT ON INDEX public.idx_action_log_work_gate_review_history IS
  'Existing WorkGate review history: exact tenant/task command ref, newest first; no authorization bypass.';
