import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { requireDraftMigrationTestDatabaseUrl } from '../../../../tests/heartbeat/test-fixtures'

const MIGRATION_PATH = resolve(
  __dirname,
  '../../../../../../../database/archive/schema-v1-folded-2026-10-05/migrations/V20260925003000__agent_subprocess_late_result_ledger.sql'
)

describe('AR10-DRAIN Schema V1 late-result ledger', () => {
  const client = new pg.Client({ connectionString: requireDraftMigrationTestDatabaseUrl() })

  beforeAll(async () => {
    await client.connect()
    const relation = await client.query<{ relation: string | null }>(
      "SELECT to_regclass('public.agent_subprocess_late_result')::text AS relation"
    )
    if (relation.rows[0]?.relation) return

    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL ROLE sara_migration_admin')
      await client.query(readFileSync(MIGRATION_PATH, 'utf8'))
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
  }, 60_000)

  afterAll(async () => {
    await client.end()
  })

  it('owns one append-only relation with forced tenant RLS and no write widening', async () => {
    const relation = await client.query<{
      owner: string
      rowSecurity: boolean
      forceRowSecurity: boolean
    }>(`
      SELECT pg_catalog.pg_get_userbyid(relation.relowner) AS owner,
             relation.relrowsecurity AS "rowSecurity",
             relation.relforcerowsecurity AS "forceRowSecurity"
      FROM pg_catalog.pg_class AS relation
      WHERE relation.oid = 'public.agent_subprocess_late_result'::regclass
    `)
    expect(relation.rows).toEqual([
      { owner: 'sara_migration_admin', rowSecurity: true, forceRowSecurity: true },
    ])

    const privileges = await client.query<{
      roleName: string
      canSelect: boolean
      canInsert: boolean
      canUpdate: boolean
      canDelete: boolean
    }>(`
      SELECT role_name AS "roleName",
             pg_catalog.has_table_privilege(role_name, 'public.agent_subprocess_late_result', 'SELECT') AS "canSelect",
             pg_catalog.has_table_privilege(role_name, 'public.agent_subprocess_late_result', 'INSERT') AS "canInsert",
             pg_catalog.has_table_privilege(role_name, 'public.agent_subprocess_late_result', 'UPDATE') AS "canUpdate",
             pg_catalog.has_table_privilege(role_name, 'public.agent_subprocess_late_result', 'DELETE') AS "canDelete"
      FROM (VALUES ('sara_app'), ('anon'), ('authenticated')) AS roles(role_name)
      ORDER BY role_name
    `)
    expect(privileges.rows).toEqual([
      {
        roleName: 'anon',
        canSelect: false,
        canInsert: false,
        canUpdate: false,
        canDelete: false,
      },
      {
        roleName: 'authenticated',
        canSelect: false,
        canInsert: false,
        canUpdate: false,
        canDelete: false,
      },
      {
        roleName: 'sara_app',
        canSelect: true,
        canInsert: true,
        canUpdate: false,
        canDelete: false,
      },
    ])

    const immutability = await client.query<{
      triggerName: string
      triggerEnabled: string
      functionOwner: string
      publicExecute: boolean
      appExecute: boolean
    }>(`
      SELECT trigger_record.tgname AS "triggerName",
             trigger_record.tgenabled AS "triggerEnabled",
             pg_catalog.pg_get_userbyid(routine.proowner) AS "functionOwner",
             EXISTS (
               SELECT 1
               FROM aclexplode(COALESCE(routine.proacl, acldefault('f', routine.proowner))) AS function_acl
               WHERE function_acl.grantee = 0
                 AND function_acl.privilege_type = 'EXECUTE'
             ) AS "publicExecute",
             pg_catalog.has_function_privilege(
               'sara_app',
               routine.oid,
               'EXECUTE'
             ) AS "appExecute"
      FROM pg_catalog.pg_trigger AS trigger_record
      JOIN pg_catalog.pg_proc AS routine ON routine.oid = trigger_record.tgfoid
      WHERE trigger_record.tgrelid = 'public.agent_subprocess_late_result'::regclass
        AND NOT trigger_record.tgisinternal
    `)
    expect(immutability.rows).toEqual([
      {
        triggerName: 'agent_subprocess_late_result_immutable_v1',
        triggerEnabled: 'O',
        functionOwner: 'sara_migration_admin',
        publicExecute: false,
        appExecute: false,
      },
    ])
  })

  it('binds every append to one tenant, dispatch, and immutable cancelled winner', async () => {
    const policies = await client.query<{
      policyName: string
      command: string
      roles: string
      usingExpression: string | null
      checkExpression: string | null
    }>(`
      SELECT policyname AS "policyName",
             cmd AS command,
             roles,
             qual AS "usingExpression",
             with_check AS "checkExpression"
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'agent_subprocess_late_result'
      ORDER BY policyname
    `)
    expect(policies.rows).toEqual([
      {
        policyName: 'agent_subprocess_late_result_tenant_insert_v1',
        command: 'INSERT',
        roles: '{sara_app}',
        usingExpression: null,
        checkExpression: '(tenant_id = app_current_tenant_id())',
      },
      {
        policyName: 'agent_subprocess_late_result_tenant_select_v1',
        command: 'SELECT',
        roles: '{sara_app}',
        usingExpression: '(tenant_id = app_current_tenant_id())',
        checkExpression: null,
      },
    ])

    const foreignKeys = await client.query<{ name: string; definition: string }>(`
      SELECT constraint_record.conname AS name,
             pg_catalog.pg_get_constraintdef(constraint_record.oid, TRUE) AS definition
      FROM pg_catalog.pg_constraint AS constraint_record
      WHERE constraint_record.conrelid = 'public.agent_subprocess_late_result'::regclass
        AND constraint_record.contype = 'f'
      ORDER BY constraint_record.conname
    `)
    expect(foreignKeys.rows).toEqual([
      expect.objectContaining({
        name: 'agent_subprocess_late_result_cancelled_winner_fk',
        definition: expect.stringContaining(
          'FOREIGN KEY (tenant_id, subprocess_id, cancelled_result_id, authoritative_terminal_status)'
        ),
      }),
      expect.objectContaining({
        name: 'agent_subprocess_late_result_dispatch_fk',
        definition: expect.stringContaining('FOREIGN KEY (tenant_id, dispatch_id)'),
      }),
    ])
  })

  it('rejects incomplete payloads and every mutation path after a valid tenant append', async () => {
    const fixture = await seedCancelledWinner(client)
    const lateResultId = randomUUID()

    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL ROLE sara_app')
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [fixture.tenantId])
      await insertLateResult(client, fixture, {
        lateResultId,
        lateResultJson: {
          id: lateResultId,
          tenant_id: fixture.tenantId,
          subprocess_id: fixture.subprocessId,
          terminal_status: 'completed',
          result_json: { answer_ref: 'object:answer:valid' },
          evidence_refs: [],
          artifact_refs: [],
          created_refs: [],
          unresolved: [],
          next_actions: [],
        },
        identitySha256: 'a'.repeat(64),
        contentSha256: 'b'.repeat(64),
        idempotencyKey: `late-result:v1:${'c'.repeat(64)}`,
      })
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }

    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL ROLE sara_app')
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [fixture.tenantId])
      await expect(
        insertLateResult(client, fixture, {
          lateResultId: randomUUID(),
          lateResultJson: {},
          identitySha256: 'd'.repeat(64),
          contentSha256: 'e'.repeat(64),
          idempotencyKey: `late-result:v1:${'f'.repeat(64)}`,
        })
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'agent_subprocess_late_result_json_ck',
      })
    } finally {
      await client.query('ROLLBACK')
    }

    await expectAppMutationRejected(client, fixture.tenantId, lateResultId, 'UPDATE')
    await expectAppMutationRejected(client, fixture.tenantId, lateResultId, 'DELETE')
    await expectOwnerMutationRejected(client, lateResultId, 'UPDATE')
    await expectOwnerMutationRejected(client, lateResultId, 'DELETE')
  })

  it('AR07-AC04: admits an append only while the tenant terminal winner is the cancellation', async () => {
    const completed = await seedCancelledWinner(client, 'completed')
    await expect(appendAsTenant(client, completed.tenantId, completed, '1')).rejects.toMatchObject({
      code: '23503',
      constraint: 'agent_subprocess_late_result_cancelled_winner_fk',
    })
    expect(await countVisibleAsTenant(client, completed.tenantId, completed.subprocessId)).toBe(0)

    const cancelled = await seedCancelledWinner(client)
    await appendAsTenant(client, cancelled.tenantId, cancelled, '2')
    expect(await countVisibleAsTenant(client, cancelled.tenantId, cancelled.subprocessId)).toBe(1)
  })

  it('isolates two synthetic tenants on append and read', async () => {
    const tenantA = await seedCancelledWinner(client)
    const tenantB = await seedCancelledWinner(client)
    await appendAsTenant(client, tenantA.tenantId, tenantA, '3')

    // Tenant B cannot write a row claiming tenant A, and cannot see tenant A's evidence.
    await expect(appendAsTenant(client, tenantB.tenantId, tenantA, '4')).rejects.toMatchObject({
      code: '42501',
    })
    expect(await countVisibleAsTenant(client, tenantB.tenantId, tenantA.subprocessId)).toBe(0)
    expect(await countVisibleAsTenant(client, tenantA.tenantId, tenantA.subprocessId)).toBe(1)

    // Tenant B cannot bind its own row to tenant A's cancelled winner either.
    await expect(
      appendAsTenant(client, tenantB.tenantId, { ...tenantA, tenantId: tenantB.tenantId }, '5')
    ).rejects.toMatchObject({ code: '23503' })
  })
})

