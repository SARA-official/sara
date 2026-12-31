-- Recency index for the reviewed email.sender_recency read shape.
--
-- Additive only. One index and nothing else: no table, column, constraint,
-- policy, function, grant, role or row is touched.
--
-- Plain CREATE INDEX, not CONCURRENTLY. The governed executor applies every
-- forward migration inside one transaction and CREATE INDEX CONCURRENTLY cannot
-- run in a transaction block; none of the existing forward migrations uses it.
-- email_message is 128,536 rows and the btree covers three key columns, so the
-- exclusive build lock is measured in seconds. statement_timeout below fails the
-- whole transaction closed rather than holding that lock open if it stops being
-- true, and lock_timeout keeps it from queueing behind a long reader.
--
-- The COALESCE argument order mirrors idx_email_message_recent_visible exactly:
--   CREATE INDEX idx_email_message_recent_visible ON public.email_message
--     USING btree (tenant_id, user_id, COALESCE(received_at, sent_at, ingested_at) DESC)
--     WHERE deleted_at IS NULL
-- A different order would still be a valid index and the planner would simply
-- never match it for this shape. The postcondition asserts the expression text
-- rather than trusting the statement above it.
--
-- Why: without it, "when did X last write?" is a bitmap heap scan of the whole
-- tenant that discards 18,781 of 18,952 rows and then sorts what is left --
-- measured 2026-08-26 on this cluster (PostgreSQL 17.6), 491.9 ms cold and
-- 149-192 ms warm.
--
-- The companion index on thread_participant(email_norm) is deliberately NOT in
-- this migration. thread_participant is owned by postgres rather than by
-- sara_migration_admin, and the governed executor can enter neither postgres nor
-- any role that owns it, so including it would make this whole migration
-- unrunnable at the role check. It is deferred on measured grounds; see ledger
-- evt_315b8989121d4e548e9bb8bd58090d83. The participant-thread shape is correct
-- without it.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

CREATE INDEX idx_email_message_sender_recency
  ON public.email_message (
    tenant_id,
    from_email_norm,
    COALESCE(received_at, sent_at, ingested_at) DESC
  )
  WHERE deleted_at IS NULL;
