import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/database')>(),
  getDatabase: vi.fn(() => ({})),
}))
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
  getRequestActorContext: vi.fn(() => ({ traceId: 'brd6-cell-route' })),
}))

import type { CoreEngineResult } from '../../coreengine'
import { boardRoutesWithDependencies } from '../../routes/boards'
import {
  BoardCellValueConflictError,
  type BoardCellWriteResult,
} from '../../services/EntityValueService'
import { OperationError } from '../../utils/errors'

/**
 * BRD6 inline edit, HTTP half: `PUT /api/boards/:boardId/memberships/:membershipId/cell`.
 *
 * The route owns no authority: it validates the body, forwards exactly one `boards.cells.write`
 * intent as the authenticated user, and renders the CoreEngine result. A lost race is a 409 that
 * carries the current cell; every other refusal keeps the status the service gave it.
 */

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = '33333333-3333-4333-8333-333333333333'
const membershipId = '55555555-5555-4555-8555-555555555555'
const fieldId = '66666666-6666-4666-8666-666666666666'
const objectRefId = '88888888-8888-4888-8888-888888888888'
const valueId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const url = `/api/boards/${boardId}/memberships/${membershipId}/cell`

async function authenticate(request: FastifyRequest, _reply: FastifyReply) {
  request.tenantId = tenantId
  request.user = {
    id: userId,
    email: 'brd6-route@example.invalid',
    tenant_id: tenantId,
    role: 'user',
    tenant_role: 'user',
  }
}

const written: BoardCellWriteResult = {
  board_id: boardId,
  board_membership_id: membershipId,
  object_ref_id: objectRefId,
  field: { scope: 'object', field_id: fieldId },
  field_key: 'account_name',
  field_type: 'text',
  outcome: 'set',
  cell: {
    token: { value_id: valueId, value_revision: '4' },
    value: { text: 'Globex' },
    option_keys: [],
    updated_at: '2026-09-25T08:00:00.000Z',
  },
  mode: 'schema',
}

function coreResult(data: unknown, error?: OperationError): CoreEngineResult {
  return {
    status: error ? 'failed' : 'success',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: error?.message ?? 'ok',
    gate: 'instant',
    data: error ? [] : [data],
    anchors: { last_entity_refs: [] },
    schema_version: 'test',
    schema_hash: 'test',
    execution: { status: error ? 'error' : 'executed', mutation_count: error ? 0 : 1 },
    system_actions: [],
    links: [],
    errors: error ? [{ code: 'EXECUTION_ERROR', message: error.message, details: error }] : [],
    trace_id: 'brd6-cell-route-test',
  } as CoreEngineResult
}

async function buildApp(respond: () => CoreEngineResult) {
  const execute = vi.fn(async (_command: any, _context?: any) => respond())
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
  return { app, execute }
}

const body = {
  field: { scope: 'object', field_id: fieldId },
  expected: { value_id: valueId, value_revision: '3' },
  value: { text: 'Globex' },
}

