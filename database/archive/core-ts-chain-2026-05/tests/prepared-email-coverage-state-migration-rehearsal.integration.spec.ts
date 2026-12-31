import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260712_prepared_email_coverage_state_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient
let baselineRowCount = '0'

describe('prepared email coverage-state migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    const existing = await client.query<{ exists: boolean }>(`
      SELECT to_regclass('public.prepared_email_coverage_state') IS NOT NULL AS exists
    `)
    if (existing.rows[0]?.exists) {
      const baseline = await client.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM public.prepared_email_coverage_state'
      )
      baselineRowCount = baseline.rows[0]?.count ?? '0'
    }
    await client.query(migrationSql)
    await client.query(migrationSql)
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('installs forced RLS and only the tenant-scoped sara_app policy', async () => {
    const table = await client.query<{
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(`
      SELECT relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE oid = 'public.prepared_email_coverage_state'::regclass
    `)
    const policies = await client.query<{ policyname: string; roles: string }>(`
      SELECT policyname, roles
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'prepared_email_coverage_state'
      ORDER BY policyname
    `)

    expect(table.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }])
    expect(policies.rows).toEqual([
      { policyname: 'sara_app_tenant_isolation', roles: '{sara_app}' },
    ])
  })

  it('grants sara_app bounded DML without granting PUBLIC table access', async () => {
    const grants = await client.query<{ grantee: string; privilege_type: string }>(`
      SELECT grantee, privilege_type
      FROM information_schema.role_table_grants
      WHERE table_schema = 'public'
        AND table_name = 'prepared_email_coverage_state'
        AND grantee IN ('PUBLIC', 'sara_app')
      ORDER BY grantee, privilege_type
    `)

    expect(grants.rows).toEqual([
      { grantee: 'sara_app', privilege_type: 'DELETE' },
      { grantee: 'sara_app', privilege_type: 'INSERT' },
      { grantee: 'sara_app', privilege_type: 'SELECT' },
      { grantee: 'sara_app', privilege_type: 'UPDATE' },
    ])
  })

  it('is additive and performs no implicit backfill', async () => {
    const rows = await client.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM public.prepared_email_coverage_state'
    )
    const constraints = await client.query<{ conname: string }>(`
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'public.prepared_email_coverage_state'::regclass
      ORDER BY conname
    `)

    expect(rows.rows[0]?.count).toBe(baselineRowCount)
    expect(constraints.rows.map((row) => row.conname)).toContain(
      'prepared_email_coverage_state_window_check'
    )
    expect(constraints.rows.map((row) => row.conname)).toContain(
      'prepared_email_coverage_state_dependency_revision_check'
    )
  })
})
