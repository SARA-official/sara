import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260712_prepared_email_coverage_state_v1'

describe('prepared email coverage-state migration', () => {
  it('adds a conservative, revisioned, tenant-scoped coverage projection', () => {
    expect(migrationSql).toMatch(
      /CREATE TABLE IF NOT EXISTS public\.prepared_email_coverage_state/i
    )
    expect(migrationSql).toMatch(/complete_for_observed_window/i)
    expect(migrationSql).toMatch(/unknown_insufficient_coverage/i)
    expect(migrationSql).toMatch(/partial_cross_account_coverage/i)
    expect(migrationSql).toMatch(/negative_claim_scope IN \('none', 'observed_window_only'\)/i)
    expect(migrationSql).toMatch(/source_revision TEXT NOT NULL/i)
    expect(migrationSql).toMatch(/dependency_revision TEXT NOT NULL/i)
    expect(migrationSql).toMatch(/FORCE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(/REVOKE ALL ON TABLE .* FROM PUBLIC/i)
    expect(migrationSql).toMatch(/app_can_access_tenant\(tenant_id\)/i)
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.prepared_email_coverage_state/i)
  })

  it('does not include a historical backfill or an absolute complete state', () => {
    expect(migrationSql).not.toMatch(/INSERT INTO public\.prepared_email_coverage_state/i)
    expect(migrationSql).not.toMatch(/'complete_provider_history'/i)
    expect(migrationSql).not.toMatch(/'never_replied'/i)
  })
})
