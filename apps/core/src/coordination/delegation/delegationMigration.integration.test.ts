import { randomUUID } from 'node:crypto'

import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { requireDraftMigrationTestDatabaseUrl } from '../../tests/heartbeat/test-fixtures'

describe('Schema V1 employee delegation migration', () => {
  let client: pg.Client

  beforeAll(async () => {
    client = new pg.Client({ connectionString: requireDraftMigrationTestDatabaseUrl() })
    await client.connect()
    const migration = await client.query<{ script: string }>(
      `SELECT script
       FROM sara_migrations.flyway_schema_history
       WHERE version = '20260930010000'
         AND success`
    )
    expect(migration.rows).toEqual([
      { script: 'V20260930010000__employee_work_delegation.sql' },
    ])
  }, 120_000)

  afterAll(async () => {
    await client?.end()
  })

  async function seedUnvalidatedRow(tenantId: string, id: string): Promise<void> {
    await client.query('SET session_replication_role = replica')
    try {
      await client.query(
        `INSERT INTO public.agent_work_delegation (
           id, tenant_id, parent_work_type, parent_work_id,
           delegated_work_type, delegated_work_id,
           requester_employee_id, responsible_employee_id, response_owner_employee_id,
           reviewer_employee_id, objective, definition_of_done_json,
           expected_output_schema_json, mandate_scopes_json, allowed_tools_json,
           denied_tools_json, data_scopes_json, write_scopes_json, budget_json,
           deadline_at, root_delegation_id, parent_delegation_id, delegation_depth,
           idempotency_key, correlation_id, action_log_id, origin_hat_id,
           origin_session_id, origin_run_id, origin_step_id, origin_tool_call_id,
           policy_evidence_json
         ) VALUES (
           $1, $2, 'task', $3, 'task', $4,
           $5, $6, $5, NULL, 'Fixture delegation', '["done"]'::jsonb,
           '{"type":"object"}'::jsonb, '["research"]'::jsonb, '["search"]'::jsonb,
           '[]'::jsonb, '["case:1"]'::jsonb, '[]'::jsonb,
           '{"inputTokens":1,"outputTokens":1,"toolCalls":1,"costMicros":1}'::jsonb,
           '2099-08-15T12:00:00.000Z', $1, NULL, 1,
           $7, $8, $9, $10, $11, $12, $13, 'delegate-call',
           '{"authority":"coreengine","decision":"allow"}'::jsonb
         )`,
        [
          id,
          tenantId,
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
          `idempotency:${id}`,
          `correlation:${id}`,
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
        ]
      )
    } finally {
      await client.query('SET session_replication_role = origin')
    }
  }

  it('keeps the table migration-admin-owned with forced RLS', async () => {
    const result = await client.query<{
      owner: string
      row_security: boolean
      force_row_security: boolean
    }>(
      `SELECT pg_catalog.pg_get_userbyid(relowner) AS owner,
              relrowsecurity AS row_security,
              relforcerowsecurity AS force_row_security
       FROM pg_catalog.pg_class
       WHERE oid = 'public.agent_work_delegation'::regclass`
    )
    expect(result.rows).toEqual([
      { owner: 'sara_migration_admin', row_security: true, force_row_security: true },
    ])

    const privileges = await client.query<{
      can_select: boolean
      can_insert: boolean
      can_update: boolean
      can_delete: boolean
    }>(
      `SELECT has_table_privilege('sara_app', 'public.agent_work_delegation', 'SELECT') AS can_select,
              has_table_privilege('sara_app', 'public.agent_work_delegation', 'INSERT') AS can_insert,
              has_table_privilege('sara_app', 'public.agent_work_delegation', 'UPDATE') AS can_update,
              has_table_privilege('sara_app', 'public.agent_work_delegation', 'DELETE') AS can_delete`
    )
    expect(privileges.rows).toEqual([
      { can_select: true, can_insert: true, can_update: false, can_delete: false },
    ])

  })

  it('deparses all closed table CHECKs without scalar-array rewrites', async () => {
    const constraints = await client.query<{ constraint_name: string; definition: string }>(
      `SELECT constraint_record.conname AS constraint_name,
              pg_catalog.pg_get_constraintdef(constraint_record.oid, TRUE) AS definition
       FROM pg_catalog.pg_constraint constraint_record
       WHERE constraint_record.conrelid = 'public.agent_work_delegation'::regclass
         AND constraint_record.contype = 'c'
       ORDER BY constraint_record.conname`
    )
    expect(constraints.rows.length).toBeGreaterThanOrEqual(20)
    expect(constraints.rows.map((row) => row.constraint_name)).toEqual(
      expect.arrayContaining([
        'agent_work_delegation_root_shape_ck',
        'agent_work_delegation_work_shape_ck',
      ])
    )
    const jsonArrayConstraints = new Set([
      'agent_work_delegation_definition_of_done_json_check',
      'agent_work_delegation_context_refs_json_check',
      'agent_work_delegation_evidence_refs_json_check',
      'agent_work_delegation_mandate_scopes_json_check',
      'agent_work_delegation_allowed_tools_json_check',
      'agent_work_delegation_denied_tools_json_check',
      'agent_work_delegation_data_scopes_json_check',
      'agent_work_delegation_write_scopes_json_check',
    ])
    for (const row of constraints.rows.filter((constraint) =>
      jsonArrayConstraints.has(constraint.constraint_name)
    )) {
      expect(row.definition, row.constraint_name).not.toMatch(/\bANY\s*\(|\bARRAY\s*\[/iu)
    }
  })

  it('exposes only the bound tenant to sara_app and rejects immutable mutation', async () => {
    const tenantA = randomUUID()
    const tenantB = randomUUID()
    const rowA = randomUUID()
    const rowB = randomUUID()
    await seedUnvalidatedRow(tenantA, rowA)
    await seedUnvalidatedRow(tenantB, rowB)

    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL ROLE sara_app')
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA])
      const visible = await client.query<{ id: string }>(
        'SELECT id FROM public.agent_work_delegation ORDER BY id'
      )
      expect(visible.rows).toEqual([{ id: rowA }])
      await client.query('SAVEPOINT before_immutable_update')
      await expect(
        client.query('UPDATE public.agent_work_delegation SET objective = objective WHERE id = $1', [
          rowA,
        ])
      ).rejects.toMatchObject({ code: '42501' })
      await client.query('ROLLBACK TO SAVEPOINT before_immutable_update')

      await client.query('SAVEPOINT before_cross_tenant_insert')
      await expect(
        client.query('INSERT INTO public.agent_work_delegation (id, tenant_id) VALUES ($1, $2)', [
          randomUUID(),
          tenantB,
        ])
      ).rejects.toMatchObject({ code: '42501' })
      await client.query('ROLLBACK TO SAVEPOINT before_cross_tenant_insert')
    } finally {
      await client.query('ROLLBACK')
    }
  })
})
