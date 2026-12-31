import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260721_tenant_bootstrap_admin_v1'

describe('SET-M15 tenant bootstrap administration migration', () => {
  it('adds normalized tenant identity and durable operation evidence', () => {
    expect(migrationSql).toContain('tenant_name_normalized_unique')
    expect(migrationSql).toContain('lower(btrim(name))')
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.tenant_bootstrap_operation')
    expect(migrationSql).toContain(
      'CREATE TABLE IF NOT EXISTS public.tenant_bootstrap_operation_event'
    )
    expect(migrationSql).toContain('idempotency_key UUID NOT NULL UNIQUE')
    expect(migrationSql).toContain('invitation_token_ciphertext TEXT NULL')
  })

  it('forces platform-only RLS and keeps events append-only for the app role', () => {
    expect(migrationSql).toContain(
      'ALTER TABLE public.tenant_bootstrap_operation FORCE ROW LEVEL SECURITY'
    )
    expect(migrationSql).toContain(
      'ALTER TABLE public.tenant_bootstrap_operation_event FORCE ROW LEVEL SECURITY'
    )
    expect(migrationSql).toContain('USING (public.app_is_platform_admin())')
    expect(migrationSql).toContain(
      'REVOKE ALL ON TABLE public.tenant_bootstrap_operation_event FROM sara_app'
    )
    expect(migrationSql).toContain(
      'GRANT SELECT, INSERT ON TABLE public.tenant_bootstrap_operation_event TO sara_app'
    )
    expect(migrationSql).not.toContain(
      'GRANT SELECT, INSERT, UPDATE ON TABLE public.tenant_bootstrap_operation_event'
    )
  })

  it('uses a non-destructive production rollback contract', () => {
    expect(rollbackSql).not.toMatch(/DROP\s+(TABLE|INDEX)/i)
    expect(rollbackSql).not.toMatch(/DELETE\s+FROM/i)
  })
})
