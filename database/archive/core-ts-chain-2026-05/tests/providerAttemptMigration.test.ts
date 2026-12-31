import { describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260717_settings_usage_pareto_foundation'

describe('SET-M11 provider-attempt migration contract', () => {
  const usageSql = migrationSql.slice(
    migrationSql.indexOf('CREATE TABLE IF NOT EXISTS public.ai_provider_attempt')
  )

  it('uses tenant-scoped attempt idempotency and one append-only terminal row', () => {
    expect(usageSql).toContain('(tenant_id, idempotency_key)')
    expect(usageSql).toMatch(/attempt_id UUID PRIMARY KEY/)
    expect(usageSql).toContain("'timed_out','cancelled','unknown'")
    expect(usageSql).toContain('GRANT SELECT, INSERT ON public.ai_provider_attempt TO sara_app')
    expect(usageSql).toContain(
      'GRANT SELECT, INSERT ON public.ai_provider_attempt_outcome TO sara_app'
    )
    expect(usageSql).not.toMatch(/GRANT[^;]*UPDATE[^;]*ai_provider_attempt/i)
  })

  it('forces tenant RLS and does not grant application mutation of history', () => {
    expect(usageSql).toContain('ALTER TABLE public.ai_provider_attempt FORCE ROW LEVEL SECURITY')
    expect(usageSql).toContain(
      'ALTER TABLE public.ai_provider_attempt_outcome FORCE ROW LEVEL SECURITY'
    )
    expect(usageSql).toMatch(
      /FOR INSERT TO sara_app WITH CHECK \(tenant_id = public\.app_current_tenant_id\(\)\)/
    )
    expect(usageSql).not.toMatch(/FOR (UPDATE|DELETE) TO sara_app/i)
  })

  it('bounds sanitized usage and defines no content-bearing usage columns', () => {
    expect(usageSql).toContain('pg_column_size(raw_provider_usage) <= 16384')
    expect(usageSql).toContain('usage_parser_version')
    expect(usageSql).not.toMatch(/\b(prompt|response|reasoning_text|request_body|response_body)\b/i)
  })
})
