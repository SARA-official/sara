import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260710_tool_broker_sessions_fk_repair_v1'

describe('Tool Broker session foreign-key repair migration', () => {
  it('preserves tenant scope when a session is deleted', () => {
    expect(migrationSql).toMatch(/DROP CONSTRAINT IF EXISTS tool_broker_run_session_tenant_fkey/i)
    expect(migrationSql).toMatch(
      /FOREIGN KEY \(tenant_id, tool_broker_session_id\)[\s\S]*?REFERENCES public\.tool_broker_session \(tenant_id, id\)[\s\S]*?ON DELETE SET NULL \(tool_broker_session_id\)/i
    )
    expect(rollbackSql).toMatch(/ON DELETE RESTRICT/i)
  })
})
