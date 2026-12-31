import { randomUUID } from 'node:crypto'
import {
  BoardQueryResultReadSchema,
  type BoardQueryFilter,
  type BoardQueryProjection,
} from '@sara/contracts'
import Fastify from 'fastify'
import * as jwt from 'jsonwebtoken'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase, getDatabase } from '../../config/database'
import { env } from '../../config/env'
import { coreEngine } from '../../coreengine'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { boardRoutesWithDependencies } from '../../routes/boards'
import { BoardQueryService } from '../../services/BoardQueryService'
import { boardService } from '../../services/BoardService'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL
const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
const app = Fastify()
const now = Date.parse('2026-12-04T00:30:00Z') // Still December 3 in Los Angeles.
const tenantId = randomUUID()
const foreignTenantId = randomUUID()
const boardId = randomUUID()
const secondBoardId = randomUUID()
const foreignBoardId = randomUUID()
const agentId = randomUUID()
const areaId = randomUUID()
const categoryId = randomUUID()
const initiativeId = randomUUID()
const milestoneId = randomUUID()
const tagA = randomUUID()
const tagB = randomUUID()
const privateTaskId = randomUUID()
const foreignTaskId = randomUUID()
const recordBoardId = randomUUID()
const recordId = randomUUID()
const recordTypeKey = 'test_s7_record'
const taskIds = Array.from({ length: 25 }, () => randomUUID())
let owner: Awaited<ReturnType<typeof seedUser>>
let colleague: Awaited<ReturnType<typeof seedUser>>
let foreign: Awaited<ReturnType<typeof seedUser>>

async function seedUser(tenant: string, timezone: string) {
  const id = randomUUID()
  const profileId = randomUUID()
  const email = `test-board-query-${id}@tenant-isolation.invalid`
  await admin.query(
    `INSERT INTO auth.users (id, aud, role, email, confirmed_at, raw_app_meta_data)
     VALUES ($1, 'authenticated', 'authenticated', $2, now(), jsonb_build_object('tenant_id', $3::text))`,
    [id, email, tenant]
  )
  const { rows } = await admin.query<{ id: string }>(
    `INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role, timezone)
     VALUES ($1, $2, $3, $4, 'admin', $5)
     ON CONFLICT (user_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, role = EXCLUDED.role,
       timezone = EXCLUDED.timezone
     RETURNING id`,
    [profileId, id, email, tenant, timezone]
  )
  await admin.query(
    "INSERT INTO public.user_roles (user_id, tenant_id, role) VALUES ($1, $2, 'admin')",
    [id, tenant]
  )
  const token = jwt.sign(
    { sub: id, aud: 'authenticated', role: 'authenticated', email, app_metadata: { tenant_id: tenant } },
    env.SUPABASE_JWT_SECRET!,
    { expiresIn: '1h', issuer: env.SUPABASE_JWT_ISSUER }
  )
  return { id, profileId: rows[0]!.id, tenant, token }
}

async function includeObjects(tenant: string, board: string, refs: readonly string[]) {
  // The origin trigger resolves inclusion using the same membership shape as the production write.
  const { rows } = await admin.query<{ id: string }>(
    `INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id)
     SELECT $1, $2, ref_id FROM unnest($3::uuid[]) AS refs(ref_id)
     RETURNING id`,
    [tenant, board, refs]
  )
  await admin.query(
    `INSERT INTO public.board_membership_origin
       (tenant_id, board_id, membership_id, origin_kind, origin_key, effect)
     SELECT $1, $2, id, 'explicit', 'explicit', 'include'
     FROM unnest($3::uuid[]) AS memberships(id)`,
    [tenant, board, rows.map(({ id }) => id)]
  )
}

async function seedTaskRefs(tenant: string, ids: readonly string[]) {
  const { rows } = await admin.query<{ id: string; object_id: string }>(
    `INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_kind, source_hash)
     SELECT $1, 'task', task_id, 'system_created', 'test-board-query-' || task_id::text
     FROM unnest($2::uuid[]) AS tasks(task_id)
     RETURNING id, object_id`,
    [tenant, ids]
  )
  return rows
}

