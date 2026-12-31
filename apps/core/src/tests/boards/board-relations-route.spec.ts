import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/database')>(),
  getDatabase: vi.fn(() => ({})),
}))
vi.hoisted(() => {
  process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/test'
})
vi.mock('../../config/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/env')>()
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
  getRequestActorContext: vi.fn(() => ({ traceId: 'relation-route' })),
}))

import type { CoreEngineResult } from '../../coreengine'
import { BoardRelationConflictError } from '../../services/EntityValueService'
import { boardRoutesWithDependencies } from '../../routes/boards'
import { OperationError } from '../../utils/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = '33333333-3333-4333-8333-333333333333'
const recordId = '44444444-4444-4444-8444-444444444444'
const sourceRefId = '55555555-5555-4555-8555-555555555555'
const fieldId = '66666666-6666-4666-8666-666666666666'
const targetRefId = '77777777-7777-4777-8777-777777777777'
const targetId = '88888888-8888-4888-8888-888888888888'
const foreignBoardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const route = `/api/boards/${boardId}/records/${recordId}/relations/${fieldId}`
const taskMembershipId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const detail = {
  record: {
    id: recordId,
    entity_type_id: '99999999-9999-4999-8999-999999999999',
    title: 'Opportunity',
    canonical_key: null,
    created_by_type: 'user',
    created_by_id: userId,
    record_version: '1',
    archived_at: null,
  },
  board_id: boardId,
  board_membership_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  object_ref_present: true as const,
  object_ref_id: sourceRefId,
  storage_present: true as const,
  mode: 'schema' as const,
  relation_targets: [],
}

function result(payload: unknown, conflict = false): CoreEngineResult {
  return {
    status: conflict ? 'failed' : 'success',
    gate: 'instant',
    plan: { actions: [{ type: 'boards.relations.set', payload }] },
    data: conflict
      ? []
      : [
          {
            type: 'boards.relations.set.result',
            field_id: fieldId,
            field_key: 'account',
            source_object_ref_id: sourceRefId,
            cardinality: 'single',
            target_object_ref_ids: [targetRefId],
            added: 1,
            retained: 0,
            removed: 0,
            storage_present: true,
            mode: 'schema',
          },
        ],
    execution: { status: conflict ? 'error' : 'executed', mutation_count: conflict ? 0 : 1 },
    errors: conflict
      ? [
          {
            code: 'EXECUTION_ERROR',
            message: 'stale',
            details: new BoardRelationConflictError([targetRefId]),
          },
        ]
      : [],
    trace_id: 'relation-route',
  } as CoreEngineResult
}

async function buildApp(authenticated = true) {
  const readBoardRecord = vi.fn(async () => detail)
  const searchRelationTargets = vi.fn(async () => [
    {
      object_ref_id: targetRefId,
      entity_type_key: 'company',
      object_type: 'company',
      object_id: targetId,
      label: 'Acme',
    },
  ])
  const execute = vi.fn(async (command: { raw_intent: { intent: string; payload: unknown } }) =>
    result(command.raw_intent.payload)
  )
  const getTaskBoards = vi.fn(async () => ({
    task_id: recordId,
    primary_board_id: boardId,
    mode: 'membership' as const,
    mutations_enabled: true,
    memberships: [
      {
        id: taskMembershipId,
        board_id: boardId,
        object_ref_id: sourceRefId,
        is_active: true,
        resolved_effect: 'include' as const,
        winning_origin_kind: 'explicit' as const,
        version: '1',
        board: { id: boardId, name: 'Strategy', archived_at: null },
        origins: [],
      },
    ],
  }))
  const readObjectValues = vi.fn(async () => ({
    storage_present: true,
    mode: 'schema' as const,
    scope: 'object' as const,
    board_id: boardId,
    object_ref_id: sourceRefId,
    board_membership_id: null,
    values: [],
    relation_targets: [{ field_id: fieldId, targets: [] }],
    disclosure: {
      subject_present: true,
      entity_type_key: 'task',
      field_count: 1,
      value_count: 0,
      fields_without_value_keys: [],
      unavailable_reason: null,
    },
  }))
  const authenticate = async (request: FastifyRequest, _reply: FastifyReply) => {
    if (!authenticated) return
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
      boardMembershipService: {
        getSystemView: vi.fn(async () => null),
        listBoardMemberships: vi.fn(async () => ({ items: [], next_cursor: null })),
        getViewPositions: vi.fn(async () => ({ items: [], order_version: '1' })),
        getTaskBoards: getTaskBoards as never,
      },
      entityValueService: {
        rolloutMode: 'schema',
        readObjectValues: readObjectValues as never,
        readMembershipValues: vi.fn(),
        readBoardRecord: readBoardRecord as never,
        searchRelationTargets: searchRelationTargets as never,
      },
    }),
    { prefix: '/api/boards' }
  )
  return { app, execute, readBoardRecord, readObjectValues, searchRelationTargets, getTaskBoards }
}

