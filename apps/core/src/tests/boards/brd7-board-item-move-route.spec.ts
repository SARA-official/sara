/**
 * BRD-M07 `POST /api/boards/:boardId/views/:viewId/moves` — HTTP contract, error envelopes and
 * idempotent replay.
 *
 * CoreEngine is replaced by a double that keeps CoreEngine's replay contract: a result is stored
 * per (tenant, source, idempotency key) the way the action log stores it — through JSON, so a
 * replayed failure carries its error as a plain object, not an `OperationError` — and a second
 * command with that key returns the stored result without executing again.
 */
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../config/env', async (importOriginal) => {
  const originalDatabaseUrl = process.env.DATABASE_URL
  process.env.DATABASE_URL = 'postgresql://unit:unit@127.0.0.1:1/unused'
  let actual: typeof import('../../config/env')
  try {
    actual = await importOriginal<typeof import('../../config/env')>()
  } finally {
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl
    }
  }
  return {
    ...actual,
    env: { ...actual.env, SARA_BOARD_MEMBERSHIP_MODE: 'membership' },
  }
})
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../middleware/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({ traceId: 'brd7-move-route' })),
}))

import type { CoreEngineResult } from '../../coreengine'
import { boardRoutesWithDependencies } from '../../routes/boards'
import { OperationError } from '../../utils/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const otherUserId = '22222222-2222-4222-8222-222222222223'
const boardId = '33333333-3333-4333-8333-333333333333'
const viewId = '44444444-4444-4444-8444-444444444444'
const membershipId = '55555555-5555-4555-8555-555555555555'
const anchorId = '66666666-6666-4666-8666-666666666666'

const body = {
  membership_id: membershipId,
  expected_source_group_key: 'status:todo',
  target_group_key: 'status:review',
  before_membership_id: null,
  after_membership_id: anchorId,
  expected_object_version: '900719925474099312345',
  expected_order_version: '12',
  idempotency_key: 'move-0000000001',
}

const moved = {
  membership_id: membershipId,
  board_id: boardId,
  view_id: viewId,
  view_kind: 'legacy_manual',
  previous_group_key: 'status:todo',
  group_key: 'status:review',
  position: 2048,
  object_version: '900719925474099312346',
  order_version: '13',
  changed: true,
}

function coreResult(actions: unknown[], data: unknown | null, error?: OperationError) {
  return {
    status: error ? 'failed' : 'success',
    action_log_id: 'log-1',
    result_json: null,
    error_json: null,
    assistant_text: error?.message ?? 'ok',
    gate: 'instant',
    plan: { intent: 'boards.items.move', actions, policy_reason: 'default:boards.items.move' },
    data: data ? [data] : [],
    anchors: { last_entity_refs: [] },
    schema_version: 'test',
    schema_hash: 'test',
    execution: { status: error ? 'error' : 'executed', mutation_count: error ? 0 : 1 },
    system_actions: [],
    links: [],
    errors: error ? [{ code: 'EXECUTION_ERROR', message: error.message, details: error }] : [],
    trace_id: 'brd7-move-route',
  } as CoreEngineResult
}

async function buildApp() {
  let currentUser = userId
  let nextError: OperationError | null = null
  let inProgress = false
  const store = new Map<string, CoreEngineResult>()
  const executions = vi.fn()
  const execute = vi.fn(async (command: any) => {
    const key = `${command.tenant_id}:${command.source}:${command.idempotency_key}`
    if (inProgress) {
      return {
        ...coreResult([], null),
        status: 'queued',
        plan: undefined,
        errors: [{ code: 'IDEMPOTENCY_IN_PROGRESS', message: 'in progress' }],
      } as CoreEngineResult
    }
    const stored = store.get(key)
    if (stored) return JSON.parse(JSON.stringify(stored)) as CoreEngineResult
    executions(command)
    const actions = [{ type: 'boards.items.move', payload: command.raw_intent.payload }]
    const error = nextError
    nextError = null
    const result = error
      ? coreResult(actions, null, error)
      : coreResult(actions, { type: 'boards.items.move.result', ...moved })
    store.set(key, JSON.parse(JSON.stringify(result)))
    return result
  })
  async function authenticate(request: FastifyRequest, _reply: FastifyReply) {
    request.tenantId = tenantId
    request.user = {
      id: currentUser,
      email: 'brd7-route@example.invalid',
      tenant_id: tenantId,
      role: 'user',
      tenant_role: 'user',
    }
  }
  const app = Fastify()
  await app.register(
    boardRoutesWithDependencies({
      boardService: {
        list: vi.fn(async () => []),
        get: vi.fn(async () => null),
        listScopes: vi.fn(async () => []),
        getOwnerOptions: vi.fn(async () => ({ initiatives: [], goals: [] })),
      },
      coreEngine: { execute },
      authenticate,
    }),
    { prefix: '/api/boards' }
  )
  const post = (payload: Record<string, unknown> = body) =>
    app.inject({
      method: 'POST',
      url: `/api/boards/${boardId}/views/${viewId}/moves`,
      payload,
    })
  return {
    app,
    execute,
    executions,
    post,
    failNext(error: OperationError) {
      nextError = error
    },
    actAs(id: string) {
      currentUser = id
    },
    setInProgress(value: boolean) {
      inProgress = value
    },
  }
}

