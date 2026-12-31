import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260710_memory_firewall_v1'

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

describe('M11 Memory Firewall migration rehearsal', () => {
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

  it('creates forced-RLS lifecycle owners and rejects cross-tenant access', async () => {
    const expected = [
      'memory_firewall_job',
      'object_identity_rejection',
      'prepared_candidate_review_event',
      'prepared_memory_candidate',
      'prepared_object_relation_candidate',
    ]
    const tables = await client.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
       WHERE relname = ANY($1::text[]) ORDER BY relname`,
      [expected]
    )
    expect(tables.rows).toEqual(
      expected.map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true }))
    )

    const eventId = randomUUID()
    await client.query(
      `INSERT INTO prepared_candidate_review_event
       (id, tenant_id, candidate_kind, candidate_id, action, decision_json)
       VALUES ($1::uuid, $2::uuid, 'memory', $3::uuid, 'proposed', '{}'::jsonb)`,
      [eventId, tenantId, randomUUID()]
    )

    await client.query('SET ROLE sara_app')
    await client.query(
      `SELECT set_config('app.tenant_id', $1, false), set_config('app.user_id', $2, false),
              set_config('app.tenant_role', 'admin', false),
              set_config('app.is_platform_admin', 'false', false)`,
      [randomUUID(), userId]
    )
    const hidden = await client.query(
      `SELECT id FROM prepared_candidate_review_event WHERE id = $1::uuid`,
      [eventId]
    )
    expect(hidden.rowCount).toBe(0)

    await client.query('SAVEPOINT cross_tenant_insert')
    await expect(
      client.query(
        `INSERT INTO prepared_candidate_review_event
         (tenant_id, candidate_kind, candidate_id, action, decision_json)
         VALUES ($1::uuid, 'memory', $2::uuid, 'proposed', '{}'::jsonb)`,
        [tenantId, randomUUID()]
      )
    ).rejects.toMatchObject({ code: '42501' })
    await client.query('ROLLBACK TO SAVEPOINT cross_tenant_insert')
  })
})
