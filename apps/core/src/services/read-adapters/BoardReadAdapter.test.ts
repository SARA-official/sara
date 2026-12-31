import { describe, expect, it, vi } from 'vitest'
import type { BoardQueryResultResponse } from '@sara/contracts'

import {
  canonicalAgentToolSchemas,
  compileProviderSafeJsonSchema,
} from '../../ai-employees/canonical/tools/schemas'
import type { BoardRecordValueReader } from './BoardRecordReadValues'
import type { CanonicalBoard } from '../BoardService'
import { BoardQueryCompileError } from '../BoardQueryCompiler'
import type { TenantContext } from '../TenantAccessService'
import { ReadAdapterRequestError } from './ReadAdapter'
import {
  BoardReadAdapter,
  type BoardReadDirectory,
  type BoardReadQueryService,
  type BoardReadSchema,
  type BoardReadTenantAccess,
  type BoardWorkspaceReadInput,
} from './BoardReadAdapter'

// These adapter unit cases use injected ports and never read the process database configuration.
vi.mock('../../config/env', () => ({ env: {} }))

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const USER_ID = '10000000-0000-4000-8000-000000000001'
const BOARD_ID = '20000000-0000-4000-8000-000000000001'
const ENTITY_TYPE_ID = '30000000-0000-4000-8000-000000000001'
const RECORD_ID = '40000000-0000-4000-8000-000000000001'
const REQUIRED_FIELD_ID = '50000000-0000-4000-8000-000000000001'

function board(id = BOARD_ID, overrides: Record<string, unknown> = {}): CanonicalBoard {
  return {
    id,
    tenant_id: TENANT_ID,
    name: 'Launch work',
    description: 'Launch records',
    owner_type: 'none',
    initiative_id: null,
    initiative_name: null,
    goal_id: null,
    goal_title: null,
    hat_id: null,
    primary_entity_type_id: null,
    default_view_id: null,
    version: '3',
    capabilities: {
      entity_schema_read: true,
      object_query: true,
      object_count: true,
      saved_views: true,
    },
    object_count: 4,
    archived_at: null,
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-02T00:00:00.000Z',
    ...overrides,
  } as CanonicalBoard
}

function input(overrides: Partial<BoardWorkspaceReadInput> = {}): BoardWorkspaceReadInput {
  return {
    domain: 'board',
    tenantId: TENANT_ID,
    userId: USER_ID,
    answerContract: 'list',
    readMode: 'query_page',
    boardId: BOARD_ID,
    filter: {
      kind: 'condition',
      field_key: 'title',
      field_type: 'text',
      operator: 'contains',
      value: 'launch',
    },
    sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: 'last' }],
    count: 2,
    ...overrides,
  }
}

function tenantContext(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    tenantId: TENANT_ID,
    tenantRole: 'admin',
    isPlatformAdmin: true,
    memberships: [{ tenant_id: TENANT_ID, tenant_name: 'Workspace', role: 'admin' }],
    ...overrides,
  }
}

function customSchema() {
  return {
    storage_present: true,
    mode: 'schema',
    board_id: BOARD_ID,
    entity_types: [
      {
        entity_type: {
          id: ENTITY_TYPE_ID,
          key: 'custom_entity',
          name_singular: 'Record',
          name_plural: 'Records',
          description: null,
          icon: null,
          color: null,
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: null,
          backing_table: null,
          title_field_id: null,
          schema_version: 1,
          status: 'active',
          archived_at: null,
        },
        fields: [],
        disclosure: {
          entity_type_key: 'custom_entity',
          resolved: true,
          adapter_table_present: null,
          retired_field_keys: [],
          unavailable_reason: null,
        },
      },
    ],
  } as const
}

function schemaWithRequiredField(readable = true) {
  const schema = customSchema()
  return {
    ...schema,
    entity_types: schema.entity_types.map((entry) => ({
      ...entry,
      fields: [
        {
          id: REQUIRED_FIELD_ID,
          entity_type_id: ENTITY_TYPE_ID,
          board_id: null,
          key: 'reference',
          name: 'Reference',
          description: null,
          field_type: 'text',
          scope: 'object',
          is_system: false,
          native_column: null,
          is_required: true,
          is_unique: false,
          default_value: null,
          validation_json: {},
          config_json: {},
          sort_order: 0,
          introduced_in_schema_version: 1,
          retired_in_schema_version: null,
          archived_at: null,
          readable,
          writable: true,
          options: [],
        },
      ],
    })),
  } as unknown as ReturnType<typeof customSchema>
}

