/**
 * Migration: Prepared work ledger v1
 *
 * Adds a tenant-scoped orchestration ledger for PreparedEvidence work. Existing
 * domain tables remain canonical for their content and source-specific state:
 * `object_enrichment_job`, `asset_processing_jobs`, and source/asset tables.
 * This ledger owns cross-lane idempotency, source/version provenance, lease
 * fencing, retry state, and future Broker/WorkPlanner parent linkage.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE TABLE IF NOT EXISTS public.prepared_job (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NULL REFERENCES public.object_ref(id) ON DELETE CASCADE,
  parent_broker_run_id UUID NULL REFERENCES public.tool_broker_run(id) ON DELETE SET NULL,
  source_job_table TEXT NULL,
  source_job_id TEXT NULL,
  envelope_version TEXT NOT NULL DEFAULT 'prepared-work.v1',
  lane TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  job_version TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  priority_class TEXT NOT NULL DEFAULT 'p3',
  status TEXT NOT NULL DEFAULT 'pending',
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  run_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT NULL,
  lease_until TIMESTAMPTZ NULL,
  lease_generation BIGINT NOT NULL DEFAULT 0,
  trace_id UUID NULL,
  queue_job_id TEXT NULL,
  error_json JSONB NULL,
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prepared_job_envelope_version_check CHECK (char_length(envelope_version) > 0),
  CONSTRAINT prepared_job_lane_check CHECK (char_length(lane) > 0),
  CONSTRAINT prepared_job_source_hash_check CHECK (char_length(source_hash) > 0),
  CONSTRAINT prepared_job_version_check CHECK (char_length(job_version) > 0),
  CONSTRAINT prepared_job_priority_class_check CHECK (
    priority_class IN ('p0', 'p1', 'p2', 'p3', 'p4', 'p5')
  ),
  CONSTRAINT prepared_job_status_check CHECK (
    status IN (
      'pending',
      'running',
      'retry_scheduled',
      'completed',
      'permanent_error',
      'cancelled',
      'skipped'
    )
  ),
  CONSTRAINT prepared_job_attempt_bounds CHECK (attempt >= 0 AND max_attempts > 0),
  CONSTRAINT prepared_job_error_object CHECK (
    error_json IS NULL OR jsonb_typeof(error_json) = 'object'
  ),
  CONSTRAINT prepared_job_metrics_object CHECK (jsonb_typeof(metrics_json) = 'object'),
  CONSTRAINT prepared_job_idempotency_unique UNIQUE (tenant_id, idempotency_key)
);

ALTER TABLE public.object_enrichment_job
  ADD COLUMN IF NOT EXISTS prepared_job_id UUID NULL;

ALTER TABLE public.object_enrichment_job
  DROP CONSTRAINT IF EXISTS object_enrichment_job_prepared_job_id_fkey;

ALTER TABLE public.object_enrichment_job
  ADD CONSTRAINT object_enrichment_job_prepared_job_id_fkey
  FOREIGN KEY (prepared_job_id)
  REFERENCES public.prepared_job(id)
  ON DELETE SET NULL;

WITH ranked_active_jobs AS (
  SELECT
    job.id,
    row_number() OVER (
      PARTITION BY job.tenant_id, job.object_ref_id, job.recipe_id, job.input_hash
      ORDER BY
        CASE job.status
          WHEN 'completed' THEN 0
          WHEN 'running' THEN 1
          WHEN 'pending' THEN 2
          WHEN 'skipped' THEN 3
          ELSE 4
        END,
        job.updated_at DESC,
        job.created_at DESC,
        job.id DESC
    ) AS duplicate_rank
  FROM public.object_enrichment_job AS job
  WHERE job.status IN ('pending', 'running', 'completed', 'skipped')
)
UPDATE public.object_enrichment_job AS job
SET
  status = 'cancelled',
  skip_reason = 'superseded_duplicate_input',
  lease_owner = NULL,
  lease_until = NULL,
  completed_at = COALESCE(job.completed_at, NOW()),
  output_summary = jsonb_build_object(
    'cancelled', true,
    'reason', 'superseded_duplicate_input'
  ),
  updated_at = NOW()
FROM ranked_active_jobs AS ranked
WHERE job.id = ranked.id
  AND ranked.duplicate_rank > 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_object_enrichment_job_active_input_unique
  ON public.object_enrichment_job (tenant_id, object_ref_id, recipe_id, input_hash)
  WHERE status IN ('pending', 'running', 'completed', 'skipped');

CREATE INDEX IF NOT EXISTS idx_prepared_job_tenant_due
  ON public.prepared_job (tenant_id, priority_class, run_after ASC, created_at ASC)
  WHERE status IN ('pending', 'retry_scheduled');

CREATE INDEX IF NOT EXISTS idx_prepared_job_lease
  ON public.prepared_job (lease_until ASC)
  WHERE status = 'running';

CREATE INDEX IF NOT EXISTS idx_prepared_job_object
  ON public.prepared_job (tenant_id, object_ref_id, created_at DESC)
  WHERE object_ref_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_prepared_job_parent_broker_run
  ON public.prepared_job (tenant_id, parent_broker_run_id, created_at ASC)
  WHERE parent_broker_run_id IS NOT NULL;

INSERT INTO public.prepared_job (
  tenant_id,
  object_ref_id,
  source_job_table,
  source_job_id,
  envelope_version,
  lane,
  source_hash,
  job_version,
  idempotency_key,
  priority_class,
  status,
  attempt,
  max_attempts,
  run_after,
  lease_owner,
  lease_until,
  error_json,
  metrics_json,
  created_at,
  updated_at
)
SELECT
  job.tenant_id,
  job.object_ref_id,
  'object_enrichment_job',
  job.id::text,
  'prepared-work.v1',
  'object.enrich',
  ref.source_hash,
  COALESCE(NULLIF(job.prompt_version, ''), 'object-enrich.v1'),
  concat('prepared:object-enrich:', job.object_ref_id::text, ':', job.input_hash),
  CASE
    WHEN job.priority <= 20 THEN 'p0'
    WHEN job.priority <= 40 THEN 'p1'
    WHEN job.priority <= 60 THEN 'p2'
    WHEN job.priority <= 80 THEN 'p3'
    WHEN job.priority <= 100 THEN 'p4'
    ELSE 'p5'
  END,
  CASE job.status
    WHEN 'pending' THEN 'pending'
    WHEN 'running' THEN 'running'
    WHEN 'completed' THEN 'completed'
    WHEN 'skipped' THEN 'skipped'
    WHEN 'cancelled' THEN 'cancelled'
    ELSE 'permanent_error'
  END,
  job.attempt,
  job.max_attempts,
  job.run_after,
  job.lease_owner,
  job.lease_until,
  job.error,
  jsonb_build_object(
    'legacy_backfill', true,
    'object_enrichment_job_id', job.id::text,
    'input_hash', job.input_hash
  ),
  job.created_at,
  job.updated_at
FROM public.object_enrichment_job AS job
INNER JOIN public.object_ref AS ref ON ref.id = job.object_ref_id
ON CONFLICT (tenant_id, idempotency_key) DO NOTHING;

UPDATE public.object_enrichment_job AS job
SET prepared_job_id = prepared.id
FROM public.prepared_job AS prepared
WHERE job.prepared_job_id IS NULL
  AND prepared.tenant_id = job.tenant_id
  AND prepared.source_job_table = 'object_enrichment_job'
  AND prepared.source_job_id = job.id::text;

CREATE OR REPLACE FUNCTION public.prepared_job_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS prepared_job_set_updated_at ON public.prepared_job;
CREATE TRIGGER prepared_job_set_updated_at
BEFORE UPDATE ON public.prepared_job
FOR EACH ROW
EXECUTE FUNCTION public.prepared_job_touch_updated_at();

ALTER TABLE public.prepared_job ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_job FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.prepared_job TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_job;
CREATE POLICY sara_app_tenant_isolation ON public.prepared_job
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_job;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.prepared_job FROM sara_app;
DROP TRIGGER IF EXISTS prepared_job_set_updated_at ON public.prepared_job;
DROP FUNCTION IF EXISTS public.prepared_job_touch_updated_at();
DROP INDEX IF EXISTS public.idx_prepared_job_parent_broker_run;
DROP INDEX IF EXISTS public.idx_prepared_job_object;
DROP INDEX IF EXISTS public.idx_prepared_job_lease;
DROP INDEX IF EXISTS public.idx_prepared_job_tenant_due;
DROP INDEX IF EXISTS public.idx_object_enrichment_job_active_input_unique;
ALTER TABLE public.object_enrichment_job
  DROP CONSTRAINT IF EXISTS object_enrichment_job_prepared_job_id_fkey;
ALTER TABLE public.object_enrichment_job
  DROP COLUMN IF EXISTS prepared_job_id;
DROP TABLE IF EXISTS public.prepared_job;
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}
