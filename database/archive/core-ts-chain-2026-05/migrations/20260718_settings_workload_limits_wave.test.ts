import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260718_settings_workload_limits_wave'

describe('SET-M09/SET-M13 migration', () => {
  it('starts in shadow mode and preserves the current upload limits', () => {
    expect(migrationSql).toContain("'ai.workload_rollout'")
    expect(migrationSql).toContain("'chat_upload_limits'")
    expect(migrationSql).toContain('"mode":"shadow"')
    expect(migrationSql).toContain('"catalog_version":"2026-07-18.v1"')
    expect(migrationSql).toContain('"maxFilesPerMessage":50')
    expect(migrationSql).toContain('"maxAggregateBytes":262144000')
    expect(migrationSql).toContain('"maxFileBytes":31457280')
  })

  it('keeps resolution evidence append-only and tenant isolated', () => {
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.ai_workload_resolution_event')
    expect(migrationSql).toContain(
      'ALTER TABLE public.ai_workload_resolution_event FORCE ROW LEVEL SECURITY'
    )
    expect(migrationSql).toContain(
      'GRANT SELECT, INSERT ON public.ai_workload_resolution_event TO sara_app'
    )
    expect(migrationSql).not.toMatch(/GRANT[^;]*UPDATE[^;]*ai_workload_resolution_event/i)
    expect(migrationSql).not.toMatch(/GRANT[^;]*DELETE[^;]*ai_workload_resolution_event/i)
    expect(rollbackSql).toBe('SELECT 1;')
  })

  it('does not define fields for prompts, messages, content, or secrets', () => {
    const tableSql = migrationSql.slice(
      migrationSql.indexOf('CREATE TABLE IF NOT EXISTS public.ai_workload_resolution_event'),
      migrationSql.indexOf(
        'CREATE INDEX IF NOT EXISTS ai_workload_resolution_event_tenant_created_idx'
      )
    )
    expect(tableSql).not.toMatch(/prompt|message|content|api_key|secret/i)
  })
})
