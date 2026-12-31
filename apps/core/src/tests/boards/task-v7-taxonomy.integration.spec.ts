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
import { boardRoutes } from '../../routes/boards'
import { taskRoutes } from '../../routes/tasks'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL
const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
const app = Fastify()
const tenantId = randomUUID()
const foreignTenantId = randomUUID()
const userId = randomUUID()
const email = `task-taxonomy-${userId}@tenant-isolation.invalid`
let token: string
let boardId: string
let otherBoardId: string
let foreignBoardId: string
let tagIds: string[]
let foreignTagId: string

function request(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
  idempotencyKey?: string
) {
  return app.inject({
    method,
    url,
    payload,
    headers: {
      authorization: `Bearer ${token}`,
      'x-sara-tenant-id': tenantId,
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    },
  })
}

async function createBoard(name: string) {
  const response = await request('POST', '/api/boards', { name })
  expect(response.statusCode, response.body).toBe(201)
  return response.json<{ id: string }>().id
}

async function createItem(path: string, input: object) {
  const response = await request('POST', path, input)
  expect(response.statusCode, response.body).toBe(201)
  return response.json<{ id: string }>().id
}

async function readTask(id: string) {
  const response = await request('GET', `/api/tasks/read-model?task_ids=${id}`)
  expect(response.statusCode, response.body).toBe(200)
  const { items } = TaskReadModelPageSchema.parse(response.json())
  expect(items.map((item) => item.id)).toEqual([id])
  return items[0]
}

