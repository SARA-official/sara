import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260709_prepared_source_chain_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient

describe('prepared source-chain migration rehearsal', () => {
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

  it('installs source-chain tables with forced RLS and no historical backfill', async () => {
    const tables = await client.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(`
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE oid IN (
        'public.prepared_source_chain'::regclass,
        'public.prepared_source_chain_edge'::regclass,
        'public.prepared_visual_evidence_page'::regclass
      )
      ORDER BY relname
    `)
    const policies = await client.query<{ tablename: string; policyname: string }>(`
      SELECT tablename, policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename IN (
          'prepared_source_chain',
          'prepared_source_chain_edge',
          'prepared_visual_evidence_page'
        )
      ORDER BY tablename
    `)

    expect(tables.rows).toEqual([
      { relname: 'prepared_source_chain', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'prepared_source_chain_edge', relrowsecurity: true, relforcerowsecurity: true },
      {
        relname: 'prepared_visual_evidence_page',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ])
    expect(policies.rows).toHaveLength(3)
    expect(policies.rows.every((row) => row.policyname === 'sara_app_tenant_isolation')).toBe(true)
  })
})
