import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260712_preparation_lane_registry_v1'

describe('Preparation lane registry migration', () => {
  it('extends the canonical prepared ledger instead of creating another scheduler', () => {
    expect(migrationSql).toMatch(/ALTER TABLE public\.prepared_job[\s\S]*lane_registry_version/i)
    expect(migrationSql).toMatch(/lane_definition_version/i)
    expect(migrationSql).toMatch(/requirement_id/i)
    expect(migrationSql).not.toMatch(/CREATE TABLE[^;]*(?:queue|scheduler)/i)
    expect(migrationSql).not.toMatch(/UPDATE public\.prepared_job/i)
    expect(migrationSql).toMatch(/DEFAULT 'legacy\.unregistered'/i)
  })

  it('creates tenant-fenced immutable generations with one current identity', () => {
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.prepared_object_requirement/i)
    expect(migrationSql).toMatch(/prepared_object_requirement_generation_unique/i)
    expect(migrationSql).toMatch(/idx_prepared_object_requirement_current_unique/i)
    expect(migrationSql).toMatch(/WHERE is_current = TRUE/i)
    expect(migrationSql).toMatch(/FOREIGN KEY \(tenant_id, object_ref_id\)/i)
    expect(migrationSql).toMatch(/FOREIGN KEY \(tenant_id, requirement_id\)/i)
    expect(migrationSql).toMatch(/ENABLE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(/FORCE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(/public\.app_can_access_tenant\(tenant_id\)/i)
  })

  it('models freshness, dependency, policy, retry, cost, and readiness explicitly', () => {
    for (const column of [
      'freshness_status',
      'dependency_status',
      'policy_status',
      'retry_status',
      'cost_class',
      'readiness_status',
      'source_hash',
      'lane_version',
      'registry_version',
      'registry_hash',
      'input_fingerprint',
      'output_fingerprint',
      'generation_number',
      'is_current',
      'superseded_at',
      'invalidated_at',
    ]) {
      expect(migrationSql).toContain(column)
    }
  })

  it('removes only the additive projection and ledger columns on rollback', () => {
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.prepared_object_requirement/i)
    expect(rollbackSql).toMatch(/DROP COLUMN IF EXISTS requirement_id/i)
    expect(rollbackSql).not.toMatch(/DROP TABLE IF EXISTS public\.prepared_job/i)
  })
})
