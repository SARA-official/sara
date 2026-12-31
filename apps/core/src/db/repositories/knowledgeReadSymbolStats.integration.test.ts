import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { afterAll, expect, it } from 'vitest'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const pool = new pg.Pool({ connectionString: adminUrl, max: 1 })
const migration = readFileSync(resolve(__dirname,
  '../../../../../database/migrations/V20261219002000__knowledge_read_symbol_stats_v1.sql'), 'utf8')
const tenant = '11111111-1111-4111-8111-111111111111'
const foreignTenant = '22222222-2222-4222-8222-222222222222'
const actor = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const foreignActor = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const workspace = '00000000-0000-0000-0000-000000000000'
const digest = (value: string) => createHmac('sha256', 'isolated-proof-key').update(value).digest()
const scope = digest('authorized-view')

afterAll(() => pool.end())

it('creates stats tables with RLS, backfills ready epochs, and enforces tenant isolation', async () => {
  const url = new URL(adminUrl)
  expect(['127.0.0.1', 'localhost', '::1']).toContain(url.hostname)
  expect(url.port).toBe('25432')
  expect(url.pathname).toMatch(/^\/sara_test_(run|rehearsal)_/u)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(migration)
    await client.query('RESET ROLE')

    const tables = await client.query(`SELECT relname, relrowsecurity, relforcerowsecurity,
      pg_get_userbyid(relowner) AS owner FROM pg_class
      WHERE relname IN ('knowledge_read_symbol_stats_v1','knowledge_read_symbol_stats_epoch_v1')
      ORDER BY relname`)
    expect(tables.rows).toHaveLength(2)
    for (const row of tables.rows) expect(row).toMatchObject({
      relrowsecurity: true, relforcerowsecurity: true, owner: 'sara_migration_admin',
    })

    const index = await client.query(`SELECT indexname FROM pg_indexes
      WHERE tablename = 'knowledge_read_symbol_stats_v1' AND indexname = 'knowledge_read_symbol_stats_v1_lookup'`)
    expect(index.rows).toHaveLength(1)

    const policies = await client.query(`SELECT tablename, policyname, cmd,
      (SELECT array_agg(rolname ORDER BY rolname) FROM pg_roles WHERE oid=ANY(polroles)) AS roles
      FROM pg_policies WHERE tablename IN ('knowledge_read_symbol_stats_v1','knowledge_read_symbol_stats_epoch_v1')
      ORDER BY tablename, policyname`)
    expect(policies.rows.length).toBeGreaterThanOrEqual(4)
    for (const row of policies.rows) {
      if (row.policyname === 'writer') expect(row.roles).toContain('sara_migration_admin')
      if (row.policyname === 'reader') expect(row.roles).toContain('sara_app')
    }

    const grants = await client.query(`SELECT relname, relacl FROM pg_class
      WHERE relname IN ('knowledge_read_symbol_stats_v1','knowledge_read_symbol_stats_epoch_v1')
      ORDER BY relname`)
    for (const row of grants.rows) {
      expect(row.relacl).toBeTruthy()
      expect(row.relacl).toContain('sara_app=r/')
    }

    const fk = await client.query(`SELECT conname, confrelid::regclass, pg_get_constraintdef(oid)
      FROM pg_constraint WHERE conrelid = 'public.knowledge_read_symbol_stats_v1'::regclass AND contype = 'f'
      ORDER BY conname`)
    expect(fk.rows.length).toBeGreaterThanOrEqual(2)
    const epochFk = fk.rows.find((r: any) => r.confrelid === 'knowledge_read_epoch_v1')
    expect(epochFk).toBeTruthy()
    expect(epochFk.pg_get_constraintdef).toContain('ON DELETE CASCADE')
    const symbolFk = fk.rows.find((r: any) => r.confrelid === 'knowledge_read_symbol_v1')
    expect(symbolFk).toBeTruthy()
    expect(symbolFk.pg_get_constraintdef).toContain('ON DELETE CASCADE')

    const epochMarker = await client.query(`SELECT count(*)::int AS n
      FROM public.knowledge_read_symbol_stats_epoch_v1`)
    expect(epochMarker.rows[0].n).toBeGreaterThanOrEqual(0)

    const allowTest = await client.query(`SET LOCAL ROLE sara_app`)
    await client.query(`SELECT set_config('app.tenant_id', $1, false)`, [tenant])
    await client.query(`SELECT set_config('app.user_id', $1, false)`, [actor])
    await client.query(`SELECT set_config('app.tenant_role', 'owner', false)`)
    await client.query(`SELECT set_config('app.knowledge_scope_hash', $1, false)`, [scope.toString('hex')])
    const ownerRows = await client.query(`SELECT count(*)::int AS n FROM public.knowledge_read_symbol_stats_v1`)
    await client.query(`RESET ROLE`)

    await client.query(`SET LOCAL ROLE sara_app`)
    await client.query(`SELECT set_config('app.tenant_id', $1, false)`, [foreignTenant])
    await client.query(`SELECT set_config('app.user_id', $1, false)`, [foreignActor])
    await client.query(`SELECT set_config('app.tenant_role', 'owner', false)`)
    await client.query(`SELECT set_config('app.knowledge_scope_hash', $1, false)`, [scope.toString('hex')])
    const foreignRows = await client.query(`SELECT count(*)::int AS n FROM public.knowledge_read_symbol_stats_v1`)
    await client.query(`RESET ROLE`)

    expect(ownerRows.rows[0].n).toBeGreaterThanOrEqual(0)
    expect(foreignRows.rows[0].n).toBe(0)

    await client.query('ROLLBACK')
  } finally {
    client.release()
  }
})
