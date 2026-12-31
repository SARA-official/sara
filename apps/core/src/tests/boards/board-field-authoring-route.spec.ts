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
  getRequestActorContext: vi.fn(() => ({ traceId: 'board-field-route' })),
}))

import type { CoreEngineResult } from '../../coreengine'
import { boardRoutesWithDependencies } from '../../routes/boards'
import { OperationError } from '../../utils/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = '33333333-3333-4333-8333-333333333333'
const otherBoardId = '44444444-4444-4444-8444-444444444444'
const taskTypeId = '55555555-5555-4555-8555-555555555555'
const otherTypeId = '66666666-6666-4666-8666-666666666666'
const objectFieldId = '77777777-7777-4777-8777-777777777777'
const localFieldId = '88888888-8888-4888-8888-888888888888'
const otherBoardFieldId = '99999999-9999-4999-8999-999999999999'
const otherTypeFieldId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const baseUrl = `/api/boards/${boardId}/fields`

const task = {
  entity_type: {
    id: taskTypeId,
    key: 'task',
    entity_kind: 'system',
    backing_type: 'native_table',
    backing_object_type: 'task',
  },
  disclosure: { resolved: true },
  fields: [
    {
      id: objectFieldId,
      board_id: null,
      entity_type_id: taskTypeId,
      scope: 'object',
      field_type: 'text',
      is_system: false,
      writable: true,
      archived_at: null,
      retired_in_schema_version: null,
    },
    {
      id: localFieldId,
      board_id: boardId,
      entity_type_id: taskTypeId,
      scope: 'board_membership',
      field_type: 'status',
      is_system: false,
      writable: true,
      archived_at: null,
      retired_in_schema_version: null,
    },
  ],
}
const schema = {
  storage_present: true,
  mode: 'schema',
  board_id: boardId,
  entity_types: [
    task,
    {
      entity_type: { id: otherTypeId, key: 'invoice', entity_kind: 'custom' },
      fields: [{ id: otherTypeFieldId }],
      disclosure: { resolved: true },
    },
  ],
}
const createBody = {
  entity_type_id: taskTypeId,
  key: 'effort',
  name: 'Effort',
  field_type: 'number',
  scope: 'board_membership',
  confirmed: true,
}
const resultData = {
  entity_type: task.entity_type,
  fields: task.fields,
  disclosure: task.disclosure,
  storage_present: true,
  mode: 'schema',
}

function coreResult(
  intent: string,
  options: { error?: OperationError; status?: CoreEngineResult['status']; executed?: boolean } = {}
): CoreEngineResult {
  const error = options.error
  const executed = options.executed ?? !error
  return {
    status: options.status ?? (error ? 'failed' : 'success'),
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: error?.message ?? 'ok',
    gate: 'confirm',
    data: executed ? [{ type: `${intent}.result`, ...resultData }] : [],
    anchors: { last_entity_refs: [] },
    schema_version: 'test',
    schema_hash: 'test',
    execution: { status: executed ? 'executed' : 'noop', mutation_count: executed ? 1 : 0 },
    system_actions: [],
    links: [],
    errors: error ? [{ code: 'EXECUTION_ERROR', message: error.message, details: error }] : [],
    trace_id: 'board-field-route-test',
  } as CoreEngineResult
}

async function buildApp(
  options: {
    authenticated?: boolean
    source?: 'chat' | 'agent'
    boardPresent?: boolean
    schema?: unknown
    readError?: OperationError
    result?: CoreEngineResult
  } = {}
) {
  const execute = vi.fn(
    async (command: {
      raw_intent: { intent: string; payload: Record<string, unknown> }
      idempotency_key?: string
    }) => options.result ?? coreResult(command.raw_intent.intent)
  )
  const get = vi.fn(async () =>
    options.boardPresent === false ? null : ({ id: boardId, tenantId } as never)
  )
  const readSchema = vi.fn(async () => {
    if (options.readError) throw options.readError
    return (options.schema ?? schema) as never
  })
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
        get,
        listScopes: vi.fn(async () => []),
        getOwnerOptions: vi.fn(async () => ({ initiatives: [], goals: [] })),
      },
      coreEngine: { execute: execute as never },
      entitySchemaService: { readSchema, rolloutMode: 'schema' },
      authenticate,
    }),
    { prefix: '/api/boards' }
  )
  return { app, execute, get, readSchema }
}

