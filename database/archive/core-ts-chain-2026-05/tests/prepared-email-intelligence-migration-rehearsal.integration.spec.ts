import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260709_prepared_email_intelligence_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient

describe('prepared email-intelligence migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('installs tenant-isolated signal and identity tables without a historical backfill', async () => {
    const tables = await client.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(`
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE oid IN (
        'public.prepared_object_signal'::regclass,
        'public.mailbox_identity_profile'::regclass
      )
      ORDER BY relname
    `)
    const policies = await client.query<{ tablename: string; policyname: string }>(`
      SELECT tablename, policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename IN ('prepared_object_signal', 'mailbox_identity_profile')
      ORDER BY tablename
    `)

    expect(tables.rows).toEqual([
      { relname: 'mailbox_identity_profile', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'prepared_object_signal', relrowsecurity: true, relforcerowsecurity: true },
    ])
    expect(policies.rows).toEqual([
      { tablename: 'mailbox_identity_profile', policyname: 'sara_app_tenant_isolation' },
      { tablename: 'prepared_object_signal', policyname: 'sara_app_tenant_isolation' },
    ])
  })
})
