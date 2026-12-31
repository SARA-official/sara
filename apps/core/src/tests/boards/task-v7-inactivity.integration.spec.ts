import { randomUUID } from 'node:crypto'
import { TaskReadModelPageSchema } from '@sara/contracts'
import Fastify from 'fastify'
import * as jwt from 'jsonwebtoken'
import pg from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { boardRoutes } from '../../routes/boards'
import { taskRoutes } from '../../routes/tasks'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL
const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
const app = Fastify()
const tenantId = randomUUID()
const foreignTenantId = randomUUID()
const foreignBoardId = randomUUID()
const userId = randomUUID()
let authorization: string

function request(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  return app.inject({ method, url, payload, headers: { authorization, 'x-sara-tenant-id': tenantId } })
}

beforeAll(async () => {
  expect(adminUrl, 'Use the managed disposable Schema V1 database').toBeTruthy()
  expect(env.DATABASE_URL).toContain('sara_app')
  expect(env.SUPABASE_JWT_SECRET).toBeTruthy()
  const email = `task-inactivity-${userId}@tenant-isolation.invalid`
  await admin.query(
    "INSERT INTO public.tenant (id, name) VALUES ($1, 'TEST Inactivity'), ($2, 'TEST Isolation')",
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
  await admin.query("INSERT INTO public.user_roles (user_id, tenant_id, role) VALUES ($1, $2, 'admin')", [userId, tenantId])
  await admin.query(
    "INSERT INTO public.task_board (id, tenant_id, name) VALUES ($1, $2, 'TEST Foreign Board')",
    [foreignBoardId, foreignTenantId]
  )
  authorization = `Bearer ${jwt.sign(
    { sub: userId, aud: 'authenticated', role: 'authenticated', email, app_metadata: { tenant_id: tenantId } },
    env.SUPABASE_JWT_SECRET!,
    { expiresIn: '1h', issuer: env.SUPABASE_JWT_ISSUER }
  )}`
  registerRequestContextHooks(app)
  registerDatabaseTenantRouteScope(app)
  await app.register(boardRoutes, { prefix: '/api/boards' })
  await app.register(taskRoutes, { prefix: '/api/tasks' })
  await app.ready()
}, 30_000)

afterAll(async () => {
  await app.close()
  await closeDatabase()
  await admin.end()
})

async function taskWithFourDayOldMovement(boardId: string | null) {
  const created = await request('POST', '/api/tasks', { title: 'TEST Movement', board_id: boardId, status: 'todo' })
  expect(created.statusCode, created.body).toBe(201)
  const { id } = created.json<{ id: string }>()
  const started = await request('PATCH', `/api/tasks/${id}`, { status: 'in_progress' })
  expect(started.statusCode, started.body).toBe(200)
  await admin.query(
    "UPDATE public.task SET created_at = now() - interval '8 days' WHERE tenant_id = $1 AND id = $2",
    [tenantId, id]
  )
  const movement = await admin.query(
    `UPDATE public.audit_revisions SET created_at = now() - interval '4 days'
     WHERE tenant_id = $1 AND table_name = 'task' AND record_pk = $2
       AND op = 'U' AND changed_fields @> ARRAY['status']::text[]`,
    [tenantId, id]
  )
  expect(movement.rowCount).toBe(1)
  return id
}

async function expectFlow(id: string, days: number, notMoving: boolean | null, boardId: string | null) {
  const response = await request('GET', `/api/tasks/read-model?flow_projection=true&task_ids=${id}`)
  expect(response.statusCode, response.body).toBe(200)
  const { items } = TaskReadModelPageSchema.parse(response.json())
  expect(items).toHaveLength(1)
  expect(items[0]).toMatchObject({
    id,
    board: boardId ? expect.objectContaining({ id: boardId }) : null,
    flow: {
      inactivity_threshold_days: days,
      movement: {
        not_moving: notMoving,
        no_recorded_movement_for_7_days: notMoving,
      },
    },
  })
}

it('reads the Board setting and calculates inactivity from the last recorded movement', async () => {
  const board = await request('POST', '/api/boards', { name: 'TEST Inactivity' })
  expect(board.statusCode, board.body).toBe(201)
  expect(board.json()).toMatchObject({ inactivity_days: 3 })
  const { id: boardId } = board.json<{ id: string }>()
  const path = `/api/boards/${boardId}`
  const taskId = await taskWithFourDayOldMovement(boardId)
  const boardlessTaskId = await taskWithFourDayOldMovement(null)
  await expectFlow(taskId, 3, true, boardId)

  const updated = await request('PATCH', path, { inactivity_days: 7 })
  expect(updated.statusCode, updated.body).toBe(200)
  expect(updated.json()).toMatchObject({ inactivity_days: 7 })
  const detail = await request('GET', path)
  expect(detail.statusCode, detail.body).toBe(200)
  expect(detail.json()).toMatchObject({ inactivity_days: 7 })
  const list = await request('GET', '/api/boards')
  expect(list.statusCode, list.body).toBe(200)
  expect(list.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: boardId, inactivity_days: 7 })]))
  await expectFlow(taskId, 7, false, boardId)
  await expectFlow(boardlessTaskId, 3, true, null)

  for (const invalid of [0, -1, 1.5, null]) {
    expect((await request('PATCH', path, { inactivity_days: invalid })).statusCode).toBe(400)
  }
  expect((await request('GET', path)).json()).toMatchObject({ inactivity_days: 7 })
  const foreignPath = `/api/boards/${foreignBoardId}`
  expect((await request('GET', foreignPath)).statusCode).toBe(404)
  expect((await request('PATCH', foreignPath, { inactivity_days: 7 })).statusCode).toBe(404)
})
