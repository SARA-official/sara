import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260717_tenant_prompt_governance_v1'

describe('SET-M01 tenant prompt migration contract', () => {
  it('fails closed instead of assigning unowned rows or fixed default ownership', () => {
    expect(migrationSql).toContain('refuses to infer ownership')
    expect(migrationSql).toContain('found fixed legacy prompt seeds')
    expect(migrationSql).not.toMatch(/UPDATE\s+prompt_profiles\s+SET\s+tenant_id/i)
    expect(migrationSql).not.toContain('11111111-1111-1111-1111-111111111111')
  })

  it('establishes tenant ownership, nested integrity, and tenant-local uniqueness', () => {
    for (const table of ['prompt_profiles', 'system_prompts', 'ai_modes', 'ai_mode_versions']) {
      expect(migrationSql).toContain(
        `ALTER TABLE public.${table} ADD COLUMN IF NOT EXISTS tenant_id`
      )
      expect(migrationSql).toContain(
        `ALTER TABLE public.${table} ALTER COLUMN tenant_id SET NOT NULL`
      )
      expect(migrationSql).toContain(
        "EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', target_table)"
      )
    }

    expect(migrationSql).toContain('prompt_profiles_one_default_per_tenant_idx')
    expect(migrationSql).toContain('system_prompts_one_active_per_profile_idx')
    expect(migrationSql).toContain('UNIQUE (tenant_id, name)')
    expect(migrationSql).toContain('UNIQUE (tenant_id, profile_id, version)')
    expect(migrationSql).toContain('UNIQUE (tenant_id, profile_id, key)')
    expect(migrationSql).toContain('UNIQUE (tenant_id, mode_id, version)')
    expect(migrationSql).toContain('FOREIGN KEY (tenant_id, profile_id)')
    expect(migrationSql).toContain('FOREIGN KEY (tenant_id, mode_id)')
  })

  it('is structurally rerunnable and keeps browser-role table grants closed', () => {
    expect(migrationSql.match(/IF NOT EXISTS/g)?.length).toBeGreaterThan(15)
    expect(migrationSql).toContain('DROP CONSTRAINT IF EXISTS prompt_profiles_name_key')
    expect(migrationSql).toContain('REVOKE ALL ON public.%I FROM authenticated')
    expect(migrationSql).not.toContain('GRANT SELECT ON public.%I TO authenticated')
  })

  it('uses forward compensation without restoring global rows or dropping tenant ownership', () => {
    expect(rollbackSql).toContain('REVOKE ALL')
    expect(rollbackSql).toContain('CREATE POLICY privileged_only')
    expect(rollbackSql).not.toMatch(/DROP\s+(TABLE|COLUMN)/i)
    expect(rollbackSql).not.toMatch(/UPDATE\s+.+tenant_id/i)
  })
})
