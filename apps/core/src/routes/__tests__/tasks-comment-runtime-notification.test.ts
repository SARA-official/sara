/**
 * `POST /api/tasks/:id/comments` when the agent runtime refuses to be notified.
 *
 * The measured defect this suite pins: on dev-preview the endpoint answered 500 with
 * `Agent runtime durability is unavailable: activation_disabled (blocked durable path:
 * CommandInbox.receiveRedirectCurrentRunCommand)` while the comment was already committed, so the
 * drawer drew a failure line and the comment together. The comment insert happens in `CoreEngine`,
 * strictly before the runtime facade is called, which is why it survived the 500.
 *
 * The database is faked. What is under test is the route's *contract* under a refusing runtime —
 * status, disclosure field, and which errors are still allowed to fail the request — and those are
 * this route's decisions, not Postgres's. The fence itself is proven against a real schema census in
 * `ai-employees/canonical/durabilityGateRescope.test.ts`.
 */

import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const COMMENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

type StoredComment = {
  id: string
  task_id: string
  tenant_id: string
  parent_comment_id: string | null
  body: string
  author_type: 'user'
}

const state = vi.hoisted(() => ({
  /** Rows `CoreEngine` has committed. The route reads these back through `listComments`. */
  comments: [] as Record<string, unknown>[],
  /** Thrown by the P09 redirect facade, or null to let it succeed. */
  redirectError: null as unknown,
  /** Thrown by `CoreEngine.execute`, standing in for a failed insert. */
  coreError: null as unknown,
  redirectCalls: 0,
  resolveAskCalls: 0,
  warnings: [] as Array<{ context: Record<string, unknown>; message: string }>,
}))

vi.mock('../../middleware/auth', () => ({
  requireAuth: async (request: {
    tenantId?: string | null
    user?: { id: string; tenant_id: string | null }
  }) => {
    request.tenantId = TENANT_ID
    request.user = { id: USER_ID, tenant_id: TENANT_ID }
  },
}))

vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: () => ({
    actorType: 'user',
    actorId: USER_ID,
    tenantId: TENANT_ID,
    source: 'api',
    traceId: 'trace-comment-runtime',
  }),
}))

/* The mention resolver returns before it touches the database for a body with no `@` token, so an
   empty stand-in is enough and nothing here depends on a query builder. */
vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))

vi.mock('../../services/TaskService', () => ({
  taskService: {
    listComments: vi.fn(async (taskId: string, tenantId: string) =>
      state.comments.filter(
        (comment) => comment.task_id === taskId && comment.tenant_id === tenantId
      )
    ),
    getByIdForTenant: vi.fn(async (id: string, tenantId: string) => ({
      id,
      tenant_id: tenantId,
      deleted_at: null,
      status: 'todo',
    })),
    getTaskForTenant: vi.fn(async () => null),
  },
}))

vi.mock('../../services/TaskReadModelService', () => ({
  TASK_WORKFLOW_STATUSES: ['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled'],
  TaskReadModelService: vi.fn(function TaskReadModelService() {
    return { list: vi.fn(async () => null) }
  }),
  taskReadModelService: { list: vi.fn(async () => null) },
}))

vi.mock('../../coreengine', () => ({
  coreEngine: {
    execute: vi.fn(async (command: Record<string, unknown>) => {
      if (state.coreError) throw state.coreError

      const rawIntent = command.raw_intent as { intent: string; payload: Record<string, unknown> }
      const comment: StoredComment = {
        id: COMMENT_ID,
        task_id: String(rawIntent.payload.task_id),
        tenant_id: String(command.tenant_id),
        parent_comment_id: (rawIntent.payload.parent_comment_id as string | null) ?? null,
        body: String(rawIntent.payload.body),
        author_type: 'user',
      }
      // The insert is durable here, before any runtime facade runs. That ordering is the defect's
      // whole shape and the reason a 500 could coexist with a stored comment.
      state.comments.push(comment)

      return {
        status: 'success',
        gate: 'instant',
        execution: { status: 'executed', mutation_count: 1 },
        data: [{ type: 'tasks.comment.create.result', comment }],
        errors: [],
        trace_id: 'trace-comment-runtime',
      }
    }),
  },
}))

vi.mock('../../services/AgentSessionService', () => ({
  agentSessionService: {
    resolveAsksFromTaskComment: vi.fn(async () => {
      state.resolveAskCalls += 1
      return [] as string[]
    }),
    redirectCurrentTaskRunFromUserMessage: vi.fn(async () => {
      state.redirectCalls += 1
      if (state.redirectError) throw state.redirectError
      return { outcome: 'ignored' as const, reason: 'not_a_canonical_task_session' }
    }),
  },
}))

vi.mock('../../services/TaskContextService', () => ({ taskContextService: {} }))
vi.mock('../../services/TaskRealtimeService', () => ({
  taskRealtimeBus: { subscribe: vi.fn(() => vi.fn()) },
}))
vi.mock('../../services/TaskBoardService', () => ({
  taskBoardService: {
    list: vi.fn(async () => []),
    getOwnerOptions: vi.fn(async () => ({ initiatives: [], goals: [] })),
    getByIdForTenant: vi.fn(async () => null),
  },
}))

import { AgentRuntimeSchemaUnavailableError } from '../../ai-employees/canonical/runtime/schemaReadiness'
import { taskRoutes } from '../tasks'

