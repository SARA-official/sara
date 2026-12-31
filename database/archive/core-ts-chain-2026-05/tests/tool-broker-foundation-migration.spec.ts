import { describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260709_tool_broker_foundation_v1'

describe('Tool Broker foundation migration', () => {
  it('creates a tenant-scoped run and event ledger with forced RLS', () => {
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.tool_broker_run/i)
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.tool_broker_progress_event/i)
    expect(migrationSql).toMatch(/tool_broker_run[\s\S]*tenant_id UUID NOT NULL/i)
    expect(migrationSql).toMatch(/tool_broker_progress_event[\s\S]*tenant_id UUID NOT NULL/i)
    expect(migrationSql).toMatch(/ALTER TABLE public\.tool_broker_run FORCE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(
      /ALTER TABLE public\.tool_broker_progress_event FORCE ROW LEVEL SECURITY/i
    )
    expect(migrationSql).toMatch(/app_can_access_tenant\(tenant_id\)/i)
  })

  it('enforces idempotency, ordered events, lifecycle states, and JSON object contracts', () => {
    expect(migrationSql).toMatch(/UNIQUE \(tenant_id, idempotency_key\)/i)
    expect(migrationSql).toMatch(/sequence BIGINT GENERATED ALWAYS AS IDENTITY/i)
    expect(migrationSql).toMatch(/UNIQUE \(broker_run_id, sequence\)/i)
    expect(migrationSql).toMatch(/'cancel_requested'/i)
    expect(migrationSql).toMatch(/'timed_out'/i)
    expect(migrationSql).toMatch(/jsonb_typeof\(intent_json\) = 'object'/i)
    expect(migrationSql).toMatch(/jsonb_typeof\(metrics_json\) = 'object'/i)
  })

  it('does not define storage for raw provider payloads or credentials', () => {
    expect(migrationSql).not.toMatch(/raw_(?:payload|response|request)/i)
    expect(migrationSql).not.toMatch(/api[_-]?key/i)
    expect(migrationSql).not.toMatch(/access[_-]?token/i)
    expect(migrationSql).not.toMatch(/refresh[_-]?token/i)
  })
})