function completedLateResultJson(fixture: CancelledWinnerFixture, lateResultId: string) {
  return {
    id: lateResultId,
    tenant_id: fixture.tenantId,
    subprocess_id: fixture.subprocessId,
    terminal_status: 'completed',
    result_json: { answer_ref: 'object:answer:valid' },
    evidence_refs: [],
    artifact_refs: [],
    created_refs: [],
    unresolved: [],
    next_actions: [],
  }
}

async function appendAsTenant(
  client: pg.Client,
  sessionTenantId: string,
  fixture: CancelledWinnerFixture,
  seed: string
): Promise<void> {
  const lateResultId = randomUUID()
  await client.query('BEGIN')
  try {
    await client.query('SET LOCAL ROLE sara_app')
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [sessionTenantId])
    await insertLateResult(client, fixture, {
      lateResultId,
      lateResultJson: completedLateResultJson(fixture, lateResultId),
      identitySha256: seed.repeat(64),
      contentSha256: seed.repeat(64),
      idempotencyKey: `late-result:v1:${seed.repeat(64)}`,
    })
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

async function countVisibleAsTenant(
  client: pg.Client,
  sessionTenantId: string,
  subprocessId: string
): Promise<number> {
  await client.query('BEGIN')
  try {
    await client.query('SET LOCAL ROLE sara_app')
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [sessionTenantId])
    const result = await client.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM public.agent_subprocess_late_result WHERE subprocess_id = $1',
      [subprocessId]
    )
    return result.rows[0]?.count ?? -1
  } finally {
    await client.query('ROLLBACK')
  }
}

