import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260710_workplanner_foundation_v1'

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

describe('WorkPlanner foundation migration rehearsal', () => {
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

  it('grants the restricted app role tenant-scoped run, node, and event access', async () => {
    const tables = await client.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(`
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE relname IN ('workplanner_run', 'workplanner_node', 'workplanner_event')
      ORDER BY relname
    `)
    expect(tables.rows).toEqual([
      { relname: 'workplanner_event', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'workplanner_node', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'workplanner_run', relrowsecurity: true, relforcerowsecurity: true },
    ])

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
    const run = await client.query<{ id: string }>(
      `
        INSERT INTO workplanner_run (
          tenant_id, requested_by, idempotency_key, capability_id, capability_version, plan_version,
          budget_profile, plan_json, coverage_json, metrics_json
        ) VALUES (
          $1::uuid, $2::uuid, 'workplanner-rehearsal', 'test.capability', 'v1', 'sara.workplanner.plan.v1',
          'balanced', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
        )
        RETURNING id
      `,
      [tenantId, userId]
    )
    const node = await client.query<{ id: string }>(
      `
        INSERT INTO workplanner_node (
          tenant_id, run_id, node_key, node_type, depends_on_json, input_json, metrics_json
        ) VALUES (
          $1::uuid, $2::uuid, 'retrieval', 'email_retrieval', '[]'::jsonb, '{}'::jsonb, '{}'::jsonb
        )
        RETURNING id
      `,
      [tenantId, run.rows[0].id]
    )
    await client.query(
      `
        INSERT INTO workplanner_event (
          tenant_id, run_id, node_id, category, event_type, status, safe_detail_json, coverage_json
        ) VALUES (
          $1::uuid, $2::uuid, $3::uuid, 'semantic_progress', 'rehearsal.started', 'queued', '{}'::jsonb, '{}'::jsonb
        )
      `,
      [tenantId, run.rows[0].id, node.rows[0].id]
    )
    const readable = await client.query(
      `SELECT count(*)::int AS count FROM workplanner_run WHERE id = $1`,
      [run.rows[0].id]
    )
    expect(readable.rows[0].count).toBe(1)

    await client.query('SAVEPOINT cross_tenant_guard')
    await expect(
      client.query(`
        INSERT INTO workplanner_run (
          tenant_id, idempotency_key, capability_id, capability_version, plan_version,
          budget_profile, plan_json, coverage_json, metrics_json
        ) VALUES (
          '11111111-1111-1111-1111-111111111111'::uuid, 'cross-tenant', 'test.capability', 'v1',
          'sara.workplanner.plan.v1', 'balanced', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
        )
      `)
    ).rejects.toMatchObject({ code: '42501' })
    await client.query('ROLLBACK TO SAVEPOINT cross_tenant_guard')
  })
})
