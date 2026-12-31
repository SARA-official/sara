import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260710_tool_broker_eval_foundation_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

const tables = [
  'tool_broker_eval_fixture',
  'tool_broker_eval_run',
  'tool_broker_eval_case_result',
  'tool_broker_shadow_diff',
  'tool_broker_capability_scorecard',
  'tool_broker_capability_rollout_decision',
] as const

const ids = {
  tenantA: randomUUID(),
  tenantB: randomUUID(),
  brokerA: randomUUID(),
  brokerB: randomUUID(),
  fixtureA: randomUUID(),
  fixtureB: randomUUID(),
  evalRunA: randomUUID(),
  evalRunB: randomUUID(),
  caseA: randomUUID(),
  caseB: randomUUID(),
  diffA: randomUUID(),
  diffB: randomUUID(),
  scorecardA: randomUUID(),
  scorecardB: randomUUID(),
  decisionA: randomUUID(),
  decisionB: randomUUID(),
  runtimeFixtureA: randomUUID(),
  runtimeUser: randomUUID(),
}

const hashes = {
  fixture: '1'.repeat(64),
  pack: '2'.repeat(64),
  result: '3'.repeat(64),
  baseline: '4'.repeat(64),
  candidate: '5'.repeat(64),
  diff: '6'.repeat(64),
  scorecard: '7'.repeat(64),
  decision: '8'.repeat(64),
}

let client: pg.PoolClient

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

