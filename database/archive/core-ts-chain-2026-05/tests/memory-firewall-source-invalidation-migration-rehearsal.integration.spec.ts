import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260710_memory_firewall_source_invalidation_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient

describe('M11 source invalidation trigger migration rehearsal', () => {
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

  it('creates an enabled security-definer trigger without public function execution', async () => {
    const trigger = await client.query<{
      trigger_name: string
      enabled: string
      security_definer: boolean
      public_execute: boolean
    }>(`
      SELECT
        trigger.tgname AS trigger_name,
        trigger.tgenabled AS enabled,
        procedure.prosecdef AS security_definer,
        EXISTS (
          SELECT 1
          FROM aclexplode(COALESCE(procedure.proacl, acldefault('f', procedure.proowner))) AS acl
          WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
        ) AS public_execute
      FROM pg_trigger AS trigger
      JOIN pg_proc AS procedure ON procedure.oid = trigger.tgfoid
      WHERE trigger.tgrelid = 'public.object_ref'::regclass
        AND trigger.tgname = 'object_ref_memory_firewall_invalidation'
        AND NOT trigger.tgisinternal
    `)

    expect(trigger.rows).toEqual([
      {
        trigger_name: 'object_ref_memory_firewall_invalidation',
        enabled: 'O',
        security_definer: true,
        public_execute: false,
      },
    ])
  })
})
