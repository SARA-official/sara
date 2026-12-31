import { describe, expect, it } from 'vitest'

import { migrationSql, rollbackSql } from './20260713_tool_broker_evaluation_artifacts_v1'

describe('Tool Broker evaluation artifact migration', () => {
  it('creates immutable tenant-scoped bounded evidence storage', () => {
    expect(migrationSql).toContain(
      'CREATE TABLE IF NOT EXISTS public.tool_broker_evaluation_artifact'
    )
    expect(migrationSql).toContain('UNIQUE (tenant_id, idempotency_key)')
    expect(migrationSql).toContain('FOREIGN KEY (tenant_id, eval_run_id)')
    expect(migrationSql).toContain('FOREIGN KEY (tenant_id, scorecard_id)')
    expect(migrationSql).toContain('octet_length(artifact_json::text) <= 33554432')
    expect(migrationSql).toContain('FORCE ROW LEVEL SECURITY')
    expect(migrationSql).toContain('GRANT SELECT, INSERT')
    expect(migrationSql).not.toMatch(/GRANT[^;]*UPDATE/i)
    expect(migrationSql).not.toMatch(/GRANT[^;]*DELETE/i)
  })

  it('has a bounded rollback', () => {
    expect(rollbackSql).toContain('DROP TABLE IF EXISTS public.tool_broker_evaluation_artifact')
  })
})
