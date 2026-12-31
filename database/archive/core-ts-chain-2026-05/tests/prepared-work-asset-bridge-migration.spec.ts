import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260709_prepared_work_asset_bridge_v1'

describe('prepared work asset bridge migration', () => {
  it('links canonical text/OCR jobs to the prepared-work ledger without replacing the source queue', () => {
    expect(migrationSql).toMatch(/ALTER TABLE public\.asset_processing_jobs/i)
    expect(migrationSql).toMatch(/ADD COLUMN IF NOT EXISTS prepared_job_id UUID/i)
    expect(migrationSql).toMatch(/asset_processing_jobs_prepared_job_id_fkey/i)
    expect(migrationSql).toMatch(/idx_asset_processing_jobs_prepared_job/i)
    expect(migrationSql).toMatch(/NOT VALID/i)
    expect(migrationSql).not.toMatch(/INSERT INTO public\.prepared_job/i)
    expect(migrationSql).not.toMatch(/UPDATE public\.asset_processing_jobs AS job/i)
    expect(rollbackSql).not.toMatch(/DELETE FROM public\.prepared_job/i)
  })
})
