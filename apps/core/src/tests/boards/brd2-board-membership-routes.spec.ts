import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), getDatabase: vi.fn(() => ({})) }))
vi.mock('../../config/env', () => ({
  env: { SARA_BOARD_MEMBERSHIP_MODE: 'membership' },
  workerQueueGateValues: [
    'ingest',
    'planner',
    'writer',
    'learner',
    'agentic',
    'workflow',
    'workplanner',
    'evidence_research',
    'ai_employee',
    'communication_rebuild',
    'heartbeat_tick',
    'connector',
    'spam',
    'gate',
    'enrich',
    'feed',
    'asset_extract',
    'activity_aggregate',
    'object_enrich',
    'prepared_advance',
    'memory_firewall',
    'artifact_render',
  ],
  heartbeatLaneGateValues: [
    'connector.fetch',
    'email.spam_scan',
    'email.gate',
    'email.enrich',
    'feed.materialize',
    'asset.extract',
    'activity.aggregate',
    'object.enrich',
    'prepared.advance',
    'memory.firewall',
    'artifact.render',
    'automation.schedule_dispatch',
    'task_tool.mutation_repair',
    'ai_employee.runtime_reentry',
    'ai_budget.reservation_expiry',
    'tool_broker.result_retention',
    'integration.sync_run_reaper',
  ],
  preparedAdvanceWorkLaneGateValues: [
    'prepared.chunk',
    'prepared.embedding',
    'prepared.signal',
    'prepared.retrieval_index',
    'prepared.atomic_unit',
    'prepared.refresh',
    'prepared.object_wiki',
  ],
}))
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../middleware/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({ traceId: 'brd2-board-route' })),
}))

import type { CoreEngineResult } from '../../coreengine'
import { boardRoutesWithDependencies } from '../../routes/boards'
import { OperationError } from '../../utils/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = '33333333-3333-4333-8333-333333333333'
const viewId = '44444444-4444-4444-8444-444444444444'
const membershipId = '55555555-5555-4555-8555-555555555555'
const version = '900719925474099312345'

const board = {
  id: boardId,
  tenant_id: tenantId,
  name: 'Board',
  description: null,
  owner_type: 'none' as const,
  initiative_id: null,
  initiative_name: null,
  goal_id: null,
  goal_title: null,
  hat_id: null,
  task_count: 1,
  type_rule: 'auto' as const,
  archived_at: null,
  created_at: '2026-07-13T10:00:00.000Z',
  updated_at: '2026-07-13T10:00:00.000Z',
}

const systemView = {
  id: viewId,
  board_id: boardId,
  key: 'legacy-kanban' as const,
  name: 'Kanban',
  view_type: 'kanban' as const,
  is_system: true,
  version,
}

const positions = {
  items: [
    {
      membership_id: membershipId,
      group_key: 'status:todo',
      position: 1024,
      version,
    },
  ],
  order_version: version,
}

async function authenticate(request: FastifyRequest, _reply: FastifyReply) {
  request.tenantId = tenantId
  request.user = {
    id: userId,
    email: 'board-route@example.invalid',
    tenant_id: tenantId,
    role: 'user',
    tenant_role: 'user',
  }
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
    errors: error ? [{ code: error.code, message: error.message, details: error }] : [],
    trace_id: 'brd2-board-route',
  }
}

