import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260718_upload_quota_lifecycle'

describe('SET-M14 upload quota lifecycle migration', () => {
  it('adds tenant reservations, lifecycle ownership and append-only usage', () => {
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.upload_limit_reservation')
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.upload_resource_lifecycle')
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.upload_limit_usage_event')
    expect(migrationSql).toContain('upload_limit_usage_event_immutable')
  })

  it('forces tenant RLS and withholds history mutation', () => {
    expect(migrationSql).toContain('FORCE ROW LEVEL SECURITY')
    expect(migrationSql).toContain('tenant_id = public.app_current_tenant_id()')
    expect(migrationSql).toContain('REVOKE UPDATE, DELETE ON public.upload_limit_usage_event')
  })

  it('retains additive lifecycle evidence on runtime rollback', () => {
    expect(rollbackSql).toBe('SELECT 1;')
  })
})
