import { randomUUID } from 'node:crypto'

import pg from 'pg'
import { describe, expect, it } from 'vitest'

import { requireDraftMigrationTestDatabaseUrl } from '../tests/heartbeat/test-fixtures'

const integrationEnabled = process.env.SARA_INTEGRATION_TESTS === '1'

async function setTenantContext(client: pg.Client, tenantId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId])
}

function delegationValues(input: {
  id: string
  tenantId: string
  employeeId: string
  actionLogId: string
  hatId: string
  sessionId: string
  runId: string
  stepId: string
}) {
  return [
    input.id,
    input.tenantId,
    randomUUID(), // parent task
    randomUUID(), // delegated task
    input.employeeId,
    'l05-migration-test',
    input.actionLogId,
    input.hatId,
    input.sessionId,
    input.runId,
    input.stepId,
    `delegate-work:${input.id}`,
  ]
}

async function insertDelegation(
  client: pg.Client,
  input: {
    id: string
    tenantId: string
    employeeId: string
    actionLogId: string
    hatId: string
    sessionId: string
    runId: string
    stepId: string
  }
): Promise<void> {
  const [id, tenantId, parentTaskId, delegatedTaskId, employeeId, idempotencyKey, actionLogId, hatId, sessionId, runId, stepId, toolCallId] =
    delegationValues(input)
  await client.query(
    `INSERT INTO public.agent_work_delegation (
       id, tenant_id, parent_work_type, parent_work_id, delegated_work_type, delegated_work_id,
       requester_employee_id, responsible_employee_id, response_owner_employee_id,
       objective, definition_of_done_json, expected_output_schema_json, context_refs_json,
       evidence_refs_json, mandate_scopes_json, allowed_tools_json, denied_tools_json,
       data_scopes_json, write_scopes_json, budget_json, deadline_at, root_delegation_id,
       delegation_depth, idempotency_key, correlation_id, action_log_id, origin_hat_id,
       origin_session_id, origin_run_id, origin_step_id, origin_tool_call_id, policy_evidence_json
     ) VALUES (
       $1, $2, 'task', $3, 'task', $4, $5, $5, $5,
       'complete the scoped task', '["verify the result"]'::jsonb,
       '{}'::jsonb, '[]'::jsonb, '[]'::jsonb, '["task.read"]'::jsonb,
       '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb,
       '{"inputTokens":100,"outputTokens":100,"toolCalls":1,"costMicros":1000}'::jsonb,
       now() + interval '1 hour', $1, 1, $6, 'l05-test-correlation', $7, $8, $9, $10, $11, $12,
       '{"decision":"allow","authority":"coreengine"}'::jsonb
     )`,
    [id, tenantId, parentTaskId, delegatedTaskId, employeeId, idempotencyKey, actionLogId, hatId, sessionId, runId, stepId, toolCallId]
  )
}

