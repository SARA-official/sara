import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { Kysely, PostgresDialect } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import type {
  CoreEngineCommand,
  CoreEngineRequestContext,
  CoreEngineResult,
} from '../../coreengine'
import { migrationSql, rollbackSql } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260713_board_core_v1'
import { boardRoutesWithDependencies } from '../../routes/boards'
import { taskBoardRoutesWithDependencies } from '../../routes/taskBoards'
import { taskRoutes } from '../../routes/tasks'
import { BoardService, type BoardScopeInput } from '../../services/BoardService'
import { TaskBoardService } from '../../services/TaskBoardService'
import { TaskService, type Task } from '../../services/TaskService'
import { OperationError } from '../../utils/errors'
import {
  BOARD_CORE_LEGACY_CONSTRAINT_NAMES,
  BOARD_CORE_REHEARSAL_FIXTURE_HASH,
  BOARD_CORE_REHEARSAL_FIXTURE_IDS as ids,
  boardCoreStableHash,
  captureBoardCoreBaseline,
  restoreBoardCoreBoardRows,
  seedBoardCoreRehearsalData,
  seedBoardCoreRehearsalFixture,
  type BoardCoreBaselineSnapshot,
} from './board-core-rehearsal-fixture'
import {
  BoardCoreRehearsalHarness,
  loadBoardCoreRehearsalConfig,
} from './board-core-rehearsal-harness'
import { rehearseBoardCoreTenantIsolation } from './board-core-tenant-isolation-rehearsal'

const poisonedGlobalDatabase = vi.hoisted(
  () =>
    new Proxy(Object.create(null) as Record<PropertyKey, never>, {
      get(_target, property) {
        throw new Error(
          `BRD1 rehearsal rejected global database access through ${String(property)}`
        )
      },
    })
)

const rehearsalRuntimeEnv = vi.hoisted(
  () =>
    new Proxy({ NODE_ENV: 'test' } as Record<string, unknown>, {
      get(target, property) {
        if (typeof property !== 'string') return undefined
        if (property in target) return target[property]
        if (
          property.endsWith('_IDS') ||
          property.endsWith('_ALLOWLIST') ||
          property.endsWith('_LANES') ||
          property.endsWith('_QUEUES') ||
          property.endsWith('_CHANNELS')
        ) {
          return []
        }
        if (
          property.endsWith('_ENABLED') ||
          property.startsWith('STRICT_') ||
          property.startsWith('CORE_ENGINE_ENFORCE_')
        ) {
          return false
        }
        return undefined
      },
    })
)

function currentV1DatabaseUrl(env: NodeJS.ProcessEnv): string {
  const rawUrl = env.TEST_DATABASE_URL
  if (!rawUrl) throw new Error('TEST_DATABASE_URL is required for the current Schema V1 phase')
  const parsed = new URL(rawUrl)
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//u, ''))
  if (
    !['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname) ||
    (parsed.port || '5432') === '54322' ||
    !/^sara_test_(?:run|rehearsal)_/u.test(databaseName)
  ) {
    throw new Error('Current Schema V1 phase requires a disposable loopback sara_test database')
  }
  return rawUrl
}

function restrictedRoleDatabaseUrl(adminDatabaseUrl: string): string {
  const parsed = new URL(adminDatabaseUrl)
  const existingOptions = parsed.searchParams.get('options')?.trim() ?? ''
  parsed.searchParams.set(
    'options',
    [existingOptions, '-c role=sara_app'].filter(Boolean).join(' ')
  )
  return parsed.toString()
}

function currentSchemaV1MigrationScripts(): string[] {
  const repositoryRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  }).trim()
  return readdirSync(resolve(repositoryRoot, 'database/migrations'))
    .filter((entry) => /^V\d+__.+\.sql$/u.test(entry))
    .sort()
}

async function captureCurrentSchemaV1MigrationHistory(client: pg.PoolClient): Promise<{
  applied_count: number
  latest_script: string | null
}> {
  const expectedScripts = currentSchemaV1MigrationScripts()
  const result = await client.query<{ script: string }>(
    `
      SELECT script
      FROM sara_migrations.flyway_schema_history
      WHERE success IS TRUE
        AND script ~ '^V[0-9]+__.+\\.sql$'
      ORDER BY installed_rank
    `
  )
  const appliedScripts = result.rows.map((row) => row.script)
  expect(appliedScripts).toEqual(expectedScripts)
  // Since the 2026-10-05 baseline a fresh database has no versioned migration until the next one
  // lands; the history must still equal the active directory exactly.
  const latestScript = appliedScripts.at(-1) ?? null
  return { applied_count: appliedScripts.length, latest_script: latestScript }
}

vi.mock('../../config/database', () => ({
  createDatabase: vi.fn(() => poisonedGlobalDatabase),
  getDatabase: vi.fn(() => poisonedGlobalDatabase),
  closeDatabase: vi.fn(async () => undefined),
}))
vi.mock('../../config/env', () => ({ env: rehearsalRuntimeEnv }))
vi.mock('../../ai-employees/registry', () => ({
  getDefaultNewTaskAgentLoopVersionId: vi.fn(() => 'v2_B'),
}))
vi.mock('../../coreengine', () => ({
  coreEngine: {
    execute: vi.fn(async () => {
      throw new Error('BRD1 rehearsal requires an injected CoreEngine executor')
    }),
  },
}))
vi.mock('../../services/AgentSessionService', () => ({ agentSessionService: {} }))
vi.mock('../../services/TaskContextService', () => ({ taskContextService: {} }))

vi.mock('../../services/logging/AuditLogService', () => ({
  auditLogService: { logMutation: vi.fn(async () => undefined) },
}))
vi.mock('../../services/logging/TelemetryService', () => ({
  telemetryService: { logConflict: vi.fn(async () => undefined) },
}))
vi.mock('../../services/ActivityEventService', () => ({
  activityEventService: { emitObjectLifecycleEventBestEffort: vi.fn(async () => undefined) },
}))
vi.mock('../../services/KnowledgeJobService', () => ({
  getKnowledgeJobService: vi.fn(() => ({
    enqueueEntityRefresh: vi.fn(async () => undefined),
  })),
}))
vi.mock('../../services/TaskRealtimeService', () => ({
  publishTaskRealtimeEvent: vi.fn(),
  taskRealtimeBus: { subscribe: vi.fn(() => () => undefined) },
}))
vi.mock('../../services/NotificationService', () => ({
  notificationService: {
    notifyTaskReviewReady: vi.fn(async () => undefined),
    resolveTaskReviewNotifications: vi.fn(async () => undefined),
  },
}))
vi.mock('../../services/prepared-metadata', () => ({
  preparedObjectRegistrationService: { registerTask: vi.fn(async () => undefined) },
}))

interface BoardCoreCatalogReport {
  board_scope_columns: string[]
  board_scope_constraints: string[]
  board_scope_indexes: string[]
  backfilled_scope_count: number
  default_scope_count: number
  rls_enabled: true
  rls_forced: true
  sara_app_policy: true
  sara_app_table_grants: true
  owned_sequence_count: 0
  physical_board_store: 'task_board'
  membership_table_absent: true
}

interface ApiEndpointSnapshot {
  status_code: number
  body: unknown
}

interface BoardApiSnapshot {
  active_list: ApiEndpointSnapshot
  all_list: ApiEndpointSnapshot
  active_detail: ApiEndpointSnapshot
  archived_detail: ApiEndpointSnapshot
  owner_options: ApiEndpointSnapshot
}

interface BoardApiSnapshotResult {
  snapshot: BoardApiSnapshot
  hash: string
}

interface BoardServiceTenantBoundaryReport {
  cross_tenant_get_hidden: true
  cross_tenant_update_rejected: true
  cross_tenant_board_scope_write_rejected: true
  cross_tenant_object_scope_write_rejected: true
  no_service_boundary_mutation: true
}

interface TaskContextRow extends pg.QueryResultRow {
  id: string
  board_id: string | null
  project_id: string | null
  initiative_id: string | null
  goal_id: string | null
  hat_id: string
}

interface RouteTaskRow {
  id: string
  parent_task_id: string | null
  contact_id: string | null
  company_id: string | null
  board_id: string | null
  project_id: string | null
  initiative_id: string | null
  goal_id: string | null
  hat_id: string
  assignee_user_profile_id: string | null
  assigned_agent_id: string | null
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  origin_proposal_id: string | null
  agent_loop_version: string
  title: string
  description: string | null
  status: string
  control_state: string
  paused_at: Date | null
  stopped_at: Date | null
  due_date: Date | null
  priority: string
  completed_at: Date | null
  tenant_id: string
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}

function requireRehearsalSourceCommit(env: NodeJS.ProcessEnv): string {
  const sourceCommit = env.SARA_BOARD_REHEARSAL_SOURCE_COMMIT ?? ''
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) {
    throw new Error(
      'SARA_BOARD_REHEARSAL_SOURCE_COMMIT must be exactly 40 lowercase hexadecimal characters'
    )
  }

  const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  }).trim()
  if (gitHead !== sourceCommit) {
    throw new Error('SARA_BOARD_REHEARSAL_SOURCE_COMMIT must equal the checked-out Git HEAD')
  }

  const trackedStatus = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=no'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  }).trim()
  if (trackedStatus) {
    throw new Error('BRD1 rehearsal requires a clean tracked Git worktree')
  }
  return sourceCommit
}

