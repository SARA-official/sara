import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260709_chat_turn_lifecycle_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient

describe('Chat turn lifecycle migration rehearsal', () => {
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

  it('installs a forced-RLS, tenant-scoped turn ledger with the expected ownership links', async () => {
    const table = await client.query<{
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      sara_app_dml: boolean
    }>(`
      SELECT
        c.relrowsecurity,
        c.relforcerowsecurity,
        has_table_privilege('sara_app', 'public.chat_turn', 'SELECT,INSERT,UPDATE,DELETE') AS sara_app_dml
      FROM pg_class c
      WHERE c.oid = 'public.chat_turn'::regclass
    `)
    const columns = await client.query<{ table_name: string; column_name: string }>(`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND (
          (table_name = 'chat_messages' AND column_name = 'chat_turn_id') OR
          (table_name = 'agent_session_run' AND column_name = 'chat_turn_id')
        )
      ORDER BY table_name
    `)
    const policies = await client.query<{ policyname: string }>(`
      SELECT policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'chat_turn'
    `)

    expect(table.rows).toEqual([
      {
        relrowsecurity: true,
        relforcerowsecurity: true,
        sara_app_dml: true,
      },
    ])
    expect(columns.rows).toEqual([
      { table_name: 'agent_session_run', column_name: 'chat_turn_id' },
      { table_name: 'chat_messages', column_name: 'chat_turn_id' },
    ])
    expect(policies.rows).toEqual(
      expect.arrayContaining([{ policyname: 'sara_app_tenant_isolation' }])
    )
  })

  it('enforces one source message and one assistant reply per turn', async () => {
    const constraints = await client.query<{ conname: string }>(`
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'public.chat_turn'::regclass
    `)
    const indexes = await client.query<{ indexname: string }>(`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN (
          'chat_turn_user_message_unique',
          'idx_chat_messages_one_assistant_reply_per_turn',
          'idx_chat_turn_tenant_thread_dispatch',
          'idx_chat_turn_tenant_session_active',
          'idx_agent_session_run_chat_turn'
        )
    `)

    expect(constraints.rows.map((row) => row.conname)).toEqual(
      expect.arrayContaining(['chat_turn_status_check', 'chat_turn_user_message_unique'])
    )
    expect(indexes.rows.map((row) => row.indexname)).toEqual(
      expect.arrayContaining([
        'idx_chat_messages_one_assistant_reply_per_turn',
        'idx_chat_turn_tenant_thread_dispatch',
        'idx_chat_turn_tenant_session_active',
        'idx_agent_session_run_chat_turn',
      ])
    )
  })
})
