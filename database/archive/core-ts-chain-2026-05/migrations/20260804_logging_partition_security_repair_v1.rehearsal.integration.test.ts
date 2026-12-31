import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { up } from './20260804_logging_partition_security_repair_v1'

const databaseUrl = process.env.SARA_LOG_PARTITION_SECURITY_REHEARSAL_DATABASE_URL
const rehearsal = databaseUrl ? describe.sequential : describe.skip

rehearsal('interaction_event partition repair on reviewed isolated schema', () => {
  let pool: pg.Pool
  let client: pg.PoolClient

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl!, max: 1 })
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(`SELECT public.create_monthly_partition('interaction_event', '2099-01-01')`)
    await client.query(up)
    await client.query(`SELECT public.create_monthly_partition('interaction_event', '2099-02-01')`)
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    if (pool) await pool.end()
  })

  it('repairs the existing child and secures a newly created child', async () => {
    const result = await client.query(`
      SELECT
        child.relname,
        child.relrowsecurity,
        child.relforcerowsecurity,
        pg_catalog.pg_get_userbyid(child.relowner) AS owner,
        count(policy_record.oid)::int AS policy_count
      FROM pg_catalog.pg_class AS child
      JOIN pg_catalog.pg_namespace AS child_namespace
        ON child_namespace.oid = child.relnamespace
      LEFT JOIN pg_catalog.pg_policy AS policy_record
        ON policy_record.polrelid = child.oid
      WHERE child_namespace.nspname = 'public'
        AND child.relname IN ('interaction_event_y2099m01', 'interaction_event_y2099m02')
      GROUP BY child.oid, child.relname, child.relrowsecurity, child.relforcerowsecurity
      ORDER BY child.relname
    `)
    expect(result.rows).toEqual([
      {
        relname: 'interaction_event_y2099m01',
        relrowsecurity: true,
        relforcerowsecurity: true,
        owner: 'postgres',
        policy_count: 1,
      },
      {
        relname: 'interaction_event_y2099m02',
        relrowsecurity: true,
        relforcerowsecurity: true,
        owner: 'postgres',
        policy_count: 1,
      },
    ])
  })
})
