-- Candidate status counts filter by tenant and subject, then group by status.
-- Existing candidate indexes key workspace_key before their remaining columns,
-- so they cannot narrow this measured owner-scoped query by subject.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE INDEX IF NOT EXISTS idx_atomic_unit_candidate_subject_status
  ON public.atomic_unit_candidate USING btree (tenant_id, subject_object_ref_id, status);
