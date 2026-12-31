-- 1.65 U1: Demo discovery repeatedly seq-scans chat_turn (12-18 s per run).
-- Match the existing tenant/completed_at keyset and ordering without changing eligibility.
-- Additive, non-unique index only; no row, function, policy or grant changes.
-- As in V20261105201407, the governed operator prebuilds this exact index
-- CONCURRENTLY on Demo; transactional Flyway then records IF NOT EXISTS.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_chat_turn_discovery_lookup_v1
ON public.chat_turn USING btree (tenant_id, completed_at, id)
WHERE status = 'completed' AND terminal_reason = 'assistant_reply_persisted';
