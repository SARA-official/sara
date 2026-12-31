/**
 * Isolated Schema V1 proof for Train 4 (`board_view_config`).
 *
 * The harness applies every registered migration before inserting its two synthetic tenants. The
 * suite then creates deterministic Boards through the restricted runtime role, proving the
 * future-Board trigger used by normal tenant creation. The committed migration is separately
 * replayed in a rolled-back transaction after fixtures exist to prove the one-row-per-task_board
 * backfill and idempotent object definitions.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { boardMembershipService } from '../../services/BoardMembershipService'
import { BoardService } from '../../services/BoardService'
import { BoardNativeEntityTypeEnsurer } from '../../services/BoardNativeEntityTypeSeed'
import { NOOP_NATIVE_ENTITY_TYPE_ENSURER } from './brd3-native-entity-type-seed-fake-db'

const MIGRATION_FILE = resolve(
  __dirname,
  '../../../../../database/archive/schema-v1-folded-2026-10-05/migrations/V20260925000000__board_view_saved_config.sql'
)

const ALPHA = '11111111-1111-4111-8111-111111111111'
const BETA = '22222222-2222-4222-8222-222222222222'
const ALPHA_ADMIN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const ALPHA_MEMBER = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const ALPHA_LEGACY_USER = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4'
const BETA_ADMIN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5'
const ALPHA_BOARD = '55555555-5555-4555-8555-555555555550'
const BETA_BOARD = '66666666-6666-4666-8666-666666666650'
const FUTURE_BOARD = '55555555-5555-4555-8555-555555555551'
const CASCADE_BOARD = '55555555-5555-4555-8555-555555555565'
const SHARED_VIEW = '55555555-5555-4555-8555-555555555552'
const PRIVATE_ADMIN_VIEW = '55555555-5555-4555-8555-555555555553'
const PRIVATE_MEMBER_VIEW = '55555555-5555-4555-8555-555555555554'
const ALPHA_CUSTOM_TYPE = '55555555-5555-4555-8555-555555555566'
const ALPHA_CUSTOM_BOARD = '55555555-5555-4555-8555-555555555567'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const pool = new pg.Pool({ connectionString: adminUrl, max: 4 })
const database = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })

const alphaBoard = ALPHA_BOARD

function config(
  boardId: string,
  viewType: 'kanban' | 'table' | 'list' = 'table',
  orderMode: 'manual' | 'sorted' = 'sorted'
): Record<string, unknown> {
  return {
    view_type: viewType,
    schema_version: 1,
    config_version: 1,
    query: {
      scope: { entity_type_key: 'task', board_id: boardId },
      filter: null,
      sort:
        orderMode === 'sorted'
          ? [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: 'last' }]
          : [],
    },
    order_mode: orderMode,
    grouping: null,
    visible_fields: [],
    card_fields: [],
    column_layout: [],
    density: 'comfortable',
    metrics: [],
    hidden_group_keys: [],
    show_empty_groups: false,
  }
}

async function runtimeClient(
  tenantId: string,
  userId: string,
  role = 'admin'
): Promise<pg.PoolClient> {
  const client = await pool.connect()
  await client.query('SET ROLE sara_app')
  await client.query(
    `SELECT
       pg_catalog.set_config('app.tenant_id', $1, false),
       pg_catalog.set_config('app.user_id', $2, false),
       pg_catalog.set_config('app.tenant_role', $3, false),
       pg_catalog.set_config('app.is_platform_admin', 'false', false)`,
    [tenantId, userId, role]
  )
  return client
}

async function releaseRuntime(client: pg.PoolClient): Promise<void> {
  await client.query('ROLLBACK').catch(() => undefined)
  await client.query('RESET ROLE')
  await client.query('RESET app.tenant_id')
  await client.query('RESET app.user_id')
  await client.query('RESET app.tenant_role')
  await client.query('RESET app.is_platform_admin')
  client.release()
}

async function withRuntimeDatabase<T>(
  tenantId: string,
  userId: string,
  action: (transaction: Transaction<Database>) => Promise<T>
): Promise<T> {
  return database.transaction().execute(async (transaction) => {
    await sql.raw('SET LOCAL ROLE sara_app').execute(transaction)
    await sql`SELECT
      pg_catalog.set_config('app.tenant_id', ${tenantId}, true),
      pg_catalog.set_config('app.user_id', ${userId}, true),
      pg_catalog.set_config('app.tenant_role', 'admin', true),
      pg_catalog.set_config('app.is_platform_admin', 'false', true)`.execute(transaction)
    return action(transaction)
  })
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

async function epochOf(tenantId: string): Promise<bigint> {
  const result = await pool.query<{ epoch: string }>(
    'SELECT epoch FROM public.board_query_epoch WHERE tenant_id = $1',
    [tenantId]
  )
  expect(result.rows).toHaveLength(1)
  return BigInt(result.rows[0].epoch)
}

async function insertView(
  client: pg.PoolClient,
  input: {
    id: string
    boardId: string
    key: string
    name: string
    viewType: 'kanban' | 'table' | 'list'
    visibility: 'private' | 'shared'
    ownerUserId: string | null
    isDefault?: boolean
    archivedAt?: string | null
    configJson?: unknown
    revision?: string
  }
): Promise<pg.QueryResult> {
  return client.query(
    `INSERT INTO public.board_view_config (
       id, tenant_id, board_id, key, name, view_type, config_json, config_revision,
       visibility, owner_user_id, is_default, archived_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::bigint, $9, $10, $11, $12)
     RETURNING id`,
    [
      input.id,
      ALPHA,
      input.boardId,
      input.key,
      input.name,
      input.viewType,
      JSON.stringify(input.configJson ?? config(input.boardId, input.viewType)),
      input.revision ?? '1',
      input.visibility,
      input.ownerUserId,
      input.isDefault ?? false,
      input.archivedAt ?? null,
    ]
  )
}

describe('BRD5 board_view_config migration (Schema V1, isolated)', () => {
  beforeAll(async () => {
    expect(adminUrl).not.toBe('')
    await pool.query(
      `INSERT INTO public.user_roles (id, user_id, tenant_id, role)
       VALUES
         ('77777777-7777-4777-8777-777777777771', $1, $2, 'admin'),
         ('77777777-7777-4777-8777-777777777772', $3, $2, 'user'),
         ('77777777-7777-4777-8777-777777777773', $4, $5, 'admin')
       ON CONFLICT (user_id, tenant_id) DO NOTHING`,
      [ALPHA_ADMIN, ALPHA, ALPHA_MEMBER, BETA_ADMIN, BETA]
    )
    const nativeTypeEnsurer = new BoardNativeEntityTypeEnsurer({ warn: () => undefined })
    for (const tenantId of [ALPHA, BETA]) {
      await expect(nativeTypeEnsurer.ensure(database, tenantId)).resolves.toMatchObject({
        status: 'seeded',
      })
    }
    for (const fixture of [
      { tenantId: ALPHA, userId: ALPHA_ADMIN, boardId: ALPHA_BOARD, name: 'Alpha Board' },
      { tenantId: BETA, userId: BETA_ADMIN, boardId: BETA_BOARD, name: 'Beta Board' },
    ]) {
      const client = await runtimeClient(fixture.tenantId, fixture.userId)
      try {
        await client.query(
          `INSERT INTO public.task_board (id, tenant_id, name, owner_type)
           VALUES ($1, $2, $3, 'none')`,
          [fixture.boardId, fixture.tenantId, fixture.name]
        )
      } finally {
        await releaseRuntime(client)
      }
    }

    const client = await runtimeClient(ALPHA, ALPHA_ADMIN)
    try {
      await client.query(
        `INSERT INTO public.entity_type_definition
           (id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type)
         VALUES ($1, $2, 'opportunity', 'Opportunity', 'Opportunities', 'custom', 'generic_record')`,
        [ALPHA_CUSTOM_TYPE, ALPHA]
      )
      await client.query(
        `INSERT INTO public.task_board
           (id, tenant_id, name, owner_type, primary_entity_type_id)
         VALUES ($1, $2, 'Opportunities', 'none', $3)`,
        [ALPHA_CUSTOM_BOARD, ALPHA, ALPHA_CUSTOM_TYPE]
      )
    } finally {
      await releaseRuntime(client)
    }
  })

  afterAll(async () => {
    await pool.end()
  })

  it('keeps the legacy Task shape while returning truthful canonical Board metadata', async () => {
    await withRuntimeDatabase(ALPHA, ALPHA_ADMIN, async (transaction) => {
      const service = new BoardService(transaction, NOOP_NATIVE_ENTITY_TYPE_ENSURER, 'schema')
      const legacy = await service.list(ALPHA)
      const legacyTask = legacy.find((board) => board.id === ALPHA_BOARD)
      expect(legacyTask).toBeDefined()
      for (const board of legacy) {
        expect(board).not.toHaveProperty('primary_entity_type_id')
        expect(board).not.toHaveProperty('default_view_id')
        expect(board).not.toHaveProperty('version')
        expect(board).not.toHaveProperty('capabilities')
        expect(board).not.toHaveProperty('object_count')
      }

      const canonical = await service.list(ALPHA, { canonical: true })
      const task = canonical.find((board) => board.id === ALPHA_BOARD)
      const custom = canonical.find((board) => board.id === ALPHA_CUSTOM_BOARD)
      const countAvailable = boardMembershipService.usesMembershipReads

      expect(task).toMatchObject({
        primary_entity_type_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        default_view_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        version: '1',
        object_count: countAvailable ? 0 : null,
        capabilities: {
          entity_schema_read: true,
          object_query: true,
          object_count: countAvailable,
          saved_views: true,
        },
      })
      expect(task?.task_count).toBe(countAvailable ? 0 : undefined)
      expect(custom).toMatchObject({
        primary_entity_type_id: ALPHA_CUSTOM_TYPE,
        default_view_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        version: '1',
        object_count: null,
        capabilities: {
          entity_schema_read: true,
          object_query: false,
          object_count: false,
          saved_views: true,
        },
      })
      expect(custom).not.toHaveProperty('task_count')
    })
  })

  it('keeps canonical Board and default-view reads inside the active tenant', async () => {
    await withRuntimeDatabase(BETA, BETA_ADMIN, async (transaction) => {
      const service = new BoardService(transaction, NOOP_NATIVE_ENTITY_TYPE_ENSURER, 'schema')
      await expect(service.list(ALPHA, { canonical: true })).resolves.toEqual([])
    })
  })

  it('creates legacy Task and explicit custom Board bindings on the current Schema V1 chain', async () => {
    const service = new BoardService(database, NOOP_NATIVE_ENTITY_TYPE_ENSURER, 'schema')

    const taskBoard = await service.create({ tenantId: ALPHA, name: 'Runtime Task Board' })
    const customBoard = await service.create({
      tenantId: ALPHA,
      name: 'Runtime Opportunity Board',
      primaryEntityTypeId: ALPHA_CUSTOM_TYPE,
    })

    await expect(service.get(taskBoard.id, ALPHA, { canonical: true })).resolves.toMatchObject({
      primary_entity_type_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    })
    await expect(service.get(customBoard.id, ALPHA, { canonical: true })).resolves.toMatchObject({
      primary_entity_type_id: ALPHA_CUSTOM_TYPE,
    })
    await expect(
      service.create({
        tenantId: BETA,
        name: 'Cross-tenant binding',
        primaryEntityTypeId: ALPHA_CUSTOM_TYPE,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
  })

  it('installs the reviewed owner, columns, foreign keys, policy, grants and triggers', async () => {
    const relation = await pool.query<{
      owner: string
      rls: boolean
      force_rls: boolean
    }>(
      `SELECT pg_catalog.pg_get_userbyid(relowner) AS owner,
              relrowsecurity AS rls,
              relforcerowsecurity AS force_rls
         FROM pg_catalog.pg_class
        WHERE oid = 'public.board_view_config'::regclass`
    )
    expect(relation.rows).toEqual([{ owner: 'sara_migration_admin', rls: true, force_rls: true }])

    const columns = await pool.query<{
      column_name: string
      data_type: string
      is_nullable: string
    }>(
      `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'board_view_config'
        ORDER BY ordinal_position`
    )
    expect(columns.rows).toEqual([
      { column_name: 'id', data_type: 'uuid', is_nullable: 'NO' },
      { column_name: 'tenant_id', data_type: 'uuid', is_nullable: 'NO' },
      { column_name: 'board_id', data_type: 'uuid', is_nullable: 'NO' },
      { column_name: 'key', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'name', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'view_type', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'config_json', data_type: 'jsonb', is_nullable: 'NO' },
      { column_name: 'config_revision', data_type: 'bigint', is_nullable: 'NO' },
      { column_name: 'visibility', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'owner_user_id', data_type: 'uuid', is_nullable: 'YES' },
      { column_name: 'is_default', data_type: 'boolean', is_nullable: 'NO' },
      { column_name: 'archived_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
      { column_name: 'created_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
      { column_name: 'updated_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
    ])

    const foreignKeys = await pool.query<{ name: string; definition: string }>(
      `SELECT conname AS name, pg_catalog.pg_get_constraintdef(oid, true) AS definition
         FROM pg_catalog.pg_constraint
        WHERE conrelid = 'public.board_view_config'::regclass
          AND contype = 'f'
        ORDER BY conname`
    )
    expect(foreignKeys.rows).toEqual([
      {
        name: 'board_view_config_board_tenant_fkey',
        definition:
          'FOREIGN KEY (board_id, tenant_id) REFERENCES task_board(id, tenant_id) ON DELETE CASCADE',
      },
      {
        name: 'board_view_config_owner_tenant_fkey',
        definition:
          'FOREIGN KEY (owner_user_id, tenant_id) REFERENCES user_roles(user_id, tenant_id) ON DELETE CASCADE',
      },
    ])
    expect(foreignKeys.rows.every((row) => !row.definition.includes('board_view'))).toBe(true)

    const privileges = await pool.query<{
      select_ok: boolean
      insert_ok: boolean
      update_ok: boolean
      delete_ok: boolean
      truncate_ok: boolean
      service_read: boolean
    }>(`SELECT
          has_table_privilege('sara_app', 'public.board_view_config', 'SELECT') AS select_ok,
          has_table_privilege('sara_app', 'public.board_view_config', 'INSERT') AS insert_ok,
          has_table_privilege('sara_app', 'public.board_view_config', 'UPDATE') AS update_ok,
          has_table_privilege('sara_app', 'public.board_view_config', 'DELETE') AS delete_ok,
          has_table_privilege('sara_app', 'public.board_view_config', 'TRUNCATE') AS truncate_ok,
          has_table_privilege('service_role', 'public.board_view_config', 'SELECT') AS service_read`)
    expect(privileges.rows).toEqual([
      {
        select_ok: true,
        insert_ok: true,
        update_ok: true,
        delete_ok: true,
        truncate_ok: false,
        service_read: false,
      },
    ])

    const triggers = await pool.query<{ table_name: string; trigger_name: string }>(
      `SELECT relation.relname AS table_name, trigger_record.tgname AS trigger_name
         FROM pg_catalog.pg_trigger AS trigger_record
         JOIN pg_catalog.pg_class AS relation ON relation.oid = trigger_record.tgrelid
        WHERE NOT trigger_record.tgisinternal
          AND (
            (trigger_record.tgrelid = 'public.board_view_config'::regclass
              AND trigger_record.tgname IN (
                'board_view_config_before_delete',
                'board_view_config_before_update',
                'board_query_epoch_bump'
              ))
            OR (trigger_record.tgrelid = 'public.task_board'::regclass
              AND trigger_record.tgname = 'board_view_config_ensure_legacy')
          )
        ORDER BY 1, 2`
    )
    expect(triggers.rows).toEqual([
      { table_name: 'board_view_config', trigger_name: 'board_query_epoch_bump' },
      { table_name: 'board_view_config', trigger_name: 'board_view_config_before_delete' },
      { table_name: 'board_view_config', trigger_name: 'board_view_config_before_update' },
      { table_name: 'task_board', trigger_name: 'board_view_config_ensure_legacy' },
    ])
  })

  it('keeps every BRD2 legacy view in one-to-one parity with canonical legacy config', async () => {
    for (const [tenantId, userId] of [
      [ALPHA, ALPHA_ADMIN],
      [BETA, BETA_ADMIN],
    ] as const) {
      const client = await runtimeClient(tenantId, userId)
      try {
        const counts = await client.query<{
          boards: string
          legacy_views: string
          legacy_configs: string
          mismatches: string
        }>(`SELECT
              (SELECT count(*) FROM public.task_board) AS boards,
              (SELECT count(*) FROM public.board_view WHERE key = 'legacy-kanban') AS legacy_views,
              (SELECT count(*) FROM public.board_view_config WHERE key = 'legacy-kanban') AS legacy_configs,
              (SELECT count(*)
                 FROM public.board_view AS legacy_view
                 FULL JOIN public.board_view_config AS legacy_config
                   ON legacy_config.tenant_id = legacy_view.tenant_id
                  AND legacy_config.board_id = legacy_view.board_id
                  AND legacy_config.key = legacy_view.key
                WHERE COALESCE(legacy_view.key, legacy_config.key) = 'legacy-kanban'
                  AND (legacy_view.id IS NULL OR legacy_config.id IS NULL)) AS mismatches`)
        expect(Number(counts.rows[0].boards)).toBeGreaterThan(0)
        expect(counts.rows[0].legacy_views).toBe(counts.rows[0].boards)
        expect(counts.rows[0].legacy_configs).toBe(counts.rows[0].boards)
        expect(counts.rows[0].mismatches).toBe('0')
      } finally {
        await releaseRuntime(client)
      }
    }

    const legacy = await pool.query<{
      config_revision: string
      visibility: string
      owner_user_id: string | null
      is_default: boolean
      archived_at: Date | null
      config_json: Record<string, unknown>
    }>(
      `SELECT config_revision, visibility, owner_user_id, is_default, archived_at, config_json
         FROM public.board_view_config
        WHERE tenant_id = $1 AND board_id = $2 AND key = 'legacy-kanban'`,
      [ALPHA, alphaBoard]
    )
    expect(legacy.rows).toHaveLength(1)
    expect(legacy.rows[0]).toMatchObject({
      config_revision: '1',
      visibility: 'shared',
      owner_user_id: null,
      is_default: true,
      archived_at: null,
      config_json: config(alphaBoard, 'kanban', 'manual'),
    })
  })

  it('creates the legacy BRD2 view and BRD5 config together for a future Board', async () => {
    const client = await runtimeClient(ALPHA, ALPHA_ADMIN)
    try {
      await client.query(
        `INSERT INTO public.task_board (id, tenant_id, name, owner_type)
         VALUES ($1, $2, 'Future saved-view Board', 'none')`,
        [FUTURE_BOARD, ALPHA]
      )
      const rows = await client.query<{ legacy_views: string; legacy_configs: string }>(
        `SELECT
          (SELECT count(*) FROM public.board_view
            WHERE tenant_id = $1 AND board_id = $2 AND key = 'legacy-kanban') AS legacy_views,
          (SELECT count(*) FROM public.board_view_config
            WHERE tenant_id = $1 AND board_id = $2 AND key = 'legacy-kanban') AS legacy_configs`,
        [ALPHA, FUTURE_BOARD]
      )
      expect(rows.rows).toEqual([{ legacy_views: '1', legacy_configs: '1' }])
    } finally {
      await releaseRuntime(client)
    }
  })

  it('protects a legacy config from direct deletion while allowing its Board cascade', async () => {
    const client = await runtimeClient(ALPHA, ALPHA_ADMIN)
    try {
      await client.query(
        `INSERT INTO public.task_board (id, tenant_id, name, owner_type)
         VALUES ($1, $2, 'Cascade saved-view Board', 'none')`,
        [CASCADE_BOARD, ALPHA]
      )

      await expectPgFailure('23514', () =>
        client.query(
          `DELETE FROM public.board_view_config
            WHERE tenant_id = $1 AND board_id = $2 AND key = 'legacy-kanban'`,
          [ALPHA, CASCADE_BOARD]
        )
      )

      const removedBoard = await client.query(
        'DELETE FROM public.task_board WHERE tenant_id = $1 AND id = $2 RETURNING id',
        [ALPHA, CASCADE_BOARD]
      )
      expect(removedBoard.rows).toEqual([{ id: CASCADE_BOARD }])

      const removedConfig = await client.query(
        'SELECT 1 FROM public.board_view_config WHERE tenant_id = $1 AND board_id = $2',
        [ALPHA, CASCADE_BOARD]
      )
      expect(removedConfig.rowCount).toBe(0)
    } finally {
      await releaseRuntime(client)
    }
  })

  it('persists valid shared and private configs and rejects invalid ownership and payloads', async () => {
    const client = await runtimeClient(ALPHA, ALPHA_ADMIN)
    try {
      await insertView(client, {
        id: SHARED_VIEW,
        boardId: alphaBoard,
        key: 'team-table',
        name: 'Team table',
        viewType: 'table',
        visibility: 'shared',
        ownerUserId: null,
      })
      await insertView(client, {
        id: PRIVATE_ADMIN_VIEW,
        boardId: alphaBoard,
        key: 'my-list',
        name: 'My list',
        viewType: 'list',
        visibility: 'private',
        ownerUserId: ALPHA_ADMIN,
        isDefault: true,
      })
      await insertView(client, {
        id: PRIVATE_MEMBER_VIEW,
        boardId: alphaBoard,
        key: 'member-list',
        name: 'Member list',
        viewType: 'list',
        visibility: 'private',
        ownerUserId: ALPHA_MEMBER,
        isDefault: true,
      })

      await expectPgFailure('23514', () =>
        insertView(client, {
          id: '55555555-5555-4555-8555-555555555555',
          boardId: alphaBoard,
          key: 'ownerless-private',
          name: 'Ownerless',
          viewType: 'table',
          visibility: 'private',
          ownerUserId: null,
        })
      )
      await expectPgFailure('23503', () =>
        insertView(client, {
          id: '55555555-5555-4555-8555-555555555556',
          boardId: alphaBoard,
          key: 'cross-tenant-owner',
          name: 'Cross tenant',
          viewType: 'table',
          visibility: 'private',
          ownerUserId: BETA_ADMIN,
        })
      )
      await expectPgFailure('23503', () =>
        insertView(client, {
          id: '55555555-5555-4555-8555-555555555566',
          boardId: alphaBoard,
          key: 'legacy-profile-owner',
          name: 'Legacy profile owner',
          viewType: 'table',
          visibility: 'private',
          ownerUserId: ALPHA_LEGACY_USER,
        })
      )
      await expectPgFailure('23514', () =>
        insertView(client, {
          id: '55555555-5555-4555-8555-555555555557',
          boardId: alphaBoard,
          key: 'manual-custom',
          name: 'Manual custom',
          viewType: 'kanban',
          visibility: 'shared',
          ownerUserId: null,
          configJson: config(alphaBoard, 'kanban', 'manual'),
        })
      )
      await expectPgFailure('23514', () =>
        insertView(client, {
          id: '55555555-5555-4555-8555-555555555558',
          boardId: alphaBoard,
          key: 'bad-json',
          name: 'Bad JSON',
          viewType: 'table',
          visibility: 'shared',
          ownerUserId: null,
          configJson: [],
        })
      )
      await expectPgFailure('23514', () =>
        insertView(client, {
          id: '55555555-5555-4555-8555-555555555559',
          boardId: alphaBoard,
          key: 'archived-default',
          name: 'Archived default',
          viewType: 'table',
          visibility: 'shared',
          ownerUserId: null,
          isDefault: true,
          archivedAt: '2026-09-24T00:00:00Z',
        })
      )
      await expectPgFailure('23514', () =>
        insertView(client, {
          id: '55555555-5555-4555-8555-555555555560',
          boardId: alphaBoard,
          key: 'bad-revision',
          name: 'Bad revision',
          viewType: 'table',
          visibility: 'shared',
          ownerUserId: null,
          revision: '0',
        })
      )
    } finally {
      await releaseRuntime(client)
    }
  })

  it('enforces shared and per-user active default uniqueness', async () => {
    const client = await runtimeClient(ALPHA, ALPHA_ADMIN)
    try {
      await expectPgFailure('23505', () =>
        insertView(client, {
          id: '55555555-5555-4555-8555-555555555561',
          boardId: alphaBoard,
          key: 'second-shared-default',
          name: 'Second shared default',
          viewType: 'table',
          visibility: 'shared',
          ownerUserId: null,
          isDefault: true,
        })
      )

      await client.query(
        `UPDATE public.board_view_config
            SET is_default = FALSE, config_revision = config_revision + 1
          WHERE tenant_id = $1 AND board_id = $2 AND key = 'legacy-kanban'`,
        [ALPHA, alphaBoard]
      )
      const customDefault = await insertView(client, {
        id: '55555555-5555-4555-8555-555555555561',
        boardId: alphaBoard,
        key: 'second-shared-default',
        name: 'Second shared default',
        viewType: 'table',
        visibility: 'shared',
        ownerUserId: null,
        isDefault: true,
      })
      expect(customDefault.rows).toEqual([{ id: '55555555-5555-4555-8555-555555555561' }])

      await expectPgFailure('23505', () =>
        insertView(client, {
          id: '55555555-5555-4555-8555-555555555562',
          boardId: alphaBoard,
          key: 'second-admin-default',
          name: 'Second admin default',
          viewType: 'table',
          visibility: 'private',
          ownerUserId: ALPHA_ADMIN,
          isDefault: true,
        })
      )
    } finally {
      await releaseRuntime(client)
    }
  })

  it('cascades private views when their tenant membership is removed', async () => {
    const client = await runtimeClient(ALPHA, ALPHA_ADMIN)
    try {
      await client.query('BEGIN')
      const removedRole = await client.query(
        'DELETE FROM public.user_roles WHERE tenant_id = $1 AND user_id = $2 RETURNING user_id',
        [ALPHA, ALPHA_MEMBER]
      )
      expect(removedRole.rows).toEqual([{ user_id: ALPHA_MEMBER }])

      const removedView = await client.query(
        'SELECT 1 FROM public.board_view_config WHERE tenant_id = $1 AND id = $2',
        [ALPHA, PRIVATE_MEMBER_VIEW]
      )
      expect(removedView.rowCount).toBe(0)
      await client.query('ROLLBACK')

      const restoredView = await client.query(
        'SELECT 1 FROM public.board_view_config WHERE tenant_id = $1 AND id = $2',
        [ALPHA, PRIVATE_MEMBER_VIEW]
      )
      expect(restoredView.rowCount).toBe(1)
    } finally {
      await releaseRuntime(client)
    }
  })

  it('supports compare-and-swap while rejecting stale or identity-changing updates', async () => {
    const client = await runtimeClient(ALPHA, ALPHA_ADMIN)
    try {
      const first = await client.query(
        `UPDATE public.board_view_config
            SET name = 'Team table revised', config_revision = config_revision + 1
          WHERE id = $1 AND tenant_id = $2 AND config_revision = 1
          RETURNING config_revision`,
        [SHARED_VIEW, ALPHA]
      )
      expect(first.rows).toEqual([{ config_revision: '2' }])

      const stale = await client.query(
        `UPDATE public.board_view_config
            SET name = 'Stale overwrite', config_revision = config_revision + 1
          WHERE id = $1 AND tenant_id = $2 AND config_revision = 1
          RETURNING id`,
        [SHARED_VIEW, ALPHA]
      )
      expect(stale.rowCount).toBe(0)

      await expectPgFailure('40001', () =>
        client.query(
          `UPDATE public.board_view_config SET name = 'No revision bump'
            WHERE id = $1 AND tenant_id = $2`,
          [SHARED_VIEW, ALPHA]
        )
      )
      await expectPgFailure('23514', () =>
        client.query(
          `UPDATE public.board_view_config
              SET key = 'changed-identity', config_revision = config_revision + 1
            WHERE id = $1 AND tenant_id = $2`,
          [SHARED_VIEW, ALPHA]
        )
      )
    } finally {
      await releaseRuntime(client)
    }
  })

  it('enforces tenant RLS for reads and writes', async () => {
    const alphaClient = await runtimeClient(ALPHA, ALPHA_ADMIN)
    const betaClient = await runtimeClient(BETA, BETA_ADMIN)
    try {
      const alphaVisible = await alphaClient.query<{ tenant_id: string }>(
        'SELECT DISTINCT tenant_id FROM public.board_view_config'
      )
      expect(alphaVisible.rows).toEqual([{ tenant_id: ALPHA }])

      const betaVisible = await betaClient.query<{ tenant_id: string }>(
        'SELECT DISTINCT tenant_id FROM public.board_view_config'
      )
      expect(betaVisible.rows).toEqual([{ tenant_id: BETA }])

      const hiddenWrite = await alphaClient.query(
        `UPDATE public.board_view_config
            SET name = 'Cross tenant', config_revision = config_revision + 1
          WHERE tenant_id = $1
          RETURNING id`,
        [BETA]
      )
      expect(hiddenWrite.rowCount).toBe(0)
    } finally {
      await releaseRuntime(alphaClient)
      await releaseRuntime(betaClient)
    }
  })

  it('advances the existing Board query epoch on commit and not on rollback', async () => {
    const client = await runtimeClient(ALPHA, ALPHA_ADMIN)
    try {
      const before = await epochOf(ALPHA)
      await client.query('BEGIN')
      await insertView(client, {
        id: '55555555-5555-4555-8555-555555555563',
        boardId: FUTURE_BOARD,
        key: 'epoch-commit',
        name: 'Epoch commit',
        viewType: 'table',
        visibility: 'shared',
        ownerUserId: null,
      })
      await client.query('COMMIT')
      expect(await epochOf(ALPHA)).toBe(before + 1n)

      const beforeRollback = await epochOf(ALPHA)
      await client.query('BEGIN')
      await insertView(client, {
        id: '55555555-5555-4555-8555-555555555564',
        boardId: FUTURE_BOARD,
        key: 'epoch-rollback',
        name: 'Epoch rollback',
        viewType: 'table',
        visibility: 'shared',
        ownerUserId: null,
      })
      await client.query('ROLLBACK')
      expect(await epochOf(ALPHA)).toBe(beforeRollback)
    } finally {
      await releaseRuntime(client)
    }
  })

  it('replays the migration after fixtures and backfills exactly one legacy config per Board', async () => {
    const migrationSql = readFileSync(MIGRATION_FILE, 'utf8')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE sara_migration_admin')
      await client.query(migrationSql)

      const parity = await client.query<{
        boards: string
        legacy_configs: string
        missing: string
      }>(`SELECT
            (SELECT count(*) FROM public.task_board) AS boards,
            (SELECT count(*) FROM public.board_view_config WHERE key = 'legacy-kanban') AS legacy_configs,
            (SELECT count(*)
               FROM public.task_board AS board_record
               LEFT JOIN public.board_view_config AS config_record
                 ON config_record.tenant_id = board_record.tenant_id
                AND config_record.board_id = board_record.id
                AND config_record.key = 'legacy-kanban'
              WHERE config_record.id IS NULL) AS missing`)
      expect(parity.rows[0].legacy_configs).toBe(parity.rows[0].boards)
      expect(parity.rows[0].missing).toBe('0')
      await client.query('ROLLBACK')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  })
})
