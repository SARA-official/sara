import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CoreEngineCommand,
  CoreEngineRequestContext,
  CoreEngineResult,
} from '../../coreengine'
import { boardRoutesWithDependencies, type BoardRouteDependencies } from '../../routes/boards'
import {
  taskBoardRoutesWithDependencies,
  type TaskBoardRouteDependencies,
} from '../../routes/taskBoards'
import { OperationError } from '../../utils/errors'

vi.mock('../../config/database', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/database')>(),
  getDatabase: vi.fn(() => ({})),
}))
vi.mock('../../coreengine', () => ({
  coreEngine: { execute: vi.fn() },
}))
vi.mock('../../middleware/auth', () => ({
  requireAuth: vi.fn(),
}))
vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({ traceId: 'board-route-test' })),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const foreignTenantId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const boardId = '44444444-4444-4444-8444-444444444444'
const foreignBoardId = '55555555-5555-4555-8555-555555555555'
const initiativeId = '66666666-6666-4666-8666-666666666666'
const goalId = '77777777-7777-4777-8777-777777777777'
const objectRefId = '88888888-8888-4888-8888-888888888888'
const scopeId = '99999999-9999-4999-8999-999999999999'
const createdAt = '2026-07-13T10:00:00.000Z'
const updatedAt = '2026-07-13T11:00:00.000Z'
const taskEntityTypeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab'
const defaultViewId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac'
const customEntityTypeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaad'

type TestRole = 'admin' | 'user' | 'viewer'

const legacyBoard = {
  id: boardId,
  tenant_id: tenantId,
  name: 'Delivery Board',
  description: 'Compatibility fixture',
  owner_type: 'initiative' as const,
  initiative_id: initiativeId,
  initiative_name: 'Delivery Initiative',
  goal_id: null,
  goal_title: null,
  hat_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  task_count: 3,
  archived_at: null,
  created_at: createdAt,
  updated_at: updatedAt,
}

const canonicalBoard = {
  ...legacyBoard,
  primary_entity_type_id: taskEntityTypeId,
  type_rule: 'auto',
  default_view_id: defaultViewId,
  version: '9',
  object_count: 3,
  capabilities: {
    entity_schema_read: true,
    object_query: true,
    object_count: true,
    saved_views: true,
  },
}

const contentSource = {
  kind: 'filter' as const,
  includes_all_of_type: false,
  manual_only_count: '0',
}

const serviceScope = {
  id: scopeId,
  tenantId,
  boardId,
  scopeType: 'initiative' as const,
  mode: 'include' as const,
  scopeObjectRefId: objectRefId,
  scopeObjectId: initiativeId,
  filter: null,
  filterError: null,
  includeDescendants: false,
  isDefaultCreationContext: true,
  sortOrder: 0,
  createdAt,
  updatedAt,
}

const serializedScope = {
  id: scopeId,
  tenant_id: tenantId,
  board_id: boardId,
  scope_type: 'initiative',
  mode: 'include',
  scope_object_ref_id: objectRefId,
  scope_object_id: initiativeId,
  filter: null,
  filter_error: null,
  include_descendants: false,
  is_default_creation_context: true,
  sort_order: 0,
  created_at: createdAt,
  updated_at: updatedAt,
}

const ownerOptions = {
  initiatives: [
    {
      id: initiativeId,
      name: 'Delivery Initiative',
      hat_id: legacyBoard.hat_id,
      status: 'active',
    },
  ],
  goals: [
    {
      id: goalId,
      title: 'Ship Board core',
      initiative_id: initiativeId,
      initiative_name: 'Delivery Initiative',
      hat_id: legacyBoard.hat_id,
      status: 'active',
    },
  ],
}

function coreSuccess(type: string, board = legacyBoard): CoreEngineResult {
  return {
    status: 'success',
    action_log_id: boardId,
    result_json: null,
    error_json: null,
    assistant_text: 'Board mutation executed.',
    gate: 'instant',
    data: [{ type, board }],
    anchors: { last_entity_refs: [{ entity_type: 'board', entity_id: boardId }] },
    schema_version: 'test',
    schema_hash: 'a'.repeat(64),
    execution: { status: 'executed', mutation_count: 1 },
    system_actions: [],
    links: [{ type: 'board', id: boardId, url: `/boards/${boardId}` }],
    errors: [],
    trace_id: 'board-route-test',
  }
}

