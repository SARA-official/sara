import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import { jsonbArray } from './chatJson'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

const db = new Kysely<Record<string, never>>({
  dialect: new PostgresDialect({ pool }),
})

describe('chat JSON PostgreSQL binding', () => {
  afterAll(async () => {
    await db.destroy()
  })

  it('round-trips non-empty object arrays through a jsonb parameter', async () => {
    const sources = [
      {
        title: 'Connection: Moco',
        kind: 'uconnector_connection',
        tool: 'uconnector_connection_action',
        description: 'connected, with "quotes" and Österreich',
      },
      {
        title: 'Moco: Invoices',
        evidence_ids: ['ev_1', 'ev_2'],
      },
    ]

    const row = await db.selectNoFrom(jsonbArray(sources).as('payload')).executeTakeFirstOrThrow()

    expect(row.payload).toEqual(sources)
    expect(Array.isArray(row.payload)).toBe(true)
  })
})
