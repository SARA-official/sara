import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const runtimeEnv = vi.hoisted(
  () =>
    new Proxy(
      { NODE_ENV: 'test', SARA_BOARD_MEMBERSHIP_MODE: 'membership' } as Record<string, unknown>,
      {
        get(target, property) {
          if (typeof property !== 'string') return undefined
          if (property in target) return target[property]
          if (property.endsWith('_IDS') || property.endsWith('_CHANNELS')) return []
          if (property.endsWith('_ENABLED')) return false
          return undefined
        },
      }
    )
)

vi.mock('../../config/database', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../config/env', () => ({ env: runtimeEnv }))
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../ai-employees/registry', () => ({
  getDefaultNewTaskAgentLoopVersionId: vi.fn(() => 'v2_B'),
}))
vi.mock('../../services/AgentSessionService', () => ({ agentSessionService: {} }))
vi.mock('../../services/TaskContextService', () => ({ taskContextService: {} }))
vi.mock('../../services/logging/AuditLogService', () => ({
  auditLogService: { logMutation: vi.fn() },
}))
vi.mock('../../services/logging/TelemetryService', () => ({
  telemetryService: { logConflict: vi.fn() },
}))
vi.mock('../../services/ActivityEventService', () => ({ activityEventService: {} }))
vi.mock('../../services/KnowledgeJobService', () => ({
  getKnowledgeJobService: vi.fn(() => ({ enqueueEntityRefresh: vi.fn() })),
}))
vi.mock('../../services/TaskRealtimeService', () => ({
  publishTaskRealtimeEvent: vi.fn(),
  taskRealtimeBus: { subscribe: vi.fn(() => () => undefined) },
}))
vi.mock('../../services/NotificationService', () => ({ notificationService: {} }))
vi.mock('../../services/prepared-metadata', () => ({
  preparedObjectRegistrationService: { registerTask: vi.fn() },
}))

import type { CoreEngineResult } from '../../coreengine'
import { taskRoutes } from '../../routes/tasks'
import {
  BoardMembershipService,
  type BoardMembershipSummary,
} from '../../services/BoardMembershipService'
import { OperationError } from '../../utils/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const taskId = '33333333-3333-4333-8333-333333333333'
const boardId = '44444444-4444-4444-8444-444444444444'
const membershipId = '55555555-5555-4555-8555-555555555555'
const objectRefId = '66666666-6666-4666-8666-666666666666'
const version = '900719925474099312345'

async function authenticate(request: FastifyRequest, _reply: FastifyReply) {
  request.tenantId = tenantId
  request.user = {
    id: userId,
    email: 'brd2-route@example.invalid',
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
    execution: {
      status: error ? 'error' : (data as any).changed ? 'executed' : 'noop',
      mutation_count: error ? 0 : (data as any).changed ? 1 : 0,
    },
    system_actions: [],
    links: [],
    errors: error ? [{ code: error.code, message: error.message, details: error }] : [],
    trace_id: 'brd2-route-test',
  }
}

function membership(effect: 'include' | 'exclude'): BoardMembershipSummary {
  return {
    id: membershipId,
    board_id: boardId,
    object_ref_id: objectRefId,
    is_active: effect === 'include',
    resolved_effect: effect,
    winning_origin_kind: 'explicit',
    version,
    board: { id: boardId, name: 'Board', archived_at: null },
    origins: [
      {
        id: membershipId,
        origin_kind: 'explicit',
        effect,
        origin_key: 'explicit',
        board_scope_id: null,
        created_by: userId,
      },
    ],
  }
}

/**
 * The shape `getTaskBoards` derives outside `membership` mode: the Task's legacy primary Board,
 * with no stored `board_membership` row behind it.
 */
function legacyPrimaryMembership(): BoardMembershipSummary {
  const derivedId = `legacy_primary:${taskId}:${boardId}`
  return {
    id: derivedId,
    board_id: boardId,
    object_ref_id: derivedId,
    is_active: true,
    resolved_effect: 'include',
    winning_origin_kind: 'legacy_primary',
    version: '0',
    board: { id: boardId, name: 'Main Board', archived_at: null },
    origins: [
      {
        id: `${derivedId}:origin`,
        origin_kind: 'legacy_primary',
        effect: 'include',
        origin_key: 'legacy_primary',
        board_scope_id: null,
        created_by: null,
      },
    ],
  }
}

