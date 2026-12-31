import { randomUUID } from 'node:crypto'
import type { BoardTaskStatus, BoardTaskStatusCatalog } from '@sara/contracts'
import { TASK_STATUS_GROUP_KEYS, TaskReadModelPageSchema } from '@sara/contracts'
import Fastify from 'fastify'
import * as jwt from 'jsonwebtoken'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { boardRoutes } from '../../routes/boards'
import { taskRoutes } from '../../routes/tasks'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { taskService } from '../../services/TaskService'

vi.mock('../../config/env', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../config/env')>()
  return {
    ...original,
    env: { ...original.env, SARA_BOARD_MEMBERSHIP_MODE: 'membership' },
  }
})

const tenantId = randomUUID()
const foreignTenantId = randomUUID()
const userId = randomUUID()
const agentId = randomUUID()
const foreignBoardId = randomUUID()
const email = `task-status-${userId}@tenant-isolation.invalid`
const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL
const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
const app = Fastify()

let authorization: string
let boardId: string
let foreignStatusId: string

const statuses = () => `/api/boards/${boardId}/statuses`
const readModel = () => `/api/tasks/read-model?board_id=${boardId}&page_size=1`

function request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  return app.inject({
    method,
    url,
    payload,
    headers: { authorization, 'x-sara-tenant-id': tenantId },
  })
}

async function createTask(title: string, payload: object = {}) {
  const response = await request('POST', '/api/tasks', { title, board_id: boardId, ...payload })
  expect(response.statusCode, response.body).toBe(201)
  return response.json<{ id: string; status: string; status_id: string }>()
}

async function catalog() {
  const response = await request('GET', statuses())
  expect(response.statusCode, response.body).toBe(200)
  return response.json<BoardTaskStatusCatalog>()
}

beforeAll(async () => {
  expect(adminUrl, 'Use the managed disposable Schema V1 database').toBeTruthy()
  expect(env.DATABASE_URL).toContain('sara_app')
  expect(env.SUPABASE_JWT_SECRET).toBeTruthy()
  await admin.query(
    "INSERT INTO public.tenant (id, name) VALUES ($1, 'TEST Board status'), ($2, 'TEST Isolation')",
    [tenantId, foreignTenantId]
  )
  await admin.query(
    "INSERT INTO auth.users (id, aud, role, email, confirmed_at) VALUES ($1, 'authenticated', 'authenticated', $2, now())",
    [userId, email]
  )
  await admin.query(
    `INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role)
     VALUES ($1, $1, $2, $3, 'admin')
     ON CONFLICT (user_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, role = EXCLUDED.role`,
    [userId, email, tenantId]
  )
  await admin.query(
    "INSERT INTO public.user_roles (user_id, tenant_id, role) VALUES ($1, $2, 'admin')",
    [userId, tenantId]
  )
  await admin.query(
    `INSERT INTO public.agent (id, tenant_id, name, display_name, role, agent_key)
     VALUES ($1, $2, 'TEST Agent', 'TEST Agent', 'project', 'test_status_agent')`,
    [agentId, tenantId]
  )
  const foreign = await admin.query<{ default_status_id: string }>(
    `INSERT INTO public.task_board (id, tenant_id, name)
     VALUES ($1, $2, 'TEST Foreign Board') RETURNING default_status_id`,
    [foreignBoardId, foreignTenantId]
  )
  foreignStatusId = foreign.rows[0].default_status_id

  const token = jwt.sign(
    {
      sub: userId,
      aud: 'authenticated',
      role: 'authenticated',
      email,
      app_metadata: { tenant_id: tenantId },
    },
    env.SUPABASE_JWT_SECRET!,
    { expiresIn: '1h', issuer: env.SUPABASE_JWT_ISSUER }
  )
  authorization = `Bearer ${token}`
  registerRequestContextHooks(app)
  registerDatabaseTenantRouteScope(app)
  await app.register(boardRoutes, { prefix: '/api/boards' })
  await app.register(taskRoutes, { prefix: '/api/tasks' })
  await app.ready()

  const board = await request('POST', '/api/boards', { name: 'TEST Status Board' })
  expect(board.statusCode, board.body).toBe(201)
  boardId = board.json<{ id: string }>().id
}, 30_000)

afterAll(async () => {
  await app.close()
  await closeDatabase()
  await admin.end()
})

