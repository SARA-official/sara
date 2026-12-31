import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { requireDraftMigrationTestDatabaseUrl } from '../../tests/heartbeat/test-fixtures'

const draftPath = resolve(
  __dirname,
  '../../../../../docs/agent0826/draft-sql/DRAFT_agent_shared_work_claim_v1.sql'
)

const ids = {
  tenantA: randomUUID(),
  tenantB: randomUUID(),
  agentA: randomUUID(),
  agentB: randomUUID(),
  taskA: randomUUID(),
  taskB: randomUUID(),
  hatA: randomUUID(),
  hatB: randomUUID(),
  runtimeUser: randomUUID(),
}

interface TaskSecurityShape {
  owner: string
  row_security: boolean
  force_row_security: boolean
}

interface TaskPolicyShape {
  policyname: string
  permissive: string
  roles: string[]
  cmd: string
  qual: string | null
  with_check: string | null
}

describe('P19 shared-work DRAFT PostgreSQL contract', () => {
  let client: pg.Client
  let beforeSecurity: TaskSecurityShape[]
  let beforePolicies: TaskPolicyShape[]

  beforeAll(async () => {
    client = new pg.Client({ connectionString: requireDraftMigrationTestDatabaseUrl() })
    await client.connect()
    await client.query('BEGIN')
    beforeSecurity = (
      await client.query<TaskSecurityShape>(`
        SELECT pg_catalog.pg_get_userbyid(relowner) AS owner,
               relrowsecurity AS row_security,
               relforcerowsecurity AS force_row_security
        FROM pg_catalog.pg_class
        WHERE oid = 'public.task'::regclass
      `)
    ).rows
    beforePolicies = (
      await client.query<TaskPolicyShape>(`
        SELECT policyname, permissive, roles, cmd, qual, with_check
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public' AND tablename = 'task'
        ORDER BY policyname
      `)
    ).rows
    await client.query('GRANT USAGE ON SCHEMA public TO sara_migration_admin')
    await client.query(readFileSync(draftPath, 'utf8'))

    await client.query('SET session_replication_role = replica')
    try {
      await client.query(
        `INSERT INTO public.tenant (id, name)
         VALUES ($1, 'Shared Work Tenant A'), ($2, 'Shared Work Tenant B')`,
        [ids.tenantA, ids.tenantB]
      )
      await client.query(
        `INSERT INTO public.hats (id, tenant_id, name)
         VALUES ($1, $2, 'Shared Work Hat A'), ($3, $4, 'Shared Work Hat B')`,
        [ids.hatA, ids.tenantA, ids.hatB, ids.tenantB]
      )
      await client.query(
        `INSERT INTO public.agent (
           id, tenant_id, name, display_name, agent_key, role, capabilities, active_projects,
           status, created_by
         ) VALUES
           ($1, $2, 'Claim Agent A', 'Claim Agent A', $3, 'project', '{}'::jsonb, '[]'::jsonb,
            'active', 'system'),
           ($4, $5, 'Claim Agent B', 'Claim Agent B', $6, 'project', '{}'::jsonb, '[]'::jsonb,
            'active', 'system')`,
        [
          ids.agentA,
          ids.tenantA,
          `claim-a-${ids.agentA.slice(0, 8)}`,
          ids.agentB,
          ids.tenantB,
          `claim-b-${ids.agentB.slice(0, 8)}`,
        ]
      )
      await client.query(
        `INSERT INTO public.task (id, tenant_id, hat_id, title)
         VALUES ($1, $2, $3, 'Shared work A'), ($4, $5, $6, 'Shared work B')`,
        [ids.taskA, ids.tenantA, ids.hatA, ids.taskB, ids.tenantB, ids.hatB]
      )
    } finally {
      await client.query('SET session_replication_role = origin')
    }
  }, 120_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      await client.query('RESET ROLE')
      await client.end()
    }
  }, 30_000)

  async function expectSqlError(input: {
    savepoint: string
    statement: string
    parameters?: unknown[]
    code: string
  }): Promise<void> {
    await client.query(`SAVEPOINT ${input.savepoint}`)
    await expect(client.query(input.statement, input.parameters ?? [])).rejects.toMatchObject({
      code: input.code,
    })
    await client.query(`ROLLBACK TO SAVEPOINT ${input.savepoint}`)
  }

  it('adds exact columns, closed CHECKs, and a team-queue-only partial index', async () => {
    const columns = await client.query<{
      column_name: string
      data_type: string
      is_nullable: string
      column_default: string
    }>(`
      SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'task'
        AND column_name LIKE 'ai_%assignment%'
           OR table_schema = 'public'
          AND table_name = 'task'
          AND column_name = 'ai_routing_keys'
      ORDER BY column_name
    `)
    expect(columns.rows.map(({ column_name }) => column_name)).toEqual([
      'ai_assignment_mode',
      'ai_assignment_source',
      'ai_assignment_version',
      'ai_routing_keys',
    ])
    expect(columns.rows.every(({ is_nullable }) => is_nullable === 'NO')).toBe(true)
    expect(
      columns.rows.find(({ column_name }) => column_name === 'ai_assignment_version')
    ).toMatchObject({
      data_type: 'bigint',
      column_default: '0',
    })

    const constraints = await client.query<{ conname: string; definition: string }>(`
      SELECT conname, pg_catalog.pg_get_constraintdef(oid, TRUE) AS definition
      FROM pg_catalog.pg_constraint
      WHERE conrelid = 'public.task'::regclass
        AND conname LIKE 'task_ai_%'
      ORDER BY conname
    `)
    expect(constraints.rows.map(({ conname }) => conname)).toEqual([
      'task_ai_assignment_mode_ck',
      'task_ai_assignment_shape_ck',
      'task_ai_assignment_source_ck',
      'task_ai_assignment_version_ck',
      'task_ai_routing_keys_ck',
    ])
    for (const constraint of constraints.rows) {
      expect(constraint.definition, constraint.conname).not.toMatch(/= ANY \(|ARRAY\[/iu)
    }

    const index = await client.query<{ indexdef: string }>(`
      SELECT indexdef
      FROM pg_catalog.pg_indexes
      WHERE schemaname = 'public' AND indexname = 'task_team_queue_discovery_idx'
    `)
    expect(index.rows).toHaveLength(1)
    expect(index.rows[0]?.indexdef).toContain("ai_assignment_mode = 'team_queue'::text")
    expect(index.rows[0]?.indexdef).toContain('assigned_agent_id IS NULL')
    expect(index.rows[0]?.indexdef).toContain('deleted_at IS NULL')
  })

  it('keeps task owner, FORCE RLS, and every existing task policy byte-for-byte equivalent', async () => {
    const afterSecurity = (
      await client.query<TaskSecurityShape>(`
        SELECT pg_catalog.pg_get_userbyid(relowner) AS owner,
               relrowsecurity AS row_security,
               relforcerowsecurity AS force_row_security
        FROM pg_catalog.pg_class
        WHERE oid = 'public.task'::regclass
      `)
    ).rows
    const afterPolicies = (
      await client.query<TaskPolicyShape>(`
        SELECT policyname, permissive, roles, cmd, qual, with_check
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public' AND tablename = 'task'
        ORDER BY policyname
      `)
    ).rows
    expect(afterSecurity).toEqual(beforeSecurity)
    expect(afterSecurity).toEqual([
      expect.objectContaining({ row_security: true, force_row_security: true }),
    ])
    expect(afterPolicies).toEqual(beforePolicies)
    expect(afterPolicies.map(({ policyname }) => policyname)).toEqual([
      'sara_app_tenant_isolation',
      'tenant_rls',
    ])
  })

  it('pins helper/trigger ownership and EXECUTE privileges to migration-admin plus sara_app', async () => {
    const functions = await client.query<{
      function_name: string
      owner: string
      public_execute: boolean
      anonymous_execute: boolean
      authenticated_execute: boolean
      app_execute: boolean
    }>(`
      SELECT routine.proname AS function_name,
             pg_catalog.pg_get_userbyid(routine.proowner) AS owner,
             EXISTS (
               SELECT 1
               FROM aclexplode(COALESCE(routine.proacl, acldefault('f', routine.proowner))) acl
               WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
             ) AS public_execute,
             has_function_privilege('anon', routine.oid, 'EXECUTE') AS anonymous_execute,
             has_function_privilege('authenticated', routine.oid, 'EXECUTE')
               AS authenticated_execute,
             has_function_privilege('sara_app', routine.oid, 'EXECUTE') AS app_execute
      FROM pg_catalog.pg_proc routine
      WHERE routine.oid IN (
        'public.task_ai_routing_keys_valid_v1(text[])'::regprocedure,
        'public.bump_task_ai_assignment_version_v1()'::regprocedure
      )
      ORDER BY routine.proname
    `)
    expect(functions.rows).toEqual([
      {
        function_name: 'bump_task_ai_assignment_version_v1',
        owner: 'sara_migration_admin',
        public_execute: false,
        anonymous_execute: false,
        authenticated_execute: false,
        app_execute: true,
      },
      {
        function_name: 'task_ai_routing_keys_valid_v1',
        owner: 'sara_migration_admin',
        public_execute: false,
        anonymous_execute: false,
        authenticated_execute: false,
        app_execute: true,
      },
    ])

    const trigger = await client.query<{ owner: string; function_name: string }>(`
      SELECT pg_catalog.pg_get_userbyid(routine.proowner) AS owner,
             routine.proname AS function_name
      FROM pg_catalog.pg_trigger trigger_record
      JOIN pg_catalog.pg_proc routine ON routine.oid = trigger_record.tgfoid
      WHERE trigger_record.tgrelid = 'public.task'::regclass
        AND trigger_record.tgname = 'task_ai_assignment_version_v1'
        AND NOT trigger_record.tgisinternal
    `)
    expect(trigger.rows).toEqual([
      { owner: 'sara_migration_admin', function_name: 'bump_task_ai_assignment_version_v1' },
    ])
  })

  it('rejects noncanonical routing keys and trigger-owns the monotonic assignment version', async () => {
    for (const [savepoint, routingKeys] of [
      ['leading_space', [' research']],
      ['trailing_space', ['research ']],
      ['duplicate_key', ['research', 'research']],
      ['blank_key', ['']],
    ] as const) {
      await expectSqlError({
        savepoint,
        statement: 'UPDATE public.task SET ai_routing_keys = $2 WHERE id = $1',
        parameters: [ids.taskA, routingKeys],
        code: '23514',
      })
    }

    const before = await client.query<{ version: string; updated_at: Date }>(
      'SELECT ai_assignment_version::text AS version, updated_at FROM public.task WHERE id = $1',
      [ids.taskA]
    )
    await client.query(
      `UPDATE public.task
       SET ai_assignment_mode = 'team_queue', ai_routing_keys = ARRAY['research']::text[]
       WHERE id = $1`,
      [ids.taskA]
    )
    const after = await client.query<{ version: string; updated_at: Date }>(
      'SELECT ai_assignment_version::text AS version, updated_at FROM public.task WHERE id = $1',
      [ids.taskA]
    )
    expect(before.rows[0]?.version).toBe('0')
    expect(after.rows[0]?.version).toBe('1')
    expect(after.rows[0]!.updated_at.getTime()).toBeGreaterThanOrEqual(
      before.rows[0]!.updated_at.getTime()
    )
    await expectSqlError({
      savepoint: 'direct_version_write',
      statement: 'UPDATE public.task SET ai_assignment_version = 99 WHERE id = $1',
      parameters: [ids.taskA],
      code: 'P0001',
    })
    await expectSqlError({
      savepoint: 'forbidden_system_source',
      statement: "UPDATE public.task SET ai_assignment_source = 'system_recovery' WHERE id = $1",
      parameters: [ids.taskA],
      code: '23514',
    })
  })

  it('denies direct sara_app cross-tenant assignment mutation under the existing task policy', async () => {
    await client.query('SET LOCAL ROLE sara_app')
    await client.query(
      `SELECT set_config('app.tenant_id', $1, true),
              set_config('app.user_id', $2, true),
              set_config('app.tenant_role', 'admin', true),
              set_config('app.is_platform_admin', 'false', true)`,
      [ids.tenantA, ids.runtimeUser]
    )
    const result = await client.query(
      `UPDATE public.task
       SET assigned_agent_id = $2,
           ai_assignment_mode = 'team_queue',
           ai_assignment_source = 'self_claim'
       WHERE id = $1`,
      [ids.taskB, ids.agentB]
    )
    expect(result.rowCount).toBe(0)
    await client.query('RESET ROLE')

    const taskB = await client.query<{ assigned_agent_id: string | null; version: string }>(
      `SELECT assigned_agent_id, ai_assignment_version::text AS version
       FROM public.task WHERE id = $1`,
      [ids.taskB]
    )
    expect(taskB.rows).toEqual([{ assigned_agent_id: null, version: '0' }])
  })
})
