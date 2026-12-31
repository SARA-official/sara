import { describe, expect, it } from 'vitest'

import { migrationSql, rollbackSql } from './20260714_tool_broker_fallback_retirement_v1'

describe('tool broker fallback retirement migration', () => {
  it('creates an append-only tenant-scoped exact-decision ledger', () => {
    expect(migrationSql).toContain('tool_broker_fallback_retirement_decision')
    expect(migrationSql).toContain("CHECK (action IN ('retire', 'restore'))")
    expect(migrationSql).toContain('UNIQUE (tenant_id, idempotency_key)')
    expect(migrationSql).toContain('FOREIGN KEY (tenant_id, prior_decision_id)')
    expect(migrationSql).toContain('FOREIGN KEY (tenant_id, rollout_decision_id)')
    expect(migrationSql).toContain('FOREIGN KEY (tenant_id, scorecard_id)')
    expect(migrationSql).toContain('GRANT SELECT, INSERT ON TABLE')
    expect(migrationSql).not.toContain('GRANT SELECT, INSERT, UPDATE')
    expect(migrationSql).toContain('FORCE ROW LEVEL SECURITY')
  })

  it('requires all retirement artifacts and no inherited evidence for restore', () => {
    expect(migrationSql).toContain('representative_suite_artifact_id IS NOT NULL')
    expect(migrationSql).toContain('scorecard_reproduction_artifact_id IS NOT NULL')
    expect(migrationSql).toContain('zero_reader_artifact_id IS NOT NULL')
    expect(migrationSql).toContain('restore_rehearsal_artifact_id IS NOT NULL')
    expect(migrationSql).toContain("action = 'restore'")
    expect(rollbackSql).toContain('DROP TABLE IF EXISTS')
  })
})
