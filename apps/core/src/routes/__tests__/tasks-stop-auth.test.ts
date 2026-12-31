import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const state = vi.hoisted(() => ({
  role: 'member' as 'member' | 'admin',
  stopCalls: [] as Array<{
    id: string
    tenantId: string
    actorContext: unknown
    options: Record<string, unknown>
  }>,
}))

vi.mock('../../middleware/auth', () => ({
  requireAuth: async (request: {
    tenantId?: string
    tenantRole?: 'member' | 'admin'
    user?: { id: string; tenant_id: string }
  }) => {
    request.tenantId = TENANT_ID
    request.tenantRole = state.role
    request.user = { id: USER_ID, tenant_id: TENANT_ID }
  },
}))

vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: () => ({
    actorType: 'user',
    actorId: USER_ID,
    tenantId: TENANT_ID,
    source: 'api',
    traceId: 'trace-task-stop-auth',
  }),
}))

vi.mock('../../config/database', () => ({ getDatabase: vi.fn(() => ({})) }))

vi.mock('../../services/TaskService', () => ({
  taskService: {
    stopTaskTree: vi.fn(
      async (
        id: string,
        tenantId: string,
        actorContext: unknown,
        options: Record<string, unknown>
      ) => {
        state.stopCalls.push({ id, tenantId, actorContext, options })
        return {
          task: { id, tenant_id: tenantId, control_state: 'stopped' },
          affectedTaskIds: [id],
          affectedSubtaskIds: [],
          archivedTaskIds: [],
        }
      }
    ),
  },
}))

vi.mock('../../services/TaskReadModelService', () => ({
  TASK_WORKFLOW_STATUSES: ['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled'],
  TaskReadModelService: vi.fn(function TaskReadModelService() {
    return { list: vi.fn() }
  }),
  taskReadModelService: { list: vi.fn() },
}))
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../services/AgentSessionService', () => ({ agentSessionService: {} }))
vi.mock('../../services/TaskContextService', () => ({ taskContextService: {} }))
vi.mock('../../services/TaskRealtimeService', () => ({
  taskRealtimeBus: { subscribe: vi.fn(() => vi.fn()) },
}))
vi.mock('../../services/TaskBoardService', () => ({ taskBoardService: {} }))
vi.mock('../../services/BoardMembershipService', () => ({ boardMembershipService: {} }))

import { taskRoutes } from '../tasks'

async function stopTask() {
  const server = Fastify({ logger: false })
  await server.register(taskRoutes, { prefix: '/api/tasks' })
  await server.ready()
  try {
    return await server.inject({
      method: 'POST',
      url: `/api/tasks/${TASK_ID}/stop`,
      payload: {},
    })
  } finally {
    await server.close()
  }
}

describe('task stop route authorization context', () => {
  beforeEach(() => {
    state.role = 'member'
    state.stopCalls.length = 0
  })

  it('passes the authenticated member and server-derived role for transactional owner checks', async () => {
    const response = await stopTask()

    expect(response.statusCode).toBe(200)
    expect(state.stopCalls).toHaveLength(1)
    expect(state.stopCalls[0]).toMatchObject({
      id: TASK_ID,
      tenantId: TENANT_ID,
      actorContext: { actorType: 'user', actorId: USER_ID, tenantId: TENANT_ID },
      options: {
        archive: false,
        authorization: { actorUserId: USER_ID, tenantAdmin: false },
      },
    })
  })

  it('marks only the authenticated same-tenant admin as a tenant admin', async () => {
    state.role = 'admin'
    const response = await stopTask()

    expect(response.statusCode).toBe(200)
    expect(state.stopCalls[0]?.options).toMatchObject({
      authorization: { actorUserId: USER_ID, tenantAdmin: true },
    })
  })
})