async function buildApp() {
  let nextError: OperationError | null = null
  /* When set, the explicit-set intent is answered by the real service in legacy mode instead of a
     handwritten refusal, so the 503 the route publishes is the one `assertMembershipMutationEnabled`
     actually raises. A test that injects the error it then asserts proves only its own arithmetic. */
  let legacyGateService: BoardMembershipService | null = null
  let nextReadError: OperationError | null = null
  let readPayload: Record<string, unknown> = {
    task_id: taskId,
    primary_board_id: null,
    memberships: [membership('include')],
    mode: 'membership',
    mutations_enabled: true,
  }
  const getTaskBoards = vi.fn(async (_tenantId: string, _taskId: string) => {
    if (nextReadError) {
      const error = nextReadError
      nextReadError = null
      throw error
    }
    return readPayload as any
  })
  const execute = vi.fn(async (command: any) => {
    if (nextError) {
      const error = nextError
      nextError = null
      return coreResult({}, error)
    }
    const intent = command.raw_intent
    if (legacyGateService && intent.intent === 'boards.memberships.explicit.set') {
      try {
        await legacyGateService.setExplicit(
          command.tenant_id,
          intent.payload.task_id,
          intent.payload.board_id,
          command.actor?.id ?? userId,
          intent.payload.effect
        )
      } catch (error) {
        return coreResult({}, error as OperationError)
      }
    }
    if (intent.intent === 'boards.memberships.explicit.set') {
      return coreResult({
        type: 'boards.memberships.explicit.set.result',
        membership: membership(intent.payload.effect),
        changed: true,
      })
    }
    return coreResult({
      type: 'boards.memberships.explicit.clear.result',
      membership: null,
      changed: true,
    })
  })
  const app = Fastify()
  await app.register(
    async (server) => {
      await taskRoutes(server, {
        boardContextUpdate: {
          taskService: { getTaskForTenant: vi.fn() },
          coreEngine: { execute },
          authenticate,
        },
        boardMembershipService: { getTaskBoards },
      })
    },
    { prefix: '/api/tasks' }
  )
  return {
    app,
    execute,
    getTaskBoards,
    failNext(error: OperationError) {
      nextError = error
    },
    failNextRead(error: OperationError) {
      nextReadError = error
    },
    /* The database double refuses every call: the gate must run before any query, so reaching one
       is itself the failure. */
    useRealLegacyGate() {
      legacyGateService = new BoardMembershipService(
        new Proxy({} as any, {
          get() {
            throw new Error('legacy mutation reached the database before the rollout gate')
          },
        }),
        'legacy'
      )
    },
    serveLegacyRead() {
      readPayload = {
        task_id: taskId,
        primary_board_id: boardId,
        memberships: [legacyPrimaryMembership()],
        mode: 'legacy',
        mutations_enabled: false,
      }
    },
  }
}

describe('BRD2 Task membership routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns active memberships without coercing BIGINT versions', async () => {
    const state = await buildApp()
    const response = await state.app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/boards`,
    })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json().memberships[0].version).toBe(version)
    expect(state.getTaskBoards).toHaveBeenCalledWith(tenantId, taskId)
    await state.app.close()
  })

  it('serves the legacy primary Board read while the mutation stays gated', async () => {
    const state = await buildApp()
    state.serveLegacyRead()

    const read = await state.app.inject({ method: 'GET', url: `/api/tasks/${taskId}/boards` })
    expect(read.statusCode, read.body).toBe(200)
    expect(read.json()).toMatchObject({
      primary_board_id: boardId,
      mode: 'legacy',
      mutations_enabled: false,
    })
    expect(read.json().memberships[0]).toMatchObject({
      board_id: boardId,
      board: { name: 'Main Board' },
      winning_origin_kind: 'legacy_primary',
    })

    state.useRealLegacyGate()
    const mutation = await state.app.inject({
      method: 'PUT',
      url: `/api/tasks/${taskId}/boards/${boardId}/explicit`,
      payload: { effect: 'include' },
    })
    expect(mutation.statusCode, mutation.body).toBe(503)
    expect(mutation.json()).toMatchObject({ error: { code: 'FEATURE_DISABLED' } })
    await state.app.close()
  })

  it('returns the nested read-side FEATURE_DISABLED envelope used to hide the editor', async () => {
    const state = await buildApp()
    state.failNextRead(new OperationError('disabled', 'FEATURE_DISABLED', 503))
    const response = await state.app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/boards`,
    })
    expect(response.statusCode, response.body).toBe(503)
    expect(response.json()).toEqual({
      error: { message: 'disabled', code: 'FEATURE_DISABLED' },
    })
    await state.app.close()
  })

  it.each(['include', 'exclude'] as const)(
    'routes explicit %s through the governed UI intent',
    async (effect) => {
      const state = await buildApp()
      const response = await state.app.inject({
        method: 'PUT',
        url: `/api/tasks/${taskId}/boards/${boardId}/explicit`,
        payload: { effect },
      })
      expect(response.statusCode, response.body).toBe(200)
      expect(response.json().membership.resolved_effect).toBe(effect)
      expect(state.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'ui',
          actor: { type: 'user', id: userId },
          raw_intent: {
            intent: 'boards.memberships.explicit.set',
            payload: { task_id: taskId, board_id: boardId, effect },
          },
        }),
        expect.objectContaining({ authenticatedTenantId: tenantId })
      )
      await state.app.close()
    }
  )

  it('routes explicit reset through the governed clear intent', async () => {
    const state = await buildApp()
    const response = await state.app.inject({
      method: 'DELETE',
      url: `/api/tasks/${taskId}/boards/${boardId}/explicit`,
    })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json()).toEqual({ membership: null, changed: true })
    expect(state.execute.mock.calls[0]?.[0].raw_intent.intent).toBe(
      'boards.memberships.explicit.clear'
    )
    await state.app.close()
  })

  it.each([
    ['FEATURE_DISABLED', 503],
    ['PRIMARY_BOARD_PRECEDENCE', 409],
  ] as const)('preserves nested %s errors from CoreEngine', async (code, status) => {
    const state = await buildApp()
    state.failNext(new OperationError(code, code, status))
    const response = await state.app.inject({
      method: 'PUT',
      url: `/api/tasks/${taskId}/boards/${boardId}/explicit`,
      payload: { effect: 'include' },
    })
    expect(response.statusCode, response.body).toBe(status)
    expect(response.json()).toMatchObject({ error: { code } })
    await state.app.close()
  })
})