function adminPool(connectionString: string, max = 2): pg.Pool {
  return new pg.Pool({
    connectionString,
    max,
    statement_timeout: 30_000,
    query_timeout: 35_000,
    lock_timeout: 5_000,
    idle_in_transaction_session_timeout: 30_000,
  })
}

function tenantAppConnectionString(
  connectionString: string,
  tenantId: string,
  applicationName: string
): string {
  const parsed = new URL(connectionString)
  const existingOptions = parsed.searchParams.get('options')?.trim() ?? ''
  const tenantOptions = [
    existingOptions,
    `-c app.tenant_id=${tenantId}`,
    '-c app.user_id=1a000000-0000-4000-8000-000000000002',
    '-c app.tenant_role=admin',
    '-c app.is_platform_admin=false',
  ]
    .filter(Boolean)
    .join(' ')
  parsed.searchParams.set('options', tenantOptions)
  parsed.searchParams.set('application_name', applicationName)
  return parsed.toString()
}

function tenantAppPool(
  connectionString: string,
  tenantId: string,
  applicationName = 'brd1-board-service',
  max = 2
): pg.Pool {
  return adminPool(tenantAppConnectionString(connectionString, tenantId, applicationName), max)
}

async function executeReviewedSql(client: pg.PoolClient, statement: string): Promise<void> {
  await client.query('BEGIN')
  try {
    await client.query(statement)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

async function expectPgFailure(
  expectedCode: string,
  action: () => Promise<unknown>
): Promise<void> {
  let failure: unknown
  try {
    await action()
  } catch (error) {
    failure = error
  }
  expect(failure).toMatchObject({ code: expectedCode })
}

function expectExactBaseline(
  actual: BoardCoreBaselineSnapshot,
  baseline: BoardCoreBaselineSnapshot
): void {
  expect(actual.hash).toBe(baseline.hash)
  expect(actual.component_hashes).toEqual(baseline.component_hashes)
  expect(actual.canonical).toEqual(baseline.canonical)
}

async function expectBoardScopeAbsent(client: pg.PoolClient): Promise<void> {
  const result = await client.query<{
    board_scope: string | null
    validation_function: string | null
    touch_function: string | null
  }>(`
    SELECT
      to_regclass('public.board_scope')::text AS board_scope,
      to_regprocedure('public.board_scope_validate_object_type_v1()')::text AS validation_function,
      to_regprocedure('public.board_scope_touch_updated_at_v1()')::text AS touch_function
  `)
  expect(result.rows).toEqual([
    { board_scope: null, validation_function: null, touch_function: null },
  ])
}

async function inspectBoardCoreCatalog(client: pg.PoolClient): Promise<BoardCoreCatalogReport> {
  const columns = await client.query<{ column_name: string }>(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'board_scope'
    ORDER BY ordinal_position
  `)
  const expectedColumns = [
    'id',
    'tenant_id',
    'board_id',
    'scope_type',
    'mode',
    'scope_object_ref_id',
    'include_descendants',
    'is_default_creation_context',
    'sort_order',
    'created_at',
    'updated_at',
  ]
  expect(columns.rows.map((row) => row.column_name)).toEqual(expectedColumns)

  const constraints = await client.query<{ name: string; definition: string }>(`
    SELECT conname AS name, pg_get_constraintdef(oid) AS definition
    FROM pg_constraint
    WHERE conrelid = 'public.board_scope'::regclass
    ORDER BY conname
  `)
  const byConstraint = new Map(constraints.rows.map((row) => [row.name, row.definition]))
  expect([...byConstraint.keys()]).toEqual(
    expect.arrayContaining([
      'board_scope_pkey',
      'board_scope_tenant_id_unique',
      'board_scope_identity_unique',
      'board_scope_board_tenant_fkey',
      'board_scope_object_ref_tenant_fkey',
      'board_scope_type_check',
      'board_scope_mode_check',
      'board_scope_default_include_check',
      'board_scope_sort_order_check',
    ])
  )
  expect(byConstraint.get('board_scope_board_tenant_fkey')).toMatch(
    /FOREIGN KEY \(board_id, tenant_id\) REFERENCES task_board\(id, tenant_id\)/
  )
  expect(byConstraint.get('board_scope_object_ref_tenant_fkey')).toMatch(
    /FOREIGN KEY \(tenant_id, scope_object_ref_id\) REFERENCES object_ref\(tenant_id, id\)/
  )

  const indexes = await client.query<{ indexname: string; indexdef: string }>(`
    SELECT indexname, indexdef
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'board_scope'
    ORDER BY indexname
  `)
  const byIndex = new Map(indexes.rows.map((row) => [row.indexname, row.indexdef]))
  expect([...byIndex.keys()]).toEqual(
    expect.arrayContaining([
      'idx_board_scope_one_default',
      'idx_board_scope_board_order',
      'idx_board_scope_object_boards',
    ])
  )
  expect(byIndex.get('idx_board_scope_one_default')).toContain(
    'WHERE (is_default_creation_context = true)'
  )

  const security = await client.query<{
    relrowsecurity: boolean
    relforcerowsecurity: boolean
  }>(`
    SELECT relrowsecurity, relforcerowsecurity
    FROM pg_class
    WHERE oid = 'public.board_scope'::regclass
  `)
  expect(security.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }])

  const policy = await client.query<{
    policy_name: string
    command: string
    sara_app_role: boolean
    using_expression: string | null
    check_expression: string | null
  }>(`
    SELECT
      policyname AS policy_name,
      cmd AS command,
      'sara_app' = ANY(roles) AS sara_app_role,
      qual AS using_expression,
      with_check AS check_expression
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'board_scope'
  `)
  expect(policy.rows).toHaveLength(1)
  expect(policy.rows[0]).toMatchObject({
    policy_name: 'sara_app_tenant_isolation',
    command: 'ALL',
    sara_app_role: true,
  })
  expect(policy.rows[0]?.using_expression).toContain('app_can_access_tenant(tenant_id)')
  expect(policy.rows[0]?.check_expression).toContain('app_can_access_tenant(tenant_id)')

  const grants = await client.query<{
    can_select: boolean
    can_insert: boolean
    can_update: boolean
    can_delete: boolean
    can_truncate: boolean
  }>(`
    SELECT
      has_table_privilege('sara_app', 'public.board_scope', 'SELECT') AS can_select,
      has_table_privilege('sara_app', 'public.board_scope', 'INSERT') AS can_insert,
      has_table_privilege('sara_app', 'public.board_scope', 'UPDATE') AS can_update,
      has_table_privilege('sara_app', 'public.board_scope', 'DELETE') AS can_delete,
      has_table_privilege('sara_app', 'public.board_scope', 'TRUNCATE') AS can_truncate
  `)
  expect(grants.rows).toEqual([
    {
      can_select: true,
      can_insert: true,
      can_update: true,
      can_delete: true,
      can_truncate: false,
    },
  ])

  const functionGrants = await client.query<{
    app_can_validate: boolean
    app_can_touch: boolean
    public_can_validate: boolean
    public_can_touch: boolean
  }>(`
    SELECT
      has_function_privilege(
        'sara_app',
        'public.board_scope_validate_object_type_v1()',
        'EXECUTE'
      ) AS app_can_validate,
      has_function_privilege(
        'sara_app',
        'public.board_scope_touch_updated_at_v1()',
        'EXECUTE'
      ) AS app_can_touch,
      EXISTS (
        SELECT 1
        FROM pg_proc AS procedure,
          LATERAL aclexplode(
            COALESCE(procedure.proacl, acldefault('f', procedure.proowner))
          ) AS privilege
        WHERE procedure.oid = 'public.board_scope_validate_object_type_v1()'::regprocedure
          AND privilege.grantee = 0
          AND privilege.privilege_type = 'EXECUTE'
      ) AS public_can_validate,
      EXISTS (
        SELECT 1
        FROM pg_proc AS procedure,
          LATERAL aclexplode(
            COALESCE(procedure.proacl, acldefault('f', procedure.proowner))
          ) AS privilege
        WHERE procedure.oid = 'public.board_scope_touch_updated_at_v1()'::regprocedure
          AND privilege.grantee = 0
          AND privilege.privilege_type = 'EXECUTE'
      ) AS public_can_touch
  `)
  expect(functionGrants.rows).toEqual([
    {
      app_can_validate: true,
      app_can_touch: true,
      public_can_validate: false,
      public_can_touch: false,
    },
  ])

  const triggers = await client.query<{ name: string; enabled: string }>(`
    SELECT tgname AS name, tgenabled AS enabled
    FROM pg_trigger
    WHERE tgrelid = 'public.board_scope'::regclass
      AND NOT tgisinternal
    ORDER BY tgname
  `)
  expect(triggers.rows).toEqual([
    { name: 'board_scope_set_updated_at', enabled: 'O' },
    { name: 'board_scope_validate_object_type', enabled: 'O' },
  ])

  const additiveBoundary = await client.query<{
    board_table: string | null
    membership_table: string | null
    owned_sequence_count: number
  }>(`
    SELECT
      to_regclass('public.board')::text AS board_table,
      to_regclass('public.board_membership')::text AS membership_table,
      (
        SELECT count(*)::integer
        FROM pg_class AS sequence
        JOIN pg_depend AS dependency ON dependency.objid = sequence.oid
        WHERE sequence.relkind = 'S'
          AND dependency.refobjid = 'public.board_scope'::regclass
      ) AS owned_sequence_count
  `)
  expect(additiveBoundary.rows).toEqual([
    { board_table: null, membership_table: null, owned_sequence_count: 0 },
  ])

  const scopes = await client.query<{
    tenant_id: string
    board_id: string
    scope_type: string
    is_default_creation_context: boolean
  }>(`
    SELECT
      tenant_id::text,
      board_id::text,
      scope_type,
      is_default_creation_context
    FROM public.board_scope
    ORDER BY tenant_id, board_id, scope_type
  `)
  expect(scopes.rows).toHaveLength(4)
  expect(scopes.rows.every((row) => row.is_default_creation_context)).toBe(true)
  expect(scopes.rows.map((row) => row.scope_type).sort()).toEqual([
    'goal',
    'goal',
    'initiative',
    'initiative',
  ])

  await expectPgFailure('23505', () =>
    client.query(
      `
        INSERT INTO public.board_scope (
          tenant_id, board_id, scope_type, scope_object_ref_id,
          is_default_creation_context, sort_order
        ) VALUES ($1::uuid, $2::uuid, 'initiative', $3::uuid, TRUE, 5)
      `,
      [ids.tenantA, ids.boardAInitiative, ids.refInitiativeA2]
    )
  )
  await expectPgFailure('23514', () =>
    client.query(
      `
        INSERT INTO public.board_scope (
          tenant_id, board_id, scope_type, scope_object_ref_id,
          is_default_creation_context, sort_order
        ) VALUES ($1::uuid, $2::uuid, 'goal', $3::uuid, FALSE, 6)
      `,
      [ids.tenantA, ids.boardAInitiative, ids.refInitiativeA2]
    )
  )
  await client.query(
    `
      INSERT INTO public.board_scope (
        tenant_id, board_id, scope_type, scope_object_ref_id,
        is_default_creation_context, sort_order
      ) VALUES ($1::uuid, $2::uuid, 'initiative', $3::uuid, FALSE, 5)
    `,
    [ids.tenantA, ids.boardAInitiative, ids.refInitiativeA2]
  )
  const multipleScopes = await client.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM public.board_scope WHERE board_id = $1::uuid`,
    [ids.boardAInitiative]
  )
  expect(multipleScopes.rows).toEqual([{ count: 2 }])
  await client.query(
    'DELETE FROM public.board_scope WHERE board_id = $1::uuid AND scope_object_ref_id = $2::uuid',
    [ids.boardAInitiative, ids.refInitiativeA2]
  )

  return {
    board_scope_columns: expectedColumns,
    board_scope_constraints: [...byConstraint.keys()],
    board_scope_indexes: [...byIndex.keys()],
    backfilled_scope_count: scopes.rows.length,
    default_scope_count: scopes.rows.filter((row) => row.is_default_creation_context).length,
    rls_enabled: true,
    rls_forced: true,
    sara_app_policy: true,
    sara_app_table_grants: true,
    owned_sequence_count: 0,
    physical_board_store: 'task_board',
    membership_table_absent: true,
  }
}

async function taskContext(client: pg.PoolClient, taskId: string): Promise<TaskContextRow> {
  const result = await client.query<TaskContextRow>(
    `
      SELECT
        id::text,
        board_id::text,
        project_id::text,
        initiative_id::text,
        goal_id::text,
        hat_id::text
      FROM public.task
      WHERE id = $1::uuid
    `,
    [taskId]
  )
  expect(result.rows).toHaveLength(1)
  return result.rows[0]!
}

function serializeRouteTask(row: RouteTaskRow): Task {
  return {
    id: row.id,
    parent_task_id: row.parent_task_id,
    person_id: row.contact_id,
    contact_id: row.contact_id,
    company_id: row.company_id,
    assignee_user_profile_id: row.assignee_user_profile_id,
    assigned_agent_id: row.assigned_agent_id,
    created_by_user_profile_id: row.created_by_user_profile_id,
    created_by_agent_id: row.created_by_agent_id,
    opened_by_type: null,
    opened_by_label: null,
    opened_by_avatar_url: null,
    opened_by_subtitle: null,
    board_id: row.board_id,
    goal_id: row.goal_id,
    project_id: row.project_id,
    initiative_id: row.initiative_id,
    hat_id: row.hat_id,
    origin_proposal_id: row.origin_proposal_id,
    agent_loop_version: row.agent_loop_version,
    title: row.title,
    description: row.description,
    status: row.status,
    control_state: row.control_state,
    paused_at: row.paused_at?.toISOString() ?? null,
    stopped_at: row.stopped_at?.toISOString() ?? null,
    due_date: row.due_date?.toISOString() ?? null,
    priority: row.priority,
    completed_at: row.completed_at?.toISOString() ?? null,
    tenant_id: row.tenant_id,
    subtask_total: 0,
    completed_subtask_count: 0,
    child_task_count: 0,
    comment_count: 0,
    ai_employee_active: false,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    deleted_at: row.deleted_at?.toISOString() ?? null,
  }
}

function taskCoreSuccess(taskId: string, traceId: string): CoreEngineResult {
  return {
    status: 'success',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: 'Task updated.',
    gate: 'instant',
    anchors: {
      last_task_id: taskId,
      last_entity_refs: [{ entity_type: 'task', entity_id: taskId }],
    },
    schema_version: 'board-rehearsal',
    schema_hash: 'a'.repeat(64),
    execution: { status: 'executed', mutation_count: 1 },
    system_actions: [],
    links: [{ type: 'task', id: taskId }],
    errors: [],
    trace_id: traceId,
  }
}

async function rehearsalAuthenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  request.tenantId = ids.tenantA
  request.tenantRole = 'admin'
  request.user = {
    id: '1a000000-0000-4000-8000-000000000003',
    email: 'board-rehearsal@example.invalid',
    tenant_id: ids.tenantA,
    tenant_role: 'admin',
    role: 'admin',
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeApiValue(value: unknown, key?: string): unknown {
  if (key === 'created_at' || key === 'updated_at' || key === 'archived_at') {
    return value === null ? null : '<timestamp>'
  }
  if (Array.isArray(value)) {
    const normalized = value.map((item) => normalizeApiValue(item))
    if (normalized.every((item) => isRecord(item) && typeof item.id === 'string')) {
      return [...normalized].sort((left, right) =>
        String((left as Record<string, unknown>).id).localeCompare(
          String((right as Record<string, unknown>).id)
        )
      )
    }
    return normalized
  }
  if (!isRecord(value)) return value
  const normalizedScopeId =
    typeof value.board_id === 'string' &&
    typeof value.scope_type === 'string' &&
    typeof value.scope_object_id === 'string'
      ? `<scope:${value.board_id}:${value.scope_type}:${value.scope_object_id}>`
      : null
  return Object.fromEntries(
    Object.entries(value).map(([entryKey, entryValue]) => [
      entryKey,
      entryKey === 'id' && normalizedScopeId
        ? normalizedScopeId
        : normalizeApiValue(entryValue, entryKey),
    ])
  )
}

async function captureApiEndpoint(app: FastifyInstance, url: string): Promise<ApiEndpointSnapshot> {
  const response = await app.inject({ method: 'GET', url })
  return {
    status_code: response.statusCode,
    body: normalizeApiValue(response.json()),
  }
}

function endpointBodyArray(endpoint: ApiEndpointSnapshot): Array<Record<string, unknown>> {
  expect(endpoint.status_code).toBe(200)
  expect(Array.isArray(endpoint.body)).toBe(true)
  return endpoint.body as Array<Record<string, unknown>>
}

function endpointBodyRecord(endpoint: ApiEndpointSnapshot): Record<string, unknown> {
  expect(endpoint.status_code).toBe(200)
  expect(isRecord(endpoint.body)).toBe(true)
  return endpoint.body as Record<string, unknown>
}

async function captureBoardApiSnapshot(
  app: FastifyInstance,
  prefix: '/api/boards' | '/api/task-boards'
): Promise<BoardApiSnapshotResult> {
  const snapshot: BoardApiSnapshot = {
    active_list: await captureApiEndpoint(app, `${prefix}?include_archived=false`),
    all_list: await captureApiEndpoint(app, `${prefix}?include_archived=true`),
    active_detail: await captureApiEndpoint(app, `${prefix}/${ids.boardAInitiative}`),
    archived_detail: await captureApiEndpoint(app, `${prefix}/${ids.boardAArchived}`),
    owner_options: await captureApiEndpoint(app, `${prefix}/owner-options`),
  }

  expect(endpointBodyArray(snapshot.active_list)).toHaveLength(3)
  expect(endpointBodyArray(snapshot.all_list)).toHaveLength(4)
  expect(endpointBodyRecord(snapshot.active_detail).id).toBe(ids.boardAInitiative)
  expect(endpointBodyRecord(snapshot.archived_detail).id).toBe(ids.boardAArchived)
  const ownerOptions = endpointBodyRecord(snapshot.owner_options)
  expect(ownerOptions.initiatives).toEqual(expect.any(Array))
  expect(ownerOptions.goals).toEqual(expect.any(Array))
  expect(ownerOptions.initiatives as unknown[]).toHaveLength(2)
  expect(ownerOptions.goals as unknown[]).toHaveLength(1)

  return { snapshot, hash: boardCoreStableHash(snapshot) }
}

function routeScopeToServiceInput(value: unknown): BoardScopeInput {
  if (!isRecord(value)) {
    throw new OperationError('Board scope payload is invalid', 'VALIDATION_ERROR', 400)
  }
  return {
    scopeType: value.scope_type as BoardScopeInput['scopeType'],
    mode: value.mode as BoardScopeInput['mode'],
    scopeObjectId: value.scope_object_id as string,
    includeDescendants: value.include_descendants as boolean,
    isDefaultCreationContext: value.is_default_creation_context as boolean,
    sortOrder: value.sort_order as number,
  }
}

function boardMutationResult(board: Record<string, unknown>, traceId: string): CoreEngineResult {
  const id = String(board.id)
  return {
    status: 'success',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: 'Board mutation completed.',
    gate: 'instant',
    data: [{ board }],
    anchors: {
      last_entity_refs: [{ entity_type: 'board', entity_id: id }],
    },
    schema_version: 'board-rehearsal',
    schema_hash: 'b'.repeat(64),
    execution: { status: 'executed', mutation_count: 1 },
    system_actions: [],
    links: [{ type: 'board', id }],
    errors: [],
    trace_id: traceId,
  }
}

function boardMutationFailure(error: unknown, traceId: string): CoreEngineResult {
  const operationError =
    error instanceof OperationError
      ? error
      : new OperationError('Board mutation failed', 'INTERNAL_ERROR', 500)
  return {
    status: 'failed',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: operationError.message,
    gate: 'instant',
    data: [],
    anchors: { last_entity_refs: [] },
    schema_version: 'board-rehearsal',
    schema_hash: 'b'.repeat(64),
    execution: { status: 'error', mutation_count: 0 },
    system_actions: [],
    links: [],
    errors: [
      {
        code: operationError.code,
        message: operationError.message,
        details: operationError,
      },
    ],
    trace_id: traceId,
  }
}

function createBoardCoreExecute(service: BoardService) {
  return vi.fn(
    async (
      command: CoreEngineCommand,
      context: CoreEngineRequestContext
    ): Promise<CoreEngineResult> => {
      const traceId = context.traceId ?? 'board-rehearsal-board-route'
      try {
        expect(command.tenant_id).toBe(ids.tenantA)
        const rawIntent = command.raw_intent
        if (!isRecord(rawIntent) || typeof rawIntent.intent !== 'string') {
          throw new OperationError('Board intent is invalid', 'VALIDATION_ERROR', 400)
        }
        const payload = isRecord(rawIntent.payload) ? rawIntent.payload : {}
        let board
        switch (rawIntent.intent) {
          case 'boards.create':
            board = await service.create({
              tenantId: command.tenant_id,
              name: String(payload.name),
              description:
                payload.description === undefined
                  ? undefined
                  : (payload.description as string | null),
              scopes: Array.isArray(payload.scopes)
                ? payload.scopes.map(routeScopeToServiceInput)
                : [],
            })
            break
          case 'boards.update':
            board = await service.update(String(payload.board_id), command.tenant_id, {
              name: payload.name as string | undefined,
              description: payload.description as string | null | undefined,
              defaultScope:
                payload.default_scope === null
                  ? null
                  : payload.default_scope === undefined
                    ? undefined
                    : routeScopeToServiceInput(payload.default_scope),
            })
            break
          case 'boards.scopes.replace':
            await service.replaceScopes(
              String(payload.board_id),
              command.tenant_id,
              Array.isArray(payload.scopes) ? payload.scopes.map(routeScopeToServiceInput) : []
            )
            board = await service.get(String(payload.board_id), command.tenant_id, {
              includeArchived: true,
            })
            if (!board) throw new OperationError('Task board not found', 'NOT_FOUND', 404)
            break
          case 'boards.archive':
            board = await service.archive(String(payload.board_id), command.tenant_id)
            break
          default:
            throw new OperationError('Unsupported Board intent', 'VALIDATION_ERROR', 400)
        }
        return boardMutationResult(board as unknown as Record<string, unknown>, traceId)
      } catch (error) {
        return boardMutationFailure(error, traceId)
      }
    }
  )
}

async function withBoardApi<T>(
  appDatabaseUrl: string,
  includeCanonicalRoutes: boolean,
  action: (context: {
    app: FastifyInstance
    boardService: BoardService
    coreExecute: ReturnType<typeof createBoardCoreExecute>
  }) => Promise<T>
): Promise<T> {
  const pool = tenantAppPool(appDatabaseUrl, ids.tenantA, 'brd1-board-routes')
  const database = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
  const boardService = new BoardService(database)
  const legacyService = new TaskBoardService(boardService)
  const coreExecute = createBoardCoreExecute(boardService)
  const app = Fastify({ logger: false })

  try {
    if (includeCanonicalRoutes) {
      await app.register(
        boardRoutesWithDependencies({
          boardService,
          coreEngine: { execute: coreExecute },
          authenticate: rehearsalAuthenticate,
        }),
        { prefix: '/api/boards' }
      )
    }
    await app.register(
      taskBoardRoutesWithDependencies({
        boardService: legacyService,
        coreEngine: { execute: coreExecute },
        authenticate: rehearsalAuthenticate,
      }),
      { prefix: '/api/task-boards' }
    )
    await app.ready()
    return await action({ app, boardService, coreExecute })
  } finally {
    try {
      await app.close()
    } finally {
      await database.destroy()
    }
  }
}

function boardIds(snapshot: BoardApiSnapshotResult): string[] {
  return endpointBodyArray(snapshot.snapshot.all_list)
    .map((board) => String(board.id))
    .sort()
}

async function expectSinglePhysicalBoardRows(
  client: pg.PoolClient,
  expectedIds: string[]
): Promise<void> {
  const rows = await client.query<{ id: string; count: number }>(
    `
      SELECT id::text, count(*)::integer AS count
      FROM public.task_board
      WHERE tenant_id = $1::uuid
        AND id = ANY($2::uuid[])
      GROUP BY id
      ORDER BY id
    `,
    [ids.tenantA, expectedIds]
  )
  expect(rows.rows).toEqual(expectedIds.map((id) => ({ id, count: 1 })))
  const additiveBoundary = await client.query<{ canonical_table: string | null }>(
    `SELECT to_regclass('public.board')::text AS canonical_table`
  )
  expect(additiveBoundary.rows).toEqual([{ canonical_table: null }])
}

async function rehearseCurrentBoardRoutes(
  appDatabaseUrl: string,
  adminClient: pg.PoolClient,
  baseline: BoardCoreBaselineSnapshot,
  legacyOnlySnapshot: BoardApiSnapshotResult
) {
  return withBoardApi(appDatabaseUrl, true, async ({ app, coreExecute }) => {
    const legacyWithCanonicalRoutes = await captureBoardApiSnapshot(app, '/api/task-boards')
    expect(legacyWithCanonicalRoutes.hash).toBe(legacyOnlySnapshot.hash)
    expect(legacyWithCanonicalRoutes.snapshot).toEqual(legacyOnlySnapshot.snapshot)

    const canonical = await captureBoardApiSnapshot(app, '/api/boards')
    const legacyIds = boardIds(legacyWithCanonicalRoutes)
    const canonicalIds = boardIds(canonical)
    expect(canonicalIds).toEqual(legacyIds)
    await expectSinglePhysicalBoardRows(adminClient, canonicalIds)

    const canonicalReplacement = await app.inject({
      method: 'PUT',
      url: `/api/boards/${ids.boardAUnowned}/scopes`,
      payload: {
        scopes: [
          {
            scope_type: 'initiative',
            mode: 'include',
            scope_object_id: ids.initiativeA1,
            include_descendants: false,
            is_default_creation_context: false,
            sort_order: 0,
          },
          {
            scope_type: 'goal',
            mode: 'include',
            scope_object_id: ids.goalA1,
            include_descendants: false,
            is_default_creation_context: true,
            sort_order: 1,
          },
        ],
      },
    })
    expect(canonicalReplacement.statusCode).toBe(200)
    const canonicalReplacementBody = canonicalReplacement.json() as Record<string, unknown>
    expect(canonicalReplacementBody.id).toBe(ids.boardAUnowned)
    expect(canonicalReplacementBody.scopes as unknown[]).toHaveLength(2)

    const legacyProjection = await app.inject({
      method: 'GET',
      url: `/api/task-boards/${ids.boardAUnowned}`,
    })
    expect(legacyProjection.statusCode).toBe(200)
    expect(legacyProjection.json()).toMatchObject({
      id: ids.boardAUnowned,
      owner_type: 'goal',
      initiative_id: ids.initiativeA1,
      goal_id: ids.goalA1,
      hat_id: ids.hatA1,
    })

    const legacyMutation = await app.inject({
      method: 'PATCH',
      url: `/api/task-boards/${ids.boardAUnowned}`,
      payload: {
        owner_type: 'initiative',
        initiative_id: ids.initiativeA2,
        goal_id: null,
      },
    })
    expect(legacyMutation.statusCode).toBe(200)
    expect(legacyMutation.json()).toMatchObject({
      id: ids.boardAUnowned,
      owner_type: 'initiative',
      initiative_id: ids.initiativeA2,
      goal_id: null,
      hat_id: ids.hatA2,
    })

    const canonicalProjection = await app.inject({
      method: 'GET',
      url: `/api/boards/${ids.boardAUnowned}`,
    })
    expect(canonicalProjection.statusCode).toBe(200)
    const canonicalScopes = (canonicalProjection.json() as { scopes: unknown[] }).scopes as Array<
      Record<string, unknown>
    >
    expect(canonicalScopes).toHaveLength(3)
    expect(canonicalScopes.filter((scope) => scope.is_default_creation_context)).toEqual([
      expect.objectContaining({
        scope_type: 'initiative',
        scope_object_id: ids.initiativeA2,
      }),
    ])

    const canonicalRestore = await app.inject({
      method: 'PUT',
      url: `/api/boards/${ids.boardAUnowned}/scopes`,
      payload: { scopes: [] },
    })
    expect(canonicalRestore.statusCode).toBe(200)
    expect(canonicalRestore.json()).toMatchObject({
      id: ids.boardAUnowned,
      owner_type: 'none',
      initiative_id: null,
      goal_id: null,
      hat_id: null,
      scopes: [],
    })
    await restoreBoardCoreBoardRows(adminClient, baseline)

    const restoredLegacy = await captureBoardApiSnapshot(app, '/api/task-boards')
    const restoredCanonical = await captureBoardApiSnapshot(app, '/api/boards')
    expect(restoredLegacy).toEqual(legacyWithCanonicalRoutes)
    expect(restoredCanonical).toEqual(canonical)
    expect(coreExecute).toHaveBeenCalledTimes(3)
    await expectSinglePhysicalBoardRows(adminClient, canonicalIds)

    return {
      legacy_only_hash: legacyOnlySnapshot.hash,
      legacy_with_canonical_routes_hash: legacyWithCanonicalRoutes.hash,
      canonical_hash: canonical.hash,
      restored_legacy_hash: restoredLegacy.hash,
      restored_canonical_hash: restoredCanonical.hash,
      endpoint_statuses: {
        legacy_active_list: legacyWithCanonicalRoutes.snapshot.active_list.status_code,
        legacy_all_list: legacyWithCanonicalRoutes.snapshot.all_list.status_code,
        legacy_active_detail: legacyWithCanonicalRoutes.snapshot.active_detail.status_code,
        legacy_archived_detail: legacyWithCanonicalRoutes.snapshot.archived_detail.status_code,
        legacy_owner_options: legacyWithCanonicalRoutes.snapshot.owner_options.status_code,
        canonical_active_list: canonical.snapshot.active_list.status_code,
        canonical_all_list: canonical.snapshot.all_list.status_code,
        canonical_active_detail: canonical.snapshot.active_detail.status_code,
        canonical_archived_detail: canonical.snapshot.archived_detail.status_code,
        canonical_owner_options: canonical.snapshot.owner_options.status_code,
        canonical_scope_replace: canonicalReplacement.statusCode,
        legacy_update: legacyMutation.statusCode,
        canonical_restore: canonicalRestore.statusCode,
      },
      physical_id_convergence: true as const,
    }
  })
}

async function rehearseLegacyOnlyBoardRoutes(
  appDatabaseUrl: string,
  adminClient: pg.PoolClient,
  baseline: BoardCoreBaselineSnapshot,
  legacyOnlySnapshot: BoardApiSnapshotResult
) {
  return withBoardApi(appDatabaseUrl, false, async ({ app, coreExecute }) => {
    const legacyOnly = await captureBoardApiSnapshot(app, '/api/task-boards')
    expect(legacyOnly).toEqual(legacyOnlySnapshot)

    const canonicalNotMounted = await app.inject({ method: 'GET', url: '/api/boards' })
    expect(canonicalNotMounted.statusCode).toBe(404)

    const representableMutation = await app.inject({
      method: 'PATCH',
      url: `/api/task-boards/${ids.boardAUnowned}`,
      payload: {
        name: 'A Unowned rollback mutation',
        owner_type: 'initiative',
        initiative_id: ids.initiativeA1,
        goal_id: null,
      },
    })
    expect(representableMutation.statusCode).toBe(200)
    expect(representableMutation.json()).toMatchObject({
      id: ids.boardAUnowned,
      name: 'A Unowned rollback mutation',
      owner_type: 'initiative',
      initiative_id: ids.initiativeA1,
      goal_id: null,
    })

    const routeRestore = await app.inject({
      method: 'PATCH',
      url: `/api/task-boards/${ids.boardAUnowned}`,
      payload: {
        name: 'A Unowned',
        description: null,
        owner_type: 'none',
        initiative_id: null,
        goal_id: null,
      },
    })
    expect(routeRestore.statusCode).toBe(200)
    expect(routeRestore.json()).toMatchObject({
      id: ids.boardAUnowned,
      name: 'A Unowned',
      owner_type: 'none',
      initiative_id: null,
      goal_id: null,
      hat_id: null,
    })
    await restoreBoardCoreBoardRows(adminClient, baseline)

    const restoredSchemaDownLegacy = await captureBoardApiSnapshot(app, '/api/task-boards')
    expect(restoredSchemaDownLegacy).toEqual(legacyOnlySnapshot)
    expect(coreExecute).toHaveBeenCalledTimes(2)
    await expectSinglePhysicalBoardRows(adminClient, boardIds(legacyOnly))

    return {
      legacy_hash: legacyOnly.hash,
      restored_legacy_hash: restoredSchemaDownLegacy.hash,
      endpoint_statuses: {
        active_list: legacyOnly.snapshot.active_list.status_code,
        all_list: legacyOnly.snapshot.all_list.status_code,
        active_detail: legacyOnly.snapshot.active_detail.status_code,
        archived_detail: legacyOnly.snapshot.archived_detail.status_code,
        owner_options: legacyOnly.snapshot.owner_options.status_code,
        canonical_not_mounted: canonicalNotMounted.statusCode,
        representable_legacy_update: representableMutation.statusCode,
        legacy_restore: routeRestore.statusCode,
      },
      physical_id_convergence: true as const,
    }
  })
}

async function captureServiceBoundaryState(client: pg.PoolClient): Promise<unknown> {
  const boards = await client.query(
    `
      SELECT
        id::text,
        tenant_id::text,
        name,
        description,
        owner_type,
        initiative_id::text,
        goal_id::text,
        hat_id::text,
        archived_at::text,
        created_at::text,
        updated_at::text
      FROM public.task_board
      WHERE id = ANY($1::uuid[])
      ORDER BY id
    `,
    [[ids.boardAUnowned, ids.boardBInitiative]]
  )
  const scopes = await client.query(
    `
      SELECT
        id::text,
        tenant_id::text,
        board_id::text,
        scope_type,
        mode,
        scope_object_ref_id::text,
        include_descendants,
        is_default_creation_context,
        sort_order,
        created_at::text,
        updated_at::text
      FROM public.board_scope
      WHERE board_id = ANY($1::uuid[])
      ORDER BY board_id, sort_order, id
    `,
    [[ids.boardAUnowned, ids.boardBInitiative]]
  )
  return { boards: boards.rows, scopes: scopes.rows }
}

async function expectServiceNotFound(action: () => Promise<unknown>): Promise<void> {
  let failure: unknown
  try {
    await action()
  } catch (error) {
    failure = error
  }
  expect(failure).toBeInstanceOf(OperationError)
  expect(failure).toMatchObject({ code: 'NOT_FOUND' })
}

async function rehearseBoardServiceTenantBoundary(
  appDatabaseUrl: string,
  adminClient: pg.PoolClient
): Promise<BoardServiceTenantBoundaryReport> {
  const pool = tenantAppPool(appDatabaseUrl, ids.tenantA, 'brd1-service-tenant-boundary')
  const database = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
  const service = new BoardService(database)
  const before = await captureServiceBoundaryState(adminClient)

  try {
    expect(
      await service.get(ids.boardBInitiative, ids.tenantA, { includeArchived: true })
    ).toBeNull()
    await expectServiceNotFound(() =>
      service.update(ids.boardBInitiative, ids.tenantA, {
        name: 'Tenant boundary mutation must not persist',
      })
    )
    await expectServiceNotFound(() =>
      service.replaceScopes(ids.boardBInitiative, ids.tenantA, [
        {
          scopeType: 'initiative',
          scopeObjectId: ids.initiativeB1,
          mode: 'include',
          isDefaultCreationContext: true,
          sortOrder: 0,
        },
      ])
    )
    await expectServiceNotFound(() =>
      service.replaceScopes(ids.boardAUnowned, ids.tenantA, [
        {
          scopeType: 'initiative',
          scopeObjectId: ids.initiativeB1,
          mode: 'include',
          isDefaultCreationContext: true,
          sortOrder: 0,
        },
      ])
    )
    expect(await captureServiceBoundaryState(adminClient)).toEqual(before)
    return {
      cross_tenant_get_hidden: true,
      cross_tenant_update_rejected: true,
      cross_tenant_board_scope_write_rejected: true,
      cross_tenant_object_scope_write_rejected: true,
      no_service_boundary_mutation: true,
    }
  } finally {
    await database.destroy()
  }
}

async function rehearseTaskRouteContextStability(
  appDatabaseUrl: string,
  adminClient: pg.PoolClient
): Promise<void> {
  const pool = tenantAppPool(appDatabaseUrl, ids.tenantA, 'brd1-task-route')
  const database = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
  const realTaskService = new TaskService(database)
  const realTaskUpdate = vi.spyOn(realTaskService, 'update')
  const coreExecute = vi.fn(
    async (
      command: CoreEngineCommand,
      context: CoreEngineRequestContext
    ): Promise<CoreEngineResult> => {
      const rawIntent = command.raw_intent as {
        intent?: string
        payload?: { task_id?: string; board_id?: string | null }
      }
      expect(rawIntent.intent).toBe('tasks.update')
      expect(command.tenant_id).toBe(ids.tenantA)
      const taskId = rawIntent.payload?.task_id
      if (!taskId) throw new Error('Task CoreEngine stub requires task_id')
      await realTaskService.update(
        taskId,
        { boardId: rawIntent.payload?.board_id },
        context.actorContext,
        command.tenant_id
      )
      return taskCoreSuccess(taskId, context.traceId ?? 'board-rehearsal-task-route')
    }
  )
  const routeTaskPort = {
    async getTaskForTenant(taskId: string, tenantId: string): Promise<Task | null> {
      const row = await database
        .selectFrom('task')
        .selectAll()
        .where('id', '=', taskId)
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      return row ? serializeRouteTask(row as unknown as RouteTaskRow) : null
    },
  }
  const app = Fastify({ logger: false })

  try {
    await app.register(
      async (server) => {
        await taskRoutes(server, {
          boardContextUpdate: {
            taskService: routeTaskPort,
            coreEngine: { execute: coreExecute },
            authenticate: rehearsalAuthenticate,
          },
        })
      },
      { prefix: '/api/tasks' }
    )

    const baseline = await taskContext(adminClient, ids.taskAUnassignedMissingRef)
    expect(baseline.board_id).toBeNull()
    const headers = {
      'x-test-user-id': '1a000000-0000-4000-8000-000000000003',
      'x-trace-id': '1a000000-0000-4000-8000-000000000004',
    }
    const assignment = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${ids.taskAUnassignedMissingRef}`,
      headers,
      payload: { board_id: ids.boardAUnowned },
    })
    expect(assignment.statusCode, assignment.body).toBe(200)
    expect(assignment.json()).toMatchObject({
      id: ids.taskAUnassignedMissingRef,
      board_id: ids.boardAUnowned,
      project_id: baseline.project_id,
      initiative_id: baseline.initiative_id,
      goal_id: baseline.goal_id,
      hat_id: baseline.hat_id,
    })
    const assigned = await taskContext(adminClient, ids.taskAUnassignedMissingRef)
    expect({ ...assigned, board_id: baseline.board_id }).toEqual(baseline)

    const removal = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${ids.taskAUnassignedMissingRef}`,
      headers,
      payload: { board_id: null },
    })
    expect(removal.statusCode, removal.body).toBe(200)
    expect(removal.json()).toMatchObject({
      id: ids.taskAUnassignedMissingRef,
      board_id: null,
      project_id: baseline.project_id,
      initiative_id: baseline.initiative_id,
      goal_id: baseline.goal_id,
      hat_id: baseline.hat_id,
    })
    expect(await taskContext(adminClient, ids.taskAUnassignedMissingRef)).toEqual(baseline)
    expect(coreExecute).toHaveBeenCalledTimes(2)
    expect(realTaskUpdate).toHaveBeenCalledTimes(2)
  } finally {
    try {
      await app.close()
    } finally {
      await database.destroy()
    }
  }
}

async function waitForBackendLock(
  observer: pg.Client,
  backendPid: number,
  label: string
): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const waiting = await observer.query<{ count: number }>(
      `
        SELECT count(*)::integer AS count
        FROM pg_locks
        WHERE pid = $1
          AND granted = FALSE
      `,
      [backendPid]
    )
    if ((waiting.rows[0]?.count ?? 0) > 0) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(
    `Timed out waiting for ${label} backend ${backendPid} to block on the Board row lock`
  )
}