async function setSaraTenant(tenantId: string): Promise<void> {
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

async function seedTenantArtifacts(input: {
  tenantId: string
  suffix: 'a' | 'b'
  brokerId: string
  fixtureId: string
  evalRunId: string
  caseId: string
  diffId: string
  scorecardId: string
  decisionId: string
}): Promise<void> {
  await client.query(
    `
      INSERT INTO tool_broker_run (
        id, tenant_id, idempotency_key, surface, capability_id, capability_version,
        normalized_schema_version, intent_json, plan_json, coverage_json,
        policy_decision_json, metrics_json
      ) VALUES (
        $1::uuid, $2::uuid, $3, 'api', 'fixture.capability', 'v1',
        'sara.toolbroker.normalized.v1', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
        '{}'::jsonb, '{}'::jsonb
      )
    `,
    [input.brokerId, input.tenantId, `eval-rehearsal-broker-${input.suffix}`]
  )

  await client.query(
    `
      INSERT INTO tool_broker_eval_fixture (
        id, tenant_id, fixture_key, fixture_version, fixture_hash, pack_key,
        pack_version, pack_hash, scenario_class, capability_id, capability_version,
        fixture_schema_version, lock_schema_version, source_ref, redaction_state,
        retention_class, metadata_json
      ) VALUES (
        $1::uuid, $2::uuid, $3, 'v1', $4, 'baseline-pack', 'v1', $5,
        'connector_semantics', 'fixture.capability', 'v1',
        'sara.toolbroker.baseline-replay-pack.v1',
        'sara.toolbroker.baseline-replay-lock.v1', $6, 'synthetic',
        'audit_required', '{}'::jsonb
      )
    `,
    [
      input.fixtureId,
      input.tenantId,
      `fixture-${input.suffix}`,
      hashes.fixture,
      hashes.pack,
      `fixture:baseline:${input.suffix}`,
    ]
  )

  await client.query(
    `
      INSERT INTO tool_broker_eval_run (
        id, tenant_id, fixture_id, broker_run_id, idempotency_key, eval_name,
        mode, capability_id, capability_version, status, verdict,
        version_bundle_json, result_json, metrics_json, thresholds_json
      ) VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'baseline replay',
        'replay', 'fixture.capability', 'v1', 'completed', 'passed',
        '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
      )
    `,
    [
      input.evalRunId,
      input.tenantId,
      input.fixtureId,
      input.brokerId,
      `eval-rehearsal-run-${input.suffix}`,
    ]
  )

  await client.query(
    `
      INSERT INTO tool_broker_eval_case_result (
        id, tenant_id, eval_run_id, fixture_id, case_key, case_version,
        artifact_schema_version, result_hash, verdict, artifact_json,
        metrics_json, failures_json
      ) VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'v1',
        'sara.toolbroker.eval-artifact.v1', $6, 'passed',
        '{}'::jsonb, '{}'::jsonb, '[]'::jsonb
      )
    `,
    [
      input.caseId,
      input.tenantId,
      input.evalRunId,
      input.fixtureId,
      `case-${input.suffix}`,
      hashes.result,
    ]
  )

  await client.query(
    `
      INSERT INTO tool_broker_shadow_diff (
        id, tenant_id, eval_run_id, case_result_id, baseline_hash,
        candidate_hash, diff_hash, baseline_summary_json,
        candidate_summary_json, diff_json, verdict
      ) VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7,
        '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'equivalent'
      )
    `,
    [
      input.diffId,
      input.tenantId,
      input.evalRunId,
      input.caseId,
      hashes.baseline,
      hashes.candidate,
      hashes.diff,
    ]
  )

  await client.query(
    `
      INSERT INTO tool_broker_capability_scorecard (
        id, tenant_id, capability_id, capability_version, eval_run_id,
        idempotency_key, scorecard_schema_version, scorecard_hash, status,
        sample_size, critical_regression_count, metrics_json, gates_json, failures_json
      ) VALUES (
        $1::uuid, $2::uuid, 'fixture.capability', 'v1', $3::uuid, $4,
        'sara.toolbroker.scorecard.v1', $5, 'passed', 1, 0,
        '{}'::jsonb, '[]'::jsonb, '[]'::jsonb
      )
    `,
    [
      input.scorecardId,
      input.tenantId,
      input.evalRunId,
      `eval-rehearsal-scorecard-${input.suffix}`,
      hashes.scorecard,
    ]
  )

  await client.query(
    `
      INSERT INTO tool_broker_capability_rollout_decision (
        id, tenant_id, capability_id, capability_version, idempotency_key,
        from_stage, to_stage, decision, scorecard_id, reason, evidence_json,
        decision_hash
      ) VALUES (
        $1::uuid, $2::uuid, 'fixture.capability', 'v1', $3,
        'disabled', 'shadow', 'applied', $4::uuid,
        'Transactional rehearsal decision', '{}'::jsonb, $5
      )
    `,
    [
      input.decisionId,
      input.tenantId,
      `eval-rehearsal-decision-${input.suffix}`,
      input.scorecardId,
      hashes.decision,
    ]
  )
}

describe('Tool Broker eval foundation migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
    await client.query(migrationSql)

    await client.query(`INSERT INTO tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)`, [
      ids.tenantA,
      `Tool Broker eval rehearsal ${ids.tenantA}`,
      ids.tenantB,
      `Tool Broker eval rehearsal ${ids.tenantB}`,
    ])

    await seedTenantArtifacts({
      tenantId: ids.tenantA,
      suffix: 'a',
      brokerId: ids.brokerA,
      fixtureId: ids.fixtureA,
      evalRunId: ids.evalRunA,
      caseId: ids.caseA,
      diffId: ids.diffA,
      scorecardId: ids.scorecardA,
      decisionId: ids.decisionA,
    })
    await seedTenantArtifacts({
      tenantId: ids.tenantB,
      suffix: 'b',
      brokerId: ids.brokerB,
      fixtureId: ids.fixtureB,
      evalRunId: ids.evalRunB,
      caseId: ids.caseB,
      diffId: ids.diffB,
      scorecardId: ids.scorecardB,
      decisionId: ids.decisionB,
    })
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('RESET ROLE')
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('applies twice and leaves one forced-RLS table and one named constraint each', async () => {
    const relations = await client.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(
      `
        SELECT relname, relrowsecurity, relforcerowsecurity
        FROM pg_class
        WHERE relname = ANY($1::text[])
        ORDER BY relname
      `,
      [tables]
    )
    expect(relations.rows).toEqual(
      [...tables].sort().map((relname) => ({
        relname,
        relrowsecurity: true,
        relforcerowsecurity: true,
      }))
    )

    const constraints = await client.query<{ conname: string; count: number }>(`
      SELECT conname, count(*)::int AS count
      FROM pg_constraint
      WHERE conname IN (
        'tool_broker_progress_run_tenant_fkey',
        'workplanner_run_parent_broker_tenant_fkey',
        'tool_broker_eval_run_fixture_tenant_fkey',
        'tool_broker_eval_case_result_run_tenant_fkey',
        'tool_broker_shadow_diff_case_tenant_fkey',
        'tool_broker_capability_rollout_scorecard_tenant_fkey'
      )
      GROUP BY conname
      ORDER BY conname
    `)
    expect(constraints.rows).toHaveLength(6)
    expect(constraints.rows.every((row) => row.count === 1)).toBe(true)
  })

  it('revokes anon/authenticated access and allows only same-tenant sara_app rows', async () => {
    const exposed = await client.query<{ role_name: string; table_name: string; any_dml: boolean }>(
      `
        WITH roles(role_name) AS (
          SELECT unnest(ARRAY['anon', 'authenticated']::text[])
        ), target_tables(table_name) AS (
          SELECT unnest($1::text[])
        )
        SELECT role_name, table_name,
          has_table_privilege(role_name, format('public.%I', table_name), 'SELECT')
          OR has_table_privilege(role_name, format('public.%I', table_name), 'INSERT')
          OR has_table_privilege(role_name, format('public.%I', table_name), 'UPDATE')
          OR has_table_privilege(role_name, format('public.%I', table_name), 'DELETE') AS any_dml
        FROM roles CROSS JOIN target_tables
        ORDER BY role_name, table_name
      `,
      [tables]
    )
    expect(exposed.rows).toHaveLength(tables.length * 2)
    expect(exposed.rows.every((row) => row.any_dml === false)).toBe(true)

    await setSaraTenant(ids.tenantA)
    for (const table of tables) {
      const own = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ${table} WHERE tenant_id = $1::uuid`,
        [ids.tenantA]
      )
      const other = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ${table} WHERE tenant_id = $1::uuid`,
        [ids.tenantB]
      )
      expect(own.rows[0].count).toBe(1)
      expect(other.rows[0].count).toBe(0)
    }

    await client.query(
      `
        INSERT INTO tool_broker_eval_fixture (
          id, tenant_id, fixture_key, fixture_version, fixture_hash, pack_key,
          pack_version, pack_hash, scenario_class, capability_id, capability_version,
          fixture_schema_version, lock_schema_version, source_ref
        ) VALUES (
          $1::uuid, $2::uuid, 'runtime-fixture', 'v1', $3, 'baseline-pack',
          'v1', $4, 'runtime_access', 'fixture.capability', 'v1',
          'sara.toolbroker.baseline-replay-pack.v1',
          'sara.toolbroker.baseline-replay-lock.v1', 'fixture:runtime'
        )
      `,
      [ids.runtimeFixtureA, ids.tenantA, hashes.fixture, hashes.pack]
    )
    await client.query(
      `UPDATE tool_broker_eval_fixture
       SET invalidated_at = NOW(), invalidation_reason = 'source version replaced'
       WHERE id = $1::uuid`,
      [ids.runtimeFixtureA]
    )
    await client.query(`DELETE FROM tool_broker_eval_fixture WHERE id = $1::uuid`, [
      ids.runtimeFixtureA,
    ])

    await expectSqlError(
      'cross_tenant_rls',
      `
        INSERT INTO tool_broker_eval_fixture (
          tenant_id, fixture_key, fixture_version, fixture_hash, pack_key,
          pack_version, pack_hash, scenario_class, capability_id, capability_version,
          fixture_schema_version, lock_schema_version, source_ref
        ) VALUES (
          $1::uuid, 'cross-tenant', 'v1', $2, 'baseline-pack', 'v1', $3,
          'runtime_access', 'fixture.capability', 'v1',
          'sara.toolbroker.baseline-replay-pack.v1',
          'sara.toolbroker.baseline-replay-lock.v1', 'fixture:cross-tenant'
        )
      `,
      [ids.tenantB, hashes.fixture, hashes.pack],
      '42501'
    )
    await client.query('RESET ROLE')
  })

  it('rejects cross-tenant Broker, WorkPlanner, fixture, and case parents', async () => {
    await expectSqlError(
      'cross_tenant_progress',
      `
        INSERT INTO tool_broker_progress_event (
          tenant_id, broker_run_id, category, event_type, status,
          safe_detail_json, coverage_json
        ) VALUES (
          $1::uuid, $2::uuid, 'semantic_progress', 'eval.cross_tenant', 'running',
          '{}'::jsonb, '{}'::jsonb
        )
      `,
      [ids.tenantA, ids.brokerB],
      '23503'
    )
    await expectSqlError(
      'cross_tenant_workplanner',
      `
        INSERT INTO workplanner_run (
          tenant_id, parent_broker_run_id, idempotency_key, capability_id,
          capability_version, plan_version, plan_json, coverage_json, metrics_json
        ) VALUES (
          $1::uuid, $2::uuid, 'cross-tenant-workplanner', 'fixture.capability',
          'v1', 'sara.workplanner.plan.v1', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
        )
      `,
      [ids.tenantA, ids.brokerB],
      '23503'
    )
    await expectSqlError(
      'cross_tenant_eval_broker',
      `
        INSERT INTO tool_broker_eval_run (
          tenant_id, fixture_id, broker_run_id, idempotency_key, eval_name,
          mode, capability_id, capability_version
        ) VALUES (
          $1::uuid, $2::uuid, $3::uuid, 'cross-tenant-eval-broker',
          'cross tenant', 'replay', 'fixture.capability', 'v1'
        )
      `,
      [ids.tenantA, ids.fixtureA, ids.brokerB],
      '23503'
    )
    await expectSqlError(
      'cross_tenant_eval_fixture',
      `
        INSERT INTO tool_broker_eval_run (
          tenant_id, fixture_id, broker_run_id, idempotency_key, eval_name,
          mode, capability_id, capability_version
        ) VALUES (
          $1::uuid, $2::uuid, $3::uuid, 'cross-tenant-eval-fixture',
          'cross tenant', 'replay', 'fixture.capability', 'v1'
        )
      `,
      [ids.tenantA, ids.fixtureB, ids.brokerA],
      '23503'
    )
    await expectSqlError(
      'cross_tenant_case_fixture',
      `
        INSERT INTO tool_broker_eval_case_result (
          tenant_id, eval_run_id, fixture_id, case_key, case_version,
          artifact_schema_version, result_hash, verdict
        ) VALUES (
          $1::uuid, $2::uuid, $3::uuid, 'cross-tenant-case', 'v1',
          'sara.toolbroker.eval-artifact.v1', $4, 'failed'
        )
      `,
      [ids.tenantA, ids.evalRunA, ids.fixtureB, hashes.result],
      '23503'
    )
  })

  it('keeps scorecards immutable and rollout decisions append-only for sara_app', async () => {
    const privileges = await client.query<{
      table_name: string
      can_select: boolean
      can_insert: boolean
      can_update: boolean
      can_delete: boolean
    }>(
      `
        WITH target_tables(table_name) AS (
          SELECT unnest(ARRAY[
            'tool_broker_capability_scorecard',
            'tool_broker_capability_rollout_decision'
          ]::text[])
        )
        SELECT table_name,
          has_table_privilege('sara_app', format('public.%I', table_name), 'SELECT') AS can_select,
          has_table_privilege('sara_app', format('public.%I', table_name), 'INSERT') AS can_insert,
          has_table_privilege('sara_app', format('public.%I', table_name), 'UPDATE') AS can_update,
          has_table_privilege('sara_app', format('public.%I', table_name), 'DELETE') AS can_delete
        FROM target_tables
        ORDER BY table_name
      `
    )
    expect(privileges.rows).toEqual([
      {
        table_name: 'tool_broker_capability_rollout_decision',
        can_select: true,
        can_insert: true,
        can_update: false,
        can_delete: false,
      },
      {
        table_name: 'tool_broker_capability_scorecard',
        can_select: true,
        can_insert: true,
        can_update: false,
        can_delete: false,
      },
    ])

    await setSaraTenant(ids.tenantA)
    await expectSqlError(
      'immutable_scorecard_update',
      `UPDATE tool_broker_capability_scorecard SET status = 'failed' WHERE id = $1::uuid`,
      [ids.scorecardA],
      '42501'
    )
    await expectSqlError(
      'immutable_scorecard_delete',
      `DELETE FROM tool_broker_capability_scorecard WHERE id = $1::uuid`,
      [ids.scorecardA],
      '42501'
    )
    await expectSqlError(
      'append_only_decision_update',
      `UPDATE tool_broker_capability_rollout_decision SET reason = 'changed' WHERE id = $1::uuid`,
      [ids.decisionA],
      '42501'
    )
    await expectSqlError(
      'append_only_decision_delete',
      `DELETE FROM tool_broker_capability_rollout_decision WHERE id = $1::uuid`,
      [ids.decisionA],
      '42501'
    )
    await client.query('RESET ROLE')
  })

  it('rejects duplicate fixture, run, case, scorecard, and decision identities', async () => {
    await expectSqlError(
      'duplicate_fixture',
      `
        INSERT INTO tool_broker_eval_fixture (
          tenant_id, fixture_key, fixture_version, fixture_hash, pack_key,
          pack_version, pack_hash, scenario_class, capability_id, capability_version,
          fixture_schema_version, lock_schema_version, source_ref
        ) VALUES (
          $1::uuid, 'fixture-a', 'v1', $2, 'baseline-pack', 'v1', $3,
          'duplicate', 'fixture.capability', 'v1',
          'sara.toolbroker.baseline-replay-pack.v1',
          'sara.toolbroker.baseline-replay-lock.v1', 'fixture:duplicate'
        )
      `,
      [ids.tenantA, hashes.fixture, hashes.pack],
      '23505'
    )
    await expectSqlError(
      'duplicate_eval_run',
      `
        INSERT INTO tool_broker_eval_run (
          tenant_id, fixture_id, broker_run_id, idempotency_key, eval_name,
          mode, capability_id, capability_version
        ) VALUES (
          $1::uuid, $2::uuid, $3::uuid, 'eval-rehearsal-run-a',
          'duplicate', 'replay', 'fixture.capability', 'v1'
        )
      `,
      [ids.tenantA, ids.fixtureA, ids.brokerA],
      '23505'
    )
    await expectSqlError(
      'duplicate_case_result',
      `
        INSERT INTO tool_broker_eval_case_result (
          tenant_id, eval_run_id, fixture_id, case_key, case_version,
          artifact_schema_version, result_hash, verdict
        ) VALUES (
          $1::uuid, $2::uuid, $3::uuid, 'case-a', 'v1',
          'sara.toolbroker.eval-artifact.v1', $4, 'passed'
        )
      `,
      [ids.tenantA, ids.evalRunA, ids.fixtureA, hashes.result],
      '23505'
    )
    await expectSqlError(
      'duplicate_scorecard',
      `
        INSERT INTO tool_broker_capability_scorecard (
          tenant_id, capability_id, capability_version, eval_run_id,
          idempotency_key, scorecard_schema_version, scorecard_hash, status
        ) VALUES (
          $1::uuid, 'fixture.capability', 'v1', $2::uuid,
          'eval-rehearsal-scorecard-a', 'sara.toolbroker.scorecard.v1', $3, 'passed'
        )
      `,
      [ids.tenantA, ids.evalRunA, hashes.scorecard],
      '23505'
    )
    await expectSqlError(
      'duplicate_decision',
      `
        INSERT INTO tool_broker_capability_rollout_decision (
          tenant_id, capability_id, capability_version, idempotency_key,
          to_stage, decision, reason, decision_hash
        ) VALUES (
          $1::uuid, 'fixture.capability', 'v1', 'eval-rehearsal-decision-a',
          'shadow', 'rejected', 'duplicate', $2
        )
      `,
      [ids.tenantA, hashes.decision],
      '23505'
    )
  })
})
