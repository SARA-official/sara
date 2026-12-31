import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260719_ai_usage_accounting_reconciliation_observe'

describe('SET-M12 accounting, reconciliation, and observe-budget migration', () => {
  it('stores immutable content-free reconciliation evidence and explicit states', () => {
    expect(migrationSql).toContain(
      'CREATE TABLE IF NOT EXISTS public.ai_usage_reconciliation_batch'
    )
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.ai_usage_reconciliation_item')
    expect(migrationSql).toContain(
      'CREATE TABLE IF NOT EXISTS public.ai_usage_reconciliation_event'
    )
    expect(migrationSql).toContain(
      "reconciliation_state IN ('exact', 'probable', 'unmatched', 'disputed', 'delayed', 'adjusted')"
    )
    expect(migrationSql).toContain('reject_ai_usage_reconciliation_mutation')
    expect(migrationSql).not.toMatch(/\b(prompt|response_body|request_body|reasoning_text)\b/i)
  })

  it('uses security-invoker projections without collapsing cost quality', () => {
    expect(migrationSql).toContain('public.ai_usage_reconciliation_current_v1')
    expect(migrationSql).toContain('public.ai_usage_cost_projection_v1')
    expect(migrationSql).toContain('public.ai_usage_attempt_projection_v1')
    expect(migrationSql).toContain('security_invoker = true')
    expect(migrationSql).toContain('estimated_amount_micros')
    expect(migrationSql).toContain('provider_reported_amount_micros')
    expect(migrationSql).toContain('reconciled_amount_micros')
    expect(migrationSql).toContain('unknown_event_count')
    expect(migrationSql).toMatch(
      /EXISTS \([\s\S]*effective_amount_micros IS NOT NULL[\s\S]*AND NOT EXISTS \([\s\S]*unknown_event_count > 0[\s\S]*\) AS cost_known/
    )
    expect(migrationSql).toContain('outcome.other_units')
  })

  it('does not promote mixed reconciliation evidence or a recent match past an older gap', () => {
    expect(migrationSql).toMatch(
      /reconciliation_state IN \('exact', 'probable', 'adjusted'\)[\s\S]*AND NOT EXISTS \([\s\S]*reconciliation_state IN \('unmatched', 'disputed', 'delayed'\)[\s\S]*AS reconciliation_known/
    )
    expect(migrationSql).toContain("- INTERVAL '1 microsecond'")
    expect(migrationSql).toMatch(
      /max\(reconciliation\.item_occurred_at\) FILTER \([\s\S]*'exact', 'probable', 'adjusted'[\s\S]*\) IS NULL[\s\S]*THEN NULL/
    )
    expect(migrationSql).toMatch(
      /min\(reconciliation\.item_occurred_at\) FILTER \([\s\S]*unmatched[\s\S]*max\(reconciliation\.item_occurred_at\) FILTER/
    )
  })

  it('authorizes platform attempt projections explicitly while preserving tenant RLS', () => {
    expect(migrationSql).toMatch(
      /ai_provider_attempt_tenant_select[\s\S]*tenant_id = public\.app_current_tenant_id\(\)[\s\S]*public\.app_is_platform_admin\(\)/
    )
    expect(migrationSql).toContain(
      'ALTER TABLE public.ai_usage_reconciliation_event FORCE ROW LEVEL SECURITY'
    )
    expect(migrationSql).toContain('WITH CHECK (public.app_is_platform_admin())')
    expect(migrationSql).toContain('REVOKE UPDATE, DELETE ON public.ai_usage_reconciliation_batch')
  })

  it('defines immutable effective-dated policies that cannot block calls', () => {
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.ai_budget_policy_version')
    expect(migrationSql).toContain("mode TEXT NOT NULL DEFAULT 'observe' CHECK (mode = 'observe')")
    expect(migrationSql).toContain('ai_budget_policy_version_no_overlapping_windows')
    expect(migrationSql).toContain('ai_budget_policy_version_immutable')
    expect(migrationSql).toContain(
      'REVOKE INSERT, UPDATE, DELETE ON public.ai_budget_policy_version FROM sara_app'
    )
  })

  it('retains immutable evidence on runtime rollback', () => {
    expect(rollbackSql).toBe('SELECT 1;')
  })
})
