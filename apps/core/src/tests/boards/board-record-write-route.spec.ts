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
  getRequestActorContext: vi.fn(() => ({ traceId: 'record-write-route' })),
}))

import type { CoreEngineResult } from '../../coreengine'
import { boardRoutesWithDependencies } from '../../routes/boards'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = '33333333-3333-4333-8333-333333333333'
const recordId = '55555555-5555-4555-8555-555555555555'
const url = `/api/boards/${boardId}/records/${recordId}`
const record = {
  id: recordId,
  entity_type_id: '44444444-4444-4444-8444-444444444444',
  title: 'Invoice',
  canonical_key: null,
  created_by_type: 'user',
  created_by_id: userId,
  record_version: '2',
  archived_at: null,
}

function result(
  intent: 'boards.records.update' | 'boards.records.archive' | 'boards.records.restore',
  payload: unknown,
  failure?: { code: string; statusCode: number; current_record_version?: string }
): CoreEngineResult {
  return {
    status: failure ? 'failed' : 'success',
    gate: 'instant',
    plan: { actions: [{ type: intent, payload }] },
    data: failure
      ? []
      : [
          {
            type: `${intent}.result`,
            record,
            object_ref_present: true,
            object_ref_id: recordId,
            storage_present: true,
            mode: 'schema',
          },
        ],
    execution: { status: failure ? 'error' : 'executed', mutation_count: failure ? 0 : 1 },
    errors: failure
      ? [{ code: 'EXECUTION_ERROR', message: 'Record conflict', details: failure }]
      : [],
    trace_id: 'record-write-route',
  } as CoreEngineResult
}

async function buildApp(
  options: {
    authenticated?: boolean
    failure?: { code: string; statusCode: number; current_record_version?: string }
  } = {}
) {
  const execute = vi.fn(
    async (command: {
      raw_intent: {
        intent: 'boards.records.update' | 'boards.records.archive' | 'boards.records.restore'
        payload: unknown
      }
    }) => result(command.raw_intent.intent, command.raw_intent.payload, options.failure)
  )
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

describe('Board custom-record CAS routes', () => {
  it('passes only authenticated tenant, Board, record and expected version into the canonical intent', async () => {
    const { app, execute } = await buildApp()
    const response = await app.inject({
      method: 'PATCH',
      url,
      payload: { expected_record_version: '1', title: 'Invoice' },
      headers: { 'idempotency-key': 'record-edit-0001' },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().record.record_version).toBe('2')
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: tenantId,
        actor: { type: 'user', id: userId },
        idempotency_key: `boards.records.update:${userId}:${boardId}:${recordId}:record-edit-0001`,
        raw_intent: {
          intent: 'boards.records.update',
          payload: {
            board_id: boardId,
            record_id: recordId,
            expected_record_version: '1',
            title: 'Invoice',
          },
        },
      }),
      expect.objectContaining({ authenticatedTenantId: tenantId })
    )
    await app.close()
  })

  it('requires a version for edit/archive/restore and forwards distinct lifecycle intents', async () => {
    const { app, execute } = await buildApp()
    for (const [method, path] of [
      ['PATCH', url],
      ['POST', `${url}/archive`],
      ['POST', `${url}/restore`],
    ] as const) {
      const bad = await app.inject({ method, url: path, payload: {} })
      expect(bad.statusCode).toBe(400)
    }
    for (const operation of ['archive', 'restore'] as const) {
      const response = await app.inject({
        method: 'POST',
        url: `${url}/${operation}`,
        payload: { expected_record_version: '1' },
      })
      expect(response.statusCode).toBe(200)
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({
          raw_intent: {
            intent: `boards.records.${operation}`,
            payload: { board_id: boardId, record_id: recordId, expected_record_version: '1' },
          },
        }),
        expect.anything()
      )
    }
    await app.close()
  })

  it('returns a typed stale conflict and retains the version on a serialized CoreEngine replay', async () => {
    const { app } = await buildApp({
      failure: {
        code: 'BOARD_RECORD_VERSION_CONFLICT',
        statusCode: 409,
        current_record_version: '3',
      },
    })
    const response = await app.inject({
      method: 'PATCH',
      url,
      payload: { expected_record_version: '1', title: 'My draft' },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({
      error: { code: 'BOARD_RECORD_VERSION_CONFLICT' },
      current_record_version: '3',
    })
    await app.close()
  })

  it('does not dispatch unauthenticated requests or reuse an idempotency key for another payload', async () => {
    const unauthenticated = await buildApp({ authenticated: false })
    expect(
      (
        await unauthenticated.app.inject({
          method: 'POST',
          url: `${url}/archive`,
          payload: { expected_record_version: '1' },
        })
      ).statusCode
    ).toBe(401)
    expect(unauthenticated.execute).not.toHaveBeenCalled()
    await unauthenticated.app.close()

    const { app, execute } = await buildApp()
    execute.mockResolvedValueOnce(
      result('boards.records.update', {
        board_id: boardId,
        record_id: recordId,
        expected_record_version: '1',
        title: 'Other',
      })
    )
    const response = await app.inject({
      method: 'PATCH',
      url,
      payload: { expected_record_version: '1', title: 'Mine' },
      headers: { 'idempotency-key': 'record-edit-0001' },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED')
    await app.close()
  })
})