type CancelledWinnerFixture = {
  tenantId: string
  subprocessId: string
  cancelledResultId: string
}

async function seedCancelledWinner(
  client: pg.Client,
  terminalStatus: 'cancelled' | 'completed' = 'cancelled'
): Promise<CancelledWinnerFixture> {
  const tenantId = randomUUID()
  const ownerId = randomUUID()
  const parentSessionId = randomUUID()
  const childSessionId = randomUUID()
  const parentRunId = randomUUID()
  const parentStepId = randomUUID()
  const subprocessId = randomUUID()
  const cancelledResultId = randomUUID()
  const now = new Date()

  await client.query('INSERT INTO public.tenant (id, name, created_at) VALUES ($1, $2, $3)', [
    tenantId,
    `ar10-${tenantId.slice(0, 8)}`,
    now,
  ])
  await client.query(
    `INSERT INTO public.agent (
       id, tenant_id, name, display_name, agent_key, role, capabilities, active_projects,
       status, created_by, created_at, updated_at
     ) VALUES ($1, $2, $3, $3, $4, 'project', '{}'::jsonb, '[]'::jsonb,
               'active', 'system', $5, $5)`,
    [ownerId, tenantId, 'AR10 Late Result Owner', `ar10-owner-${ownerId}`, now]
  )
  await client.query(
    `INSERT INTO public.agent_session (
       id, tenant_id, session_type, source_entity_type, source_entity_id, agent_id,
       agent_loop_version, status, awaiting_input, lock_status, session_version,
       cumulative_prompt_tokens, cumulative_completion_tokens, compaction_generation,
       consecutive_failures, created_at, updated_at
     ) VALUES
       ($1, $3, 'task', 'task', $4, $5, 'canonical_agent', 'active', FALSE, 'idle', 1,
        0, 0, 0, 0, $6, $6),
       ($2, $3, 'task', 'task', $7, $5, 'canonical_agent', 'active', FALSE, 'idle', 1,
        0, 0, 0, 0, $6, $6)`,
    [parentSessionId, childSessionId, tenantId, randomUUID(), ownerId, now, subprocessId]
  )
  await client.query(
    `INSERT INTO public.agent_session_run (
       id, session_id, tenant_id, run_type, execution_mode, agent_loop_version,
       cumulative_prompt_tokens, cumulative_completion_tokens, executed_action_count,
       started_at, created_at, updated_at
     ) VALUES ($1, $2, $3, 'task_execution', 'live', 'canonical_agent', 0, 0, 0, $4, $4, $4)`,
    [parentRunId, parentSessionId, tenantId, now]
  )
  await client.query(
    `INSERT INTO public.agent_session_step (
       id, session_id, run_id, tenant_id, step_index, tool_call_id, tool_key, handler_kind,
       input_json, normalized_input_json, result_json, result_status, latency_ms,
       token_usage_input, token_usage_output, action_log_id, error_json, created_at
     ) VALUES (
       $1, $2, $3, $4, 1, $5, 'helper_run_start', 'native', '{}'::jsonb, '{}'::jsonb,
       '{}'::jsonb, 'success', 0, NULL, NULL, NULL, NULL, $6
     )`,
    [parentStepId, parentSessionId, parentRunId, tenantId, `ar10-tool-${subprocessId}`, now]
  )
  await client.query(
    `INSERT INTO public.agent_subprocess_dispatch (
       id, tenant_id, owner_employee_id, root_session_id, parent_session_id, parent_run_id,
       parent_step_id, parent_tool_call_id, child_session_id, objective,
       expected_output_schema_json, context_refs_json, evidence_refs_json, allowed_tools_json,
       denied_tools_json, write_scope_json, budget_reserved_json, policy_snapshot_ref,
       idempotency_key, deadline_at, created_at
     ) VALUES (
       $1, $2, $3, $4, $4, $5, $6, $7, $8, 'Return structured evidence.',
       '{"type":"object"}'::jsonb, '[]'::jsonb, '[]'::jsonb, '["connected_system_read"]'::jsonb,
       '["chat_message_create"]'::jsonb,
       '{"data_scopes":["object:read"],"write_scopes":[]}'::jsonb,
       '{"input_tokens":100,"output_tokens":100,"tool_calls":2,"cost_micros":100}'::jsonb,
       'policy:subprocess:v1', $9, $10, $11
     )`,
    [
      subprocessId,
      tenantId,
      ownerId,
      parentSessionId,
      parentRunId,
      parentStepId,
      `ar10-tool-${subprocessId}`,
      childSessionId,
      `ar10-dispatch-${subprocessId}`,
      new Date(now.getTime() + 60_000),
      now,
    ]
  )
  await client.query(
    `INSERT INTO public.agent_subprocess_result (
       id, tenant_id, subprocess_id, terminal_status, result_json, evidence_refs_json,
       artifact_refs_json, created_refs_json, unresolved_json, next_actions_json, schema_valid,
       outbox_state, attempt, next_attempt_at, lease_owner, lease_generation, lease_until,
       blocked_reason, delivered_at, created_at
     ) VALUES (
       $1, $2, $3, $5, '{"reason_code":"owner_cancelled"}'::jsonb,
       '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, $6,
       'pending', 0, $4, NULL, 0, NULL, NULL, NULL, $4
     )`,
    [cancelledResultId, tenantId, subprocessId, now, terminalStatus, terminalStatus === 'completed']
  )

  return { tenantId, subprocessId, cancelledResultId }
}

