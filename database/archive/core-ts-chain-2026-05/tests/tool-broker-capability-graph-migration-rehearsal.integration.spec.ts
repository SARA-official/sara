import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260710_tool_broker_capability_graph_v1'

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
  snapshotA: randomUUID(),
  snapshotB: randomUUID(),
  nodeA: randomUUID(),
  nodeB: randomUUID(),
  runA: randomUUID(),
  runtimeUser: randomUUID(),
}

const hash = (digit: string) => digit.repeat(64)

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

describe('Tool Broker capability graph migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
    await client.query(migrationSql)
    await client.query(
      `INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)`,
      [
        ids.tenantA,
        `Capability graph rehearsal A ${ids.tenantA.slice(0, 8)}`,
        ids.tenantB,
        `Capability graph rehearsal B ${ids.tenantB.slice(0, 8)}`,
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

  it('persists an append-only same-tenant graph and pins the Broker run to it', async () => {
    await setTenant(ids.tenantA)
    await client.query(
      `
        INSERT INTO public.tool_broker_capability_graph_snapshot (
          id, tenant_id, schema_version, source_fingerprint, graph_hash, manifest_hash,
          snapshot_json, model_manifest_json, input_versions_json
        ) VALUES (
          $1::uuid, $2::uuid, 'sara.toolbroker.capability-graph.v1', $3, $4, $5,
          '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
        )
      `,
      [ids.snapshotA, ids.tenantA, hash('1'), hash('2'), hash('3')]
    )
    await client.query(
      `
        INSERT INTO public.tool_broker_capability_graph_node (
          id, tenant_id, snapshot_id, node_key, node_type, safe_attributes_json
        ) VALUES
          ($1::uuid, $2::uuid, $3::uuid, 'tool:tool_broker_read', 'tool', '{}'::jsonb),
          ($4::uuid, $2::uuid, $3::uuid, 'provider:test', 'provider', '{}'::jsonb)
      `,
      [ids.nodeA, ids.tenantA, ids.snapshotA, ids.nodeB]
    )
    await client.query(
      `
        INSERT INTO public.tool_broker_capability_graph_edge (
          tenant_id, snapshot_id, from_node_id, to_node_id, edge_type, safe_attributes_json
        ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'adapter_handles_provider', '{}'::jsonb)
      `,
      [ids.tenantA, ids.snapshotA, ids.nodeA, ids.nodeB]
    )
    await client.query(
      `
        INSERT INTO public.tool_broker_capability_graph_head (tenant_id, snapshot_id, source_fingerprint)
        VALUES ($1::uuid, $2::uuid, $3)
      `,
      [ids.tenantA, ids.snapshotA, hash('1')]
    )
    await client.query(
      `
        INSERT INTO public.tool_broker_run (
          id, tenant_id, idempotency_key, surface, capability_id, capability_version,
          normalized_schema_version, capability_graph_snapshot_id, execution_snapshot_json,
          retries_json, fallbacks_json, intent_json, plan_json, coverage_json,
          policy_decision_json, metrics_json
        ) VALUES (
          $1::uuid, $2::uuid, 'capability-graph-rehearsal', 'api', 'fixture.capability', 'v1',
          'sara.toolbroker.normalized.v1', $3::uuid, '{}'::jsonb, '[]'::jsonb, '[]'::jsonb,
          '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
        )
      `,
      [ids.runA, ids.tenantA, ids.snapshotA]
    )

    const linked = await client.query<{
      snapshot_id: string
      node_count: number
      run_count: number
    }>(
      `
        SELECT
          head.snapshot_id,
          (SELECT count(*)::int FROM public.tool_broker_capability_graph_node WHERE snapshot_id = head.snapshot_id) AS node_count,
          (SELECT count(*)::int FROM public.tool_broker_run WHERE capability_graph_snapshot_id = head.snapshot_id) AS run_count
        FROM public.tool_broker_capability_graph_head AS head
        WHERE head.tenant_id = $1::uuid
      `,
      [ids.tenantA]
    )
    expect(linked.rows).toEqual([{ snapshot_id: ids.snapshotA, node_count: 2, run_count: 1 }])

    await expectSqlError(
      'immutable_snapshot_update',
      `UPDATE public.tool_broker_capability_graph_snapshot SET graph_hash = $2 WHERE id = $1::uuid`,
      [ids.snapshotA, hash('4')],
      '42501'
    )
    await expectSqlError(
      'immutable_snapshot_delete',
      `DELETE FROM public.tool_broker_capability_graph_snapshot WHERE id = $1::uuid`,
      [ids.snapshotA],
      '42501'
    )
  })

  it('rejects cross-tenant graph references while allowing the same-tenant head to advance', async () => {
    await client.query('RESET ROLE')
    await client.query(
      `
        INSERT INTO public.tool_broker_capability_graph_snapshot (
          id, tenant_id, schema_version, source_fingerprint, graph_hash, manifest_hash,
          snapshot_json, model_manifest_json, input_versions_json
        ) VALUES (
          $1::uuid, $2::uuid, 'sara.toolbroker.capability-graph.v1', $3, $4, $5,
          '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
        )
      `,
      [ids.snapshotB, ids.tenantB, hash('5'), hash('6'), hash('7')]
    )
    await setTenant(ids.tenantA)
    await expectSqlError(
      'cross_tenant_head',
      `
        UPDATE public.tool_broker_capability_graph_head
        SET snapshot_id = $2::uuid, source_fingerprint = $3
        WHERE tenant_id = $1::uuid
      `,
      [ids.tenantA, ids.snapshotB, hash('5')],
      '23503'
    )
    await expectSqlError(
      'cross_tenant_snapshot_insert',
      `
        INSERT INTO public.tool_broker_capability_graph_snapshot (
          tenant_id, schema_version, source_fingerprint, graph_hash, manifest_hash,
          snapshot_json, model_manifest_json, input_versions_json
        ) VALUES (
          $1::uuid, 'sara.toolbroker.capability-graph.v1', $2, $3, $4,
          '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
        )
      `,
      [ids.tenantB, hash('8'), hash('9'), hash('a')],
      '42501'
    )
  })
})