function queryResult(overrides: Record<string, unknown> = {}): BoardQueryResultResponse {
  return {
    storage_present: true,
    mode: 'schema' as const,
    entity_type_key: 'custom_entity',
    board_id: BOARD_ID,
    rows: [{ object_ref_id: RECORD_ID, record_id: 'record-1', title: 'Launch plan' }],
    has_more: false,
    next_cursor: null,
    page_size: 2,
    ...overrides,
  } as BoardQueryResultResponse
}

function projectedAuditResult(
  value: unknown,
  overrides: Record<string, unknown> = {}
): BoardQueryResultResponse {
  return {
    storage_present: true,
    mode: 'schema' as const,
    entity_type_key: 'custom_entity',
    board_id: BOARD_ID,
    row_mode: 'projected' as const,
    fields: [],
    rows: [
      {
        object_ref_id: RECORD_ID,
        record_id: RECORD_ID,
        cells: { [REQUIRED_FIELD_ID]: value },
      },
    ],
    has_more: false,
    next_cursor: null,
    page_size: 2,
    ...overrides,
  } as BoardQueryResultResponse
}

function harness(options: {
  boards?: CanonicalBoard[]
  context?: TenantContext
  contextError?: Error
  schema?: ReturnType<typeof customSchema>
  queryResult?: ReturnType<typeof queryResult>
  queryError?: Error
  values?: BoardRecordValueReader
} = {}) {
  const tenantAccess: BoardReadTenantAccess = {
    resolveTenantContext: vi.fn().mockImplementation(async () => {
      if (options.contextError) throw options.contextError
      return options.context ?? tenantContext()
    }),
  }
  const boards: BoardReadDirectory = {
    list: vi.fn().mockResolvedValue(options.boards ?? [board()]),
  }
  const schemas: BoardReadSchema = {
    readSchema: vi.fn().mockResolvedValue(options.schema ?? customSchema()),
  }
  const queries: BoardReadQueryService = {
    runQuery: vi.fn().mockImplementation(async () => {
      if (options.queryError) throw options.queryError
      return options.queryResult ?? queryResult()
    }),
  }
  return {
    adapter: new BoardReadAdapter(tenantAccess, boards, schemas, queries, options.values),
    tenantAccess,
    boards,
    schemas,
    queries,
  }
}

