import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260709_prepared_work_ledger_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient

describe('Prepared work ledger migration rehearsal', () => {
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

  it('installs forced RLS and an idempotent prepared-work ledger', async () => {
    const table = await client.query<{
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      sara_app_dml: boolean
    }>(`
      SELECT
        c.relrowsecurity,
        c.relforcerowsecurity,
        has_table_privilege('sara_app', 'public.prepared_job', 'SELECT,INSERT,UPDATE,DELETE') AS sara_app_dml
      FROM pg_class c
      WHERE c.oid = 'public.prepared_job'::regclass
    `)
    const constraints = await client.query<{ conname: string }>(`
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'public.prepared_job'::regclass
    `)
    const policies = await client.query<{ policyname: string }>(`
      SELECT policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'prepared_job'
    `)

    expect(table.rows).toEqual([
      {
        relrowsecurity: true,
        relforcerowsecurity: true,
        sara_app_dml: true,
      },
    ])
    expect(constraints.rows.map((row) => row.conname)).toEqual(
      expect.arrayContaining(['prepared_job_idempotency_unique', 'prepared_job_status_check'])
    )
    expect(policies.rows).toEqual(
      expect.arrayContaining([{ policyname: 'sara_app_tenant_isolation' }])
    )
  })

  it('links object enrichment jobs to the prepared-work ledger with the active-input invariant', async () => {
    const columns = await client.query<{ column_name: string }>(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'object_enrichment_job'
        AND column_name = 'prepared_job_id'
    `)
    const indexes = await client.query<{ indexname: string }>(`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN (
          'idx_prepared_job_tenant_due',
          'idx_prepared_job_lease',
          'idx_prepared_job_object',
          'idx_object_enrichment_job_active_input_unique'
        )
    `)

    expect(columns.rows).toEqual([{ column_name: 'prepared_job_id' }])
    expect(indexes.rows.map((row) => row.indexname)).toEqual(
      expect.arrayContaining([
        'idx_prepared_job_tenant_due',
        'idx_prepared_job_lease',
        'idx_prepared_job_object',
        'idx_object_enrichment_job_active_input_unique',
      ])
    )
  })
})
