import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260711_email_retrieval_sparse_candidate_page_v2'

const tenantId = 'c830922a-2cb2-41da-ab54-719f8d09bc07'
const userId = 'f6b2fc1a-f0a9-4954-9406-77fc9dc9d7c4'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient

describe('paged sparse email candidate migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('RESET ROLE')
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('supports bounded pages and denies cross-tenant execution', async () => {
    const metadata = await client.query<{
      prosecdef: boolean
      proconfig: string[] | null
      sara_app_execute: boolean
    }>(`
      SELECT
        p.prosecdef,
        p.proconfig,
        has_function_privilege('sara_app', p.oid, 'EXECUTE') AS sara_app_execute
      FROM pg_proc p
      WHERE p.oid = 'public.sara_email_sparse_candidate_page_lookup(uuid,text[],text,uuid[],timestamptz,timestamptz,boolean,integer,integer)'::regprocedure
    `)
    expect(metadata.rows[0]).toMatchObject({ prosecdef: true, sara_app_execute: true })
    expect(metadata.rows[0]?.proconfig).toEqual(
      expect.arrayContaining(['search_path=public, pg_temp'])
    )

    await client.query('SET ROLE sara_app')
    await client.query(
      `
      SELECT
        set_config('app.tenant_id', $1, false),
        set_config('app.user_id', $2, false),
        set_config('app.tenant_role', 'admin', false),
        set_config('app.is_platform_admin', 'false', false)
    `,
      [tenantId, userId]
    )

    const first = await client.query<{ message_id: string; sparse_score: number }>(
      `
      SELECT *
      FROM public.sara_email_sparse_candidate_page_lookup(
        $1::uuid,
        ARRAY['Heinz Schnorr']::text[],
        'all',
        NULL::uuid[],
        NULL::timestamptz,
        NULL::timestamptz,
        false,
        0,
        2
      )
    `,
      [tenantId]
    )
    const second = await client.query<{ message_id: string; sparse_score: number }>(
      `
      SELECT *
      FROM public.sara_email_sparse_candidate_page_lookup(
        $1::uuid,
        ARRAY['Heinz Schnorr']::text[],
        'all',
        NULL::uuid[],
        NULL::timestamptz,
        NULL::timestamptz,
        false,
        2,
        2
      )
    `,
      [tenantId]
    )
    expect(first.rows.length).toBeLessThanOrEqual(2)
    expect(second.rows.length).toBeLessThanOrEqual(2)
    const firstIds = new Set(first.rows.map((row) => row.message_id))
    expect(second.rows.every((row) => !firstIds.has(row.message_id))).toBe(true)

    await client.query('SAVEPOINT cross_tenant_guard')
    await expect(
      client.query(`
        SELECT *
        FROM public.sara_email_sparse_candidate_page_lookup(
          '11111111-1111-1111-1111-111111111111'::uuid,
          ARRAY['Heinz Schnorr']::text[],
          'all',
          NULL::uuid[],
          NULL::timestamptz,
          NULL::timestamptz,
          false,
          0,
          1
        )
      `)
    ).rejects.toMatchObject({ code: '42501' })
    await client.query('ROLLBACK TO SAVEPOINT cross_tenant_guard')
  })
})
