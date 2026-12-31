import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import { BoardMembershipService } from '../../services/BoardMembershipService'
import { BoardService, type BoardScopeInput } from '../../services/BoardService'

vi.mock('../../config/env', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../config/env')>()
  return {
    ...original,
    env: { ...original.env, SARA_BOARD_MEMBERSHIP_MODE: 'membership' },
  }
})

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
const pool = new pg.Pool({ connectionString: adminUrl, max: 1 })
const tenantId = randomUUID()
const boardId = randomUUID()
const initiativeId = randomUUID()
const legacyTaskId = randomUUID()
const explicitTaskId = randomUUID()
const matchingTaskIds = [randomUUID(), randomUUID()]
const scope: BoardScopeInput = {
  scopeType: 'initiative',
  scopeObjectId: initiativeId,
  mode: 'include',
}

pool.on('connect', (client) => {
  void client.query('SET ROLE sara_app')
  void client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [tenantId])
  void client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
})

const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
const boards = new BoardService(db)
const memberships = new BoardMembershipService(db, 'membership')

async function snapshot() {
  const [scopes, origins, active] = await Promise.all([
    db
      .selectFrom('board_scope')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .orderBy('id')
      .execute(),
    db
      .selectFrom('board_membership_origin')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .orderBy('id')
      .execute(),
    db
      .selectFrom('board_membership as membership')
      .innerJoin('object_ref as ref', (join) =>
        join
          .onRef('ref.id', '=', 'membership.object_ref_id')
          .onRef('ref.tenant_id', '=', 'membership.tenant_id')
      )
      .select(['ref.object_id', 'membership.winning_origin_kind'])
      .where('membership.tenant_id', '=', tenantId)
      .where('membership.board_id', '=', boardId)
      .where('membership.is_active', '=', true)
      .orderBy('ref.object_id')
      .execute(),
  ])
  return { scopes, origins, active }
}

beforeAll(async () => {
  expect(adminUrl).not.toBe('')
  const hatId = randomUUID()
  await admin.query("INSERT INTO public.tenant (id, name) VALUES ($1, 'TEST Board scope preview')", [
    tenantId,
  ])
  await admin.query("INSERT INTO public.hats (id, tenant_id, name) VALUES ($1, $2, 'TEST Hat')", [
    hatId,
    tenantId,
  ])
  await admin.query(
    "INSERT INTO public.initiative (id, tenant_id, hat_id, name) VALUES ($1, $2, $3, 'TEST Initiative')",
    [initiativeId, tenantId, hatId]
  )
  await admin.query(
    `INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_kind, source_hash)
     VALUES ($1, 'initiative', $2, 'system_created', 'board-scope-preview')
     ON CONFLICT (tenant_id, object_type, object_id) DO NOTHING`,
    [tenantId, initiativeId]
  )
  await admin.query(
    "INSERT INTO public.task_board (id, tenant_id, name) VALUES ($1, $2, 'TEST Board')",
    [boardId, tenantId]
  )
  await admin.query(
    `INSERT INTO public.task (id, tenant_id, hat_id, board_id, initiative_id, title)
     VALUES ($1, $5, $6, $7, NULL, 'TEST Primary'),
            ($2, $5, $6, NULL, NULL, 'TEST Explicit'),
            ($3, $5, $6, NULL, $8, 'TEST Match 1'),
            ($4, $5, $6, NULL, $8, 'TEST Match 2')`,
    [legacyTaskId, explicitTaskId, ...matchingTaskIds, tenantId, hatId, boardId, initiativeId]
  )
  await boards.replaceScopes(boardId, tenantId, [])
  await memberships.setExplicit(tenantId, explicitTaskId, boardId, randomUUID(), 'include')
})

afterAll(async () => {
  await db.destroy()
  await admin.end()
})

