import pg from 'pg'
import { randomUUID } from 'crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260712_preparation_lane_registry_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient
const tenantA = randomUUID()
const tenantB = randomUUID()
const userId = randomUUID()
const objectA = randomUUID()
const objectB = randomUUID()
const requirementA = randomUUID()
const requirementB = randomUUID()
const hash = 'a'.repeat(64)

describe('Preparation lane registry migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
    await client.query(migrationSql)
    await client.query(`INSERT INTO public.tenant (id, name) VALUES ($1, 'm4-a'), ($2, 'm4-b')`, [
      tenantA,
      tenantB,
    ])
    await client.query(
      `INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_hash)
       VALUES ($1, $2, 'contact', $3, $5), ($4, $6, 'contact', $7, $5)`,
      [objectA, tenantA, randomUUID(), objectB, hash, tenantB, randomUUID()]
    )
    await client.query(
      `INSERT INTO public.prepared_object_requirement (
         id, tenant_id, object_ref_id, profile_key, requirement_key,
         lane_id, lane_variant, lane_version, registry_version, registry_hash,
         source_hash, dependency_fingerprint, policy_fingerprint,
         config_fingerprint, model_fingerprint, input_fingerprint, generation_number
       ) VALUES
         ($1, $2, $3, 'base', 'metadata', 'prepared.object_enrich', 'a',
          'prepared.object_enrich@1.0.0', 'preparation-lanes.v1', $7,
          $7, $7, $7, $7, $7, $7, 1),
         ($4, $5, $6, 'base', 'metadata', 'prepared.object_enrich', 'b',
          'prepared.object_enrich@1.0.0', 'preparation-lanes.v1', $7,
          $7, $7, $7, $7, $7, $7, 1)`,
      [requirementA, tenantA, objectA, requirementB, tenantB, objectB, hash]
    )
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('is repeatable and installs the requirement projection with forced RLS', async () => {
    const table = await client.query<{
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      sara_app_dml: boolean
    }>(`
      SELECT
        c.relrowsecurity,
        c.relforcerowsecurity,
        has_table_privilege(
          'sara_app',
          'public.prepared_object_requirement',
          'SELECT,INSERT,UPDATE,DELETE'
        ) AS sara_app_dml
      FROM pg_class c
      WHERE c.oid = 'public.prepared_object_requirement'::regclass
    `)
    const columns = await client.query<{ column_name: string }>(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'prepared_job'
        AND column_name IN (
          'lane_registry_version',
          'lane_definition_version',
          'requirement_id'
        )
      ORDER BY column_name
    `)

    expect(table.rows).toEqual([
      { relrowsecurity: true, relforcerowsecurity: true, sara_app_dml: true },
    ])
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'lane_definition_version',
      'lane_registry_version',
      'requirement_id',
    ])
  })

  it('uses tenant-fenced foreign keys in both directions', async () => {
    const constraints = await client.query<{ conname: string; definition: string }>(`
      SELECT con.conname, pg_get_constraintdef(con.oid) AS definition
      FROM pg_constraint con
      WHERE con.conname IN (
        'prepared_job_requirement_fkey',
        'prepared_object_requirement_object_fkey'
      )
      ORDER BY con.conname
    `)

    expect(constraints.rows).toHaveLength(2)
    expect(constraints.rows[0].definition).toContain('FOREIGN KEY (tenant_id, requirement_id)')
    expect(constraints.rows[1].definition).toContain('FOREIGN KEY (tenant_id, object_ref_id)')
  })

  it('limits the restricted application role to the active tenant', async () => {
    await client.query('SET ROLE sara_app')
    await client.query(
      `SELECT
         set_config('app.tenant_id', $1, false),
         set_config('app.user_id', $2, false),
         set_config('app.tenant_role', 'admin', false),
         set_config('app.is_platform_admin', 'false', false)`,
      [tenantA, userId]
    )
    const visible = await client.query<{ id: string }>(
      `SELECT id::text
       FROM public.prepared_object_requirement
       WHERE id IN ($1, $2)
       ORDER BY id`,
      [requirementA, requirementB]
    )
    await client.query('RESET ROLE')

    expect(visible.rows).toEqual([{ id: requirementA }])
  })
})