async function seedQuestion(taskId: string, recipient: string) {
  const commentId = randomUUID()
  const sessionId = randomUUID()
  const askId = randomUUID()
  await admin.query(
    `INSERT INTO public.task_comment (id, task_id, tenant_id, body, author_agent_id)
     VALUES ($1, $2, $3, 'TEST Decision', $4)`,
    [commentId, taskId, tenantId, agentId]
  )
  await admin.query(
    `INSERT INTO public.agent_session (id, tenant_id, session_type, source_entity_type, source_entity_id, agent_id)
     VALUES ($1, $2, 'task', 'task', $3, $4)`,
    [sessionId, tenantId, taskId, agentId]
  )
  await admin.query(
    `INSERT INTO public.agent_session_ask
       (id, session_id, tenant_id, tool_call_id, resume_token, surface_type, surface_ref, resume_payload)
     VALUES ($1, $2, $3, 'test', 'test', 'task_comment',
       jsonb_build_object('comment_id', $4::text), jsonb_build_object('recipient_user_profile_id', $5::text))`,
    [askId, sessionId, tenantId, commentId, recipient]
  )
}

async function seedRecordBoard() {
  const typeId = randomUUID()
  const titleFieldId = randomUUID()
  await admin.query(
    `INSERT INTO public.entity_type_definition
       (id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type)
     VALUES ($1, $2, $3, 'TEST Record', 'TEST Records', 'custom', 'generic_record')`,
    [typeId, tenantId, recordTypeKey]
  )
  await admin.query(
    `INSERT INTO public.entity_field_definition (id, tenant_id, entity_type_id, key, name, field_type, scope)
     VALUES ($1, $2, $3, 'title', 'Title', 'text', 'object')`,
    [titleFieldId, tenantId, typeId]
  )
  await admin.query(
    'UPDATE public.entity_type_definition SET title_field_id = $1 WHERE id = $2 AND tenant_id = $3',
    [titleFieldId, typeId, tenantId]
  )
  await admin.query(
    `INSERT INTO public.task_board (id, tenant_id, name, primary_entity_type_id)
     VALUES ($1, $2, 'TEST Records', $3)`,
    [recordBoardId, tenantId, typeId]
  )
  await admin.query(
    `INSERT INTO public.custom_entity_record (id, tenant_id, entity_type_id, title, created_by_type)
     VALUES ($1, $2, $3, 'TEST Existing record', 'system')`,
    [recordId, tenantId, typeId]
  )
  // The generic case uses its current auto-scope and record-ref triggers.
}

