import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Direct TaskService writes audit with the route's request actor context, not with a CoreEngine
 * actor. This drives one such write through the real request-context hooks, so a client-supplied
 * `x-actor-*` header can only reach the audit trail if the middleware lets it.
 */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_USER_ID = '55555555-5555-4555-8555-555555555555'
const AI_EMPLOYEE_ID = '44444444-4444-4444-8444-444444444444'
const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RESULT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const state = vi.hoisted(() => ({
  createResultCalls: [] as Array<{ input: Record<string, unknown>; context: unknown }>,
  updateResultCalls: [] as Array<{
    resultId: string
    tenantId: string
    input: Record<string, unknown>
    context: unknown
  }>,
}))

vi.mock('../../middleware/auth', () => ({
  requireAuth: async (request: {
    tenantId?: string
    user?: { id: string; email: string; tenant_id: string }
  }) => {
    request.tenantId = '11111111-1111-4111-8111-111111111111'
    request.user = {
      id: '33333333-3333-4333-8333-333333333333',
      email: 'member@example.test',
      tenant_id: '11111111-1111-4111-8111-111111111111',
    }
  },
}))

vi.mock('../../config/database', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/database')>(),
  getDatabase: vi.fn(),
}))

vi.mock('../../services/TaskService', () => ({
  taskService: {
    createResult: vi.fn(async (input: Record<string, unknown>, context: unknown) => {
      state.createResultCalls.push({ input, context })
      return { id: 'result-1', task_id: input.taskId }
    }),
    updateResult: vi.fn(
      async (
        resultId: string,
        tenantId: string,
        input: Record<string, unknown>,
        context: unknown
      ) => {
        state.updateResultCalls.push({ resultId, tenantId, input, context })
        return { id: resultId, task_id: TASK_ID }
      }
    ),
  },
}))

vi.mock('../../services/TaskReadModelService', () => {
  const list = vi.fn()
  return {
    TASK_WORKFLOW_STATUSES: ['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled'],
    TaskReadModelService: vi.fn(function TaskReadModelService() {
      return { list }
    }),
    taskReadModelService: { list },
  }
})
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../services/AgentSessionService', () => ({ agentSessionService: {} }))
vi.mock('../../services/TaskContextService', () => ({ taskContextService: {} }))
vi.mock('../../services/TaskRealtimeService', () => ({
  taskRealtimeBus: { subscribe: vi.fn(() => vi.fn()) },
}))

import { registerRequestContextHooks } from '../../middleware/request-context'
import { taskRoutes } from '../tasks'

async function createServer() {
  const server = Fastify({ logger: false })
  registerRequestContextHooks(server)
  await server.register(taskRoutes, { prefix: '/api/tasks' })
  await server.ready()
  return server
}

async function postResult(headers: Record<string, string>) {
  const server = await createServer()
  try {
    const response = await server.inject({
      method: 'POST',
      url: `/api/tasks/${TASK_ID}/results`,
      headers: { 'content-type': 'application/json', ...headers },
      payload: { result_type: 'text', title: 'Result', content: 'Done' },
    })
    expect(response.statusCode).toBe(200)
    expect(state.createResultCalls).toHaveLength(1)
    return state.createResultCalls[0]!.context
  } finally {
    await server.close()
  }
}

async function patchResult(headers: Record<string, string>) {
  const server = await createServer()
  const contentJson = {
    schema: 'task-artifact-ref.v1',
    artifact_ref: 'art_example',
    revision_ref: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    created_by_user_profile_id: OTHER_USER_ID,
  }
  try {
    const response = await server.inject({
      method: 'PATCH',
      url: `/api/tasks/${TASK_ID}/results/${RESULT_ID}`,
      headers: { 'content-type': 'application/json', ...headers },
      payload: { content_json: contentJson },
    })
    expect(response.statusCode).toBe(200)
    expect(state.updateResultCalls).toHaveLength(1)
    return { call: state.updateResultCalls[0]!, contentJson }
  } finally {
    await server.close()
  }
}

describe('direct TaskService audit attribution', () => {
  beforeEach(() => {
    state.createResultCalls.length = 0
    state.updateResultCalls.length = 0
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('records the authenticated member, not a claimed AI employee', async () => {
    const context = await postResult({
      'x-actor-type': 'ai_employee',
      'x-actor-id': AI_EMPLOYEE_ID,
    })
    expect(context).toMatchObject({ actorType: 'user', actorId: USER_ID, tenantId: TENANT_ID })
  })

  it('records the authenticated member, not another user it names', async () => {
    const context = await postResult({ 'x-actor-id': OTHER_USER_ID })
    expect(context).toMatchObject({ actorType: 'user', actorId: USER_ID })
  })

  it('records the authenticated member when no override is sent', async () => {
    const context = await postResult({})
    expect(context).toMatchObject({ actorType: 'user', actorId: USER_ID })
  })

  it('passes the current authenticated member to PATCH even when payload names a prior author', async () => {
    const { call, contentJson } = await patchResult({
      'x-actor-type': 'ai_employee',
      'x-actor-id': AI_EMPLOYEE_ID,
      'x-user-id': OTHER_USER_ID,
    })

    expect(call.resultId).toBe(RESULT_ID)
    expect(call.tenantId).toBe(TENANT_ID)
    expect(call.input.contentJson).toEqual(contentJson)
    expect(call.context).toMatchObject({
      actorType: 'user',
      actorId: USER_ID,
      tenantId: TENANT_ID,
      source: 'api',
    })
  })
})
