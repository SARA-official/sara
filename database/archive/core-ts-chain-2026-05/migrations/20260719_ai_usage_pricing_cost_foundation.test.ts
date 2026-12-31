import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260719_ai_usage_pricing_cost_foundation'

describe('SET-M12 pricing and cost-event migration', () => {
  it('defines exact effective-dated price keys and concurrency-safe overlap rejection', () => {
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.ai_pricing_version')
    for (const dimension of [
      'resolved_provider',
      'credential_alias',
      'exact_model',
      'protocol',
      'sku',
      'unit',
      'currency',
    ]) {
      expect(migrationSql).toContain(dimension)
    }
    expect(migrationSql).toContain('EXCLUDE USING gist')
    expect(migrationSql).toContain("tstzrange(effective_from, effective_until, '[)') WITH &&")
    expect(migrationSql).toContain('ai_pricing_version_no_overlapping_windows')
  })

  it('makes prices and cost evidence immutable with least-privilege grants', () => {
    expect(migrationSql).toContain('ai_pricing_version_immutable')
    expect(migrationSql).toContain('ai_usage_cost_event_immutable')
    expect(migrationSql).toContain('ALTER TABLE public.ai_pricing_version FORCE ROW LEVEL SECURITY')
    expect(migrationSql).toContain(
      'ALTER TABLE public.ai_usage_cost_event FORCE ROW LEVEL SECURITY'
    )
    expect(migrationSql).toContain('GRANT SELECT ON public.ai_pricing_version TO sara_app')
    expect(migrationSql).toContain('GRANT SELECT, INSERT ON public.ai_usage_cost_event TO sara_app')
    expect(migrationSql).toContain(
      'REVOKE INSERT, UPDATE, DELETE ON public.ai_pricing_version FROM sara_app'
    )
    expect(migrationSql).toContain(
      'REVOKE UPDATE, DELETE ON public.ai_usage_cost_event FROM sara_app'
    )
  })

  it('keeps unknown costs nullable and links estimates to an immutable price version', () => {
    expect(migrationSql).toContain(
      "event_type IN ('estimated', 'provider_reported', 'reconciled', 'adjustment', 'unknown')"
    )
    expect(migrationSql).toMatch(/event_type = 'unknown' AND amount_micros IS NULL/)
    expect(migrationSql).toMatch(
      /event_type = 'estimated' AND price_version_id IS NOT NULL AND quantity IS NOT NULL/
    )
    expect(migrationSql).toContain('assert_ai_usage_cost_event_price_scope')
    expect(migrationSql).toContain('tenant price version does not belong to cost event tenant')
    expect(migrationSql).toContain(
      'price version does not exactly match the provider attempt cost dimensions'
    )
    expect(migrationSql).toContain('estimated amount does not match the immutable price version')
  })

  it('stores content-free integer-micro evidence only', () => {
    const costSql = migrationSql.slice(
      migrationSql.indexOf('CREATE TABLE IF NOT EXISTS public.ai_usage_cost_event')
    )
    expect(costSql).toContain('amount_micros BIGINT NULL')
    expect(costSql).toContain('sku TEXT NOT NULL')
    expect(costSql).not.toMatch(/\bJSONB\b/i)
    expect(costSql).not.toMatch(
      /\b(prompt|response_body|request_body|reasoning_text|tool_arguments)\b/i
    )
  })

  it('retains additive accounting evidence on runtime rollback', () => {
    expect(rollbackSql).toBe('SELECT 1;')
  })
})
