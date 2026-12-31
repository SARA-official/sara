import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  actionLogs: new Map<string, { id: string; trace_id: string; result_json: unknown }>(),
  nextLogId: 0,
}))

vi.mock('../../config/env', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../config/env')>()
  return {
    ...original,
    env: {
      ...original.env,
      CORE_ENGINE_ENABLED: true,
      CORE_ENGINE_CANARY_ENABLED: false,
      STRICT_COMMAND_SCHEMA: false,
      SARA_BOARD_MEMBERSHIP_MODE: 'membership',
      SARA_BOARD_ENTITY_SCHEMA_MODE: 'schema',
    },
  }
})
vi.mock('../../config/database', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/database')>(),
  getDatabase: () => ({
    selectFrom: () => {
      let idempotencyKey = ''
      const query = {
        select: () => query,
        where: (column: string, _operator: string, value: string) => {
          if (column === 'idempotency_key') idempotencyKey = value
          return query
        },
        executeTakeFirst: async () => state.actionLogs.get(idempotencyKey),
      }
      return query
    },
  }),
}))
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../coreengine/context/resolveContext', () => ({
  resolveCoreContext: vi.fn(async (command) => ({
    tenant_id: command.tenant_id,
    hat_id: '44444444-4444-4444-8444-444444444444',
    actor: command.actor,
    principal: { type: 'human', id: command.actor.id },
  })),
}))
vi.mock('../../coreengine/policy/policyEngine', () => ({
  resolvePolicyDecision: vi.fn(async () => ({ gate: 'confirm', reason: 'test:confirmed' })),
}))
vi.mock('../../coreengine/journal/writeActionLog', () => ({
  createActionLogEntry: vi.fn(async (input) => {
    const id = `log-${++state.nextLogId}`
    if (input.idempotency_key) {
      state.actionLogs.set(input.idempotency_key, {
        id,
        trace_id: input.trace_id,
        result_json: input.result_json ?? null,
      })
    }
    return id
  }),
  updateActionLogEntry: vi.fn(async (id, input) => {
    for (const row of state.actionLogs.values()) {
      if (row.id === id) row.result_json = JSON.parse(JSON.stringify(input.result_json))
    }
  }),
}))
vi.mock('../../coreengine/journal/writeTimeline', () => ({
  writeCoreTimelineEvent: vi.fn(async () => undefined),
}))
vi.mock('../../coreengine/journal/writeAudit', () => ({
  writeCoreAuditEvent: vi.fn(async () => undefined),
}))
vi.mock('../../middleware/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({ traceId: 'field-core-integration' })),
}))

import { CoreEngine } from '../../coreengine/coreEngine'
import { boardRoutesWithDependencies } from '../../routes/boards'
import { entitySchemaService } from '../../services/EntitySchemaService'
import { OperationError } from '../../utils/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = '33333333-3333-4333-8333-333333333333'
const typeId = '55555555-5555-4555-8555-555555555555'
const objectFieldId = '77777777-7777-4777-8777-777777777777'
const localFieldId = '88888888-8888-4888-8888-888888888888'
const url = `/api/boards/${boardId}/fields`
const createBody = {
  entity_type_id: typeId,
  key: 'effort',
  name: 'Effort',
  field_type: 'number',
  scope: 'board_membership',
  confirmed: true,
}
const schemaResult = {
  entity_type: {
    id: typeId,
    key: 'task',
    entity_kind: 'system',
    backing_type: 'native_table',
    backing_object_type: 'task',
    schema_version: 2,
  },
  fields: [
    { id: objectFieldId, board_id: null, entity_type_id: typeId },
    { id: localFieldId, board_id: boardId, entity_type_id: typeId },
  ],
  disclosure: { resolved: true },
  storage_present: true,
  mode: 'schema',
}

async function buildApp() {
  const app = Fastify()
  const engine = new CoreEngine()
  await app.register(
    boardRoutesWithDependencies({
      boardService: {
        list: vi.fn(async () => []),
        get: vi.fn(async () => ({ id: boardId, tenantId }) as never),
        listScopes: vi.fn(async () => []),
        getOwnerOptions: vi.fn(async () => ({ initiatives: [], goals: [] })),
      },
      coreEngine: engine,
      entitySchemaService: {
        readSchema: vi.fn(async () => ({
          board_id: boardId,
          entity_types: [schemaResult],
          storage_present: true,
          mode: 'schema',
        })) as never,
        rolloutMode: 'schema',
      },
      authenticate: async (request: FastifyRequest, _reply: FastifyReply) => {
        request.tenantId = tenantId
        request.user = {
          id: userId,
          email: 'boards@example.invalid',
          tenant_id: tenantId,
          role: 'user',
          tenant_role: 'user',
        }
      },
    }),
    { prefix: '/api/boards' }
  )
  return app
}

beforeEach(() => {
  state.actionLogs.clear()
  state.nextLogId = 0
  vi.restoreAllMocks()
  vi.spyOn(entitySchemaService, 'createField').mockResolvedValue(schemaResult as never)
  vi.spyOn(entitySchemaService, 'updateField').mockResolvedValue(schemaResult as never)
  vi.spyOn(entitySchemaService, 'archiveField').mockResolvedValue(schemaResult as never)
})

describe('Board field route through real CoreEngine and executor', () => {
  it.each([
    ['POST', url, createBody, 'createField', 201],
    ['PATCH', `${url}/${objectFieldId}`, { name: 'Hours', confirmed: true }, 'updateField', 200],
    ['POST', `${url}/${localFieldId}/archive`, { confirmed: true }, 'archiveField', 200],
  ] as const)(
    'returns success after %s reaches EntitySchemaService.%s',
    async (method, path, payload, serviceMethod, expectedStatus) => {
      const app = await buildApp()
      try {
        const response = await app.inject({ method, url: path, payload })
        expect(entitySchemaService[serviceMethod]).toHaveBeenCalledTimes(1)
        expect(response.statusCode).toBe(expectedStatus)
        expect(response.json()).toMatchObject({ entity_type: { id: typeId } })
      } finally {
        await app.close()
      }
    }
  )

  it('rejects a changed payload under the same scoped idempotency key', async () => {
    const app = await buildApp()
    try {
      const headers = { 'Idempotency-Key': 'same-key-123' }
      const first = await app.inject({ method: 'POST', url, headers, payload: createBody })
      const changed = await app.inject({
        method: 'POST',
        url,
        headers,
        payload: { ...createBody, name: 'Different effort' },
      })
      expect(entitySchemaService.createField).toHaveBeenCalledTimes(1)
      expect(changed.statusCode).toBe(409)
      expect(changed.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REUSED' } })
      expect(first.statusCode).toBe(201)
    } finally {
      await app.close()
    }
  })

  it('keeps the original service error status after an idempotency replay from JSON', async () => {
    vi.mocked(entitySchemaService.createField).mockRejectedValue(
      new OperationError('Duplicate field', 'CONFLICT', 409)
    )
    const app = await buildApp()
    try {
      const request = {
        method: 'POST' as const,
        url,
        headers: { 'Idempotency-Key': 'error-key-123' },
        payload: createBody,
      }
      const first = await app.inject(request)
      const replay = await app.inject(request)
      expect(entitySchemaService.createField).toHaveBeenCalledTimes(1)
      expect(first.statusCode).toBe(409)
      expect(replay.statusCode).toBe(409)
      expect(replay.json()).toMatchObject({ error: { code: 'CONFLICT' } })
    } finally {
      await app.close()
    }
  })
})