async function rehearseConcurrentScopeReplacement(appDatabaseUrl: string): Promise<void> {
  const blockerName = 'brd1-scope-blocker'
  const firstName = 'brd1-scope-replacement-first'
  const secondName = 'brd1-scope-replacement-second'
  const blocker = new pg.Client({
    connectionString: tenantAppConnectionString(appDatabaseUrl, ids.tenantA, blockerName),
    statement_timeout: 30_000,
    query_timeout: 35_000,
    lock_timeout: 5_000,
    idle_in_transaction_session_timeout: 30_000,
  })
  const firstPool = tenantAppPool(appDatabaseUrl, ids.tenantA, firstName, 1)
  const secondPool = tenantAppPool(appDatabaseUrl, ids.tenantA, secondName, 1)
  const firstDatabase = new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: firstPool,
    }),
  })
  const secondDatabase = new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: secondPool,
    }),
  })
  const firstService = new BoardService(firstDatabase)
  const secondService = new BoardService(secondDatabase)
  let blockerConnected = false
  let blockerTransactionOpen = false
  let firstReplacement: Promise<unknown> | null = null
  let secondReplacement: Promise<unknown> | null = null
  let destroyFailure: unknown

  try {
    await blocker.connect()
    blockerConnected = true
    await blocker.query('BEGIN')
    blockerTransactionOpen = true
    await blocker.query(
      `
        SELECT id
        FROM public.task_board
        WHERE id = $1::uuid
          AND tenant_id = $2::uuid
        FOR UPDATE
      `,
      [ids.boardAUnowned, ids.tenantA]
    )
    const [firstBackend, secondBackend] = await Promise.all([
      firstPool.query<{ pid: number }>('SELECT pg_backend_pid()::integer AS pid'),
      secondPool.query<{ pid: number }>('SELECT pg_backend_pid()::integer AS pid'),
    ])
    const firstBackendPid = firstBackend.rows[0]?.pid
    const secondBackendPid = secondBackend.rows[0]?.pid
    expect(firstBackendPid).toEqual(expect.any(Number))
    expect(secondBackendPid).toEqual(expect.any(Number))

    let firstSettled = false
    firstReplacement = firstService.replaceScopes(ids.boardAUnowned, ids.tenantA, [
      {
        scopeType: 'initiative',
        scopeObjectId: ids.initiativeA1,
        mode: 'include',
        isDefaultCreationContext: true,
        sortOrder: 0,
      },
      {
        scopeType: 'initiative',
        scopeObjectId: ids.initiativeA2,
        mode: 'include',
        sortOrder: 1,
      },
    ])
    void firstReplacement.then(
      () => {
        firstSettled = true
      },
      () => {
        firstSettled = true
      }
    )
    await waitForBackendLock(blocker, firstBackendPid!, firstName)
    expect(firstSettled).toBe(false)

    let secondSettled = false
    secondReplacement = secondService.replaceScopes(ids.boardAUnowned, ids.tenantA, [
      {
        scopeType: 'goal',
        scopeObjectId: ids.goalA1,
        mode: 'include',
        isDefaultCreationContext: true,
        sortOrder: 0,
      },
    ])
    void secondReplacement.then(
      () => {
        secondSettled = true
      },
      () => {
        secondSettled = true
      }
    )
    await waitForBackendLock(blocker, secondBackendPid!, secondName)
    expect(firstSettled).toBe(false)
    expect(secondSettled).toBe(false)

    await blocker.query('COMMIT')
    blockerTransactionOpen = false
    await firstReplacement
    await secondReplacement

    const finalScopes = await secondService.listScopes(ids.boardAUnowned, ids.tenantA)
    expect(finalScopes).toHaveLength(1)
    expect(finalScopes[0]).toMatchObject({
      scopeType: 'goal',
      scopeObjectId: ids.goalA1,
      isDefaultCreationContext: true,
      sortOrder: 0,
    })
    const projection = await blocker.query<{
      owner_type: string
      initiative_id: string | null
      goal_id: string | null
      hat_id: string | null
    }>(
      `
        SELECT owner_type, initiative_id::text, goal_id::text, hat_id::text
        FROM public.task_board
        WHERE id = $1::uuid
      `,
      [ids.boardAUnowned]
    )
    expect(projection.rows).toEqual([
      {
        owner_type: 'goal',
        initiative_id: ids.initiativeA1,
        goal_id: ids.goalA1,
        hat_id: ids.hatA1,
      },
    ])

    expect(await secondService.replaceScopes(ids.boardAUnowned, ids.tenantA, [])).toEqual([])
  } finally {
    try {
      if (blockerTransactionOpen) await blocker.query('ROLLBACK')
    } finally {
      await Promise.allSettled(
        [firstReplacement, secondReplacement].filter(
          (replacement): replacement is Promise<unknown> => replacement !== null
        )
      )
      const destroyed = await Promise.allSettled([
        firstDatabase.destroy(),
        secondDatabase.destroy(),
      ])
      if (blockerConnected) await blocker.end()
      const destroyResult = destroyed.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      )
      if (destroyResult) destroyFailure = destroyResult.reason
    }
  }
  if (destroyFailure) throw destroyFailure
}

