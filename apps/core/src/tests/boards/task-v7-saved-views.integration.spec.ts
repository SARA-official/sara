import { randomUUID } from 'node:crypto'
import {
  BoardQueryResultReadSchema,
  BoardViewListEntrySchema,
  BoardViewReadSchema,
  type BoardViewConfig,
} from '@sara/contracts'
import Fastify from 'fastify'
import * as jwt from 'jsonwebtoken'
import pg from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { closeDatabase, getDatabase } from '../../config/database'
import { env } from '../../config/env'
import { coreEngine } from '../../coreengine'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { boardRoutesWithDependencies } from '../../routes/boards'
import { BoardQueryService } from '../../services/BoardQueryService'
import { boardService } from '../../services/BoardService'
import { BoardViewConfigService } from '../../services/BoardViewConfigService'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL
const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
const app = Fastify()
const tenantId = randomUUID()
const foreignTenantId = randomUUID()
const boardId = randomUUID()
const [ownerTask, noAiTask, colleagueTask, unassignedTask] = Array.from({ length: 4 }, () =>
  randomUUID()
)
const route = `/api/boards/${boardId}`
const scope = { entity_type_key: 'task', board_id: boardId } as const
const start = { field_key: 'start_date', field_type: 'datetime' } as const
const due = { field_key: 'due_date', field_type: 'datetime' } as const
let schemaVersion: number
let owner: Awaited<ReturnType<typeof seedUser>>
let colleague: Awaited<ReturnType<typeof seedUser>>
let foreign: Awaited<ReturnType<typeof seedUser>>

