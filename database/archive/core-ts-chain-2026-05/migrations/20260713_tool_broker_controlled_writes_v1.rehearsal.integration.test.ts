import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from './20260713_tool_broker_controlled_writes_v1'

const rehearsalDatabaseUrl = process.env.SARA_M14_REHEARSAL_DATABASE_URL
const describeRehearsal = rehearsalDatabaseUrl ? describe : describe.skip

const ids = {
  tenantA: randomUUID(),
  tenantB: randomUUID(),
  hatA: randomUUID(),
  hatB: randomUUID(),
  connectionA: randomUUID(),
  connectionB: randomUUID(),
  snapshotA: randomUUID(),
  actionLogA: randomUUID(),
  actionLogB: randomUUID(),
  proposalA: randomUUID(),
  commandA: randomUUID(),
  actor: randomUUID(),
}

const hash = (character: string): string => character.repeat(64)

let pool: pg.Pool | null = null
let client: pg.PoolClient | null = null

async function expectForeignKeyViolation(
  savepoint: string,
  statement: string,
  parameters: unknown[]
): Promise<void> {
  await client!.query(`SAVEPOINT ${savepoint}`)
  let failure: unknown = null
  try {
    await client!.query(statement, parameters)
  } catch (error) {
    failure = error
  } finally {
    await client!.query(`ROLLBACK TO SAVEPOINT ${savepoint}`)
  }
  expect(failure).toMatchObject({ code: '23503' })
}

const proposalInsertSql = `
  INSERT INTO public.tool_broker_write_proposal (
    id, tenant_id, created_by_type, created_by_id, origin_json, origin_hash,
    capability_id, capability_version,
    capability_graph_snapshot_id, capability_graph_hash, provider_key, connection_id,
    resource_key, action_key, risk_class, confirmation_policy_json, policy_hash,
    status, idempotency_key, proposal_hash, parameters_hash, preconditions_hash,
    preview_hash, mechanics_hash, parameters_json, preconditions_json, preview_json,
    mechanics_json, expires_at, confirmed_by_type, confirmed_by_id, confirmed_at,
    created_at, updated_at
  ) VALUES (
    $1::uuid, $2::uuid, 'agent', $3::uuid,
    jsonb_build_object(
      'source', 'chat', 'requested_by_user_id', $3::text, 'active_hat_id', $3::text,
      'agent_session_id', null, 'agent_session_run_id', null, 'thread_id', null,
      'user_message_id', null, 'broker_run_id', null, 'tool_session_id', null,
      'trace_id', null, 'intent_text', 'Fixture controlled write.',
      'selected_refs', jsonb_build_array(), 'evidence_refs', jsonb_build_array()
    ),
    $14, 'fixture.write', '1.0.0',
    $4::uuid, $5, 'fixture-provider', $6::uuid, 'objects', 'object.update', 'external',
    jsonb_build_object(
      'version', 'sara.toolbroker.write-policy.v1',
      'gate', 'proposal_required',
      'explicit_human_confirmation_required', true,
      'reason', 'Fixture confirmation required.',
      'hash', $7::text
    ),
    $7::text, 'confirmed', $8, $9, $10, $11, $12, $13,
    '{}'::jsonb, '{}'::jsonb,
    '{"summary":"Fixture preview","changes":[],"warnings":[],"affected_refs":[]}'::jsonb,
    '{}'::jsonb, NOW() + INTERVAL '5 minutes', 'human', $3::uuid, NOW(), NOW(), NOW()
  )
`

