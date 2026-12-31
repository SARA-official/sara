-- Support prepared_job archive DELETE's ON DELETE SET NULL FK action.
-- Demo already has this exact valid index, built concurrently by the operator.
-- IF NOT EXISTS makes that installation a no-op; other databases receive the index.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_object_enrichment_job_prepared_job
  ON public.object_enrichment_job USING btree (prepared_job_id)
  WHERE prepared_job_id IS NOT NULL;
