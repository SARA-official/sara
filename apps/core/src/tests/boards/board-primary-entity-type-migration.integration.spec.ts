/**
 * Isolated Schema V1 populated-upgrade rehearsal for migration train 8 (Board primary entity type).
 *
 * The harness applies every registered migration, including this one, before any fixture exists,
 * so a plain replay would only ever meet Boards that are already bound. This suite therefore
 * reconstructs the pre-migration shape inside ONE transaction that is always rolled back: it drops
 * the objects the migration creates (three triggers, three functions, the foreign key, the two
 * columns), seeds tenants, native types, Boards and memberships in that older shape, and only then
 * executes the committed migration file as sara_migration_admin. Nothing survives the test.
 *
 * Covered: the native Task re-seed for a tenant created after BRD3 slice 1, the untouched
 * pre-existing type row, the backfill of every Board to its own tenant's Task type with version 1
 * and updated_at preserved, the per-tenant query epoch advance, a second execution that binds and
 * seeds nothing, the abort guard for a Board whose tenant holds a custom 'task' key, and the
 * interplay with the deferred board_query_epoch_bump triggers: without the migration's
 * SET CONSTRAINTS ... IMMEDIATE the same file fails with 55006 (pending trigger events).
 *
 * Pending events. Flyway runs every migration in a new transaction, so no trigger event is pending
 * when it starts. Seeding inside this transaction leaves deferred events (the epoch bump and the
 * legacy board_view_config trigger) that a real run never meets, and PostgreSQL refuses ALTER
 * TABLE while they are pending. flushDeferred() fires them and restores every initially-deferred
 * constraint to DEFERRED, so each execution below starts in the state a real run starts in.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'

// The file name carries a placeholder version; the maintainer renames it for train 8.
const MIGRATION_FILE = resolve(
  __dirname,
  '../../../../../database/archive/schema-v1-folded-2026-10-05/migrations/V20260925224500__board_primary_entity_type.sql'
)

const OLD_TENANT = '8e000000-0000-4000-8000-000000000001'
const NEW_TENANT = '8e000000-0000-4000-8000-000000000002'
const CUSTOM_TASK_TENANT = '8e000000-0000-4000-8000-000000000003'
const OLD_TASK_TYPE = '8e000000-0000-4000-8000-0000000000a1'
const OLD_TITLE_FIELD = '8e000000-0000-4000-8000-0000000000f1'
const OLD_BOARD = '8e000000-0000-4000-8000-0000000000b1'
const NEW_BOARD = '8e000000-0000-4000-8000-0000000000b2'
const NEW_EMPTY_BOARD = '8e000000-0000-4000-8000-0000000000b3'
const CUSTOM_TASK_BOARD = '8e000000-0000-4000-8000-0000000000b4'
const OLD_REF = '8e000000-0000-4000-8000-0000000000c1'
const NEW_REF = '8e000000-0000-4000-8000-0000000000c2'
const SEEDED_BOARDS = [OLD_BOARD, NEW_BOARD, NEW_EMPTY_BOARD]
const UPDATED_AT = '2026-01-02T03:04:05.000Z'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const pool = new pg.Pool({ connectionString: adminUrl, max: 2 })

async function flushDeferred(client: pg.PoolClient): Promise<void> {
  await client.query('SET CONSTRAINTS ALL IMMEDIATE')
  const deferred = await client.query<{ name: string }>(
    `SELECT DISTINCT pg_catalog.quote_ident(conname) AS name
       FROM pg_catalog.pg_constraint
      WHERE condeferrable AND condeferred
      ORDER BY 1`
  )
  if (deferred.rows.length > 0) {
    await client.query(
      `SET CONSTRAINTS ${deferred.rows.map((row) => row.name).join(', ')} DEFERRED`
    )
  }
}

async function applyMigration(client: pg.PoolClient, sql: string): Promise<string[]> {
  const notices: string[] = []
  const onNotice = (notice: { message?: string }) => {
    if (notice.message?.startsWith('Board primary entity type receipt')) {
      notices.push(notice.message)
    }
  }
  client.on('notice', onNotice)
  try {
    await flushDeferred(client)
    // The migration's temp tables are ON COMMIT DROP; a second execution in the same transaction
    // needs them gone, as a real second execution (its own transaction) would find them.
    await client.query('DISCARD TEMP')
    await client.query('SET LOCAL ROLE sara_migration_admin')
    await client.query(sql)
  } finally {
    client.off('notice', onNotice)
    await client.query('RESET ROLE').catch(() => undefined)
  }
  return notices
}

async function expectPgFailure(
  expectedCode: string,
  pattern: RegExp,
  action: () => Promise<unknown>
): Promise<void> {
  let failure: unknown
  try {
    await action()
  } catch (error) {
    failure = error
  }
  expect(failure).toMatchObject({ code: expectedCode })
  expect((failure as Error).message).toMatch(pattern)
}

async function boards(client: pg.PoolClient) {
  const result = await client.query<{
    id: string
    tenant_id: string
    primary_entity_type_id: string | null
    version: string
    updated_at: Date
    type_tenant_id: string | null
    type_kind: string | null
    type_backing: string | null
  }>(
    `SELECT board.id, board.tenant_id, board.primary_entity_type_id, board.version,
            board.updated_at, entity_type.tenant_id AS type_tenant_id,
            entity_type.entity_kind AS type_kind,
            entity_type.backing_object_type AS type_backing
       FROM public.task_board AS board
       LEFT JOIN public.entity_type_definition AS entity_type
         ON entity_type.id = board.primary_entity_type_id
      WHERE board.id = ANY($1::uuid[])
      ORDER BY board.id`,
    [SEEDED_BOARDS]
  )
  return result.rows
}

async function epochOf(client: pg.PoolClient, tenantId: string): Promise<bigint> {
  const result = await client.query<{ epoch: string }>(
    'SELECT epoch FROM public.board_query_epoch WHERE tenant_id = $1',
    [tenantId]
  )
  expect(result.rows).toHaveLength(1)
  return BigInt(result.rows[0].epoch)
}

async function reconstructPreMigrationShape(client: pg.PoolClient): Promise<void> {
  await client.query(`
    DROP TRIGGER task_board_primary_entity_type_default ON public.task_board;
    DROP TRIGGER task_board_primary_entity_type_guard ON public.task_board;
    DROP TRIGGER task_board_version_stamp ON public.task_board;
    DROP FUNCTION public.task_board_primary_entity_type_default_v1();
    DROP FUNCTION public.task_board_primary_entity_type_guard_v1();
    DROP FUNCTION public.task_board_version_stamp_v1();
    ALTER TABLE public.task_board DROP CONSTRAINT task_board_primary_entity_type_tenant_fkey;
    ALTER TABLE public.task_board DROP COLUMN primary_entity_type_id;
    ALTER TABLE public.task_board DROP COLUMN version;
  `)
  const remaining = await client.query(
    `SELECT attname FROM pg_catalog.pg_attribute
      WHERE attrelid = 'public.task_board'::regclass
        AND attname IN ('primary_entity_type_id', 'version') AND NOT attisdropped`
  )
  expect(remaining.rows).toHaveLength(0)
}

async function seedPreMigrationFixtures(client: pg.PoolClient): Promise<void> {
  await client.query(
    `INSERT INTO public.tenant (id, name) VALUES
       ($1, 'primary-type rehearsal: tenant from before BRD3 slice 1'),
       ($2, 'primary-type rehearsal: tenant from after BRD3 slice 1')`,
    [OLD_TENANT, NEW_TENANT]
  )
  // The pre-slice-1 tenant carries the Task type slice 1/2 seeded (row shape abbreviated to the
  // type and its title field); the post-slice-1 tenant carries none, as on the live cluster.
  await client.query(
    `INSERT INTO public.entity_type_definition (
       id, tenant_id, key, name_singular, name_plural, description, entity_kind, backing_type,
       backing_object_type, backing_table, schema_version, status
     ) VALUES ($1, $2, 'task', 'Task', 'Tasks', 'pre-existing, must stay byte-identical',
               'system', 'native_table', 'task', 'task', 1, 'active')`,
    [OLD_TASK_TYPE, OLD_TENANT]
  )
  await client.query(
    `INSERT INTO public.entity_field_definition (
       id, tenant_id, entity_type_id, board_id, key, name, field_type, scope, is_system,
       native_column, sort_order, introduced_in_schema_version
     ) VALUES ($1, $2, $3, NULL, 'title', 'Title', 'text', 'object', TRUE, 'title', 0, 1)`,
    [OLD_TITLE_FIELD, OLD_TENANT, OLD_TASK_TYPE]
  )
  await client.query('UPDATE public.entity_type_definition SET title_field_id = $1 WHERE id = $2', [
    OLD_TITLE_FIELD,
    OLD_TASK_TYPE,
  ])
  // trg_task_board_updated_at stamps now() on UPDATE only, so the inserted value is kept.
  await client.query(
    `INSERT INTO public.task_board (id, tenant_id, name, owner_type, created_at, updated_at) VALUES
       ($1, $4, 'Old Board with a member', 'none', $5, $5),
       ($2, $6, 'New Board with a member', 'none', $5, $5),
       ($3, $6, 'New empty Board', 'none', $5, $5)`,
    [OLD_BOARD, NEW_BOARD, NEW_EMPTY_BOARD, OLD_TENANT, UPDATED_AT, NEW_TENANT]
  )
  await client.query(
    `INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_kind, source_hash)
     VALUES ($1, $2, 'task', gen_random_uuid(), 'system_created', 'primary-type-rehearsal'),
            ($3, $4, 'task', gen_random_uuid(), 'system_created', 'primary-type-rehearsal')`,
    [OLD_REF, OLD_TENANT, NEW_REF, NEW_TENANT]
  )
  await client.query(
    `INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id)
     VALUES ($1, $2, $3), ($4, $5, $6)`,
    [OLD_TENANT, OLD_BOARD, OLD_REF, NEW_TENANT, NEW_BOARD, NEW_REF]
  )
}

describe('Board primary entity type migration (Schema V1, populated upgrade, isolated)', () => {
  afterAll(async () => {
    await pool.end()
  })

  it('re-seeds, backfills, stays idempotent, guards unbindable Boards and needs the IMMEDIATE epoch triggers', async () => {
    expect(adminUrl).not.toBe('')
    const migrationSql = readFileSync(MIGRATION_FILE, 'utf8')
    const immediate = 'SET CONSTRAINTS public.board_query_epoch_bump IMMEDIATE;'
    expect(migrationSql.split(immediate)).toHaveLength(2)
    const withoutImmediate = migrationSql.replace(immediate, '')

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await reconstructPreMigrationShape(client)
      await seedPreMigrationFixtures(client)

      const oldTypeBefore = await client.query(
        'SELECT row_to_json(t)::text AS row FROM public.entity_type_definition AS t WHERE id = $1',
        [OLD_TASK_TYPE]
      )
      const newTypesBefore = await client.query(
        'SELECT 1 FROM public.entity_type_definition WHERE tenant_id = $1',
        [NEW_TENANT]
      )
      expect(newTypesBefore.rows).toHaveLength(0)

      // Negative pole: the same file without its IMMEDIATE line leaves the re-seed's deferred epoch
      // events pending and is refused at the next ALTER TABLE.
      await client.query('SAVEPOINT without_immediate')
      await expectPgFailure('55006', /pending trigger events/u, () =>
        applyMigration(client, withoutImmediate)
      )
      await client.query('ROLLBACK TO SAVEPOINT without_immediate')

      await flushDeferred(client)
      // The epoch advance is idempotent per tenant per transaction (a transaction-local
      // sara_board_query_epoch.t<tenant> marker), and seeding already advanced both tenants here.
      // A real run is its own transaction, so clear the markers to measure the migration's advance.
      await client.query(
        `SELECT pg_catalog.set_config(
                  'sara_board_query_epoch.t' || pg_catalog.replace(id::text, '-', ''), '', true)
           FROM unnest($1::uuid[]) AS tenant(id)`,
        [[OLD_TENANT, NEW_TENANT]]
      )
      const oldEpochBefore = await epochOf(client, OLD_TENANT)
      const newEpochBefore = await epochOf(client, NEW_TENANT)

      // ---------------------------------------------------------------- first execution
      const first = await applyMigration(client, migrationSql)
      expect(first).toHaveLength(2)
      expect(first[0]).toMatch(/: [1-9]\d* native Task types and [1-9]\d* native fields re-seeded/u)
      expect(first[1]).toMatch(
        /: [1-9]\d* Boards bound by this execution; all \d+ Boards are bound/u
      )

      const newTask = await client.query<{
        key: string
        description: string
        schema_version: number
        title_key: string
        fields: string
      }>(
        `SELECT entity_type.key, entity_type.description, entity_type.schema_version,
                title.key AS title_key,
                (SELECT string_agg(field.key || ':' || field.field_type || ':' || field.sort_order,
                                   ',' ORDER BY field.sort_order)
                   FROM public.entity_field_definition AS field
                  WHERE field.entity_type_id = entity_type.id AND field.is_system) AS fields
           FROM public.entity_type_definition AS entity_type
           JOIN public.entity_field_definition AS title ON title.id = entity_type.title_field_id
          WHERE entity_type.tenant_id = $1
            AND entity_type.entity_kind = 'system'
            AND entity_type.backing_object_type = 'task'`,
        [NEW_TENANT]
      )
      expect(newTask.rows).toEqual([
        {
          key: 'task',
          description: 'Native Task entity, projected read-only from public.task.',
          schema_version: 1,
          title_key: 'title',
          fields:
            'title:text:0,description:text:1,status:text:2,priority:text:3,due_date:datetime:4,completed_at:datetime:5',
        },
      ])
      const oldTypeAfter = await client.query(
        'SELECT row_to_json(t)::text AS row FROM public.entity_type_definition AS t WHERE id = $1',
        [OLD_TASK_TYPE]
      )
      expect(oldTypeAfter.rows).toEqual(oldTypeBefore.rows)

      const bound = await boards(client)
      expect(bound).toHaveLength(3)
      for (const board of bound) {
        expect(board.type_tenant_id).toBe(board.tenant_id)
        expect(board.type_kind).toBe('system')
        expect(board.type_backing).toBe('task')
        expect(board.version).toBe('1')
        expect(board.updated_at.toISOString()).toBe(UPDATED_AT)
      }
      expect(bound.find((board) => board.id === OLD_BOARD)?.primary_entity_type_id).toBe(
        OLD_TASK_TYPE
      )
      expect(await epochOf(client, OLD_TENANT)).toBeGreaterThan(oldEpochBefore)
      expect(await epochOf(client, NEW_TENANT)).toBeGreaterThan(newEpochBefore)

      // ---------------------------------------------------------------- second execution
      const second = await applyMigration(client, migrationSql)
      expect(second[0]).toMatch(/: 0 native Task types and 0 native fields re-seeded/u)
      expect(second[1]).toMatch(/: 0 Boards bound by this execution/u)
      expect(await boards(client)).toEqual(bound)

      // ---------------------------------------------------------------- abort guard
      await client.query('SAVEPOINT unbindable')
      await client.query(
        `INSERT INTO public.tenant (id, name)
         VALUES ($1, 'primary-type rehearsal: custom type under the key task')`,
        [CUSTOM_TASK_TENANT]
      )
      await client.query(
        `INSERT INTO public.entity_type_definition (
           tenant_id, key, name_singular, name_plural, entity_kind, backing_type
         ) VALUES ($1, 'task', 'Custom task', 'Custom tasks', 'custom', 'generic_record')`,
        [CUSTOM_TASK_TENANT]
      )
      const unbindable = await client.query<{ primary_entity_type_id: string | null }>(
        `INSERT INTO public.task_board (id, tenant_id, name, owner_type)
         VALUES ($1, $2, 'Board without a native Task type', 'none')
         RETURNING primary_entity_type_id`,
        [CUSTOM_TASK_BOARD, CUSTOM_TASK_TENANT]
      )
      expect(unbindable.rows).toEqual([{ primary_entity_type_id: null }])
      await expectPgFailure(
        '55000',
        /remain unbound; 1 of those tenants hold a custom entity type under the key task/u,
        () => applyMigration(client, migrationSql)
      )
      await client.query('ROLLBACK TO SAVEPOINT unbindable')
      expect(await boards(client)).toEqual(bound)

      await client.query('ROLLBACK')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  })
})
