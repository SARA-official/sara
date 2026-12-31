import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { migrationSql } from './20260721_versioned_credential_encryption_bridge'

const databaseUrl = process.env.SARA_CREDENTIAL_REHEARSAL_DATABASE_URL || null
const rehearsal = databaseUrl ? describe.sequential : describe.skip
const safeDatabaseName = /(?:^|[_-])(test|tests|ci|rehearsal|scratch)(?:$|[_-])/iu

function assertSafeDatabaseUrl(value: string): void {
  const parsed = new URL(value)
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))
  if (!safeDatabaseName.test(databaseName)) {
    throw new Error(
      `Refusing credential-encryption migration rehearsal database "${databaseName}"; use an isolated test/ci/rehearsal/scratch database.`
    )
  }
}

let pool: pg.Pool | null = null
let client: pg.PoolClient | null = null

rehearsal('versioned credential-encryption bridge migration rehearsal', () => {
  beforeAll(async () => {
    assertSafeDatabaseUrl(databaseUrl!)
    pool = new pg.Pool({ connectionString: databaseUrl!, max: 1 })
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
    await client.query(migrationSql)
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool?.end()
  }, 30_000)

  it('installs nullable API-key versions without rewriting legacy rows', async () => {
    const columns = await client!.query<{ table_name: string; is_nullable: string }>(`
      SELECT table_name, is_nullable
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('user_api_keys', 'tenant_api_keys')
         AND column_name = 'key_version'
       ORDER BY table_name
    `)

    expect(columns.rows).toEqual([
      { table_name: 'tenant_api_keys', is_nullable: 'YES' },
      { table_name: 'user_api_keys', is_nullable: 'YES' },
    ])
  })

  it('installs value-free ledgers with forced RLS and no runtime delete grant', async () => {
    const tables = await client!.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      sara_app_delete: boolean
    }>(`
      SELECT
        c.relname,
        c.relrowsecurity,
        c.relforcerowsecurity,
        has_table_privilege('sara_app', c.oid, 'DELETE') AS sara_app_delete
      FROM pg_class c
      WHERE c.oid IN (
        'public.credential_reencryption_run'::regclass,
        'public.credential_reencryption_quarantine'::regclass
      )
      ORDER BY c.relname
    `)

    expect(tables.rows).toEqual([
      {
        relname: 'credential_reencryption_quarantine',
        relrowsecurity: true,
        relforcerowsecurity: true,
        sara_app_delete: false,
      },
      {
        relname: 'credential_reencryption_run',
        relrowsecurity: true,
        relforcerowsecurity: true,
        sara_app_delete: false,
      },
    ])
  })

  it('fails closed for a non-platform runtime context and permits platform evidence', async () => {
    await client!.query('SAVEPOINT non_platform_insert')
    await client!.query('SET LOCAL ROLE sara_app')
    await client!.query("SELECT set_config('app.is_platform_admin', 'false', true)")
    await expect(
      client!.query(`
        INSERT INTO public.credential_reencryption_run (
          domain,
          store_key,
          source_key_version,
          target_key_version,
          change_ref
        ) VALUES ('api_key', 'user_api_keys.key', 'api-v1', 'api-v2', 'rehearsal-denied')
      `)
    ).rejects.toMatchObject({ code: '42501' })
    await client!.query('ROLLBACK TO SAVEPOINT non_platform_insert')

    await client!.query('SET LOCAL ROLE sara_app')
    await client!.query("SELECT set_config('app.is_platform_admin', 'true', true)")
    const inserted = await client!.query<{ id: string }>(`
      INSERT INTO public.credential_reencryption_run (
        domain,
        store_key,
        source_key_version,
        target_key_version,
        change_ref
      ) VALUES ('api_key', 'user_api_keys.key', 'api-v1', 'api-v2', 'rehearsal-platform')
      RETURNING id
    `)
    expect(inserted.rowCount).toBe(1)
    await client!.query('RESET ROLE')
  })
})
