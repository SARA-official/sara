import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'

// `sara_app` cannot create monthly audit partitions in the disposable Schema V1 test database.
// Provision this month's partitions as the test administrator below, and keep the productive
// audit writer/rows real while stubbing only its partition-maintenance preflight.
vi.mock('../jobs/logMaintenanceJob', () => ({
  logMaintenanceJob: { ensureCurrentPartitions: async () => 0 },
}))

import type { Database } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  executeCanonicalAgentTool,
  type CanonicalAgentExecutorInput,
} from '../ai-employees/canonical/tools/executor'
import { loadCanonicalAgentContext } from '../ai-employees/canonical/sources/task/context'
import { invalidateTenantTeamRegistry } from './registry/teamRegistry'
import {
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
  id,
} from '../tests/heartbeat/test-fixtures'

interface DelegationFixture {
  tenantId: string
  hatId: string
  requesterId: string
  targetId: string
  outsiderId: string
  requesterPolicyId: string
  requesterTaskslabPolicyId: string
  targetPolicyId: string
  outsiderPolicyId: string
  parentTaskId: string
  sessionId: string
  runId: string
  leaseOwner: string
  acceptedStepId: string
  acceptedToolCallId: string
  deniedStepId: string
  deniedToolCallId: string
}

const toolRequest = (targetEmployeeId: string, deadlineAt: string) => ({
  target_employee_id: targetEmployeeId,
  title: 'Prepare a bounded research brief',
  objective: 'Summarize the supplied project context for the response owner.',
  definition_of_done: ['Return a concise summary with evidence references.'],
  expected_output_schema_json: { type: 'object', required: ['summary'] },
  context_refs: [],
  evidence_refs: [],
  mandate_scopes: [],
  denied_tools: [],
  data_scopes: ['projects'],
  write_scopes: [],
  budget_requested: {
    input_tokens: 1000,
    output_tokens: 500,
    tool_calls: 3,
    cost_micros: 5000,
  },
  deadline_at: deadlineAt,
})

async function seedPolicy(
  db: Kysely<Database>,
  input: { tenantId: string; policyId: string; name: string; allowedTools: string[] }
): Promise<void> {
  const now = new Date()
  await db
    .insertInto('ai_policy')
    .values({
      id: input.policyId,
      tenant_id: input.tenantId,
      name: input.name,
      description: 'Scoped delegation activation integration fixture.',
      allowed_tools: sql`${JSON.stringify(input.allowedTools)}::jsonb`,
      data_scope: { projects: ['fixture-project'], companies: [], contacts: [] },
      approval_rules: {},
      rate_limits: {},
      type: 'custom',
      is_default: false,
      is_system: false,
      created_at: now,
      updated_at: now,
    })
    .execute()
}

