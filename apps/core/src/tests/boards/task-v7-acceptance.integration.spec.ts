import { randomUUID } from 'node:crypto'
import { TaskAcceptanceCriterionSchema, TaskReadModelPageSchema } from '@sara/contracts'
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

vi.mock('../../config/env', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../config/env')>()
  return { ...original, env: { ...original.env, SARA_BOARD_MEMBERSHIP_MODE: 'membership' } }
})

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL
const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
const app = Fastify()
const agentId = randomUUID()
let owner: { tenantId: string; token: string }
let foreign: typeof owner
let boardPath: string
let viewPath: string

async function createTenant(name: string) {
  const tenantId = randomUUID()
  const userId = randomUUID()
  const email = `task-criteria-${userId}@tenant-isolation.invalid`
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
  return { tenantId, token }
}

function request(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
  actor = owner
) {
  return app.inject({
    method,
    url,
    payload,
    headers: { authorization: `Bearer ${actor.token}`, 'x-sara-tenant-id': actor.tenantId },
  })
}

async function createTask(title: string, payload: object = {}, actor = owner) {
  const response = await request('POST', '/api/tasks', { title, status: 'todo', ...payload }, actor)
  expect(response.statusCode, response.body).toBe(201)
  return response.json<{ id: string }>().id
}

async function createCriterion(task: string, payload: object, actor = owner) {
  const response = await request('POST', `/api/tasks/${task}/criteria`, payload, actor)
  expect(response.statusCode, response.body).toBe(201)
  return TaskAcceptanceCriterionSchema.parse(response.json())
}

async function boardMove(id: string) {
  const list = await request('GET', `${boardPath}/memberships`)
  expect(list.statusCode, list.body).toBe(200)
  const { items } = list.json<{
    items: Array<{ id: string; version: string; object: { object_id: string } }>
  }>()
  const membership = items.find((item) => item.object.object_id === id)!
  const positions = await request('GET', `${viewPath}/positions`)
  expect(positions.statusCode, positions.body).toBe(200)
  return request('POST', `${viewPath}/moves`, {
    membership_id: membership.id,
    expected_source_group_key: 'status:todo',
    target_group_key: 'status:done',
    before_membership_id: null,
    after_membership_id: null,
    expected_object_version: membership.version,
    expected_order_version: positions.json().order_version,
    idempotency_key: randomUUID(),
  })
}

beforeAll(async () => {
  expect(adminUrl, 'Use the managed disposable Schema V1 database').toBeTruthy()
  expect(env.DATABASE_URL).toContain('sara_app')
  expect(env.SUPABASE_JWT_SECRET).toBeTruthy()
  owner = await createTenant('TEST Acceptance')
  foreign = await createTenant('TEST Acceptance Isolation')
  await admin.query(
    `INSERT INTO public.agent (id, tenant_id, name, display_name, role, agent_key)
     VALUES ($1, $2, 'TEST Acceptance Agent', 'TEST Acceptance Agent', 'project', 'test_acceptance_agent')`,
    [agentId, owner.tenantId]
  )
  registerRequestContextHooks(app)
  registerDatabaseTenantRouteScope(app)
  await app.register(boardRoutes, { prefix: '/api/boards' })
  await app.register(taskRoutes, { prefix: '/api/tasks' })
  await app.ready()

  const board = await request('POST', '/api/boards', { name: 'TEST Acceptance Board' })
  expect(board.statusCode, board.body).toBe(201)
  boardPath = `/api/boards/${board.json().id}`
  const read = await request('GET', boardPath)
  expect(read.statusCode, read.body).toBe(200)
  viewPath = `${boardPath}/views/${read.json().system_view.id}`
}, 30_000)

afterAll(async () => {
  await app.close()
  await closeDatabase()
  await admin.end()
})

