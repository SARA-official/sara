import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260709_prepared_work_ledger_v1'

describe('prepared work ledger migration', () => {
  it('adds a tenant-scoped orchestration ledger without replacing prepared-object owners', () => {
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.prepared_job/i)
    expect(migrationSql).toMatch(/tenant_id UUID NOT NULL/i)
    expect(migrationSql).toMatch(/object_ref_id UUID NULL/i)
    expect(migrationSql).toMatch(/source_job_table TEXT NULL/i)
    expect(migrationSql).toMatch(/source_job_id TEXT NULL/i)
    expect(migrationSql).toMatch(/source_hash TEXT NOT NULL/i)
    expect(migrationSql).toMatch(/job_version TEXT NOT NULL/i)
    expect(migrationSql).toMatch(/lease_generation BIGINT NOT NULL DEFAULT 0/i)
    expect(migrationSql).toMatch(/UNIQUE \(tenant_id, idempotency_key\)/i)
    expect(migrationSql).toMatch(/'p0'/i)
    expect(migrationSql).toMatch(/'p5'/i)
    expect(migrationSql).toMatch(/'retry_scheduled'/i)
    expect(migrationSql).toMatch(/'permanent_error'/i)
  })

  it('bridges existing object jobs and preserves tenant isolation', () => {
    expect(migrationSql).toMatch(/ADD COLUMN IF NOT EXISTS prepared_job_id/i)
    expect(migrationSql).toMatch(/object_enrichment_job_prepared_job_id_fkey/i)
    expect(migrationSql).toMatch(/superseded_duplicate_input/i)
    expect(migrationSql).toMatch(/idx_object_enrichment_job_active_input_unique/i)
    expect(migrationSql).toMatch(/INSERT INTO public\.prepared_job/i)
    expect(migrationSql).toMatch(/ALTER TABLE public\.prepared_job FORCE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(/app_can_access_tenant\(tenant_id\)/i)
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.prepared_job/i)
  })
})