async function rehearseBoardServiceBehavior(
  appDatabaseUrl: string,
  adminClient: pg.PoolClient
): Promise<void> {
  const pool = tenantAppPool(appDatabaseUrl, ids.tenantA)
  const database = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
  const service = new BoardService(database)
  const taskService = new TaskService(database)
  let createdTaskId: string | null = null

  try {
    const existingContext = await taskContext(adminClient, ids.taskAAssigned)

    const firstScopes = await service.replaceScopes(ids.boardAUnowned, ids.tenantA, [
      {
        scopeType: 'initiative',
        scopeObjectId: ids.initiativeA1,
        mode: 'include',
        isDefaultCreationContext: true,
        sortOrder: 0,
      },
      {
        scopeType: 'initiative',
        scopeObjectId: ids.initiativeA2,
        mode: 'include',
        sortOrder: 1,
      },
      {
        scopeType: 'goal',
        scopeObjectId: ids.goalA1,
        mode: 'include',
        sortOrder: 2,
      },
    ])
    expect(firstScopes).toHaveLength(3)
    expect(firstScopes.filter((scope) => scope.isDefaultCreationContext)).toHaveLength(1)

    const initiativeProjection = await adminClient.query<{
      owner_type: string
      initiative_id: string | null
      goal_id: string | null
      hat_id: string | null
    }>(
      `
        SELECT owner_type, initiative_id::text, goal_id::text, hat_id::text
        FROM public.task_board
        WHERE id = $1::uuid
      `,
      [ids.boardAUnowned]
    )
    expect(initiativeProjection.rows).toEqual([
      {
        owner_type: 'initiative',
        initiative_id: ids.initiativeA1,
        goal_id: null,
        hat_id: ids.hatA1,
      },
    ])
    expect(await taskContext(adminClient, ids.taskAAssigned)).toEqual(existingContext)

    const goalScopes = await service.replaceScopes(ids.boardAUnowned, ids.tenantA, [
      {
        scopeType: 'initiative',
        scopeObjectId: ids.initiativeA1,
        mode: 'include',
        sortOrder: 0,
      },
      {
        scopeType: 'initiative',
        scopeObjectId: ids.initiativeA2,
        mode: 'include',
        sortOrder: 1,
      },
      {
        scopeType: 'goal',
        scopeObjectId: ids.goalA1,
        mode: 'include',
        isDefaultCreationContext: true,
        sortOrder: 2,
      },
    ])
    expect(goalScopes.filter((scope) => scope.isDefaultCreationContext)).toEqual([
      expect.objectContaining({ scopeType: 'goal', scopeObjectId: ids.goalA1 }),
    ])

    const creationContext = await service.getTaskContextForBoard(
      database,
      ids.boardAUnowned,
      ids.tenantA
    )
    expect(creationContext).toMatchObject({
      boardId: ids.boardAUnowned,
      ownerType: 'goal',
      initiativeId: ids.initiativeA1,
      goalId: ids.goalA1,
      hatId: ids.hatA1,
    })
    const createdTask = await taskService.create({
      tenantId: ids.tenantA,
      title: 'BRD1 one-time default derivation',
      boardId: ids.boardAUnowned,
    })
    createdTaskId = createdTask.id
    expect(createdTask).toMatchObject({
      board_id: creationContext.boardId,
      project_id: creationContext.projectId,
      initiative_id: creationContext.initiativeId,
      goal_id: creationContext.goalId,
      hat_id: creationContext.hatId,
    })
    const createdContext = await taskContext(adminClient, createdTaskId)
    const createdTimeline = await adminClient.query<{
      task_id: string
      event_type: string
    }>(
      `
        SELECT task_id::text, event_type
        FROM public.timeline_event
        WHERE task_id = $1::uuid
        ORDER BY created_at, id
      `,
      [createdTaskId]
    )
    expect(createdTimeline.rows).toEqual([{ task_id: createdTaskId, event_type: 'task.created' }])

    await service.replaceScopes(ids.boardAUnowned, ids.tenantA, [
      {
        scopeType: 'initiative',
        scopeObjectId: ids.initiativeA1,
        mode: 'include',
        sortOrder: 0,
      },
      {
        scopeType: 'initiative',
        scopeObjectId: ids.initiativeA2,
        mode: 'include',
        isDefaultCreationContext: true,
        sortOrder: 1,
      },
      {
        scopeType: 'goal',
        scopeObjectId: ids.goalA1,
        mode: 'include',
        sortOrder: 2,
      },
    ])
    expect(await taskContext(adminClient, createdTaskId)).toEqual(createdContext)
    expect(await taskContext(adminClient, ids.taskAAssigned)).toEqual(existingContext)
    const nextCreationContext = await service.getTaskContextForBoard(
      database,
      ids.boardAUnowned,
      ids.tenantA
    )
    expect(nextCreationContext).toMatchObject({
      ownerType: 'initiative',
      initiativeId: ids.initiativeA2,
      goalId: null,
      hatId: ids.hatA2,
    })

    expect(await service.replaceScopes(ids.boardAUnowned, ids.tenantA, [])).toEqual([])
    const restoredBoard = await adminClient.query<{
      owner_type: string
      initiative_id: string | null
      goal_id: string | null
      hat_id: string | null
    }>(
      `
        SELECT owner_type, initiative_id::text, goal_id::text, hat_id::text
        FROM public.task_board
        WHERE id = $1::uuid
      `,
      [ids.boardAUnowned]
    )
    expect(restoredBoard.rows).toEqual([
      { owner_type: 'none', initiative_id: null, goal_id: null, hat_id: null },
    ])
  } finally {
    try {
      if (createdTaskId) {
        await adminClient.query('DELETE FROM public.timeline_event WHERE task_id = $1::uuid', [
          createdTaskId,
        ])
        await adminClient.query('DELETE FROM public.task WHERE id = $1::uuid', [createdTaskId])
      }
    } finally {
      await database.destroy()
    }
  }
}

