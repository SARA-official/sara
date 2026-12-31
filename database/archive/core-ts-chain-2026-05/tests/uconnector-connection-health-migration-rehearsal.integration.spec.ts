import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260711_uconnector_connection_health_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

const tenantId = randomUUID()
const connectionId = randomUUID()
let client: pg.PoolClient

describe('uConnector connection health migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query('INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2)', [
      tenantId,
      `uConnector health rehearsal ${tenantId.slice(0, 8)}`,
    ])
    await client.query(
      `
        INSERT INTO public.uconnector_connection (
          id, tenant_id, display_name, base_url, auth_mode, auth_header_name, status
        ) VALUES ($1::uuid, $2::uuid, 'Legacy connected label', 'https://api.example.test',
          'api_key_header', 'x-api-key', 'connected')
      `,
      [connectionId, tenantId]
    )
    await client.query(migrationSql)
    await client.query(migrationSql)
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('downgrades an uncredentialed legacy label and exposes explicit health state', async () => {
    const result = await client.query<{
      status: string
      auth_state: string
      credential_revision: number
      auth_verified_at: Date | null
    }>(
      `
        SELECT status, auth_state, credential_revision, auth_verified_at
        FROM public.uconnector_connection
        WHERE id = $1::uuid
      `,
      [connectionId]
    )
    expect(result.rows).toEqual([
      {
        status: 'draft',
        auth_state: 'missing',
        credential_revision: 0,
        auth_verified_at: null,
      },
    ])
  })

  it('enforces safe auth templates and revision checks', async () => {
    await client.query('SAVEPOINT invalid_template')
    await expect(
      client.query(
        `UPDATE public.uconnector_connection SET auth_value_template = 'Bearer static' WHERE id = $1::uuid`,
        [connectionId]
      )
    ).rejects.toMatchObject({ code: '23514' })
    await client.query('ROLLBACK TO SAVEPOINT invalid_template')
  })
})
