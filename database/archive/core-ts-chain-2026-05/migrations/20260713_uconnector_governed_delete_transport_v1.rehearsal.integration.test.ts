import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { migrationSql } from './20260713_uconnector_governed_delete_transport_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient

describe('governed uConnector DELETE transport migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
  })

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  })

  it('rehearses idempotently and preserves forced RLS', async () => {
    await client.query(migrationSql)
    await client.query(migrationSql)

    const constraints = await client.query<{
      conname: string
      definition: string
      convalidated: boolean
    }>(`
      SELECT conname, pg_get_constraintdef(oid) AS definition, convalidated
      FROM pg_constraint
      WHERE conrelid IN (
        'public.uconnector_operation_binding'::regclass,
        'public.uconnector_write_request'::regclass
      )
      AND conname IN (
        'uconnector_operation_binding_role_check',
        'uconnector_operation_binding_method_check',
        'uconnector_operation_binding_role_method_check',
        'uconnector_write_request_role_check',
        'uconnector_write_request_delete_target_check'
      )
      ORDER BY conname
    `)
    expect(constraints.rows).toHaveLength(5)
    expect(constraints.rows.map((row) => row.definition).join('\n')).toContain("'DELETE'")
    expect(constraints.rows.map((row) => row.definition).join('\n')).toContain("'delete'")
    expect(
      constraints.rows.find(
        (row) => row.conname === 'uconnector_operation_binding_role_method_check'
      )?.convalidated
    ).toBe(false)

    const rls = await client.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(`
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE oid IN (
        'public.uconnector_operation_binding'::regclass,
        'public.uconnector_write_request'::regclass
      )
      ORDER BY relname
    `)
    expect(rls.rows).toEqual([
      {
        relname: 'uconnector_operation_binding',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
      {
        relname: 'uconnector_write_request',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ])
  })
})
