import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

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
    env: {
      ...actual.env,
      SARA_BOARD_MEMBERSHIP_MODE: 'membership',
      SARA_BOARD_ENTITY_SCHEMA_MODE: 'schema',
    },
  }
})
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../middleware/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({ traceId: 'record-create-route' })),
}))

import type { CoreEngineResult } from '../../coreengine'
import { boardRoutesWithDependencies } from '../../routes/boards'
import { OperationError } from '../../utils/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = '33333333-3333-4333-8333-333333333333'
const typeId = '44444444-4444-4444-8444-444444444444'
const fieldId = '55555555-5555-4555-8555-555555555555'
const body = {
  title: 'Invoice 1',
  expected_schema_version: 3,
  initial_values: [
    { field: { scope: 'board_membership', field_id: fieldId }, value: { text: 'Ready' } },
  ],
}
const output = {
  record: { id: '66666666-6666-4666-8666-666666666666', title: body.title },
  initial: {
    values: [],
    relations: [],
    defaulted_field_keys: [],
    membership: { board_id: boardId },
  },
}

function coreResult(options: { payload?: unknown; error?: OperationError } = {}): CoreEngineResult {
  const executed = !options.error
  return {
    status: executed ? 'success' : 'failed',
    gate: 'instant',
    plan: options.payload
      ? { actions: [{ type: 'boards.records.create', payload: options.payload }] }
      : undefined,
    data: executed ? [{ type: 'boards.records.create.result', ...output }] : [],
    execution: { status: executed ? 'executed' : 'noop', mutation_count: executed ? 1 : 0 },
    errors: options.error
      ? [{ code: 'EXECUTION_ERROR', message: options.error.message, details: options.error }]
      : [],
    trace_id: 'record-create-route-test',
  } as CoreEngineResult
}

async function buildApp(
  options: {
    authenticated?: boolean
    boardTypeId?: string | null
    result?: CoreEngineResult
  } = {}
) {
  const execute = vi.fn(async () => options.result ?? coreResult())
  const get = vi.fn(async () => ({
    id: boardId,
    primary_entity_type_id: options.boardTypeId === undefined ? typeId : options.boardTypeId,
  }))
  const authenticate = async (request: FastifyRequest, _reply: FastifyReply) => {
    if (options.authenticated === false) return
    request.tenantId = tenantId
    request.user = {
      id: userId,
      email: 'boards@example.invalid',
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
        get: get as never,
        listScopes: vi.fn(async () => []),
        getOwnerOptions: vi.fn(async () => ({ initiatives: [], goals: [] })),
      },
      coreEngine: { execute: execute as never },
      authenticate,
    }),
    { prefix: '/api/boards' }
  )
  return { app, execute, get }
}

describe('custom Board record create route', () => {
  it('uses authenticated tenant and Board binding, forwarding initial values through CoreEngine', async () => {
    const { app, execute, get } = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: `/api/boards/${boardId}/records`,
      payload: body,
      headers: { 'idempotency-key': 'invoice-create-1' },
    })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toEqual(output)
    expect(get).toHaveBeenCalledWith(boardId, tenantId, { canonical: true })
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: tenantId,
        actor: { type: 'user', id: userId },
        idempotency_key: `boards.records.create:${userId}:${boardId}:invoice-create-1`,
        raw_intent: {
          intent: 'boards.records.create',
          payload: {
            ...body,
            entity_type_id: typeId,
            board_id: boardId,
          },
        },
      }),
      expect.objectContaining({ authenticatedTenantId: tenantId })
    )
    await app.close()
  })

  it('rejects client authority, missing schema version, and a Board without a bound type', async () => {
    const { app, execute } = await buildApp({ boardTypeId: null })
    for (const payload of [
      { ...body, tenant_id: tenantId },
      { ...body, entity_type_id: typeId },
      { ...body, board_id: boardId },
      { ...body, expected_schema_version: undefined },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/boards/${boardId}/records`,
        payload,
      })
      expect(response.statusCode).toBe(400)
    }
    const unbound = await app.inject({
      method: 'POST',
      url: `/api/boards/${boardId}/records`,
      payload: body,
    })
    expect(unbound.statusCode).toBe(409)
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('rejects a reused idempotency key with a different payload', async () => {
    const prior = { ...body, title: 'Other', entity_type_id: typeId, board_id: boardId }
    const { app } = await buildApp({ result: coreResult({ payload: prior }) })
    const response = await app.inject({
      method: 'POST',
      url: `/api/boards/${boardId}/records`,
      payload: body,
      headers: { 'idempotency-key': 'invoice-create-1' },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED')
    await app.close()
  })

  it('preserves a stale-schema conflict and requires authentication', async () => {
    const { app } = await buildApp({
      result: coreResult({ error: new OperationError('stale schema', 'CONFLICT', 409) }),
    })
    const response = await app.inject({
      method: 'POST',
      url: `/api/boards/${boardId}/records`,
      payload: body,
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('CONFLICT')
    await app.close()
    const unauthenticated = await buildApp({ authenticated: false })
    const denied = await unauthenticated.app.inject({
      method: 'POST',
      url: `/api/boards/${boardId}/records`,
      payload: body,
    })
    expect(denied.statusCode).toBe(401)
    expect(unauthenticated.execute).not.toHaveBeenCalled()
    await unauthenticated.app.close()
  })
})
