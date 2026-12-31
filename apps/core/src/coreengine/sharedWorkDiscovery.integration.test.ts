import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The restricted app role cannot create monthly audit partitions. Provision current audit children
// as the fixture administrator while keeping the productive audit writes real.
vi.mock('../jobs/logMaintenanceJob', () => ({
  logMaintenanceJob: { ensureCurrentPartitions: async () => 0 },
}))

import type { Database } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { createTestDb, ensureTenant } from '../tests/heartbeat/test-fixtures'
import { executeCanonicalAgentTool } from '../ai-employees/canonical/tools/executor'
import { coreEngine } from './coreEngine'

/**
 * Real proof for `team_work_discover`, through the exact productive singleton
 * (`coreEngineSharedWorkAuthority` in `sharedWorkDiscoveryPersistencePort.ts`,
 * `discoveryReady: true`) and the exact public tool surface a real employee session calls
 * (`ai-employees/canonical/tools/executor`).
 *
 * This test runs under two different real Postgres roles, chosen by which command starts the
 * process, and — after #1201 — asserts the SAME real outcome for both, which is itself the point
 * being proved:
 *
 *   1. Default (`pnpm test-db run --mode schema-v1 -- pnpm test:integration:core -- <this file>`):
 *      `DATABASE_URL` connects with the admin/superuser role used for the rest of the schema-v1
 *      test-database build.
 *   2. `SARA_INTEGRATION_RUNTIME_ROLE=sara_app pnpm test-db run --mode schema-v1 -- pnpm
 *      test:integration:core -- <this file>`: `run-core-integration.ts` adds
 *      `options=-c role=sara_app` to the runtime `DATABASE_URL` (the actual production runtime
 *      role, per `AGENTS.md`'s "measure the implementation" — not simulated).
 *
 * Before #1201's fix, `agent_team_membership`'s `privileged_only` RLS policy
 * (`CURRENT_USER = ANY(['postgres','service_role','supabase_admin','supabase_auth_admin'])`)
 * excluded `sara_app` entirely: the adapter's real membership read came back empty even though the
 * fixture row was real and present, `loadBoundedSnapshot` returned `membership: null`, and
 * `discover()` rejected with `DISCOVERY_SNAPSHOT_INVALID` — the real, then-current-production shape
 * of GitHub. This PR is that fix: #1201's additive `sara_app_indirect_tenant_isolation`
 * policy admits `sara_app` to `agent_team_membership` (and `team_routing`, the identical gap) via
 * the tenant-scoped route rather than the privileged-role route. With the fix applied, `sara_app`
 * now sees the same membership row as the admin role. This test also publishes real team-queue
 * Tasks through `tasks.create`, then proves discovery sees its own candidate and excludes an
 * equivalent Task in another tenant. It checks the exact team snapshot and reports capacity as
 * data; it does not claim or assign work. This closes the same caveat the E10 mailbox send path had
 * (`mailboxSendPath.integration.test.ts`): the CoreEngine wiring was always correct; only real
 * production access was blocked, and #1201 is what unblocks it.
 *
 * The role this run is exercising is read directly from the same `SARA_INTEGRATION_RUNTIME_ROLE`
 * environment variable `run-core-integration.ts` uses to build `DATABASE_URL` — not asserted
 * independently — because the role is fixed for the whole test process (`getDatabase()`'s
 * connection pool is a module singleton created once from `DATABASE_URL`), so a single process can
 * only exercise one of the two real roles per run. Kept as two separate real-role runs rather than
 * one, specifically so a future regression that re-excludes `sara_app` shows up as this test
 * failing under `SARA_INTEGRATION_RUNTIME_ROLE=sara_app`, not just as a silent RLS gap.
 */

const runtimeRole = (process.env.SARA_INTEGRATION_RUNTIME_ROLE ?? '').trim()
const runningAsRestrictedRuntimeRole = runtimeRole === 'sara_app'

interface EmployeeFixture {
  hatId: string
  agentId: string
  sessionId: string
}

interface RunFixture {
  runId: string
  stepId: string
  toolCallId: string
  leaseOwner: string
}

type SharedWorkFixtureDatabase = Database & {
  user_profiles: {
    id: string
    user_id: string
    email: string
    full_name: string | null
    tenant_id: string
    role: string
    created_at: Date
    updated_at: Date
  }
}

