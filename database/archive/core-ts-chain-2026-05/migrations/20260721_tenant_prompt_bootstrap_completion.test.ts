import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260721_tenant_prompt_bootstrap_completion'

describe('REL-M03 tenant prompt bootstrap completion migration', () => {
  it('adds the durable prompt step and scopes repair to successful canonical bootstrap tenants', () => {
    expect(migrationSql).toContain("'sara_prompt_defaults'")
    expect(migrationSql).toContain("operation.status = 'succeeded'")
    expect(migrationSql).toContain('operation.tenant_id IS NOT NULL')
    expect(migrationSql).not.toMatch(/FROM public\.tenant\s+target/i)
  })

  it('creates all tenant-owned defaults idempotently without overwriting customized rows', () => {
    for (const table of ['prompt_profiles', 'system_prompts', 'ai_modes', 'ai_mode_versions']) {
      expect(migrationSql).toContain(`public.${table}`)
    }
    for (const key of ['standard', 'brainstorm', 'research', 'structure', 'fact_check']) {
      expect(migrationSql).toContain(`'${key}'`)
    }
    expect(migrationSql.match(/ON CONFLICT/g)?.length).toBeGreaterThanOrEqual(4)
    expect(migrationSql).not.toMatch(/UPDATE public\.(system_prompts|ai_modes)/)
  })

  it('keeps forward compensation non-destructive', () => {
    expect(rollbackSql).not.toMatch(/DELETE|DROP\s+(TABLE|COLUMN)/i)
  })
})
