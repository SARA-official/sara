import { randomUUID } from 'node:crypto'
import {
  TaskReadModelPageSchema,
  type BoardTaskStatus,
  type BoardTaskStatusCatalog,
  type TaskOrigin,
  type TaskReviewAction,
} from '@sara/contracts'
import Fastify from 'fastify'
import * as jwt from 'jsonwebtoken'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { coreEngine } from '../../coreengine'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { boardRoutes } from '../../routes/boards'
import { taskRoutes } from '../../routes/tasks'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { taskService, type Task } from '../../services/TaskService'

const tenantId = randomUUID()
const foreignTenantId = randomUUID()
const userId = randomUUID()
const agentId = randomUUID()
const foreignBoardId = randomUUID()
const email = `task-review-${userId}@tenant-isolation.invalid`
const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL
const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
const app = Fastify()

const ownerContext = { tenantId, userId, tenantRole: 'admin' as const, isPlatformAdmin: false }
let authorization: string
let userProfileId: string
let boardId: string
let targetBoardId: string
let waitingStatus: BoardTaskStatus

function ownerRequest(method: 'GET' | 'POST', url: string, payload?: object) {
  return app.inject({
    method,
    url,
    payload,
    headers: { authorization, 'x-sara-tenant-id': tenantId },
  })
}

async function createBoard(name: string) {
  const response = await ownerRequest('POST', '/api/boards', { name })
  expect(response.statusCode, response.body).toBe(201)
  return response.json<{ id: string }>().id
}

async function readTask(id: string) {
  const response = await ownerRequest('GET', `/api/tasks/read-model?task_ids=${id}`)
  expect(response.statusCode, response.body).toBe(200)
  const { items } = TaskReadModelPageSchema.parse(response.json())
  expect(items).toHaveLength(1)
  return items[0]!
}

function reviewPath(id: string) {
  return `/api/tasks/${id}/review`
}

async function review(id: string, action: TaskReviewAction) {
  const response = await ownerRequest('POST', reviewPath(id), action)
  expect(response.statusCode, response.body).toBe(200)
  return response.json<Task>()
}

async function createAgentTask(payload: { origin?: TaskOrigin; waiting?: boolean } = {}) {
  const result = await runWithDatabaseTenantContext(ownerContext, () => coreEngine.execute({
    source: 'agent',
    lane: 'execution',
    tenant_id: tenantId,
    actor: { type: 'agent', id: agentId },
    idempotency_key: randomUUID(),
    raw_intent: {
      intent: 'tasks.create',
      payload: {
        title: 'TEST Agent task review',
        board_id: boardId,
        assignee_user_profile_id: userProfileId,
        origin: payload.origin,
        ...(payload.waiting
          ? { status_id: waitingStatus.id, waiting_reason: 'TEST Waiting for the review' }
          : {}),
      },
    },
  }, { authenticatedTenantId: tenantId }))
  expect(result.status, JSON.stringify(result.errors)).toBe('success')
  const id = result.links.find((link) => link.type === 'task')?.id
  expect(id).toBeTruthy()
  return id!
}

beforeAll(async () => {
  expect(adminUrl, 'Use the managed disposable Schema V1 database').toBeTruthy()
  expect(env.DATABASE_URL).toContain('sara_app')
  expect(env.SUPABASE_JWT_SECRET).toBeTruthy()
  await admin.query(
    "INSERT INTO public.tenant (id, name) VALUES ($1, 'TEST Board review'), ($2, 'TEST Isolation')",
    [tenantId, foreignTenantId]
  )
  await admin.query(
    "INSERT INTO auth.users (id, aud, role, email, confirmed_at) VALUES ($1, 'authenticated', 'authenticated', $2, now())",
    [userId, email]
  )
  const profile = await admin.query<{ id: string }>(
    `INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role)
     VALUES ($1, $1, $2, $3, 'admin')
     ON CONFLICT (user_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, role = EXCLUDED.role
     RETURNING id`,
    [userId, email, tenantId]
  )
  userProfileId = profile.rows[0]!.id
  await admin.query(
    "INSERT INTO public.user_roles (user_id, tenant_id, role) VALUES ($1, $2, 'admin')",
    [userId, tenantId]
  )
  await admin.query(
    `INSERT INTO public.agent (id, tenant_id, name, display_name, role, agent_key)
     VALUES ($1, $2, 'TEST Agent', 'TEST Agent', 'project', 'test_review_agent')`,
    [agentId, tenantId]
  )
  await admin.query(
    "INSERT INTO public.task_board (id, tenant_id, name) VALUES ($1, $2, 'TEST Foreign Board')",
    [foreignBoardId, foreignTenantId]
  )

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

  boardId = await createBoard('TEST Review source')
  targetBoardId = await createBoard('TEST Review destination')
  const response = await ownerRequest('GET', `/api/boards/${boardId}/statuses`)
  expect(response.statusCode, response.body).toBe(200)
  waitingStatus = response.json<BoardTaskStatusCatalog>().groups.find((group) => group.key === 'waiting')!.statuses[0]!
}, 30_000)