describe('P17 employee delegation migration', () => {
  it.skipIf(!integrationEnabled)(
    'creates an append-only, forced-RLS tenant contract with only sara_app read/insert access',
    async () => {
      const client = new pg.Client({ connectionString: requireDraftMigrationTestDatabaseUrl() })
      const tenantId = randomUUID()
      const employeeId = randomUUID()
      const hatId = randomUUID()
      const sessionId = randomUUID()
      const runId = randomUUID()
      const stepId = randomUUID()
      const actionLogId = randomUUID()
      const delegationId = randomUUID()
      const traceId = randomUUID()
      const tenantMismatch = randomUUID()

      await client.connect()
      try {
        const inventory = await client.query(
          `SELECT pg_catalog.pg_get_userbyid(relation.relowner) AS owner_name,
                  relation.relrowsecurity,
                  relation.relforcerowsecurity,
                  has_table_privilege('sara_app', relation.oid, 'SELECT') AS app_can_select,
                  has_table_privilege('sara_app', relation.oid, 'INSERT') AS app_can_insert,
                  has_table_privilege('sara_app', relation.oid, 'UPDATE') AS app_can_update,
                  has_table_privilege('sara_app', relation.oid, 'DELETE') AS app_can_delete,
                  has_table_privilege('anon', relation.oid, 'SELECT') AS anon_can_select,
                  has_table_privilege('authenticated', relation.oid, 'SELECT') AS authenticated_can_select,
                  has_table_privilege('service_role', relation.oid, 'SELECT') AS service_role_can_select,
                  has_table_privilege('sara_migration_executor', relation.oid, 'SELECT') AS executor_can_select
             FROM pg_catalog.pg_class AS relation
            WHERE relation.oid = 'public.agent_work_delegation'::regclass`
        )
        expect(inventory.rows).toEqual([
          {
            owner_name: 'sara_migration_admin',
            relrowsecurity: true,
            relforcerowsecurity: true,
            app_can_select: true,
            app_can_insert: true,
            app_can_update: false,
            app_can_delete: false,
            anon_can_select: false,
            authenticated_can_select: false,
            service_role_can_select: false,
            executor_can_select: false,
          },
        ])

        const policies = await client.query(
          `SELECT policy.polname, policy.polcmd
             FROM pg_catalog.pg_policy AS policy
            WHERE policy.polrelid = 'public.agent_work_delegation'::regclass
            ORDER BY policy.polname`
        )
        expect(policies.rows).toEqual([
          { polname: 'agent_work_delegation_tenant_insert_v1', polcmd: 'a' },
          { polname: 'agent_work_delegation_tenant_select_v1', polcmd: 'r' },
        ])

        await client.query('BEGIN')
        try {
          await client.query(
            'INSERT INTO public.tenant (id, name) VALUES ($1, $2)',
            [tenantId, `l05-delegation-${tenantId.slice(0, 8)}`]
          )
          await client.query(
            `INSERT INTO public.agent (id, name, role, tenant_id, agent_key, display_name)
             VALUES ($1, 'L05 requester', 'executive', $2, $3, 'L05 requester')`,
            [employeeId, tenantId, `l05-${employeeId}`]
          )
          await client.query(
            'INSERT INTO public.hats (id, tenant_id, name) VALUES ($1, $2, $3)',
            [hatId, tenantId, `l05-${hatId}`]
          )
          await client.query(
            `INSERT INTO public.agent_session
               (id, tenant_id, session_type, source_entity_type, source_entity_id, agent_id)
             VALUES ($1, $2, 'agent', 'task', $3, $4)`,
            [sessionId, tenantId, randomUUID(), employeeId]
          )
          await client.query(
            `INSERT INTO public.agent_session_run (id, session_id, tenant_id)
             VALUES ($1, $2, $3)`,
            [runId, sessionId, tenantId]
          )
          await client.query(
            `INSERT INTO public.agent_session_step
               (id, session_id, run_id, tenant_id, step_index, tool_call_id, tool_key, handler_kind)
             VALUES ($1, $2, $3, $4, 1, $5, 'delegate_work', 'coreengine')`,
            [stepId, sessionId, runId, tenantId, `l05-step-${stepId}`]
          )
          await client.query(
            `INSERT INTO public.action_log
               (id, tenant_id, hat_id, trace_id, source, actor_type, actor_id, intent_json, status, agent_id)
             VALUES ($1, $2, $3, $4, 'agent', 'agent', $5, '{}'::jsonb, 'success', $5)`,
            [actionLogId, tenantId, hatId, traceId, employeeId]
          )

          await client.query('SET LOCAL ROLE sara_app')
          await setTenantContext(client, tenantId)
          await insertDelegation(client, {
            id: delegationId,
            tenantId,
            employeeId,
            actionLogId,
            hatId,
            sessionId,
            runId,
            stepId,
          })
          const ownRow = await client.query(
            'SELECT id FROM public.agent_work_delegation WHERE id = $1',
            [delegationId]
          )
          expect(ownRow.rows).toEqual([{ id: delegationId }])

          await setTenantContext(client, tenantMismatch)
          const foreignRead = await client.query(
            'SELECT id FROM public.agent_work_delegation WHERE id = $1',
            [delegationId]
          )
          expect(foreignRead.rows).toEqual([])

          await setTenantContext(client, tenantMismatch)
          await client.query('SAVEPOINT mismatched_tenant_insert')
          await expect(
            insertDelegation(client, {
              id: randomUUID(),
              tenantId,
              employeeId,
              actionLogId,
              hatId,
              sessionId,
              runId,
              stepId,
            })
          ).rejects.toMatchObject({ code: '42501' })
          await client.query('ROLLBACK TO SAVEPOINT mismatched_tenant_insert')
          await client.query('RELEASE SAVEPOINT mismatched_tenant_insert')

          await setTenantContext(client, tenantId)
          await client.query('SAVEPOINT update_denied')
          await expect(
            client.query('UPDATE public.agent_work_delegation SET objective = $1 WHERE id = $2', [
              'changed',
              delegationId,
            ])
          ).rejects.toMatchObject({ code: '42501' })
          await client.query('ROLLBACK TO SAVEPOINT update_denied')
          await client.query('RELEASE SAVEPOINT update_denied')

          await client.query('SAVEPOINT delete_denied')
          await expect(
            client.query('DELETE FROM public.agent_work_delegation WHERE id = $1', [delegationId])
          ).rejects.toMatchObject({ code: '42501' })
          await client.query('ROLLBACK TO SAVEPOINT delete_denied')
          await client.query('RELEASE SAVEPOINT delete_denied')
        } finally {
          await client.query('ROLLBACK')
        }
      } finally {
        await client.end()
      }
    },
    120_000
  )
})
