-- W1 / 10.85 step 2: canonical identity without rewriting legacy rows.
SET LOCAL lock_timeout='2s';
ALTER TABLE public.b_result
  ADD COLUMN subject_set_identity text CHECK (subject_set_identity IS NULL OR length(subject_set_identity)>0);
-- The indexed identity is always non-null: legacy type is NOT NULL and legacy
-- UUID text falls back to the empty suffix only for an absent singular subject.
-- Single-subject writers use exactly type:id, matching legacy rows. Empty sets
-- use []; multi-subject sets use sorted, distinct JSON pairs. Never execution ids.
CREATE UNIQUE INDEX b_result_ledger_identity ON public.b_result
  (tenant_id,user_id,producer_kind,source_ref,
    (pg_catalog.md5(coalesce(subject_set_identity,subject_object_type||':'||coalesce(subject_object_id::text,'')))),revision);
-- md5(text) is IMMUTABLE; convert_to is STABLE and cannot be indexed.
-- Hashing the complete canonical set avoids a btree key-size limit on 0..n subjects.
-- The writer still checks the full identity on conflict; a mismatch fails closed.
-- The original UNIQUE remains for old callers. No UPDATE/backfill or role grant.
