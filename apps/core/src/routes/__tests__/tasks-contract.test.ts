import Fastify, { type FastifyReply } from 'fastify'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskBulkCommandResponseSchema, TaskReadModelPageSchema } from '@sara/contracts'
import { taskService } from '../../services/TaskService'
import { deriveTaskPresentation } from '../../services/TaskReadModelPresentation'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const AGENT_ID = '44444444-4444-4444-8444-444444444444'
const TASK_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TASK_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TASK_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const BOARD_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

type CoreMode = 'success' | 'denied' | 'failed'

const state = vi.hoisted(() => ({
  tenantId: '11111111-1111-4111-8111-111111111111' as string | null,
  userId: '33333333-3333-4333-8333-333333333333' as string | null,
  authDenialMessage: null as string | null,
  existingIds: new Set<string>(),
  statuses: new Map<string, string>(),
  modes: new Map<string, CoreMode>(),
  requireBulkApproval: false,
  throwBulkExecution: false,
  thrownErrors: new Map<string, unknown>(),
  coreErrorDetails: new Map<string, unknown>(),
  coreErrorCodes: new Map<string, string>(),
  coreCalls: [] as Array<Record<string, unknown>>,
  readModelCalls: [] as Array<Record<string, unknown>>,
  readModelPage: null as Record<string, unknown> | null,
  taskForTenant: null as Record<string, unknown> | null,
}))

vi.mock('../../middleware/auth', () => ({
  requireAuth: async (
    request: { tenantId?: string | null; user?: { id: string; tenant_id: string | null } },
    reply: FastifyReply
  ) => {
    if (state.authDenialMessage) {
      return reply.status(401).send({ error: state.authDenialMessage })
    }
    request.tenantId = state.tenantId
    request.user = state.userId ? { id: state.userId, tenant_id: state.tenantId } : undefined
  },
}))

vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: () => ({
    actorType: 'user',
    actorId: USER_ID,
    tenantId: TENANT_ID,
    source: 'api',
    traceId: 'trace-tasks-contract',
  }),
}))

vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))

vi.mock('../../services/TaskService', () => ({
  taskService: {
    getByIdForTenant: vi.fn(async (id: string, tenantId: string) =>
      tenantId === TENANT_ID && state.existingIds.has(id)
        ? { id, tenant_id: tenantId, deleted_at: null, status: state.statuses.get(id) ?? 'todo' }
        : null
    ),
    getTaskForTenant: vi.fn(async () => state.taskForTenant),
  },
}))

vi.mock('../../services/TaskReadModelService', () => {
  const list = vi.fn(async (input: Record<string, unknown>) => {
    state.readModelCalls.push(input)
    return state.readModelPage
  })
  return {
    TASK_WORKFLOW_STATUSES: ['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled'],
    TaskReadModelService: vi.fn(function TaskReadModelService() {
      return { list }
    }),
    taskReadModelService: {
      list,
    },
  }
})

vi.mock('../../coreengine', () => ({
  coreEngine: {
    execute: vi.fn(async (command: Record<string, unknown>) => {
      state.coreCalls.push(command)
      const rawIntent = command.raw_intent as { payload: Record<string, unknown> }
      const ids = (rawIntent.payload.task_ids as string[] | undefined) ?? [
        String(rawIntent.payload.task_id),
      ]
      const id = ids[0]
      if (state.thrownErrors.has(id)) {
        throw state.thrownErrors.get(id)
      }
      if (state.throwBulkExecution && ids.length > 1) {
        throw new Error('Governed batch execution unavailable')
      }
      if (state.requireBulkApproval && ids.length > 5) {
        return {
          status: 'success',
          gate: 'proposal_required',
          execution: { status: 'queued', mutation_count: 0 },
          errors: [],
          trace_id: 'trace-bulk-approval',
        }
      }
      const mode = state.modes.get(id) ?? 'success'
      if (mode === 'success' && typeof rawIntent.payload.status === 'string') {
        for (const taskId of ids) state.statuses.set(taskId, rawIntent.payload.status)
      }
      return {
        status: mode === 'denied' ? 'denied' : mode === 'failed' ? 'failed' : 'success',
        gate: 'instant',
        execution: {
          status: mode === 'success' ? 'executed' : mode === 'denied' ? 'noop' : 'error',
          mutation_count: mode === 'success' ? ids.length : 0,
        },
        errors:
          mode === 'denied'
            ? [{ code: 'LANE_POLICY_BLOCKED', message: 'Denied by task policy' }]
            : mode === 'failed'
              ? [
                  {
                    code:
                      state.coreErrorCodes.get(id) ??
                      (state.coreErrorDetails.has(id) ? 'EXECUTION_ERROR' : 'CONFLICT'),
                    message: 'CoreEngine operation failed',
                    ...(state.coreErrorDetails.has(id)
                      ? { details: state.coreErrorDetails.get(id) }
                      : {}),
                  },
                ]
              : [],
        trace_id: `trace-${id}`,
      }
    }),
  },
}))