describeRehearsal('Tool Broker controlled-write tenant-boundary rehearsal', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: rehearsalDatabaseUrl!, max: 1 })
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout = '5s'")
    await client.query(migrationSql)
    await client.query(migrationSql)
    await client.query(
      `INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)`,
      [
        ids.tenantA,
        `M14 tenant A ${ids.tenantA.slice(0, 8)}`,
        ids.tenantB,
        `M14 tenant B ${ids.tenantB.slice(0, 8)}`,
      ]
    )
    await client.query(
      `INSERT INTO public.hats (id, tenant_id, name) VALUES ($1::uuid, $2::uuid, 'M14 A'), ($3::uuid, $4::uuid, 'M14 B')`,
      [ids.hatA, ids.tenantA, ids.hatB, ids.tenantB]
    )
    await client.query(
      `
        INSERT INTO public.uconnector_connection (
          id, tenant_id, display_name, base_url, auth_mode, auth_header_name, status
        ) VALUES
          ($1::uuid, $2::uuid, 'M14 A', 'https://a.example.test', 'api_key_header', 'x-api-key', 'draft'),
          ($3::uuid, $4::uuid, 'M14 B', 'https://b.example.test', 'api_key_header', 'x-api-key', 'draft')
      `,
      [ids.connectionA, ids.tenantA, ids.connectionB, ids.tenantB]
    )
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
        INSERT INTO public.action_log (
          id, tenant_id, hat_id, trace_id, source, actor_type, actor_id,
          idempotency_key, intent_json, status, approval_state, created_at, updated_at
        ) VALUES
          ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'ui', 'user', $5::uuid,
            $6, '{}'::jsonb, 'queued', 'approved', NOW(), NOW()),
          ($7::uuid, $8::uuid, $9::uuid, $10::uuid, 'ui', 'user', $5::uuid,
            $11, '{}'::jsonb, 'queued', 'approved', NOW(), NOW())
      `,
      [
        ids.actionLogA,
        ids.tenantA,
        ids.hatA,
        randomUUID(),
        ids.actor,
        `m14-a-${randomUUID()}`,
        ids.actionLogB,
        ids.tenantB,
        ids.hatB,
        randomUUID(),
        `m14-b-${randomUUID()}`,
      ]
    )
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool?.end()
  }, 30_000)

  it('rejects a proposal that points at another tenant connection', async () => {
    await expectForeignKeyViolation('cross_tenant_connection', proposalInsertSql, [
      randomUUID(),
      ids.tenantA,
      ids.actor,
      ids.snapshotA,
      hash('2'),
      ids.connectionB,
      hash('4'),
      `cross-connection-${randomUUID()}`,
      hash('5'),
      hash('6'),
      hash('7'),
      hash('8'),
      hash('9'),
      hash('0'),
    ])
  })

  it('rejects foreign-tenant action logs and hats while accepting a fully coupled chain', async () => {
    await client!.query(proposalInsertSql, [
      ids.proposalA,
      ids.tenantA,
      ids.actor,
      ids.snapshotA,
      hash('2'),
      ids.connectionA,
      hash('4'),
      `proposal-a-${randomUUID()}`,
      hash('5'),
      hash('6'),
      hash('7'),
      hash('8'),
      hash('9'),
      hash('0'),
    ])

    const commandSql = `
      INSERT INTO public.tool_broker_write_command (
        id, tenant_id, proposal_id, status, idempotency_key, command_hash,
        action_log_id, trace_id, provider_request_started_at
      ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'executing', $4, $5, $6::uuid, $7::uuid, NOW())
    `
    await expectForeignKeyViolation('cross_tenant_command_action', commandSql, [
      randomUUID(),
      ids.tenantA,
      ids.proposalA,
      `cross-action-${randomUUID()}`,
      hash('a'),
      ids.actionLogB,
      randomUUID(),
    ])
    await client!.query(commandSql, [
      ids.commandA,
      ids.tenantA,
      ids.proposalA,
      `command-a-${randomUUID()}`,
      hash('a'),
      ids.actionLogA,
      randomUUID(),
    ])

    const auditSql = `
      INSERT INTO public.tool_broker_write_audit (
        tenant_id, proposal_id, command_id, action_log_id, trace_id, status,
        execution_actor_type, execution_actor_id, hat_id, provider_key, resource_key,
        action_key, proposal_hash, command_hash, started_at
      ) VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'executing',
        'human', $6::uuid, $7::uuid, 'fixture-provider', 'objects', 'object.update',
        $8, $9, NOW()
      )
    `
    await expectForeignKeyViolation('cross_tenant_audit_action', auditSql, [
      ids.tenantA,
      ids.proposalA,
      ids.commandA,
      ids.actionLogB,
      randomUUID(),
      ids.actor,
      ids.hatA,
      hash('5'),
      hash('a'),
    ])
    await expectForeignKeyViolation('cross_tenant_audit_hat', auditSql, [
      ids.tenantA,
      ids.proposalA,
      ids.commandA,
      ids.actionLogA,
      randomUUID(),
      ids.actor,
      ids.hatB,
      hash('5'),
      hash('a'),
    ])
    await client!.query(auditSql, [
      ids.tenantA,
      ids.proposalA,
      ids.commandA,
      ids.actionLogA,
      randomUUID(),
      ids.actor,
      ids.hatA,
      hash('5'),
      hash('a'),
    ])

    const linked = await client!.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM public.tool_broker_write_audit WHERE tenant_id = $1::uuid`,
      [ids.tenantA]
    )
    expect(linked.rows).toEqual([{ count: 1 }])
  })
})
