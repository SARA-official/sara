import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260710_tool_broker_sessions_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

const ids = {
  tenantA: randomUUID(),
  tenantB: randomUUID(),
  sessionA: randomUUID(),
  brokerRunA: randomUUID(),
  runtimeUser: randomUUID(),
}

let client: pg.PoolClient

async function expectSqlError(
  savepoint: string,
  statement: string,
  parameters: unknown[],
  code: string
): Promise<void> {
  await client.query(`SAVEPOINT ${savepoint}`)
  await expect(client.query(statement, parameters)).rejects.toMatchObject({ code })
  await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`)
}

async function setTenant(tenantId: string): Promise<void> {
  await client.query('SET ROLE sara_app')
  await client.query(
    `
      SELECT
        set_config('app.tenant_id', $1, false),
        set_config('app.user_id', $2, false),
        set_config('app.tenant_role', 'admin', false),
        set_config('app.is_platform_admin', 'false', false)
    `,
    [tenantId, ids.runtimeUser]
  )
}

describe('Tool Broker session migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
    await client.query(migrationSql)
    await client.query(
      `INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)`,
      [
        ids.tenantA,
        `Tool Broker session rehearsal A ${ids.tenantA.slice(0, 8)}`,
        ids.tenantB,
        `Tool Broker session rehearsal B ${ids.tenantB.slice(0, 8)}`,
      ]
    )
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('RESET ROLE')
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('creates a tenant-scoped session and links an in-flight Broker run before execution completes', async () => {
    await setTenant(ids.tenantA)
    await client.query(
      `
        INSERT INTO public.tool_broker_session (
          id, tenant_id, status, goal, expires_at
        ) VALUES ($1::uuid, $2::uuid, 'active', 'Read latest invoices', NOW() + INTERVAL '1 hour')
      `,
      [ids.sessionA, ids.tenantA]
    )
    await client.query(
      `
        INSERT INTO public.tool_broker_run (
          id, tenant_id, tool_broker_session_id, idempotency_key, surface,
          capability_id, capability_version, normalized_schema_version,
          execution_snapshot_json, retries_json, fallbacks_json, intent_json,
          plan_json, coverage_json, policy_decision_json, metrics_json
        ) VALUES (
          $1::uuid, $2::uuid, $3::uuid, 'session-rehearsal-run', 'chat',
          'fixture.invoice', 'v1', 'sara.toolbroker.normalized.v1',
          '{}'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb,
          '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
        )
      `,
      [ids.brokerRunA, ids.tenantA, ids.sessionA]
    )
    await client.query(
      `
        UPDATE public.tool_broker_session
        SET last_broker_run_id = $2::uuid
        WHERE tenant_id = $1::uuid AND id = $3::uuid
      `,
      [ids.tenantA, ids.brokerRunA, ids.sessionA]
    )
    await client.query(
      `
        INSERT INTO public.tool_broker_session_event (
          tenant_id, session_id, broker_run_id, event_type, safe_payload_json
        ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'broker.run.started', '{}'::jsonb)
      `,
      [ids.tenantA, ids.sessionA, ids.brokerRunA]
    )

    const persisted = await client.query<{
      session_id: string
      run_id: string
      event_count: number
    }>(
      `
        SELECT
          session.id AS session_id,
          session.last_broker_run_id AS run_id,
          (SELECT count(*)::int FROM public.tool_broker_session_event WHERE session_id = session.id) AS event_count
        FROM public.tool_broker_session AS session
        WHERE session.tenant_id = $1::uuid AND session.id = $2::uuid
      `,
      [ids.tenantA, ids.sessionA]
    )
    expect(persisted.rows).toEqual([
      { session_id: ids.sessionA, run_id: ids.brokerRunA, event_count: 1 },
    ])

    await client.query(
      `DELETE FROM public.tool_broker_session WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      [ids.tenantA, ids.sessionA]
    )
    const detached = await client.query<{
      tenant_id: string
      tool_broker_session_id: string | null
    }>(
      `
        SELECT tenant_id, tool_broker_session_id
        FROM public.tool_broker_run
        WHERE id = $1::uuid
      `,
      [ids.brokerRunA]
    )
    expect(detached.rows).toEqual([{ tenant_id: ids.tenantA, tool_broker_session_id: null }])
  })

  it('enforces forced RLS and blocks cross-tenant session access for the restricted role', async () => {
    const tables = await client.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      sara_app_dml: boolean
    }>(`
      SELECT
        c.relname,
        c.relrowsecurity,
        c.relforcerowsecurity,
        has_table_privilege('sara_app', 'public.' || c.relname, 'SELECT,INSERT,UPDATE,DELETE') AS sara_app_dml
      FROM pg_class AS c
      WHERE c.oid IN ('public.tool_broker_session'::regclass, 'public.tool_broker_session_event'::regclass)
      ORDER BY c.relname
    `)
    expect(tables.rows).toEqual([
      {
        relname: 'tool_broker_session',
        relrowsecurity: true,
        relforcerowsecurity: true,
        sara_app_dml: true,
      },
      {
        relname: 'tool_broker_session_event',
        relrowsecurity: true,
        relforcerowsecurity: true,
        sara_app_dml: true,
      },
    ])

    await expectSqlError(
      'cross_tenant_session_insert',
      `
        INSERT INTO public.tool_broker_session (
          tenant_id, status, goal, expires_at
        ) VALUES ($1::uuid, 'active', 'Cross-tenant attempt', NOW() + INTERVAL '1 hour')
      `,
      [ids.tenantB],
      '42501'
    )
  })
})