vi.mock('../../services/AgentSessionService', () => ({
  agentSessionService: {},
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

import { taskRoutes } from '../tasks'
import { taskBoardRoutes } from '../taskBoards'
import { OperationError } from '../../utils/errors'

function readModelItem(overrides: Record<string, unknown> = {}) {
  return {
    id: TASK_A,
    parent_task_id: null,
    title: 'Contract task',
    description: null,
    status: 'in_progress',
    priority: 'high',
    control_state: 'active',
    due_date: null,
    completed_at: null,
    created_at: '2026-08-09T08:00:00.000Z',
    updated_at: '2026-08-09T09:00:00.000Z',
    assignee: null,
    user: null,
    agent: null,
    project: null,
    company: null,
    board: null,
    initiative: null,
    progress: {
      completed: 1,
      total: 2,
      percent: 50,
      label_key: 'tasks.progress.completed',
      label_params: { completed: 1, total: 2, percent: 50 },
    },
    label_keys: [],
    ...overrides,
  }
}

async function createServer() {
  const server = Fastify()
  await server.register(taskRoutes, { prefix: '/api/tasks' })
  return server
}

async function createBoardServer() {
  const server = Fastify()
  await server.register(taskBoardRoutes, { prefix: '/api/task-boards' })
  return server
}

describe('Tasks redesign contract', () => {
  let server: Awaited<ReturnType<typeof createServer>>

  beforeEach(async () => {
    state.tenantId = TENANT_ID
    state.userId = USER_ID
    state.authDenialMessage = null
    state.existingIds = new Set([TASK_A, TASK_B, TASK_C])
    state.statuses = new Map([
      [TASK_A, 'in_progress'],
      [TASK_B, 'in_progress'],
      [TASK_C, 'in_progress'],
    ])
    state.modes = new Map()
    state.requireBulkApproval = false
    state.throwBulkExecution = false
    state.thrownErrors = new Map()
    state.coreErrorDetails = new Map()
    state.coreErrorCodes = new Map()
    state.coreCalls = []
    state.readModelCalls = []
    state.taskForTenant = null
    state.readModelPage = {
      items: [readModelItem()],
      page_info: {
        page: 1,
        page_size: 50,
        total: 121,
        total_pages: 3,
        has_next_page: true,
        has_previous_page: false,
      },
      status_totals: {
        backlog: 20,
        todo: 31,
        in_progress: 40,
        review: 10,
        done: 15,
        cancelled: 5,
      },
    }
    server = await createServer()
  })

  afterEach(async () => {
    await server.close()
  })

  it('returns the shared read-model schema with truthful server totals and null missing relations', async () => {
    const response = await server.inject({ method: 'GET', url: '/api/tasks/read-model?page=1' })

    expect(response.statusCode).toBe(200)
    const body = TaskReadModelPageSchema.parse(response.json())
    expect(body.page_info).toMatchObject({ total: 121, total_pages: 3, has_next_page: true })
    expect(body.items[0]).toMatchObject({
      assignee: null,
      user: null,
      agent: null,
      project: null,
      board: null,
      initiative: null,
    })
  })

  it('serializes the auth middleware string error as HTTP 401', async () => {
    state.authDenialMessage = 'Unauthorized - No token provided'

    const response = await server.inject({ method: 'GET', url: `/api/tasks/${TASK_A}` })

    expect(response.statusCode).toBe(401)
    expect(response.json()).toEqual({ error: 'Unauthorized - No token provided' })
  })

  it('keeps the route-local unauthorized object envelope at HTTP 401', async () => {
    state.tenantId = null

    const response = await server.inject({ method: 'GET', url: `/api/tasks/${TASK_A}` })

    expect(response.statusCode).toBe(401)
    expect(response.json()).toEqual({
      error: {
        message: 'Unauthorized',
        code: 'TASK_UNAUTHORIZED',
        retryable: false,
      },
    })
  })

  it('keeps authenticated task detail reads at HTTP 200', async () => {
    state.taskForTenant = { id: TASK_A, title: 'Contract task' }

    const response = await server.inject({ method: 'GET', url: `/api/tasks/${TASK_A}` })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ id: TASK_A, title: 'Contract task' })
  })

  it('publishes per-status totals that are not bounded by the requested page', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/api/tasks/read-model?page=1&page_size=50',
    })

    expect(response.statusCode).toBe(200)
    const body = TaskReadModelPageSchema.parse(response.json())
    expect(body.status_totals).toEqual({
      backlog: 20,
      todo: 31,
      in_progress: 40,
      review: 10,
      done: 15,
      cancelled: 5,
    })
    // With no status expression in the query the per-status counts describe the same rows
    // page_info.total counts, so they must add up to it rather than to the page size.
    const summed = Object.values(body.status_totals!).reduce((sum, value) => sum + value, 0)
    expect(summed).toBe(body.page_info.total)
    expect(body.items).toHaveLength(1)
  })

  it('accepts a single-valued status exclusion and forwards it to the read model', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/api/tasks/read-model?status_not=cancelled',
    })

    expect(response.statusCode).toBe(200)
    expect(state.readModelCalls[0]).toMatchObject({ statusNot: 'cancelled', status: undefined })

    const combined = await server.inject({
      method: 'GET',
      url: '/api/tasks/read-model?status=todo&status_not=cancelled',
    })
    expect(combined.statusCode).toBe(200)
    expect(state.readModelCalls[1]).toMatchObject({ status: 'todo', statusNot: 'cancelled' })
  })

  it.each([
    ['status_not=archived', 'an unknown workflow status'],
    ['status_not=todo&status_not=done', 'a repeated exclusion the contract keeps single-valued'],
  ])('rejects %s (%s)', async (queryString) => {
    const response = await server.inject({
      method: 'GET',
      url: `/api/tasks/read-model?${queryString}`,
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: { code: 'TASK_READ_MODEL_INVALID_QUERY', retryable: false },
    })
    expect(state.readModelCalls).toHaveLength(0)
  })

  /**
   * The id filter exists so a surface can refresh one task it already has open through the same
   * published projection the list reads, instead of classifying a second copy of it locally. The
   * route's job is to normalise the parameter and hand the ids on; what it must never do is let
   * naming an id widen the tenant scope the ids are read in.
   */
  describe('the explicit task_ids filter', () => {
    it('forwards a comma-separated list as distinct ids, still scoped to the authenticated tenant', async () => {
      const response = await server.inject({
        method: 'GET',
        url: `/api/tasks/read-model?task_ids=${TASK_A},${TASK_B},${TASK_A}`,
      })

      expect(response.statusCode).toBe(200)
      expect(state.readModelCalls[0]).toMatchObject({
        taskIds: [TASK_A, TASK_B],
        tenantId: TENANT_ID,
      })
    })

    it('accepts a repeated parameter and a single id as the same shape', async () => {
      const repeated = await server.inject({
        method: 'GET',
        url: `/api/tasks/read-model?task_ids=${TASK_A}&task_ids=${TASK_B}`,
      })
      expect(repeated.statusCode).toBe(200)
      expect(state.readModelCalls[0]).toMatchObject({ taskIds: [TASK_A, TASK_B] })

      const single = await server.inject({
        method: 'GET',
        url: `/api/tasks/read-model?task_ids=${TASK_C}`,
      })
      expect(single.statusCode).toBe(200)
      expect(state.readModelCalls[1]).toMatchObject({ taskIds: [TASK_C] })
    })

    it('leaves the filter absent when nobody asked for it', async () => {
      const response = await server.inject({ method: 'GET', url: '/api/tasks/read-model' })

      expect(response.statusCode).toBe(200)
      expect(state.readModelCalls[0]).toMatchObject({ taskIds: undefined })
    })

    it.each([
      ['task_ids=not-a-uuid', 'an id that is not one'],
      ['task_ids=', 'a parameter that narrows to nothing'],
      [
        `task_ids=${Array.from({ length: 51 }, (_, index) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`).join(',')}`,
        'more ids than the contract caps',
      ],
    ])('rejects %s (%s) without reaching the read model', async (queryString) => {
      const response = await server.inject({
        method: 'GET',
        url: `/api/tasks/read-model?${queryString}`,
      })

      expect(response.statusCode).toBe(400)
      expect(response.json()).toMatchObject({
        error: { code: 'TASK_READ_MODEL_INVALID_QUERY', retryable: false },
      })
      expect(state.readModelCalls).toHaveLength(0)
    })
  })

  it('uses only authenticated tenant context and rejects a client tenant override', async () => {
    const response = await server.inject({
      method: 'GET',
      url: `/api/tasks/read-model?tenant_id=${OTHER_TENANT_ID}`,
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: { code: 'TASK_READ_MODEL_INVALID_QUERY', retryable: false },
    })
    expect(state.readModelCalls).toHaveLength(0)

    const accepted = await server.inject({ method: 'GET', url: '/api/tasks/read-model' })
    expect(accepted.statusCode).toBe(200)
    expect(state.readModelCalls[0]).toMatchObject({ tenantId: TENANT_ID })
  })

  it('passes a company scope to the tenant-authoritative paged read model', async () => {
    const response = await server.inject({
      method: 'GET',
      url: `/api/tasks/read-model?company_id=${BOARD_ID}&page=2&page_size=25`,
    })

    expect(response.statusCode).toBe(200)
    expect(state.readModelCalls[0]).toMatchObject({
      tenantId: TENANT_ID,
      companyId: BOARD_ID,
      page: 2,
      pageSize: 25,
    })
  })

  it.each([
    ['/bulk/status', { ids: [], status: 'done' }],
    ['/bulk/priority', { ids: [], priority: 'urgent' }],
    ['/bulk/assignment', { ids: [], assignee_user_profile_id: null }],
    ['/bulk/move', { ids: [], board_id: null }],
    ['/bulk/delete', { ids: [] }],
  ])('rejects an empty id list with the stable code on %s', async (path, payload) => {
    const response = await server.inject({ method: 'POST', url: `/api/tasks${path}`, payload })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: { code: 'TASK_BULK_EMPTY', retryable: false },
    })
  })

  it('runs a successful single status move through Core without a duplicate Task read', async () => {
    vi.mocked(taskService.getByIdForTenant).mockClear()
    const response = await server.inject({
      method: 'POST', url: '/api/tasks/bulk/status',
      payload: { ids: [TASK_A], status: 'review' },
    })
    expect(response.json().summary).toEqual({ requested: 1, succeeded: 1, failed: 0 })
    expect(state.coreCalls).toHaveLength(1)
    expect(taskService.getByIdForTenant).not.toHaveBeenCalled()
  })

  it('retains tenant-scoped not-found errors after a failed governed status move', async () => {
    state.existingIds.delete(TASK_A)
    state.modes.set(TASK_A, 'failed')
    vi.mocked(taskService.getByIdForTenant).mockClear()
    const response = await server.inject({
      method: 'POST', url: '/api/tasks/bulk/status',
      payload: { ids: [TASK_A], status: 'review' },
    })
    expect(response.json().results).toEqual([
      { id: TASK_A, ok: false, error: { code: 'TASK_NOT_FOUND', retryable: false } },
    ])
    expect(state.coreCalls).toHaveLength(1)
    expect(taskService.getByIdForTenant).toHaveBeenCalledWith(TASK_A, TENANT_ID)
  })

  it('deduplicates ids and returns truthful all-success status totals', async () => {
    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/status',
      payload: { ids: [TASK_A, TASK_A, TASK_B], status: 'done' },
    })

    expect(response.statusCode).toBe(200)
    const body = TaskBulkCommandResponseSchema.parse(response.json())
    expect(body.summary).toEqual({ requested: 2, succeeded: 2, failed: 0 })
    expect(body.results.map((item) => item.id)).toEqual([TASK_A, TASK_B])
    expect(state.coreCalls).toHaveLength(1)
    expect(
      (state.coreCalls[0].raw_intent as { payload: { task_ids: string[] } }).payload.task_ids
    ).toEqual([TASK_A, TASK_B])
  })

  it('does not split a proposal-required status bulk command into instant per-item writes', async () => {
    const ids = [
      '10000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000003',
      '10000000-0000-4000-8000-000000000004',
      '10000000-0000-4000-8000-000000000005',
      '10000000-0000-4000-8000-000000000006',
    ]
    state.existingIds = new Set(ids)
    state.statuses = new Map(ids.map((id) => [id, 'todo']))
    state.requireBulkApproval = true

    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/status',
      payload: { ids, status: 'done' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      results: ids.map((id) => ({
        id,
        ok: false,
        error: { code: 'TASK_BULK_APPROVAL_REQUIRED', retryable: false },
      })),
      summary: { requested: 6, succeeded: 0, failed: 6 },
    })
    expect(state.coreCalls).toHaveLength(1)
    expect([...state.statuses.values()]).toEqual(['todo', 'todo', 'todo', 'todo', 'todo', 'todo'])
  })

  it('fails a thrown status batch closed without per-item writes', async () => {
    const ids = [
      '20000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002',
      '20000000-0000-4000-8000-000000000003',
      '20000000-0000-4000-8000-000000000004',
      '20000000-0000-4000-8000-000000000005',
      '20000000-0000-4000-8000-000000000006',
    ]
    state.existingIds = new Set(ids)
    state.statuses = new Map(ids.map((id) => [id, 'todo']))
    state.throwBulkExecution = true

    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/status',
      payload: { ids, status: 'done' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      results: ids.map((id) => ({
        id,
        ok: false,
        error: { code: 'TASK_STATUS_FAILED', retryable: true },
      })),
      summary: { requested: 6, succeeded: 0, failed: 6 },
    })
    expect(state.coreCalls).toHaveLength(1)
    expect([...state.statuses.values()]).toEqual(['todo', 'todo', 'todo', 'todo', 'todo', 'todo'])
  })

  it('preserves only the typed artifact-readiness reason and safe formats from a CoreEngine wrapper', async () => {
    state.modes.set(TASK_A, 'failed')
    state.coreErrorDetails.set(
      TASK_A,
      new OperationError(
        'Required artifact outputs are not ready: pdf, pptx.',
        'TASK_ARTIFACT_NOT_READY',
        409,
        { missing_formats: 'PDF/PPTX', task_id: 'must-not-forward' }
      )
    )

    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/status',
      payload: { ids: [TASK_A], status: 'done' },
    })

    expect(response.statusCode).toBe(200)
    expect(TaskBulkCommandResponseSchema.parse(response.json())).toMatchObject({
      results: [
        {
          id: TASK_A,
          ok: false,
          error: {
            code: 'TASK_ARTIFACT_NOT_READY',
            retryable: false,
            params: { missing_formats: 'PDF/PPTX' },
          },
        },
      ],
      summary: { requested: 1, succeeded: 0, failed: 1 },
    })
    expect(JSON.stringify(response.json())).not.toContain('must-not-forward')
    expect(JSON.stringify(response.json())).not.toContain('Required artifact outputs are not ready')
    expect(state.statuses.get(TASK_A)).toBe('in_progress')
  })

  it('preserves artifact readiness from a direct OperationError catch but keeps unknown details generic', async () => {
    state.thrownErrors.set(
      TASK_A,
      new OperationError(
        'Required artifact outputs are not ready: pdf.',
        'TASK_ARTIFACT_NOT_READY',
        409,
        { missing_formats: 'PDF' }
      )
    )
    const direct = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/status',
      payload: { ids: [TASK_A], status: 'done' },
    })
    expect(direct.json()).toMatchObject({
      results: [
        {
          id: TASK_A,
          ok: false,
          error: {
            code: 'TASK_ARTIFACT_NOT_READY',
            retryable: false,
            params: { missing_formats: 'PDF' },
          },
        },
      ],
    })
    expect(state.statuses.get(TASK_A)).toBe('in_progress')

    state.thrownErrors.clear()
    state.modes.set(TASK_A, 'failed')
    state.coreErrorDetails.set(TASK_A, {
      code: 'UNRECOGNIZED_INTERNAL_ERROR',
      message: 'private details must not escape',
      params: { missing_formats: 'SECRET' },
    })
    const unknown = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/status',
      payload: { ids: [TASK_A], status: 'done' },
    })
    expect(unknown.json()).toMatchObject({
      results: [
        {
          id: TASK_A,
          ok: false,
          error: { code: 'TASK_STATUS_FAILED', retryable: false },
        },
      ],
    })
    expect(JSON.stringify(unknown.json())).not.toContain('private details')
    expect(JSON.stringify(unknown.json())).not.toContain('SECRET')
    expect(unknown.json().results[0].error).not.toHaveProperty('params')
    expect(state.statuses.get(TASK_A)).toBe('in_progress')
  })

  it('normalizes both direct typed CoreEngine detail shapes without leaking readiness formats on denial', async () => {
    state.modes.set(TASK_A, 'failed')
    state.coreErrorCodes.set(TASK_A, 'TASK_ARTIFACT_NOT_READY')
    state.coreErrorDetails.set(
      TASK_A,
      new OperationError(
        'Required artifact outputs are not ready: png.',
        'TASK_ARTIFACT_NOT_READY',
        409,
        { missing_formats: 'PNG' }
      )
    )

    const nested = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/status',
      payload: { ids: [TASK_A], status: 'done' },
    })
    expect(nested.json().results[0].error).toMatchObject({
      code: 'TASK_ARTIFACT_NOT_READY',
      retryable: false,
      params: { missing_formats: 'PNG' },
    })

    state.coreErrorDetails.set(TASK_A, { missing_formats: 'PDF' })
    const rawParams = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/status',
      payload: { ids: [TASK_A], status: 'done' },
    })
    expect(rawParams.json().results[0].error).toMatchObject({
      code: 'TASK_ARTIFACT_NOT_READY',
      retryable: false,
      params: { missing_formats: 'PDF' },
    })

    state.coreErrorDetails.set(
      TASK_A,
      new OperationError(
        'Forbidden readiness failure must not disclose formats.',
        'TASK_ARTIFACT_NOT_READY',
        403,
        { missing_formats: 'PPTX' }
      )
    )
    const denied = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/status',
      payload: { ids: [TASK_A], status: 'done' },
    })
    expect(denied.json().results[0].error).toMatchObject({
      code: 'TASK_STATUS_FAILED',
      retryable: false,
    })
    expect(denied.json().results[0].error).not.toHaveProperty('params')
    expect(JSON.stringify(denied.json())).not.toContain('PPTX')
  })

  it('keeps contradictory readiness details private on thrown single and multi-ID denials', async () => {
    const forbiddenReadiness = () =>
      new OperationError(
        'Forbidden readiness failure must not disclose formats.',
        'TASK_ARTIFACT_NOT_READY',
        403,
        { missing_formats: 'PDF/PPTX' }
      )

    state.thrownErrors.set(TASK_A, forbiddenReadiness())
    const multi = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/status',
      payload: { ids: [TASK_A, TASK_B], status: 'done' },
    })
    expect(multi.json().results.map((result: { error: unknown }) => result.error)).toEqual([
      { code: 'TASK_STATUS_FAILED', retryable: true },
      { code: 'TASK_STATUS_FAILED', retryable: true },
    ])
    expect(JSON.stringify(multi.json())).not.toContain('PDF')
    expect(JSON.stringify(multi.json())).not.toContain('PPTX')

    state.thrownErrors.clear()
    state.thrownErrors.set(TASK_A, forbiddenReadiness())
    const single = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/status',
      payload: { ids: [TASK_A], status: 'done' },
    })
    expect(single.json().results[0].error).toEqual({
      code: 'TASK_STATUS_FORBIDDEN',
      retryable: false,
    })
    expect(JSON.stringify(single.json())).not.toContain('PDF')
    expect(JSON.stringify(single.json())).not.toContain('PPTX')
    expect(state.statuses.get(TASK_A)).toBe('in_progress')
  })

  it('executes assignment as one request with per-item all-success outcomes', async () => {
    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/assignment',
      payload: { ids: [TASK_A, TASK_B], assigned_agent_id: USER_ID },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().summary).toEqual({ requested: 2, succeeded: 2, failed: 0 })
    expect(state.coreCalls).toHaveLength(2)
  })

  /*
   * The shape the client actually sends, asserted where the write is decided.
   *
   * Assignment is exclusive, so the client names both sides on every pick: the AI employee it
   * chose, and `null` for the person side it is taking the task off. A summary of `succeeded: 2`
   * says nothing about which id was written -- the route answers `ok` for a `tasks.update` that
   * changed nothing -- so the assertion is on the payload handed to `coreEngine`, the last place
   * the chosen id still exists before the engine sees it.
   */
  it('carries the chosen AI employee into the engine payload when both sides are sent', async () => {
    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/assignment',
      payload: {
        ids: [TASK_A, TASK_B],
        assignee_user_profile_id: null,
        assigned_agent_id: AGENT_ID,
      },
    })

    expect(response.statusCode).toBe(200)
    expect(
      state.coreCalls.map(
        (call) => (call.raw_intent as { payload: Record<string, unknown> }).payload
      )
    ).toEqual([
      { task_id: TASK_A, assignee_user_profile_id: null, assigned_agent_id: AGENT_ID },
      { task_id: TASK_B, assignee_user_profile_id: null, assigned_agent_id: AGENT_ID },
    ])
  })

  /* The same shape on the person side: the chosen person survives and the AI employee is cleared. */
  it('carries the chosen person into the engine payload when both sides are sent', async () => {
    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/assignment',
      payload: { ids: [TASK_A], assignee_user_profile_id: USER_ID, assigned_agent_id: null },
    })

    expect(response.statusCode).toBe(200)
    expect(
      state.coreCalls.map(
        (call) => (call.raw_intent as { payload: Record<string, unknown> }).payload
      )
    ).toEqual([{ task_id: TASK_A, assignee_user_profile_id: USER_ID, assigned_agent_id: null }])
  })

  /* Explicit unassignment stays explicit unassignment: both sides null, both sides cleared. */
  it('clears both sides when both are explicitly null', async () => {
    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/assignment',
      payload: { ids: [TASK_A], assignee_user_profile_id: null, assigned_agent_id: null },
    })

    expect(response.statusCode).toBe(200)
    expect(
      state.coreCalls.map(
        (call) => (call.raw_intent as { payload: Record<string, unknown> }).payload
      )
    ).toEqual([{ task_id: TASK_A, assignee_user_profile_id: null, assigned_agent_id: null }])
  })

  it('sets priority through one bulk request with a truthful outcome per task', async () => {
    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/priority',
      payload: { ids: [TASK_A, TASK_B], priority: 'urgent' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      results: [
        { id: TASK_A, ok: true },
        { id: TASK_B, ok: true },
      ],
      summary: { requested: 2, succeeded: 2, failed: 0 },
    })
    expect(state.coreCalls).toHaveLength(2)
    expect(
      state.coreCalls.map(
        (call) => (call.raw_intent as { payload: Record<string, unknown> }).payload
      )
    ).toEqual([
      { task_id: TASK_A, priority: 'urgent' },
      { task_id: TASK_B, priority: 'urgent' },
    ])
  })

  it('reports a denied bulk priority item with the canonical task-update error key', async () => {
    state.modes.set(TASK_B, 'denied')

    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/priority',
      payload: { ids: [TASK_A, TASK_B], priority: 'high' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      results: [
        { id: TASK_A, ok: true },
        {
          id: TASK_B,
          ok: false,
          error: { code: 'TASK_UPDATE_FORBIDDEN', retryable: false },
        },
      ],
      summary: { requested: 2, succeeded: 1, failed: 1 },
    })
  })

  it('maps a forbidden priority OperationError to the canonical task-update error key', async () => {
    state.thrownErrors.set(
      TASK_A,
      new OperationError('Denied by task policy', 'POLICY_VIOLATION', 403)
    )

    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/priority',
      payload: { ids: [TASK_A], priority: 'high' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      results: [
        {
          id: TASK_A,
          ok: false,
          error: { code: 'TASK_UPDATE_FORBIDDEN', retryable: false },
        },
      ],
      summary: { requested: 1, succeeded: 0, failed: 1 },
    })
  })

  it('maps an unknown priority exception to the canonical task-update failure key', async () => {
    state.thrownErrors.set(TASK_A, new Error('Unexpected CoreEngine failure'))

    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/priority',
      payload: { ids: [TASK_A], priority: 'urgent' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      results: [
        {
          id: TASK_A,
          ok: false,
          error: { code: 'TASK_UPDATE_FAILED', retryable: true },
        },
      ],
      summary: { requested: 1, succeeded: 0, failed: 1 },
    })
  })

  it.each([
    ['sets', '2026-09-01T00:00:00.000Z'],
    ['clears', null],
  ])('%s the drawer due date through the canonical task update intent', async (_, dueDate) => {
    state.taskForTenant = { id: TASK_A, due_date: dueDate }

    const response = await server.inject({
      method: 'PATCH',
      url: `/api/tasks/${TASK_A}`,
      payload: { due_date: dueDate },
    })

    expect(response.statusCode).toBe(200)
    expect(
      (state.coreCalls[0].raw_intent as { payload: Record<string, unknown> }).payload
    ).toMatchObject({ task_id: TASK_A, due_date: dueDate })
  })

  it('represents an unauthorized move subset as a stable partial outcome', async () => {
    state.modes.set(TASK_B, 'denied')
    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/move',
      payload: { ids: [TASK_A, TASK_B], board_id: BOARD_ID, status: 'review' },
    })

    expect(response.statusCode).toBe(200)
    const body = TaskBulkCommandResponseSchema.parse(response.json())
    expect(body.summary).toEqual({
      requested: 2,
      succeeded: 1,
      failed: 1,
      error: { code: 'TASK_BULK_PARTIAL_FAILURE', retryable: false },
    })
    expect(body.results[1]).toEqual({
      id: TASK_B,
      ok: false,
      error: { code: 'TASK_MOVE_FORBIDDEN', retryable: false },
    })
  })

  it('returns HTTP 200 and per-item forbidden errors when every delete fails', async () => {
    state.modes.set(TASK_A, 'denied')
    state.modes.set(TASK_B, 'denied')
    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/delete',
      payload: { ids: [TASK_A, TASK_B] },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      results: [
        { id: TASK_A, ok: false, error: { code: 'TASK_DELETE_FORBIDDEN', retryable: false } },
        { id: TASK_B, ok: false, error: { code: 'TASK_DELETE_FORBIDDEN', retryable: false } },
      ],
      summary: { requested: 2, succeeded: 0, failed: 2 },
    })
  })

  it('does not expose cross-tenant or absent task ids through bulk outcomes', async () => {
    state.existingIds.delete(TASK_C)
    const response = await server.inject({
      method: 'POST',
      url: '/api/tasks/bulk/status',
      payload: { ids: [TASK_A, TASK_C], status: 'review' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      results: [
        { id: TASK_A, ok: true },
        { id: TASK_C, ok: false, error: { code: 'TASK_NOT_FOUND', retryable: false } },
      ],
      summary: {
        requested: 2,
        succeeded: 1,
        failed: 1,
        error: { code: 'TASK_BULK_PARTIAL_FAILURE' },
      },
    })
    expect(state.coreCalls).toHaveLength(1)
  })

  it('computes progress and canonical label keys on the backend', () => {
    expect(
      deriveTaskPresentation({
        status: 'in_progress',
        priority: 'urgent',
        controlState: 'paused',
        dueDate: '2026-08-08T12:00:00.000Z',
        completedSubtasks: 3,
        totalSubtasks: 4,
        now: new Date('2026-08-09T12:00:00.000Z'),
      })
    ).toEqual({
      progress: {
        completed: 3,
        total: 4,
        percent: 75,
        label_key: 'tasks.progress.completed',
        label_params: { completed: 3, total: 4, percent: 75 },
      },
      label_keys: ['tasks.labels.urgent', 'tasks.labels.paused', 'tasks.labels.overdue'],
    })
  })

  it('qualifies the read query and every relation join by authenticated tenant', () => {
    const coreRoot = process.cwd().endsWith('/apps/core')
      ? process.cwd()
      : join(process.cwd(), 'apps/core')
    const source = readFileSync(join(coreRoot, 'src/services/TaskReadModelService.ts'), 'utf8')
    expect(source).toContain('task.tenant_id = ${input.tenantId}')
    expect(source).toContain('task_user.tenant_id = task.tenant_id')
    expect(source).toContain('task_agent.tenant_id = task.tenant_id')
    expect(source).toContain('project.tenant_id = task.tenant_id')
    expect(source).toContain('company.tenant_id = task.tenant_id')
    expect(source).toContain('board.tenant_id = task.tenant_id')
    expect(source).toContain('initiative.tenant_id = task.tenant_id')
  })
})

/**
 * The read model is mocked for the route contract above, so this block loads the real service and
 * compiles its queries against a recording driver. No database is involved: the property under
 * test is about the SQL the service builds, which is exactly where a per-status total can silently
 * stop describing the same rows as page_info.total.
 */
describe('Task read-model filter scope', () => {
  async function loadService() {
    return vi.importActual<typeof import('../../services/TaskReadModelService')>(
      '../../services/TaskReadModelService'
    )
  }

  /** The totals select groups; of the remaining statements, the page joins the display rows. */
  function queryKind(statement: string): 'totals' | 'count' | 'page' {
    if (statement.includes('group by')) return 'totals'
    return statement.includes('left join') ? 'page' : 'count'
  }

  function recordingDb(rowsFor: (sql: string) => unknown[]) {
    const recorded: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async (compiled: CompiledQuery) => {
          recorded.push({ sql: compiled.sql, parameters: compiled.parameters })
          return { rows: rowsFor(compiled.sql) }
        },
        // eslint-disable-next-line require-yield
        streamQuery: async function* () {
          throw new Error('streaming is not used by the task read model')
        },
      }) as never

    const db = new Kysely<Record<string, never>>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    return { db, recorded }
  }

  const baseInput = {
    tenantId: TENANT_ID,
    page: 1,
    pageSize: 25,
    search: 'launch',
    priority: 'high' as const,
    boardId: BOARD_ID,
    sort: 'created_at' as const,
    direction: 'desc' as const,
  }

  /** The where clause alone, so grouping and projection differences cannot mask a scope drift. */
  function whereOf(statement: string): string {
    const scope = [...statement.matchAll(/\bwhere\s+task\.tenant_id\s*=/giu)].at(-1)
    const start = scope?.index ?? -1
    expect(start).toBeGreaterThan(-1)
    const rest = statement.slice(start)
    const end = rest.indexOf('group by')
    return (end === -1 ? rest : rest.slice(0, end)).replace(/\s+/gu, ' ').trim()
  }

  it('measures per-status totals over the page scope minus every status expression', async () => {
    const { TaskReadModelService } = await loadService()
    const { db, recorded } = recordingDb((statement) => {
      if (queryKind(statement) === 'totals') {
        return [
          { status: 'todo', status_group: 'todo', total: '7', group_total: '7' },
          { status: 'in_progress', status_group: 'waiting', total: '3', group_total: '0' },
        ]
      }
      return queryKind(statement) === 'count' ? [{ structural_scope_total: '7', unassigned_count: '0' }] : []
    })

    const page = await new TaskReadModelService(db as never).list({
      ...baseInput,
      status: 'todo',
      statusNot: 'cancelled',
    })

    const totalsQuery = recorded.find((entry) => queryKind(entry.sql) === 'totals')!
    const countQuery = recorded.find((entry) => queryKind(entry.sql) === 'count')!

    // Per-status totals describe the literal-query scope without a status predicate.
    expect(whereOf(totalsQuery.sql)).not.toContain('task.status')
    expect(whereOf(totalsQuery.sql)).toContain('task.title ilike')
    // The aggregate applies the status expressions only to group counts. The structural count
    // includes status expressions and stays independent of the literal search.
    expect(totalsQuery.sql).toMatch(/count\(\*\) filter \(where task\.status = \$\d+ and task\.status <> \$\d+\)/u)
    expect(whereOf(countQuery.sql)).not.toContain('task.title ilike')
    expect(whereOf(countQuery.sql)).toContain('task.status =')
    expect(whereOf(countQuery.sql)).toContain('task.status <>')
    expect(countQuery.parameters).toEqual([TENANT_ID, 'high', BOARD_ID, 'todo', 'cancelled'])
    expect(totalsQuery.parameters).toEqual([
      'todo', 'cancelled', TENANT_ID, 'high', BOARD_ID, '%launch%', '%launch%',
    ])
    expect(page.page_info.total).toBe(7)
    expect(page.group_totals).toMatchObject({ todo: 7, waiting: 0 })

    // Statuses the scope contains no rows for are published as a real zero, not omitted.
    expect(page.status_totals).toEqual({
      backlog: 0,
      todo: 7,
      in_progress: 3,
      review: 0,
      done: 0,
      cancelled: 0,
    })
  })

  it('keeps structural and literal-query scopes explicit when no status expression is present', async () => {
    const { TaskReadModelService } = await loadService()
    const { db, recorded } = recordingDb((statement) => {
      if (queryKind(statement) === 'totals') {
        return [
          { status: 'todo', status_group: 'todo', total: '7', group_total: '7' },
          { status: 'done', status_group: 'complete', total: '4', group_total: '4' },
        ]
      }
      return queryKind(statement) === 'count' ? [{ structural_scope_total: '11', unassigned_count: '0' }] : []
    })

    const page = await new TaskReadModelService(db as never).list(baseInput)

    const totalsQuery = recorded.find((entry) => queryKind(entry.sql) === 'totals')!
    const countQuery = recorded.find((entry) => queryKind(entry.sql) === 'count')!

    expect(totalsQuery.sql).toContain('count(*) filter (where true)')
    expect(whereOf(countQuery.sql)).not.toContain('task.title ilike')
    expect(whereOf(countQuery.sql)).not.toContain('task.status')
    expect(whereOf(totalsQuery.sql)).toContain('task.title ilike')
    expect(whereOf(totalsQuery.sql)).not.toContain('task.status')
    expect(countQuery.parameters).toEqual([TENANT_ID, 'high', BOARD_ID])
    expect(totalsQuery.parameters).toEqual([TENANT_ID, 'high', BOARD_ID, '%launch%', '%launch%'])

    // Same rows, same filters: the counts must reconcile.
    const summed = Object.values(page.status_totals!).reduce((sum, value) => sum + value, 0)
    expect(summed).toBe(page.page_info.total)
  })

  it('restricts an id filter to the tenant rather than replacing the tenant scope', async () => {
    const { TaskReadModelService } = await loadService()
    const { db, recorded } = recordingDb((statement) =>
      queryKind(statement) === 'count' ? [{ total: '2' }] : []
    )

    await new TaskReadModelService(db as never).list({
      tenantId: TENANT_ID,
      page: 1,
      pageSize: 25,
      taskIds: [TASK_A, TASK_B],
      sort: 'created_at',
      direction: 'desc',
    })

    const pageQuery = recorded.find((entry) => queryKind(entry.sql) === 'page')!
    const countQuery = recorded.find((entry) => queryKind(entry.sql) === 'count')!

    // The ids narrow the scope and the tenant predicate stays first.
    expect(pageQuery.sql).toContain('task.tenant_id =')
    expect(pageQuery.sql).toContain('task.id in (')
    expect(pageQuery.sql).toContain('task.deleted_at is null')
    expect(whereOf(countQuery.sql)).toContain('task.tenant_id =')
    expect(whereOf(countQuery.sql)).toContain('task.id in (')
    expect(pageQuery.parameters.slice(0, 3)).toEqual([TENANT_ID, TASK_A, TASK_B])
    expect(countQuery.parameters.slice(0, 3)).toEqual([TENANT_ID, TASK_A, TASK_B])
  })

  it('intersects an id filter with the other structural filters rather than overriding them', async () => {
    const { TaskReadModelService } = await loadService()
    const { db, recorded } = recordingDb((statement) =>
      queryKind(statement) === 'count' ? [{ total: '0' }] : []
    )

    await new TaskReadModelService(db as never).list({
      ...baseInput,
      taskIds: [TASK_A],
    })

    const countQuery = recorded.find((entry) => queryKind(entry.sql) === 'count')!
    const where = whereOf(countQuery.sql)
    expect(where).toContain('task.id in (')
    expect(where).toContain('task.board_id =')
    expect(countQuery.parameters).toEqual([TENANT_ID, 'high', TASK_A, BOARD_ID])
  })

  it('uses two indexed arms for direct and company-project tasks, then deduplicates the scope', async () => {
    const { TaskReadModelService } = await loadService()
    const { db, recorded } = recordingDb((statement) =>
      queryKind(statement) === 'count' ? [{ total: '2', structural_scope_total: '2' }] : []
    )

    await new TaskReadModelService(db as never).list({
      tenantId: TENANT_ID,
      companyId: BOARD_ID,
      page: 1,
      pageSize: 25,
      sort: 'created_at',
      direction: 'desc',
    })

    const pageQuery = recorded.find((entry) => queryKind(entry.sql) === 'page')!
    expect(pageQuery.sql).toContain('select direct_task.id')
    expect(pageQuery.sql).toContain('direct_task.company_id =')
    expect(pageQuery.sql).toMatch(/union\s+select project_task\.id/u)
    expect(pageQuery.sql).toContain('project_task.project_id = company_project.id')
    expect(pageQuery.sql).toContain('project_task.tenant_id = company_project.tenant_id')
    expect(pageQuery.sql).toContain('company_project.company_id =')
    expect(pageQuery.parameters.slice(0, 5)).toEqual([
      TENANT_ID,
      BOARD_ID,
      TENANT_ID,
      BOARD_ID,
      TENANT_ID,
    ])
  })

  it('zero-fills unknown and absent status values without inventing columns', async () => {
    const { buildTaskStatusTotals } = await loadService()

    expect(buildTaskStatusTotals([])).toEqual({
      backlog: 0,
      todo: 0,
      in_progress: 0,
      review: 0,
      done: 0,
      cancelled: 0,
    })
    expect(
      buildTaskStatusTotals([
        { status: 'todo', total: '2' },
        { status: 'legacy_status', total: '9' },
      ])
    ).toMatchObject({ todo: 2 })
    expect(Object.keys(buildTaskStatusTotals([{ status: 'legacy_status', total: 9 }]))).toEqual([
      'backlog',
      'todo',
      'in_progress',
      'review',
      'done',
      'cancelled',
    ])
  })
})

describe('Task board canonical error contract', () => {
  it('returns the canonical envelope for route validation failures', async () => {
    state.tenantId = TENANT_ID
    state.userId = USER_ID
    const server = await createBoardServer()
    try {
      const response = await server.inject({ method: 'GET', url: '/api/task-boards/not-a-uuid' })
      expect(response.statusCode).toBe(400)
      expect(response.json()).toMatchObject({
        error: {
          code: 'TASK_BOARD_INVALID_REQUEST',
          message: 'Invalid task board request',
          retryable: false,
        },
      })
    } finally {
      await server.close()
    }
  })
})
