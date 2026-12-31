/**
 * Isolated Schema V1 migration rehearsal. The runner has already applied this migration, so the
 * test removes only its additions inside one rolled-back transaction, creates canonical Task rows
 * in the old shape, then reapplies the committed SQL as `sara_migration_admin`.
 */

import pg, { type PoolClient } from 'pg'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const MIGRATION_FILE = resolve(
  __dirname,
  '../../../../database/archive/schema-v1-folded-2026-10-05/migrations/V20260930040000__task_team_queue_contract.sql'
)

const ALPHA = '11111111-1111-4111-8111-111111111111'
const BETA = '22222222-2222-4222-8222-222222222222'
const ALPHA_MEMBER = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const ALPHA_AGENT = '11111111-bbbb-4111-8111-111111111111'
const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const pool = new pg.Pool({ connectionString: adminUrl, max: 1 })

function requireDisposableSchemaV1Url(rawUrl: string): void {
  if (!rawUrl) throw new Error('TEST_DATABASE_URL is required for the Schema V1 migration proof')
  const parsed = new URL(rawUrl)
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//u, ''))
  if (
    !['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname) ||
    (parsed.port || '5432') === '54322' ||
    !/^sara_test_(?:run|rehearsal)_/u.test(databaseName)
  ) {
    throw new Error('Task migration proof requires a disposable loopback sara_test database')
  }
}

async function setTenantRuntimeRole(client: PoolClient, tenantId: string): Promise<void> {
  await client.query('SET LOCAL ROLE sara_app')
  await client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, true)", [tenantId])
  await client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', true)")
}

async function expectPgFailure(
  client: PoolClient,
  statement: string,
  parameters: unknown[],
  code: string,
  message: RegExp
): Promise<void> {
  await client.query('SAVEPOINT task_team_queue_expected_failure')
  let failure: unknown
  try {
    await client.query(statement, parameters)
  } catch (error) {
    failure = error
  }
  await client.query('ROLLBACK TO SAVEPOINT task_team_queue_expected_failure')
  await client.query('RELEASE SAVEPOINT task_team_queue_expected_failure')
  expect(failure).toMatchObject({ code })
  expect((failure as Error).message).toMatch(message)
}

async function removeMigrationObjectsForReplay(client: PoolClient): Promise<void> {
  await client.query('SET LOCAL ROLE sara_migration_admin')
  await client.query(`
    DROP TRIGGER task_ai_assignment_version_v1 ON public.task;
    DROP INDEX public.task_team_queue_discovery_idx;
    ALTER TABLE public.task
      DROP CONSTRAINT task_ai_assignment_shape_ck,
      DROP CONSTRAINT task_ai_routing_keys_ck,
      DROP CONSTRAINT task_ai_assignment_version_ck,
      DROP CONSTRAINT task_ai_assignment_source_ck,
      DROP CONSTRAINT task_ai_assignment_mode_ck,
      DROP COLUMN ai_assignment_version,
      DROP COLUMN ai_assignment_source,
      DROP COLUMN ai_routing_keys,
      DROP COLUMN ai_assignment_mode;
    DROP FUNCTION public.bump_task_ai_assignment_version_v1();
    DROP FUNCTION public.task_ai_routing_keys_valid_v1(text[]);
  `)
  await client.query('RESET ROLE')
}

