import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260713_tool_broker_controlled_writes_v1'

describe('Tool Broker controlled-write migration', () => {
  it('creates proposal, command, and exactly-once audit artifacts', () => {
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.tool_broker_write_proposal')
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.tool_broker_write_command')
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.tool_broker_write_audit')
    expect(migrationSql).toContain('tool_broker_write_command_action_log_unique')
    expect(migrationSql).toContain('tool_broker_write_audit_command_unique')
    expect(migrationSql).toContain('tool_broker_write_audit_action_log_unique')
    expect(migrationSql).toContain('tool_broker_write_command_audit_proposal_link_unique')
    expect(migrationSql).toContain('UNIQUE (tenant_id, id, proposal_id)')
    expect(migrationSql).toContain('tool_broker_write_command_audit_action_link_unique')
    expect(migrationSql).toContain('UNIQUE (tenant_id, id, action_log_id)')
    expect(migrationSql).toContain('tool_broker_write_audit_command_proposal_fkey')
    expect(migrationSql).toContain('FOREIGN KEY (tenant_id, command_id, proposal_id)')
    expect(migrationSql).toContain('tool_broker_write_audit_command_action_log_fkey')
    expect(migrationSql).toContain('FOREIGN KEY (tenant_id, command_id, action_log_id)')
  })

  it('couples every external owner reference to the proposal tenant', () => {
    expect(migrationSql).toContain('uq_uconnector_connection_tenant_id_id')
    expect(migrationSql).toContain('ON public.uconnector_connection (tenant_id, id)')
    expect(migrationSql).toContain('uq_action_log_tenant_id_id')
    expect(migrationSql).toContain('ON public.action_log (tenant_id, id)')
    expect(migrationSql).toContain('uq_hats_tenant_id_id')
    expect(migrationSql).toContain('ON public.hats (tenant_id, id)')
    expect(migrationSql).toContain('tool_broker_write_proposal_connection_tenant_fkey')
    expect(migrationSql).toContain('FOREIGN KEY (tenant_id, connection_id)')
    expect(migrationSql).toContain('tool_broker_write_command_action_log_tenant_fkey')
    expect(migrationSql).toContain('tool_broker_write_audit_action_log_tenant_fkey')
    expect(migrationSql).toContain('FOREIGN KEY (tenant_id, action_log_id)')
    expect(migrationSql).toContain('tool_broker_write_audit_hat_tenant_fkey')
    expect(migrationSql).toContain('FOREIGN KEY (tenant_id, hat_id)')
    expect(migrationSql).not.toContain(
      'connection_id UUID NOT NULL REFERENCES public.uconnector_connection(id)'
    )
    expect(migrationSql).not.toContain('action_log_id UUID NULL REFERENCES public.action_log(id)')
    expect(migrationSql).not.toContain(
      'action_log_id UUID NOT NULL REFERENCES public.action_log(id)'
    )
    expect(migrationSql).not.toContain('hat_id UUID NOT NULL REFERENCES public.hats(id)')
  })

  it('enforces expiry, bounded JSON, immutable state transitions, and forced RLS', () => {
    expect(migrationSql).toContain('origin_json JSONB NOT NULL')
    expect(migrationSql).toContain('origin_hash TEXT NOT NULL')
    expect(migrationSql).toContain('octet_length(origin_json::text) <= 32768')
    expect(migrationSql).toContain("expires_at >= created_at + INTERVAL '1 minute'")
    expect(migrationSql).toContain("expires_at <= created_at + INTERVAL '1 hour'")
    expect(migrationSql).toContain('octet_length(parameters_json::text) <= 32768')
    expect(migrationSql).toContain(
      "(confirmation_policy_json->>'hash') IS NOT DISTINCT FROM policy_hash"
    )
    expect(migrationSql).toContain(
      "(confirmation_policy_json->>'explicit_human_confirmation_required')"
    )
    expect(migrationSql).toContain("IS NOT DISTINCT FROM 'true'")
    expect(migrationSql).not.toContain(') AND CHECK (')
    expect(migrationSql).toContain('tool_broker_write_proposal_guard')
    expect(migrationSql).toContain('tool_broker_write_command_guard')
    expect(migrationSql).toContain(
      'ALTER TABLE public.tool_broker_write_proposal FORCE ROW LEVEL SECURITY'
    )
    expect(migrationSql).toContain(
      'ALTER TABLE public.tool_broker_write_command FORCE ROW LEVEL SECURITY'
    )
    expect(migrationSql).toContain(
      'ALTER TABLE public.tool_broker_write_audit FORCE ROW LEVEL SECURITY'
    )
    expect(migrationSql).not.toContain(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON public.tool_broker_write_'
    )
  })

  it('has an ordered rollback without altering legacy provider data', () => {
    expect(rollbackSql.indexOf('DROP TABLE IF EXISTS public.tool_broker_write_audit')).toBeLessThan(
      rollbackSql.indexOf('DROP TABLE IF EXISTS public.tool_broker_write_command')
    )
    expect(rollbackSql).not.toContain('DROP TABLE IF EXISTS public.uconnector_connection')
    expect(rollbackSql).not.toContain('DROP TABLE IF EXISTS public.uconnector_write_request')
    expect(rollbackSql).toContain('DROP INDEX IF EXISTS public.uq_hats_tenant_id_id')
    expect(rollbackSql).toContain('DROP INDEX IF EXISTS public.uq_action_log_tenant_id_id')
    expect(rollbackSql).toContain(
      'DROP INDEX IF EXISTS public.uq_uconnector_connection_tenant_id_id'
    )
  })
})
