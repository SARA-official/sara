import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260710_workplanner_foundation_v1'

describe('WorkPlanner foundation migration', () => {
  it('creates a tenant-scoped durable DAG ledger with RLS and lease indexes', () => {
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.workplanner_run/i)
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.workplanner_node/i)
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.workplanner_event/i)
    expect(migrationSql).toMatch(
      /parent_broker_run_id UUID NULL REFERENCES public\.tool_broker_run/i
    )
    expect(migrationSql).toMatch(/FOREIGN KEY \(tenant_id, run_id\)/i)
    expect(migrationSql).toMatch(/FORCE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(/app_can_access_tenant\(tenant_id\)/i)
    expect(migrationSql).toMatch(/idx_workplanner_node_ready/i)
    expect(migrationSql).toMatch(/idx_workplanner_node_lease/i)
    expect(migrationSql).toMatch(/lease_generation BIGINT NOT NULL DEFAULT 0/i)
  })

  it('keeps only safe metadata shapes in the planner ledger', () => {
    expect(migrationSql).toMatch(/jsonb_typeof\(plan_json\) = 'object'/i)
    expect(migrationSql).toMatch(/jsonb_typeof\(input_json\) = 'object'/i)
    expect(migrationSql).toMatch(/jsonb_typeof\(safe_detail_json\) = 'object'/i)
    expect(migrationSql).not.toMatch(/raw_provider_payload/i)
    expect(migrationSql).not.toMatch(/access_token/i)
    expect(migrationSql).not.toMatch(/refresh_token/i)
  })

  it('has an additive rollback path', () => {
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.workplanner_event/i)
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.workplanner_node/i)
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.workplanner_run/i)
  })
})
