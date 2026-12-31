import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260710_tool_broker_sessions_v1'

describe('Tool Broker session migration', () => {
  it('creates tenant-scoped session and append-only event ledgers with forced RLS', () => {
    for (const table of ['tool_broker_session', 'tool_broker_session_event']) {
      expect(migrationSql).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table}`, 'i'))
      expect(migrationSql).toMatch(
        new RegExp(`ALTER TABLE public\\.${table} FORCE ROW LEVEL SECURITY`, 'i')
      )
      expect(migrationSql).toMatch(
        new RegExp(
          `CREATE POLICY sara_app_tenant_isolation ON public\\.${table}[\\s\\S]*?public\\.app_can_access_tenant\\(tenant_id\\)`,
          'i'
        )
      )
    }
  })

  it('links Broker runs to a same-tenant session and removes the additive state on rollback', () => {
    expect(migrationSql).toMatch(/ADD COLUMN IF NOT EXISTS tool_broker_session_id UUID NULL/i)
    expect(migrationSql).toMatch(
      /tool_broker_run_session_tenant_fkey[\s\S]*?FOREIGN KEY \(tenant_id, tool_broker_session_id\)[\s\S]*?REFERENCES public\.tool_broker_session \(tenant_id, id\)/i
    )
    expect(migrationSql).toMatch(/ON DELETE SET NULL \(tool_broker_session_id\)/i)
    expect(rollbackSql).toMatch(/DROP COLUMN IF EXISTS tool_broker_session_id/i)
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.tool_broker_session_event/i)
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.tool_broker_session/i)
  })

  it('does not declare unsafe raw provider payload columns', () => {
    expect(migrationSql).not.toMatch(
      /\b(?:raw_prompt|message_body|provider_payload|provider_response|credentials?|api_key|access_token|refresh_token)\b\s+(?:TEXT|JSONB|BYTEA)/i
    )
  })
})