describe('Task team-queue Schema V1 migration', () => {
  afterAll(async () => {
    await pool.end()
  })

  it('defaults existing and new canonical Tasks, preserves normal writes/RLS, and fences assignment changes', async () => {
    requireDisposableSchemaV1Url(adminUrl)
    const migrationSql = readFileSync(MIGRATION_FILE, 'utf8')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')

      const taskBefore = await client.query<{
        owner: string
        rls: boolean
        force_rls: boolean
      }>(`
        SELECT pg_catalog.pg_get_userbyid(relation.relowner) AS owner,
               relation.relrowsecurity AS rls,
               relation.relforcerowsecurity AS force_rls
          FROM pg_catalog.pg_class AS relation
         WHERE relation.oid = 'public.task'::regclass
      `)
      expect(taskBefore.rows).toEqual([
        { owner: 'sara_migration_admin', rls: true, force_rls: true },
      ])

      await removeMigrationObjectsForReplay(client)
      await setTenantRuntimeRole(client, ALPHA)
      const alphaHat = await client.query<{ id: string }>(
        `INSERT INTO public.hats (tenant_id, name)
         VALUES ($1, 'Team queue migration proof Alpha') RETURNING id`,
        [ALPHA]
      )
      const alphaHatId = alphaHat.rows[0].id
      const legacyTask = await client.query<{ id: string; updated_at: string }>(
        `INSERT INTO public.task (
           tenant_id, hat_id, title, status, assignee_user_profile_id
         ) VALUES ($1, $2, 'Existing owned Task', 'todo', $3)
         RETURNING id, updated_at::text`,
        [ALPHA, alphaHatId, ALPHA_MEMBER]
      )
      const legacyTaskId = legacyTask.rows[0].id
      const legacyUpdatedAt = legacyTask.rows[0].updated_at

      await client.query('RESET ROLE')
      await setTenantRuntimeRole(client, BETA)
      const betaHat = await client.query<{ id: string }>(
        `INSERT INTO public.hats (tenant_id, name)
         VALUES ($1, 'Team queue migration proof Beta') RETURNING id`,
        [BETA]
      )
      const betaTask = await client.query<{ id: string }>(
        `INSERT INTO public.task (tenant_id, hat_id, title)
         VALUES ($1, $2, 'Other tenant Task') RETURNING id`,
        [BETA, betaHat.rows[0].id]
      )
      const betaTaskId = betaTask.rows[0].id

      await client.query('RESET ROLE')
      // Applying table DDL in this same rollback transaction requires flushing the baseline's
      // deferred foreign-key trigger events raised by the legacy Task fixture inserts.
      await client.query('SET CONSTRAINTS ALL IMMEDIATE')
      await client.query('SET LOCAL ROLE sara_migration_admin')
      await client.query(migrationSql)
      await client.query('RESET ROLE')

      const taskAfter = await client.query<{
        owner: string
        rls: boolean
        force_rls: boolean
      }>(`
        SELECT pg_catalog.pg_get_userbyid(relation.relowner) AS owner,
               relation.relrowsecurity AS rls,
               relation.relforcerowsecurity AS force_rls
          FROM pg_catalog.pg_class AS relation
         WHERE relation.oid = 'public.task'::regclass
      `)
      expect(taskAfter.rows).toEqual(taskBefore.rows)

      await setTenantRuntimeRole(client, ALPHA)
      const migrated = await client.query<{
        assignee_user_profile_id: string | null
        assigned_agent_id: string | null
        ai_assignment_mode: string
        ai_routing_keys: string[]
        ai_assignment_source: string
        ai_assignment_version: string
        updated_at: string
      }>(
        `SELECT assignee_user_profile_id, assigned_agent_id, ai_assignment_mode,
                ai_routing_keys, ai_assignment_source, ai_assignment_version::text,
                updated_at::text
           FROM public.task WHERE id = $1`,
        [legacyTaskId]
      )
      expect(migrated.rows).toEqual([
        {
          assignee_user_profile_id: ALPHA_MEMBER,
          assigned_agent_id: null,
          ai_assignment_mode: 'explicit',
          ai_routing_keys: [],
          ai_assignment_source: 'explicit',
          ai_assignment_version: '0',
          updated_at: legacyUpdatedAt,
        },
      ])

      // This is the existing Task create shape: the new contract fields are deliberately omitted.
      const newTask = await client.query<{ id: string }>(
        `INSERT INTO public.task (tenant_id, hat_id, title)
         VALUES ($1, $2, 'Task created through the existing shape') RETURNING id`,
        [ALPHA, alphaHatId]
      )
      const queueTaskId = newTask.rows[0].id

      // Existing TaskService-style updates remain valid and do not advance assignment OCC.
      const regularUpdate = await client.query<{
        title: string
        status: string
        assignee_user_profile_id: string | null
        ai_assignment_version: string
      }>(
        `UPDATE public.task
            SET title = 'Existing Task updated normally', status = 'in_progress',
                updated_at = clock_timestamp()
          WHERE id = $1
          RETURNING title, status, assignee_user_profile_id, ai_assignment_version::text`,
        [legacyTaskId]
      )
      expect(regularUpdate.rows).toEqual([
        {
          title: 'Existing Task updated normally',
          status: 'in_progress',
          assignee_user_profile_id: ALPHA_MEMBER,
          ai_assignment_version: '0',
        },
      ])

      const newDefaults = await client.query<{
        ai_assignment_mode: string
        ai_routing_keys: string[]
        ai_assignment_source: string
        ai_assignment_version: string
        updated_at: string
      }>(
        `SELECT ai_assignment_mode, ai_routing_keys, ai_assignment_source,
                ai_assignment_version::text, updated_at::text
           FROM public.task WHERE id = $1`,
        [queueTaskId]
      )
      expect(newDefaults.rows).toHaveLength(1)
      expect(newDefaults.rows[0]).toMatchObject({
        ai_assignment_mode: 'explicit',
        ai_routing_keys: [],
        ai_assignment_source: 'explicit',
        ai_assignment_version: '0',
      })

      await expectPgFailure(
        client,
        `UPDATE public.task SET ai_assignment_mode = 'explicit',
                                  assigned_agent_id = $2,
                                  ai_assignment_source = 'self_claim'
          WHERE id = $1`,
        [queueTaskId, ALPHA_AGENT],
        '23514',
        /task_ai_assignment_shape_ck/u
      )

      const queued = await client.query<{ ai_assignment_version: string; updated_at: string }>(
        `UPDATE public.task
            SET ai_assignment_mode = 'team_queue', ai_routing_keys = ARRAY['research']::text[]
          WHERE id = $1
          RETURNING ai_assignment_version::text, updated_at::text`,
        [queueTaskId]
      )
      expect(queued.rows[0].ai_assignment_version).toBe('1')
      expect(queued.rows[0].updated_at).not.toBe(newDefaults.rows[0].updated_at)

      // Empty routing means no extra Task-level key filter; the producer supplies Team scope.
      const emptyRouting = await client.query<{
        ai_assignment_version: string
        ai_routing_keys: string[]
      }>(
        `UPDATE public.task SET ai_routing_keys = '{}'::text[]
          WHERE id = $1 RETURNING ai_assignment_version::text, ai_routing_keys`,
        [queueTaskId]
      )
      expect(emptyRouting.rows).toEqual([{ ai_assignment_version: '2', ai_routing_keys: [] }])

      const userAssignment = await client.query<{ ai_assignment_version: string }>(
        `UPDATE public.task SET assignee_user_profile_id = $2
          WHERE id = $1 RETURNING ai_assignment_version::text`,
        [queueTaskId, ALPHA_MEMBER]
      )
      expect(userAssignment.rows[0].ai_assignment_version).toBe('3')
      const userUnassignment = await client.query<{ ai_assignment_version: string }>(
        `UPDATE public.task SET assignee_user_profile_id = NULL
          WHERE id = $1 RETURNING ai_assignment_version::text`,
        [queueTaskId]
      )
      expect(userUnassignment.rows[0].ai_assignment_version).toBe('4')

      const claimed = await client.query<{
        assigned_agent_id: string | null
        assignee_user_profile_id: string | null
        ai_assignment_source: string
        ai_assignment_version: string
      }>(
        `UPDATE public.task
            SET assigned_agent_id = $2, ai_assignment_source = 'self_claim'
          WHERE id = $1
          RETURNING assigned_agent_id, assignee_user_profile_id, ai_assignment_source,
                    ai_assignment_version::text`,
        [queueTaskId, ALPHA_AGENT]
      )
      expect(claimed.rows).toEqual([
        {
          assigned_agent_id: ALPHA_AGENT,
          assignee_user_profile_id: null,
          ai_assignment_source: 'self_claim',
          ai_assignment_version: '5',
        },
      ])

      await expectPgFailure(
        client,
        `UPDATE public.task SET ai_assignment_version = ai_assignment_version + 1 WHERE id = $1`,
        [queueTaskId],
        'P0001',
        /trigger-owned/u
      )
      await expectPgFailure(
        client,
        `UPDATE public.task SET ai_routing_keys = ARRAY['research', 'research']::text[]
          WHERE id = $1`,
        [queueTaskId],
        '23514',
        /task_ai_routing_keys_ck/u
      )

      const otherTenant = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM public.task
          WHERE id = $1`,
        [betaTaskId]
      )
      expect(otherTenant.rows[0].count).toBe('0')
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })
})