async function buildApp(authenticateRequest = authenticate) {
  let nextError: OperationError | null = null
  const getSystemView = vi.fn(async () => systemView)
  const listBoardMemberships = vi.fn(async () => ({ items: [], next_cursor: null }))
  const getViewPositions = vi.fn(async () => positions)
  const execute = vi.fn(async (_command: any) => {
    if (nextError) {
      const error = nextError
      nextError = null
      return coreResult({}, error)
    }
    return coreResult({
      type: 'boards.views.positions.replace.result',
      ...positions,
      changed: true,
    })
  })
  const app = Fastify()
  await app.register(
    boardRoutesWithDependencies({
      boardService: {
        list: vi.fn(async () => [board]),
        get: vi.fn(async () => board),
        listScopes: vi.fn(async () => []),
        getOwnerOptions: vi.fn(async () => ({ initiatives: [], goals: [] })),
        readContentSource: vi.fn(async () => ({
          kind: 'manual' as const,
          includes_all_of_type: false,
          manual_only_count: '1',
        })),
      },
      boardMembershipService: {
        getSystemView,
        listBoardMemberships,
        getViewPositions,
        getTaskBoards: vi.fn(),
      },
      coreEngine: { execute },
      authenticate: authenticateRequest,
    }),
    { prefix: '/api/boards' }
  )
  return {
    app,
    execute,
    listBoardMemberships,
    getViewPositions,
    failNext(error: OperationError) {
      nextError = error
    },
  }
}

describe('BRD2 canonical Board membership routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('discovers the system view and preserves its lossless version', async () => {
    const state = await buildApp()
    const response = await state.app.inject({ method: 'GET', url: `/api/boards/${boardId}` })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json().system_view).toEqual(systemView)
    await state.app.close()
  })

  it('exposes Board membership pagination and persisted/fallback positions', async () => {
    const state = await buildApp()
    const [memberships, order] = await Promise.all([
      state.app.inject({
        method: 'GET',
        url: `/api/boards/${boardId}/memberships?limit=20&state=all&origin=explicit&cursor=${membershipId}`,
      }),
      state.app.inject({
        method: 'GET',
        url: `/api/boards/${boardId}/views/${viewId}/positions`,
      }),
    ])
    expect(memberships.statusCode, memberships.body).toBe(200)
    expect(order.statusCode, order.body).toBe(200)
    expect(order.json().order_version).toBe(version)
    expect(state.listBoardMemberships).toHaveBeenCalledWith(tenantId, boardId, {
      cursor: membershipId,
      limit: 20,
      state: 'all',
      origin: 'explicit',
      principalId: userId,
    })
    expect(state.getViewPositions).toHaveBeenCalledWith(tenantId, boardId, viewId)
    await state.app.close()
  })

  it('requires an authenticated principal to list Board memberships', async () => {
    const state = await buildApp(async (request) => {
      request.tenantId = tenantId
    })
    const response = await state.app.inject({
      method: 'GET',
      url: `/api/boards/${boardId}/memberships`,
    })
    expect(response.statusCode, response.body).toBe(401)
    expect(state.listBoardMemberships).not.toHaveBeenCalled()
    await state.app.close()
  })

  it('routes complete-group position replacement through CoreEngine', async () => {
    const state = await buildApp()
    const response = await state.app.inject({
      method: 'PUT',
      url: `/api/boards/${boardId}/views/${viewId}/positions`,
      payload: {
        group_key: 'status:todo',
        membership_ids: [membershipId],
        expected_order_version: version,
      },
    })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json()).toEqual(positions)
    expect(state.execute.mock.calls[0]?.[0]).toMatchObject({
      source: 'ui',
      raw_intent: {
        intent: 'boards.views.positions.replace',
        payload: {
          board_id: boardId,
          view_id: viewId,
          group_key: 'status:todo',
          membership_ids: [membershipId],
          expected_order_version: version,
        },
      },
    })
    await state.app.close()
  })

  it('preserves optimistic position conflict envelopes', async () => {
    const state = await buildApp()
    state.failNext(new OperationError('stale', 'ORDER_VERSION_CONFLICT', 409))
    const response = await state.app.inject({
      method: 'PUT',
      url: `/api/boards/${boardId}/views/${viewId}/positions`,
      payload: {
        group_key: 'status:todo',
        membership_ids: [membershipId],
        expected_order_version: version,
      },
    })
    expect(response.statusCode, response.body).toBe(409)
    expect(response.json()).toMatchObject({ error: { code: 'ORDER_VERSION_CONFLICT' } })
    await state.app.close()
  })
})