describe('PUT /api/boards/:boardId/memberships/:membershipId/cell', () => {
  it('forwards one boards.cells.write as the authenticated user and returns the new token', async () => {
    const { app, execute } = await buildApp(() =>
      coreResult({ type: 'boards.cells.write.result', ...written })
    )
    const response = await app.inject({ method: 'PUT', url, payload: body })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      ...written,
      token: { value_id: valueId, value_revision: '4' },
    })
    expect(execute).toHaveBeenCalledTimes(1)
    const [command, requestContext] = execute.mock.calls[0] as [any, any]
    expect(command).toMatchObject({
      source: 'ui',
      lane: 'execution',
      tenant_id: tenantId,
      actor: { type: 'user', id: userId },
      raw_intent: {
        intent: 'boards.cells.write',
        payload: {
          board_id: boardId,
          board_membership_id: membershipId,
          field: { scope: 'object', field_id: fieldId },
          expected: { value_id: valueId, value_revision: '3' },
          value: { text: 'Globex' },
        },
      },
    })
    expect(requestContext).toMatchObject({ authenticatedTenantId: tenantId })
    await app.close()
  })

  it('forwards an atomic two-cell range update through the same authenticated intent and route', async () => {
    const changes = [
      {
        field: { scope: 'object', field_id: fieldId },
        expected: { value_id: valueId, value_revision: '3' },
        value: { date: '2026-03-09' },
      },
      {
        field: { scope: 'object', field_id: '77777777-7777-4777-8777-777777777777' },
        expected: { value_id: '99999999-9999-4999-8999-999999999999', value_revision: '5' },
        value: { date: '2026-03-13' },
      },
    ]
    const cells = [
      written,
      {
        ...written,
        field: { scope: 'object' as const, field_id: changes[1]!.field.field_id },
        field_key: 'ends_on',
      },
    ]
    const { app, execute } = await buildApp(() =>
      coreResult({ type: 'boards.cells.write.result', cells })
    )
    const response = await app.inject({ method: 'PUT', url, payload: { changes } })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ cells })
    const [command] = execute.mock.calls[0] as [any]
    expect(command.raw_intent).toEqual({
      intent: 'boards.cells.write',
      payload: { board_id: boardId, board_membership_id: membershipId, changes },
    })
    await app.close()
  })

  it('returns a null token for a clear', async () => {
    const { app } = await buildApp(() =>
      coreResult({ type: 'boards.cells.write.result', ...written, outcome: 'cleared', cell: null })
    )
    const response = await app.inject({ method: 'PUT', url, payload: { ...body, value: null } })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ outcome: 'cleared', cell: null, token: null })
    await app.close()
  })

  it('answers a lost race with 409 and the current cell', async () => {
    const current = {
      token: { value_id: valueId, value_revision: '5' },
      value: { text: 'Initech' },
      option_keys: [],
      updated_at: '2026-09-25T08:05:00.000Z',
    }
    const { app } = await buildApp(() =>
      coreResult({}, new BoardCellValueConflictError('Field changed since it was read', current))
    )
    const response = await app.inject({ method: 'PUT', url, payload: body })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({
      error: { message: 'Field changed since it was read', code: 'BOARD_VALUE_CONFLICT' },
      current,
      trace_id: 'brd6-cell-route-test',
    })
    await app.close()
  })

  it.each([
    [new OperationError('not writable', 'BOARD_FIELD_NOT_WRITABLE', 403), 403],
    [new OperationError('Board membership not found', 'NOT_FOUND', 404), 404],
    [new OperationError('no revisions', 'VALUE_REVISION_STORAGE_ABSENT', 503), 503],
    [new OperationError('Agent and chat sources cannot edit', 'POLICY_VIOLATION', 403), 403],
  ])('keeps the service status for %s', async (error, status) => {
    const { app } = await buildApp(() => coreResult({}, error))
    const response = await app.inject({ method: 'PUT', url, payload: body })
    expect(response.statusCode).toBe(status)
    expect(response.json()).toMatchObject({ error: { code: error.code } })
    expect(response.json()).not.toHaveProperty('current')
    await app.close()
  })

  it.each([
    ['a missing expected member', { field: body.field, value: body.value }],
    ['an unknown scope', { ...body, field: { scope: 'board', field_id: fieldId } }],
    ['a numeric revision', { ...body, expected: { value_id: valueId, value_revision: 3 } }],
    ['an extra member', { ...body, tenant_id: tenantId }],
    ['a value member no field type has', { ...body, value: { json: {} } }],
    ['a range update with only one cell', { changes: [body] }],
  ])('rejects %s with 400 before CoreEngine is reached', async (_label, payload) => {
    const { app, execute } = await buildApp(() => coreResult({}))
    const response = await app.inject({ method: 'PUT', url, payload })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('rejects a malformed membership id with 400', async () => {
    const { app, execute } = await buildApp(() => coreResult({}))
    const response = await app.inject({
      method: 'PUT',
      url: `/api/boards/${boardId}/memberships/not-a-uuid/cell`,
      payload: body,
    })
    expect(response.statusCode).toBe(400)
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })
})