beforeAll(async () => {
  expect(adminUrl, 'Use the managed disposable Schema V1 database').toBeTruthy()
  expect(env.DATABASE_URL).toContain('sara_app')
  expect(env.SUPABASE_JWT_SECRET).toBeTruthy()
  const hatId = randomUUID()
  const foreignHatId = randomUUID()
  await admin.query(
    "INSERT INTO public.tenant (id, name) VALUES ($1, 'TEST Board Query'), ($2, 'TEST Isolation')",
    [tenantId, foreignTenantId]
  )
  owner = await seedUser(tenantId, 'America/Los_Angeles')
  colleague = await seedUser(tenantId, 'Etc/UTC')
  foreign = await seedUser(foreignTenantId, 'Etc/UTC')
  await admin.query(
    `INSERT INTO public.hats (id, tenant_id, name)
     VALUES ($1, $2, 'TEST Hat'), ($3, $4, 'TEST Isolation Hat')`,
    [hatId, tenantId, foreignHatId, foreignTenantId]
  )
  await admin.query(
    `INSERT INTO public.agent (id, tenant_id, name, display_name, role, agent_key)
     VALUES ($1, $2, 'TEST Agent', 'TEST Agent', 'project', 'test_task_query_agent')`,
    [agentId, tenantId]
  )
  await admin.query(
    "INSERT INTO public.initiative (id, tenant_id, hat_id, name) VALUES ($1, $2, $3, 'TEST Project')",
    [initiativeId, tenantId, hatId]
  )
  await admin.query(
    `INSERT INTO public.initiative_deliverable (id, tenant_id, initiative_id, title, sort_order)
     VALUES ($1, $2, $3, 'TEST Milestone', 0)`,
    [milestoneId, tenantId, initiativeId]
  )
  await admin.query(
    `INSERT INTO public.task_board (id, tenant_id, name, owner_type, initiative_id)
     VALUES ($1, $4, 'TEST Query Board', 'initiative', $6), ($2, $4, 'TEST Secondary Board', 'none', NULL),
       ($3, $5, 'TEST Isolation Board', 'none', NULL)`,
    [boardId, secondBoardId, foreignBoardId, tenantId, foreignTenantId, initiativeId]
  )
  await admin.query(
    `INSERT INTO public.task_board_area (id, tenant_id, board_id, name, sort_order)
     VALUES ($1, $2, $3, 'TEST Area', 0)`,
    [areaId, tenantId, boardId]
  )
  await admin.query(
    `INSERT INTO public.task_board_category (id, tenant_id, board_id, name, sort_order)
     VALUES ($1, $2, $3, 'TEST Category', 0)`,
    [categoryId, tenantId, boardId]
  )
  await admin.query(
    "INSERT INTO public.tag (id, tenant_id, name) VALUES ($1, $3, 'TEST Tag A'), ($2, $3, 'TEST Tag B')",
    [tagA, tagB, tenantId]
  )
  const { rows: statuses } = await admin.query<{ id: string }>(
    "SELECT id FROM public.task_board_status WHERE tenant_id = $1 AND board_id = $2 AND status_group = 'in_progress'",
    [tenantId, boardId]
  )
  expect(statuses).toHaveLength(1)

  // The ten distinguishing rows are followed by fifteen ordinary unassigned tasks.
  const dueDates = [
    '2026-12-02T18:00:00Z', '2026-12-04T02:00:00Z', '2026-12-10T08:00:00Z',
    '2026-12-11T07:59:59Z', '2026-12-02T18:00:00Z', '2026-12-10T07:59:59Z',
    '2026-12-11T08:00:00Z',
  ]
  const tasks = taskIds.map((id, index) => ({
    id,
    title: `TEST Query Task ${index}`,
    board_id: index === 8 ? secondBoardId : boardId,
    status: index === 0 || index === 9 ? 'in_progress' : index === 2 ? 'review' : index === 4 ? 'done' : 'todo',
    status_id: index === 0 || index === 9 ? statuses[0]!.id : null,
    priority: [0, 1].includes(index) ? 'high' : [2, 7, 8].includes(index) ? 'low' : 'medium',
    due_date: dueDates[index] ?? null,
    start_date: ['2026-12-02T20:00:00Z', '2026-12-03T20:00:00Z', '2026-12-04T20:00:00Z'][index] ?? null,
    created_at: index === 9 ? '2026-12-03T18:00:00Z' : '2026-11-20T08:00:00Z',
    effort_minutes: [30, 90][index] ?? null,
    assignee_user_profile_id: index === 0 ? owner.profileId : index === 2 ? colleague.profileId : null,
    assigned_agent_id: index === 1 ? agentId : null,
    created_by_agent_id: index === 1 ? agentId : null,
    review_state: index === 1 ? 'not_reviewed' : null,
    origin_kind: index === 1 ? 'other' : null,
    area_id: index === 0 ? areaId : null,
    category_id: index === 0 ? categoryId : null,
    milestone_id: index === 0 ? milestoneId : null,
  }))
  await admin.query(
    `INSERT INTO public.task (
       id, tenant_id, hat_id, title, board_id, status, status_id, priority, due_date, start_date,
       created_at, updated_at, effort_minutes, assignee_user_profile_id, assigned_agent_id,
       created_by_agent_id, review_state, origin_kind, area_id, category_id, initiative_id, milestone_id
     )
     SELECT id, $2, $3, title, board_id, status, status_id, priority, due_date, start_date, created_at,
       created_at, effort_minutes, assignee_user_profile_id, assigned_agent_id, created_by_agent_id,
       review_state, origin_kind, area_id, category_id, $4, milestone_id
     FROM jsonb_to_recordset($1::jsonb) AS fixture(
       id uuid, title text, board_id uuid, status text, status_id uuid, priority text, due_date timestamptz,
       start_date timestamptz, created_at timestamptz, effort_minutes integer, assignee_user_profile_id uuid,
       assigned_agent_id uuid, created_by_agent_id uuid, review_state text, origin_kind text,
       area_id uuid, category_id uuid, milestone_id uuid
     )`,
    [JSON.stringify(tasks), tenantId, hatId, initiativeId]
  )
  await admin.query(
    `INSERT INTO public.task (id, tenant_id, hat_id, board_id, title, priority)
     VALUES ($1, $3, $5, $7, 'TEST Private Task', 'urgent'),
       ($2, $4, $6, $8, 'TEST Foreign Task', 'urgent')`,
    [privateTaskId, foreignTaskId, tenantId, foreignTenantId, hatId, foreignHatId, boardId, foreignBoardId]
  )
  const refs = await seedTaskRefs(tenantId, [...taskIds, privateTaskId])
  await admin.query(
    `UPDATE public.object_ref SET owner_user_id = $1, visibility_scope = 'scope'
     WHERE tenant_id = $2 AND object_type = 'task' AND object_id = $3`,
    [colleague.id, tenantId, privateTaskId]
  )
  await admin.query(
    `UPDATE public.object_ref SET no_ai_usage = true
     WHERE tenant_id = $1 AND object_type = 'task' AND object_id = $2`,
    [tenantId, taskIds[24]]
  )
  await includeObjects(tenantId, boardId, refs.map(({ id }) => id))
  await includeObjects(foreignTenantId, foreignBoardId, (await seedTaskRefs(foreignTenantId, [foreignTaskId])).map(({ id }) => id))

  await admin.query(
    'INSERT INTO public.task_tag (tenant_id, task_id, tag_id) VALUES ($1, $2, $4), ($1, $2, $5), ($1, $3, $4), ($1, $6, $5)',
    [tenantId, taskIds[0], taskIds[1], tagA, tagB, taskIds[2]]
  )
  await admin.query(
    `INSERT INTO public.task_acceptance_criterion (tenant_id, task_id, text, met, evidence_text, sort_order)
     VALUES ($1, $2, 'TEST Missing evidence', true, NULL, 0), ($1, $3, 'TEST Evidenced', true, 'TEST Evidence', 0)`,
    [tenantId, taskIds[0], taskIds[1]]
  )
  await seedQuestion(taskIds[7]!, owner.profileId)
  await seedQuestion(taskIds[8]!, colleague.profileId)
  await seedRecordBoard()

  registerRequestContextHooks(app)
  registerDatabaseTenantRouteScope(app)
  await app.register(boardRoutesWithDependencies({
    boardService,
    coreEngine,
    boardQueryService: new BoardQueryService(getDatabase(), 'schema', {
      now: () => now,
      cursorSecret: () => Buffer.alloc(32, 7),
    }),
  }), { prefix: '/api/boards' })
  await app.ready()
}, 30_000)