describe('Boards v7 acceptance criteria', () => {
  it('lists every missing criterion across completion paths and opens the transition after evidence', async () => {
    const id = await createTask('TEST Acceptance', { board_id: boardPath.split('/').at(-1) })
    const task = `/api/tasks/${id}`
    const criteria = `${task}/criteria`
    const first = await createCriterion(id, { text: 'First check', met: true, sort_order: 2 })
    const second = await createCriterion(id, {
      text: 'Second check',
      evidence_text: ' \t\n\u00a0',
      evidence_url: 'https://example.com/result',
      sort_order: 1,
    })

    const listed = await request('GET', criteria)
    expect(listed.statusCode, listed.body).toBe(200)
    expect(listed.json().items.map((item: { id: string }) => item.id)).toEqual([second.id, first.id])
    const readAcceptance = async () => {
      const read = await request('GET', `/api/tasks/read-model?task_ids=${id}`)
      expect(read.statusCode, read.body).toBe(200)
      return TaskReadModelPageSchema.parse(read.json()).items[0]
    }
    expect(await readAcceptance()).toMatchObject({
      status: 'todo',
      acceptance: { total: 2, met: 1, with_evidence: 0 },
    })

    const other = await createTask('TEST Unblocked bulk item')
    const paths = [
      () => request('PATCH', task, { status: 'done' }),
      () => request('PATCH', `${task}/move`, { status: 'done' }),
      () => request('POST', '/api/tasks/bulk/status', { ids: [id, other], status: 'done' }),
      () => boardMove(id),
    ]
    for (const close of paths) {
      const blocked = await close()
      expect(blocked.statusCode, blocked.body).toBe(409)
      expect(blocked.json().error).toMatchObject({
        code: 'TASK_CLOSE_NOT_READY',
        reasons: ['Criterion "Second check" has no evidence.', 'Criterion "First check" has no evidence.'],
      })
      expect((await readAcceptance()).status).toBe('todo')
    }
    expect((await request('GET', `/api/tasks/${other}`)).json().status).toBe('done')

    for (const criterion of [first, second]) {
      const update = await request('PATCH', `${criteria}/${criterion.id}`, {
        met: true, evidence_text: `Observed ${criterion.text}`,
      })
      expect(update.statusCode, update.body).toBe(200)
    }
    expect((await readAcceptance()).acceptance).toEqual({ total: 2, met: 2, with_evidence: 2 })

    for (const close of paths) {
      const completed = await close()
      expect(completed.statusCode, completed.body).toBe(200)
      expect((await readAcceptance()).status).toBe('done')
      const reset = await request('PATCH', task, { status: 'todo' })
      expect(reset.statusCode, reset.body).toBe(200)
    }
    const removed = await request('DELETE', `${criteria}/${first.id}`)
    expect(removed.statusCode, removed.body).toBe(204)
    expect((await readAcceptance()).acceptance).toEqual({ total: 1, met: 1, with_evidence: 1 })
  }, 30_000)

  it('blocks a draft without a protocol and preserves the existing close-readiness for protocol tasks', async () => {
    const plainTask = `/api/tasks/${await createTask('TEST No acceptance criteria')}`
    const clear = await request('PATCH', `${plainTask}/move`, { status: 'done' })
    expect(clear.statusCode, clear.body).toBe(200)

    const resultTask = `/api/tasks/${await createTask('TEST Draft result')}`
    const draft = await request('POST', `${resultTask}/results`, {
      result_type: 'text', title: 'TEST Draft', content: 'TEST Result', status: 'draft',
    })
    expect(draft.statusCode, draft.body).toBe(200)
    const blocked = await request('PATCH', resultTask, { status: 'done' })
    expect(blocked.statusCode, blocked.body).toBe(409)
    expect(blocked.json().error).toMatchObject({
      code: 'TASK_CLOSE_NOT_READY',
      reasons: ['Result exists but is not final yet.'],
    })
    const finalized = await request('PATCH', `${resultTask}/results/${draft.json().id}`, { status: 'final' })
    expect(finalized.statusCode, finalized.body).toBe(200)
    const completed = await request('PATCH', resultTask, { status: 'done' })
    expect(completed.statusCode, completed.body).toBe(200)

    const protocolId = await createTask('TEST Protocol readiness')
    await admin.query('UPDATE public.task SET assigned_agent_id = $1 WHERE id = $2 AND tenant_id = $3', [
      agentId, protocolId, owner.tenantId,
    ])
    const protocolTask = `/api/tasks/${protocolId}`
    const readiness = await request('GET', `${protocolTask}/close-readiness`)
    expect(readiness.statusCode, readiness.body).toBe(200)
    expect(readiness.json()).toMatchObject({
      can_finalize: false,
      reasons: expect.arrayContaining(['No result artifact exists yet.']),
    })
    const protocolBlocked = await request('PATCH', protocolTask, { status: 'done' })
    expect(protocolBlocked.statusCode, protocolBlocked.body).toBe(409)
    expect(protocolBlocked.json().error.reasons).toEqual(readiness.json().reasons)
  }, 30_000)

  it('returns 404 for a foreign task or criterion and leaves foreign evidence untouched', async () => {
    const ownId = await createTask('TEST Own task')
    const foreignId = await createTask('TEST Foreign task', {}, foreign)
    const foreignCriterion = await createCriterion(foreignId, { text: 'Foreign criterion' }, foreign)
    const foreignPath = `/api/tasks/${foreignId}/criteria`

    for (const response of [
      await request('GET', foreignPath),
      await request('POST', foreignPath, { text: 'Out of scope' }),
      await request('PATCH', `${foreignPath}/${foreignCriterion.id}`, { met: true }),
      await request('PATCH', `/api/tasks/${ownId}/criteria/${foreignCriterion.id}`, { met: true }),
      await request('DELETE', `${foreignPath}/${foreignCriterion.id}`),
    ]) {
      expect(response.statusCode, response.body).toBe(404)
    }
    const unchanged = await request('GET', foreignPath, undefined, foreign)
    expect(unchanged.statusCode, unchanged.body).toBe(200)
    expect(unchanged.json().items).toEqual([foreignCriterion])
  })
})
