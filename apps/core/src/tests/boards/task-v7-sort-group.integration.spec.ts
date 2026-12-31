import { randomUUID } from 'node:crypto'
import {
  BoardQueryResultResponseSchema,
  BoardQuerySchema,
  BoardViewQuerySchema,
  type BoardQuery,
  type BoardQuerySort,
} from '@sara/contracts'
import pg from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { closeDatabase, getDatabase } from '../../config/database'
import { env } from '../../config/env'
import { BoardQueryService } from '../../services/BoardQueryService'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL
const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
const tenantId = randomUUID()
const userId = randomUUID()
const agentId = randomUUID()
const boardId = randomUUID()
const initiativeId = randomUUID()
const [areaZ, areaA, emptyArea] = Array.from({ length: 3 }, () => randomUUID())
const [categoryZ, categoryA, emptyCategory] = Array.from({ length: 3 }, () => randomUUID())
const [milestoneZ, milestoneA, emptyMilestone] = Array.from({ length: 3 }, () => randomUUID())
const taskIds = Array.from({ length: 6 }, () => randomUUID())
const scope = { entity_type_key: 'task', board_id: boardId } as const
const tenant = { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false } as const
const principal = { id: userId, tenantRole: 'admin', isPlatformAdmin: false, requesterKind: 'human' } as const
const sort = (
  field_key: string,
  field_type: BoardQuerySort['field_type'],
  direction: BoardQuerySort['direction'] = 'asc'
): BoardQuerySort => ({ field_key, field_type, direction, nulls: 'last' })

let service: BoardQueryService

async function query(options: Partial<BoardQuery> = {}, cursor?: string | null, limit = 50) {
  const request = BoardQuerySchema.parse({ scope, filter: null, sort: [], ...options })
  return runWithDatabaseTenantContext(tenant, async () =>
    BoardQueryResultResponseSchema.parse(await service.runQuery({
      tenantId,
      principal,
      query: request,
      page: { limit, cursor },
    }))
  )
}

async function taskField(key: string) {
  const { rows } = await admin.query<{ field_id: string }>(
    `SELECT field.id AS field_id FROM public.entity_field_definition AS field
     JOIN public.entity_type_definition AS type ON type.id = field.entity_type_id
       AND type.tenant_id = field.tenant_id
     WHERE field.tenant_id = $1 AND type.key = 'task' AND field.key = $2 AND field.is_system`,
    [tenantId, key]
  )
  expect(rows).toHaveLength(1)
  return { scope: 'object' as const, field_id: rows[0]!.field_id }
}