afterAll(async () => {
  await app.close()
  await closeDatabase()
  await admin.end()
})

type QueryOptions = {
  board?: string
  actor?: typeof owner
  entityType?: string
  filter?: BoardQueryFilter
  facets?: string[]
  projection?: BoardQueryProjection
  source?: 'agent'
  limit?: number
  cursor?: string
}

async function readBoardQuery({
  board = boardId,
  actor = owner,
  entityType = 'task',
  filter,
  facets,
  projection,
  source,
  limit,
  cursor,
}: QueryOptions = {}) {
  const response = await app.inject({
    method: 'POST',
    url: `/api/boards/${board}/query`,
    headers: {
      authorization: `Bearer ${actor.token}`,
      'x-sara-tenant-id': actor.tenant,
      ...(source ? { 'x-source': source } : {}),
    },
    payload: {
      query: {
        scope: { entity_type_key: entityType, board_id: board },
        filter: filter ?? null,
        sort: [],
        facets,
        projection,
      },
      limit,
      cursor,
    },
  })
  expect(response.statusCode, response.body).toBe(200)
  const result = BoardQueryResultReadSchema.parse(response.json())
  if (result.read_state !== 'loaded') throw new Error(result.disclosure_lines.join(' '))
  return result.data
}

async function queryBoard(options?: QueryOptions) {
  const page = await readBoardQuery(options)
  if ('row_mode' in page) throw new Error('Expected the existing loose-row response.')
  return page
}

const condition = { kind: 'condition' } as const
const facetCounts = (options: readonly { value: unknown; count: number }[] | undefined) =>
  new Map(options?.map(({ value, count }) => [value, count]))

async function expectMatches(filter: BoardQueryFilter, indexes: readonly number[]) {
  const page = await queryBoard({ filter })
  expect(page.unfiltered_total).toBe(25)
  expect(page.total).toBe(indexes.length)
  expect(page.rows.map((row) => row.id).sort()).toEqual(indexes.map((index) => taskIds[index]).sort())
}

