import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260709_prepared_source_chain_v1'

describe('prepared source-chain migration', () => {
  it('adds tenant-isolated rebuildable provenance and visual-readiness projections', () => {
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.prepared_source_chain/i)
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.prepared_source_chain_edge/i)
    expect(migrationSql).toMatch(
      /CREATE TABLE IF NOT EXISTS public\.prepared_visual_evidence_page/i
    )
    expect(migrationSql).toMatch(/'deterministic', 'probabilistic', 'derived_status'/i)
    expect(migrationSql).toMatch(
      /'available', 'queued', 'failed', 'not_applicable', 'unavailable', 'blocked_by_policy'/i
    )
    expect(migrationSql).toMatch(/FORCE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(/app_can_access_tenant\(tenant_id\)/i)
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.prepared_source_chain_edge/i)
  })
})