describe('native Task Board field authoring HTTP boundary', () => {
  it('creates a Board-local field with server-owned tenant, actor, Task type and URL Board', async () => {
    const { app, execute, get, readSchema } = await buildApp()
    const response = await app.inject({ method: 'POST', url: baseUrl, payload: createBody })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toEqual(resultData)
    expect(get).toHaveBeenCalledWith(boardId, tenantId)
    expect(readSchema).toHaveBeenCalledWith({ tenantId, boardId })
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'ui',
        lane: 'execution',
        tenant_id: tenantId,
        actor: { type: 'user', id: userId },
        raw_intent: {
          intent: 'boards.fields.create',
          payload: { ...createBody, board_id: boardId },
        },
      }),
      expect.objectContaining({ authenticatedTenantId: tenantId })
    )
    await app.close()
  })

  it('creates an object field with null Board binding', async () => {
    const { app, execute } = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: baseUrl,
      payload: { ...createBody, scope: 'object' },
    })
    expect(response.statusCode).toBe(201)
    expect(execute.mock.calls[0][0].raw_intent.payload.board_id).toBeNull()
    await app.close()
  })

  it('forwards the same authenticated, Board-scoped idempotency key on an exact replay', async () => {
    const { app, execute } = await buildApp()
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await app.inject({
        method: 'POST',
        url: baseUrl,
        headers: { 'Idempotency-Key': 'field-create-1' },
        payload: createBody,
      })
      expect(response.statusCode).toBe(201)
    }
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute.mock.calls[0][0].idempotency_key).toBe(
      `boards.fields.create:${userId}:${boardId}:field-create-1`
    )
    expect(execute.mock.calls[1][0].idempotency_key).toBe(execute.mock.calls[0][0].idempotency_key)
    await app.close()
  })

  it('replaces options only through the confirmed, schema-versioned Board-local lane route', async () => {
    const { app, execute, readSchema } = await buildApp()
    const body = {
      expected_schema_version: 7,
      options: [{ key: 'backlog', label: 'Backlog', sort_order: 0, is_default: true }],
      confirmed: true,
    }
    const response = await app.inject({
      method: 'PUT',
      url: `${baseUrl}/${localFieldId}/options`,
      headers: { 'Idempotency-Key': 'lane-options-1' },
      payload: body,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual(resultData)
    expect(readSchema).toHaveBeenCalledWith({ tenantId, boardId })
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'ui',
        lane: 'execution',
        tenant_id: tenantId,
        actor: { type: 'user', id: userId },
        raw_intent: {
          intent: 'boards.field_options.replace',
          payload: { field_id: localFieldId, ...body },
        },
        idempotency_key: `boards.field_options.replace:${userId}:${boardId}:lane-options-1`,
      }),
      expect.objectContaining({ authenticatedTenantId: tenantId })
    )
    await app.close()
  })

  it.each([
    ['object-scoped field', { scope: 'object', board_id: null }],
    ['native field', { is_system: true }],
    ['read-only field', { writable: false }],
    ['retired field', { retired_in_schema_version: 2 }],
    ['unsupported field type', { field_type: 'number' }],
  ])('refuses option replacement for a %s before CoreEngine', async (_label, patch) => {
    const invalidSchema = {
      ...schema,
      entity_types: [
        {
          ...task,
          fields: task.fields.map((field) =>
            field.id === localFieldId ? { ...field, ...patch } : field
          ),
        },
      ],
    }
    const { app, execute } = await buildApp({ schema: invalidSchema })
    const response = await app.inject({
      method: 'PUT',
      url: `${baseUrl}/${localFieldId}/options`,
      payload: {
        expected_schema_version: 7,
        options: [{ key: 'backlog', label: 'Backlog' }],
        confirmed: true,
      },
    })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it.each([
    [
      'missing schema version',
      { options: [{ key: 'backlog', label: 'Backlog' }], confirmed: true },
    ],
    [
      'missing confirmation',
      { expected_schema_version: 7, options: [{ key: 'backlog', label: 'Backlog' }] },
    ],
    [
      'client tenant authority',
      {
        expected_schema_version: 7,
        options: [{ key: 'backlog', label: 'Backlog' }],
        confirmed: true,
        tenant_id: tenantId,
      },
    ],
  ])('rejects option replacement with %s before CoreEngine', async (_label, payload) => {
    const { app, execute } = await buildApp()
    const response = await app.inject({
      method: 'PUT',
      url: `${baseUrl}/${localFieldId}/options`,
      payload,
    })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it.each([
    [
      'boards.fields.create',
      'POST',
      baseUrl,
      { ...createBody, board_id: boardId },
      createBody,
      { ...createBody, name: 'Changed' },
      201,
    ],
    [
      'boards.fields.update',
      'PATCH',
      `${baseUrl}/${objectFieldId}`,
      { field_id: objectFieldId, name: 'Hours', confirmed: true },
      { name: 'Hours', confirmed: true },
      { name: 'Changed', confirmed: true },
      200,
    ],
    [
      'boards.fields.archive',
      'POST',
      `${baseUrl}/${localFieldId}/archive`,
      { field_id: localFieldId, confirmed: true },
      { confirmed: true },
      { confirmed: true },
      200,
    ],
  ] as const)(
    'rejects a changed %s payload under the same idempotency key',
    async (intent, method, firstUrl, firstPayload, firstBody, changedPayload, successStatus) => {
      const stored = {
        ...coreResult(intent),
        plan: { intent, actions: [{ type: intent, payload: firstPayload }] },
      } as CoreEngineResult
      const { app, execute } = await buildApp({ result: stored })
      const headers = { 'Idempotency-Key': 'same-key-123' }
      const first = await app.inject({ method, url: firstUrl, headers, payload: firstBody })
      const changed = await app.inject({
        method,
        url: intent === 'boards.fields.archive' ? `${baseUrl}/${objectFieldId}/archive` : firstUrl,
        headers,
        payload: changedPayload,
      })
      expect(first.statusCode).toBe(successStatus)
      expect(changed.statusCode).toBe(409)
      expect(changed.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REUSED' } })
      expect(execute).toHaveBeenCalledTimes(2)
      await app.close()
    }
  )

  it('rejects an invalid idempotency header before CoreEngine', async () => {
    const { app, execute } = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: baseUrl,
      headers: { 'Idempotency-Key': 'short' },
      payload: createBody,
    })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it.each([
    ['a foreign entity type', { ...createBody, entity_type_id: otherTypeId }],
    ['a foreign Board ID', { ...createBody, board_id: otherBoardId }],
    ['an object field bound to a Board', { ...createBody, scope: 'object', board_id: boardId }],
    ['a missing confirmation', { ...createBody, confirmed: undefined }],
    ['false confirmation', { ...createBody, confirmed: false }],
    ['an invalid type', { ...createBody, field_type: 'currency' }],
    ['an extra tenant ID', { ...createBody, tenant_id: tenantId }],
  ])('rejects %s before CoreEngine', async (_label, payload) => {
    const { app, execute } = await buildApp()
    const response = await app.inject({ method: 'POST', url: baseUrl, payload })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it.each([
    [
      'PATCH',
      `${baseUrl}/${objectFieldId}`,
      { name: 'Hours', confirmed: true },
      'boards.fields.update',
    ],
    ['POST', `${baseUrl}/${localFieldId}/archive`, { confirmed: true }, 'boards.fields.archive'],
    [
      'PUT',
      `${baseUrl}/${localFieldId}/options`,
      {
        expected_schema_version: 7,
        options: [{ key: 'backlog', label: 'Backlog' }],
        confirmed: true,
      },
      'boards.field_options.replace',
    ],
  ] as const)(
    'executes %s field intent through the bound Task schema',
    async (method, url, payload, intent) => {
      const { app, execute } = await buildApp()
      const response = await app.inject({ method, url, payload })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual(resultData)
      expect(execute.mock.calls[0][0].raw_intent).toEqual({
        intent,
        payload: {
          ...payload,
          field_id: intent === 'boards.fields.update' ? objectFieldId : localFieldId,
        },
      })
      await app.close()
    }
  )

  it.each([otherBoardFieldId, otherTypeFieldId])(
    'refuses a field outside the URL Board Task schema: %s',
    async (fieldId) => {
      // Inject a read that wrongly includes both foreign records. The route still binds the field
      // to the Task type and URL Board before it sends a field-id-only update/archive intent.
      const unfilteredSchema = {
        ...schema,
        entity_types: [
          {
            ...task,
            fields: [
              ...task.fields,
              { id: otherBoardFieldId, board_id: otherBoardId, entity_type_id: taskTypeId },
              { id: otherTypeFieldId, board_id: null, entity_type_id: otherTypeId },
            ],
          },
        ],
      }
      for (const [method, url, payload] of [
        ['PATCH', `${baseUrl}/${fieldId}`, { name: 'No', confirmed: true }],
        ['POST', `${baseUrl}/${fieldId}/archive`, { confirmed: true }],
      ] as const) {
        const { app, execute } = await buildApp({ schema: unfilteredSchema })
        const response = await app.inject({ method, url, payload })
        expect(response.statusCode).toBe(404)
        expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
        expect(execute).not.toHaveBeenCalled()
        await app.close()
      }
    }
  )

  it.each([
    ['POST', baseUrl, createBody],
    ['PATCH', `${baseUrl}/${objectFieldId}`, { name: 'No', confirmed: true }],
    ['POST', `${baseUrl}/${objectFieldId}/archive`, { confirmed: true }],
  ] as const)('requires authentication for %s %s', async (method, url, payload) => {
    const { app, execute, get } = await buildApp({ authenticated: false })
    const response = await app.inject({ method, url, payload })
    expect(response.statusCode).toBe(401)
    expect(execute).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
    await app.close()
  })

  it.each(['chat', 'agent'] as const)('refuses %s callers before schema access', async (source) => {
    const { app, execute, readSchema } = await buildApp({ source })
    const response = await app.inject({ method: 'POST', url: baseUrl, payload: createBody })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({ error: { code: 'POLICY_VIOLATION' } })
    expect(readSchema).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it.each(['chat', 'agent'] as const)(
    'refuses %s option authors before schema access',
    async (source) => {
      const { app, execute, readSchema } = await buildApp({ source })
      const response = await app.inject({
        method: 'PUT',
        url: `${baseUrl}/${localFieldId}/options`,
        payload: {
          expected_schema_version: 7,
          options: [{ key: 'backlog', label: 'Backlog' }],
          confirmed: true,
        },
      })
      expect(response.statusCode).toBe(403)
      expect(response.json()).toMatchObject({ error: { code: 'POLICY_VIOLATION' } })
      expect(readSchema).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      await app.close()
    }
  )

  it('requires authentication for lane option replacement before Board lookup', async () => {
    const { app, execute, get } = await buildApp({ authenticated: false })
    const response = await app.inject({
      method: 'PUT',
      url: `${baseUrl}/${localFieldId}/options`,
      payload: {
        expected_schema_version: 7,
        options: [{ key: 'backlog', label: 'Backlog' }],
        confirmed: true,
      },
    })
    expect(response.statusCode).toBe(401)
    expect(execute).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns 404 when the URL Board is absent in the tenant', async () => {
    const { app, execute, readSchema } = await buildApp({ boardPresent: false })
    const response = await app.inject({ method: 'POST', url: baseUrl, payload: createBody })
    expect(response.statusCode).toBe(404)
    expect(readSchema).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('rejects a malformed Board or field URL with 400', async () => {
    for (const [method, url, payload] of [
      ['POST', '/api/boards/not-a-uuid/fields', createBody],
      ['PATCH', `${baseUrl}/not-a-uuid`, { name: 'No', confirmed: true }],
    ] as const) {
      const { app, execute } = await buildApp()
      const response = await app.inject({ method, url, payload })
      expect(response.statusCode).toBe(400)
      expect(execute).not.toHaveBeenCalled()
      await app.close()
    }
  })

  it.each([
    [new OperationError('Duplicate key', 'CONFLICT', 409), 409],
    [new OperationError('Authoring refused', 'POLICY_VIOLATION', 403), 403],
    [new OperationError('Field missing', 'NOT_FOUND', 404), 404],
    [new OperationError('Schema mode off', 'FEATURE_DISABLED', 503), 503],
    [new OperationError('Storage absent', 'SCHEMA_STORAGE_ABSENT', 503), 503],
  ])('preserves CoreEngine service error status %s', async (error, status) => {
    const { app } = await buildApp({ result: coreResult('boards.fields.create', { error }) })
    const response = await app.inject({ method: 'POST', url: baseUrl, payload: createBody })
    expect(response.statusCode).toBe(status)
    expect(response.json()).toMatchObject({
      error: { code: error.code, message: error.message },
      trace_id: 'board-field-route-test',
    })
    await app.close()
  })

  it.each([
    ['POLICY_VIOLATION', 403],
    ['NOT_FOUND', 404],
    ['CONFLICT', 409],
    ['FEATURE_DISABLED', 503],
  ] as const)('preserves a replayed %s error after JSON serialization', async (code, status) => {
    const error = new OperationError('Stored failure', code, status)
    const result = coreResult('boards.fields.create', { error })
    result.errors[0].details = JSON.parse(JSON.stringify(error))
    const { app } = await buildApp({ result })
    const response = await app.inject({ method: 'POST', url: baseUrl, payload: createBody })
    expect(response.statusCode).toBe(status)
    expect(response.json()).toMatchObject({ error: { code } })
    await app.close()
  })

  it('returns 503 for absent schema storage before executing an intent', async () => {
    const { app, execute } = await buildApp({ schema: { ...schema, storage_present: false } })
    const response = await app.inject({ method: 'POST', url: baseUrl, payload: createBody })
    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({ error: { code: 'SCHEMA_STORAGE_ABSENT' } })
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns 503 when the native Task schema cannot resolve', async () => {
    const { app, execute } = await buildApp({ schema: { ...schema, entity_types: [] } })
    const response = await app.inject({ method: 'POST', url: baseUrl, payload: createBody })
    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({ error: { code: 'TASK_ENTITY_SCHEMA_UNAVAILABLE' } })
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('maps schema-read rollout refusal to 503', async () => {
    const { app, execute } = await buildApp({
      readError: new OperationError('Schema mode off', 'FEATURE_DISABLED', 503),
    })
    const response = await app.inject({ method: 'POST', url: baseUrl, payload: createBody })
    expect(response.statusCode).toBe(503)
    expect(execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('treats a successful noop as an error, never a field write', async () => {
    const { app } = await buildApp({
      result: coreResult('boards.fields.create', { executed: false }),
    })
    const response = await app.inject({ method: 'POST', url: baseUrl, payload: createBody })
    expect(response.statusCode).toBe(500)
    expect(response.json()).toMatchObject({ error: { code: 'BOARD_MUTATION_ERROR' } })
    await app.close()
  })

  it('treats a missing schema result as a server error', async () => {
    const result = { ...coreResult('boards.fields.create'), data: [] } as CoreEngineResult
    const { app } = await buildApp({ result })
    const response = await app.inject({ method: 'POST', url: baseUrl, payload: createBody })
    expect(response.statusCode).toBe(500)
    expect(response.json()).toMatchObject({ error: { code: 'BOARD_FIELD_RESULT_MISSING' } })
    await app.close()
  })

  it('maps an in-progress idempotency replay to 409', async () => {
    const result = {
      ...coreResult('boards.fields.create', { executed: false }),
      errors: [{ code: 'IDEMPOTENCY_IN_PROGRESS', message: 'Still processing' }],
    } as CoreEngineResult
    const { app } = await buildApp({ result })
    const response = await app.inject({ method: 'POST', url: baseUrl, payload: createBody })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_IN_PROGRESS' } })
    await app.close()
  })
})