describe('BRD-M07 Board item move route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('routes the move through CoreEngine as a UI intent and returns the authoritative result', async () => {
    const state = await buildApp()

    const response = await state.post()

    expect(response.statusCode, response.body).toBe(200)
    expect(response.json()).toEqual(moved)
    expect(state.execute.mock.calls[0]?.[0]).toEqual({
      source: 'ui',
      lane: 'execution',
      tenant_id: tenantId,
      actor: { type: 'user', id: userId },
      idempotency_key: `boards.items.move:${userId}:${body.idempotency_key}`,
      raw_intent: {
        intent: 'boards.items.move',
        payload: { board_id: boardId, view_id: viewId, ...body },
      },
    })
    await state.app.close()
  })

  it('replays a retried request once, with the identical body', async () => {
    const state = await buildApp()

    const first = await state.post()
    const retry = await state.post()

    expect(retry.statusCode, retry.body).toBe(200)
    expect(retry.json()).toEqual(first.json())
    expect(state.executions).toHaveBeenCalledTimes(1)
    await state.app.close()
  })

  it('refuses the same key with a different payload instead of replaying', async () => {
    const state = await buildApp()
    await state.post()

    const response = await state.post({ ...body, target_group_key: 'status:done' })

    expect(response.statusCode, response.body).toBe(409)
    expect(response.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REUSED' } })
    expect(state.executions).toHaveBeenCalledTimes(1)
    await state.app.close()
  })

  it('keeps one user’s key from replaying another user’s move', async () => {
    const state = await buildApp()
    await state.post()
    state.actAs(otherUserId)

    const response = await state.post()

    expect(response.statusCode, response.body).toBe(200)
    expect(state.executions).toHaveBeenCalledTimes(2)
    expect(state.execute.mock.calls[1]?.[0].idempotency_key).toBe(
      `boards.items.move:${otherUserId}:${body.idempotency_key}`
    )
    await state.app.close()
  })

  it('answers an in-flight duplicate with IDEMPOTENCY_IN_PROGRESS', async () => {
    const state = await buildApp()
    state.setInProgress(true)
    const response = await state.post()
    expect(response.statusCode, response.body).toBe(409)
    expect(response.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_IN_PROGRESS' } })
    await state.app.close()
  })

  it.each([
    [new OperationError('stale', 'OBJECT_VERSION_CONFLICT', 409), 409],
    [new OperationError('stale', 'ORDER_VERSION_CONFLICT', 409), 409],
    [new OperationError('anchor', 'BOARD_MOVE_ANCHOR_NOT_FOUND', 409), 409],
    [new OperationError('not ready', 'TASK_CLOSE_NOT_READY', 409), 409],
    [new OperationError('Board item not found', 'NOT_FOUND', 404), 404],
    [new OperationError('self', 'BOARD_MOVE_SELF_ANCHOR', 400), 400],
    [new OperationError('agents', 'POLICY_VIOLATION', 403), 403],
  ])('answers %s with its own status, live and on replay', async (error, status) => {
    const state = await buildApp()
    state.failNext(error)

    const live = await state.post()
    const replayed = await state.post()

    for (const response of [live, replayed]) {
      expect(response.statusCode, response.body).toBe(status)
      expect(response.json()).toMatchObject({ error: { code: error.code } })
    }
    expect(state.executions).toHaveBeenCalledTimes(1)
    await state.app.close()
  })

  it('returns the current group key with a stale-source conflict, live and on replay', async () => {
    const state = await buildApp()
    // The shape `BoardMoveSourceConflictError` has.
    state.failNext(
      Object.assign(new OperationError('stale', 'OBJECT_VERSION_CONFLICT', 409), {
        current_group_key: 'status:in_progress',
      })
    )

    const live = await state.post()
    const replayed = await state.post()

    for (const response of [live, replayed]) {
      expect(response.statusCode, response.body).toBe(409)
      expect(response.json()).toMatchObject({
        error: { code: 'OBJECT_VERSION_CONFLICT', current_group_key: 'status:in_progress' },
      })
    }
    await state.app.close()
  })

  it('answers a retryable collision with BOARD_MOVE_RETRY 409', async () => {
    const state = await buildApp()
    state.failNext(new OperationError('retry', 'BOARD_MOVE_RETRY', 409))
    const response = await state.post()
    expect(response.statusCode, response.body).toBe(409)
    expect(response.json()).toMatchObject({ error: { code: 'BOARD_MOVE_RETRY' } })
    await state.app.close()
  })

  it('carries the stable denial reason of a capability refusal', async () => {
    const state = await buildApp()
    // The shape `BoardItemMoveDeniedError` has; built here so the route suite stays free of the
    // service's Task dependencies.
    state.failNext(
      Object.assign(new OperationError('multi', 'BOARD_MOVE_DENIED_MULTIVALUE_GROUP_FIELD', 422), {
        reason: 'multivalue_group_field',
      })
    )

    const live = await state.post()
    const replayed = await state.post()

    for (const response of [live, replayed]) {
      expect(response.statusCode, response.body).toBe(422)
      expect(response.json()).toMatchObject({
        error: {
          code: 'BOARD_MOVE_DENIED_MULTIVALUE_GROUP_FIELD',
          reason: 'multivalue_group_field',
        },
      })
    }
    await state.app.close()
  })

  it.each([
    ['a client tenant', { ...body, tenant_id: tenantId }],
    ['a free column name', { ...body, column: 'status' }],
    ['an omitted anchor', (({ after_membership_id: _a, ...rest }) => rest)(body)],
    ['a short idempotency key', { ...body, idempotency_key: 'x' }],
    [
      'an omitted expected source group',
      (({ expected_source_group_key: _s, ...rest }) => rest)(body),
    ],
  ])('rejects %s before CoreEngine', async (_label, payload) => {
    const state = await buildApp()
    const response = await state.post(payload)
    expect(response.statusCode, response.body).toBe(400)
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
    expect(state.execute).not.toHaveBeenCalled()
    await state.app.close()
  })
})