async function seedAgent(
  db: Kysely<Database>,
  input: {
    tenantId: string
    agentId: string
    hatId: string
    policyId: string
    name: string
  }
): Promise<void> {
  const now = new Date()
  await db
    .insertInto('agent')
    .values({
      id: input.agentId,
      tenant_id: input.tenantId,
      name: input.name,
      display_name: input.name,
      agent_key: `l05-delegation-${input.agentId}`,
      role: 'project',
      capabilities: {},
      active_projects: [],
      status: 'active',
      policy_id: input.policyId,
      created_by: 'system',
      hat_id: input.hatId,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
}

async function seedStep(
  db: Kysely<Database>,
  fixture: DelegationFixture,
  input: { stepId: string; toolCallId: string; stepIndex: number }
): Promise<void> {
  await db
    .insertInto('agent_session_step')
    .values({
      id: input.stepId,
      session_id: fixture.sessionId,
      run_id: fixture.runId,
      tenant_id: fixture.tenantId,
      step_index: input.stepIndex,
      tool_call_id: input.toolCallId,
      tool_key: 'task_delegate_employee',
      handler_kind: 'native',
      input_json: {},
      normalized_input_json: {},
      result_json: {},
      result_status: 'success',
      latency_ms: 0,
      token_usage_input: null,
      token_usage_output: null,
      action_log_id: null,
      error_json: null,
      created_at: new Date(),
    } as never)
    .execute()
}

async function seedDelegationFixture(db: Kysely<Database>): Promise<DelegationFixture> {
  const fixture: DelegationFixture = {
    tenantId: id(),
    hatId: id(),
    requesterId: id(),
    targetId: id(),
    outsiderId: id(),
    requesterPolicyId: id(),
    requesterTaskslabPolicyId: id(),
    targetPolicyId: id(),
    outsiderPolicyId: id(),
    parentTaskId: id(),
    sessionId: id(),
    runId: id(),
    leaseOwner: `l05-delegation-run-${id()}`,
    acceptedStepId: id(),
    acceptedToolCallId: `l05-delegation-call-${id()}`,
    deniedStepId: id(),
    deniedToolCallId: `l05-delegation-call-${id()}`,
  }
  const now = new Date()
  await ensureTenant(db, fixture.tenantId)

  await db
    .insertInto('hats')
    .values({
      id: fixture.hatId,
      tenant_id: fixture.tenantId,
      name: 'L05 delegation activation fixture',
      description: 'Task-only employee delegation integration fixture.',
      links: {},
      icon: 'test',
      color: '#005f5b',
      sort_order: 1,
      prompt_fragment: null,
      is_default: false,
      is_system: false,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await seedPolicy(db, {
    tenantId: fixture.tenantId,
    policyId: fixture.requesterPolicyId,
    name: 'L05 requester policy',
    allowedTools: ['task_delegate_employee', 'task_lookup_one', 'task_result_create'],
  })
  await seedPolicy(db, {
    tenantId: fixture.tenantId,
    policyId: fixture.targetPolicyId,
    name: 'L05 target policy',
    allowedTools: ['task_lookup_one', 'task_result_create'],
  })
  await seedPolicy(db, {
    tenantId: fixture.tenantId,
    policyId: fixture.outsiderPolicyId,
    name: 'L05 non-member policy',
    allowedTools: ['task_result_create'],
  })
  await seedAgent(db, {
    tenantId: fixture.tenantId,
    agentId: fixture.requesterId,
    hatId: fixture.hatId,
    policyId: fixture.requesterPolicyId,
    name: 'L05 requester',
  })
  await seedAgent(db, {
    tenantId: fixture.tenantId,
    agentId: fixture.targetId,
    hatId: fixture.hatId,
    policyId: fixture.targetPolicyId,
    name: 'L05 target',
  })
  await seedAgent(db, {
    tenantId: fixture.tenantId,
    agentId: fixture.outsiderId,
    hatId: fixture.hatId,
    policyId: fixture.outsiderPolicyId,
    name: 'L05 same-tenant non-member',
  })

  // The Taskslab FK and effective ai_policy are separate authorities with distinct UUIDs.
  await db
    .insertInto('taskslab_policy')
    .values({
      id: fixture.requesterTaskslabPolicyId,
      tenant_id: fixture.tenantId,
      agent_id: fixture.requesterId,
      name: 'L05 requester task policy',
      enabled: true,
      role_mode: 'planner',
      autonomy_level: 'propose',
      readiness_rules_json: {},
      followup_rules_json: {},
      collaboration_rules_json: {},
      action_rules_json: {},
      prompt_overlay: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('task')
    .values({
      id: fixture.parentTaskId,
      tenant_id: fixture.tenantId,
      title: 'L05 delegation parent task',
      description: 'Canonical root Task assigned to the response owner.',
      status: 'in_progress',
      priority: 'medium',
      hat_id: fixture.hatId,
      assigned_agent_id: fixture.requesterId,
      agent_loop_version: 'canonical',
      due_date: new Date(now.getTime() + 4 * 60 * 60 * 1000),
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_session')
    .values({
      id: fixture.sessionId,
      tenant_id: fixture.tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: fixture.parentTaskId,
      agent_id: fixture.requesterId,
      agent_loop_version: 'canonical',
      policy_id: fixture.requesterTaskslabPolicyId,
      status: 'active',
      awaiting_input: false,
      lock_status: 'processing',
      session_version: 1,
      active_run_id: fixture.runId,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      consecutive_failures: 0,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_session_run')
    .values({
      id: fixture.runId,
      session_id: fixture.sessionId,
      tenant_id: fixture.tenantId,
      run_type: 'task_execution',
      execution_mode: 'live',
      agent_loop_version: 'canonical',
      policy_id: fixture.requesterTaskslabPolicyId,
      tool_scope_snapshot_json: {
        schema: 'canonical_agent_tool_scope_snapshot.v1',
        source_type: 'task',
        effective_ai_policy_id: fixture.requesterPolicyId,
      },
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      lease_owner: fixture.leaseOwner,
      lease_expires_at: new Date(now.getTime() + 30 * 60 * 1000),
      lease_generation: 1,
      started_at: now,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('team_config')
    .values({
      id: id(),
      tenant_id: fixture.tenantId,
      version: 1,
      status: 'active',
      hash: `l05-delegation-team-${fixture.tenantId}`,
      created_by: fixture.requesterId,
      created_at: now,
      activated_at: now,
    })
    .execute()
  const team = await db
    .selectFrom('team_config')
    .select('id')
    .where('tenant_id', '=', fixture.tenantId)
    .executeTakeFirstOrThrow()
  await db
    .insertInto('agent_team_membership')
    .values([
      { team_config_id: team.id, agent_id: fixture.requesterId, is_enabled: true, sort_order: 1 },
      { team_config_id: team.id, agent_id: fixture.targetId, is_enabled: true, sort_order: 2 },
    ])
    .execute()

  await seedStep(db, fixture, {
    stepId: fixture.acceptedStepId,
    toolCallId: fixture.acceptedToolCallId,
    stepIndex: 1,
  })
  await seedStep(db, fixture, {
    stepId: fixture.deniedStepId,
    toolCallId: fixture.deniedToolCallId,
    stepIndex: 2,
  })
  return fixture
}

async function ensureCurrentAuditPartitions(db: Kysely<Database>): Promise<void> {
  const now = new Date()
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  const suffix = `y${start.getUTCFullYear()}m${String(start.getUTCMonth() + 1).padStart(2, '0')}`
  for (const table of ['audit_activity', 'audit_revisions']) {
    await sql
      .raw(
        `CREATE TABLE IF NOT EXISTS public.${table}_${suffix} PARTITION OF public.${table} ` +
          `FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`
      )
      .execute(db)
  }
}

async function cleanupDelegationFixture(db: Kysely<Database>, fixture: DelegationFixture) {
  await db.transaction().execute(async (trx) => {
    // Delegation rows are append-only product records. This isolated-schema test teardown disables
    // their mutation guards only for its own fixture rows.
    await sql`SET LOCAL session_replication_role = replica`.execute(trx)
    await trx
      .deleteFrom('agent_session_pending_event')
      .where('tenant_id', '=', fixture.tenantId)
      .execute()
    await sql`DELETE FROM public.agent_work_delegation WHERE tenant_id = ${fixture.tenantId}`.execute(
      trx
    )
    await trx.deleteFrom('task_result').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('task_comment_mention').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('task_comment').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('task_prompt_revision').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('task_subtask').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('timeline_event').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('activity_events').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('audit_revisions').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('audit_activity').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('action_log').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('agent_session_step').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('agent_session_run').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('agent_session').where('tenant_id', '=', fixture.tenantId).execute()
    await trx
      .deleteFrom('agent_team_membership')
      .where('team_config_id', 'in', (eb) =>
        eb.selectFrom('team_config').select('id').where('tenant_id', '=', fixture.tenantId)
      )
      .execute()
    await trx.deleteFrom('team_config').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('task').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('policy_assignment').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('agent').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('ai_policy').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('hats').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('tenant').where('id', '=', fixture.tenantId).execute()
  })
}

function executorInput(input: {
  fixture: DelegationFixture
  targetEmployeeId: string
  deadlineAt: string
  stepId: string
  toolCallId: string
}): CanonicalAgentExecutorInput {
  return {
    tenantId: input.fixture.tenantId,
    agentId: input.fixture.requesterId,
    toolName: 'task_delegate_employee',
    payload: toolRequest(input.targetEmployeeId, input.deadlineAt),
    runtime: {
      sessionId: input.fixture.sessionId,
      runId: input.fixture.runId,
      stepId: input.stepId,
      expectedSessionVersion: 1,
      runLeaseOwner: input.fixture.leaseOwner,
      runLeaseGeneration: 1,
      toolCallId: input.toolCallId,
      activeHatId: input.fixture.hatId,
    },
  }
}

describe('productive L05 Task delegation activation', () => {
  let db: Kysely<Database>
  const fixtures: DelegationFixture[] = []

  beforeAll(async () => {
    db = createTestDb()
    await ensureCurrentAuditPartitions(db)
  })

  afterAll(async () => {
    for (const fixture of fixtures) await cleanupDelegationFixture(db, fixture)
    await db.destroy()
  })

  it('loads an unscoped assigned ai_policy through the restricted tenant-context runtime role', async () => {
    const fixture = await seedDelegationFixture(db)
    fixtures.push(fixture)
    await db
      .updateTable('agent')
      .set({ policy_id: null })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.requesterId)
      .execute()
    await db
      .insertInto('policy_assignment')
      .values({
        id: id(),
        tenant_id: fixture.tenantId,
        principal_type: 'agent',
        principal_id: fixture.requesterId,
        policy_id: fixture.requesterPolicyId,
        scope_hat_id: null,
        created_at: new Date(),
      })
      .execute()

    invalidateTenantTeamRegistry(fixture.tenantId)
    const runtimeDb = createTenantContextTestDb()
    try {
      const context = await runWithDatabaseTenantContext(
        { tenantId: fixture.tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
        () =>
          loadCanonicalAgentContext(
            {
              tenantId: fixture.tenantId,
              taskId: fixture.parentTaskId,
              agentId: fixture.requesterId,
            },
            runtimeDb
          )
      )

      expect(context.agent?.policy_id).toBeNull()
      expect(context.policy).toBeNull()
      expect(context.effectiveAiPolicy).toEqual({
        id: fixture.requesterPolicyId,
        source: 'assignment',
      })
    } finally {
      invalidateTenantTeamRegistry(fixture.tenantId)
      await runtimeDb.destroy()
    }
  })

  it('persists model-facing Task delegation for active teammates and performs zero writes when roster admission is missing', async () => {
    const fixture = await seedDelegationFixture(db)
    fixtures.push(fixture)
    const deadlineAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()

    const accepted = await runWithDatabaseTenantContext(
      { tenantId: fixture.tenantId, userId: id(), tenantRole: 'admin', isPlatformAdmin: true },
      () =>
        executeCanonicalAgentTool(
          executorInput({
            fixture,
            targetEmployeeId: fixture.targetId,
            deadlineAt,
            stepId: fixture.acceptedStepId,
            toolCallId: fixture.acceptedToolCallId,
          }),
          db
        )
    )
    const acceptedResult = JSON.parse(accepted) as {
      status: string
      action_log_id: string
      delegation_id: string
      delegated_work_ref: { type: string; id: string }
    }
    expect(acceptedResult).toMatchObject({
      status: 'accepted',
      delegated_work_ref: { type: 'task' },
    })

    const persistedResult = await sql<{
      id: string
      delegated_work_id: string
      requester_employee_id: string
      responsible_employee_id: string
      reviewer_employee_id: string | null
      response_owner_employee_id: string
      allowed_tools_json: unknown
    }>`
      SELECT id, delegated_work_id, requester_employee_id, responsible_employee_id,
             reviewer_employee_id, response_owner_employee_id, allowed_tools_json
        FROM public.agent_work_delegation
       WHERE tenant_id = ${fixture.tenantId}
    `.execute(db)
    const persisted = persistedResult.rows[0]
    expect(persisted).toBeDefined()
    if (!persisted) throw new Error('accepted delegation row was not persisted')
    expect(persisted).toMatchObject({
      id: acceptedResult.delegation_id,
      delegated_work_id: acceptedResult.delegated_work_ref.id,
      requester_employee_id: fixture.requesterId,
      responsible_employee_id: fixture.targetId,
      reviewer_employee_id: fixture.requesterId,
      response_owner_employee_id: fixture.requesterId,
    })
    expect(persisted.allowed_tools_json).toEqual(['task_lookup_one', 'task_result_create'])
    expect(
      await db
        .selectFrom('task')
        .select('id')
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', persisted.delegated_work_id)
        .where('parent_task_id', '=', fixture.parentTaskId)
        .where('assigned_agent_id', '=', fixture.targetId)
        .executeTakeFirst()
    ).toBeDefined()
    expect(
      await db
        .selectFrom('action_log')
        .select('id')
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', acceptedResult.action_log_id)
        .executeTakeFirst()
    ).toBeDefined()

    const beforeDenied = {
      tasks: await db
        .selectFrom('task')
        .select('id')
        .where('tenant_id', '=', fixture.tenantId)
        .orderBy('id')
        .execute(),
      delegations: await sql<{ id: string }>`
        SELECT id FROM public.agent_work_delegation WHERE tenant_id = ${fixture.tenantId} ORDER BY id
      `
        .execute(db)
        .then((result) => result.rows),
      actionLogs: await db
        .selectFrom('action_log')
        .select('id')
        .where('tenant_id', '=', fixture.tenantId)
        .orderBy('id')
        .execute(),
    }
    const denied = await runWithDatabaseTenantContext(
      { tenantId: fixture.tenantId, userId: id(), tenantRole: 'admin', isPlatformAdmin: true },
      () =>
        executeCanonicalAgentTool(
          executorInput({
            fixture,
            targetEmployeeId: fixture.outsiderId,
            deadlineAt,
            stepId: fixture.deniedStepId,
            toolCallId: fixture.deniedToolCallId,
          }),
          db
        )
    )
    expect(denied).toContain('DELEGATION_RUNTIME_FENCE_MISMATCH')
    expect({
      tasks: await db
        .selectFrom('task')
        .select('id')
        .where('tenant_id', '=', fixture.tenantId)
        .orderBy('id')
        .execute(),
      delegations: await sql<{ id: string }>`
        SELECT id FROM public.agent_work_delegation WHERE tenant_id = ${fixture.tenantId} ORDER BY id
      `
        .execute(db)
        .then((result) => result.rows),
      actionLogs: await db
        .selectFrom('action_log')
        .select('id')
        .where('tenant_id', '=', fixture.tenantId)
        .orderBy('id')
        .execute(),
    }).toEqual(beforeDenied)
  })
})