describe('Boards v7 task status groups', () => {
  it('uses the board default and enforces Waiting on create, update and move', async () => {
    const initial = await catalog()
    expect(initial.groups.map((group) => group.key)).toEqual(TASK_STATUS_GROUP_KEYS)
    const waiting = initial.groups.find((group) => group.key === 'waiting')!.statuses[0]
    const deniedCreate = await request('POST', '/api/tasks', {
      title: 'TEST Reject missing reason',
      board_id: boardId,
      status_id: waiting.id,
    })
    expect(deniedCreate.statusCode).toBe(400)
    expect(deniedCreate.json().error.code).toBe('TASK_WAITING_REASON_REQUIRED')

    const task = await createTask('TEST Default status')
    expect(task).toMatchObject({ status: 'todo', status_id: initial.default_status_id })
    const taskPath = `/api/tasks/${task.id}`
    const deniedPatch = await request('PATCH', taskPath, { status_id: waiting.id })
    expect(deniedPatch.statusCode).toBe(400)
    expect(deniedPatch.json().error.code).toBe('TASK_WAITING_REASON_REQUIRED')
    const boardPath = `/api/boards/${boardId}`
    const board = (await request('GET', boardPath)).json<{ system_view: { id: string } }>()
    const { items } = (await request('GET', `${boardPath}/memberships`)).json<{
      items: Array<{ id: string; version: string; object: { object_id: string } }>
    }>()
    const membership = items.find((item) => item.object.object_id === task.id)!
    const viewPath = `${boardPath}/views/${board.system_view.id}`
    const positions = (await request('GET', `${viewPath}/positions`)).json<{ order_version: string }>()
    const moved = await request('POST', `${viewPath}/moves`, {
      membership_id: membership.id,
      expected_source_group_key: 'status:todo',
      target_group_key: 'status:in_progress',
      target_status_id: waiting.id,
      waiting_reason: 'TEST Waiting for the label review',
      before_membership_id: null,
      after_membership_id: null,
      expected_object_version: membership.version,
      expected_order_version: positions.order_version,
      idempotency_key: randomUUID(),
    })
    expect(moved.statusCode, moved.body).toBe(200)
    expect(moved.json()).toMatchObject({ group_key: 'status:in_progress', changed: true })
    const blocked = await request('PATCH', taskPath, {
      blocked_reason: 'TEST Attachment unavailable',
    })
    expect(blocked.statusCode, blocked.body).toBe(200)
    expect(blocked.json()).toMatchObject({
      status_id: waiting.id,
      status_group: 'waiting',
      status_label: waiting.label,
      blocked_reason: 'TEST Attachment unavailable',
    })
    const cleared = await request('PATCH', taskPath, { waiting_reason: null })
    expect(cleared.statusCode, cleared.body).toBe(400)
    expect(cleared.json().error.code).toBe('TASK_WAITING_REASON_REQUIRED')

    const result = await request('GET', `${readModel()}&open_only=true&task_ids=${task.id}`)
    expect(result.statusCode, result.body).toBe(200)
    const page = TaskReadModelPageSchema.parse(result.json())
    expect(page.items[0]).toMatchObject({
      status: 'in_progress',
      status_id: waiting.id,
      status_group: 'waiting',
      status_label: waiting.label,
      waiting_reason: 'TEST Waiting for the label review',
      blocked: 'TEST Attachment unavailable',
    })
    expect(page.group_totals?.waiting).toBe(1)
    expect(page.status_totals?.in_progress).toBe(1)
  })

  it('manages the catalog, moves affected tasks and counts the full filtered result', async () => {
    const created = await request('POST', statuses(), {
      status_group: 'in_progress',
      label: 'TEST Drafting',
      color: '#137a68',
      sort_order: 2,
      is_default: true,
    })
    expect(created.statusCode, created.body).toBe(201)
    const custom = created.json<BoardTaskStatus>()
    const task = await createTask('TEST Named default')
    expect(task.status_id).toBe(custom.id)
    const legacy = await createTask('TEST Legacy backlog', { status: 'backlog' })
    expect(legacy.status).toBe('backlog')
    const moved = await request('PATCH', `/api/tasks/${legacy.id}/move`, { status_id: custom.id })
    expect(moved.statusCode, moved.body).toBe(200)
    expect(moved.json()).toMatchObject({ status_id: custom.id, status_label: 'TEST Drafting' })

    const path = `${statuses()}/${custom.id}`
    const denied = await request('PATCH', path, { status_group: 'waiting' })
    expect(denied.statusCode).toBe(400)
    expect(denied.json().error.code).toBe('TASK_WAITING_REASON_REQUIRED')

    const renamed = await request('PATCH', path, {
      status_group: 'waiting',
      label: 'TEST Waiting for review',
      color: '#112233',
      sort_order: 3,
      parked: true,
      waiting_reason: 'TEST Waiting for the review',
    })
    expect(renamed.statusCode, renamed.body).toBe(200)
    expect(renamed.json()).toMatchObject({
      status_group: 'waiting',
      label: 'TEST Waiting for review',
      color: '#112233',
      sort_order: 3,
      parked: true,
      is_default: true,
      legacy_status: 'in_progress',
    })
    const result = await request('GET', `${readModel()}&status=in_progress`)
    const page = TaskReadModelPageSchema.parse(result.json())
    expect(page.items).toHaveLength(1)
    expect(page.page_info.total).toBeGreaterThan(1)
    expect(Object.values(page.group_totals!).reduce((sum, total) => sum + total, 0)).toBe(
      page.page_info.total
    )

    const todo = (await catalog()).groups
      .find((group) => group.key === 'todo')!
      .statuses.find((status) => status.legacy_status === 'todo')!
    const removed = await request('DELETE', path, { replacement_status_id: todo.id })
    expect(removed.statusCode, removed.body).toBe(200)
    expect(removed.json()).toEqual({ replacement_status_id: todo.id, moved_task_count: 2 })
    expect((await catalog()).default_status_id).toBe(todo.id)
    const saved = await request('GET', `/api/tasks/${task.id}`)
    expect(saved.json()).toMatchObject({ status: 'todo', status_id: todo.id, waiting_reason: null })
  })

  it('rejects a foreign status for an agent in the authenticated tenant', async () => {
    const task = await createTask('TEST Foreign status denial')
    const response = await request('PATCH', `/api/tasks/${task.id}`, { status_id: foreignStatusId })
    expect(response.statusCode, response.body).toBe(404)
    const foreign = await request('GET', `/api/boards/${foreignBoardId}/statuses`)
    expect(foreign.statusCode).toBe(404)
    await expect(
      runWithDatabaseTenantContext(
        {
          tenantId,
          userId,
          tenantRole: 'admin',
          isPlatformAdmin: false,
        },
        () =>
          taskService.update(
            task.id,
            { statusId: foreignStatusId },
            {
              tenantId,
              actorType: 'ai_employee',
              actorId: agentId,
              source: 'agent',
              traceId: randomUUID(),
              ip: null,
              userAgent: null,
            },
            tenantId
          )
      )
    ).rejects.toMatchObject({ statusCode: 404, code: 'TASK_STATUS_NOT_FOUND' })
  })
})
