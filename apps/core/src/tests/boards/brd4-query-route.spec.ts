import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../config/env', async (importOriginal) => {
  const originalDatabaseUrl = process.env.DATABASE_URL
  process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:1/unused'
  try {
    return {
      ...await importOriginal<typeof import('../../config/env')>(),
      env: { SARA_BOARD_MEMBERSHIP_MODE: 'membership', SARA_BOARD_ENTITY_SCHEMA_MODE: 'legacy' },
    }
  } finally {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = originalDatabaseUrl
  }
})
vi.mock('../../services/TaskService', () => ({ taskService: {} }))
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../middleware/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({ traceId: 'brd4-query-route' })),
}))

import type { BoardQuery } from '@sara/contracts'
import { BoardQueryResultReadSchema, boardEntityReadInvariantViolations } from '@sara/contracts'
import { boardRoutesWithDependencies } from '../../routes/boards'
import { BoardQueryCompileError } from '../../services/BoardQueryCompiler'
import {
  BoardQueryCursorConfigurationError,
  BoardQueryCursorError,
} from '../../services/BoardQueryCursor'
import {
  BoardQueryUnavailableError,
  type BoardQueryResultResponse,
  type RunBoardQueryInput,
} from '../../services/BoardQueryService'
import { OperationError } from '../../utils/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

async function authenticate(request: FastifyRequest, _reply: FastifyReply) {
  request.tenantId = tenantId
  request.tenantRole = 'viewer'
  request.isPlatformAdmin = false
  request.user = {
    id: userId,
    email: 'brd4-query@example.invalid',
    tenant_id: tenantId,
    role: 'viewer',
    tenant_role: 'viewer',
  }
}

function query(overrides: Partial<BoardQuery> = {}): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: boardId },
    filter: null,
    sort: [],
    ...overrides,
  }
}

function response(overrides: Partial<BoardQueryResultResponse> = {}): BoardQueryResultResponse {
  return {
    storage_present: true,
    mode: 'read_only',
    entity_type_key: 'task',
    board_id: boardId,
    rows: [],
    has_more: false,
    next_cursor: null,
    page_size: 50,
    ...overrides,
  }
}

interface AppOptions {
  readonly mode?: 'legacy' | 'read_only' | 'schema'
  readonly authenticate?: (request: FastifyRequest, reply: FastifyReply) => Promise<void>
  readonly runQuery?: (input: RunBoardQueryInput) => Promise<BoardQueryResultResponse>
}

async function buildApp(options: AppOptions = {}) {
  const mode = options.mode ?? 'read_only'
  const runQuery = vi.fn(async (input: RunBoardQueryInput): Promise<BoardQueryResultResponse> => {
    if (mode === 'legacy') {
      throw new OperationError(
        'Board query reads are disabled until SARA_BOARD_ENTITY_SCHEMA_MODE is read_only or schema',
        'FEATURE_DISABLED',
        503
      )
    }
    return options.runQuery ? options.runQuery(input) : response({ mode })
  })

  const app = Fastify()
  await app.register(
    boardRoutesWithDependencies({
      boardService: {
        list: vi.fn(async () => []),
        get: vi.fn(async () => null),
        listScopes: vi.fn(async () => []),
        getOwnerOptions: vi.fn(async () => ({ initiatives: [], goals: [] })),
      },
      boardMembershipService: {
        getSystemView: vi.fn(async () => null),
        listBoardMemberships: vi.fn(async () => ({ items: [], next_cursor: null })),
        getViewPositions: vi.fn(async () => ({ items: [], order_version: '0' })),
      } as never,
      coreEngine: { execute: vi.fn() } as never,
      authenticate: (options.authenticate ?? authenticate) as never,
      boardQueryService: { runQuery, rolloutMode: mode },
    }),
    { prefix: '/api/boards' }
  )
  await app.ready()
  return { app, runQuery }
}

async function post(options: AppOptions, payload: Record<string, unknown>) {
  const { app, runQuery } = await buildApp(options)
  const httpResponse = await app.inject({
    method: 'POST',
    url: `/api/boards/${boardId}/query`,
    payload,
  })
  await app.close()
  return { httpResponse, body: httpResponse.json() as Record<string, unknown>, runQuery }
}