describe('Board relation routes', () => {
  it('derives tenant and source identity server-side for target search', async () => {
    const { app, searchRelationTargets } = await buildApp()
    const response = await app.inject({ method: 'GET', url: `${route}/targets?q=acme&limit=8` })
    expect(response.statusCode).toBe(200)
    expect(response.json().targets).toEqual([
      expect.objectContaining({ object_ref_id: targetRefId, label: 'Acme' }),
    ])
    expect(searchRelationTargets).toHaveBeenCalledWith({
      tenantId,
      fieldId,
      sourceObjectRefId: sourceRefId,
      query: 'acme',
      limit: 8,
    })
    await app.close()
  })

  it('resolves Task relation search through the exact active Board membership', async () => {
    const { app, getTaskBoards, readObjectValues, readBoardRecord, searchRelationTargets } =
      await buildApp()
    const response = await app.inject({
      method: 'GET',
      url: `${route}/targets?q=acme&limit=8&source_kind=task`,
    })
    expect(response.statusCode).toBe(200)
    expect(getTaskBoards).toHaveBeenCalledWith(tenantId, recordId)
    expect(readObjectValues).toHaveBeenCalledWith({
      tenantId,
      objectRefId: sourceRefId,
      boardId,
      principalId: userId,
    })
    expect(searchRelationTargets).toHaveBeenCalledWith({
      tenantId,
      fieldId,
      sourceObjectRefId: sourceRefId,
      query: 'acme',
      limit: 8,
    })
    expect(readBoardRecord).not.toHaveBeenCalled()
    await app.close()
  })

  it.each([
    {
      name: 'a Task with membership on a foreign Board',
      snapshot: {
        task_id: recordId,
        primary_board_id: foreignBoardId,
        mode: 'membership',
        mutations_enabled: true,
        memberships: [
          {
            id: taskMembershipId,
            board_id: foreignBoardId,
            object_ref_id: sourceRefId,
            is_active: true,
            resolved_effect: 'include',
            winning_origin_kind: 'explicit',
            version: '1',
            board: { id: foreignBoardId, name: 'Private Board', archived_at: null },
            origins: [],
          },
        ],
      },
    },
    { name: 'a Task missing from the authenticated tenant', snapshot: null },
  ])('does not resolve a Task source hint for $name', async ({ snapshot }) => {
    const { app, execute, getTaskBoards, readObjectValues, searchRelationTargets } =
      await buildApp()
    if (snapshot === null) {
      getTaskBoards.mockRejectedValue(
        new OperationError('Task is not available on this Board', 'NOT_FOUND', 404)
      )
    } else {
      getTaskBoards.mockResolvedValue(snapshot as never)
    }

    const response = await app.inject({
      method: 'GET',
      url: `${route}/targets?q=acme&source_kind=task`,
    })

    expect(response.statusCode).toBe(404)
    expect(getTaskBoards).toHaveBeenCalledWith(tenantId, recordId)
    expect(readObjectValues).not.toHaveBeenCalled()
    expect(searchRelationTargets).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('writes and clears Task targets with the observed reference-set CAS and rereads values', async () => {
    const { app, execute, readObjectValues, readBoardRecord } = await buildApp()
    const currentTarget = '99999999-9999-4999-8999-999999999997'
    const response = await app.inject({
      method: 'POST',
      url: `${route}?source_kind=task`,
      payload: {
        target_object_ref_ids: [],
        expected_target_object_ref_ids: [currentTarget],
      },
    })
    expect(response.statusCode).toBe(200)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: tenantId,
        raw_intent: {
          intent: 'boards.relations.set',
          payload: {
            source_object_ref_id: sourceRefId,
            field_id: fieldId,
            target_object_ref_ids: [],
            expected_target_object_ref_ids: [currentTarget],
            allowed_target_object_types: ['task', 'contact', 'company'],
          },
        },
      }),
      expect.objectContaining({ authenticatedTenantId: tenantId })
    )
    expect(readObjectValues).toHaveBeenCalledTimes(2)
    expect(response.json().detail).toMatchObject({
      read_state: 'loaded',
      data: { object_ref_id: sourceRefId, board_id: boardId },
    })
    expect(readBoardRecord).not.toHaveBeenCalled()
    await app.close()
  })

  it('refuses Task relation search without active included membership or readable field', async () => {
    const { app, getTaskBoards, readObjectValues, searchRelationTargets } = await buildApp()
    getTaskBoards.mockResolvedValue({
      task_id: recordId,
      primary_board_id: boardId,
      mode: 'membership',
      mutations_enabled: true,
      memberships: [],
    } as never)
    const missingMembership = await app.inject({
      method: 'GET',
      url: `${route}/targets?q=acme&source_kind=task`,
    })
    expect(missingMembership.statusCode).toBe(404)
    expect(readObjectValues).not.toHaveBeenCalled()
    expect(searchRelationTargets).not.toHaveBeenCalled()

    getTaskBoards.mockResolvedValue({
      task_id: recordId,
      primary_board_id: boardId,
      mode: 'membership',
      mutations_enabled: true,
      memberships: [
        {
          id: taskMembershipId,
          board_id: boardId,
          object_ref_id: sourceRefId,
          is_active: true,
          resolved_effect: 'include',
          winning_origin_kind: 'explicit',
          version: '1',
          board: { id: boardId, name: 'Strategy', archived_at: null },
          origins: [],
        },
      ],
    } as never)
    readObjectValues.mockResolvedValue({
      storage_present: true,
      mode: 'schema',
      scope: 'object',
      board_id: boardId,
      object_ref_id: sourceRefId,
      board_membership_id: null,
      values: [],
      relation_targets: [],
      disclosure: {
        subject_present: true,
        entity_type_key: 'task',
        field_count: 0,
        value_count: 0,
        fields_without_value_keys: [],
        unavailable_reason: null,
      },
    } as never)
    const unreadableField = await app.inject({
      method: 'GET',
      url: `${route}/targets?q=acme&source_kind=task`,
    })
    expect(unreadableField.statusCode).toBe(404)
    expect(searchRelationTargets).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns a stale Task relation target-set conflict without dispatching a second writer', async () => {
    const { app, execute, readObjectValues } = await buildApp()
    execute.mockResolvedValue(result({ source_object_ref_id: sourceRefId }, true))
    const response = await app.inject({
      method: 'POST',
      url: `${route}?source_kind=task`,
      payload: {
        target_object_ref_ids: [targetRefId],
        expected_target_object_ref_ids: [],
      },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('BOARD_RELATION_CONFLICT')
    expect(execute.mock.calls[0]?.[0].raw_intent.intent).toBe('boards.relations.set')
    expect(readObjectValues).toHaveBeenCalledOnce()
    await app.close()
  })

  it('dispatches the existing relation intent with CAS and returns a canonical reread', async () => {
    const { app, execute, readBoardRecord } = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: route,
      headers: { 'idempotency-key': 'relation-write-0001' },
      payload: {
        target_object_ref_ids: [targetRefId],
        expected_target_object_ref_ids: [],
      },
    })
    expect(response.statusCode).toBe(200)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: tenantId,
        raw_intent: {
          intent: 'boards.relations.set',
          payload: {
            source_object_ref_id: sourceRefId,
            field_id: fieldId,
            target_object_ref_ids: [targetRefId],
            expected_target_object_ref_ids: [],
            allowed_target_object_types: ['task', 'contact', 'company'],
          },
        },
      }),
      expect.objectContaining({ authenticatedTenantId: tenantId })
    )
    expect(readBoardRecord).toHaveBeenCalledTimes(2)
    expect(response.json().detail.object_ref_id).toBe(sourceRefId)
    await app.close()
  })

  it('returns explicit CAS refusal and never rereads a rejected write', async () => {
    const { app, execute, readBoardRecord } = await buildApp()
    execute.mockResolvedValueOnce(
      result(
        {
          source_object_ref_id: sourceRefId,
          field_id: fieldId,
          target_object_ref_ids: [],
          expected_target_object_ref_ids: [],
        },
        true
      )
    )
    const response = await app.inject({
      method: 'POST',
      url: route,
      payload: { target_object_ref_ids: [], expected_target_object_ref_ids: [] },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({
      error: { code: 'BOARD_RELATION_CONFLICT' },
      current_target_object_ref_ids: [targetRefId],
    })
    expect(readBoardRecord).toHaveBeenCalledTimes(1)
    await app.close()
  })

  it('preserves an explicit missing or inaccessible target refusal from the relation owner', async () => {
    const { app, execute, readBoardRecord } = await buildApp()
    execute.mockResolvedValueOnce({
      ...result({}, true),
      errors: [
        {
          code: 'EXECUTION_ERROR',
          message: 'Relation target is not addressable in this tenant',
          details: new OperationError(
            'Relation target is not addressable in this tenant (relation_target_not_in_tenant)',
            'BOARD_VALUE_RULE_VIOLATION',
            404
          ),
        },
      ],
    } as CoreEngineResult)
    const response = await app.inject({
      method: 'POST',
      url: route,
      payload: {
        target_object_ref_ids: [targetRefId],
        expected_target_object_ref_ids: [],
      },
    })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toMatchObject({ error: { code: 'BOARD_VALUE_RULE_VIOLATION' } })
    expect(readBoardRecord).toHaveBeenCalledTimes(1)
    await app.close()
  })

  it('does not search or mutate without an authenticated tenant', async () => {
    const { app, execute, searchRelationTargets } = await buildApp(false)
    expect((await app.inject({ method: 'GET', url: `${route}/targets?q=acme` })).statusCode).toBe(
      401
    )
    expect(
      (
        await app.inject({
          method: 'POST',
          url: route,
          payload: { target_object_ref_ids: [], expected_target_object_ref_ids: [] },
        })
      ).statusCode
    ).toBe(401)
    expect(searchRelationTargets).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })
})