async function seedUser(tenant: string) {
  const id = randomUUID()
  const email = `test-task-views-${id}@tenant-isolation.invalid`
  await admin.query(
    `INSERT INTO auth.users (id, aud, role, email, confirmed_at, raw_app_meta_data)
     VALUES ($1, 'authenticated', 'authenticated', $2, now(), jsonb_build_object('tenant_id', $3::text))`,
    [id, email, tenant]
  )
  const { rows } = await admin.query<{ id: string }>(
    `INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role, timezone, is_active)
     VALUES ($1, $1, $2, $3, 'admin', 'Europe/Vienna', true)
     ON CONFLICT (user_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, role = EXCLUDED.role,
       timezone = EXCLUDED.timezone, is_active = EXCLUDED.is_active
     RETURNING id`,
    [id, email, tenant]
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

function headers(actor = owner, source?: 'agent') {
  return {
    authorization: `Bearer ${actor.token}`,
    'x-sara-tenant-id': actor.tenant,
    ...(source ? { 'x-source': source } : {}),
  }
}

async function query(config: BoardViewConfig['query'], actor = owner, source?: 'agent') {
  const response = await app.inject({
    method: 'POST',
    url: `${route}/query`,
    headers: headers(actor, source),
    payload: { query: config, limit: 1 },
  })
  expect(response.statusCode, response.body).toBe(200)
  const result = BoardQueryResultReadSchema.parse(response.json())
  if (result.read_state !== 'loaded') throw new Error(result.disclosure_lines.join(' '))
  return result.data
}

async function createView(
  name: string,
  config: BoardViewConfig,
  visibility: 'private' | 'shared',
  actor = owner
) {
  const response = await app.inject({
    method: 'POST',
    url: `${route}/views`,
    headers: headers(actor),
    payload: { name, board_id: boardId, config, visibility },
  })
  expect(response.statusCode, response.body).toBe(201)
  return BoardViewReadSchema.parse(response.json())
}

async function listViews(actor = owner, source?: 'agent') {
  const response = await app.inject({ url: `${route}/views`, headers: headers(actor, source) })
  expect(response.statusCode, response.body).toBe(200)
  return BoardViewListEntrySchema.array().parse(response.json())
}

beforeAll(async () => {
  expect(adminUrl, 'Use the managed disposable Schema V1 database').toBeTruthy()
  expect(env.DATABASE_URL).toContain('sara_app')
  expect(env.SUPABASE_JWT_SECRET).toBeTruthy()
  await admin.query(
    "INSERT INTO public.tenant (id, name) VALUES ($1, 'TEST Task views'), ($2, 'TEST Isolation')",
    [tenantId, foreignTenantId]
  )
  owner = await seedUser(tenantId)
  colleague = await seedUser(tenantId)
  foreign = await seedUser(foreignTenantId)
  const hatId = randomUUID()
  await admin.query("INSERT INTO public.hats (id, tenant_id, name) VALUES ($1, $2, 'TEST Hat')", [
    hatId, tenantId,
  ])
  await admin.query(
    "INSERT INTO public.task_board (id, tenant_id, name) VALUES ($1, $2, 'TEST Saved views')",
    [boardId, tenantId]
  )
  await admin.query(
    `INSERT INTO public.task
       (id, title, assignee_user_profile_id, status, tenant_id, hat_id, board_id, start_date, due_date)
     VALUES ($1, 'TEST Owner task', $5, 'todo', $7, $8, $9, '2026-12-01', '2026-12-04'),
       ($2, 'TEST NoAI task', $5, 'todo', $7, $8, $9, '2026-12-01', '2026-12-05'),
       ($3, 'TEST Private task', $6, 'todo', $7, $8, $9, NULL, NULL),
       ($4, 'TEST Unassigned task', NULL, 'todo', $7, $8, $9, NULL, NULL)`,
    [ownerTask, noAiTask, colleagueTask, unassignedTask, owner.profileId, colleague.profileId,
      tenantId, hatId, boardId]
  )
  const { rows: refs } = await admin.query<{ id: string }>(
    `INSERT INTO public.object_ref
       (tenant_id, object_type, object_id, source_kind, source_hash, visibility_scope,
        owner_user_id, no_ai_usage)
     SELECT $1, 'task', task_id, 'system_created', 'test-views-' || task_id::text,
       CASE WHEN task_id = $3 THEN 'scope' ELSE 'tenant' END,
       CASE WHEN task_id = $3 THEN $4::uuid END, task_id = $5
     FROM unnest($2::uuid[]) AS tasks(task_id)
     RETURNING id`,
    [tenantId, [ownerTask, noAiTask, colleagueTask, unassignedTask], colleagueTask,
      colleague.id, noAiTask]
  )
  const { rows: memberships } = await admin.query<{ id: string }>(
    `INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id)
     SELECT $1, $2, unnest($3::uuid[]) RETURNING id`,
    [tenantId, boardId, refs.map(({ id }) => id)]
  )
  await admin.query(
    `INSERT INTO public.board_membership_origin
       (tenant_id, board_id, membership_id, origin_kind, origin_key, effect)
     SELECT $1, $2, unnest($3::uuid[]), 'explicit', 'explicit', 'include'`,
    [tenantId, boardId, memberships.map(({ id }) => id)]
  )

  registerRequestContextHooks(app)
  registerDatabaseTenantRouteScope(app)
  const db = getDatabase()
  const boardQuery = new BoardQueryService(db, 'schema', {
    cursorSecret: () => Buffer.alloc(32, 9),
  })
  await app.register(boardRoutesWithDependencies({
    boardService,
    coreEngine,
    boardQueryService: boardQuery,
    boardViewConfigService: new BoardViewConfigService(db, boardService, boardQuery),
  }), { prefix: '/api/boards' })
  await app.ready()

  // The canonical first query seeds definitions for this new tenant.
  await query({ scope, filter: null, sort: [] })
  const { rows } = await admin.query<{ schema_version: number }>(
    "SELECT schema_version FROM public.entity_type_definition WHERE tenant_id = $1 AND key = 'task'",
    [tenantId]
  )
  schemaVersion = rows[0]!.schema_version
}, 30_000)

afterAll(async () => {
  await app.close()
  await closeDatabase()
  await admin.end()
})

it('roundtrips Task views and counts the full authorized matches for each viewer', async () => {
  const base: BoardViewConfig = {
    view_type: 'table',
    schema_version: schemaVersion,
    config_version: 1,
    query: { scope, filter: null, sort: [] },
    order_mode: 'sorted',
    grouping: null,
    visible_fields: [start, due],
    card_fields: [],
    column_layout: [],
    density: 'comfortable',
    metrics: [],
    hidden_group_keys: [],
    show_empty_groups: false,
  }
  const needsMe: BoardViewConfig = {
    ...base,
    query: {
      scope,
      filter: { kind: 'condition', field_key: 'needs_me', field_type: 'checkbox', operator: 'eq', value: true },
      sort: [{ ...due, direction: 'asc', nulls: null }],
    },
    grouping: {
      group_by: { field_key: 'status_group', field_type: 'select' },
      subgroup_by: { field_key: 'milestone_id', field_type: 'select' },
      group_order: 'option',
      group_metric_key: null,
    },
  }
  const shared = await createView('TEST Needs me', needsMe, 'shared')
  const calendar = await createView('TEST Calendar', {
    ...base,
    view_type: 'calendar',
    date_view: { kind: 'calendar', date_field: due, time_zone: 'Europe/Vienna', anchor_date: '2026-12-01', mode: 'month' },
  }, 'private')
  const timeline = await createView('TEST Timeline', {
    ...base,
    view_type: 'timeline',
    date_view: {
      kind: 'timeline', start_field: start, end_field: due, time_zone: 'Europe/Vienna',
      range_start: '2026-12-01', range_end_exclusive: '2027-01-01', scale: 'week',
    },
  }, 'private')
  const privateView = await createView('TEST Private filter', needsMe, 'private', colleague)

  const page = await query(needsMe.query)
  expect(page).toMatchObject({ total: 2, has_more: true, rows: [{ id: ownerTask }] })
  const listed = await listViews()
  expect(listed).toEqual(expect.arrayContaining([
    { ...shared, result_count: page.total },
    { ...calendar, result_count: 3 },
    { ...timeline, result_count: 3 },
  ]))
  expect(listed.some(({ id }) => id === privateView.id)).toBe(false)
  expect(await listViews(colleague)).toEqual(expect.arrayContaining([
    { ...shared, result_count: 1 },
    { ...privateView, result_count: 1 },
  ]))
  expect(await listViews(owner, 'agent')).toContainEqual({ ...shared, result_count: 1 })
  expect((await app.inject({ url: `${route}/views`, headers: headers(foreign) })).statusCode).toBe(404)

  await admin.query(
    'UPDATE public.task SET assignee_user_profile_id = NULL WHERE tenant_id = $1 AND id = $2',
    [tenantId, ownerTask]
  )
  expect(await listViews()).toContainEqual({ ...shared, result_count: 1 })
}, 30_000)
