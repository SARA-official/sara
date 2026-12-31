/**
 * Migration: Prepared work asset extraction bridge v1
 *
 * Keeps `asset_processing_jobs` as the canonical text/OCR execution queue and
 * allows each extractable source job to link to the M4 prepared-work ledger.
 * The link gives asset extraction the same versioned provenance, lease
 * fencing, retry, and audit contract as object enrichment without duplicating
 * file processing.
 *
 * Historical rows are deliberately linked lazily by the bridge/worker. A
 * table-wide backfill inside this DDL transaction would hold an unsafe
 * exclusive production lock while it writes every legacy job.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
ALTER TABLE public.asset_processing_jobs
  ADD COLUMN IF NOT EXISTS prepared_job_id UUID NULL;

ALTER TABLE public.asset_processing_jobs
  DROP CONSTRAINT IF EXISTS asset_processing_jobs_prepared_job_id_fkey;

ALTER TABLE public.asset_processing_jobs
  ADD CONSTRAINT asset_processing_jobs_prepared_job_id_fkey
  FOREIGN KEY (prepared_job_id)
  REFERENCES public.prepared_job(id)
  ON DELETE SET NULL
  NOT VALID;

CREATE INDEX IF NOT EXISTS idx_asset_processing_jobs_prepared_job
  ON public.asset_processing_jobs (prepared_job_id)
  WHERE prepared_job_id IS NOT NULL;
`

export const rollbackSql = `
UPDATE public.asset_processing_jobs
SET prepared_job_id = NULL
WHERE prepared_job_id IS NOT NULL;

DROP INDEX IF EXISTS public.idx_asset_processing_jobs_prepared_job;
ALTER TABLE public.asset_processing_jobs
  DROP CONSTRAINT IF EXISTS asset_processing_jobs_prepared_job_id_fkey;
ALTER TABLE public.asset_processing_jobs
  DROP COLUMN IF EXISTS prepared_job_id;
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