describe('POST /api/boards/:boardId/query authority and disclosure', () => {
  it('refuses a request without authenticated tenant, principal, and role context', async () => {
    const { httpResponse } = await post({ authenticate: async () => undefined }, { query: query() })
    expect(httpResponse.statusCode).toBe(401)
  })

  it('does not replace the request role context with a user payload role', async () => {
    const { httpResponse } = await post(
      {
        authenticate: async (request) => {
          request.tenantId = tenantId
          request.user = {
            id: userId,
            email: 'brd4-query@example.invalid',
            tenant_id: tenantId,
            role: 'admin',
            tenant_role: 'admin',
          }
        },
      },
      { query: query() }
    )
    expect(httpResponse.statusCode).toBe(401)
  })

  it('rejects malformed input and a Board scope that differs from the URL', async () => {
    const malformed = await post({}, { query: { scope: { entity_type_key: 'task' } } })
    expect(malformed.httpResponse.statusCode).toBe(400)
    expect(malformed.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })

    const mismatch = await post(
      {},
      {
        query: query({
          scope: { entity_type_key: 'task', board_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
        }),
      }
    )
    expect(mismatch.httpResponse.statusCode).toBe(400)
    expect(mismatch.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
  })

  it('forwards only server-derived tenant, principal, and role context', async () => {
    const { runQuery } = await post({}, { query: query(), limit: 25, cursor: 'signed.cursor' })
    expect(runQuery).toHaveBeenCalledWith({
      tenantId,
      principal: {
        id: userId,
        tenantRole: 'viewer',
        isPlatformAdmin: false,
        requesterKind: 'human',
      },
      query: query(),
      page: { limit: 25, cursor: 'signed.cursor' },
    })
  })

  it.each([
    ['a chat source', { source: 'chat' }, 'agent'],
    ['an agent source', { source: 'agent' }, 'agent'],
    ['an AI-employee actor', { actorTypeHeader: 'ai_employee' }, 'agent'],
    ['a system actor', { actorTypeHeader: 'system' }, 'system'],
    ['a declared user actor on the UI source', { source: 'ui', actorTypeHeader: 'user' }, 'human'],
  ] as const)(
    'derives the requester kind for %s from the authenticated request context',
    async (_label, declared, expected) => {
      const { runQuery } = await post(
        {
          authenticate: async (request, reply) => {
            await authenticate(request, reply)
            Object.assign(request, declared)
          },
        },
        { query: query() }
      )
      expect(runQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          principal: expect.objectContaining({ requesterKind: expected }),
        })
      )
    }
  )

  it('accepts only canonical runtime field references for projected rows', async () => {
    const fieldId = '33333333-3333-4333-8333-333333333333'
    const projectedQuery = query({
      projection: {
        row_mode: 'projected',
        fields: [{ scope: 'object', field_id: fieldId }],
      },
    })
    const { httpResponse, runQuery } = await post({}, { query: projectedQuery })
    expect(httpResponse.statusCode).toBe(200)
    expect(runQuery).toHaveBeenCalledWith(expect.objectContaining({ query: projectedQuery }))

    const portable = await post(
      {},
      {
        query: {
          ...query(),
          projection: {
            row_mode: 'projected',
            fields: [{ field_key: 'title', field_type: 'text' }],
          },
        },
      }
    )
    expect(portable.httpResponse.statusCode).toBe(400)
    expect(portable.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
  })

  it('preserves rollout and storage disclosure in the shared read envelope', async () => {
    const rollout = await post({ mode: 'legacy' }, { query: query() })
    expect(rollout.httpResponse.statusCode).toBe(200)
    expect(rollout.body).toMatchObject({
      read_state: 'not_loaded',
      storage_state: 'unknown',
      content_state: 'unavailable',
      unavailable: { reason: 'rollout_mode_disabled' },
    })

    const absent = await post(
      { runQuery: async () => response({ storage_present: false, rows: [] }) },
      { query: query() }
    )
    expect(absent.httpResponse.statusCode).toBe(200)
    expect(absent.body).toMatchObject({ storage_state: 'absent', content_state: 'unavailable' })
  })

  it('returns signed external next_cursor in a schema-valid loaded envelope', async () => {
    const { body } = await post(
      {
        runQuery: async () =>
          response({
            rows: [{ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }],
            has_more: true,
            next_cursor: 'signed.cursor',
          }),
      },
      { query: query() }
    )
    expect((body.data as { next_cursor: string }).next_cursor).toBe('signed.cursor')
    expect(BoardQueryResultReadSchema.safeParse(body).success).toBe(true)
    expect(boardEntityReadInvariantViolations(body as never)).toEqual([])
  })

  it('returns a schema-valid projected envelope without changing the legacy row shape', async () => {
    const fieldId = '33333333-3333-4333-8333-333333333333'
    const objectRefId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const projected: BoardQueryResultResponse = {
      storage_present: true,
      mode: 'read_only',
      entity_type_key: 'task',
      board_id: boardId,
      row_mode: 'projected',
      fields: [
        {
          field: { scope: 'object', field_id: fieldId },
          field_key: 'title',
          field_type: 'text',
          name: 'Title',
        },
      ],
      rows: [
        {
          object_ref_id: objectRefId,
          record_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          cells: { [fieldId]: { text: 'Ship it' } },
        },
      ],
      has_more: false,
      next_cursor: null,
      page_size: 50,
    }
    const { body } = await post(
      { runQuery: async () => projected },
      {
        query: query({
          projection: {
            row_mode: 'projected',
            fields: [{ scope: 'object', field_id: fieldId }],
          },
        }),
      }
    )
    expect(BoardQueryResultReadSchema.safeParse(body).success).toBe(true)
    expect((body.data as { row_mode: string }).row_mode).toBe('projected')
    expect((body.data as { rows: unknown[] }).rows).toEqual(projected.rows)
  })

  it('forwards include_membership and passes move inputs through the read envelope', async () => {
    const fieldId = '33333333-3333-4333-8333-333333333333'
    const objectRefId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const membershipId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const projectedQuery = query({
      projection: {
        row_mode: 'projected',
        include_membership: true,
        fields: [{ scope: 'object', field_id: fieldId }],
      },
    })
    const projected: BoardQueryResultResponse = {
      storage_present: true,
      mode: 'read_only',
      entity_type_key: 'task',
      board_id: boardId,
      row_mode: 'projected',
      fields: [
        {
          field: { scope: 'object', field_id: fieldId },
          field_key: 'client_code',
          field_type: 'text',
          name: 'Client code',
        },
      ],
      rows: [
        {
          object_ref_id: objectRefId,
          record_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          cells: { [fieldId]: null },
          board_membership_id: membershipId,
          membership_version: '12',
        },
      ],
      has_more: false,
      next_cursor: null,
      page_size: 50,
    }
    const { body, runQuery } = await post(
      { runQuery: async () => projected },
      { query: projectedQuery }
    )
    expect(runQuery).toHaveBeenCalledWith(expect.objectContaining({ query: projectedQuery }))
    expect(BoardQueryResultReadSchema.safeParse(body).success).toBe(true)
    expect(body.data).toMatchObject({ rows: projected.rows })

    const malformed = await post(
      {},
      {
        query: {
          ...projectedQuery,
          projection: { ...projectedQuery.projection, include_membership: 'yes' },
        },
      }
    )
    expect(malformed.httpResponse.statusCode).toBe(400)
  })

  it('passes cell tokens and writability through the read envelope unchanged', async () => {
    const fieldId = '33333333-3333-4333-8333-333333333333'
    const objectRefId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const projected: BoardQueryResultResponse = {
      storage_present: true,
      mode: 'schema',
      entity_type_key: 'task',
      board_id: boardId,
      row_mode: 'projected',
      fields: [
        {
          field: { scope: 'object', field_id: fieldId },
          field_key: 'client_code',
          field_type: 'text',
          name: 'Client code',
          writable: true,
        },
      ],
      rows: [
        {
          object_ref_id: objectRefId,
          record_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          board_membership_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          cells: { [fieldId]: null },
          cell_tokens: { [fieldId]: null },
        },
      ],
      has_more: false,
      next_cursor: null,
      page_size: 50,
    }
    const { body } = await post(
      { mode: 'schema', runQuery: async () => projected },
      {
        query: query({
          projection: { row_mode: 'projected', fields: [{ scope: 'object', field_id: fieldId }] },
        }),
      }
    )
    expect(BoardQueryResultReadSchema.safeParse(body).success).toBe(true)
    expect(body.data).toMatchObject({ fields: projected.fields, rows: projected.rows })
  })
})