async function insertLateResult(
  client: pg.Client,
  fixture: CancelledWinnerFixture,
  input: {
    lateResultId: string
    lateResultJson: Record<string, unknown>
    identitySha256: string
    contentSha256: string
    idempotencyKey: string
  }
): Promise<void> {
  await client.query(
    `INSERT INTO public.agent_subprocess_late_result (
       tenant_id, dispatch_id, subprocess_id, cancelled_result_id,
       authoritative_terminal_status, late_result_id, schema_version, late_result_json,
       cancellation_idempotency_key, cancellation_correlation_id, dispatch_correlation_id,
       observed_at, observation_source, runtime_run_id, runtime_step_id, producer_attempt,
       late_result_identity_sha256, content_sha256, idempotency_key
     ) VALUES (
       $1, $2, $2, $3, 'cancelled', $4, 'sara.subprocess-late-result-ledger.v1', $5::jsonb,
       $6, $7, $8, $9, 'internal_subprocess_runtime', $10, $11, 1, $12, $13, $14
     )`,
    [
      fixture.tenantId,
      fixture.subprocessId,
      fixture.cancelledResultId,
      input.lateResultId,
      JSON.stringify(input.lateResultJson),
      `cancel-${fixture.subprocessId}`,
      `cancel-correlation-${fixture.subprocessId}`,
      `dispatch-correlation-${fixture.subprocessId}`,
      new Date(),
      randomUUID(),
      randomUUID(),
      input.identitySha256,
      input.contentSha256,
      input.idempotencyKey,
    ]
  )
}

