import { randomUUID } from 'node:crypto'
import { TaskReadModelPageSchema } from '@sara/contracts'
import Fastify from 'fastify'
import * as jwt from 'jsonwebtoken'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { taskRoutes } from '../../routes/tasks'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL
const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
const app = Fastify()

async function createTenant(name: string) {
  const tenantId = randomUUID()
  const userId = randomUUID()
  const email = `task-dates-${userId}@tenant-isolation.invalid`
  await admin.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [tenantId, name])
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
  const token = jwt.sign(
    { sub: userId, aud: 'authenticated', role: 'authenticated', email, app_metadata: { tenant_id: tenantId } },
    env.SUPABASE_JWT_SECRET!,
    { expiresIn: '1h', issuer: env.SUPABASE_JWT_ISSUER }
  )
  return { tenantId, userId, token }
}

type Actor = Awaited<ReturnType<typeof createTenant>>
let owner: Actor
let foreign: Actor

function request(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, actor = owner) {
  return app.inject({
    method,
    url,
    payload,
    headers: { authorization: `Bearer ${actor.token}`, 'x-sara-tenant-id': actor.tenantId },
  })
}

async function createTask(title: string, fields: object = {}, actor = owner) {
  const response = await request('POST', '/api/tasks', { title, ...fields }, actor)
  expect(response.statusCode, response.body).toBe(201)
  return response.json<{ id: string }>()
}

async function readTaskPage(ids: string[]) {
  const response = await request('GET', `/api/tasks/read-model?task_ids=${ids.join(',')}`)
  expect(response.statusCode, response.body).toBe(200)
  return TaskReadModelPageSchema.parse(response.json()).items
}

async function insertLinkedFile(taskId: string, actor: Actor, deleted = false) {
  const assetId = randomUUID()
  await admin.query(
    `INSERT INTO public.assets (id, tenant_id, owner_id, original_filename, mime, status, deleted_at)
     VALUES ($1, $2, $3, 'TEST-file.txt', 'text/plain', 'ready', CASE WHEN $4 THEN now() END)`,
    [assetId, actor.tenantId, actor.userId, deleted]
  )
  await admin.query(
    "INSERT INTO public.asset_entity_links (asset_id, entity_type, entity_id) VALUES ($1, 'task', $2)",
    [assetId, taskId]
  )
  return assetId
}

beforeAll(async () => {
  expect(adminUrl, 'Use the managed disposable Schema V1 database').toBeTruthy()
  expect(env.DATABASE_URL).toContain('sara_app')
  expect(env.SUPABASE_JWT_SECRET).toBeTruthy()
  owner = await createTenant('TEST Task Dates')
  foreign = await createTenant('TEST Task Dates Isolation')
  registerRequestContextHooks(app)
  registerDatabaseTenantRouteScope(app)
  await app.register(taskRoutes, { prefix: '/api/tasks' })
  await app.ready()
}, 30_000)

afterAll(async () => {
  await app.close()
  await closeDatabase()
  await admin.end()
})

describe('Boards v7 task dates and counts', () => {
  it('creates scheduling fields and patches either date independently, including clearing values', async () => {
    const start = '2026-12-10T09:00:00.000Z'
    const due = '2026-12-12T09:00:00.000Z'
    const { id } = await createTask('TEST Schedule', {
      start_date: start, due_date: due, effort_minutes: 45,
    })
    expect((await readTaskPage([id]))[0]).toMatchObject({
      start_date: start, due_date: due, effort_minutes: 45, comment_count: 0, file_count: 0,
    })

    const earlierDue = '2026-12-09T09:00:00.000Z'
    const laterStart = '2026-12-11T09:00:00.000Z'
    for (const [payload, expected] of [
      [{ due_date: earlierDue }, { start_date: start, due_date: earlierDue, effort_minutes: 45 }],
      [{ start_date: laterStart, effort_minutes: 0 }, { start_date: laterStart, due_date: earlierDue, effort_minutes: 0 }],
      [{ start_date: null, effort_minutes: null }, { start_date: null, due_date: earlierDue, effort_minutes: null }],
    ]) {
      const updated = await request('PATCH', `/api/tasks/${id}`, payload)
      expect(updated.statusCode, updated.body).toBe(200)
      expect(updated.json()).toMatchObject(expected)
      expect((await readTaskPage([id]))[0]).toMatchObject(expected)
    }

    const clear = await createTask('TEST Unscheduled', { start_date: null, effort_minutes: null })
    expect((await readTaskPage([clear.id]))[0]).toMatchObject({
      start_date: null, effort_minutes: null, due_date: null,
    })
  })

  it('counts live task links and comments without counting foreign or deleted rows', async () => {
    const { id } = await createTask('TEST Count Target')
    const foreignTask = await createTask('TEST Foreign Count Target', {}, foreign)
    for (const [taskId, body, actor] of [
      [id, 'TEST first comment', owner],
      [id, 'TEST second comment', owner],
      [id, 'TEST deleted comment', owner],
      [foreignTask.id, 'TEST foreign comment', foreign],
    ] as const) {
      const comment = await request('POST', `/api/tasks/${taskId}/comments`, { body }, actor)
      expect(comment.statusCode, comment.body).toBe(201)
      if (body === 'TEST deleted comment') {
        await admin.query('UPDATE public.task_comment SET deleted_at = now() WHERE id = $1',
          [comment.json().id])
      }
    }

    await insertLinkedFile(id, owner)
    await insertLinkedFile(id, owner, true)
    const foreignAssetId = await insertLinkedFile(foreignTask.id, foreign)
    // A polymorphic link can reference a task ID without an FK to that task's tenant.
    await admin.query(
      "INSERT INTO public.asset_entity_links (asset_id, entity_type, entity_id) VALUES ($1, 'task', $2)",
      [foreignAssetId, id]
    )

    const rows = await readTaskPage([id, foreignTask.id])
    expect(rows.map((row) => row.id)).toEqual([id])
    expect(rows[0]).toMatchObject({ comment_count: 2, file_count: 1 })
  })
})
