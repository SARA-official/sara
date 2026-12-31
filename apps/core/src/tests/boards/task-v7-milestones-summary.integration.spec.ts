import { randomUUID } from 'node:crypto'
import { TaskReadModelPageSchema } from '@sara/contracts'
import Fastify from 'fastify'
import * as jwt from 'jsonwebtoken'
import pg from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { coreEngine } from '../../coreengine'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { boardRoutes } from '../../routes/boards'
import { taskRoutes } from '../../routes/tasks'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL
const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
const app = Fastify()
const tenantId = randomUUID()
const foreignTenantId = randomUUID()
const userId = randomUUID()
const agentId = randomUUID()
const hatId = randomUUID()
const foreignHatId = randomUUID()
const initiativeId = randomUUID()
const otherInitiativeId = randomUUID()
const foreignInitiativeId = randomUUID()
const foreignBoardId = randomUUID()
const companyId = randomUUID()
const personId = randomUUID()
const [first, second, third, other, foreign] = Array.from({ length: 5 }, () => randomUUID())
let authorization: string

function request(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: object) {
  return app.inject({ method, url, payload, headers: { authorization, 'x-sara-tenant-id': tenantId } })
}

beforeAll(async () => {
  expect(adminUrl, 'Use the managed disposable Schema V1 database').toBeTruthy()
  expect(env.DATABASE_URL).toContain('sara_app')
  expect(env.SUPABASE_JWT_SECRET).toBeTruthy()
  const email = `task-milestones-${userId}@tenant-isolation.invalid`
  await admin.query(
    "INSERT INTO public.tenant (id, name) VALUES ($1, 'TEST Milestones'), ($2, 'TEST Isolation')",
    [tenantId, foreignTenantId]
  )
  await admin.query(
    "INSERT INTO auth.users (id, aud, role, email, confirmed_at) VALUES ($1, 'authenticated', 'authenticated', $2, now())",
    [userId, email]
  )
  await admin.query(
    `INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role, display_name)
     VALUES ($1, $1, $2, $3, 'admin', 'TEST Owner')
     ON CONFLICT (user_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, role = EXCLUDED.role,
       display_name = EXCLUDED.display_name`,
    [userId, email, tenantId]
  )
  await admin.query("INSERT INTO public.user_roles (user_id, tenant_id, role) VALUES ($1, $2, 'admin')", [userId, tenantId])
  await admin.query(
    `INSERT INTO public.agent (id, tenant_id, name, display_name, role, agent_key)
     VALUES ($1, $2, 'TEST Agent', 'TEST Agent', 'project', 'test_milestone_agent')`,
    [agentId, tenantId]
  )
  await admin.query(
    "INSERT INTO public.hats (id, tenant_id, name) VALUES ($1, $2, 'TEST Hat'), ($3, $4, 'TEST Isolation Hat')",
    [hatId, tenantId, foreignHatId, foreignTenantId]
  )
  await admin.query(
    `INSERT INTO public.initiative (id, tenant_id, hat_id, name) VALUES
       ($1, $4, $5, 'TEST Project'), ($2, $4, $5, 'TEST Other Project'),
       ($3, $6, $7, 'TEST Foreign Project')`,
    [initiativeId, otherInitiativeId, foreignInitiativeId, tenantId, hatId, foreignTenantId, foreignHatId]
  )
  await admin.query(
    `INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_kind, source_hash)
     VALUES ($1, 'initiative', $2, 'system_created', 'task-milestones-summary')
     ON CONFLICT (tenant_id, object_type, object_id) DO NOTHING`,
    [tenantId, initiativeId]
  )
  await admin.query(
    `INSERT INTO public.initiative_deliverable (id, tenant_id, initiative_id, title, due_date, sort_order) VALUES
       ($1, $6, $8, 'TEST First', '2030-07-01', 1),
       ($2, $6, $8, 'TEST Second', NULL, 2),
       ($3, $6, $8, 'TEST Third', NULL, 3),
       ($4, $6, $9, 'TEST Other', NULL, 0),
       ($5, $7, $10, 'TEST Foreign', NULL, 0)`,
    [first, second, third, other, foreign, tenantId, foreignTenantId, initiativeId, otherInitiativeId, foreignInitiativeId]
  )
  await admin.query("INSERT INTO public.task_board (id, tenant_id, name) VALUES ($1, $2, 'TEST Foreign Board')", [foreignBoardId, foreignTenantId])
  await admin.query("INSERT INTO public.company (id, tenant_id, name) VALUES ($1, $2, 'TEST Company')", [companyId, tenantId])
  await admin.query("INSERT INTO public.contact (id, tenant_id, first_name, last_name) VALUES ($1, $2, 'TEST', 'Contact')", [personId, tenantId])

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

it('projects project milestones and Board owners, and versions human and agent summaries in one tenant', async () => {
  const created = await request('POST', '/api/boards', {
    name: 'TEST Milestones',
    scopes: [{
      scope_type: 'initiative', scope_object_id: initiativeId, mode: 'include',
      is_default_creation_context: true,
    }],
  })
  expect(created.statusCode, created.body).toBe(201)
  const boardId = created.json<{ id: string }>().id
  const boardPath = `/api/boards/${boardId}`
  const summaryPath = `${boardPath}/summary`
  expect(created.json()).toMatchObject({ owner_company: null, owner_person: null, summary: null })

  const owners = await request('PATCH', boardPath, { owner_company_id: companyId, owner_person_id: personId })
  expect(owners.statusCode, owners.body).toBe(200)
  expect((await request('GET', boardPath)).json()).toMatchObject({
    owner_company: { id: companyId, name: 'TEST Company' },
    owner_person: { id: personId, label: 'TEST Contact' },
  })

  async function createTask(status: 'todo' | 'cancelled', milestoneId?: string) {
    const response = await request('POST', '/api/tasks', {
      board_id: boardId, title: 'TEST Milestone task', status, milestone_id: milestoneId,
    })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<{ id: string; milestone_id: string | null }>()
  }

  const done = await createTask('todo', first)
  expect(done.milestone_id).toBe(first)
  const completed = await request('PATCH', `/api/tasks/${done.id}`, { status: 'done' })
  expect(completed.statusCode, completed.body).toBe(200)
  const open = await createTask('todo')
  const openPath = `/api/tasks/${open.id}`
  expect((await request('PATCH', openPath, { milestone_id: other })).statusCode).toBe(400)
  expect((await request('PATCH', openPath, { milestone_id: foreign })).statusCode).toBe(404)
  const assigned = await request('PATCH', openPath, { milestone_id: first })
  expect(assigned.statusCode, assigned.body).toBe(200)
  await createTask('cancelled', first)
  const deleted = await createTask('todo', first)
  await admin.query('UPDATE public.task SET deleted_at = now() WHERE tenant_id = $1 AND id = $2', [tenantId, deleted.id])

  const page = await request('GET', `/api/tasks/read-model?task_ids=${open.id}`)
  expect(page.statusCode, page.body).toBe(200)
  expect(TaskReadModelPageSchema.parse(page.json()).items).toMatchObject([{
    id: open.id, milestone_label: 'TEST First',
    milestone: { id: first, title: 'TEST First', due_date: '2030-07-01' },
  }])
  const milestones = await request('GET', `${boardPath}/milestones`)
  expect(milestones.statusCode, milestones.body).toBe(200)
  expect(milestones.json()).toEqual({ items: [
    { id: first, title: 'TEST First', due_date: '2030-07-01', done: 1, total: 2 },
    { id: second, title: 'TEST Second', due_date: null, done: 0, total: 0 },
    { id: third, title: 'TEST Third', due_date: null, done: 0, total: 0 },
  ] })
  expect((await request('GET', `/api/boards/${foreignBoardId}/milestones`)).statusCode).toBe(404)
  expect((await request('PUT', `/api/boards/${foreignBoardId}/summary`, { text: 'TEST Foreign write' })).statusCode).toBe(404)

  const summary = await request('PUT', summaryPath, { text: 'TEST Human summary' })
  expect(summary.statusCode, summary.body).toBe(200)
  expect(summary.json()).toMatchObject({
    text: 'TEST Human summary', version: 1,
    written_by: { type: 'user', id: userId, label: 'TEST Owner' },
  })
  expect((await request('PUT', summaryPath, { text: 'TEST Human summary' })).json()).toEqual(summary.json())

  const result = await runWithDatabaseTenantContext(
    { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false },
    () => coreEngine.execute({
      source: 'agent',
      lane: 'execution',
      tenant_id: tenantId,
      actor: { type: 'agent', id: agentId },
      idempotency_key: randomUUID(),
      raw_intent: {
        intent: 'boards.update',
        payload: { board_id: boardId, summary_text: 'TEST Agent summary' },
      },
    }, { authenticatedTenantId: tenantId })
  )
  expect(result.status, JSON.stringify(result.errors)).toBe('success')
  expect((await request('GET', boardPath)).json()).toMatchObject({
    summary: {
      text: 'TEST Agent summary', version: 2,
      written_by: { type: 'agent', id: agentId, label: 'TEST Agent' },
    },
  })
})