describe('Board v7 task query fields', () => {
  it('uses the owner calendar, native fields and option operations in the canonical query', async () => {
    const cases: ReadonlyArray<readonly [BoardQueryFilter, readonly number[]]> = [
      [{ ...condition, field_key: 'assignee_id', field_type: 'select', operator: 'in', values: [owner.profileId, agentId] }, [0, 1]],
      [{ ...condition, field_key: 'assignee_id', field_type: 'select', operator: 'not_in', values: [owner.profileId, colleague.profileId] }, [1]],
      [{ ...condition, field_key: 'board_id', field_type: 'select', operator: 'in', values: [secondBoardId, foreignBoardId] }, [8]],
      [{ ...condition, field_key: 'board_id', field_type: 'select', operator: 'not_in', values: [boardId, foreignBoardId] }, [8]],
      [{ ...condition, field_key: 'status_group', field_type: 'select', operator: 'in', values: ['in_progress', 'review'] }, [0, 2, 9]],
      [{ ...condition, field_key: 'status_id', field_type: 'status', operator: 'is_not_empty' }, taskIds.map((_, index) => index)],
      [{ ...condition, field_key: 'area_id', field_type: 'select', operator: 'in', values: [areaId] }, [0]],
      [{ ...condition, field_key: 'category_id', field_type: 'select', operator: 'is_not_empty' }, [0]],
      [{ ...condition, field_key: 'milestone_id', field_type: 'select', operator: 'in', values: [milestoneId] }, [0]],
      [{ ...condition, field_key: 'tag_ids', field_type: 'multi_select', operator: 'contains_any', values: [tagA, tagB] }, [0, 1, 2]],
      [{ ...condition, field_key: 'tag_ids', field_type: 'multi_select', operator: 'contains_all', values: [tagA, tagB] }, [0]],
      [{ ...condition, field_key: 'tag_ids', field_type: 'multi_select', operator: 'contains_none', values: [tagA] }, taskIds.map((_, index) => index).slice(2)],
      [{ ...condition, field_key: 'start_date', field_type: 'datetime', operator: 'eq', value: { relative_days: 0 } }, [1]],
      [{ ...condition, field_key: 'due_date', field_type: 'datetime', operator: 'eq', value: { relative_days: 7 } }, [2, 3]],
      [{ ...condition, field_key: 'created_at', field_type: 'datetime', operator: 'eq', value: { relative_days: 0 } }, [9]],
      [{ ...condition, field_key: 'updated_at', field_type: 'datetime', operator: 'eq', value: { relative_days: 0 } }, [9]],
      [{ ...condition, field_key: 'effort_minutes', field_type: 'number', operator: 'gt', value: 30 }, [1]],
    ]
    for (const [filter, expected] of cases) await expectMatches(filter, expected)
    const unassigned = taskIds.map((_, index) => index).slice(3)
    await expectMatches({ ...condition, field_key: 'assignee_id', field_type: 'select', operator: 'is_empty' }, unassigned)
  }, 30_000)

  it('evaluates quick filters relative to the viewer', async () => {
    const cases = {
      with_agent: [1],
      needs_me: [0],
      waits_on_my_decision: [2, 7],
      acceptance_without_evidence: [0],
      not_moving: [0],
      overdue: [0],
      due_in_7_days: [1, 2, 3, 5],
      not_reviewed: [1],
    }
    for (const [field_key, expected] of Object.entries(cases)) {
      await expectMatches({ ...condition, field_key, field_type: 'checkbox', operator: 'eq', value: true }, expected)
    }
    const colleagueWaits = await queryBoard({
      actor: colleague,
      filter: { ...condition, field_key: 'waits_on_my_decision', field_type: 'checkbox', operator: 'eq', value: true },
    })
    expect(colleagueWaits.rows.map((row) => row.id).sort()).toEqual([taskIds[2], taskIds[8]].sort())
  }, 30_000)

  it('counts the full visible set and removes only the facet field from its count', async () => {
    const filter: BoardQueryFilter = {
      kind: 'group',
      operator: 'and',
      filters: [
        { ...condition, field_key: 'priority', field_type: 'text', operator: 'eq', value: 'high' },
        { ...condition, field_key: 'status_group', field_type: 'select', operator: 'in', values: ['todo'] },
      ],
    }
    const facets = ['priority', 'status_group', 'assignee_id']
    const page = await queryBoard({ filter, facets, limit: 1 })
    expect(page.rows.map((row) => row.id)).toEqual([taskIds[1]])
    expect(page.total).toBe(1)
    expect(page.unfiltered_total).toBe(25)
    expect(facetCounts(page.facets?.priority)).toEqual(new Map([['high', 1], ['low', 2], ['medium', 18]]))
    expect(facetCounts(page.facets?.status_group)).toEqual(new Map([
      ['in_progress', 1], ['todo', 1], ['review', 0], ['complete', 0],
    ]))
    expect(facetCounts(page.facets?.assignee_id)).toEqual(new Map<string | null, number>([
      [agentId, 1], [owner.profileId, 0], [colleague.profileId, 0], [null, 0],
    ]))

    const all = await queryBoard({ facets: ['priority'], limit: 1 })
    expect(all.total).toBe(25)
    expect(all.unfiltered_total).toBe(25)
    expect(all.has_more).toBe(true)
    expect(facetCounts(all.facets?.priority).has('urgent')).toBe(false)
    const second = await queryBoard({ facets: ['priority'], limit: 1, cursor: all.next_cursor! })
    expect(second.rows[0]?.id).not.toBe(all.rows[0]?.id)
    expect(second.total).toBe(all.total)
    expect(second.facets).toEqual(all.facets)

    const allowed = await queryBoard({ actor: colleague, facets: ['priority'], limit: 1 })
    expect(allowed.unfiltered_total).toBe(26)
    expect(facetCounts(allowed.facets?.priority).get('urgent')).toBe(1)

    const denied = await queryBoard({ actor: foreign, facets: ['priority'] })
    expect(denied.rows).toEqual([])
    expect(denied.total).toBe(0)
    expect(denied.unfiltered_total).toBe(0)
    expect(denied.facets?.priority).toEqual([])
    const ownForeignBoard = await queryBoard({ actor: foreign, facets: ['priority'], board: foreignBoardId })
    expect(ownForeignBoard.rows.map((row) => row.id)).toEqual([foreignTaskId])
    expect(ownForeignBoard.unfiltered_total).toBe(1)

    const agent = await queryBoard({ source: 'agent', facets: ['priority'] })
    expect(agent.rows).toHaveLength(24)
    expect(agent.rows.map((row) => row.id)).not.toContain(taskIds[24])
    expect(agent.total).toBe(24)
    expect(agent.unfiltered_total).toBe(24)
    expect(facetCounts(agent.facets?.priority).get('medium')).toBe(19)
  }, 30_000)

  it('keeps existing Task and generic Board query paths working', async () => {
    const task = await queryBoard({
      filter: { ...condition, field_key: 'status', field_type: 'text', operator: 'eq', value: 'review' },
    })
    expect(task.rows).toMatchObject([{ id: taskIds[2], title: 'TEST Query Task 2', status: 'review' }])

    const { rows: fields } = await admin.query<{ id: string }>(
      `SELECT field.id FROM public.entity_field_definition AS field
       JOIN public.entity_type_definition AS type
         ON type.tenant_id = field.tenant_id AND type.id = field.entity_type_id
       WHERE type.tenant_id = $1 AND type.key = 'task' AND field.key = 'tag_ids'
         AND field.scope = 'object' AND field.is_system AND field.archived_at IS NULL`,
      [tenantId]
    )
    expect(fields).toHaveLength(1)
    const fieldId = fields[0]!.id
    const projected = await readBoardQuery({
      filter: { ...condition, field_key: 'tag_ids', field_type: 'multi_select', operator: 'contains_all', values: [tagA, tagB] },
      projection: { row_mode: 'projected', fields: [{ scope: 'object', field_id: fieldId }] },
    })
    expect(projected).toMatchObject({
      row_mode: 'projected',
      rows: [{ record_id: taskIds[0], cells: { [fieldId]: { option_keys: [tagA, tagB].sort() } } }],
    })

    const record = await queryBoard({
      board: recordBoardId,
      entityType: recordTypeKey,
      filter: { ...condition, field_key: 'title', field_type: 'text', operator: 'contains', value: 'Existing' },
    })
    expect(record.rows).toMatchObject([{ id: recordId, title: 'TEST Existing record' }])
  })
})
