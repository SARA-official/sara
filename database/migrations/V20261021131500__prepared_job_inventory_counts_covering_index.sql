-- The complete prepared-job inventory aggregate already exceeded20s on Demo before cutoff
-- classification. Existing claim/lookup indexes omit its complete-history metadata columns.
-- Cover exactly the raw lane/version/status counts and timestamps; JSON wait/source fields stay
-- in the existing pending-only reads. No rows, owners, grants, RLS or policies change.
--
-- Use the canonical transactional migration runner. This ordinary build holds SHARE on the
-- ledger; lock_timeout bounds acquisition to2s, not build duration. The owner accepted the
-- Demo migration window before publication (2026-10-21); application remains Root-owned.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_prepared_job_inventory_counts
ON public.prepared_job USING btree (tenant_id, lane, job_version, status)
INCLUDE (updated_at, created_at, attempt, lease_owner);
