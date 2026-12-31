import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { migrationSql, rollbackSql } from '../migrations/20260713_atomic_unit_memory_promotion_v1'

const rehearsalDatabaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const rehearsal = rehearsalDatabaseUrl ? describe : describe.skip

describe('AU4 memory promotion migration contract', () => {
  it('declares exact compatibility, candidate, materialization, unit, and rollout lineage', () => {
    expect(migrationSql).toContain('atomic_unit_memory_promotion_prepared_fkey')
    expect(migrationSql).toContain('atomic_unit_memory_promotion_legacy_fkey')
    expect(migrationSql).toContain('atomic_unit_memory_promotion_candidate_fkey')
    expect(migrationSql).toContain('atomic_unit_memory_promotion_materialization_fkey')
    expect(migrationSql).toContain('atomic_unit_memory_promotion_unit_fkey')
    expect(migrationSql).toContain('atomic_unit_memory_promotion_read_rollout_fkey')
    expect(migrationSql).toContain('FORCE ROW LEVEL SECURITY')
    expect(migrationSql).toContain("state = 'rolled_back'")
    expect(rollbackSql).toContain('DROP TABLE IF EXISTS public.atomic_unit_memory_promotion_link')
  })
})

rehearsal('AU4 memory promotion additive migration rehearsal', () => {
  let pool: pg.Pool
  let client: pg.PoolClient

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: rehearsalDatabaseUrl, max: 1 })
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
  })

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    if (pool) await pool.end()
  })

  it('applies the guarded tenant-scoped table and rehearses rollback in one transaction', async () => {
    const relation = await client.query<{
      row_security: boolean
      force_row_security: boolean
    }>(`
      SELECT relrowsecurity AS row_security, relforcerowsecurity AS force_row_security
      FROM pg_class
      WHERE oid = 'public.atomic_unit_memory_promotion_link'::regclass
    `)
    expect(relation.rows[0]).toEqual({ row_security: true, force_row_security: true })

    const constraints = await client.query<{ name: string }>(`
      SELECT conname AS name
      FROM pg_constraint
      WHERE conrelid = 'public.atomic_unit_memory_promotion_link'::regclass
    `)
    const names = new Set(constraints.rows.map((row) => row.name))
    for (const name of [
      'atomic_unit_memory_promotion_prepared_fkey',
      'atomic_unit_memory_promotion_legacy_fkey',
      'atomic_unit_memory_promotion_candidate_fkey',
      'atomic_unit_memory_promotion_materialization_fkey',
      'atomic_unit_memory_promotion_unit_fkey',
      'atomic_unit_memory_promotion_materialization_rollout_fkey',
      'atomic_unit_memory_promotion_read_rollout_fkey',
    ]) {
      expect(names.has(name)).toBe(true)
    }

    const trigger = await client.query<{ present: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'public.atomic_unit_memory_promotion_link'::regclass
          AND tgname = 'atomic_unit_memory_promotion_guard'
          AND NOT tgisinternal
      ) AS present
    `)
    expect(trigger.rows[0]?.present).toBe(true)

    await client.query('SAVEPOINT before_rollback')
    await client.query(rollbackSql)
    const removed = await client.query<{ present: boolean }>(`
      SELECT to_regclass('public.atomic_unit_memory_promotion_link') IS NOT NULL AS present
    `)
    expect(removed.rows[0]?.present).toBe(false)
    await client.query('ROLLBACK TO SAVEPOINT before_rollback')
  })
})
