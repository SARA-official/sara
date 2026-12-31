-- Schema V1: partial indexes for the read-only Demo ops health query in
-- internal notes H_G1_SQL (checks 1.84 sender class and
-- 1.85 dev_control turn memory pass). Additive only: no row, column, grant, owner, RLS policy or
-- existing data is changed.
--
-- Measured 2026-12-19 (Demo, pg_stat_statements since reset 2026-12-13T09:43Z):
-- - Old H_G1_SQL (no tenant_id in the two NOT EXISTS subqueries, replaced in ops commit e76203e on
--   2026-12-17): 403 calls, mean 27,935 ms, max 112,095 ms, 11,257,894 ms total, 4,707,795 shared
--   buffer hits per call. EXPLAIN showed Index Scan on prepared_job_idempotency_unique with Index
--   Cond only on idempotency_key (89,840-page / 702 MB index), once per candidate dev_control turn.
-- - Current H_G1_SQL with tenant_id predicates: 229 calls, mean 318.9 ms, 73,018 ms total. EXPLAIN
--   (ANALYZE, BUFFERS) on 2026-12-19: 166.9 ms, 18,110 shared buffer hits. Remaining non-proportional
--   work: 5,016 chat_memory_pass_proposal blocks fetched and filtered (4,693 buffers) although 0 match,
--   21,589-entry idx_chat_messages_thread_id scanned on created_at (247 buffers) although 0 match, and
--   826 candidate probes of the 702 MB prepared_job unique index (4,716 buffers).
--
-- The two partial indexes make each probe/range proportional to matched rows instead of the
-- historical or tenant-wide set. They do not constrain the result set or add any limit.
-- A third candidate for prepared_job was dropped after R2 (waste-maintenance-audit, 2026-12-19):
-- prepared_job_idempotency_unique already leads with (tenant_id, idempotency_key), and with the
-- ops fix e76203e carrying tenant_id it already gives the precise lookup; a partial index would
-- only add write maintenance on the 437k-row / 433,915-update table.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

-- NOT EXISTS (tenant_id = t.tenant_id, block_type = 'chat_memory_pass_proposal',
-- metadata->>'state' = 'awaiting_external_judgment', metadata->'source'->>'turnId' = t.id::text)
CREATE INDEX IF NOT EXISTS idx_agent_ctx_memory_pass_turn_v1
ON public.agent_session_context_block (tenant_id, ((metadata -> 'source'::text) ->> 'turnId'::text))
WHERE block_type = 'chat_memory_pass_proposal'
  AND metadata ->> 'state' = 'awaiting_external_judgment';

-- chat_messages first branch: role = 'user' and created_at range in the last 30 minutes
CREATE INDEX IF NOT EXISTS idx_chat_messages_user_created_v1
ON public.chat_messages (created_at)
WHERE role = 'user';