function coreFailure(error: Error): CoreEngineResult {
  return {
    ...coreSuccess('boards.error'),
    status: 'failed',
    data: [],
    execution: { status: 'error', mutation_count: 0 },
    errors: [
      {
        code: error instanceof OperationError ? error.code : 'EXECUTION_ERROR',
        message: error.message,
        details: error,
      },
    ],
  }
}

function testHeaders(role: TestRole = 'user') {
  return {
    'x-test-user-id': userId,
    'x-test-role': role,
  }
}

async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const requestUserId = request.headers['x-test-user-id']
  if (typeof requestUserId !== 'string') {
    reply.status(401).send({
      error: { message: 'Unauthorized', code: 'UNAUTHORIZED' },
    })
    return
  }

  const headerRole = request.headers['x-test-role']
  const role: TestRole = headerRole === 'admin' || headerRole === 'viewer' ? headerRole : 'user'
  request.tenantId = tenantId
  request.tenantRole = role
  request.user = {
    id: requestUserId,
    email: 'board-route-test@example.invalid',
    tenant_id: tenantId,
    tenant_role: role,
    role,
  }

  // Match requireAuth's server-authoritative tenant normalization. Canonical
  // route schemas must accept this injected field but never forward it.
  const query = request.query as Record<string, unknown> | undefined
  if (query && typeof query === 'object') query.tenant_id = tenantId
  const body = request.body as Record<string, unknown> | undefined
  if (body && typeof body === 'object') body.tenant_id = tenantId
}

function createFixture() {
  let nextFailure: CoreEngineResult | null = null
  let executingCoreEngine = false

  const canonicalList = vi.fn(async () => [canonicalBoard])
  const canonicalGet = vi.fn(async (id: string, selectedTenantId: string) =>
    id === boardId && selectedTenantId === tenantId ? canonicalBoard : null
  )
  const listScopes = vi.fn(async (id: string, selectedTenantId: string) =>
    id === boardId && selectedTenantId === tenantId ? [serviceScope] : []
  )
  const canonicalOwnerOptions = vi.fn(async () => ownerOptions)

  const legacyList = vi.fn(async () => [legacyBoard])
  const legacyGet = vi.fn(async (id: string, selectedTenantId: string) =>
    id === boardId && selectedTenantId === tenantId ? legacyBoard : null
  )
  const legacyOwnerOptions = vi.fn(async () => ownerOptions)

  const sharedMutations = {
    create: vi.fn(async (_payload?: Record<string, unknown>) => {
      expect(executingCoreEngine).toBe(true)
      return legacyBoard
    }),
    update: vi.fn(async (_payload?: Record<string, unknown>) => {
      expect(executingCoreEngine).toBe(true)
      return legacyBoard
    }),
    replaceScopes: vi.fn(async (_payload?: Record<string, unknown>) => {
      expect(executingCoreEngine).toBe(true)
      return legacyBoard
    }),
    archive: vi.fn(async (_payload?: Record<string, unknown>) => {
      expect(executingCoreEngine).toBe(true)
      return legacyBoard
    }),
  }

  const execute = vi.fn(
    async (
      command: CoreEngineCommand,
      _requestContext?: CoreEngineRequestContext
    ): Promise<CoreEngineResult> => {
      if (nextFailure) {
        const failure = nextFailure
        nextFailure = null
        return failure
      }

      const rawIntent = command.raw_intent as {
        intent?: string
        payload?: Record<string, unknown>
      }
      executingCoreEngine = true
      try {
        switch (rawIntent.intent) {
          case 'boards.create':
            await sharedMutations.create(rawIntent.payload)
            return coreSuccess('boards.create.result')
          case 'boards.update':
            await sharedMutations.update(rawIntent.payload)
            return coreSuccess('boards.update.result')
          case 'boards.scopes.replace':
            await sharedMutations.replaceScopes(rawIntent.payload)
            return coreSuccess('boards.scopes.replace.result')
          case 'boards.archive':
            await sharedMutations.archive(rawIntent.payload)
            return coreSuccess('boards.archive.result')
          default:
            return coreFailure(
              new OperationError('Unsupported Board mutation', 'VALIDATION_ERROR', 400)
            )
        }
      } finally {
        executingCoreEngine = false
      }
    }
  )

  return {
    canonicalService: {
      list: canonicalList,
      get: canonicalGet,
      listScopes,
      getOwnerOptions: canonicalOwnerOptions,
      readContentSource: vi.fn(async () => contentSource),
    } as unknown as BoardRouteDependencies['boardService'],
    legacyService: {
      list: legacyList,
      getByIdForTenant: legacyGet,
      getOwnerOptions: legacyOwnerOptions,
    } as unknown as TaskBoardRouteDependencies['boardService'],
    coreEngine: { execute } as BoardRouteDependencies['coreEngine'] &
      TaskBoardRouteDependencies['coreEngine'],
    calls: {
      canonicalList,
      canonicalGet,
      listScopes,
      canonicalOwnerOptions,
      legacyList,
      legacyGet,
      legacyOwnerOptions,
      execute,
      ...sharedMutations,
    },
    failNext(error: Error) {
      nextFailure = coreFailure(error)
    },
    returnNext(result: CoreEngineResult) {
      nextFailure = result
    },
  }
}

