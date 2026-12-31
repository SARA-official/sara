import { describe, expect, it } from 'vitest'

import { migrationSql, rollbackSql } from './20260719_compatibility_access_ledger'

describe('SET-M19 compatibility access ledger migration', () => {
  it('creates a bounded content-free ledger', () => {
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.compatibility_access_event')
    expect(migrationSql).toContain("source_kind IN ('route', 'api', 'setting_key')")
    expect(migrationSql).not.toMatch(
      /\b(raw_url|query_string|fragment|prompt_text|content_text|email_address|provider_payload)\b/iu
    )
  })

  it('forces RLS and rejects history mutation', () => {
    expect(migrationSql).toContain('FORCE ROW LEVEL SECURITY')
    expect(migrationSql).toContain('compatibility_access_event_immutable')
    expect(migrationSql).toContain('REVOKE UPDATE, DELETE')
    expect(migrationSql).toContain(
      'REVOKE ALL ON FUNCTION public.reject_compatibility_access_event_mutation() FROM PUBLIC'
    )
    expect(migrationSql).toContain('public.app_current_tenant_id()')
    expect(migrationSql).toContain('public.app_is_platform_admin()')
  })

  it('retains evidence during runtime rollback', () => {
    expect(rollbackSql).toBe('SELECT 1;')
  })
})
