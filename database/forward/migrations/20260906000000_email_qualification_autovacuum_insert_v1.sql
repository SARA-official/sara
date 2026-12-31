-- Insert-driven autovacuum thresholds for public.email_qualification.
--
-- Additive and reversible. Two storage parameters and nothing else: no table,
-- column, constraint, index, policy, function, grant, role or row is touched.
--
-- WHY THIS EXISTS AS A MIGRATION
--
-- These two settings were applied directly to the shared cluster on 2026-08-30
-- to close a measured latency leg. A reloption lives in pg_class, not in this
-- repository: it survives a restart, but it does not survive a rebuild, a
-- restore from an older dump, or a fresh environment, and nothing a reader can
-- open states that it exists. This migration is the durable representation of
-- that already-applied change, so a from-baseline environment reaches the same
-- state by replay rather than by someone remembering.
--
-- WHAT WAS MEASURED
--
-- public.email_qualification grew from 9,984 to 48,883 rows between 2026-08-09
-- and 2026-08-17, including 23,288 rows in a single day, and then settled to
-- roughly 10 inserts per day. PostgreSQL's insert-driven autovacuum fires at
--   autovacuum_vacuum_insert_threshold + autovacuum_vacuum_insert_scale_factor
--     * n_live_tup
-- which on the cluster defaults (1000 + 0.2 * n_live_tup) is about 10,797
-- inserts. At ~10 inserts per day that trigger is, in practice, never reached,
-- so the visibility map stayed stale behind the backfill indefinitely.
--
-- The cost of that stale visibility map, measured on the stage: a single
-- count(*) did 9,478 heap fetches over 8,715 buffers because no index-only scan
-- could be satisfied from the visibility map. After a manual VACUUM the same
-- statement went from 6,559 ms to 2,111 ms.
--
-- With insert_threshold = 2000 and insert_scale_factor = 0 the trigger becomes a
-- flat 2,000 inserts regardless of table size, so a backfill of this shape is
-- swept promptly instead of never, and the steady ~10/day rate costs nothing
-- because the counter simply does not reach 2,000.
--
-- WHY NOT A SCHEDULED VACUUM
--
-- A cron or timer running VACUUM would treat the symptom on every table forever
-- and add an operational surface that has to be watched. This repository has no
-- scheduled-VACUUM precedent, and an unwatched scheduled job that quietly stops
-- running looks exactly like one that is working. Letting autovacuum do its own
-- job on correct thresholds needs nothing watched.
--
-- LOCKING
--
-- ALTER TABLE ... SET (storage parameter) takes SHARE UPDATE EXCLUSIVE. It does
-- not block reads or writes; it conflicts only with concurrent VACUUM, ANALYZE
-- and other DDL on the same table. The statement rewrites no heap and is
-- O(1) against a catalog row, so it completes in milliseconds. lock_timeout
-- below fails the whole transaction closed rather than queueing behind a
-- running autovacuum, and statement_timeout bounds it if that stops being true.
--
-- OWNERSHIP
--
-- public.email_qualification is owned by postgres on the live target, and
-- ALTER TABLE requires ownership. The governed executor can enter neither
-- postgres nor any role that owns it, so this migration is unrunnable at the
-- role check unless the table is first adopted by sara_migration_admin. The
-- reviewed entry therefore carries an exact-relations owner transition, the
-- same mechanism 20260813000000_chat_messages_semantic and
-- 20260808000000_prepared_object_lifecycle_definer_visibility_v1 use to adopt
-- postgres-owned relations. The table already carries FORCE ROW LEVEL SECURITY,
-- so the change of owner does not open an owner bypass of its tenant policy;
-- the postcondition asserts that forced RLS is still in place afterwards.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.email_qualification
  SET (
    autovacuum_vacuum_insert_threshold = 2000,
    autovacuum_vacuum_insert_scale_factor = 0
  );
