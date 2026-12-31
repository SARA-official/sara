import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  migrationSql,
  rollbackSql,
} from '../migrations/20260713_atomic_unit_derivation_address_hash_v1'

const rehearsalDatabaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const rehearsal = rehearsalDatabaseUrl ? describe : describe.skip

rehearsal('Atomic Unit derivation address-hash compatibility migration', () => {
  let pool: pg.Pool
  let client: pg.PoolClient

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: rehearsalDatabaseUrl, max: 1 })
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
    await client.query(migrationSql)
  })

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    if (pool) await pool.end()
  })

  it('applies an idempotent non-null canonical lineage hash and exact constraints', async () => {
    const column = await client.query<{
      nullable: string
      data_type: string
    }>(`
      SELECT is_nullable AS nullable, data_type
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'atomic_unit_derivation_source'
        AND column_name = 'canonical_address_hash'
    `)
    expect(column.rows).toEqual([{ nullable: 'NO', data_type: 'bytea' }])

    const definitions = await client.query<{ name: string; definition: string }>(`
      SELECT conname AS name, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = 'public.atomic_unit_derivation_source'::regclass
        AND conname IN (
          'atomic_unit_derivation_hash_check',
          'atomic_unit_derivation_identity_unique',
          'atomic_unit_derivation_operation_unique'
        )
      ORDER BY conname
    `)
    expect(definitions.rows).toHaveLength(3)
    expect(definitions.rows.every((row) => row.definition.includes('canonical_address_hash'))).toBe(
      true
    )
  })

  it('rehearses the explicit rollback contract inside the disposable transaction', async () => {
    await client.query('SAVEPOINT before_address_rollback')
    await client.query(rollbackSql)
    const removed = await client.query<{ present: boolean }>(`
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'atomic_unit_derivation_source'
          AND column_name = 'canonical_address_hash'
      ) AS present
    `)
    expect(removed.rows[0]?.present).toBe(false)
    await client.query('ROLLBACK TO SAVEPOINT before_address_rollback')
  })
})
