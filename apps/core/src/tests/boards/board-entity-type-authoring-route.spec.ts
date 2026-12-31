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
  getRequestActorContext: vi.fn(() => ({ traceId: 'custom-type-route' })),
}))

import type { CoreEngineResult } from '../../coreengine'
import { boardRoutesWithDependencies } from '../../routes/boards'
import { OperationError } from '../../utils/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const body = {
  key: 'invoice_12345678',
  name_singular: 'Invoice',
  name_plural: 'Invoices',
  confirmed: true,
}
const output = {
  entity_type: {
    id: '33333333-3333-4333-8333-333333333333',
    key: body.key,
    entity_kind: 'custom',
    backing_type: 'generic_record',
  },
  fields: [],
  disclosure: { resolved: true },
  storage_present: true,
  mode: 'schema',
}

function coreResult(options: { payload?: unknown; error?: OperationError } = {}): CoreEngineResult {
  const executed = !options.error
  return {
    status: executed ? 'success' : 'failed',
    gate: 'confirm',
    plan: options.payload
      ? { actions: [{ type: 'boards.entity_types.create', payload: options.payload }] }
      : undefined,
    data: executed ? [{ type: 'boards.entity_types.create.result', ...output }] : [],
    execution: { status: executed ? 'executed' : 'noop', mutation_count: executed ? 1 : 0 },
    errors: options.error
      ? [{ code: 'EXECUTION_ERROR', message: options.error.message, details: options.error }]
      : [],
    trace_id: 'custom-type-route-test',
  } as CoreEngineResult
}

async function buildApp(
  options: { authenticated?: boolean; source?: 'chat' | 'agent'; result?: CoreEngineResult } = {}
) {
  const execute = vi.fn(async () => options.result ?? coreResult())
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
    if (options.source) request.source = options.source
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
      coreEngine: { execute: execute as never },
      authenticate,
    }),
    { prefix: '/api/boards' }
  )
  return { app, execute }
}

describe('custom Board entity type route', () => {
  it('accepts only an authenticated, confirmed human and derives tenant from the request', async () => {
    const { app, execute } = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/boards/entity-types',
      payload: body,
      headers: { 'idempotency-key': 'create-invoice-1' },
    })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toEqual(output)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: tenantId,
        actor: { type: 'user', id: userId },
        idempotency_key: `boards.entity_types.create:${userId}:create-invoice-1`,
        raw_intent: { intent: 'boards.entity_types.create', payload: body },
      }),
      expect.objectContaining({ authenticatedTenantId: tenantId })
    )
    await app.close()
  })

  it('rejects missing confirmation and client tenant authority', async () => {
    const { app, execute } = await buildApp()
    for (const payload of [
      { ...body, confirmed: false },
      { ...body, confirmed: undefined },
      { ...body, tenant_id: tenantId },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/boards/entity-types',
        payload,
      })
      expect(response.statusCode).toBe(400)
    }
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it.each(['chat', 'agent'] as const)('refuses %s before CoreEngine', async (source) => {
    const { app, execute } = await buildApp({ source })
    const response = await app.inject({
      method: 'POST',
      url: '/api/boards/entity-types',
      payload: body,
    })
    expect(response.statusCode).toBe(403)
    expect(response.json().error.code).toBe('POLICY_VIOLATION')
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('requires authentication', async () => {
    const { app, execute } = await buildApp({ authenticated: false })
    const response = await app.inject({
      method: 'POST',
      url: '/api/boards/entity-types',
      payload: body,
    })
    expect(response.statusCode).toBe(401)
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('rejects reuse of an idempotency key for a different definition', async () => {
    const { app } = await buildApp({ result: coreResult({ payload: { ...body, key: 'other' } }) })
    const response = await app.inject({
      method: 'POST',
      url: '/api/boards/entity-types',
      payload: body,
      headers: { 'idempotency-key': 'create-invoice-1' },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED')
    await app.close()
  })

  it('preserves the service conflict code and status', async () => {
    const { app } = await buildApp({
      result: coreResult({ error: new OperationError('duplicate', 'CONFLICT', 409) }),
    })
    const response = await app.inject({
      method: 'POST',
      url: '/api/boards/entity-types',
      payload: body,
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('CONFLICT')
    await app.close()
  })
})
