import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260712_tool_broker_historical_replay_v1'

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
  runA: randomUUID(),
  runA2: randomUUID(),
  runB: randomUUID(),
  user: randomUUID(),
}
const hashes = Array.from({ length: 8 }, (_, index) => String(index + 1).repeat(64))
let client: pg.PoolClient

async function setTenant(tenantId: string): Promise<void> {
  await client.query('RESET ROLE')
  await client.query('SET ROLE sara_app')
  await client.query(
    `SELECT
       set_config('app.tenant_id', $1, false),
       set_config('app.user_id', $2, false),
       set_config('app.tenant_role', 'admin', false),
       set_config('app.is_platform_admin', 'false', false)`,
    [tenantId, ids.user]
  )
}

async function expectSqlError(
  savepoint: string,
  sql: string,
  parameters: unknown[],
  code: string
): Promise<void> {
  await client.query(`SAVEPOINT ${savepoint}`)
  await expect(client.query(sql, parameters)).rejects.toMatchObject({ code })
  await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`)
}

const insertArtifactSql = `
  INSERT INTO public.tool_broker_run_replay_artifact (
    tenant_id, broker_run_id, capability_graph_snapshot_id, schema_version,
    adapter_manifest_hash, execution_contract_hash, replay_input_schema_version,
    replay_input_json, replay_input_hash, normalization_output_hash,
    expected_artifact_schema_version, expected_artifact_json, expected_artifact_hash,
    persisted_result_hash, version_bundle_json, version_bundle_hash,
    redaction_state, replay_mode
  ) VALUES (
    $1::uuid, $2::uuid, $3::uuid, 'sara.toolbroker.historical-replay-artifact.v1',
    $4, $5, 'sara.toolbroker.adapter-replay-input.v1',
    $6::jsonb, $7, $8,
    'semantic.preview.v1', $9::jsonb, $10,
    $11, $12::jsonb, $13,
    'adapter_allowlisted_projection', 'historical_contract_and_artifact_verification'
  )
`

function artifactParameters(input: {
  tenantId: string
  runId: string
  snapshotId: string
}): unknown[] {
  return [
    input.tenantId,
    input.runId,
    input.snapshotId,
    hashes[0],
    hashes[1],
    JSON.stringify({ schema: 'sara.toolbroker.adapter-replay-input.v1', records: [] }),
    hashes[2],
    hashes[3],
    JSON.stringify({ status: 'success', records: [] }),
    hashes[4],
    hashes[5],
    JSON.stringify({ schema: 'sara.toolbroker.historical-replay-version-bundle.v1' }),
    hashes[6],
  ]
}

beforeAll(async () => {
  client = await pool.connect()
  await client.query('BEGIN')
  await client.query(migrationSql)
  await client.query(migrationSql)
  await client.query(
    `INSERT INTO public.tenant (id, name) VALUES ($1::uuid, 'Replay A'), ($2::uuid, 'Replay B')`,
    [ids.tenantA, ids.tenantB]
  )
  for (const [tenantId, snapshotId, runId, suffix] of [
    [ids.tenantA, ids.snapshotA, ids.runA, 'a'],
    [ids.tenantB, ids.snapshotB, ids.runB, 'b'],
  ] as const) {
    await client.query(
      `INSERT INTO public.tool_broker_capability_graph_snapshot (
         id, tenant_id, schema_version, source_fingerprint, graph_hash, manifest_hash,
         snapshot_json, model_manifest_json, input_versions_json
       ) VALUES (
         $1::uuid, $2::uuid, 'sara.toolbroker.capability-graph.v1', $3, $4, $5,
         '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
       )`,
      [snapshotId, tenantId, suffix.repeat(64), hashes[6], hashes[7]]
    )
    await client.query(
      `INSERT INTO public.tool_broker_run (
         id, tenant_id, idempotency_key, surface, capability_id, capability_version,
         adapter_key, adapter_version, normalized_schema_version,
         capability_graph_snapshot_id, status, intent_json, plan_json, result_json,
         coverage_json, policy_decision_json, metrics_json, completed_at
       ) VALUES (
         $1::uuid, $2::uuid, $3, 'api', 'moco.invoice.semantic', '2.0.0',
         'moco.invoice.semantic', '2.0.0', 'semantic.preview.v1',
         $4::uuid, 'completed', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
         '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, NOW()
       )`,
      [runId, tenantId, `historical-replay-${suffix}`, snapshotId]
    )
  }
  await client.query(
    `INSERT INTO public.tool_broker_run (
       id, tenant_id, idempotency_key, surface, capability_id, capability_version,
       adapter_key, adapter_version, normalized_schema_version,
       capability_graph_snapshot_id, status, intent_json, plan_json, result_json,
       coverage_json, policy_decision_json, metrics_json, completed_at
     ) VALUES (
       $1::uuid, $2::uuid, 'historical-replay-a2', 'api',
       'moco.invoice.semantic', '2.0.0', 'moco.invoice.semantic', '2.0.0',
       'semantic.preview.v1', $3::uuid, 'completed', '{}'::jsonb, '{}'::jsonb,
       '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, NOW()
     )`,
    [ids.runA2, ids.tenantA, ids.snapshotA]
  )
})

afterAll(async () => {
  await client.query('RESET ROLE').catch(() => undefined)
  await client.query('ROLLBACK').catch(() => undefined)
  client.release()
  await pool.end()
})

describe('Tool Broker historical replay migration rehearsal', () => {
  it('is idempotent and lets the app role insert and read only its own immutable capsule', async () => {
    await setTenant(ids.tenantA)
    await client.query(
      insertArtifactSql,
      artifactParameters({ tenantId: ids.tenantA, runId: ids.runA, snapshotId: ids.snapshotA })
    )
    const own = await client.query(
      `SELECT broker_run_id FROM public.tool_broker_run_replay_artifact WHERE tenant_id = $1::uuid`,
      [ids.tenantA]
    )
    const hidden = await client.query(
      `SELECT broker_run_id FROM public.tool_broker_run_replay_artifact WHERE tenant_id = $1::uuid`,
      [ids.tenantB]
    )
    expect(own.rows).toEqual([{ broker_run_id: ids.runA }])
    expect(hidden.rows).toEqual([])
  })

  it('rejects duplicate, cross-tenant, mismatched-snapshot, update, and delete attempts', async () => {
    await setTenant(ids.tenantA)
    await expectSqlError(
      'duplicate_capsule',
      insertArtifactSql,
      artifactParameters({ tenantId: ids.tenantA, runId: ids.runA, snapshotId: ids.snapshotA }),
      '23505'
    )
    await expectSqlError(
      'cross_tenant_capsule',
      insertArtifactSql,
      artifactParameters({ tenantId: ids.tenantB, runId: ids.runB, snapshotId: ids.snapshotB }),
      '42501'
    )
    await expectSqlError(
      'mismatched_snapshot',
      insertArtifactSql,
      artifactParameters({ tenantId: ids.tenantA, runId: ids.runA2, snapshotId: ids.snapshotB }),
      '23503'
    )
    await expectSqlError(
      'update_capsule',
      `UPDATE public.tool_broker_run_replay_artifact SET redaction_state = 'changed' WHERE broker_run_id = $1::uuid`,
      [ids.runA],
      '42501'
    )
    await expectSqlError(
      'delete_capsule',
      `DELETE FROM public.tool_broker_run_replay_artifact WHERE broker_run_id = $1::uuid`,
      [ids.runA],
      '42501'
    )
  })
})