beforeAll(async () => {
  expect(adminUrl, 'Use the managed disposable Schema V1 database').toBeTruthy()
  expect(env.DATABASE_URL).toContain('sara_app')
  service = new BoardQueryService(getDatabase(), 'schema', {
    cursorSecret: () => Buffer.alloc(32, 8),
  })
  const hatId = randomUUID()
  const email = `test-v7-sort-${userId}@tenant-isolation.invalid`
  await admin.query("INSERT INTO public.tenant (id, name) VALUES ($1, 'TEST Sort and group')", [tenantId])
  await admin.query(
    "INSERT INTO auth.users (id, aud, role, email, confirmed_at) VALUES ($1, 'authenticated', 'authenticated', $2, now())",
    [userId, email]
  )
  await admin.query(
    `INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role, display_name, is_active)
     VALUES ($1, $1, $2, $3, 'admin', 'TEST Z Assignee', true)
     ON CONFLICT (user_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, role = EXCLUDED.role,
       display_name = EXCLUDED.display_name, is_active = EXCLUDED.is_active`,
    [userId, email, tenantId]
  )
  await admin.query("INSERT INTO public.user_roles (user_id, tenant_id, role) VALUES ($1, $2, 'admin')", [userId, tenantId])
  await admin.query(
    `INSERT INTO public.agent (id, tenant_id, name, display_name, role, agent_key, status)
     VALUES ($1, $2, 'TEST Agent', 'TEST A Assignee', 'project', 'test_task_sort_agent', 'active')`,
    [agentId, tenantId]
  )
  await admin.query("INSERT INTO public.hats (id, tenant_id, name) VALUES ($1, $2, 'TEST Hat')", [hatId, tenantId])
  await admin.query("INSERT INTO public.initiative (id, tenant_id, hat_id, name) VALUES ($1, $2, $3, 'TEST Initiative')", [initiativeId, tenantId, hatId])
  await admin.query(
    `INSERT INTO public.task_board (id, tenant_id, name, owner_type, initiative_id)
     VALUES ($1, $2, 'TEST Sort and group', 'initiative', $3)`,
    [boardId, tenantId, initiativeId]
  )
  await admin.query(
    `INSERT INTO public.task_board_area (id, tenant_id, board_id, name, sort_order)
     VALUES ($1, $4, $5, 'TEST Z Area', 0), ($2, $4, $5, 'TEST A Area', 1), ($3, $4, $5, 'TEST Empty Area', 2)`,
    [areaZ, areaA, emptyArea, tenantId, boardId]
  )
  await admin.query(
    `INSERT INTO public.task_board_category (id, tenant_id, board_id, name, sort_order)
     VALUES ($1, $4, $5, 'TEST Z Category', 0), ($2, $4, $5, 'TEST A Category', 1),
       ($3, $4, $5, 'TEST Empty Category', 2)`,
    [categoryZ, categoryA, emptyCategory, tenantId, boardId]
  )
  await admin.query(
    `INSERT INTO public.initiative_deliverable (id, tenant_id, initiative_id, title, sort_order)
     VALUES ($1, $4, $5, 'TEST Z Milestone', 0), ($2, $4, $5, 'TEST A Milestone', 1),
       ($3, $4, $5, 'TEST Empty Milestone', 2)`,
    [milestoneZ, milestoneA, emptyMilestone, tenantId, initiativeId]
  )
  for (const [index, priority, effort, human, agent, area, category, milestone] of [
    [0, 'urgent', 60, userId, null, areaZ, categoryA, milestoneZ],
    [1, 'high', 1, null, agentId, areaA, categoryZ, milestoneA],
    [2, 'urgent', 15, null, null, areaA, categoryZ, milestoneA],
    [3, 'medium', 5, userId, null, null, null, null],
    [4, 'low', 0, null, null, null, null, null],
    [5, 'urgent', 0, null, null, null, null, null],
  ] as const) {
    await admin.query(
      `INSERT INTO public.task (id, tenant_id, hat_id, board_id, initiative_id, title, priority,
         due_date, effort_minutes, assignee_user_profile_id, assigned_agent_id, area_id, category_id, milestone_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [taskIds[index], tenantId, hatId, boardId, initiativeId, `TEST Task ${index}`, priority,
        index === 3 || index === 4 ? '2026-12-06T12:00:00Z' : '2026-12-05T12:00:00Z',
        effort, human, agent, area, category, milestone]
    )
  }
  const { rows: refs } = await admin.query<{ id: string }>(
    `INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_kind, source_hash, visibility_scope)
     SELECT $1, 'task', task_id, 'system_created', 'test-task-sort-' || task_id::text,
       CASE WHEN ordinality = 6 THEN 'scope' ELSE 'tenant' END
     FROM unnest($2::uuid[]) WITH ORDINALITY AS tasks(task_id, ordinality)
     RETURNING id`,
    [tenantId, taskIds]
  )
  const { rows: memberships } = await admin.query<{ id: string }>(
    `INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id)
     SELECT $1, $2, unnest($3::uuid[]) RETURNING id`,
    [tenantId, boardId, refs.map(({ id }) => id)]
  )
  await admin.query(
    `INSERT INTO public.board_membership_origin (tenant_id, board_id, membership_id, origin_kind, origin_key, effect)
     SELECT $1, $2, unnest($3::uuid[]), 'explicit', 'explicit', 'include'`,
    [tenantId, boardId, memberships.map(({ id }) => id)]
  )
  // The canonical first query seeds native field definitions for this new tenant.
  await query()
}, 30_000)

afterAll(async () => {
  await closeDatabase()
  await admin.end()
})

it('sorts the authorized page by due date, rank and effort across cursor pages', async () => {
  const chain = [sort('due_date', 'datetime'), sort('priority', 'text'), sort('effort_minutes', 'number')]
  const first = await query({ sort: chain }, null, 2)
  expect(first.next_cursor).toBeTruthy()
  const second = await query({ sort: chain }, first.next_cursor, 2)
  expect(second.next_cursor).toBeTruthy()
  const last = await query({ sort: chain }, second.next_cursor, 2)
  expect(last.next_cursor).toBeNull()
  expect([...first.rows, ...second.rows, ...last.rows].map(({ id }) => id))
    .toEqual([2, 0, 1, 3, 4].map((index) => taskIds[index]))

  for (const [key, order] of [
    ['assignee_id', [1, 3, 0, 4, 2]],
    ['area_id', [1, 2, 0, 4, 3]],
    ['milestone_id', [1, 2, 0, 4, 3]],
    ['category_id', [0, 1, 2, 4, 3]],
  ] as const) {
    const result = await query({ sort: [sort(key, 'select'), sort('effort_minutes', 'number')] })
    expect(result.rows.map(({ id }) => id)).toEqual(order.map((index) => taskIds[index]))
  }
  const four = [...chain, sort('updated_at', 'datetime', 'desc')]
  expect(BoardQuerySchema.safeParse({ scope, filter: null, sort: four }).success).toBe(true)
  expect(BoardViewQuerySchema.safeParse({ scope, filter: null, sort: [...four, sort('title', 'text')] }).success)
    .toBe(false)
})

it('counts native groups and swimlanes including configured options with zero tasks', async () => {
  const grouping = {
    field: await taskField('assignee_id'),
    mode: 'single',
    subgroup: { field: await taskField('milestone_id'), mode: 'single' },
    hidden_group_keys: [],
    show_empty_groups: true,
  } as const
  const projected = await query({
    grouping,
    sort: [sort('assignee_id', 'select'), sort('priority', 'text')],
    projection: { row_mode: 'projected', fields: [await taskField('title')] },
  })
  const metrics = projected.metrics
  expect(metrics).toMatchObject({ state: 'complete', groups_has_more: false, global: { population_count: '5' } })
  expect(metrics?.groups.find(({ key }) => key === userId)).toMatchObject({
    population_count: '2',
    subgroups: expect.arrayContaining([
      { key: milestoneZ, population_count: '1', results: [] },
      { key: milestoneA, population_count: '0', results: [] },
      { key: emptyMilestone, population_count: '0', results: [] },
      { key: null, population_count: '1', results: [] },
    ]),
  })
  expect(metrics?.groups.find(({ key }) => key === agentId)?.population_count).toBe('1')
  expect(metrics?.groups.find(({ key }) => key === null)?.population_count).toBe('2')

  for (const [key, zero] of [
    ['status_group', 'waiting'],
    ['area_id', emptyArea],
    ['category_id', emptyCategory],
    ['priority', 'urgent'],
  ] as const) {
    const filtered = await query({
      filter: { kind: 'condition', field_key: 'priority', field_type: 'text', operator: 'eq', value: 'low' },
      grouping: { field: await taskField(key), mode: 'single', hidden_group_keys: [], show_empty_groups: true },
    })
    expect(filtered.metrics?.global.population_count).toBe('1')
    expect(filtered.metrics?.groups.find((group) => group.key === zero)?.population_count).toBe('0')
  }
})
