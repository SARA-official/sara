import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260709_prepared_work_asset_bridge_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient

describe('Prepared work asset bridge migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout = '3s'")
    await client.query(migrationSql)
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('installs the source-job link and lookup index without a historical backfill', async () => {
    const columns = await client.query<{ column_name: string }>(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'asset_processing_jobs'
        AND column_name = 'prepared_job_id'
    `)
    const constraints = await client.query<{ conname: string; convalidated: boolean }>(`
      SELECT conname, convalidated
      FROM pg_constraint
      WHERE conrelid = 'public.asset_processing_jobs'::regclass
        AND conname = 'asset_processing_jobs_prepared_job_id_fkey'
    `)
    const indexes = await client.query<{ indexname: string }>(`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname = 'idx_asset_processing_jobs_prepared_job'
    `)

    expect(columns.rows).toEqual([{ column_name: 'prepared_job_id' }])
    expect(constraints.rows).toEqual([
      { conname: 'asset_processing_jobs_prepared_job_id_fkey', convalidated: false },
    ])
    expect(indexes.rows).toEqual([{ indexname: 'idx_asset_processing_jobs_prepared_job' }])
  })
})