/** The exact refusal `CommandInbox.receiveRedirectCurrentRunCommand` raises on dev-preview. */
function activationDisabledRefusal(): AgentRuntimeSchemaUnavailableError {
  return new AgentRuntimeSchemaUnavailableError(
    {
      activationEnabled: false,
      schemaReady: false,
      ready: false,
      reason: 'activation_disabled',
      missingRequirements: [],
    },
    'CommandInbox.receiveRedirectCurrentRunCommand'
  )
}

async function createServer() {
  const server = Fastify()
  server.addHook('onRequest', async (request) => {
    request.log.warn = ((context: Record<string, unknown>, message: string) => {
      state.warnings.push({ context, message })
    }) as typeof request.log.warn
  })
  await server.register(taskRoutes, { prefix: '/api/tasks' })
  return server
}

async function postComment(body: Record<string, unknown>) {
  const server = await createServer()
  const response = await server.inject({
    method: 'POST',
    url: `/api/tasks/${TASK_ID}/comments`,
    payload: body,
  })
  await server.close()
  return response
}

beforeEach(() => {
  state.comments = []
  state.redirectError = null
  state.coreError = null
  state.redirectCalls = 0
  state.resolveAskCalls = 0
  state.warnings = []
})

describe('POST /api/tasks/:id/comments — agent-runtime notification', () => {
  it('returns the created reply as JSON through the asynchronous serialization hook', async () => {
    const parentCommentId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const response = await postComment({ body: 'TEST 7.8 reply', parent_comment_id: parentCommentId, mentions: [] })

    expect(response.statusCode).toBe(201)
    expect(response.json()).toMatchObject({
      id: COMMENT_ID,
      body: 'TEST 7.8 reply',
      parent_comment_id: parentCommentId,
    })
    expect(state.comments).toHaveLength(1)
    expect(state.resolveAskCalls).toBe(1)
  })

  it('answers 201 with the stored comment when the runtime durability fence refuses', async () => {
    state.redirectError = activationDisabledRefusal()

    const response = await postComment({ body: 'Probe-Kommentar 390', mentions: [] })

    expect(response.statusCode).toBe(201)
    const payload = response.json()
    expect(payload.id).toBe(COMMENT_ID)
    expect(payload.body).toBe('Probe-Kommentar 390')
    expect(payload.runtime_notification).toEqual({
      delivered: false,
      reason: 'activation_disabled',
    })
    expect(state.redirectCalls).toBe(1)
  })

  it('leaves the comment readable on the next read after a refused notification', async () => {
    state.redirectError = activationDisabledRefusal()

    await postComment({ body: 'Probe-Kommentar 390', mentions: [] })

    const server = await createServer()
    const read = await server.inject({ method: 'GET', url: `/api/tasks/${TASK_ID}/comments` })
    await server.close()

    expect(read.statusCode).toBe(200)
    expect(read.json()).toHaveLength(1)
    expect(read.json()[0].body).toBe('Probe-Kommentar 390')
  })

  it('logs the refusal with the greppable durability token, the task and the blocked path', async () => {
    state.redirectError = activationDisabledRefusal()

    await postComment({ body: 'Probe-Kommentar 390', mentions: [] })

    const warning = state.warnings.find(
      (entry) => entry.context.token === 'AGENT_RUNTIME_DURABILITY_REFUSED'
    )
    expect(warning).toBeDefined()
    expect(warning?.context.taskId).toBe(TASK_ID)
    expect(warning?.context.commentId).toBe(COMMENT_ID)
    expect(warning?.context.path).toBe('CommandInbox.receiveRedirectCurrentRunCommand')
    expect(warning?.context.reason).toBe('activation_disabled')
  })

  it('reports delivered when the runtime accepted the comment', async () => {
    const response = await postComment({ body: 'Runtime is up', mentions: [] })

    expect(response.statusCode).toBe(201)
    expect(response.json().runtime_notification).toEqual({ delivered: true, reason: null })
    expect(state.resolveAskCalls).toBe(1)
    expect(state.redirectCalls).toBe(1)
  })

  it('still fails when the runtime facade raises anything but the durability fence', async () => {
    // A lost connection is not a statement about schema activation. Absorbing it would turn a real
    // outage into a silent success, so it must keep leaving through the route's error handling.
    state.redirectError = Object.assign(new Error('connection terminated unexpectedly'), {
      code: '57P01',
    })

    const response = await postComment({ body: 'Probe-Kommentar 390', mentions: [] })

    expect(response.statusCode).toBe(500)
    expect(response.json().runtime_notification).toBeUndefined()
  })

  it('still fails when the comment itself could not be stored', async () => {
    state.coreError = Object.assign(new Error('null value in column "body"'), { code: '23502' })

    const response = await postComment({ body: 'Probe-Kommentar 390', mentions: [] })

    expect(response.statusCode).toBe(500)
    expect(state.comments).toHaveLength(0)
    expect(state.redirectCalls).toBe(0)
  })

  it('still rejects a body that does not validate, without reaching the runtime', async () => {
    const response = await postComment({ mentions: [] })

    expect(response.statusCode).toBe(400)
    expect(state.comments).toHaveLength(0)
    expect(state.redirectCalls).toBe(0)
  })
})
