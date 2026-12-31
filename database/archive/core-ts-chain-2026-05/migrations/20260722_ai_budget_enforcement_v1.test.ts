import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260722_ai_budget_enforcement_v1'

describe('SET-M12 AI budget enforcement migration', () => {
  it('adds enforce mode without changing existing policy rows', () => {
    expect(migrationSql).toContain("mode IN ('observe', 'warn', 'enforce')")
    expect(migrationSql).toContain("policy_mode IN ('observe', 'warn', 'enforce')")
    expect(migrationSql).not.toMatch(/UPDATE public\.ai_budget_policy_version/i)
  })

  it('publishes a tenant-scoped canonical reservation authority', () => {
    expect(migrationSql).toContain('CREATE OR REPLACE FUNCTION public.app_reserve_ai_budget(')
    expect(migrationSql).toContain('public.app_reserve_ai_budget_observe(')
    expect(migrationSql).toContain('SECURITY DEFINER')
    expect(migrationSql).toContain('TO sara_app')
    expect(migrationSql).toContain('FROM PUBLIC, anon, authenticated')
  })

  it('retains immutable policy and reservation evidence on rollback', () => {
    expect(rollbackSql).not.toMatch(/DELETE|DROP\s+(TABLE|COLUMN)/i)
  })
})