afterAll(async () => {
  await app.close()
  await closeDatabase()
  await admin.end()
})

describe('Boards v7 agent task review', () => {
  it('records the supplied origin and accepts, moves, dismisses and restores the same task', async () => {
    const origin: TaskOrigin = { origin_kind: 'call_notes', origin_ref: randomUUID() }
    const id = await createAgentTask({ origin, waiting: true })
    const pending = {
      not_reviewed: origin,
      board: { id: boardId },
      status: 'in_progress',
      status_id: waitingStatus.id,
      status_group: 'waiting',
      waiting_reason: 'TEST Waiting for the review',
      closed_reason: null,
    }
    expect(await readTask(id)).toMatchObject(pending)

    expect(await review(id, { action: 'accept' })).toMatchObject({ not_reviewed: null })
    expect(await readTask(id)).toMatchObject({ ...pending, not_reviewed: null })
    await review(id, { action: 'restore' })
    expect(await readTask(id)).toMatchObject(pending)

    await review(id, { action: 'move', board_id: targetBoardId })
    expect(await readTask(id)).toMatchObject({ board: { id: targetBoardId }, not_reviewed: null })
    await review(id, { action: 'restore' })
    expect(await readTask(id)).toMatchObject(pending)

    await review(id, { action: 'move', board_id: null })
    expect(await readTask(id)).toMatchObject({ board: null, status_id: null, not_reviewed: null })
    await review(id, { action: 'restore' })
    expect(await readTask(id)).toMatchObject(pending)

    await review(id, { action: 'dismiss' })
    expect(await readTask(id)).toMatchObject({
      status: 'cancelled',
      status_group: 'closed_not_done',
      closed_reason: 'Dismissed when reviewed',
      not_reviewed: null,
    })
    await review(id, { action: 'restore' })
    await review(id, { action: 'restore' })
    expect(await readTask(id)).toMatchObject(pending)
  })

  it('uses other without a supplied origin and keeps human tasks unmarked', async () => {
    const id = await createAgentTask()
    expect((await readTask(id)).not_reviewed).toEqual({ origin_kind: 'other', origin_ref: null })

    const human = await ownerRequest('POST', '/api/tasks', { title: 'TEST Human task' })
    expect(human.statusCode, human.body).toBe(201)
    const humanId = human.json<Task>().id
    expect((await readTask(humanId)).not_reviewed).toBeNull()
  })

  it('rejects agent review and foreign tasks or destinations without changing the task', async () => {
    const id = await createAgentTask()
    const previousServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
    const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY || previousServiceKey || randomUUID()
    process.env.SUPABASE_SERVICE_ROLE_KEY = serviceKey
    try {
      const agent = await app.inject({
        method: 'POST',
        url: reviewPath(id),
        payload: { action: 'accept' },
        headers: {
          authorization: `Bearer ${serviceKey}`,
          'x-actor-type': 'ai_employee',
          'x-actor-id': agentId,
        },
      })
      expect(agent.statusCode, agent.body).toBe(403)
    } finally {
      if (previousServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY
      else process.env.SUPABASE_SERVICE_ROLE_KEY = previousServiceKey
    }

    const foreign = await runWithDatabaseTenantContext(
      { tenantId: foreignTenantId, userId: null, tenantRole: null, isPlatformAdmin: false },
      () => taskService.create({
        title: 'TEST Foreign task', tenantId: foreignTenantId, boardId: foreignBoardId,
      })
    )
    const deniedTask = await ownerRequest('POST', reviewPath(foreign.id), { action: 'accept' })
    expect(deniedTask.statusCode, deniedTask.body).toBe(404)

    const deniedMove = await ownerRequest('POST', reviewPath(id), {
      action: 'move', board_id: foreignBoardId,
    })
    expect(deniedMove.statusCode, deniedMove.body).toBe(404)
    expect(await readTask(id)).toMatchObject({
      board: { id: boardId },
      not_reviewed: { origin_kind: 'other', origin_ref: null },
    })
  })
})
