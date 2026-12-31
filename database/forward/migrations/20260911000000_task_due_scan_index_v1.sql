-- Governs idx_task_tenant_due, the due-date index the task.due_scan read shape matches.
--
-- THIS MIGRATION DESCRIBES STATE THAT ALREADY EXISTS. The index was applied directly to the
-- shared database on 2026-08-29 under the owner's standing index authority, so the read shape
-- has had it since then. What it has not had is governance: no forward migration, no reviewed
-- definition, nothing that reproduces it on a database provisioned from the manifest. This
-- migration is that record. It is written to be correct in both directions, because it will meet
-- both: a database that already has the index, and one that has never seen it.
--
-- IF NOT EXISTS, and that is the whole point of the shape. A plain CREATE INDEX would raise
-- 42P07 against the database this exists to describe, failing the entire transaction on the one
-- cluster where the object is already correct. IF NOT EXISTS makes the statement a no-op there
-- and a creation everywhere else.
--
-- The cost of IF NOT EXISTS is that it matches on NAME alone: an index called idx_task_tenant_due
-- over the wrong columns would satisfy it silently, and this migration would then "govern" an
-- object it never inspected. That is why the reviewed postcondition asserts the index definition
-- as TEXT rather than trusting this statement -- the same rule idx_email_message_sender_recency
-- was staged under. The CREATE is idempotent; the postcondition is what makes it verified.
--
-- Additive only. One index and nothing else: no column, constraint, policy, function, grant or
-- row is touched, and no data is read or written.
--
-- Ownership is the one thing outside that sentence, and it is not in this file. CREATE INDEX
-- requires ownership of the table, and the reviewed definition therefore declares a relations-only
-- atomicOwnerTransition scoped to public.task alone, applied by the runner in this same
-- transaction. It approves exactly two prestate owners, postgres and sara_migration_admin, and
-- refuses anything else -- so if public.task is already owned by the migration owner the
-- transition asserts that and changes nothing.
--
-- Plain CREATE INDEX, not CONCURRENTLY. The governed executor applies every forward migration
-- inside one transaction and CREATE INDEX CONCURRENTLY cannot run in a transaction block; none of
-- the existing forward migrations uses it. public.task held 193 rows on the owner tenant when
-- this was measured, so the exclusive build lock is milliseconds. statement_timeout below fails
-- the whole transaction closed rather than holding that lock open if it stops being true, and
-- lock_timeout keeps it from queueing behind a long reader.
--
-- The key order and the partial predicate mirror the shape's ORDER BY exactly:
--   WHERE tenant_id = $1 AND deleted_at IS NULL AND status = ANY($OPEN)
--         AND due_date IS NOT NULL AND due_date < / >= now()
--   ORDER BY due_date ASC|DESC, id ASC|DESC
-- The ORDER BY is the bare `due_date` column, never an expression, precisely so this index can
-- serve it. Any expression there -- a date_trunc, a timezone cast, a coalesce -- would still
-- return the right rows and would silently stop matching, which is the lesson
-- idx_email_message_sender_recency was built on.
--
-- `status` is deliberately NOT a key column. The open-status set is four of the six values the
-- check constraint admits, so it discards a third of the table at best, while a
-- (tenant_id, due_date) btree walks the scan's own order and lets the LIMIT stop it. A leading
-- status column would also make the index unusable for the caller-supplied status subsets the
-- shape accepts.
--
-- `deleted_at IS NULL` is in the predicate rather than the keys because every task read filters
-- on it unconditionally, which is exactly what a partial index is for.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

CREATE INDEX IF NOT EXISTS idx_task_tenant_due
  ON public.task USING btree (tenant_id, due_date)
  WHERE deleted_at IS NULL;