async function expectAppMutationRejected(
  client: pg.Client,
  tenantId: string,
  lateResultId: string,
  operation: 'UPDATE' | 'DELETE'
): Promise<void> {
  await client.query('BEGIN')
  try {
    await client.query('SET LOCAL ROLE sara_app')
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId])
    const statement =
      operation === 'UPDATE'
        ? 'UPDATE public.agent_subprocess_late_result SET observed_at = observed_at WHERE late_result_id = $1'
        : 'DELETE FROM public.agent_subprocess_late_result WHERE late_result_id = $1'
    await expect(client.query(statement, [lateResultId])).rejects.toMatchObject({ code: '42501' })
  } finally {
    await client.query('ROLLBACK')
  }
}

async function expectOwnerMutationRejected(
  client: pg.Client,
  lateResultId: string,
  operation: 'UPDATE' | 'DELETE'
): Promise<void> {
  await client.query('BEGIN')
  try {
    await client.query('SET LOCAL ROLE sara_migration_admin')
    await client.query('ALTER TABLE public.agent_subprocess_late_result DISABLE ROW LEVEL SECURITY')
    const statement =
      operation === 'UPDATE'
        ? 'UPDATE public.agent_subprocess_late_result SET observed_at = observed_at WHERE late_result_id = $1'
        : 'DELETE FROM public.agent_subprocess_late_result WHERE late_result_id = $1'
    await expect(client.query(statement, [lateResultId])).rejects.toMatchObject({
      code: '55000',
      message: 'agent_subprocess_late_result is immutable',
    })
  } finally {
    await client.query('ROLLBACK')
  }
}