describe('BRD1 disposable Board core migration rehearsal', () => {
  it('proves BRD1 compatibility and current Schema V1 route behavior on their real schemas', async () => {
    const startedAt = Date.now()
    const sourceCommit = requireRehearsalSourceCommit(process.env)
    const config = loadBoardCoreRehearsalConfig(process.env)
    const harness = new BoardCoreRehearsalHarness(config)

    const result = await harness.run(async ({ config: runConfig, manifest }) => {
      expect(manifest.run_id).toBe(runConfig.runId)
      expect(manifest.database_name).toBe(runConfig.target.databaseName)
      expect(manifest.database_name).toMatch(/^sara_board_rehearsal_[a-z0-9_]+$/)

      const pool = adminPool(runConfig.migrationDatabaseUrl)
      const currentDatabaseUrl = currentV1DatabaseUrl(process.env)
      const currentPool = adminPool(currentDatabaseUrl)
      let client: pg.PoolClient | null = null
      let currentClient: pg.PoolClient | null = null
      try {
        client = await pool.connect()
        const databaseIdentity = await client.query<{
          current_database: string
          current_user: string
        }>(
          'SELECT current_database()::text AS current_database, current_user::text AS current_user'
        )
        expect(databaseIdentity.rows[0]?.current_database).toBe(manifest.database_name)
        expect(databaseIdentity.rows[0]?.current_user).not.toBe('sara_app')

        await seedBoardCoreRehearsalFixture(client)
        const baseline = await captureBoardCoreBaseline(client)
        const checkpointHashes = {
          before: baseline.hash,
          first_apply: '',
          second_apply: '',
          schema_down: '',
          reapply: '',
          final_down: '',
          double_down: '',
        }
        expect(baseline.canonical.boards).toHaveLength(8)
        expect(baseline.canonical.tasks).toHaveLength(6)
        expect(baseline.canonical.timeline_events).toEqual([])
        expect(baseline.canonical.object_ref_classification).toEqual({
          missing_live_task_refs: 1,
          deleted_live_task_refs: 0,
          stale_active_task_refs: 1,
        })
        expect(baseline.canonical.legacy_constraints).toEqual(
          BOARD_CORE_LEGACY_CONSTRAINT_NAMES.map((name) =>
            expect.objectContaining({ name, validated: false })
          )
        )
        expect(
          baseline.canonical.legacy_privileges.find((entry) => entry.table_name === 'task')
        ).toMatchObject({ can_select: true, can_insert: true, can_update: true })

        await executeReviewedSql(client, migrationSql)
        const firstApply = await captureBoardCoreBaseline(client)
        expectExactBaseline(firstApply, baseline)
        checkpointHashes.first_apply = firstApply.hash
        await executeReviewedSql(client, migrationSql)
        const secondApply = await captureBoardCoreBaseline(client)
        expectExactBaseline(secondApply, baseline)
        checkpointHashes.second_apply = secondApply.hash
        const catalog = await inspectBoardCoreCatalog(client)
        expect(catalog.backfilled_scope_count).toBe(4)

        await executeReviewedSql(client, rollbackSql)
        await expectBoardScopeAbsent(client)
        const schemaDown = await captureBoardCoreBaseline(client)
        expectExactBaseline(schemaDown, baseline)
        checkpointHashes.schema_down = schemaDown.hash

        await executeReviewedSql(client, migrationSql)
        await executeReviewedSql(client, migrationSql)
        const reapply = await captureBoardCoreBaseline(client)
        expectExactBaseline(reapply, baseline)
        checkpointHashes.reapply = reapply.hash
        expect((await inspectBoardCoreCatalog(client)).backfilled_scope_count).toBe(4)

        await executeReviewedSql(client, rollbackSql)
        await expectBoardScopeAbsent(client)
        const finalDown = await captureBoardCoreBaseline(client)
        expectExactBaseline(finalDown, baseline)
        checkpointHashes.final_down = finalDown.hash

        await executeReviewedSql(client, rollbackSql)
        await expectBoardScopeAbsent(client)
        const doubleDown = await captureBoardCoreBaseline(client)
        expectExactBaseline(doubleDown, baseline)
        checkpointHashes.double_down = doubleDown.hash

        const historicalFinalBaseline = await captureBoardCoreBaseline(client)
        expectExactBaseline(historicalFinalBaseline, baseline)
        expect(Object.values(checkpointHashes)).toEqual(
          Array.from({ length: Object.keys(checkpointHashes).length }, () => baseline.hash)
        )

        currentClient = await currentPool.connect()
        const currentDatabaseIdentity = await currentClient.query<{
          current_database: string
          current_user: string
        }>(
          'SELECT current_database()::text AS current_database, current_user::text AS current_user'
        )
        const expectedCurrentDatabase = decodeURIComponent(
          new URL(currentDatabaseUrl).pathname.replace(/^\//u, '')
        )
        expect(currentDatabaseIdentity.rows[0]?.current_database).toBe(expectedCurrentDatabase)
        expect(currentDatabaseIdentity.rows[0]?.current_database).toBe(
          process.env.SARA_TEST_DATABASE_NAME
        )
        expect(currentDatabaseIdentity.rows[0]?.current_database).toMatch(/^sara_test_/u)
        expect(currentDatabaseIdentity.rows[0]?.current_user).not.toBe('sara_app')
        const currentSchemaV1Migrations =
          await captureCurrentSchemaV1MigrationHistory(currentClient)
        await seedBoardCoreRehearsalData(currentClient)
        const currentHeadBaseline = await captureBoardCoreBaseline(currentClient)
        const currentAppDatabaseUrl = restrictedRoleDatabaseUrl(currentDatabaseUrl)

        const legacyOnlySnapshot = await withBoardApi(
          currentAppDatabaseUrl,
          false,
          async ({ app, coreExecute }) => {
            const snapshot = await captureBoardApiSnapshot(app, '/api/task-boards')
            expect(coreExecute).not.toHaveBeenCalled()
            return snapshot
          }
        )

        const boardApi = await rehearseCurrentBoardRoutes(
          currentAppDatabaseUrl,
          currentClient,
          currentHeadBaseline,
          legacyOnlySnapshot
        )
        expectExactBaseline(await captureBoardCoreBaseline(currentClient), currentHeadBaseline)
        const legacyOnlyBoardApi = await rehearseLegacyOnlyBoardRoutes(
          currentAppDatabaseUrl,
          currentClient,
          currentHeadBaseline,
          legacyOnlySnapshot
        )
        expectExactBaseline(await captureBoardCoreBaseline(currentClient), currentHeadBaseline)

        const tenantIsolation = await rehearseBoardCoreTenantIsolation(currentAppDatabaseUrl)
        expect(tenantIsolation).toMatchObject({
          restricted_role: 'sara_app',
          no_context_board_count: 0,
          no_context_scope_count: 0,
          own_scope_write_verified: true,
          cross_tenant_board_write_rejected: true,
          cross_tenant_scope_read_hidden: true,
          cross_tenant_scope_write_rejected: true,
          cross_tenant_reference_rejected: true,
        })
        await restoreBoardCoreBoardRows(currentClient, currentHeadBaseline)
        expectExactBaseline(await captureBoardCoreBaseline(currentClient), currentHeadBaseline)

        const serviceTenantBoundary = await rehearseBoardServiceTenantBoundary(
          currentAppDatabaseUrl,
          currentClient
        )
        await restoreBoardCoreBoardRows(currentClient, currentHeadBaseline)
        expectExactBaseline(await captureBoardCoreBaseline(currentClient), currentHeadBaseline)

        await rehearseBoardServiceBehavior(currentAppDatabaseUrl, currentClient)
        await restoreBoardCoreBoardRows(currentClient, currentHeadBaseline)
        expectExactBaseline(await captureBoardCoreBaseline(currentClient), currentHeadBaseline)
        await rehearseTaskRouteContextStability(currentAppDatabaseUrl, currentClient)
        await restoreBoardCoreBoardRows(currentClient, currentHeadBaseline)
        expectExactBaseline(await captureBoardCoreBaseline(currentClient), currentHeadBaseline)
        await rehearseConcurrentScopeReplacement(currentAppDatabaseUrl)
        await restoreBoardCoreBoardRows(currentClient, currentHeadBaseline)
        const currentFinalBaseline = await captureBoardCoreBaseline(currentClient)
        expectExactBaseline(currentFinalBaseline, currentHeadBaseline)

        return {
          schema: 'sara.board.rehearsal-result.v1' as const,
          source_commit: sourceCommit,
          run_id: manifest.run_id,
          database_name: manifest.database_name,
          cluster_fingerprint: manifest.cluster_fingerprint,
          baseline_hash: baseline.hash,
          baseline_component_hashes: baseline.component_hashes,
          checkpoint_hashes: checkpointHashes,
          fixture_hash: BOARD_CORE_REHEARSAL_FIXTURE_HASH,
          migration_hash: boardCoreStableHash(migrationSql),
          rollback_hash: boardCoreStableHash(rollbackSql),
          catalog,
          current_schema_v1_migrations: currentSchemaV1Migrations,
          board_api: boardApi,
          legacy_only_board_api: legacyOnlyBoardApi,
          tenant_isolation: tenantIsolation,
          service_tenant_boundary: serviceTenantBoundary,
          task_service_create_default_context: true as const,
          task_route_context_stability: true as const,
          concurrent_scope_replacement: true as const,
          historical_final_baseline_hash: historicalFinalBaseline.hash,
          current_head_baseline_hash: currentHeadBaseline.hash,
          final_baseline_hash: currentFinalBaseline.hash,
          passed: true as const,
        }
      } finally {
        currentClient?.release()
        await currentPool.end()
        client?.release()
        await pool.end()
      }
    })

    expect(result.value.passed).toBe(true)
    expect(result.value.historical_final_baseline_hash).toBe(result.value.baseline_hash)
    expect(result.value.final_baseline_hash).toBe(result.value.current_head_baseline_hash)
    expect(result.manifest.run_id).toBe(config.runId)
    expect(result.teardown).toMatchObject({
      run_id: config.runId,
      database_name: config.target.databaseName,
      cluster_fingerprint: result.manifest.cluster_fingerprint,
      database_dropped: true,
      database_absence_verified: true,
    })

    const capturedAt = new Date().toISOString()
    const durationMs = Date.now() - startedAt
    process.stdout.write(
      `${JSON.stringify({
        schema: 'sara.board.rehearsal-evidence.v1',
        source_commit: sourceCommit,
        captured_at: capturedAt,
        duration_ms: durationMs,
        test_count: 1,
        run_id: result.value.run_id,
        database_name: result.value.database_name,
        cluster_fingerprint: result.value.cluster_fingerprint,
        provisioner_manifest: result.manifest,
        hashes: {
          fixture: result.value.fixture_hash,
          migration: result.value.migration_hash,
          rollback: result.value.rollback_hash,
          historical_baseline: result.value.baseline_hash,
          historical_final_baseline: result.value.historical_final_baseline_hash,
          current_head_baseline: result.value.current_head_baseline_hash,
          current_final_baseline: result.value.final_baseline_hash,
        },
        current_schema_v1_migrations: result.value.current_schema_v1_migrations,
        baseline_component_hashes: result.value.baseline_component_hashes,
        checkpoint_hashes: result.value.checkpoint_hashes,
        api_hashes: {
          legacy_only: result.value.board_api.legacy_only_hash,
          legacy_with_canonical_routes: result.value.board_api.legacy_with_canonical_routes_hash,
          current_canonical: result.value.board_api.canonical_hash,
          legacy_only_routes: result.value.legacy_only_board_api.legacy_hash,
        },
        api_results: {
          current: result.value.board_api.endpoint_statuses,
          legacy_only: result.value.legacy_only_board_api.endpoint_statuses,
          physical_id_convergence:
            result.value.board_api.physical_id_convergence &&
            result.value.legacy_only_board_api.physical_id_convergence,
        },
        catalog: result.value.catalog,
        tenant_isolation: result.value.tenant_isolation,
        service_tenant_boundary: result.value.service_tenant_boundary,
        behavior_results: {
          task_service_create_default_context: result.value.task_service_create_default_context,
          task_route_context_stability: result.value.task_route_context_stability,
          concurrent_scope_replacement: result.value.concurrent_scope_replacement,
        },
        teardown: result.teardown,
        passed: result.value.passed,
      })}\n`
    )
  }, 180_000)
})