async function buildApp(state = createFixture()) {
  const app = Fastify()
  await app.register(
    boardRoutesWithDependencies({
      boardService: state.canonicalService,
      coreEngine: state.coreEngine,
      authenticate,
    }),
    { prefix: '/api/boards' }
  )
  await app.register(
    taskBoardRoutesWithDependencies({
      boardService: state.legacyService,
      coreEngine: state.coreEngine,
      authenticate,
    }),
    { prefix: '/api/task-boards' }
  )
  return { app, state }
}

describe('BRD1 canonical and legacy Board route compatibility', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('retains the legacy response shape while canonical and legacy routes expose one Board ID', async () => {
    const { app, state } = await buildApp()
    const [canonical, legacy, canonicalList, legacyList] = await Promise.all([
      app.inject({
        method: 'GET',
        url: `/api/boards/${boardId}`,
        headers: testHeaders(),
      }),
      app.inject({
        method: 'GET',
        url: `/api/task-boards/${boardId}`,
        headers: testHeaders(),
      }),
      app.inject({
        method: 'GET',
        url: '/api/boards?include_archived=true',
        headers: testHeaders(),
      }),
      app.inject({
        method: 'GET',
        url: '/api/task-boards?include_archived=true',
        headers: testHeaders(),
      }),
    ])

    expect(canonical.statusCode).toBe(200)
    expect(canonical.json()).toEqual({
      ...canonicalBoard,
      scopes: [serializedScope],
      content_source: contentSource,
    })
    expect(legacy.statusCode).toBe(200)
    expect(legacy.json()).toStrictEqual(legacyBoard)
    expect(Object.keys(legacy.json())).toStrictEqual(Object.keys(legacyBoard))
    expect(canonicalList.json()[0].id).toBe(legacyList.json()[0].id)
    expect(canonicalList.json()[0].id).toBe(boardId)
    expect(state.calls.canonicalGet).toHaveBeenCalledWith(boardId, tenantId, {
      includeArchived: true,
      canonical: true,
    })
    expect(state.calls.canonicalList).toHaveBeenCalledWith(tenantId, {
      includeArchived: true,
      canonical: true,
    })
    expect(state.calls.legacyList).toHaveBeenCalledWith(tenantId, {
      includeArchived: true,
    })
    await app.close()
  })

  it('keeps owner-options compatibility on both route families', async () => {
    const { app } = await buildApp()
    const [canonical, legacy] = await Promise.all([
      app.inject({ method: 'GET', url: '/api/boards/owner-options', headers: testHeaders() }),
      app.inject({
        method: 'GET',
        url: '/api/task-boards/owner-options',
        headers: testHeaders(),
      }),
    ])

    expect(canonical.statusCode).toBe(200)
    expect(legacy.statusCode).toBe(200)
    expect(canonical.json()).toStrictEqual(ownerOptions)
    expect(legacy.json()).toStrictEqual(ownerOptions)
    await app.close()
  })

  it('returns the unchanged unauthenticated envelopes without entering services or CoreEngine', async () => {
    const { app, state } = await buildApp()
    const responses = await Promise.all([
      app.inject({ method: 'GET', url: '/api/boards' }),
      app.inject({ method: 'GET', url: '/api/task-boards' }),
      app.inject({ method: 'POST', url: '/api/boards', payload: { name: 'Denied' } }),
      app.inject({ method: 'POST', url: '/api/task-boards', payload: { name: 'Denied' } }),
    ])

    for (const response of responses) {
      expect(response.statusCode).toBe(401)
      expect(response.json()).toStrictEqual({
        error: { message: 'Unauthorized', code: 'UNAUTHORIZED' },
      })
    }
    expect(state.calls.canonicalList).not.toHaveBeenCalled()
    expect(state.calls.legacyList).not.toHaveBeenCalled()
    expect(state.calls.execute).not.toHaveBeenCalled()
    await app.close()
  })

  it.each<TestRole>(['admin', 'user', 'viewer'])(
    'preserves requireAuth-only read and mutation behavior for the %s role',
    async (role) => {
      const { app } = await buildApp()
      const headers = testHeaders(role)
      const responses = [
        await app.inject({ method: 'GET', url: '/api/boards', headers }),
        await app.inject({ method: 'GET', url: '/api/task-boards', headers }),
        await app.inject({
          method: 'POST',
          url: '/api/task-boards',
          headers,
          payload: {
            name: 'Role-compatible Board',
            owner_type: 'initiative',
            initiative_id: initiativeId,
          },
        }),
        await app.inject({
          method: 'PATCH',
          url: `/api/task-boards/${boardId}`,
          headers,
          payload: { owner_type: 'none' },
        }),
        await app.inject({
          method: 'PUT',
          url: `/api/boards/${boardId}/scopes`,
          headers,
          payload: {
            scopes: [
              {
                scope_type: 'initiative',
                scope_object_id: initiativeId,
                is_default_creation_context: true,
              },
            ],
          },
        }),
        await app.inject({
          method: 'POST',
          url: `/api/task-boards/${boardId}/archive`,
          headers,
        }),
      ]

      expect(responses.map((response) => response.statusCode)).toStrictEqual([
        200, 200, 201, 200, 200, 200,
      ])
      await app.close()
    }
  )

  it('routes every canonical and legacy mutation through one CoreEngine and shared service port', async () => {
    const { app, state } = await buildApp()
    const headers = testHeaders()
    const requests = [
      app.inject({
        method: 'POST',
        url: '/api/boards',
        headers,
        payload: {
          tenant_id: foreignTenantId,
          name: 'Canonical create',
          primary_entity_type_id: customEntityTypeId,
          scopes: [
            {
              scope_type: 'initiative',
              scope_object_id: initiativeId,
              is_default_creation_context: true,
            },
          ],
        },
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/boards/${boardId}`,
        headers,
        payload: {
          name: 'Canonical update',
          default_scope: {
            scope_type: 'goal',
            scope_object_id: goalId,
          },
        },
      }),
      app.inject({
        method: 'PUT',
        url: `/api/boards/${boardId}/scopes`,
        headers,
        payload: {
          scopes: [
            {
              scope_type: 'initiative',
              scope_object_id: initiativeId,
              is_default_creation_context: true,
            },
            { scope_type: 'goal', scope_object_id: goalId },
            { scope_type: 'initiative', scope_object_id: objectRefId },
          ],
        },
      }),
      app.inject({ method: 'POST', url: `/api/boards/${boardId}/archive`, headers }),
      app.inject({
        method: 'POST',
        url: '/api/task-boards',
        headers,
        payload: {
          name: 'Legacy create',
          owner_type: 'initiative',
          initiative_id: initiativeId,
        },
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/task-boards/${boardId}`,
        headers,
        payload: { owner_type: 'goal', goal_id: goalId },
      }),
      app.inject({ method: 'POST', url: `/api/task-boards/${boardId}/archive`, headers }),
    ]

    const responses = await Promise.all(requests)
    expect(responses.map((response) => response.statusCode)).toStrictEqual([
      201, 200, 200, 200, 201, 200, 200,
    ])
    expect(state.calls.execute).toHaveBeenCalledTimes(7)
    expect(state.calls.create).toHaveBeenCalledTimes(2)
    expect(state.calls.update).toHaveBeenCalledTimes(2)
    expect(state.calls.replaceScopes).toHaveBeenCalledOnce()
    expect(state.calls.archive).toHaveBeenCalledTimes(2)

    for (const [command, requestContext] of state.calls.execute.mock.calls) {
      expect(command).toMatchObject({
        source: 'ui',
        lane: 'execution',
        tenant_id: tenantId,
        actor: { type: 'user', id: userId },
      })
      expect(requestContext).toMatchObject({ authenticatedTenantId: tenantId })
      expect(JSON.stringify(command.raw_intent)).not.toContain(foreignTenantId)
    }
    const canonicalUpdate = state.calls.execute.mock.calls
      .map(
        ([command]) => command.raw_intent as { intent?: string; payload?: Record<string, unknown> }
      )
      .find(
        (intent) => intent.intent === 'boards.update' && intent.payload?.name === 'Canonical update'
      )
    expect(canonicalUpdate?.payload?.default_scope).toMatchObject({
      is_default_creation_context: true,
    })
    const canonicalCreate = state.calls.execute.mock.calls
      .map(
        ([command]) => command.raw_intent as { intent?: string; payload?: Record<string, unknown> }
      )
      .find(
        (intent) => intent.intent === 'boards.create' && intent.payload?.name === 'Canonical create'
      )
    expect(canonicalCreate?.payload?.primary_entity_type_id).toBe(customEntityTypeId)
    const canonicalScopeReplace = state.calls.execute.mock.calls
      .map(
        ([command]) => command.raw_intent as { intent?: string; payload?: Record<string, unknown> }
      )
      .find((intent) => intent.intent === 'boards.scopes.replace')
    const routeScopes = canonicalScopeReplace?.payload?.scopes as Array<Record<string, unknown>>
    expect(routeScopes).toHaveLength(3)
    expect(routeScopes.every((scope) => !Object.hasOwn(scope, 'sort_order'))).toBe(true)

    expect(state.calls.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        raw_intent: {
          intent: 'boards.create',
          payload: expect.objectContaining({
            name: 'Legacy create',
            scopes: [
              expect.objectContaining({
                scope_type: 'initiative',
                scope_object_id: initiativeId,
                mode: 'include',
                is_default_creation_context: true,
              }),
            ],
          }),
        },
      }),
      expect.objectContaining({ authenticatedTenantId: tenantId })
    )
    const legacyCreate = state.calls.execute.mock.calls
      .map(
        ([command]) => command.raw_intent as { intent?: string; payload?: Record<string, unknown> }
      )
      .find(
        (intent) => intent.intent === 'boards.create' && intent.payload?.name === 'Legacy create'
      )
    expect(legacyCreate?.payload).not.toHaveProperty('primary_entity_type_id')
    await app.close()
  })

  it('uses nondisclosing 404 responses for missing or foreign Board IDs', async () => {
    const { app, state } = await buildApp()
    const headers = testHeaders()
    const [canonicalRead, legacyRead, legacyUpdate] = await Promise.all([
      app.inject({ method: 'GET', url: `/api/boards/${foreignBoardId}`, headers }),
      app.inject({ method: 'GET', url: `/api/task-boards/${foreignBoardId}`, headers }),
      app.inject({
        method: 'PATCH',
        url: `/api/task-boards/${foreignBoardId}`,
        headers,
        payload: { name: 'Do not disclose' },
      }),
    ])

    expect(canonicalRead.statusCode).toBe(404)
    expect(canonicalRead.json()).toStrictEqual({
      error: { message: 'Board not found', code: 'NOT_FOUND' },
    })
    for (const response of [legacyRead, legacyUpdate]) {
      expect(response.statusCode).toBe(404)
      expect(response.json()).toStrictEqual({
        error: { message: 'Task board not found', code: 'NOT_FOUND' },
      })
    }
    expect(state.calls.execute).not.toHaveBeenCalled()

    state.failNext(new OperationError('Board not found', 'NOT_FOUND', 404))
    const canonicalUpdate = await app.inject({
      method: 'PATCH',
      url: `/api/boards/${foreignBoardId}`,
      headers,
      payload: { name: 'Still do not disclose' },
    })
    expect(canonicalUpdate.statusCode).toBe(404)
    expect(canonicalUpdate.json()).toStrictEqual({
      error: { message: 'Board not found', code: 'NOT_FOUND' },
      trace_id: 'board-route-test',
    })
    await app.close()
  })

  it('retains legacy validation and CoreEngine error envelopes', async () => {
    const { app, state } = await buildApp()
    const missingOwner = await app.inject({
      method: 'POST',
      url: '/api/task-boards',
      headers: testHeaders(),
      payload: { name: 'Invalid owner', owner_type: 'initiative' },
    })
    expect(missingOwner.statusCode).toBe(400)
    expect(missingOwner.json()).toStrictEqual({
      error: {
        message: 'initiative_id is required for initiative task boards',
        code: 'VALIDATION_ERROR',
      },
    })
    expect(state.calls.execute).not.toHaveBeenCalled()

    state.failNext(new OperationError('Task board not found', 'NOT_FOUND', 404))
    const archivedMissing = await app.inject({
      method: 'POST',
      url: `/api/task-boards/${boardId}/archive`,
      headers: testHeaders(),
    })
    expect(archivedMissing.statusCode).toBe(404)
    expect(archivedMissing.json()).toStrictEqual({
      error: { message: 'Task board not found', code: 'NOT_FOUND' },
    })

    state.failNext(new Error('database unavailable'))
    const runtimeFailure = await app.inject({
      method: 'PATCH',
      url: `/api/task-boards/${boardId}`,
      headers: testHeaders(),
      payload: { name: 'Must fail as a server error' },
    })
    expect(runtimeFailure.statusCode).toBe(500)
    expect(runtimeFailure.json()).toStrictEqual({
      error: { message: 'database unavailable', code: 'INTERNAL_SERVER_ERROR' },
    })
    await app.close()
  })

  it('fails closed when synchronous Board mutations are not executed', async () => {
    const { app, state } = await buildApp()
    const noop = coreSuccess('boards.update.result')
    noop.execution = { status: 'noop', mutation_count: 0 }
    state.returnNext(noop)

    const legacyNoop = await app.inject({
      method: 'PATCH',
      url: `/api/task-boards/${boardId}`,
      headers: testHeaders(),
      payload: { name: 'Must not report success' },
    })
    expect(legacyNoop.statusCode).toBe(500)
    expect(legacyNoop.json()).toStrictEqual({
      error: { message: 'Failed to update task board', code: 'BOARD_MUTATION_ERROR' },
    })

    const queued = coreSuccess('boards.archive.result')
    queued.status = 'queued'
    queued.execution = { status: 'queued', mutation_count: 0 }
    state.returnNext(queued)
    const canonicalQueued = await app.inject({
      method: 'POST',
      url: `/api/boards/${boardId}/archive`,
      headers: testHeaders(),
    })
    expect(canonicalQueued.statusCode).toBe(500)
    expect(canonicalQueued.json()).toStrictEqual({
      error: { message: 'Failed to archive Board', code: 'BOARD_MUTATION_ERROR' },
      trace_id: 'board-route-test',
    })
    expect(state.calls.update).not.toHaveBeenCalled()
    expect(state.calls.archive).not.toHaveBeenCalled()
    await app.close()
  })

  it('supports BRD2 exclusion scopes while failing closed on unsupported and future surfaces', async () => {
    const { app, state } = await buildApp()
    const headers = testHeaders()
    const responses = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/boards',
        headers,
        payload: {
          name: 'Unsupported type',
          scopes: [{ scope_type: 'project', scope_object_id: initiativeId }],
        },
      }),
      app.inject({
        method: 'PUT',
        url: `/api/boards/${boardId}/scopes`,
        headers,
        payload: {
          scopes: [{ scope_type: 'initiative', mode: 'exclude', scope_object_id: initiativeId }],
        },
      }),
      app.inject({
        method: 'PUT',
        url: `/api/boards/${boardId}/memberships`,
        headers,
        payload: {},
      }),
      app.inject({
        method: 'PUT',
        url: `/api/boards/${boardId}/schema`,
        headers,
        payload: {},
      }),
    ])

    expect(responses[0].statusCode).toBeGreaterThanOrEqual(400)
    expect(responses[1].statusCode).toBe(200)
    expect(responses[2].statusCode).toBe(404)
    expect(responses[3].statusCode).toBe(404)
    expect(state.calls.execute).toHaveBeenCalledOnce()
    expect(state.calls.replaceScopes).toHaveBeenCalledOnce()
    expect(state.calls.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        raw_intent: {
          intent: 'boards.scopes.replace',
          payload: expect.objectContaining({
            board_id: boardId,
            scopes: [
              expect.objectContaining({
                scope_type: 'initiative',
                scope_object_id: initiativeId,
                mode: 'exclude',
              }),
            ],
          }),
        },
      }),
      expect.objectContaining({ authenticatedTenantId: tenantId })
    )
    await app.close()
  })
})
