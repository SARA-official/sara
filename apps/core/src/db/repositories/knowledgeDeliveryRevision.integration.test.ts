import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { afterAll, expect, it } from 'vitest'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const pool = new pg.Pool({ connectionString: adminUrl, max: 1 })
const migration = readFileSync(resolve(__dirname,
  '../../../../../database/migrations/V20261217140000__knowledge_delivery_bookkeeping_without_bump.sql'), 'utf8')
const workspace = '00000000-0000-0000-0000-000000000000'
const tenant = randomUUID()
const account = randomUUID()
const reference = randomUUID()

// The migration only replaces knowledge_delivery_changed(). It must
// write no row of any table whose changes it watches.
const countedTables = ['integration_account', 'object_ref', 'email_message', 'email_thread',
  'agent_session_run', 'chat_turn', 'chat_messages', 'chat_threads', 'user_profiles',
  'knowledge_delivery_revision']
const tableCounts = countedTables.map((name) => `(SELECT count(*)::int FROM public.${name})`).join(', ')

afterAll(() => pool.end())

it('keeps sync bookkeeping out of the published knowledge revision', async () => {
  const url = new URL(adminUrl)
  expect(['127.0.0.1', 'localhost', '::1']).toContain(url.hostname)
  expect(url.port).toBe('25432')
  expect(url.pathname).toMatch(/^\/sara_test_(run|rehearsal)_/u)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const before = await client.query(`SELECT ${tableCounts}`)
    await client.query(migration)
    const after = await client.query(`SELECT ${tableCounts}`)
    expect(after.rows[0], 'the migration writes no row of the watched tables').toEqual(before.rows[0])

    await client.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
      [tenant, 'TEST 1.119 S20 bookkeeping'])
    await client.query(`INSERT INTO public.knowledge_delivery_revision (tenant_id, workspace_key)
      VALUES ($1, $2) ON CONFLICT (tenant_id, workspace_key) DO NOTHING`, [tenant, workspace])

    async function revision() {
      const result = await client.query(`SELECT source_revision::int AS source, policy_revision::int AS policy
        FROM public.knowledge_delivery_revision WHERE tenant_id = $1 AND workspace_key = $2`, [tenant, workspace])
      return result.rows[0]
    }
    async function writeAsApp(statement: string, params: unknown[] = []) {
      await client.query('SET LOCAL ROLE sara_app')
      await client.query("SELECT set_config('app.is_platform_admin', 'false', true)")
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenant])
      try {
        await client.query(statement, params)
      } finally {
        await client.query('RESET ROLE')
      }
    }
    const accountInsert = `INSERT INTO public.integration_account
      (id, tenant_id, account_label, status, enabled_products, capabilities, delta_cursor, created_at,
       updated_at, heartbeat_sync_enabled, next_sync_at, processing_attempts, is_primary, scope_type,
       config_revision, provider, provider_account_id)
      VALUES ($1, $2, 'TEST 1.119 S20', 'active', '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, now(), now(),
       false, now(), 0, false, 'tenant', 1, 'imap', 'probe-119-s20')`
    const bookkeepingSync = `UPDATE public.integration_account SET
      delta_cursor = '{"probe":1}'::jsonb, last_full_sync_at = now(), last_delta_sync_at = now(),
      updated_at = now() + interval '1 second', heartbeat_sync_enabled = true,
      next_sync_at = now() + interval '5 minutes', processing_lease_until = now() + interval '1 minute',
      processing_lease_owner = 'probe-119-s20', processing_attempts = processing_attempts + 1,
      next_retry_at = now() + interval '1 minute', last_heartbeat_error = '{"kind":"probe"}'::jsonb
      WHERE id = $1`
    for (const [name, statement, params, delta] of [
      ['account insert', accountInsert, [account, tenant], 1],
      ['reference insert', `INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_hash)
        VALUES ($1, $2, 'email', $1, 'TEST 1.119 S20')`, [reference, tenant], 1],
      ['sync bookkeeping', bookkeepingSync, [account], 0],
      ['identical reference write', 'UPDATE public.object_ref SET source_hash = source_hash WHERE id = $1',
        [reference], 0],
      ['non admission reference column', "UPDATE public.object_ref SET source_hash = 'TEST 1.119 S20 changed' WHERE id = $1",
        [reference], 0],
      ['account status', "UPDATE public.integration_account SET status = 'error' WHERE id = $1", [account], 1],
      ['reference no_ai_usage', 'UPDATE public.object_ref SET no_ai_usage = true WHERE id = $1', [reference], 1],
      ['account deleted_at', 'UPDATE public.integration_account SET deleted_at = now() WHERE id = $1', [account], 1],
      ['account delete', 'DELETE FROM public.integration_account WHERE id = $1', [account], 1],
    ] as const) {
      const was = await revision()
      await writeAsApp(statement, [...params])
      const now = await revision()
      expect([now.source - was.source, now.policy - was.policy], name).toEqual([delta, delta])
      console.info('knowledge_delivery_revision_probe', JSON.stringify({ case: name, source: delta, policy: delta }))
    }
    const final = await revision()
    console.info('knowledge_delivery_revision_final', JSON.stringify(final))
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
})