async function seedTenantUser(db: Kysely<Database>, tenantId: string): Promise<string> {
  const userId = randomUUID()
  const email = `shared-work-discovery-${userId.slice(0, 8)}@test.example.com`
  await db.transaction().execute(async (trx) => {
    await sql`
      INSERT INTO auth.users
        (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data,
         created_at, updated_at)
      VALUES (${userId}, 'authenticated', 'authenticated', ${email}, 'x',
              ${JSON.stringify({ tenant_id: tenantId })}::jsonb,
              ${JSON.stringify({ tenant_id: tenantId, full_name: 'Shared-work discovery fixture' })}::jsonb,
              now(), now())`.execute(trx)
    const profileDb = trx as unknown as Kysely<SharedWorkFixtureDatabase>
    await profileDb
      .insertInto('user_profiles')
      .values({
        id: userId,
        user_id: userId,
        email,
        full_name: 'Shared-work discovery fixture',
        tenant_id: tenantId,
        role: 'admin',
        created_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict((conflict) =>
        conflict.column('user_id').doUpdateSet({
          email,
          full_name: 'Shared-work discovery fixture',
          tenant_id: tenantId,
          role: 'admin',
          updated_at: new Date(),
        })
      )
      .execute()
    await sql`
      INSERT INTO public.user_roles (user_id, tenant_id, role)
      VALUES (${userId}, ${tenantId}, 'admin')`.execute(trx)
  })
  return userId
}

async function seedEmployee(
  db: Kysely<Database>,
  tenantId: string,
  userId: string
): Promise<EmployeeFixture> {
  const hatId = randomUUID()
  const agentId = randomUUID()
  const sessionId = randomUUID()
  const sourceTaskId = randomUUID()
  const now = new Date()

  await db
    .insertInto('hats')
    .values({
      id: hatId,
      tenant_id: tenantId,
      name: 'Shared-work discover fixture',
      description: 'Hat used by the team_work_discover integration proof.',
      links: {},
      icon: 'test',
      color: '#2d5f8a',
      sort_order: 1,
      prompt_fragment: null,
      is_default: false,
      is_system: false,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent')
    .values({
      id: agentId,
      tenant_id: tenantId,
      name: 'Shared-work discover employee',
      display_name: 'Shared-work discover employee',
      agent_key: `shared-work-discover-${agentId.slice(0, 8)}`,
      role: 'project',
      capabilities: {},
      active_projects: [],
      status: 'active',
      created_by: 'system',
      // Real Task employees commonly have no profile hat; the Task owns their runtime hat.
      hat_id: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await sql`
    INSERT INTO task (id, tenant_id, hat_id, title, assigned_agent_id, created_by_user_profile_id)
    VALUES (${sourceTaskId}::uuid, ${tenantId}::uuid, ${hatId}::uuid,
      'Shared-work source Task', ${agentId}::uuid, ${userId}::uuid)
  `.execute(db)

  await db
    .insertInto('agent_session')
    .values({
      id: sessionId,
      tenant_id: tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: sourceTaskId,
      agent_id: agentId,
      agent_loop_version: 'canonical',
      status: 'active',
      awaiting_input: false,
      lock_status: 'processing',
      session_version: 1,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      consecutive_failures: 0,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  return { hatId, agentId, sessionId }
}

async function seedRun(
  db: Kysely<Database>,
  tenantId: string,
  sessionId: string,
  toolKey: string,
  runType: string = 'task_execution'
): Promise<RunFixture> {
  const runId = randomUUID()
  const stepId = randomUUID()
  const toolCallId = `shared-work-discover-tool-call-${randomUUID()}`
  const leaseOwner = `shared-work-discover-loop-${randomUUID()}`
  const now = new Date()

  await db
    .insertInto('agent_session_run')
    .values({
      id: runId,
      session_id: sessionId,
      tenant_id: tenantId,
      run_type: runType,
      execution_mode: 'live',
      agent_loop_version: 'canonical',
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      lease_owner: leaseOwner,
      lease_expires_at: new Date(now.getTime() + 60_000),
      lease_generation: 1,
      started_at: now,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_session_step')
    .values({
      id: stepId,
      session_id: sessionId,
      run_id: runId,
      tenant_id: tenantId,
      step_index: 1,
      tool_call_id: toolCallId,
      tool_key: toolKey,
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
      created_at: now,
    } as never)
    .execute()

  return { runId, stepId, toolCallId, leaseOwner }
}

async function seedRunningToolStep(
  db: Kysely<Database>,
  input: { tenantId: string; sessionId: string; runId: string; stepIndex: number; toolKey: string }
): Promise<Pick<RunFixture, 'stepId' | 'toolCallId'>> {
  const stepId = randomUUID()
  const toolCallId = `shared-work-mutation-tool-call-${randomUUID()}`
  const now = new Date()
  await db
    .insertInto('agent_session_step')
    .values({
      id: stepId,
      tenant_id: input.tenantId,
      session_id: input.sessionId,
      run_id: input.runId,
      step_index: input.stepIndex,
      tool_call_id: toolCallId,
      tool_key: input.toolKey,
      handler_kind: 'native',
      input_json: {},
      normalized_input_json: {},
      result_json: {},
      result_status: 'success',
      status: 'running',
      started_at: now,
      latency_ms: 0,
      token_usage_input: null,
      token_usage_output: null,
      action_log_id: null,
      error_json: null,
      created_at: now,
    } as never)
    .execute()
  return { stepId, toolCallId }
}

async function seedActiveMutationRun(
  db: Kysely<Database>,
  input: { tenantId: string; employee: EmployeeFixture; toolKey: string; runType?: string }
): Promise<RunFixture> {
  const run = await seedRun(
    db,
    input.tenantId,
    input.employee.sessionId,
    input.toolKey,
    input.runType
  )
  await db
    .updateTable('agent_session')
    .set({
      status: 'active',
      lock_status: 'processing',
      active_run_id: run.runId,
      session_version: 1,
      updated_at: new Date(),
    })
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.employee.sessionId)
    .execute()
  await db
    .updateTable('agent_session_step')
    .set({ status: 'running', started_at: new Date() })
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', run.stepId)
    .execute()
  return run
}

async function executeTeamWorkTool(input: {
  tenantId: string
  userId: string
  employee: EmployeeFixture
  run: RunFixture
  stepId?: string
  toolCallId?: string
  toolName: 'team_work_claim' | 'team_work_release'
  payload: Record<string, unknown>
}): Promise<string> {
  return runWithDatabaseTenantContext(
    { tenantId: input.tenantId, userId: input.userId, tenantRole: 'admin', isPlatformAdmin: false },
    () =>
      executeCanonicalAgentTool({
        tenantId: input.tenantId,
        agentId: input.employee.agentId,
        toolName: input.toolName,
        payload: input.payload,
        runtime: {
          sessionId: input.employee.sessionId,
          runId: input.run.runId,
          stepId: input.stepId ?? input.run.stepId,
          toolCallId: input.toolCallId ?? input.run.toolCallId,
          expectedSessionVersion: 1,
          runLeaseOwner: input.run.leaseOwner,
          runLeaseGeneration: 1,
          activeHatId: input.employee.hatId,
          subprocessId: null,
        } as never,
      })
  )
}

interface BlockedBackendFixture {
  pid: number
  query: string
}

async function waitForBlockedBackends(
  db: Kysely<Database>,
  blockingPid: number,
  matches: (query: string) => boolean,
  expected: number
): Promise<BlockedBackendFixture[]> {
  const deadline = Date.now() + 5_000
  let lastMatching: BlockedBackendFixture[] = []
  while (Date.now() < deadline) {
    const { rows } = await sql<BlockedBackendFixture>`
      WITH RECURSIVE blocked_chain(pid) AS (
        SELECT activity.pid
        FROM pg_stat_activity activity
        WHERE activity.datname = current_database()
          AND ${blockingPid} = ANY(pg_blocking_pids(activity.pid))
        UNION
        SELECT activity.pid
        FROM pg_stat_activity activity
        JOIN blocked_chain blocker ON blocker.pid = ANY(pg_blocking_pids(activity.pid))
        WHERE activity.datname = current_database()
      )
      SELECT activity.pid, activity.query
      FROM pg_stat_activity activity
      JOIN blocked_chain blocked ON blocked.pid = activity.pid
      WHERE activity.pid <> pg_backend_pid()
        AND activity.state = 'active'
        AND activity.wait_event_type = 'Lock'
    `.execute(db)
    lastMatching = rows.filter((row) => matches(row.query.toLowerCase()))
    if (new Set(lastMatching.map((row) => row.pid)).size >= expected) return lastMatching
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(
    `SHARED_WORK_EXPECTED_LOCK_WAITERS_NOT_OBSERVED:${expected}:${lastMatching.length}`
  )
}

async function cancelAtPendingEventInsert(
  db: Kysely<Database>,
  attempt: () => Promise<string>
): Promise<string> {
  let releasePendingLock!: () => void
  let signalPendingLockReady!: () => void
  let pendingLockPid: number | undefined
  const pendingLockReady = new Promise<void>((resolve) => {
    signalPendingLockReady = resolve
  })
  const pendingLockRelease = new Promise<void>((resolve) => {
    releasePendingLock = resolve
  })
  const pendingTableLock = db.transaction().execute(async (trx) => {
    await sql`LOCK TABLE public.agent_session_pending_event IN SHARE MODE`.execute(trx)
    const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(trx)
    pendingLockPid = rows[0]!.pid
    signalPendingLockReady()
    await pendingLockRelease
  })
  await pendingLockReady
  let result: Promise<string> | undefined
  try {
    result = attempt()
    const [blockedInsert] = await waitForBlockedBackends(
      db,
      pendingLockPid!,
      (query) => query.startsWith('insert') && query.includes('agent_session_pending_event'),
      1
    )
    const cancellation = await sql<{ cancelled: boolean }>`
      SELECT pg_cancel_backend(${blockedInsert!.pid}) AS cancelled
    `.execute(db)
    if (cancellation.rows[0]?.cancelled !== true) {
      throw new Error('SHARED_WORK_BLOCKED_MUTATION_BACKEND_COULD_NOT_BE_CANCELLED')
    }
    return await result
  } finally {
    releasePendingLock()
    await pendingTableLock
    await result?.catch(() => undefined)
  }
}

async function discoverTeamWork(input: {
  tenantId: string
  userId: string
  employee: EmployeeFixture
  run: RunFixture
  isPlatformAdmin: boolean
}): Promise<string> {
  return runWithDatabaseTenantContext(
    {
      tenantId: input.tenantId,
      userId: input.userId,
      tenantRole: 'admin',
      isPlatformAdmin: input.isPlatformAdmin,
    },
    () =>
      executeCanonicalAgentTool({
        tenantId: input.tenantId,
        agentId: input.employee.agentId,
        toolName: 'team_work_discover',
        payload: { limit: 10 },
        runtime: {
          sessionId: input.employee.sessionId,
          runId: input.run.runId,
          stepId: input.run.stepId,
          toolCallId: input.run.toolCallId,
          expectedSessionVersion: 1,
          runLeaseOwner: input.run.leaseOwner,
          runLeaseGeneration: 1,
          activeHatId: input.employee.hatId,
        } as never,
      })
  )
}

async function seedActiveTeam(
  db: Kysely<Database>,
  tenantId: string,
  memberAgentIds: readonly string[],
  createdBy: string
): Promise<{ id: string; version: number; hash: string }> {
  const teamConfigId = randomUUID()
  const version = 1
  const hash = 'shared-work-discover-fixture-hash'
  const now = new Date()

  await db
    .insertInto('team_config')
    .values({
      id: teamConfigId,
      tenant_id: tenantId,
      version,
      status: 'active',
      hash,
      created_by: createdBy,
      created_at: now,
      activated_at: now,
    })
    .execute()

  if (memberAgentIds.length > 0) {
    await db
      .insertInto('agent_team_membership')
      .values(
        memberAgentIds.map((agentId, index) => ({
          team_config_id: teamConfigId,
          agent_id: agentId,
          is_enabled: true,
          sort_order: index,
        }))
      )
      .execute()
    await db
      .insertInto('team_routing')
      .values(
        memberAgentIds.map((agentId, index) => ({
          team_config_id: teamConfigId,
          agent_id: agentId,
          // The canonical registry has one owner per route, not one row per member/route.
          route_key: index === 0 ? 'research' : `research-peer-${index}`,
          constraints_json: {},
        }))
      )
      .execute()
  }

  return { id: teamConfigId, version, hash }
}

async function publishTeamQueueTask(
  tenantId: string,
  userId: string,
  title: string,
  status: 'todo' | 'done' = 'todo'
): Promise<string> {
  const traceId = randomUUID()
  const result = await runWithDatabaseTenantContext(
    { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false },
    () =>
      coreEngine.execute(
        {
          source: 'ui',
          lane: 'execution',
          tenant_id: tenantId,
          actor: { type: 'user', id: userId },
          raw_intent: {
            intent: 'tasks.create',
            payload: {
              title,
              status,
              ai_assignment_mode: 'team_queue',
              ai_routing_keys: [],
            },
          },
        },
        {
          traceId,
          authenticatedTenantId: tenantId,
          authenticatedUserId: userId,
          actorContext: {
            traceId,
            source: 'integration-test',
            actorType: 'user',
            actorId: userId,
            tenantId,
          },
        }
      )
  )
  if (result.execution.status !== 'executed' || !result.anchors.last_task_id) {
    throw new Error(
      `team-queue publication failed: ${JSON.stringify({
        status: result.execution.status,
        errors: result.errors,
      })}`
    )
  }
  return result.anchors.last_task_id
}

async function setTeamQueueTaskRouting(
  tenantId: string,
  userId: string,
  taskId: string,
  routingKeys: string[]
): Promise<void> {
  const traceId = randomUUID()
  const result = await runWithDatabaseTenantContext(
    { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false },
    () =>
      coreEngine.execute(
        {
          source: 'ui',
          lane: 'execution',
          tenant_id: tenantId,
          actor: { type: 'user', id: userId },
          raw_intent: {
            intent: 'tasks.update',
            payload: { task_id: taskId, ai_routing_keys: routingKeys },
          },
        },
        {
          traceId,
          authenticatedTenantId: tenantId,
          authenticatedUserId: userId,
          actorContext: {
            traceId,
            source: 'integration-test',
            actorType: 'user',
            actorId: userId,
            tenantId,
          },
        }
      )
  )
  if (result.execution.status !== 'executed') {
    throw new Error(
      `team-queue Task update failed: ${JSON.stringify({
        status: result.execution.status,
        errors: result.errors,
      })}`
    )
  }
}

async function cleanupSharedWorkDiscoverTenant(
  db: Kysely<Database>,
  tenantId: string,
  userId: string | undefined
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    // This isolated disposable fixture teardown disables product triggers so tenant cascades do
    // not trip the system-hat guard. Product writes and assertions above run with triggers active.
    await sql`SET LOCAL session_replication_role = replica`.execute(trx)
    await trx.deleteFrom('task').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_step').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_run').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('audit_revisions').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('audit_activity').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('action_log').where('tenant_id', '=', tenantId).execute()
    const teamConfigRows = await trx
      .selectFrom('team_config')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .execute()
    const teamConfigIds = teamConfigRows.map((row) => row.id)
    if (teamConfigIds.length > 0) {
      await trx.deleteFrom('team_routing').where('team_config_id', 'in', teamConfigIds).execute()
      await trx
        .deleteFrom('agent_team_membership')
        .where('team_config_id', 'in', teamConfigIds)
        .execute()
    }
    await trx.deleteFrom('team_config').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('hats').where('tenant_id', '=', tenantId).execute()
    await sql`DELETE FROM public.user_roles WHERE tenant_id = ${tenantId}::uuid`.execute(trx)
    await sql`DELETE FROM public.user_profiles WHERE tenant_id = ${tenantId}::uuid`.execute(trx)
    if (userId) {
      await sql`DELETE FROM auth.users WHERE id = ${userId}::uuid`.execute(trx)
    }
    await trx.deleteFrom('tenant').where('id', '=', tenantId).execute()
  })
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

describe('team_work_discover (E10/ACT-11) — real bounded read through the productive singleton', () => {
  let db: Kysely<Database>
  const tenantIds: string[] = []
  const userIdsByTenant = new Map<string, string>()

  beforeAll(async () => {
    db = createTestDb()
    await ensureCurrentAuditPartitions(db)
  })

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      await cleanupSharedWorkDiscoverTenant(db, tenantId, userIdsByTenant.get(tenantId))
    }
    await db.destroy()
  })

  it(`publishes and discovers only current-tenant team-queue work under the real ${runningAsRestrictedRuntimeRole ? 'sara_app' : 'admin/superuser'} runtime role`, async () => {
    const tenantId = randomUUID()
    const foreignTenantId = randomUUID()
    tenantIds.push(tenantId, foreignTenantId)
    // `db` is the admin fixture handle (`SARA_TEST_ADMIN_DATABASE_URL`) regardless of which
    // role the runtime pool under test uses — fixture setup/teardown always needs unrestricted
    // access, independent from what is being measured.
    await ensureTenant(db, tenantId)
    await ensureTenant(db, foreignTenantId)

    const tenantUserId = await seedTenantUser(db, tenantId)
    userIdsByTenant.set(tenantId, tenantUserId)
    const foreignTenantUserId = await seedTenantUser(db, foreignTenantId)
    userIdsByTenant.set(foreignTenantId, foreignTenantUserId)

    const employee = await seedEmployee(db, tenantId, tenantUserId)
    const peerEmployee = await seedEmployee(db, tenantId, tenantUserId)
    const foreignEmployee = await seedEmployee(db, foreignTenantId, foreignTenantUserId)
    const team = await seedActiveTeam(
      db,
      tenantId,
      [employee.agentId, peerEmployee.agentId],
      tenantUserId
    )
    await seedActiveTeam(db, foreignTenantId, [foreignEmployee.agentId], foreignTenantUserId)
    const localTaskId = await publishTeamQueueTask(
      tenantId,
      tenantUserId,
      'Local team-queue candidate'
    )
    const unkeyedTaskId = await publishTeamQueueTask(
      tenantId,
      tenantUserId,
      'Unkeyed team-queue candidate'
    )
    const blockedTaskId = await publishTeamQueueTask(
      tenantId,
      tenantUserId,
      'Blocked team-queue candidate'
    )
    const completedTaskId = await publishTeamQueueTask(
      tenantId,
      tenantUserId,
      'Completed team-queue candidate',
      'done'
    )
    const foreignTaskId = await publishTeamQueueTask(
      foreignTenantId,
      foreignTenantUserId,
      'Foreign team-queue candidate'
    )
    await setTeamQueueTaskRouting(tenantId, tenantUserId, blockedTaskId, ['research'])
    await setTeamQueueTaskRouting(tenantId, tenantUserId, completedTaskId, ['research'])
    await setTeamQueueTaskRouting(foreignTenantId, foreignTenantUserId, foreignTaskId, ['research'])
    await db
      .updateTable('task')
      .set({ blocked_reason: 'shared-work-discovery-fixture-blocked' })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', blockedTaskId)
      .execute()
    const publishedRows = await db
      .selectFrom('task')
      .select([
        'id',
        'tenant_id',
        'ai_assignment_mode',
        'ai_routing_keys',
        'ai_assignment_source',
        'ai_assignment_version',
      ])
      .where((eb) =>
        eb.or([
          eb.and([eb('tenant_id', '=', tenantId), eb('id', '=', localTaskId)]),
          eb.and([eb('tenant_id', '=', tenantId), eb('id', '=', unkeyedTaskId)]),
          eb.and([eb('tenant_id', '=', tenantId), eb('id', '=', blockedTaskId)]),
          eb.and([eb('tenant_id', '=', tenantId), eb('id', '=', completedTaskId)]),
          eb.and([eb('tenant_id', '=', foreignTenantId), eb('id', '=', foreignTaskId)]),
        ])
      )
      .execute()
    expect(publishedRows).toHaveLength(5)
    for (const row of publishedRows) {
      expect(row.ai_assignment_mode).toBe('team_queue')
      expect(row.ai_assignment_source).toBe('explicit')
    }
    const publishedVersions = new Map(
      publishedRows.map((row) => [row.id, Number(row.ai_assignment_version)])
    )
    expect(publishedVersions).toEqual(
      new Map([
        [localTaskId, 0],
        [unkeyedTaskId, 0],
        [blockedTaskId, 1],
        [completedTaskId, 1],
        [foreignTaskId, 1],
      ])
    )
    expect(publishedRows.find((row) => row.id === localTaskId)?.ai_routing_keys).toEqual([])
    expect(publishedRows.find((row) => row.id === unkeyedTaskId)?.ai_routing_keys).toEqual([])
    await setTeamQueueTaskRouting(tenantId, tenantUserId, localTaskId, [
      'research',
      'research-peer-1',
    ])
    const updatedLocalTask = await db
      .selectFrom('task')
      .select([
        'ai_assignment_mode',
        'ai_routing_keys',
        'ai_assignment_source',
        'ai_assignment_version',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', localTaskId)
      .executeTakeFirstOrThrow()
    expect(updatedLocalTask).toMatchObject({
      ai_assignment_mode: 'team_queue',
      ai_routing_keys: ['research', 'research-peer-1'],
      ai_assignment_source: 'explicit',
    })
    expect(Number(updatedLocalTask.ai_assignment_version)).toBe(1)
    const run = await seedRun(db, tenantId, employee.sessionId, 'team_work_discover')
    const platformAwareRun = await seedRun(db, tenantId, employee.sessionId, 'team_work_discover')

    expect(
      await db
        .selectFrom('agent')
        .select('hat_id')
        .where('id', '=', employee.agentId)
        .executeTakeFirstOrThrow()
    ).toEqual({ hat_id: null })
    const wrongHatDiscovery = JSON.parse(
      await discoverTeamWork({
        tenantId,
        userId: tenantUserId,
        employee: { ...employee, hatId: peerEmployee.hatId },
        run,
        isPlatformAdmin: false,
      })
    ) as { error_code: string; message: string }
    expect(wrongHatDiscovery.error_code).toBe('POLICY_DENIED')
    expect(wrongHatDiscovery.message).toContain('DISCOVERY_RUNTIME_FENCE_MISMATCH')

    // The productive authority reads through the ambient `getDatabase()` pool. Its normal read
    // uses a real disposable auth user with matching tenant profile/role rows; the second read
    // intentionally broadens only the RLS context so the adapter must still enforce its own
    // exact tenant predicate when a foreign row is visible to this runtime role.
    const rawResult = await discoverTeamWork({
      tenantId,
      userId: tenantUserId,
      employee,
      run,
      isPlatformAdmin: false,
    })
    // This context lets RLS expose the foreign row to the database role. The adapter must still
    // enforce its own exact tenant predicate rather than relying on RLS to hide it.
    const platformAwareRawResult = await discoverTeamWork({
      tenantId,
      userId: tenantUserId,
      employee,
      run: platformAwareRun,
      isPlatformAdmin: true,
    })

    // The version proves the adapter saw this exact current tenant's live Team Registry row.
    const parsed = JSON.parse(rawResult) as {
      team_work_candidates: Array<{
        taskRef: string
        expectedUpdatedAt: string
        expectedVersion: number
        evaluatedTeamConfigVersion: number
        eligible: boolean
        routingKeys: string[]
      }>
      evaluated_team_config_version: number
      team_config: { id: string; version: number; hash: string }
      capacity: {
        available: boolean
        active_work_count: number
        maximum_active_work: number | null
      }
    }
    const platformAwareParsed = JSON.parse(platformAwareRawResult) as typeof parsed
    expect(parsed.evaluated_team_config_version).toBe(1)
    expect(parsed.team_config).toEqual(team)
    expect(parsed.capacity).toEqual({
      available: true,
      active_work_count: 0,
      maximum_active_work: null,
    })
    expect(parsed.team_work_candidates).toHaveLength(2)
    const candidatesByRef = Object.fromEntries(
      parsed.team_work_candidates.map((candidate) => [candidate.taskRef, candidate])
    )
    expect(candidatesByRef[`task:${localTaskId}`]).toMatchObject({
      expectedVersion: 1,
      eligible: true,
      routingKeys: ['research', 'research-peer-1'],
    })
    expect(candidatesByRef[`task:${unkeyedTaskId}`]).toMatchObject({
      expectedVersion: 0,
      eligible: true,
      routingKeys: [],
    })
    const candidateRefs = parsed.team_work_candidates.map((candidate) => candidate.taskRef)
    expect(candidateRefs).not.toContain(`task:${foreignTaskId}`)
    expect(candidateRefs).not.toContain(`task:${blockedTaskId}`)
    expect(candidateRefs).not.toContain(`task:${completedTaskId}`)

    // The privileged RLS context proves tenant/status predicates are present in the query itself,
    // not supplied accidentally by row visibility. Both calls have the same authoritative result.
    expect(platformAwareParsed).toEqual(parsed)

    const localCandidate = candidatesByRef[`task:${localTaskId}`]!
    expect(localCandidate.expectedUpdatedAt).toMatch(/^\d{4}-\d\d-/)
    expect(localCandidate.evaluatedTeamConfigVersion).toBe(parsed.evaluated_team_config_version)
    const responsibilityBefore = await db
      .selectFrom('agent_work_delegation')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('delegated_work_type', '=', 'task')
      .where('delegated_work_id', '=', localTaskId)
      .execute()

    const unkeyedCandidate = candidatesByRef[`task:${unkeyedTaskId}`]!
    const rollbackRun = await seedActiveMutationRun(db, {
      tenantId,
      employee,
      toolKey: 'team_work_claim',
    })
    const rollbackPayload = {
      task_ref: `task:${unkeyedTaskId}`,
      candidate_updated_at: unkeyedCandidate.expectedUpdatedAt,
      candidate_assignment_version: unkeyedCandidate.expectedVersion,
      candidate_team_config_version: unkeyedCandidate.evaluatedTeamConfigVersion,
    }
    const wrongHatClaim = JSON.parse(
      await executeTeamWorkTool({
        tenantId,
        userId: tenantUserId,
        employee: { ...employee, hatId: peerEmployee.hatId },
        run: rollbackRun,
        toolName: 'team_work_claim',
        payload: rollbackPayload,
      })
    ) as Record<string, unknown>
    expect(wrongHatClaim.error_code).toBe('OCC_ERROR')
    const rollbackTaskBefore = await db
      .selectFrom('task')
      .select(['assigned_agent_id', 'ai_assignment_source', 'ai_assignment_version'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', unkeyedTaskId)
      .executeTakeFirstOrThrow()
    const rollbackActionIdsBefore = await db
      .selectFrom('action_log')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', employee.agentId)
      .execute()
    const claimedEventCountBefore = await db
      .selectFrom('agent_session_event')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'team.work.claimed')
      .executeTakeFirstOrThrow()
    const claimedWakeCountBefore = await db
      .selectFrom('agent_session_pending_event')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'team.work.claimed')
      .executeTakeFirstOrThrow()
    const failedTailResult = await cancelAtPendingEventInsert(db, () =>
      executeTeamWorkTool({
        tenantId,
        userId: tenantUserId,
        employee,
        run: rollbackRun,
        toolName: 'team_work_claim',
        payload: rollbackPayload,
      })
    )
    expect(JSON.parse(failedTailResult!)).not.toMatchObject({ outcome: 'claimed' })
    const rollbackTaskAfter = await db
      .selectFrom('task')
      .select(['assigned_agent_id', 'ai_assignment_source', 'ai_assignment_version'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', unkeyedTaskId)
      .executeTakeFirstOrThrow()
    expect(rollbackTaskAfter).toEqual(rollbackTaskBefore)
    expect(
      await db
        .selectFrom('action_log')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('agent_id', '=', employee.agentId)
        .execute()
    ).toEqual(rollbackActionIdsBefore)
    const claimedEventCountAfter = await db
      .selectFrom('agent_session_event')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'team.work.claimed')
      .executeTakeFirstOrThrow()
    const claimedWakeCountAfter = await db
      .selectFrom('agent_session_pending_event')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'team.work.claimed')
      .executeTakeFirstOrThrow()
    expect(Number(claimedEventCountAfter.count)).toBe(Number(claimedEventCountBefore.count))
    expect(Number(claimedWakeCountAfter.count)).toBe(Number(claimedWakeCountBefore.count))
    expect(
      await db
        .selectFrom('agent_session')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('session_type', '=', 'task')
        .where('source_entity_type', '=', 'task')
        .where('source_entity_id', '=', unkeyedTaskId)
        .where('agent_id', '=', employee.agentId)
        .where('agent_loop_version', '=', 'canonical')
        .execute()
    ).toHaveLength(0)

    // Two distinct productive source leases block on the same locked Task. Observing both actual
    // lock-waiting Postgres PIDs distinguishes this from merely racing JavaScript promises.
    const claimParticipants = [employee, peerEmployee]
    const claimRuns = await Promise.all(
      claimParticipants.map((claimant) =>
        seedActiveMutationRun(db, { tenantId, employee: claimant, toolKey: 'team_work_claim' })
      )
    )
    let releaseTaskLock!: () => void
    let signalTaskLockReady!: () => void
    const taskLockReady = new Promise<void>((resolve) => {
      signalTaskLockReady = resolve
    })
    const taskLockRelease = new Promise<void>((resolve) => {
      releaseTaskLock = resolve
    })
    let taskLockerPid: number | undefined
    const heldTaskLock = db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('task')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', localTaskId)
        .forUpdate()
        .executeTakeFirstOrThrow()
      const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(trx)
      taskLockerPid = rows[0]!.pid
      signalTaskLockReady()
      await taskLockRelease
    })
    await taskLockReady
    const claimPayload = {
      task_ref: `task:${localTaskId}`,
      candidate_updated_at: localCandidate.expectedUpdatedAt,
      candidate_assignment_version: localCandidate.expectedVersion,
      candidate_team_config_version: localCandidate.evaluatedTeamConfigVersion,
    }
    const claimAttempts = claimParticipants.map((claimant, index) =>
      executeTeamWorkTool({
        tenantId,
        userId: tenantUserId,
        employee: claimant,
        run: claimRuns[index]!,
        toolName: 'team_work_claim',
        payload: claimPayload,
      })
    )
    let raceProbeError: unknown
    try {
      const blockedTaskMutations = await waitForBlockedBackends(
        db,
        taskLockerPid!,
        (query) => query.includes('"task"') && query.includes('for update'),
        2
      )
      expect(new Set(blockedTaskMutations.map((backend) => backend.pid)).size).toBe(2)
    } catch (error) {
      raceProbeError = error
    } finally {
      releaseTaskLock()
      await heldTaskLock
    }
    const claimSettlements = await Promise.allSettled(claimAttempts)
    if (raceProbeError) throw raceProbeError
    const claimResults = claimSettlements.map((settlement) => {
      if (settlement.status === 'rejected') throw settlement.reason
      return JSON.parse(settlement.value) as Record<string, unknown>
    })
    const winnerIndex = claimResults.findIndex((result) => result.outcome === 'claimed')
    expect(winnerIndex).toBeGreaterThanOrEqual(0)
    expect(claimResults.filter((result) => result.outcome === 'claimed')).toHaveLength(1)
    const loser = claimResults[1 - winnerIndex]!
    expect(loser.error_code).toBe('OCC_ERROR')
    const winnerEmployee = claimParticipants[winnerIndex]!
    const mutationRun = claimRuns[winnerIndex]!
    const claimed = claimResults[winnerIndex]!
    expect(claimed).toMatchObject({
      outcome: 'claimed',
      task_ref: `task:${localTaskId}`,
      assigned_employee_id: winnerEmployee.agentId,
    })
    const duplicateClaim = JSON.parse(
      await executeTeamWorkTool({
        tenantId,
        userId: tenantUserId,
        employee: winnerEmployee,
        run: mutationRun,
        toolName: 'team_work_claim',
        payload: claimPayload,
      })
    ) as Record<string, unknown>
    expect(duplicateClaim).toMatchObject({
      outcome: 'already_claimed',
      action_log_id: claimed.action_log_id,
      idempotency_key: claimed.idempotency_key,
    })
    const claimActionRows = await db
      .selectFrom('action_log')
      .select(['id', 'agent_id', 'result_json'])
      .where('tenant_id', '=', tenantId)
      .where(
        'agent_id',
        'in',
        claimParticipants.map((claimant) => claimant.agentId)
      )
      .execute()
    const committedClaimIds = claimActionRows
      .filter((row) => {
        const result = row.result_json as {
          shared_work_authority?: {
            action?: { type?: string; taskTransition?: { taskRef?: string } }
          }
        }
        return (
          result.shared_work_authority?.action?.type === 'work.claim' &&
          result.shared_work_authority.action.taskTransition?.taskRef === `task:${localTaskId}`
        )
      })
      .map((row) => row.id)
    expect(committedClaimIds).toEqual([claimed.action_log_id])

    const claimedTask = await db
      .selectFrom('task')
      .select([
        'ai_assignment_mode',
        'ai_assignment_source',
        'assigned_agent_id',
        'assignee_user_profile_id',
        'ai_assignment_version',
        sql<string>`to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          'updated_at_exact'
        ),
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', localTaskId)
      .executeTakeFirstOrThrow()
    expect(claimedTask).toMatchObject({
      ai_assignment_mode: 'team_queue',
      ai_assignment_source: 'self_claim',
      assigned_agent_id: winnerEmployee.agentId,
      assignee_user_profile_id: null,
    })
    expect(Number(claimedTask.ai_assignment_version)).toBe(localCandidate.expectedVersion + 1)

    const releasePayload = {
      task_ref: `task:${localTaskId}`,
      candidate_updated_at: claimedTask.updated_at_exact,
      candidate_assignment_version: Number(claimedTask.ai_assignment_version),
      candidate_team_config_version: localCandidate.evaluatedTeamConfigVersion,
      reason_ref: 'owner_note:voluntary_release',
      preserved_partial_refs: [`artifact:partial-${localTaskId}`],
    }
    const taskSessionBeforeRelease = await db
      .selectFrom('agent_session')
      .select(['id', 'status', 'lock_status', 'session_version', 'active_run_id'])
      .select(
        sql<
          string | null
        >`CASE WHEN next_recheck_at IS NULL THEN NULL ELSE to_char(next_recheck_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END`.as(
          'next_recheck_at_exact'
        )
      )
      .select(
        sql<string>`to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          'updated_at_exact'
        )
      )
      .where('tenant_id', '=', tenantId)
      .where('session_type', '=', 'task')
      .where('source_entity_type', '=', 'task')
      .where('source_entity_id', '=', localTaskId)
      .where('agent_id', '=', winnerEmployee.agentId)
      .where('agent_loop_version', '=', 'canonical')
      .executeTakeFirstOrThrow()
    const releaseActionIdsBefore = await db
      .selectFrom('action_log')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', winnerEmployee.agentId)
      .execute()
    const releaseEventCountBefore = await db
      .selectFrom('agent_session_event')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'team.work.released')
      .executeTakeFirstOrThrow()
    const releaseWakeCountBefore = await db
      .selectFrom('agent_session_pending_event')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'team.work.released')
      .executeTakeFirstOrThrow()
    const failedReleaseStep = await seedRunningToolStep(db, {
      tenantId,
      sessionId: winnerEmployee.sessionId,
      runId: mutationRun.runId,
      stepIndex: 2,
      toolKey: 'team_work_release',
    })
    const failedRelease = JSON.parse(
      await cancelAtPendingEventInsert(db, () =>
        executeTeamWorkTool({
          tenantId,
          userId: tenantUserId,
          employee: winnerEmployee,
          run: mutationRun,
          stepId: failedReleaseStep.stepId,
          toolCallId: failedReleaseStep.toolCallId,
          toolName: 'team_work_release',
          payload: releasePayload,
        })
      )
    ) as Record<string, unknown>
    expect(failedRelease).not.toMatchObject({ outcome: 'released' })
    expect(
      await db
        .selectFrom('task')
        .select(['assigned_agent_id', 'ai_assignment_source', 'ai_assignment_version'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', localTaskId)
        .executeTakeFirstOrThrow()
    ).toMatchObject({
      assigned_agent_id: winnerEmployee.agentId,
      ai_assignment_source: 'self_claim',
      ai_assignment_version: claimedTask.ai_assignment_version,
    })
    expect(
      await db
        .selectFrom('action_log')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('agent_id', '=', winnerEmployee.agentId)
        .execute()
    ).toEqual(releaseActionIdsBefore)
    const releaseEventCountAfter = await db
      .selectFrom('agent_session_event')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'team.work.released')
      .executeTakeFirstOrThrow()
    const releaseWakeCountAfter = await db
      .selectFrom('agent_session_pending_event')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'team.work.released')
      .executeTakeFirstOrThrow()
    expect(Number(releaseEventCountAfter.count)).toBe(Number(releaseEventCountBefore.count))
    expect(Number(releaseWakeCountAfter.count)).toBe(Number(releaseWakeCountBefore.count))
    const releaseStep = await seedRunningToolStep(db, {
      tenantId,
      sessionId: winnerEmployee.sessionId,
      runId: mutationRun.runId,
      stepIndex: 3,
      toolKey: 'team_work_release',
    })
    const released = JSON.parse(
      await executeTeamWorkTool({
        tenantId,
        userId: tenantUserId,
        employee: winnerEmployee,
        run: mutationRun,
        stepId: releaseStep.stepId,
        toolCallId: releaseStep.toolCallId,
        toolName: 'team_work_release',
        payload: releasePayload,
      })
    ) as Record<string, unknown>
    expect(released).toMatchObject({
      outcome: 'released',
      task_ref: `task:${localTaskId}`,
      preserved_partial_refs: [`artifact:partial-${localTaskId}`],
    })

    const releasedTask = await db
      .selectFrom('task')
      .select([
        'ai_assignment_mode',
        'ai_assignment_source',
        'assigned_agent_id',
        'assignee_user_profile_id',
        'ai_assignment_version',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', localTaskId)
      .executeTakeFirstOrThrow()
    expect(releasedTask).toMatchObject({
      ai_assignment_mode: 'team_queue',
      ai_assignment_source: 'explicit',
      assigned_agent_id: null,
      assignee_user_profile_id: null,
    })
    expect(Number(releasedTask.ai_assignment_version)).toBe(localCandidate.expectedVersion + 2)
    expect(
      await db
        .selectFrom('agent_session')
        .select(['id', 'status', 'lock_status', 'session_version', 'active_run_id'])
        .select(
          sql<
            string | null
          >`CASE WHEN next_recheck_at IS NULL THEN NULL ELSE to_char(next_recheck_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END`.as(
            'next_recheck_at_exact'
          )
        )
        .select(
          sql<string>`to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
            'updated_at_exact'
          )
        )
        .where('tenant_id', '=', tenantId)
        .where('id', '=', taskSessionBeforeRelease.id)
        .executeTakeFirstOrThrow()
    ).toEqual(taskSessionBeforeRelease)
    const responsibilityAfter = await db
      .selectFrom('agent_work_delegation')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('delegated_work_type', '=', 'task')
      .where('delegated_work_id', '=', localTaskId)
      .execute()
    expect(responsibilityAfter).toEqual(responsibilityBefore)

    const mutationActions = await db
      .selectFrom('action_log')
      .select(['id', 'idempotency_key', 'result_json'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', [String(claimed.action_log_id), String(released.action_log_id)])
      .execute()
    expect(mutationActions).toHaveLength(2)
    const canonicalTaskSession = await db
      .selectFrom('agent_session')
      .select(['id', 'session_type', 'source_entity_type', 'source_entity_id', 'agent_id'])
      .where('tenant_id', '=', tenantId)
      .where('session_type', '=', 'task')
      .where('source_entity_type', '=', 'task')
      .where('source_entity_id', '=', localTaskId)
      .where('agent_id', '=', winnerEmployee.agentId)
      .where('agent_loop_version', '=', 'canonical')
      .execute()
    expect(canonicalTaskSession).toHaveLength(1)
    const mutationEvents = await db
      .selectFrom('agent_session_event')
      .select('event_type')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', canonicalTaskSession[0]!.id)
      .where('event_type', 'in', ['team.work.claimed', 'team.work.released'])
      .orderBy('event_type', 'asc')
      .execute()
    expect(mutationEvents.map((event) => event.event_type)).toEqual([
      'team.work.claimed',
      'team.work.released',
    ])
    const mutationWakes = await db
      .selectFrom('agent_session_pending_event')
      .select(['event_type', 'event_payload', 'processed_at'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', canonicalTaskSession[0]!.id)
      .where('event_type', 'in', ['team.work.claimed', 'team.work.released'])
      .orderBy('event_type', 'asc')
      .execute()
    expect(mutationWakes.map((event) => event.event_type)).toEqual([
      'team.work.claimed',
      'team.work.released',
    ])
    expect(
      mutationWakes.find((event) => event.event_type === 'team.work.claimed')?.processed_at
    ).toBe(null)
    expect(
      mutationWakes.find((event) => event.event_type === 'team.work.released')?.processed_at
    ).toBeInstanceOf(Date)
    expect(
      await db
        .selectFrom('agent_session_pending_event')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', canonicalTaskSession[0]!.id)
        .where('event_type', '=', 'team.work.released')
        .where('processed_at', 'is', null)
        .execute()
    ).toHaveLength(0)
    const releasedAction = mutationActions.find((action) => action.id === released.action_log_id)
    expect(releasedAction?.result_json).toMatchObject({
      shared_work_authority: {
        action: {
          taskTransition: {
            reasonRef: 'owner_note:voluntary_release',
            preservedPartialRefs: [`artifact:partial-${localTaskId}`],
          },
        },
      },
    })

    const staleStep = await seedRunningToolStep(db, {
      tenantId,
      sessionId: winnerEmployee.sessionId,
      runId: mutationRun.runId,
      stepIndex: 4,
      toolKey: 'team_work_claim',
    })
    const staleClaim = JSON.parse(
      await executeTeamWorkTool({
        tenantId,
        userId: tenantUserId,
        employee: winnerEmployee,
        run: mutationRun,
        stepId: staleStep.stepId,
        toolCallId: staleStep.toolCallId,
        toolName: 'team_work_claim',
        payload: claimPayload,
      })
    ) as { error_code: string; message: string }
    expect(staleClaim.error_code).toBe('OCC_ERROR')
    expect(staleClaim.message).toContain('TASK_VERSION_STALE')

    const foreignStep = await seedRunningToolStep(db, {
      tenantId,
      sessionId: winnerEmployee.sessionId,
      runId: mutationRun.runId,
      stepIndex: 5,
      toolKey: 'team_work_claim',
    })
    const foreignClaim = JSON.parse(
      await executeTeamWorkTool({
        tenantId,
        userId: tenantUserId,
        employee: winnerEmployee,
        run: mutationRun,
        stepId: foreignStep.stepId,
        toolCallId: foreignStep.toolCallId,
        toolName: 'team_work_claim',
        payload: {
          task_ref: `task:${foreignTaskId}`,
          candidate_updated_at: localCandidate.expectedUpdatedAt,
          candidate_assignment_version: localCandidate.expectedVersion,
          candidate_team_config_version: localCandidate.evaluatedTeamConfigVersion,
        },
      })
    ) as { error_code: string; message: string }
    expect(foreignClaim.error_code).toBe('OCC_ERROR')
    expect(foreignClaim.message).toContain('CLAIM_CONFLICT')
  }, 30_000)

  it('discovers and idempotently accepts only the exact delegation owned by the assigned employee', async () => {
    const tenantId = randomUUID()
    tenantIds.push(tenantId)
    await ensureTenant(db, tenantId)
    const tenantUserId = await seedTenantUser(db, tenantId)
    userIdsByTenant.set(tenantId, tenantUserId)
    const employee = await seedEmployee(db, tenantId, tenantUserId)
    const peerEmployee = await seedEmployee(db, tenantId, tenantUserId)
    await seedActiveTeam(db, tenantId, [employee.agentId, peerEmployee.agentId], tenantUserId)

    const parentTaskId = await publishTeamQueueTask(tenantId, tenantUserId, 'Delegation parent')
    const delegatedTaskId = await publishTeamQueueTask(tenantId, tenantUserId, 'Owned delegation')
    await db
      .updateTable('task')
      .set({ ai_assignment_mode: 'explicit', assigned_agent_id: employee.agentId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', delegatedTaskId)
      .execute()

    const delegationOrigin = await seedActiveMutationRun(db, {
      tenantId,
      employee,
      toolKey: 'team_work_claim',
    })
    const delegationId = randomUUID()
    const now = new Date()
    await sql`
      INSERT INTO public.agent_work_delegation (
        id, tenant_id, parent_work_type, parent_work_id, delegated_work_type, delegated_work_id,
        requester_employee_id, responsible_employee_id, response_owner_employee_id,
        reviewer_employee_id, objective, definition_of_done_json, expected_output_schema_json,
        context_refs_json, evidence_refs_json, mandate_scopes_json, allowed_tools_json,
        denied_tools_json, data_scopes_json, write_scopes_json, budget_json, deadline_at,
        root_delegation_id, parent_delegation_id, delegation_depth, idempotency_key,
        correlation_id, action_log_id, origin_hat_id, origin_session_id, origin_run_id,
        origin_step_id, origin_tool_call_id, policy_evidence_json, created_at
      ) VALUES (
        ${delegationId}::uuid, ${tenantId}::uuid, 'task', ${parentTaskId}::uuid,
        'task', ${delegatedTaskId}::uuid, ${employee.agentId}::uuid, ${employee.agentId}::uuid,
        ${employee.agentId}::uuid, NULL, 'Accept the assigned delegated Task',
        ${JSON.stringify([{ criterion: 'fixture complete' }])}::jsonb,
        ${JSON.stringify({ type: 'object' })}::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb,
        '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb,
        ${JSON.stringify({ inputTokens: '1000', outputTokens: '1000', toolCalls: '4', costMicros: '1000' })}::jsonb,
        ${new Date(now.getTime() + 60 * 60_000)}, ${delegationId}::uuid, NULL, 1,
        ${`shared-work-owned-${delegationId}`}, ${`shared-work-owned-${delegationId}`},
        ${randomUUID()}::uuid, ${employee.hatId}::uuid, ${employee.sessionId}::uuid,
        ${delegationOrigin.runId}::uuid, ${delegationOrigin.stepId}::uuid,
        ${delegationOrigin.toolCallId}, ${JSON.stringify({ decision: 'allow' })}::jsonb, ${now}
      )`.execute(db)

    const taskBefore = await db
      .selectFrom('task')
      .select([
        'ai_assignment_mode',
        'assigned_agent_id',
        'assignee_user_profile_id',
        'ai_assignment_source',
        'ai_assignment_version',
        sql<string>`to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          'updated_at_exact'
        ),
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', delegatedTaskId)
      .executeTakeFirstOrThrow()
    const delegationBefore = await db
      .selectFrom('agent_work_delegation')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', delegationId)
      .executeTakeFirstOrThrow()

    const discoveryRun = await seedActiveMutationRun(db, {
      tenantId,
      employee,
      toolKey: 'team_work_discover',
    })
    const discovery = JSON.parse(
      await discoverTeamWork({
        tenantId,
        userId: tenantUserId,
        employee,
        run: discoveryRun,
        isPlatformAdmin: false,
      })
    ) as {
      team_work_candidates: Array<{
        taskRef: string
        delegationId?: string
        expectedUpdatedAt: string
        expectedVersion: number
        evaluatedTeamConfigVersion: number
        eligible: boolean
      }>
    }
    const candidate = discovery.team_work_candidates.find(
      (row) => row.taskRef === `task:${delegatedTaskId}`
    )
    expect(candidate).toMatchObject({
      delegationId,
      expectedVersion: Number(taskBefore.ai_assignment_version),
      eligible: true,
    })

    const claimRun = await seedActiveMutationRun(db, {
      tenantId,
      employee,
      toolKey: 'team_work_claim',
    })
    const competingStep = await seedRunningToolStep(db, {
      tenantId,
      sessionId: employee.sessionId,
      runId: claimRun.runId,
      stepIndex: 2,
      toolKey: 'team_work_claim',
    })
    const claimPayload = {
      task_ref: candidate!.taskRef,
      candidate_updated_at: candidate!.expectedUpdatedAt,
      candidate_assignment_version: candidate!.expectedVersion,
      candidate_team_config_version: candidate!.evaluatedTeamConfigVersion,
      candidate_delegation_id: delegationId,
    }
    const [claimRaw, retryRaw] = await Promise.all([
      executeTeamWorkTool({
        tenantId,
        userId: tenantUserId,
        employee,
        run: claimRun,
        toolName: 'team_work_claim',
        payload: claimPayload,
      }),
      executeTeamWorkTool({
        tenantId,
        userId: tenantUserId,
        employee,
        run: claimRun,
        stepId: competingStep.stepId,
        toolCallId: competingStep.toolCallId,
        toolName: 'team_work_claim',
        payload: claimPayload,
      }),
    ])
    expect(JSON.parse(claimRaw)).not.toHaveProperty('error_code')
    expect(JSON.parse(retryRaw)).not.toHaveProperty('error_code')

    const taskAfter = await db
      .selectFrom('task')
      .select([
        'ai_assignment_mode',
        'assigned_agent_id',
        'assignee_user_profile_id',
        'ai_assignment_source',
        'ai_assignment_version',
        sql<string>`to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          'updated_at_exact'
        ),
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', delegatedTaskId)
      .executeTakeFirstOrThrow()
    expect(taskAfter).toEqual(taskBefore)
    expect(
      await db
        .selectFrom('agent_work_delegation')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', delegationId)
        .executeTakeFirstOrThrow()
    ).toEqual(delegationBefore)

    const journalRows = await db
      .selectFrom('action_log')
      .select(['id', 'result_json'])
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', employee.agentId)
      .execute()
    const acceptances = journalRows.filter((row) => {
      const resultJson = row.result_json as {
        shared_work_authority?: { action?: Record<string, unknown> }
      } | null
      return (
        resultJson?.shared_work_authority?.action?.claimKind === 'delegated_accept' &&
        resultJson.shared_work_authority.action.delegationId === delegationId
      )
    })
    expect(acceptances).toHaveLength(1)
    const taskSession = await db
      .selectFrom('agent_session')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('session_type', '=', 'task')
      .where('source_entity_type', '=', 'task')
      .where('source_entity_id', '=', delegatedTaskId)
      .where('agent_id', '=', employee.agentId)
      .where('agent_loop_version', '=', 'canonical')
      .executeTakeFirstOrThrow()
    expect(
      await db
        .selectFrom('agent_session_event')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', taskSession.id)
        .where('event_type', '=', 'team.work.claimed')
        .execute()
    ).toHaveLength(1)
    expect(
      await db
        .selectFrom('agent_session_pending_event')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', taskSession.id)
        .where('event_type', '=', 'team.work.claimed')
        .execute()
    ).toHaveLength(1)

    const foreignRun = await seedActiveMutationRun(db, {
      tenantId,
      employee: peerEmployee,
      toolKey: 'team_work_claim',
    })
    const foreignResult = JSON.parse(
      await executeTeamWorkTool({
        tenantId,
        userId: tenantUserId,
        employee: peerEmployee,
        run: foreignRun,
        toolName: 'team_work_claim',
        payload: claimPayload,
      })
    ) as { error_code?: string }
    expect(foreignResult.error_code).toBe('POLICY_DENIED')
    expect(
      await db
        .selectFrom('action_log')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('agent_id', '=', peerEmployee.agentId)
        .execute()
    ).toHaveLength(0)
    expect(
      await db
        .selectFrom('task')
        .select(['assigned_agent_id', 'ai_assignment_version'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', delegatedTaskId)
        .executeTakeFirstOrThrow()
    ).toMatchObject({
      assigned_agent_id: employee.agentId,
      ai_assignment_version: taskBefore.ai_assignment_version,
    })
  }, 30_000)
})