describe('Board scope preview on Schema V1', () => {
  it('predicts adding and removing a scope while rolling back scope and origin changes', async () => {
    const baseline = await snapshot()
    expect(baseline.active).toHaveLength(2)
    expect(baseline.active).toEqual(
      expect.arrayContaining([
        { object_id: legacyTaskId, winning_origin_kind: 'legacy_primary' },
        { object_id: explicitTaskId, winning_origin_kind: 'explicit' },
      ])
    )

    await expect(boards.previewScopes(boardId, tenantId, [scope])).resolves.toEqual({
      keep: '2',
      add: '2',
      remove: '0',
    })
    expect(await snapshot()).toEqual(baseline)
    await boards.replaceScopes(boardId, tenantId, [scope])
    const withScope = await snapshot()
    expect(withScope.active).toHaveLength(4)
    expect(withScope.active).toEqual(
      expect.arrayContaining([
        ...baseline.active,
        ...matchingTaskIds.map((object_id) => ({ object_id, winning_origin_kind: 'scope' })),
      ])
    )

    await expect(boards.previewScopes(boardId, tenantId, [])).resolves.toEqual({
      keep: '2',
      add: '0',
      remove: '2',
    })
    expect(await snapshot()).toEqual(withScope)
    await boards.replaceScopes(boardId, tenantId, [])
    expect((await snapshot()).active).toEqual(baseline.active)
  })

  it('preserves the not-found error for an unknown Board', async () => {
    await expect(boards.previewScopes(randomUUID(), tenantId, [])).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOT_FOUND',
    })
  })
})

describe('Board type rule on a Task Board (Schema V1)', () => {
  const typeBoardId = randomUUID()

  async function typeBoardState() {
    const [board, scopes, active] = await Promise.all([
      db
        .selectFrom('task_board')
        .select(['type_rule'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', typeBoardId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('board_scope')
        .select(['scope_type', 'mode'])
        .where('tenant_id', '=', tenantId)
        .where('board_id', '=', typeBoardId)
        .execute(),
      db
        .selectFrom('board_membership')
        .select(['object_ref_id', 'winning_origin_kind'])
        .where('tenant_id', '=', tenantId)
        .where('board_id', '=', typeBoardId)
        .where('is_active', '=', true)
        .orderBy('object_ref_id')
        .execute(),
    ])
    return { typeRule: board.type_rule, scopes, active }
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO public.entity_type_definition
         (tenant_id, key, name_singular, name_plural, entity_kind, backing_type,
          backing_object_type, backing_table)
       VALUES ($1, 'task', 'Task', 'Tasks', 'system', 'native_table', 'task', 'task')
       ON CONFLICT DO NOTHING`,
      [tenantId]
    )
    const taskType = await admin.query(
      "SELECT id FROM public.entity_type_definition WHERE tenant_id = $1 AND key = 'task'",
      [tenantId]
    )
    await admin.query(
      `INSERT INTO public.task_board (id, tenant_id, name, primary_entity_type_id)
       VALUES ($1, $2, 'TEST Type Board', $3)`,
      [typeBoardId, tenantId, taskType.rows[0].id]
    )
  })

  it('previews exactly and then includes or drops every live Task by the type rule', async () => {
    const baseline = await typeBoardState()
    expect(baseline).toEqual({ typeRule: 'auto', scopes: [], active: [] })

    await expect(boards.previewScopes(typeBoardId, tenantId, [], 'on')).resolves.toEqual({
      keep: '0',
      add: '4',
      remove: '0',
    })
    expect(await typeBoardState()).toEqual(baseline)

    await boards.replaceScopes(typeBoardId, tenantId, [], 'on')
    const on = await typeBoardState()
    expect(on.typeRule).toBe('on')
    expect(on.scopes).toEqual([{ scope_type: 'entity_type', mode: 'include' }])
    expect(on.active).toHaveLength(4)
    expect(on.active.every((row) => row.winning_origin_kind === 'scope')).toBe(true)

    // A scope replace that omits the type rule keeps it.
    await boards.replaceScopes(typeBoardId, tenantId, [])
    expect(await typeBoardState()).toEqual(on)

    await expect(boards.previewScopes(typeBoardId, tenantId, [], 'off')).resolves.toEqual({
      keep: '0',
      add: '0',
      remove: '4',
    })
    expect(await typeBoardState()).toEqual(on)

    await boards.replaceScopes(typeBoardId, tenantId, [], 'off')
    expect(await typeBoardState()).toEqual({ typeRule: 'off', scopes: [], active: [] })
  })
})