describe('BoardReadAdapter authority and query path', () => {
  it('reads and continues exact field definitions on an empty visible Board without querying records', async () => {
    const schema = schemaWithRequiredField()
    const firstField = schema.entity_types[0]!.fields[0]!
    const h = harness({ boards: [board(BOARD_ID, { object_count: 0, primary_entity_type_id: ENTITY_TYPE_ID })],
      schema: { ...schema, entity_types: [{ ...schema.entity_types[0]!, fields: [firstField,
        { ...firstField, id: RECORD_ID, name: 'Second field', is_required: false }] }] } as any })
    const request = input({ readMode: 'schema', filter: undefined, sort: undefined, count: 1 })
    const first = await h.adapter.read(request)
    expect(first.records).toMatchObject([{ id: REQUIRED_FIELD_ID, name: 'Reference', entity: 'board_field' }])
    expect(first.meta.coverage.has_more).toBe(true)
    const next = await h.adapter.read({ ...request, cursor: first.meta.continuation.token! })
    expect(next.records).toMatchObject([{ id: RECORD_ID, name: 'Second field' }])
    expect(next.meta.coverage.has_more).toBe(false)
    expect(next.meta.coverage.predicate_exhausted).toBe(false)
    expect(h.queries.runQuery).not.toHaveBeenCalled()
    expect(h.schemas.readSchema).toHaveBeenCalledWith({ tenantId: TENANT_ID, boardId: BOARD_ID,
      entityTypeIds: [ENTITY_TYPE_ID] })
    await expect(h.adapter.read({ ...request, boardId: USER_ID })).rejects.toMatchObject({ code: 'not_found' })
    await expect(h.adapter.read({ ...request, userId: RECORD_ID, cursor: first.meta.continuation.token! })).rejects.toBeInstanceOf(ReadAdapterRequestError)
    await expect(h.adapter.read({ ...request, readMode: 'audit', cursor: first.meta.continuation.token! })).rejects.toBeInstanceOf(ReadAdapterRequestError)
  })

  it('keeps schema reads behind membership, exact tenant, Board visibility and disclosure', async () => {
    const request = input({ readMode: 'schema', filter: undefined, sort: undefined })
    for (const options of [
      { context: tenantContext({ tenantId: USER_ID }) }, { boards: [] },
      { schema: { ...customSchema(), storage_present: false } as any },
      { schema: { ...customSchema(), entity_types: [{ ...customSchema().entity_types[0],
        disclosure: { resolved: false, unavailable_reason: 'hidden' } }] } as any },
    ]) {
      const h = harness(options)
      await expect(h.adapter.read(request)).rejects.toMatchObject({ code: 'not_found' })
      expect(h.queries.runQuery).not.toHaveBeenCalled()
    }
    const parsed = canonicalAgentToolSchemas.workspace_read.safeParse({ reads: [{ domain: 'board',
      read_mode: 'schema', board_id: BOARD_ID, answer_contract: 'list' }] })
    expect(parsed.success).toBe(true)
  })

  it('finds an optional Board-local task field on an empty untyped Board', async () => {
    const schema = schemaWithRequiredField()
    const entry = schema.entity_types[0]!
    const h = harness({ boards: [board(BOARD_ID, { object_count: 0 })], schema: { ...schema,
      entity_types: [{ ...entry, entity_type: { ...entry.entity_type, key: 'task' },
        fields: [{ ...entry.fields[0]!, board_id: BOARD_ID, scope: 'board_membership', is_required: false }] },
      { ...entry, fields: [{ ...entry.fields[0]!, id: RECORD_ID }] }] } as any })
    const result = await h.adapter.read(input({ readMode: 'schema', filter: undefined, sort: undefined }))
    expect(result.records).toMatchObject([{ id: REQUIRED_FIELD_ID, board_id: BOARD_ID, is_required: false }])
    expect(result.records).toHaveLength(1)
    expect(h.queries.runQuery).not.toHaveBeenCalled()
  })

  it('derives the Board Query principal from authenticated membership and applies the typed query', async () => {
    const visibleBoard = board(BOARD_ID, { primary_entity_type_id: ENTITY_TYPE_ID })
    const h = harness({
      boards: [visibleBoard],
      queryResult: queryResult({ has_more: true, next_cursor: 'signed-board-query-cursor' }),
    })

    const result = await h.adapter.read(input())

    expect(h.tenantAccess.resolveTenantContext).toHaveBeenCalledWith({
      userId: USER_ID,
      requestedTenantId: TENANT_ID,
    })
    expect(h.schemas.readSchema).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      boardId: BOARD_ID,
      entityTypeIds: [ENTITY_TYPE_ID],
    })
    const request = vi.mocked(h.queries.runQuery).mock.calls[0]![0]
    expect(request.tenantId).toBe(TENANT_ID)
    expect(request.principal).toEqual({
      id: USER_ID,
      tenantRole: 'admin',
      isPlatformAdmin: true,
      requesterKind: 'agent',
    })
    expect(request.query).toEqual({
      scope: { entity_type_key: 'custom_entity', board_id: BOARD_ID },
      filter: input().filter,
      sort: input().sort,
    })
    expect(result.records[0]).toMatchObject({
      object_ref_id: RECORD_ID,
      board_id: BOARD_ID,
      entity_type_key: 'custom_entity',
    })
    expect(result.meta.continuation).toEqual({
      supported: true,
      token: 'signed-board-query-cursor',
    })
    expect(result.meta.coverage).toMatchObject({ has_more: true, predicate_exhausted: false })
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.limitations.join(' ')).toContain('requested filter and sort')
  })

  it('fits a shorter page and resumes at its canonical boundary with the original count', async () => {
    const rows = Array.from({ length: 100 }, (_, index) => ({
      object_ref_id: `40000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      title: `Record ${index + 1}`,
    }))
    const h = harness()
    vi.mocked(h.queries.runQuery)
      .mockResolvedValueOnce(queryResult({ rows, page_size: 100 }))
      .mockResolvedValueOnce(queryResult({
        rows: rows.slice(0, 90), page_size: 90, has_more: true, next_cursor: 'signed-after-ninety',
      }))
      .mockResolvedValueOnce(queryResult({ rows: rows.slice(90), page_size: 100 }))

    const resultFits = vi.fn((candidate: { records: unknown[] }) => candidate.records.length <= 90)
    const request = input({ count: 100, resultFits })
    const first = await h.adapter.read(request)
    expect(first.meta.coverage.has_more).toBe(true)
    expect(first.meta.continuation.token).toBe('signed-after-ninety')
    const last = await h.adapter.read({ ...request, cursor: first.meta.continuation.token! })

    expect(resultFits.mock.calls.length).toBeLessThanOrEqual(10)
    expect(h.queries.runQuery).toHaveBeenNthCalledWith(2, expect.objectContaining({
      page: { limit: 90, cursor: null }, cursorPageSize: 100,
    }))
    expect(h.queries.runQuery).toHaveBeenNthCalledWith(3, expect.objectContaining({
      page: { limit: 100, cursor: 'signed-after-ninety' },
    }))
    expect([...first.records, ...last.records].map((row) => row.object_ref_id)).toEqual(
      rows.map((row) => row.object_ref_id)
    )
    expect(last.meta.coverage.has_more).toBe(false)
    expect(h.boards.list).toHaveBeenCalledWith(TENANT_ID, { canonical: true, openToAi: true, boardIds: [BOARD_ID] })
  })

  it('uses the legacy task entity key for a Board without an explicit entity type', async () => {
    const h = harness({ boards: [board()] })

    await h.adapter.read(input({ filter: undefined, sort: [] }))

    expect(h.schemas.readSchema).not.toHaveBeenCalled()
    expect(vi.mocked(h.queries.runQuery).mock.calls[0]![0].query.scope).toEqual({
      entity_type_key: 'task',
      board_id: BOARD_ID,
    })
  })

  it.each([false, true])(
    'cites the actual native task id without inventing an object reference (explicit type: %s)',
    async (explicitType) => {
      const schema = customSchema()
      const nativeSchema = {
        ...schema,
        entity_types: schema.entity_types.map((entry) => ({
          ...entry,
          entity_type: { ...entry.entity_type, key: 'task', entity_kind: 'system', backing_object_type: 'task' },
        })),
      } as unknown as ReturnType<typeof customSchema>
      const h = harness({
        boards: [board(BOARD_ID, { primary_entity_type_id: explicitType ? ENTITY_TYPE_ID : null })],
        schema: nativeSchema,
        queryResult: queryResult({
          entity_type_key: 'task',
          rows: [{ id: REQUIRED_FIELD_ID, title: 'Native task' }],
          has_more: true,
          next_cursor: 'native-next-page',
        }),
      })

      const result = await h.adapter.read(input())

      expect(result.records[0]).toMatchObject({
        id: REQUIRED_FIELD_ID,
        ref: `task:${REQUIRED_FIELD_ID}`,
        entity: 'task',
        board_id: BOARD_ID,
        entity_type_key: 'task',
      })
      expect(result.records[0]).not.toHaveProperty('object_ref_id')
      expect(result.meta.source_refs).toEqual([`task:${REQUIRED_FIELD_ID}`])
      expect(result.meta.continuation).toEqual({ supported: true, token: 'native-next-page' })
      expect(result.meta.coverage).toMatchObject({ has_more: true, negative_claims_allowed: false })
      const request = vi.mocked(h.queries.runQuery).mock.calls[0]![0]
      expect(request.query).toEqual({
        scope: { entity_type_key: 'task', board_id: BOARD_ID },
        filter: input().filter,
        sort: input().sort,
      })
      expect(request.tenantId).toBe(TENANT_ID)
      expect(request.principal.id).toBe(USER_ID)
    }
  )

  it('keeps an explicitly returned object reference distinct from its native record id', async () => {
    const h = harness({ queryResult: queryResult({
      rows: [{ id: REQUIRED_FIELD_ID, object_ref_id: RECORD_ID, title: 'Native task' }],
    }) })

    const result = await h.adapter.read(input())

    expect(result.records[0]).toMatchObject({
      id: REQUIRED_FIELD_ID,
      object_ref_id: RECORD_ID,
      ref: `board_record:${BOARD_ID}:${RECORD_ID}`,
      entity: 'board_record',
    })
    expect(result.meta.source_refs).toEqual([`board_record:${BOARD_ID}:${RECORD_ID}`])
  })

  it('does not use an unverified custom or mismatched backing type to invent a native citation', async () => {
    const schema = customSchema()
    for (const entityType of [
      schema.entity_types[0]!.entity_type,
      { ...schema.entity_types[0]!.entity_type, key: 'task', entity_kind: 'custom', backing_object_type: 'task' },
      { ...schema.entity_types[0]!.entity_type, key: 'task', entity_kind: 'system', backing_object_type: 'company' },
    ]) {
      const h = harness({
        boards: [board(BOARD_ID, { primary_entity_type_id: ENTITY_TYPE_ID })],
        schema: { ...schema, entity_types: [{ ...schema.entity_types[0]!, entity_type: entityType }] } as unknown as ReturnType<typeof customSchema>,
        queryResult: queryResult({ rows: [{ id: REQUIRED_FIELD_ID, title: 'Uncitable row' }] }),
      })
      await expect(h.adapter.read(input())).rejects.toMatchObject({ code: 'invalid_request' })
    }
  })

  it('still refuses a native row without either native or object-reference identity', async () => {
    const h = harness({ queryResult: queryResult({ rows: [{ title: 'Uncitable row' }] }) })

    await expect(h.adapter.read(input())).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('returns identical not-found wording for an unknown or invisible Board without querying', async () => {
    const unknown = harness({ boards: [] })
    const invisible = harness({ boards: [board('50000000-0000-4000-8000-000000000001')] })

    const unknownError = await unknown.adapter.read(input()).catch((error: unknown) => error)
    const invisibleError = await invisible.adapter.read(input()).catch((error: unknown) => error)

    expect(unknownError).toBeInstanceOf(ReadAdapterRequestError)
    expect(invisibleError).toBeInstanceOf(ReadAdapterRequestError)
    expect((unknownError as ReadAdapterRequestError).code).toBe('not_found')
    expect((unknownError as Error).message).toBe((invisibleError as Error).message)
    expect((unknownError as Error).message).toContain('not evidence')
    expect(unknown.queries.runQuery).not.toHaveBeenCalled()
    expect(invisible.queries.runQuery).not.toHaveBeenCalled()
  })

  it('hides tenant access denial behind the same non-evidence not-found response', async () => {
    const accessDenied = new Error('private tenant')
    accessDenied.name = 'TenantAccessError'
    const h = harness({ contextError: accessDenied })

    await expect(h.adapter.read(input())).rejects.toMatchObject({
      code: 'not_found',
      message: expect.stringContaining('not evidence'),
    })
    expect(h.boards.list).not.toHaveBeenCalled()
    expect(h.queries.runQuery).not.toHaveBeenCalled()
  })

  it('keeps continuation coverage incomplete and forwards only the Board-owned cursor', async () => {
    const h = harness({
      boards: [board(BOARD_ID, { primary_entity_type_id: ENTITY_TYPE_ID })],
      queryResult: queryResult({ rows: [], has_more: false, next_cursor: null }),
    })

    const result = await h.adapter.read(input({ cursor: 'signed-board-cursor' }))

    expect(vi.mocked(h.queries.runQuery).mock.calls[0]![0].page).toEqual({
      limit: 2,
      cursor: 'signed-board-cursor',
    })
    expect(result.meta.coverage.predicate_exhausted).toBe(false)
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(result.meta.answerability.directive).toContain('full filtered set is empty')
    expect(result.meta.limitations.join(' ')).toContain('earlier pages are not included')
  })

  it('maps a query field refusal to invalid request, not an empty result', async () => {
    const h = harness({
      boards: [board(BOARD_ID, { primary_entity_type_id: ENTITY_TYPE_ID })],
      queryError: new BoardQueryCompileError('unknown_field', 'Field is unavailable.', 'other_field'),
    })

    await expect(h.adapter.read(input())).rejects.toMatchObject({
      code: 'invalid_request',
      message: expect.stringContaining('cannot serve'),
    })
  })

  it('refuses to report absent Board query storage as an empty record set', async () => {
    const h = harness({
      boards: [board(BOARD_ID, { primary_entity_type_id: ENTITY_TYPE_ID })],
      queryResult: queryResult({ storage_present: false, rows: [] }),
    })

    await expect(h.adapter.read(input())).rejects.toMatchObject({
      code: 'invalid_request',
      message: expect.stringContaining('not evidence'),
    })
  })
})

describe('a Board or record type named in words', () => {
  const read = (options: Parameters<typeof harness>[0], boardId: string) =>
    harness(options).adapter.read(input({ readMode: 'schema', boardId, filter: undefined, sort: undefined }))

  it('opens the one entry the list shows under that name', async () => {
    const { adapter, schemas } = harness({ boards: [board(BOARD_ID, { name: 'Karten', primary_entity_type_id: ENTITY_TYPE_ID })] })
    await adapter.read(input({ readMode: 'schema', boardId: 'karten', filter: undefined, sort: undefined }))
    expect(schemas.readSchema).toHaveBeenLastCalledWith(expect.objectContaining({ boardId: BOARD_ID }))
    await adapter.read(input({ readMode: 'schema', boardId: 'custom_entity', filter: undefined, sort: undefined }))
    expect(schemas.readSchema).toHaveBeenLastCalledWith(expect.objectContaining({ boardId: null, entityTypeIds: [ENTITY_TYPE_ID] }))
  })

  it('never guesses between two entries and says what is allowed', async () => {
    await expect(read({ boards: [board(BOARD_ID, { name: 'Records' })] }, 'Records')).rejects.toThrow(/names 2 entries: the Board "Records", the record type "Records" \(key custom_entity\).*sign/)
    await expect(read({}, '56')).rejects.toThrow(/No visible Board or record type is called "56".*"\[56\]".*read_mode=list/)
  })
})

describe('BoardReadAdapter directory pagination', () => {
  it('preserves an exact registry marker on the Board descriptor without marking its record population', async () => {
    const reason = 'pattern-era test candidate (5.64 S3, 09.11.)'
    const h = harness({ boards:[board(BOARD_ID,{is_test:true,test_marker_reason:reason})] })
    const read = await h.adapter.read(input({readMode:'list',boardId:undefined,filter:undefined,sort:undefined}))
    expect(read.records).toHaveLength(1)
    expect(read.records[0]).toMatchObject({ref:`board:${BOARD_ID}`,is_test:true,test_marker_reason:reason,object_count:4})
    expect(h.queries.runQuery).not.toHaveBeenCalled()
  })

  it('returns a signed continuation and does not call a terminal cursor page the full directory', async () => {
    const first = board(BOARD_ID)
    const second = board('50000000-0000-4000-8000-000000000001', {
      name: 'Operations',
      version: '4',
      updated_at: '2026-09-03T00:00:00.000Z',
    })
    const h = harness({ boards: [first, second], schema: { ...customSchema(), entity_types: [] } })

    const firstPage = await h.adapter.read(
      input({ readMode: 'list', boardId: undefined, filter: undefined, sort: undefined, count: 1 })
    )
    expect(firstPage.records).toHaveLength(1)
    expect(firstPage.meta.coverage.has_more).toBe(true)
    expect(firstPage.meta.continuation.token).toBeTruthy()

    const lastPage = await h.adapter.read(
      input({
        readMode: 'list',
        boardId: undefined,
        filter: undefined,
        sort: undefined,
        count: 1,
        cursor: firstPage.meta.continuation.token!,
      })
    )
    expect(lastPage.records).toHaveLength(1)
    expect(lastPage.meta.coverage.has_more).toBe(false)
    expect(lastPage.meta.coverage.predicate_exhausted).toBe(false)
    expect(lastPage.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(lastPage.meta.limitations.join(' ')).toContain('earlier pages are not included')
  })
})

describe('BoardReadAdapter required-value audit', () => {
  it('reports missing required values from the authenticated Board projection only', async () => {
    const h = harness({
      boards: [board(BOARD_ID, { primary_entity_type_id: ENTITY_TYPE_ID })],
      schema: schemaWithRequiredField(),
      queryResult: projectedAuditResult(null, {
        has_more: true,
        next_cursor: 'audit-next-page',
      }),
    })
    vi.mocked(h.queries.runQuery)
      .mockResolvedValueOnce(projectedAuditResult(null, {
        has_more: true,
        next_cursor: 'audit-next-page',
      }))
      .mockResolvedValueOnce(projectedAuditResult('R-17'))

    const firstPage = await h.adapter.read(
      input({ readMode: 'audit', filter: undefined, sort: undefined })
    )

    const request = vi.mocked(h.queries.runQuery).mock.calls[0]![0]
    expect(request.principal).toMatchObject({ id: USER_ID, requesterKind: 'agent' })
    expect(request.query.projection?.fields).toEqual([
      { scope: 'object', field_id: REQUIRED_FIELD_ID },
    ])
    expect(firstPage.records).toEqual([
      {
        ref: `board_audit_finding:${BOARD_ID}:${RECORD_ID}:required_values_missing`,
        entity: 'board_audit_finding',
        finding_code: 'required_values_missing',
        board_id: BOARD_ID,
        record_ref: `board_record:${BOARD_ID}:${RECORD_ID}`,
        missing_required_fields: [{ key: 'reference', name: 'Reference' }],
      },
    ])
    expect(firstPage.meta.continuation).toEqual({
      supported: true,
      token: 'audit-next-page',
    })
    expect(firstPage.meta.coverage.negative_claims_allowed).toBe(false)

    const finalPage = await h.adapter.read(
      input({ readMode: 'audit', filter: undefined, sort: undefined, cursor: 'audit-next-page' })
    )
    expect(vi.mocked(h.queries.runQuery).mock.calls[1]![0].page).toEqual({
      limit: 2,
      cursor: 'audit-next-page',
    })
    expect(finalPage.records).toEqual([])
    expect(finalPage.meta.coverage.negative_claims_allowed).toBe(false)
    expect(finalPage.meta.limitations.join(' ')).toContain('earlier pages are not included')
  })

  it('refuses an audit when a required field is not readable', async () => {
    const h = harness({
      boards: [board(BOARD_ID, { primary_entity_type_id: ENTITY_TYPE_ID })],
      schema: schemaWithRequiredField(false),
    })

    await expect(
      h.adapter.read(input({ readMode: 'audit', filter: undefined, sort: undefined }))
    ).rejects.toMatchObject({ code: 'invalid_request' })
    expect(h.queries.runQuery).not.toHaveBeenCalled()
  })
})

describe('Board workspace_read model contract', () => {
  it('limits audit to one visible Board and discloses the required-value-only scope', () => {
    const schema = canonicalAgentToolSchemas.workspace_read
    expect(
      schema.safeParse({
        domain: 'board',
        answer_contract: 'list',
        read_mode: 'audit',
        board_id: BOARD_ID,
      }).success
    ).toBe(true)
    expect(
      schema.safeParse({
        domain: 'board',
        answer_contract: 'list',
        read_mode: 'audit',
      }).success
    ).toBe(false)
    expect(
      schema.safeParse({
        domain: 'board',
        answer_contract: 'list',
        read_mode: 'audit',
        board_id: BOARD_ID,
        board_filter: null,
      }).success
    ).toBe(false)
    expect(
      schema.safeParse({
        domain: 'board',
        answer_contract: 'list',
        read_mode: 'audit',
        board_id: BOARD_ID,
        board_sort: [],
      }).success
    ).toBe(false)

    const compiled = compileProviderSafeJsonSchema(schema)
    const branches = (compiled.anyOf ?? compiled.oneOf ?? [compiled]) as Array<Record<string, any>>
    const properties = branches.find(branch => branch.properties?.board_id)?.properties as Record<
      string, Record<string, unknown>
    >
    expect(String(properties.read_mode.description)).toContain(
      'audit(only missing values in active required object fields; other integrity unassessed)'
    )
    expect(String(properties.read_mode.description)).toContain(
      'other integrity unassessed'
    )
    expect(String(properties.board_cursor.description)).toContain(
      'audit cursors are not interchangeable'
    )
  })

  it('rejects model-supplied authority fields', () => {
    const schema = canonicalAgentToolSchemas.workspace_read
    const base = {
      domain: 'board',
      answer_contract: 'list',
      read_mode: 'query_page',
      board_id: BOARD_ID,
      count: 5,
      question: 'List records on this Board.',
    }

    expect(schema.safeParse({ ...base, tenant_id: TENANT_ID }).success).toBe(false)
    expect(
      schema.safeParse({ ...base, principal: { id: USER_ID, tenantRole: 'admin' } }).success
    ).toBe(false)
    expect(
      schema.safeParse({ ...base, tenantRole: 'admin', isPlatformAdmin: true }).success
    ).toBe(false)
  })
})


describe('boardless custom record types through the existing Board read form', () => {
  const target = `record_type:${ENTITY_TYPE_ID}`
  it('lists a custom type even when no Board exists', async () => {
    const h = harness({ boards: [] })
    const result = await h.adapter.read(input({ readMode: 'list', boardId: undefined,
      filter: undefined, sort: undefined }))
    expect(result.records).toMatchObject([{ kind: 'record_type', ref: target, name: 'Records' }])
    expect(h.schemas.readSchema).toHaveBeenCalledWith({ tenantId: TENANT_ID, boardId: null })
  })
  it('reads fields using the exact type identity without Board membership', async () => {
    const h = harness({ boards: [], schema: schemaWithRequiredField() })
    const result = await h.adapter.read(input({ readMode: 'schema', boardId: target,
      filter: undefined, sort: undefined }))
    expect(result.records).toMatchObject([{ id: REQUIRED_FIELD_ID, name: 'Reference', options: [] }])
    expect(h.schemas.readSchema).toHaveBeenCalledWith({ tenantId: TENANT_ID,
      boardId: null, entityTypeIds: [ENTITY_TYPE_ID] })
  })
  it('reads custom record values through the registered canonical value reader', async () => {
    const values = {
      readObjectRecords: vi.fn().mockResolvedValue([{ storage_present: true, object_ref_id: REQUIRED_FIELD_ID,
        record: { id: RECORD_ID, entity_type_id: ENTITY_TYPE_ID, title: 'TEST record', record_version: '9' }, relation_targets: [] }]),
      readObjectValuesBatch: vi.fn().mockResolvedValue([{ storage_present: true,
        disclosure: { subject_present: true, entity_type_key: 'custom_entity', unavailable_reason: null }, values: [] }]),
    } as unknown as BoardRecordValueReader
    const h = harness({ boards: [], values, queryResult: queryResult({ board_id: null,
      rows: [{ id: RECORD_ID, object_ref_id: REQUIRED_FIELD_ID, title: 'TEST record' }] }) })
    const result = await h.adapter.read(input({ boardId: target }))
    expect(result.records).toMatchObject([{ record_version: '9', fields: [] }])
    expect(values.readObjectRecords).toHaveBeenCalledWith({ tenantId: TENANT_ID, recordIds: [RECORD_ID],
      requesterKind: 'agent', principalId: USER_ID })
  })
  it('queries all type records with the canonical population count and a real record reference', async () => {
    const h = harness({ boards: [], queryResult: queryResult({ board_id: null,
      rows: [{ id: RECORD_ID, object_ref_id: REQUIRED_FIELD_ID, title: 'TEST record' }],
      has_more: true, next_cursor: 'canonical-next',
      metrics: { global: { population_count: '3' } },
    }) })
    const result = await h.adapter.read(input({ boardId: target }))
    expect(vi.mocked(h.queries.runQuery).mock.calls[0]![0]).toMatchObject({ tenantId: TENANT_ID,
      principal: { id: USER_ID, tenantRole: 'admin', requesterKind: 'agent' },
      query: { scope: { entity_type_key: 'custom_entity', board_id: null },
        metrics: [{ operation: 'count_all', field: null, filter: null }] } })
    expect(result.records).toMatchObject([{ ref: `custom_entity_record:${RECORD_ID}`, board_id: null }])
    expect(result.meta.continuation.token).toBe('canonical-next')
    expect(result.meta.limitations).toContain('Exact matching record total before pagination: 3.')
    expect(result.meta.coverage.total_count).toBe(3)
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
  })
  it.each(['invisible', 'archived', 'unresolved', 'system'])('refuses a %s type without querying', async kind => {
    const schema = customSchema()
    const entry = schema.entity_types[0]!
    const h = harness({ boards: [], schema: { ...schema, entity_types: kind === 'invisible' ? [] : [{
      ...entry, entity_type: { ...entry.entity_type,
        ...(kind === 'archived' ? { status: 'archived', archived_at: '2026-11-09T00:00:00Z' } : {}),
        ...(kind === 'system' ? { entity_kind: 'system' } : {}) },
      disclosure: { ...entry.disclosure, resolved: kind !== 'unresolved' },
    }] } as unknown as ReturnType<typeof customSchema> })
    await expect(h.adapter.read(input({ boardId: target }))).rejects.toMatchObject({ code: 'not_found' })
    expect(h.queries.runQuery).not.toHaveBeenCalled()
  })
  it('does not declare a complete directory when type storage is unavailable', async () => {
    const h = harness({ boards: [], schema: { ...customSchema(), storage_present: false,
      entity_types: [] } as unknown as ReturnType<typeof customSchema> })
    const result = await h.adapter.read(input({ readMode: 'list', boardId: undefined,
      filter: undefined, sort: undefined }))
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.limitations.join(' ')).toContain('unavailable')
  })
  it('accepts the typed reference as a value of the existing board_id parameter', () => {
    expect(canonicalAgentToolSchemas.workspace_read.safeParse({ domain: 'board',
      answer_contract: 'list', read_mode: 'query_page', board_id: target, count: 2 }).success).toBe(true)
  })
})

it('filters the visible Board directory before taking a page', async () => {
  const h = harness({ boards: [board(), board(RECORD_ID, { name: 'Operations' })], schema: { ...customSchema(), entity_types: [] } })
  const page = await h.adapter.read(input({ readMode: 'list', boardId: undefined, filter: undefined,
    sort: undefined, count: 1, name: 'operat' }))
  expect(page.records.map(row => row.name)).toEqual(['Operations'])
  expect(h.boards.list).toHaveBeenCalledWith(TENANT_ID, { canonical: true, openToAi: true })
})