beforeAll(async () => {
  expect(adminUrl, 'Use the managed disposable Schema V1 database').toBeTruthy()
  expect(env.DATABASE_URL).toContain('sara_app')
  expect(env.SUPABASE_JWT_SECRET).toBeTruthy()
  await admin.query(
    "INSERT INTO public.tenant (id, name) VALUES ($1, 'TEST Taxonomy'), ($2, 'TEST Taxonomy Isolation')",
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
  const board = await admin.query<{ id: string }>(
    "INSERT INTO public.task_board (tenant_id, name) VALUES ($1, 'TEST Foreign Board') RETURNING id",
    [foreignTenantId]
  )
  foreignBoardId = board.rows[0].id
  const createdTags = await admin.query<{ id: string }>(
    `INSERT INTO public.tag (tenant_id, name, color) VALUES
       ($1, 'TEST Tag One', '#0369a1'), ($1, 'TEST Tag Two', NULL), ($2, 'TEST Foreign Tag', NULL)
     RETURNING id`,
    [tenantId, foreignTenantId]
  )
  tagIds = createdTags.rows.slice(0, 2).map((row) => row.id)
  foreignTagId = createdTags.rows[2].id
  token = jwt.sign(
    { sub: userId, aud: 'authenticated', role: 'authenticated', email, app_metadata: { tenant_id: tenantId } },
    env.SUPABASE_JWT_SECRET!,
    { expiresIn: '1h', issuer: env.SUPABASE_JWT_ISSUER }
  )
  registerRequestContextHooks(app)
  registerDatabaseTenantRouteScope(app)
  await app.register(boardRoutes, { prefix: '/api/boards' })
  await app.register(taskRoutes, { prefix: '/api/tasks' })
  await app.ready()
  boardId = await createBoard('TEST Taxonomy Board')
  otherBoardId = await createBoard('TEST Other Board')
}, 30_000)

afterAll(async () => {
  await app.close()
  await closeDatabase()
  await admin.end()
})

describe('Boards v7 taxonomy', () => {
  it('manages Board taxonomy and scopes Task references to the Board or tenant', async () => {
    const phases = `/api/boards/${boardId}/phases`
    const areas = `/api/boards/${boardId}/areas`
    const categories = `/api/boards/${boardId}/categories`
    const phaseInput = { name: 'TEST Design', sort_order: 2 }
    const key = randomUUID()
    const phaseCreate = await request('POST', phases, phaseInput, key)
    expect(phaseCreate.statusCode, phaseCreate.body).toBe(201)
    const firstPhase = phaseCreate.json<{ id: string }>().id
    const replay = await request('POST', phases, phaseInput, key)
    expect(replay.statusCode, replay.body).toBe(201)
    expect(replay.json<{ id: string }>().id).toBe(firstPhase)
    const keyReuse = await request('POST', phases, { ...phaseInput, name: 'TEST New Phase' }, key)
    expect(keyReuse.statusCode, keyReuse.body).toBe(409)
    const secondPhase = await createItem(phases, { name: 'TEST Build', sort_order: 1 })
    const firstArea = await createItem(areas, { name: 'TEST Frontend', phase_id: firstPhase })
    const secondArea = await createItem(areas, { name: 'TEST Core', phase_id: secondPhase })
    await createItem(areas, { name: 'TEST Unphased' })
    const category = await createItem(categories, { name: 'TEST Feature', color: '#0891b2' })
    const otherCategory = await createItem(categories, { name: 'TEST Fix' })

    const listed = await request('GET', phases)
    expect(listed.statusCode, listed.body).toBe(200)
    expect(listed.json().items.map((item: { id: string }) => item.id)).toEqual([secondPhase, firstPhase])
    const area = await request('PATCH', `${areas}/${firstArea}`, {
      name: 'TEST Interface', phase_id: secondPhase, sort_order: 4,
    })
    expect(area.statusCode, area.body).toBe(200)
    expect(area.json()).toMatchObject({ name: 'TEST Interface', phase_id: secondPhase, sort_order: 4 })
    expect((await request('GET', `${areas}/${firstArea}`)).json()).toMatchObject(area.json())
    expect((await request('PATCH', `${phases}/${firstPhase}`, { name: 'TEST Planning' })).statusCode).toBe(200)
    expect((await request('PATCH', `${categories}/${otherCategory}`, { color: '#10b981' })).statusCode).toBe(200)

    const outsideArea = await createItem(`/api/boards/${otherBoardId}/areas`, { name: 'TEST Other Area' })
    const outsidePhase = await createItem(`/api/boards/${otherBoardId}/phases`, { name: 'TEST Other Phase' })
    const outsideCategory = await createItem(`/api/boards/${otherBoardId}/categories`, { name: 'TEST Other Category' })
    expect((await request('PATCH', `${areas}/${firstArea}`, { phase_id: outsidePhase })).statusCode).toBe(400)
    expect((await request('GET', `/api/boards/${foreignBoardId}/categories`)).statusCode).toBe(404)

    const created = await request('POST', '/api/tasks', { title: 'TEST Taxonomy', board_id: boardId })
    expect(created.statusCode, created.body).toBe(201)
    const { id } = created.json<{ id: string }>()
    const task = `/api/tasks/${id}`
    const updated = await request('PATCH', task, {
      area_id: firstArea, category_id: category, tag_ids: [...tagIds, tagIds[0]],
    })
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json()).toMatchObject({ area_id: firstArea, category_id: category, tag_ids: [...tagIds].sort() })
    expect(await readTask(id)).toMatchObject({
      area: { id: firstArea, name: 'TEST Interface', phase_id: secondPhase },
      category: { id: category, name: 'TEST Feature', color: '#0891b2' },
      tags: [
        { id: tagIds[0], name: 'TEST Tag One', color: '#0369a1' },
        { id: tagIds[1], name: 'TEST Tag Two', color: null },
      ],
    })

    expect((await request('PATCH', task, { area_id: outsideArea })).statusCode).toBe(400)
    expect((await request('PATCH', task, { category_id: outsideCategory })).statusCode).toBe(400)
    const foreign = await request('PATCH', task, { area_id: secondArea, tag_ids: [tagIds[0], foreignTagId] })
    expect(foreign.statusCode, foreign.body).toBe(404)
    expect(foreign.json().error.code).toBe('TASK_TAG_NOT_FOUND')
    expect(await readTask(id)).toMatchObject({
      area: { id: firstArea }, tags: tagIds.map((id) => ({ id })),
    })

    expect((await request('DELETE', `${phases}/${secondPhase}`)).statusCode).toBe(204)
    expect(await readTask(id)).toMatchObject({ area: { id: firstArea, phase_id: null } })
    expect((await request('DELETE', `${areas}/${firstArea}`)).statusCode).toBe(204)
    expect((await request('DELETE', `${categories}/${category}`)).statusCode).toBe(204)
    expect(await readTask(id)).toMatchObject({ area: null, category: null })

    const move = await request('PATCH', task, { board_id: otherBoardId, area_id: outsideArea })
    expect(move.statusCode, move.body).toBe(200)
    expect(await readTask(id)).toMatchObject({
      area: { id: outsideArea }, category: null, tags: tagIds.map((id) => ({ id })),
    })
    const personal = await request('PATCH', task, { board_id: null, tag_ids: [] })
    expect(personal.statusCode, personal.body).toBe(200)
    expect(await readTask(id)).toMatchObject({ area: null, category: null, tags: [] })
  })
})