describe('POST /api/boards/:boardId/query typed refusals', () => {
  it.each([
    [new BoardQueryCursorError('CURSOR_INVALID', 'invalid'), 400, 'CURSOR_INVALID'],
    [new BoardQueryCursorError('CURSOR_EXPIRED', 'expired'), 400, 'CURSOR_EXPIRED'],
    [new BoardQueryCursorError('QUERY_SNAPSHOT_STALE', 'stale'), 409, 'QUERY_SNAPSHOT_STALE'],
    [new BoardQueryUnavailableError('epoch unavailable'), 503, 'BOARD_QUERY_UNAVAILABLE'],
    [new BoardQueryCursorConfigurationError('secret unavailable'), 503, 'BOARD_QUERY_UNAVAILABLE'],
  ] as const)('returns HTTP %s for %s', async (error, status, code) => {
    const result = await post(
      {
        runQuery: async () => {
          throw error
        },
      },
      { query: query(), cursor: 'opaque' }
    )
    expect(result.httpResponse.statusCode).toBe(status)
    expect(result.body).toMatchObject({ error: { code } })
    expect(result.body.read_state).toBeUndefined()
  })

  const compilerCodes: Array<{
    code: ConstructorParameters<typeof BoardQueryCompileError>[0]
    status: number
  }> = [
    { code: 'entity_type_not_supported', status: 400 },
    { code: 'unknown_field', status: 400 },
    { code: 'field_type_mismatch', status: 400 },
    { code: 'operator_not_supported', status: 400 },
    { code: 'field_scope_not_supported', status: 400 },
    { code: 'sort_plan_invalid', status: 400 },
    { code: 'page_size_out_of_range', status: 400 },
    { code: 'page_state_invalid', status: 400 },
    { code: 'query_too_complex', status: 422 },
  ]

  it.each(compilerCodes)('maps compiler $code to HTTP $status', async ({ code, status }) => {
    const result = await post(
      {
        runQuery: async () => {
          throw new BoardQueryCompileError(code, `refused: ${code}`, 'subject')
        },
      },
      { query: query() }
    )
    expect(result.httpResponse.statusCode).toBe(status)
    expect(result.body).toMatchObject({ error: { code } })
  })
})
