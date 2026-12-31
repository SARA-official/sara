import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  role: 'admin' as 'admin' | 'user',
  execute: vi.fn(),
  readSchema: vi.fn(),
  readObjectRecord: vi.fn(),
  runQuery: vi.fn(),
  searchRelationTargets: vi.fn(),
  listComments: vi.fn(),
  createComment: vi.fn(),
  assetList: vi.fn(),
  setAsset: vi.fn(),
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    const tenantHeader = request.headers['x-test-tenant']
    request.tenantId = typeof tenantHeader === 'string' ? tenantHeader : 'tenant-a'
    request.tenantRole = mocks.role
    request.user = {
      id: '10000000-0000-4000-8000-000000000001',
      email: 'objects-test@example.invalid',
      tenant_id: request.tenantId,
      tenant_role: mocks.role,
      role: mocks.role,
    }
    const source = request.headers['x-test-source']
    request.source = typeof source === 'string' ? source : 'ui'
  },
  isTenantAdmin: (user?: { tenant_role?: string }) => user?.tenant_role === 'admin',
}))

vi.mock('../middleware/request-context', () => ({
  getRequestActorContext: () => ({ traceId: 'objects-test-trace', source: 'api' }),
}))

vi.mock('../coreengine', () => ({ coreEngine: { execute: mocks.execute } }))
vi.mock('../services/EntitySchemaService', () => ({
  entitySchemaService: { readSchema: mocks.readSchema, rolloutMode: 'schema' },
}))
vi.mock('../services/EntityValueService', () => ({
  entityValueService: {
    readObjectRecord: mocks.readObjectRecord,
    searchRelationTargets: mocks.searchRelationTargets,
  },
}))
vi.mock('../services/BoardQueryService', () => ({
  boardQueryService: { runQuery: mocks.runQuery },
}))
vi.mock('../services/AssetService', () => ({
  assetService: {
    mailboxAccessForUser: vi.fn(),
    list: mocks.assetList,
    setBoardRecordAssetLink: mocks.setAsset,
  },
}))
vi.mock('../services/TaskService', () => ({
  taskService: {
    listBoardRecordComments: mocks.listComments,
    resolveCommentMentionsFromBody: vi.fn(async () => []),
    createBoardRecordComment: mocks.createComment,
  },
}))

import { objectsRoutes } from './objects'

const recordId = '20000000-0000-4000-8000-000000000001'
const typeId = '30000000-0000-4000-8000-000000000001'
const refId = '40000000-0000-4000-8000-000000000001'
const fieldId = '50000000-0000-4000-8000-000000000001'
const boardId = '60000000-0000-4000-8000-000000000001'
const valueId = '70000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000001'

const schema = {
  storage_present: true,
  mode: 'schema',
  board_id: null,
  entity_types: [
    {
      entity_type: {
        id: typeId,
        key: 'contact_card',
        name_singular: 'Contact',
        name_plural: 'Contacts',
        description: null,
        icon: null,
        color: null,
        entity_kind: 'custom',
        backing_type: 'generic_record',
        backing_object_type: null,
        backing_table: null,
        title_field_id: null,
        schema_version: 4,
        status: 'active',
        archived_at: null,
      },
      fields: [],
      disclosure: {
        entity_type_key: 'contact_card',
        resolved: true,
        adapter_table_present: null,
        retired_field_keys: [],
        unavailable_reason: null,
      },
    },
  ],
}

const detail = {
  record: {
    id: recordId,
    entity_type_id: typeId,
    title: 'QA Contact',
    canonical_key: 'qa_contact',
    created_by_type: 'user',
    created_by_id: userId,
    record_version: '3',
    archived_at: null,
  },
  object_ref_present: true,
  object_ref_id: refId,
  storage_present: true,
  mode: 'schema',
  relation_targets: [],
  editable_cells: [
    {
      field_id: fieldId,
      scope: 'object',
      field_type: 'text',
      value: null,
      token: null,
    },
  ],
}

function coreResult(intent: string, result: Record<string, unknown> = {}) {
  return {
    status: 'success',
    execution: { status: 'executed' },
    data: [{ type: `${intent}.result`, ...result }],
    errors: [],
    trace_id: 'objects-test-trace',
  }
}

async function app() {
  const fastify = Fastify()
  await fastify.register(objectsRoutes, { prefix: '/api/objects' })
  return fastify
}

