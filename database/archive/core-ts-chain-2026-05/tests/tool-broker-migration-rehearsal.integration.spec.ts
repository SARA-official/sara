import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260709_tool_broker_foundation_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient

describe('Tool Broker migration rehearsal', () => {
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

  it('creates both forced-RLS ledger tables and the event sequence', async () => {
    const tables = await client.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(`
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE relname IN ('tool_broker_run', 'tool_broker_progress_event')
      ORDER BY relname
    `)
    const sequence = await client.query<{ name: string | null }>(
      `SELECT to_regclass('public.tool_broker_progress_event_sequence_seq')::text AS name`
    )

    expect(tables.rows).toEqual([
      {
        relname: 'tool_broker_progress_event',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
      {
        relname: 'tool_broker_run',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ])
    expect(sequence.rows[0]?.name).toBe('tool_broker_progress_event_sequence_seq')
  })

  it('installs tenant policies, lifecycle checks, and idempotency constraints', async () => {
    const policies = await client.query<{ tablename: string; policyname: string }>(`
      SELECT tablename, policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename IN ('tool_broker_run', 'tool_broker_progress_event')
      ORDER BY tablename, policyname
    `)
    const constraints = await client.query<{ conname: string }>(`
      SELECT conname
      FROM pg_constraint
      WHERE conrelid IN (
        'public.tool_broker_run'::regclass,
        'public.tool_broker_progress_event'::regclass
      )
    `)

    expect(policies.rows).toEqual(
      expect.arrayContaining([
        {
          tablename: 'tool_broker_run',
          policyname: 'sara_app_tenant_isolation',
        },
        {
          tablename: 'tool_broker_progress_event',
          policyname: 'sara_app_tenant_isolation',
        },
      ])
    )
    expect(constraints.rows.map((row) => row.conname)).toEqual(
      expect.arrayContaining([
        'tool_broker_run_idempotency_unique',
        'tool_broker_run_status_check',
        'tool_broker_progress_category_check',
        'tool_broker_progress_sequence_unique',
      ])
    )
  })
})