describe('objectsRoutes', () => {
  beforeEach(() => {
    mocks.role = 'admin'
    mocks.execute.mockReset()
    mocks.readSchema.mockReset().mockResolvedValue(schema)
    mocks.readObjectRecord.mockReset().mockResolvedValue(detail)
    mocks.runQuery.mockReset().mockResolvedValue({
      storage_present: true,
      mode: 'schema',
      board_id: null,
      rows: [],
      has_more: false,
      next_cursor: null,
    })
    mocks.searchRelationTargets.mockReset().mockResolvedValue([])
    mocks.listComments.mockReset().mockResolvedValue([])
    mocks.createComment.mockReset()
    mocks.assetList.mockReset()
    mocks.setAsset.mockReset()
  })

  it('reads the tenant object catalog without inventing a Board scope', async () => {
    const fastify = await app()
    const response = await fastify.inject({ method: 'GET', url: '/api/objects/types' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ read_state: 'loaded', data: { board_id: null } })
    expect(mocks.readSchema).toHaveBeenCalledWith({ tenantId: 'tenant-a', boardId: null })
    await fastify.close()
  })

  it('denies object schema writes to non-admins and non-human callers', async () => {
    const fastify = await app()
    mocks.role = 'user'
    const nonAdmin = await fastify.inject({
      method: 'POST',
      url: '/api/objects/types',
      headers: { 'Idempotency-Key': 'object-type-create-001' },
      payload: {
        key: 'custom_contact',
        name_singular: 'Contact',
        name_plural: 'Contacts',
        expected_schema_version: 0,
        confirmed: true,
      },
    })
    expect(nonAdmin.statusCode).toBe(403)

    mocks.role = 'admin'
    const agent = await fastify.inject({
      method: 'POST',
      url: '/api/objects/types',
      headers: { 'Idempotency-Key': 'object-type-create-002', 'x-test-source': 'chat' },
      payload: {
        key: 'custom_contact',
        name_singular: 'Contact',
        name_plural: 'Contacts',
        expected_schema_version: 0,
        confirmed: true,
      },
    })
    expect(agent.statusCode).toBe(403)
    expect(mocks.execute).not.toHaveBeenCalled()
    await fastify.close()
  })

  it('executes confirmed object type rename and archive with the observed schema version', async () => {
    const fastify = await app()
    mocks.execute
      .mockResolvedValueOnce(
        coreResult('boards.entity_types.update', { entity_type: { id: typeId } })
      )
      .mockResolvedValueOnce(
        coreResult('boards.entity_types.archive', { entity_type: { id: typeId } })
      )
    const update = await fastify.inject({
      method: 'PATCH',
      url: `/api/objects/types/${typeId}`,
      headers: { 'Idempotency-Key': 'object-type-update-001' },
      payload: { name_singular: 'Client', expected_schema_version: 4, confirmed: true },
    })
    expect(update.statusCode).toBe(200)
    const archive = await fastify.inject({
      method: 'POST',
      url: `/api/objects/types/${typeId}/archive`,
      headers: { 'Idempotency-Key': 'object-type-archive-001' },
      payload: { expected_schema_version: 4, confirmed: true },
    })
    expect(archive.statusCode).toBe(200)
    expect(mocks.execute.mock.calls.map((call) => call[0]?.raw_intent)).toEqual([
      {
        intent: 'boards.entity_types.update',
        payload: {
          entity_type_id: typeId,
          name_singular: 'Client',
          expected_schema_version: 4,
          confirmed: true,
        },
      },
      {
        intent: 'boards.entity_types.archive',
        payload: { entity_type_id: typeId, expected_schema_version: 4, confirmed: true },
      },
    ])
    await fastify.close()
  })

  it('accepts only a boardless, object-scoped query and derives tenant authority from auth', async () => {
    const fastify = await app()
    const query = {
      scope: { entity_type_key: 'contact_card', board_id: null },
      filter: null,
      sort: [],
      projection: { row_mode: 'projected', fields: [{ scope: 'object', field_id: fieldId }] },
    }
    const response = await fastify.inject({
      method: 'POST',
      url: '/api/objects/types/contact_card/query',
      headers: { 'x-test-tenant': 'tenant-b' },
      payload: { query },
    })
    expect(response.statusCode).toBe(200)
    expect(mocks.runQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-b',
        query,
        principal: expect.objectContaining({ id: userId }),
      })
    )

    const boardScope = await fastify.inject({
      method: 'POST',
      url: '/api/objects/types/contact_card/query',
      payload: {
        query: { ...query, scope: { entity_type_key: 'contact_card', board_id: boardId } },
      },
    })
    expect(boardScope.statusCode).toBe(400)

    const membershipProjection = await fastify.inject({
      method: 'POST',
      url: '/api/objects/types/contact_card/query',
      payload: {
        query: {
          ...query,
          projection: {
            row_mode: 'projected',
            fields: [{ scope: 'board_membership', field_id: fieldId }],
          },
        },
      },
    })
    expect(membershipProjection.statusCode).toBe(400)
    await fastify.close()
  })

  it('creates an object record through the canonical intent without a Board or confirmation flag', async () => {
    const fastify = await app()
    mocks.execute.mockResolvedValue(
      coreResult('boards.records.create', {
        record: detail.record,
        object_ref_present: true,
        object_ref_id: refId,
      })
    )
    const response = await fastify.inject({
      method: 'POST',
      url: '/api/objects/types/contact_card/records',
      headers: { 'Idempotency-Key': 'object-record-create-001' },
      payload: { title: 'QA record', expected_schema_version: 4 },
    })
    expect(response.statusCode).toBe(201)
    expect(mocks.execute.mock.calls[0]?.[0]).toMatchObject({
      tenant_id: 'tenant-a',
      raw_intent: {
        intent: 'boards.records.create',
        payload: { entity_type_id: typeId, title: 'QA record', expected_schema_version: 4 },
      },
    })
    expect(
      (mocks.execute.mock.calls[0]?.[0] as { raw_intent: { payload: Record<string, unknown> } })
        .raw_intent.payload
    ).not.toHaveProperty('confirmed')
    await fastify.close()
  })

  it('requires the observed schema and cell CAS values for an object field write', async () => {
    const fastify = await app()
    const expected = { value_id: valueId, value_revision: '9' }
    mocks.execute.mockResolvedValue(
      coreResult('boards.values.set', {
        scope: 'object',
        field_id: fieldId,
        field_key: 'email',
        field_type: 'text',
        value_id: valueId,
        outcome: 'set',
        option_keys: [],
        storage_present: true,
        mode: 'schema',
      })
    )
    const response = await fastify.inject({
      method: 'PUT',
      url: `/api/objects/records/${recordId}/values/${fieldId}`,
      headers: { 'Idempotency-Key': 'object-cell-write-001' },
      payload: { expected_schema_version: 4, expected, value: { text: 'new@example.invalid' } },
    })
    expect(response.statusCode).toBe(200)
    expect(mocks.execute.mock.calls[0]?.[0]).toMatchObject({
      tenant_id: 'tenant-a',
      raw_intent: {
        intent: 'boards.values.set',
        payload: {
          object_ref_id: refId,
          field_id: fieldId,
          expected_schema_version: 4,
          expected,
          value: { text: 'new@example.invalid' },
        },
      },
    })
    const missingToken = await fastify.inject({
      method: 'PUT',
      url: `/api/objects/records/${recordId}/values/${fieldId}`,
      payload: { expected_schema_version: 4, value: { text: 'new@example.invalid' } },
    })
    expect(missingToken.statusCode).toBe(400)
    await fastify.close()
  })

  it.each([
    { payload: undefined, effect: 'include' },
    { payload: { effect: 'exclude' }, effect: 'exclude' },
  ])(
    'routes Board membership effect $effect through the existing intent',
    async ({ payload, effect }) => {
      const fastify = await app()
      mocks.execute.mockResolvedValue(
        coreResult('boards.memberships.explicit.set', {
          membership: { id: 'membership-id' },
          changed: true,
        })
      )
      const response = await fastify.inject({
        method: 'POST',
        url: `/api/objects/records/${recordId}/boards/${boardId}`,
        payload,
      })
      expect(response.statusCode).toBe(200)
      expect(mocks.execute.mock.calls[0]?.[0]).toMatchObject({
        raw_intent: {
          intent: 'boards.memberships.explicit.set',
          payload: {
            object_ref_id: refId,
            record_id: recordId,
            board_id: boardId,
            effect,
          },
        },
      })
      await fastify.close()
    }
  )

  it('clears manual Board membership using the record object reference', async () => {
    const fastify = await app()
    mocks.execute.mockResolvedValue(
      coreResult('boards.memberships.explicit.clear', { membership: null, changed: true })
    )
    const response = await fastify.inject({
      method: 'DELETE',
      url: `/api/objects/records/${recordId}/boards/${boardId}`,
    })
    expect(response.statusCode).toBe(200)
    expect(mocks.readObjectRecord).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      recordId,
      requesterKind: 'human',
      principalId: userId,
    })
    expect(mocks.execute.mock.calls[0]?.[0]).toMatchObject({
      raw_intent: {
        intent: 'boards.memberships.explicit.clear',
        payload: { object_ref_id: refId, record_id: recordId, board_id: boardId },
      },
    })
    expect(response.json()).toEqual({ membership: null, changed: true })
    await fastify.close()
  })

  it('denies Board membership clearing by an agent before reading the record', async () => {
    const fastify = await app()
    const response = await fastify.inject({
      method: 'DELETE',
      url: `/api/objects/records/${recordId}/boards/${boardId}`,
      headers: { 'x-test-source': 'agent' },
    })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({ error: { code: 'POLICY_VIOLATION' } })
    expect(mocks.readObjectRecord).not.toHaveBeenCalled()
    expect(mocks.execute).not.toHaveBeenCalled()
    await fastify.close()
  })
})
