import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BoardQueryResultResponseSchema, type BoardQuery } from '@sara/contracts'

import { OperationError } from '../../utils/errors'
import { createRecordingKysely } from '../recording-kysely'
import { BRD3_TABLES, FakeDb, type FakeRow } from './brd3-entity-schema-fake-db'
import { NOOP_NATIVE_ENTITY_TYPE_ENSURER } from './brd3-native-entity-type-seed-fake-db'

const {
  executeBoardQuery,
  executeBoardQueryDigest,
  executeBoardTaskQueryCounts,
  executeBoardQueryMetrics,
  executeBoardQueryWithMetrics,
  compileBoardQueryMetrics,
  executeBoardQueryCellTokens,
} = vi.hoisted(() => ({
  executeBoardQuery: vi.fn(),
  executeBoardQueryDigest: vi.fn(async () => `${'0'.repeat(32)}:1`),
  executeBoardTaskQueryCounts: vi.fn(),
  executeBoardQueryMetrics: vi.fn(),
  executeBoardQueryWithMetrics: vi.fn(),
  compileBoardQueryMetrics: vi.fn(),
  executeBoardQueryCellTokens: vi.fn(),
}))
vi.mock('../../config/env', () => ({
  env: { SARA_BOARD_ENTITY_SCHEMA_MODE: 'legacy' },
}))
vi.mock('../../services/BoardQueryCompiler', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/BoardQueryCompiler')>()
  return {
    ...actual,
    executeBoardQuery,
    executeBoardQueryDigest,
    executeBoardTaskQueryCounts,
    executeBoardQueryMetrics,
    executeBoardQueryWithMetrics,
    compileBoardQueryMetrics,
  }
})
vi.mock('../../services/BoardQueryCellTokens', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/BoardQueryCellTokens')>()
  return { ...actual, executeBoardQueryCellTokens }
})
vi.mock('../../services/TestObjectMarkerService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/TestObjectMarkerService')>()
  // The marker read is an exact tenant annotation over Kysely (getExecutor) with its own tests;
  // this suite asserts query compilation over the fake executor, which implements no Kysely
  // executor and no test-marker rows. Rows pass through unannotated, as before.
  return {
    ...actual,
    applyTestObjectMarkers: (async (_db: unknown, _tenantId: string, rows: readonly unknown[]) =>
      rows) as typeof actual.applyTestObjectMarkers,
  }
})

import {
  BoardQueryCursorConfigurationError,
  BoardQueryCursorError,
  decodeBoardQueryCursor,
} from '../../services/BoardQueryCursor'
import { boardQueryFingerprint, compileBoardQuery } from '../../services/BoardQueryCompiler'
import type { BoardNativeEntityTypeEnsurerLike } from '../../services/BoardNativeEntityTypeSeed'
import { BoardQueryService, BoardQueryUnavailableError } from '../../services/BoardQueryService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const principalId = '22222222-2222-4222-8222-222222222222'
const entityTypeId = '55555555-5555-4555-8555-555555555555'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const viewId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const objectRefId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const secret = Buffer.alloc(32, 9)
const now = Date.parse('2026-09-24T20:00:00.000Z')

function entityType(overrides: FakeRow = {}): FakeRow {
  return {
    id: entityTypeId,
    tenant_id: tenantId,
    key: 'task',
    status: 'active',
    schema_version: 4,
    entity_kind: 'system',
    backing_type: 'native_table',
    backing_object_type: 'task',
    backing_table: 'task',
    title_field_id: null,
    ...overrides,
  }
}

function field(overrides: FakeRow = {}): FakeRow {
  return {
    id: '66666666-6666-4666-8666-666666666666',
    tenant_id: tenantId,
    entity_type_id: entityTypeId,
    key: 'client_code',
    name: 'Client code',
    field_type: 'text',
    scope: 'object',
    board_id: null,
    is_system: false,
    native_column: null,
    retired_in_schema_version: null,
    archived_at: null,
    ...overrides,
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

function input(overrides: Partial<Parameters<BoardQueryService['runQuery']>[0]> = {}) {
  return {
    tenantId,
    principal: { id: principalId, tenantRole: 'user' as const, isPlatformAdmin: false },
    query: query(),
    ...overrides,
  }
}

interface SnapshotObservation {
  isolationLevel: string | null
  accessMode: string | null
}

function snapshotCapable(db: FakeDb, events?: string[]): SnapshotObservation {
  const observation: SnapshotObservation = { isolationLevel: null, accessMode: null }
  ;(db as unknown as { transaction: () => unknown }).transaction = () => {
    const builder = {
      setIsolationLevel(level: string) {
        observation.isolationLevel = level
        return builder
      },
      setAccessMode(mode: string) {
        observation.accessMode = mode
        return builder
      },
      async execute<T>(work: (transaction: FakeDb) => Promise<T>): Promise<T> {
        events?.push('read-transaction:open')
        try {
          return await work(db)
        } finally {
          events?.push('read-transaction:close')
        }
      },
    }
    return builder
  }
  return observation
}

function harness(options: {
  readonly presentTables?: readonly string[]
  readonly types?: FakeRow[]
  readonly boards?: FakeRow[]
  readonly profiles?: FakeRow[]
  readonly fields?: FakeRow[]
  readonly epochs?: FakeRow[]
  readonly views?: FakeRow[]
  readonly mode?: 'legacy' | 'read_only' | 'schema'
  readonly signingSecret?: Buffer
  readonly clock?: () => number
  readonly valueRevisionFence?: () => Promise<boolean>
  readonly nativeEntityTypes?: BoardNativeEntityTypeEnsurerLike
  readonly events?: string[]
}) {
  const db = new FakeDb({
    presentTables: options.presentTables ?? BRD3_TABLES,
    rows: {
      task_board: options.boards ?? [
        {
          id: boardId,
          tenant_id: tenantId,
          primary_entity_type_id: entityTypeId,
          archived_at: null,
        },
      ],
      user_profiles: options.profiles ?? [],
      entity_type_definition: options.types ?? [entityType()],
      entity_field_definition: options.fields ?? [field()],
      board_query_epoch_current: options.epochs ?? [{ tenant_id: tenantId, epoch: '17' }],
      board_view: options.views ?? [
        {
          id: viewId,
          tenant_id: tenantId,
          board_id: boardId,
          key: 'legacy-kanban',
          is_system: true,
          version: '9',
        },
      ],
    },
  })
  const snapshot = snapshotCapable(db, options.events)
  const service = new BoardQueryService(db as never, options.mode ?? 'read_only', {
    nativeEntityTypes: options.nativeEntityTypes ?? NOOP_NATIVE_ENTITY_TYPE_ENSURER,
    now: options.clock ?? (() => now),
    cursorSecret: () => options.signingSecret ?? secret,
    valueRevisionFence:
      options.valueRevisionFence ??
      (async () => {
        throw new Error('The value-revision fence must not be consulted by this test.')
      }),
  })
  return { db, service, snapshot }
}

beforeEach(() => {
  executeBoardQueryCellTokens.mockReset()
  executeBoardQueryMetrics.mockReset()
  executeBoardQueryWithMetrics.mockReset()
  compileBoardQueryMetrics.mockReset()
  executeBoardTaskQueryCounts.mockReset()
  executeBoardTaskQueryCounts.mockResolvedValue({ total: 1, unfiltered_total: 1, facets: {} })
  executeBoardQuery.mockReset()
  executeBoardQuery.mockResolvedValue({
    rows: [{ id: objectRefId }],
    has_more: false,
    next_page_state: null,
    page_size: 50,
  })
})

describe('BoardQueryService rollout, storage, and snapshot availability', () => {
  it('preserves the rollout refusal as an OperationError and does not query', async () => {
    const { service } = harness({ mode: 'legacy' })
    await expect(service.runQuery(input())).rejects.toBeInstanceOf(OperationError)
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })

  it('preserves absent BRD3 storage disclosure without calling the compiler', async () => {
    const { service } = harness({ presentTables: [] })
    await expect(service.runQuery(input())).resolves.toMatchObject({
      storage_present: false,
      rows: [],
      has_more: false,
      next_cursor: null,
      page_size: 0,
    })
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })

  it('fails closed when the tenant epoch row is unavailable', async () => {
    const { service } = harness({ epochs: [] })
    await expect(service.runQuery(input())).rejects.toBeInstanceOf(BoardQueryUnavailableError)
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })

  it('fails closed before compilation when the dedicated cursor secret is weak', async () => {
    const { service } = harness({ signingSecret: Buffer.alloc(31) })
    await expect(service.runQuery(input())).rejects.toBeInstanceOf(
      BoardQueryCursorConfigurationError
    )
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })

  it('uses one repeatable-read, read-only transaction for snapshot facts and rows', async () => {
    const { service, snapshot } = harness({})
    await service.runQuery(input())
    expect(snapshot).toEqual({ isolationLevel: 'repeatable read', accessMode: 'read only' })
    expect(executeBoardQuery).toHaveBeenCalledOnce()
  })
})

describe('BoardQueryService Task counts', () => {
  it('returns full Task counts and facets with the same viewer and snapshot as the page', async () => {
    const profileId = '77777777-7777-4777-8777-777777777700'
    const { db, service } = harness({
      profiles: [
        {
          id: '77777777-7777-4777-8777-777777777701',
          user_id: principalId,
          tenant_id: '99999999-9999-4999-8999-999999999999',
          timezone: 'Asia/Tokyo',
        },
        { id: profileId, user_id: principalId, tenant_id: tenantId, timezone: 'Europe/London' },
      ],
    })
    const taskQuery = query({
      filter: {
        kind: 'condition',
        field_key: 'priority',
        field_type: 'text',
        operator: 'eq',
        value: 'high',
      },
      facets: ['priority'],
    })
    const counts = {
      total: 1,
      unfiltered_total: 3,
      facets: {
        priority: [
          { value: 'high', count: 1 },
          { value: 'low', count: 1 },
          { value: 'medium', count: 1 },
        ],
      },
    }
    executeBoardTaskQueryCounts.mockResolvedValueOnce(counts)

    const result = await service.runQuery(input({ query: taskQuery }))

    expect(result).toMatchObject(counts)
    const pageInput = executeBoardQuery.mock.calls[0]?.[1]
    expect(pageInput).toMatchObject({
      query: taskQuery,
      viewerClock: { profileId, timezone: 'Europe/London', asOf: new Date(now).toISOString() },
    })
    expect(executeBoardTaskQueryCounts).toHaveBeenCalledTimes(1)
    expect(executeBoardTaskQueryCounts).toHaveBeenCalledWith(db, pageInput)
  })
})

describe('BoardQueryService custom Board binding', () => {
  const customType = entityType({
    key: 'client',
    entity_kind: 'custom',
    backing_type: 'generic_record',
    backing_object_type: null,
    title_field_id: field().id,
  })
  const customQuery = query({ scope: { entity_type_key: 'client', board_id: boardId } })

  it('passes only a tenant-resolved active type and title definition to the canonical compiler', async () => {
    const { service } = harness({ types: [customType] })
    await service.runQuery(input({ query: customQuery }))
    expect(executeBoardQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        customEntity: { id: entityTypeId, titleFieldId: field().id, titleFieldKey: 'client_code' },
      })
    )
    expect(executeBoardTaskQueryCounts).not.toHaveBeenCalled()
  })

  it('lets missing and foreign Boards reach the tenant-scoped query as empty results', async () => {
    const inaccessibleBoards: FakeRow[][] = [
      [],
      [
        {
          id: boardId,
          tenant_id: '99999999-9999-4999-8999-999999999999',
          primary_entity_type_id: entityTypeId,
          archived_at: null,
        },
      ],
    ]
    for (const boards of inaccessibleBoards) {
      const { service } = harness({ types: [customType], boards })
      executeBoardQuery.mockResolvedValueOnce({
        rows: [],
        has_more: false,
        next_page_state: null,
        page_size: 50,
      })
      await expect(service.runQuery(input({ query: customQuery }))).resolves.toMatchObject({
        rows: [],
      })
      expect(executeBoardQuery).toHaveBeenCalledOnce()
      executeBoardQuery.mockClear()
    }
  })

  it('rejects own archived and differently bound Boards before row reads', async () => {
    const invalidBoards: FakeRow[][] = [
      [
        {
          id: boardId,
          tenant_id: tenantId,
          primary_entity_type_id: entityTypeId,
          archived_at: new Date(),
        },
      ],
      [
        {
          id: boardId,
          tenant_id: tenantId,
          primary_entity_type_id: '88888888-8888-4888-8888-888888888888',
          archived_at: null,
        },
      ],
    ]
    for (const boards of invalidBoards) {
      const { service } = harness({ types: [customType], boards })
      await expect(service.runQuery(input({ query: customQuery }))).rejects.toMatchObject({
        code: 'entity_type_not_supported',
      })
    }
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })

  it('lets a Task query for a foreign Board reach the tenant-scoped compiler', async () => {
    const { service } = harness({ boards: [] })
    executeBoardQuery.mockResolvedValueOnce({
      rows: [],
      has_more: false,
      next_page_state: null,
      page_size: 50,
    })
    executeBoardTaskQueryCounts.mockResolvedValueOnce({ total: 0, unfiltered_total: 0, facets: {} })
    await expect(service.runQuery(input())).resolves.toMatchObject({
      rows: [],
      total: 0,
      unfiltered_total: 0,
    })
    expect(executeBoardQuery).toHaveBeenCalledOnce()
  })

  it('rejects a Task AST against a custom Board binding', async () => {
    const customId = '77777777-7777-4777-8777-777777777777'
    const { service } = harness({
      types: [
        entityType(),
        entityType({
          id: customId,
          key: 'client',
          entity_kind: 'custom',
          backing_type: 'generic_record',
        }),
      ],
      boards: [
        { id: boardId, tenant_id: tenantId, primary_entity_type_id: customId, archived_at: null },
      ],
    })
    await expect(service.runQuery(input())).rejects.toMatchObject({
      code: 'entity_type_not_supported',
    })
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })

  it('rejects filter and sort on an archived unretired field', async () => {
    const archivedField = field({
      id: '88888888-8888-4888-8888-888888888888',
      key: 'secret',
      archived_at: new Date(),
    })
    const requests: BoardQuery[] = [
      query({
        scope: { entity_type_key: 'client', board_id: boardId },
        filter: {
          kind: 'condition',
          field_key: 'secret',
          field_type: 'text',
          operator: 'eq',
          value: 'hidden',
        },
      }),
      query({
        scope: { entity_type_key: 'client', board_id: boardId },
        sort: [{ field_key: 'secret', field_type: 'text', direction: 'asc', nulls: 'last' }],
      }),
    ]
    for (const request of requests) {
      const { service } = harness({ types: [customType], fields: [field(), archivedField] })
      executeBoardQuery.mockImplementationOnce(async (_executor, pageInput) => {
        const { db } = createRecordingKysely(() => [])
        compileBoardQuery(db, pageInput)
        throw new Error('An archived field must not compile')
      })
      await expect(service.runQuery(input({ query: request }))).rejects.toMatchObject({
        code: 'unknown_field',
      })
    }
  })

  it('projects and groups a Board-local field on a generic record through its exact membership', async () => {
    const liveEntityTypeId = 'a140f904-aa86-4677-b764-9d7251d28862'
    const liveBoardId = 'c7443283-c9e9-448c-ba58-892ed7bf6e7a'
    const liveTitleFieldId = '408e67d1-4cdf-4b5c-b986-a7b02f62b6e0'
    const liveMembershipFieldId = 'ef1b0788-3cc4-4424-bba8-c620ca0605d0'
    const liveEntityTypeKey = 'q11_probe_2026_09_28_02_02_08_a92a8280'
    const title = field({
      id: liveTitleFieldId,
      entity_type_id: liveEntityTypeId,
      key: 'name',
      name: 'Name',
    })
    const liveType = entityType({
      ...customType,
      id: liveEntityTypeId,
      key: liveEntityTypeKey,
      title_field_id: liveTitleFieldId,
    })
    const local = field({
      id: liveMembershipFieldId,
      entity_type_id: liveEntityTypeId,
      key: 'codex_abnahme_20261001_status',
      name: 'Codex-Abnahme-20261001 Status',
      field_type: 'select',
      scope: 'board_membership',
      board_id: liveBoardId,
      config_json: {},
    })
    const exactLiveQuery = query({
      scope: { entity_type_key: liveEntityTypeKey, board_id: liveBoardId },
      projection: {
        row_mode: 'projected',
        include_membership: true,
        fields: [
          { scope: 'object', field_id: liveTitleFieldId },
          { scope: 'board_membership', field_id: liveMembershipFieldId },
        ],
      },
      grouping: {
        field: { scope: 'board_membership', field_id: liveMembershipFieldId },
        mode: 'single',
        hidden_group_keys: [],
        group_order: 'count',
      },
      metrics: [{ key: 'records', operation: 'count_all', field: null, filter: null }],
    })
    const { service } = harness({
      types: [liveType],
      boards: [
        {
          id: liveBoardId,
          tenant_id: tenantId,
          primary_entity_type_id: liveEntityTypeId,
          archived_at: null,
        },
      ],
      fields: [title, local],
    })
    executeBoardQuery.mockResolvedValueOnce({
      rows: [{ object_ref_id: objectRefId }],
      projection_fields: [
        {
          field: { scope: 'object', field_id: liveTitleFieldId },
          field_key: 'name',
          field_type: 'text',
          name: 'Name',
        },
        {
          field: { scope: 'board_membership', field_id: liveMembershipFieldId },
          field_key: 'codex_abnahme_20261001_status',
          field_type: 'select',
          name: 'Codex-Abnahme-20261001 Status',
        },
      ],
      row_membership_ids: ['ffffffff-ffff-4fff-8fff-ffffffffffff'],
      row_membership_versions: ['7'],
      has_more: false,
      next_page_state: null,
      page_size: 50,
    })
    executeBoardQueryMetrics.mockResolvedValueOnce({
      state: 'complete',
      descriptors: [],
      grouping: null,
      groups_are_additive: true,
      global: { population_count: '0', results: [] },
      groups: [],
      group_total: null,
      hidden_group_count: null,
      groups_has_more: false,
    })

    await expect(service.runQuery(input({ query: exactLiveQuery }))).resolves.toMatchObject({
      row_mode: 'projected',
    })
    expect(executeBoardQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        customEntity: {
          id: liveEntityTypeId,
          titleFieldId: liveTitleFieldId,
          titleFieldKey: 'name',
        },
        projectionFields: expect.arrayContaining([
          expect.objectContaining({ id: liveMembershipFieldId, scope: 'board_membership' }),
        ]),
      })
    )
    expect(compileBoardQueryMetrics).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        query: exactLiveQuery,
        metricFields: expect.arrayContaining([
          expect.objectContaining({ id: liveMembershipFieldId, scope: 'board_membership' }),
        ]),
      })
    )
  })

  it.each([
    [
      'a field on another Board',
      field({
        id: '99999999-9999-4999-8999-999999999991',
        key: 'foreign_status',
        scope: 'board_membership',
        board_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa99',
      }),
    ],
    [
      'a field from another tenant',
      field({
        id: '99999999-9999-4999-8999-999999999992',
        key: 'foreign_tenant_status',
        scope: 'board_membership',
        board_id: boardId,
        tenant_id: '99999999-9999-4999-8999-999999999999',
      }),
    ],
    [
      'a retired field',
      field({
        id: '99999999-9999-4999-8999-999999999993',
        key: 'retired_status',
        scope: 'board_membership',
        board_id: boardId,
        retired_in_schema_version: 4,
      }),
    ],
  ])('refuses %s for a generic record query before compilation', async (_label, unavailable) => {
    const { service } = harness({ types: [customType], fields: [field(), unavailable] })
    await expect(
      service.runQuery(
        input({
          query: query({
            scope: { entity_type_key: 'client', board_id: boardId },
            projection: {
              row_mode: 'projected',
              fields: [{ scope: 'board_membership', field_id: unavailable.id as string }],
            },
          }),
        })
      )
    ).rejects.toMatchObject({ code: 'unknown_field' })
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })
})

describe('BoardQueryService Contact native binding', () => {
  const title = field({
    key: 'first_name',
    name: 'First name',
    is_system: true,
    native_column: 'first_name',
  })
  const contactType = entityType({
    key: 'contact',
    backing_object_type: 'contact',
    backing_table: 'contact',
    title_field_id: title.id,
  })
  const contactQuery = query({ scope: { entity_type_key: 'contact', board_id: boardId } })

  it('passes a tenant-bound system Contact type and seeded title to the native compiler', async () => {
    const { service } = harness({ types: [contactType], fields: [title] })
    await service.runQuery(input({ query: contactQuery }))
    expect(executeBoardQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        query: contactQuery,
        customEntity: undefined,
      })
    )
  })

  it.each([
    ['custom kind', { entity_kind: 'custom' }],
    ['generic backing', { backing_type: 'generic_record' }],
    ['wrong object type', { backing_object_type: 'person' }],
    ['wrong relation', { backing_table: 'person' }],
    ['missing title pointer', { title_field_id: null }],
  ])('rejects a Contact key with %s', async (_name, change) => {
    const { service } = harness({
      types: [entityType({ ...contactType, ...change })],
      fields: [title],
    })
    await expect(service.runQuery(input({ query: contactQuery }))).rejects.toMatchObject({
      code: 'entity_type_not_supported',
    })
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })

  it('rejects a title field that does not match the fixed native descriptor', async () => {
    const { service } = harness({
      types: [contactType],
      fields: [field({ ...title, native_column: 'last_name' })],
    })
    await expect(service.runQuery(input({ query: contactQuery }))).rejects.toMatchObject({
      code: 'entity_type_not_supported',
    })
  })

  it('keeps a foreign Board on the empty tenant-qualified page path', async () => {
    const { service } = harness({ types: [contactType], fields: [title], boards: [] })
    executeBoardQuery.mockResolvedValueOnce({
      rows: [],
      has_more: false,
      next_page_state: null,
      page_size: 50,
    })
    await expect(service.runQuery(input({ query: contactQuery }))).resolves.toMatchObject({
      rows: [],
    })
    expect(executeBoardQuery).toHaveBeenCalledOnce()
  })
})

describe('BoardQueryService native entity type seed', () => {
  function recordingEnsurer(events: string[]) {
    const handles: unknown[] = []
    const ensurer: BoardNativeEntityTypeEnsurerLike = {
      async ensure(db, seededTenantId) {
        events.push(`ensure:${seededTenantId}`)
        handles.push(db)
        return NOOP_NATIVE_ENTITY_TYPE_ENSURER.ensure(db, seededTenantId)
      },
    }
    return { ensurer, handles }
  }

  for (const mode of ['read_only', 'schema'] as const) {
    it(`ensures the tenant's native types on the root handle before the read transaction (${mode})`, async () => {
      const events: string[] = []
      const { ensurer, handles } = recordingEnsurer(events)
      const { db, service } = harness({ mode, nativeEntityTypes: ensurer, events })

      await service.runQuery(input())

      // Once, strictly before the snapshot opens, and never between its open and close.
      expect(events).toEqual([
        `ensure:${tenantId}`,
        'read-transaction:open',
        'read-transaction:close',
      ])
      expect(handles).toEqual([db])
      expect(executeBoardQuery).toHaveBeenCalledOnce()
    })
  }

  it('still ensures before the snapshot when BRD3 storage turns out to be absent', async () => {
    const events: string[] = []
    const { ensurer } = recordingEnsurer(events)
    const { service } = harness({ presentTables: [], nativeEntityTypes: ensurer, events })

    await expect(service.runQuery(input())).resolves.toMatchObject({ storage_present: false })
    expect(events).toEqual([
      `ensure:${tenantId}`,
      'read-transaction:open',
      'read-transaction:close',
    ])
  })

  it('never seeds in legacy mode', async () => {
    const events: string[] = []
    const { ensurer } = recordingEnsurer(events)
    const { service } = harness({ mode: 'legacy', nativeEntityTypes: ensurer, events })

    await expect(service.runQuery(input())).rejects.toBeInstanceOf(OperationError)
    expect(events).toEqual([])
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })
})

describe('BoardQueryService canonical signed cursor', () => {
  it('returns a signed cursor bound to auth, query, schema, view, epoch, time, and page state', async () => {
    executeBoardQuery.mockResolvedValue({
      rows: [{ id: objectRefId }],
      has_more: true,
      next_page_state: {
        version: 1,
        query_fingerprint: boardQueryFingerprint(tenantId, query(), 25),
        sort_values: [],
        object_ref_id: objectRefId,
      },
      page_size: 25,
    })
    const { service } = harness({})

    const result = await service.runQuery(input({ page: { limit: 25 } }))
    expect(result.next_cursor).toEqual(expect.any(String))
    const decoded = decodeBoardQueryCursor(result.next_cursor!, secret, now)
    expect(decoded).toMatchObject({
      tenant_id: tenantId,
      principal_id: principalId,
      tenant_role: 'user',
      is_platform_admin: false,
      board_id: boardId,
      schema_revision: '4',
      view_id: viewId,
      view_revision: '9',
      access_epoch: null,
      data_epoch: null,
      data_digest: `${'0'.repeat(32)}:1`,
      window_anchor: '2026-09-24T20:00:00.000Z',
      grouping_key: null,
      issued_at_ms: now,
      expires_at_ms: now + 300_000,
      page_state: { object_ref_id: objectRefId },
    })
    expect(decoded.page_state.query_fingerprint).toBe(decoded.query_fingerprint)
  })

  it('passes only decoded validated page state to the compiler, never the token', async () => {
    executeBoardQuery.mockResolvedValueOnce({
      rows: [{ id: objectRefId }],
      has_more: true,
      next_page_state: {
        version: 1,
        query_fingerprint: boardQueryFingerprint(tenantId, query(), 50),
        sort_values: [],
        object_ref_id: objectRefId,
      },
      page_size: 50,
    })
    const { service } = harness({})
    const first = await service.runQuery(input())
    executeBoardQuery.mockClear()
    executeBoardQuery.mockResolvedValueOnce({
      rows: [],
      has_more: false,
      next_page_state: null,
      page_size: 50,
    })

    await service.runQuery(input({ page: { cursor: first.next_cursor } }))
    const compilerInput = executeBoardQuery.mock.calls[0]![1]
    expect(compilerInput.page.page_state).toMatchObject({ object_ref_id: objectRefId })
    expect(JSON.stringify(compilerInput)).not.toContain(first.next_cursor)
  })

  it('rejects malformed cursors before the compiler runs', async () => {
    const { service } = harness({})
    await expect(service.runQuery(input({ page: { cursor: 'not-signed' } }))).rejects.toMatchObject(
      {
        code: 'CURSOR_INVALID',
        statusCode: 400,
      }
    )
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })

  it('rejects an epoch change as stale and never silently restarts', async () => {
    executeBoardQuery.mockResolvedValueOnce({
      rows: [{ id: objectRefId }],
      has_more: true,
      next_page_state: {
        version: 1,
        query_fingerprint: boardQueryFingerprint(tenantId, query(), 50),
        sort_values: [],
        object_ref_id: objectRefId,
      },
      page_size: 50,
    })
    const { db, service } = harness({})
    const first = await service.runQuery(input())
    db.tables.board_query_epoch_current![0]!.epoch = '18'
    executeBoardQuery.mockClear()

    await expect(
      service.runQuery(input({ page: { cursor: first.next_cursor } }))
    ).rejects.toBeInstanceOf(BoardQueryCursorError)
    await expect(
      service.runQuery(input({ page: { cursor: first.next_cursor } }))
    ).rejects.toMatchObject({
      code: 'QUERY_SNAPSHOT_STALE',
      statusCode: 409,
    })
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })
})

describe('BoardQueryService custom field resolution', () => {
  it('passes only live query-compilable fields in the authenticated Board scope', async () => {
    const { service } = harness({
      fields: [
        field(),
        field({
          id: '11111111-2222-4333-8444-555555555551',
          key: 'local',
          scope: 'board_membership',
          board_id: boardId,
        }),
        field({ id: '11111111-2222-4333-8444-555555555552', key: 'native', is_system: true }),
        field({
          id: '11111111-2222-4333-8444-555555555553',
          key: 'retired',
          retired_in_schema_version: 2,
        }),
        field({
          id: '11111111-2222-4333-8444-555555555554',
          key: 'linked',
          field_type: 'relation',
        }),
      ],
    })
    await service.runQuery(input())
    expect(executeBoardQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId,
        customFields: [
          {
            id: '66666666-6666-4666-8666-666666666666',
            key: 'client_code',
            field_type: 'text',
            scope: 'object',
            board_id: null,
            config_json: null,
          },
          {
            id: '11111111-2222-4333-8444-555555555551',
            key: 'local',
            field_type: 'text',
            scope: 'board_membership',
            board_id: boardId,
            config_json: null,
          },
          {
            id: '11111111-2222-4333-8444-555555555554',
            key: 'linked',
            field_type: 'relation',
            scope: 'object',
            board_id: null,
            config_json: null,
          },
        ],
      })
    )
  })

  it('compiles an exact-Board local filter and refuses a field owned by another Board', async () => {
    const otherBoardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab'
    const local = field({
      id: '11111111-2222-4333-8444-555555555561',
      key: 'local_note',
      scope: 'board_membership',
      board_id: boardId,
    })
    const foreign = field({
      id: '11111111-2222-4333-8444-555555555562',
      key: 'foreign_note',
      scope: 'board_membership',
      board_id: otherBoardId,
    })
    const { service } = harness({ fields: [field(), local, foreign] })
    const compileThroughCanonicalPath = async (_executor: unknown, pageInput: unknown) => {
      const { db } = createRecordingKysely(() => [])
      compileBoardQuery(db, pageInput as Parameters<typeof compileBoardQuery>[1])
      return {
        rows: [],
        has_more: false,
        next_page_state: null,
        page_size: 50,
      }
    }
    executeBoardQuery.mockImplementationOnce(compileThroughCanonicalPath)

    await expect(
      service.runQuery(
        input({
          query: query({
            filter: {
              kind: 'condition',
              field_key: 'local_note',
              field_type: 'text',
              operator: 'eq',
              value: 'visible',
            },
          }),
        })
      )
    ).resolves.toMatchObject({ rows: [] })
    expect(executeBoardQuery.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        customFields: expect.arrayContaining([
          expect.objectContaining({ id: local.id, board_id: boardId }),
        ]),
      })
    )
    expect(executeBoardQuery.mock.calls[0]?.[1].customFields).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: foreign.id })])
    )

    executeBoardQuery.mockImplementationOnce(compileThroughCanonicalPath)
    await expect(
      service.runQuery(
        input({
          query: query({
            filter: {
              kind: 'condition',
              field_key: 'foreign_note',
              field_type: 'text',
              operator: 'eq',
              value: 'hidden',
            },
          }),
        })
      )
    ).rejects.toMatchObject({ code: 'unknown_field' })
  })
})

describe('BoardQueryService projected rows', () => {
  const nativeFieldId = '77777777-7777-4777-8777-777777777771'
  const membershipFieldId = '77777777-7777-4777-8777-777777777772'

  function projectedQuery(): BoardQuery {
    return query({
      projection: {
        row_mode: 'projected',
        fields: [
          { scope: 'object', field_id: nativeFieldId },
          { scope: 'object', field_id: '66666666-6666-4666-8666-666666666666' },
          { scope: 'board_membership', field_id: membershipFieldId },
        ],
      },
    })
  }

  it('resolves requested fields inside the tenant, type, and Board before compilation', async () => {
    const fields = [
      field({
        id: nativeFieldId,
        key: 'title',
        name: 'Title',
        is_system: true,
        native_column: 'title',
      }),
      field(),
      field({
        id: membershipFieldId,
        key: 'local_note',
        name: 'Local note',
        scope: 'board_membership',
        board_id: boardId,
      }),
    ]
    executeBoardQuery.mockResolvedValueOnce({
      rows: [
        {
          object_ref_id: objectRefId,
          record_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          cells: { [nativeFieldId]: { text: 'Ship it' } },
        },
      ],
      projection_fields: fields.map((row) => ({
        field: { scope: row.scope, field_id: row.id },
        field_key: row.key,
        field_type: row.field_type,
        name: row.name,
      })),
      has_more: false,
      next_page_state: null,
      page_size: 50,
    })
    const { service } = harness({ fields })

    const result = await service.runQuery(input({ query: projectedQuery() }))

    expect(result).toMatchObject({ row_mode: 'projected', rows: [{ object_ref_id: objectRefId }] })
    expect(executeBoardQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        projectionFields: expect.arrayContaining([
          expect.objectContaining({ id: nativeFieldId, native_column: 'title' }),
          expect.objectContaining({ id: membershipFieldId, scope: 'board_membership' }),
        ]),
      })
    )
  })

  it('fails closed for a cross-Board or cross-tenant field id without compiling', async () => {
    const { service } = harness({
      fields: [
        field({
          id: membershipFieldId,
          key: 'local_note',
          name: 'Local note',
          scope: 'board_membership',
          board_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa99',
        }),
        field({
          id: nativeFieldId,
          tenant_id: '11111111-1111-4111-8111-111111111199',
          key: 'title',
          name: 'Title',
          is_system: true,
          native_column: 'title',
        }),
      ],
    })

    await expect(service.runQuery(input({ query: projectedQuery() }))).rejects.toMatchObject({
      code: 'unknown_field',
    })
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })

  it('does not disclose an archived requested field', async () => {
    const archivedId = field().id as string
    const { service } = harness({ fields: [field({ archived_at: new Date() })] })
    await expect(
      service.runQuery(
        input({
          query: query({
            projection: {
              row_mode: 'projected',
              fields: [{ scope: 'object', field_id: archivedId }],
            },
          }),
        })
      )
    ).rejects.toMatchObject({ code: 'unknown_field' })
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })

  it('resolves select, status and multi_select for projection, still in tenant and Board', async () => {
    const selectId = '77777777-7777-4777-8777-7777777777a1'
    const statusId = '77777777-7777-4777-8777-7777777777a2'
    const tagsId = '77777777-7777-4777-8777-7777777777a3'
    const fields = [
      field({ id: selectId, key: 'client_priority', name: 'Priority', field_type: 'select' }),
      field({
        id: statusId,
        key: 'stage',
        name: 'Stage',
        field_type: 'status',
        scope: 'board_membership',
        board_id: boardId,
      }),
      field({ id: tagsId, key: 'tags', name: 'Tags', field_type: 'multi_select' }),
    ]
    executeBoardQuery.mockResolvedValueOnce({
      rows: [],
      projection_fields: [],
      has_more: false,
      next_page_state: null,
      page_size: 50,
    })
    const { service } = harness({ fields })
    await service.runQuery(
      input({
        query: query({
          projection: {
            row_mode: 'projected',
            fields: [
              { scope: 'object', field_id: selectId },
              { scope: 'board_membership', field_id: statusId },
              { scope: 'object', field_id: tagsId },
            ],
          },
        }),
      })
    )
    expect(executeBoardQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        projectionFields: [
          expect.objectContaining({ id: selectId, field_type: 'select' }),
          expect.objectContaining({ id: statusId, field_type: 'status' }),
          expect.objectContaining({ id: tagsId, field_type: 'multi_select' }),
        ],
      })
    )

    // A Board-local option field of another Board is still the same unknown_field refusal.
    executeBoardQuery.mockClear()
    const foreign = harness({
      fields: [
        field({
          id: statusId,
          key: 'stage',
          name: 'Stage',
          field_type: 'status',
          scope: 'board_membership',
          board_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa99',
        }),
      ],
    })
    await expect(
      foreign.service.runQuery(
        input({
          query: query({
            projection: {
              row_mode: 'projected',
              fields: [{ scope: 'board_membership', field_id: statusId }],
            },
          }),
        })
      )
    ).rejects.toMatchObject({ code: 'unknown_field' })
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })

  it('rejects a readable field type this projection slice cannot decode', async () => {
    const relationId = field().id as string
    const { service } = harness({ fields: [field({ field_type: 'relation' })] })
    await expect(
      service.runQuery(
        input({
          query: query({
            projection: {
              row_mode: 'projected',
              fields: [{ scope: 'object', field_id: relationId }],
            },
          }),
        })
      )
    ).rejects.toMatchObject({ code: 'field_type_mismatch' })
    expect(executeBoardQuery).not.toHaveBeenCalled()
  })

  it('preserves legacy Task rows and adds Task counts when projection is absent', async () => {
    const { service } = harness({})
    const result = await service.runQuery(input())
    expect(result).toEqual({
      mode: 'read_only',
      entity_type_key: 'task',
      board_id: boardId,
      storage_present: true,
      total: 1,
      unfiltered_total: 1,
      facets: {},
      rows: [{ id: objectRefId }],
      has_more: false,
      next_cursor: null,
      page_size: 50,
    })
  })
})

describe('BoardQueryService full-set metrics (CB-METRICS)', () => {
  const metricFieldId = '77777777-7777-4777-8777-777777777777'
  const computed = {
    state: 'complete',
    descriptors: [],
    grouping: null,
    groups_are_additive: true,
    global: { population_count: '3', results: [] },
    groups: [],
    group_total: null,
    hidden_group_count: null,
    groups_has_more: false,
  }

  function metricQuery() {
    return query({
      metrics: [
        {
          key: 'total',
          operation: 'sum',
          field: { scope: 'object', field_id: metricFieldId },
          filter: null,
        },
      ],
    })
  }

  it('adds a metrics section computed in the same snapshot, stamped with as_of and epoch', async () => {
    executeBoardQueryMetrics.mockResolvedValue(computed)
    const { service } = harness({
      fields: [field({ id: metricFieldId, key: 'amount', field_type: 'number', config_json: {} })],
    })
    const result = await service.runQuery(input({ query: metricQuery() }))
    expect(result.metrics).toEqual({
      ...computed,
      as_of: new Date(now).toISOString(),
      data_epoch: '17',
    })
    expect(compileBoardQueryMetrics).toHaveBeenCalledOnce()
    expect(executeBoardQueryMetrics).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId,
        metricFields: [expect.objectContaining({ id: metricFieldId, config_json: {} })],
      }),
      expect.objectContaining({ isolateFailure: true })
    )
    expect(result.rows).toEqual([{ id: objectRefId }])
  })

  it('reads a projected page and its metrics through the one combined statement', async () => {
    const page = {
      rows: [{ object_ref_id: objectRefId, record_id: objectRefId, cells: {} }],
      has_more: false,
      next_page_state: null,
      page_size: 50,
      projection_fields: [],
      row_membership_ids: [],
    }
    executeBoardQueryWithMetrics.mockResolvedValue({ page, metrics: computed })
    const { service } = harness({
      fields: [
        field({ id: metricFieldId, key: 'amount', field_type: 'number', config_json: {} }),
        field({
          id: '66666666-6666-4666-8666-666666666667',
          key: 'client_code',
          field_type: 'text',
        }),
      ],
    })
    const projected = {
      ...metricQuery(),
      // A sorted page reads the whole eligible set, so it shares one statement with the metrics.
      sort: [
        {
          field_key: 'client_code',
          field_type: 'text' as const,
          direction: 'asc' as const,
          nulls: null,
        },
      ],
      projection: {
        row_mode: 'projected' as const,
        fields: [{ scope: 'object' as const, field_id: '66666666-6666-4666-8666-666666666667' }],
      },
    }
    const result = await service.runQuery(input({ query: projected }))
    expect(executeBoardQueryWithMetrics).toHaveBeenCalledOnce()
    expect(executeBoardQueryWithMetrics).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId, query: projected }),
      expect.objectContaining({
        tenantId,
        metricFields: [expect.objectContaining({ id: metricFieldId })],
      }),
      expect.objectContaining({
        onFailure: expect.any(Function),
        onCombinedFailure: expect.any(Function),
      })
    )
    // Neither separate pass runs: the page and the section come from the one statement.
    expect(executeBoardQuery).not.toHaveBeenCalled()
    expect(executeBoardQueryMetrics).not.toHaveBeenCalled()
    expect(result.rows).toEqual(page.rows)
    expect(result.metrics).toEqual({
      ...computed,
      as_of: new Date(now).toISOString(),
      data_epoch: '17',
    })
  })

  it('keeps the separate statements for an unsorted, unfiltered projected page', async () => {
    executeBoardQueryMetrics.mockResolvedValue(computed)
    const { service } = harness({
      fields: [
        field({ id: metricFieldId, key: 'amount', field_type: 'number', config_json: {} }),
        field({ id: '66666666-6666-4666-8666-666666666667', key: 'client_code' }),
      ],
    })
    await service.runQuery(
      input({
        query: {
          ...metricQuery(),
          projection: {
            row_mode: 'projected' as const,
            fields: [
              { scope: 'object' as const, field_id: '66666666-6666-4666-8666-666666666667' },
            ],
          },
        },
      })
    )
    // Its page walks object_ref.id and stops after limit + 1 rows: nothing to share.
    expect(executeBoardQueryWithMetrics).not.toHaveBeenCalled()
    expect(executeBoardQuery).toHaveBeenCalledOnce()
    expect(executeBoardQueryMetrics).toHaveBeenCalledOnce()
  })

  it('refuses an unreadable metric field before any row work', async () => {
    const { service } = harness({
      fields: [field({ id: metricFieldId, archived_at: '2026-09-01T00:00:00.000Z' })],
    })
    await expect(service.runQuery(input({ query: metricQuery() }))).rejects.toMatchObject({
      code: 'unknown_field',
    })
    expect(executeBoardQuery).not.toHaveBeenCalled()
    expect(executeBoardQueryMetrics).not.toHaveBeenCalled()
  })

  it('never runs the metric pass and adds no key when neither metrics nor grouping is requested', async () => {
    const { service } = harness({})
    const result = await service.runQuery(input())
    expect('metrics' in result).toBe(false)
    expect(compileBoardQueryMetrics).not.toHaveBeenCalled()
    expect(executeBoardQueryMetrics).not.toHaveBeenCalled()
  })
})

describe('BoardQueryService BRD6 cell tokens and field writability', () => {
  const nativeFieldId = '77777777-7777-4777-8777-777777777781'
  const objectFieldId = '66666666-6666-4666-8666-666666666666'
  const membershipFieldId = '77777777-7777-4777-8777-777777777782'
  const recordId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const valueId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const membershipId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

  const fields = [
    field({
      id: nativeFieldId,
      key: 'title',
      name: 'Title',
      is_system: true,
      native_column: 'title',
    }),
    field(),
    field({
      id: membershipFieldId,
      key: 'local_note',
      name: 'Local note',
      scope: 'board_membership',
      board_id: boardId,
    }),
  ]

  function projectedQuery(overrides: Partial<BoardQuery> = {}): BoardQuery {
    return query({
      projection: {
        row_mode: 'projected',
        fields: [
          { scope: 'object', field_id: nativeFieldId },
          { scope: 'object', field_id: objectFieldId },
          { scope: 'board_membership', field_id: membershipFieldId },
        ],
      },
      ...overrides,
    })
  }

  const compilerRows = [
    {
      object_ref_id: objectRefId,
      record_id: recordId,
      cells: {
        [nativeFieldId]: { text: 'Ship it' },
        [objectFieldId]: { text: 'ACME' },
        [membershipFieldId]: null,
      },
    },
  ]
  const disclosures = fields.map((row) => ({
    field: { scope: row.scope, field_id: row.id },
    field_key: row.key,
    field_type: row.field_type,
    name: row.name,
  }))

  function mockProjectedPage(boardScoped = true, membershipIds: string[] | null = [membershipId]) {
    executeBoardQuery.mockResolvedValue({
      rows: compilerRows.map((row) => ({ ...row, cells: { ...row.cells } })),
      ...(boardScoped && membershipIds !== null ? { row_membership_ids: membershipIds } : {}),
      projection_fields: boardScoped ? disclosures : disclosures.slice(0, 2),
      has_more: false,
      next_page_state: null,
      page_size: 50,
    })
  }

  /** Behaves like the real reader: consult the fence it is handed, then answer from fixtures. */
  function mockTokenReader(answer: 'read' | 'failed' | 'failed_42703' = 'read') {
    executeBoardQueryCellTokens.mockImplementation(
      async (
        executor: unknown,
        _input: unknown,
        options: { fence: ((e: unknown) => Promise<boolean>) | null }
      ) => {
        if (options.fence !== null && !(await options.fence(executor))) {
          return { state: 'fence_failed' }
        }
        if (answer === 'failed') {
          return { state: 'failed', undefinedColumn: false, error: new Error('timeout') }
        }
        if (answer === 'failed_42703') {
          return {
            state: 'failed',
            undefinedColumn: true,
            error: Object.assign(new Error('undefined column'), { code: '42703' }),
          }
        }
        return {
          state: 'read',
          tokens: new Map([
            [
              objectRefId,
              {
                [objectFieldId]: { value_id: valueId, value_revision: '4' },
                [membershipFieldId]: null,
              },
            ],
          ]),
        }
      }
    )
  }

  const human = (overrides: Partial<Parameters<BoardQueryService['runQuery']>[0]> = {}) =>
    input({
      principal: {
        id: principalId,
        tenantRole: 'user',
        isPlatformAdmin: false,
        requesterKind: 'human',
      },
      query: projectedQuery(),
      ...overrides,
    })

  /** Unwritable fields carry no `writable` key: the disclosures exactly as they always were. */
  const allFalse = () => disclosures

  it('carries tokens and schema-rule writability when the fence passes (schema mode, human)', async () => {
    mockProjectedPage()
    mockTokenReader()
    const fence = vi.fn(async () => true)
    const { service } = harness({ fields, mode: 'schema', valueRevisionFence: fence })

    const result = await service.runQuery(human())

    expect(fence).toHaveBeenCalledOnce()
    expect(executeBoardQueryCellTokens).toHaveBeenCalledWith(
      expect.anything(),
      {
        tenantId,
        boardId,
        fields: expect.arrayContaining([
          expect.objectContaining({ id: objectFieldId }),
          expect.objectContaining({ id: membershipFieldId }),
        ]),
        rows: [{ object_ref_id: objectRefId, board_membership_id: membershipId }],
      },
      expect.objectContaining({ fence: expect.any(Function) })
    )
    expect(result).toMatchObject({
      row_mode: 'projected',
      fields: [
        // A native column has no value row: the schema rule refuses it (`system_field`).
        disclosures[0],
        expect.objectContaining({
          field: { scope: 'object', field_id: objectFieldId },
          writable: true,
        }),
        expect.objectContaining({
          field: { scope: 'board_membership', field_id: membershipFieldId },
          writable: true,
        }),
      ],
      rows: [
        {
          object_ref_id: objectRefId,
          record_id: recordId,
          // The membership the row read joined: the key of the inline cell write.
          board_membership_id: membershipId,
          cells: compilerRows[0]!.cells,
          // `null`: no value row was observed for the Board-local cell.
          cell_tokens: {
            [objectFieldId]: { value_id: valueId, value_revision: '4' },
            [membershipFieldId]: null,
          },
        },
      ],
    })
    // An unwritable field carries no `writable` key at all: absent means not writable.
    expect('fields' in result && 'writable' in result.fields[0]!).toBe(false)
    expect(BoardQueryResultResponseSchema.safeParse(result).success).toBe(true)
  })

  it('projects User through the existing value token fence without enabling query operators', async () => {
    const userFieldId = '77777777-7777-4777-8777-777777777783'
    const userValueId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeef'
    const userProfileId = '99999999-9999-4999-8999-999999999999'
    const userField = field({
      id: userFieldId,
      key: 'reviewer',
      name: 'Reviewer',
      field_type: 'user',
    })
    const userDisclosure = {
      field: { scope: 'object', field_id: userFieldId },
      field_key: 'reviewer',
      field_type: 'user',
      name: 'Reviewer',
    }
    const userQuery = query({
      projection: {
        row_mode: 'projected',
        include_membership: true,
        fields: [{ scope: 'object', field_id: userFieldId }],
      },
    })
    executeBoardQuery.mockResolvedValueOnce({
      rows: [
        {
          object_ref_id: objectRefId,
          record_id: recordId,
          cells: { [userFieldId]: { text: userProfileId } },
        },
      ],
      row_membership_ids: [membershipId],
      projection_fields: [userDisclosure],
      has_more: false,
      next_page_state: null,
      page_size: 50,
    })
    executeBoardQueryCellTokens.mockImplementation(async (_executor, tokenInput, options) => {
      if (options.fence !== null && !(await options.fence(_executor))) {
        return { state: 'fence_failed' }
      }
      expect(tokenInput.fields).toEqual([expect.objectContaining({ id: userFieldId })])
      return {
        state: 'read',
        tokens: new Map([
          [objectRefId, { [userFieldId]: { value_id: userValueId, value_revision: '2' } }],
        ]),
      }
    })
    const fence = vi.fn(async () => true)
    const { service } = harness({
      fields: [userField],
      mode: 'schema',
      valueRevisionFence: fence,
    })

    const result = await service.runQuery(human({ query: userQuery }))

    expect(fence).toHaveBeenCalledOnce()
    expect(executeBoardQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        customFields: [expect.objectContaining({ id: userFieldId, field_type: 'user' })],
        projectionFields: [expect.objectContaining({ id: userFieldId, field_type: 'user' })],
      })
    )
    expect(executeBoardQueryCellTokens).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        fields: [expect.objectContaining({ id: userFieldId })],
        rows: [{ object_ref_id: objectRefId, board_membership_id: membershipId }],
      }),
      expect.objectContaining({ fence: expect.any(Function) })
    )
    expect(result).toMatchObject({
      row_mode: 'projected',
      fields: [{ ...userDisclosure, writable: true }],
      rows: [
        {
          object_ref_id: objectRefId,
          cells: { [userFieldId]: { text: userProfileId } },
          board_membership_id: membershipId,
          cell_tokens: {
            [userFieldId]: { value_id: userValueId, value_revision: '2' },
          },
        },
      ],
    })
  })

  it.each([
    ['passes', true],
    ['fails', false],
  ])(
    'gives a projected select field a token and writable only when the fence %s',
    async (_label, passes) => {
      const selectId = '77777777-7777-4777-8777-7777777777b1'
      const selectField = field({
        id: selectId,
        key: 'client_priority',
        name: 'Priority',
        field_type: 'select',
      })
      const selectDisclosure = {
        field: { scope: 'object', field_id: selectId },
        field_key: 'client_priority',
        field_type: 'select',
        name: 'Priority',
      }
      const row = {
        object_ref_id: objectRefId,
        record_id: recordId,
        cells: { [selectId]: { option_key: 'high' } },
      }
      executeBoardQuery.mockResolvedValue({
        rows: [{ ...row, cells: { ...row.cells } }],
        row_membership_ids: [membershipId],
        projection_fields: [selectDisclosure],
        has_more: false,
        next_page_state: null,
        page_size: 50,
      })
      executeBoardQueryCellTokens.mockImplementation(
        async (
          executor: unknown,
          tokenInput: { fields: { id: string }[] },
          options: { fence: ((e: unknown) => Promise<boolean>) | null }
        ) => {
          if (options.fence !== null && !(await options.fence(executor))) {
            return { state: 'fence_failed' }
          }
          expect(tokenInput.fields.map((f) => f.id)).toEqual([selectId])
          return {
            state: 'read',
            tokens: new Map([
              [objectRefId, { [selectId]: { value_id: valueId, value_revision: '3' } }],
            ]),
          }
        }
      )
      const { service } = harness({
        fields: [selectField],
        mode: 'schema',
        valueRevisionFence: async () => passes,
      })
      const result = await service.runQuery(
        human({
          query: query({
            projection: {
              row_mode: 'projected',
              fields: [{ scope: 'object', field_id: selectId }],
            },
          }),
        })
      )
      if (passes) {
        expect(result.rows[0]).toMatchObject({
          board_membership_id: membershipId,
          cell_tokens: { [selectId]: { value_id: valueId, value_revision: '3' } },
        })
        expect('fields' in result && result.fields).toEqual([
          { ...selectDisclosure, writable: true },
        ])
      } else {
        expect(JSON.stringify(result.rows)).toBe(JSON.stringify([row]))
        expect(JSON.stringify('fields' in result && result.fields)).toBe(
          JSON.stringify([selectDisclosure])
        )
      }
    }
  )

  it('keeps projected rows byte-identical and every field unwritable when the fence fails', async () => {
    mockProjectedPage()
    mockTokenReader()
    const fence = vi.fn(async () => false)
    const { service } = harness({ fields, mode: 'schema', valueRevisionFence: fence })

    const result = await service.runQuery(human())

    expect(fence).toHaveBeenCalledOnce()
    expect(JSON.stringify(result.rows)).toBe(JSON.stringify(compilerRows))
    expect('fields' in result && result.fields).toEqual(allFalse())
    expect(result.rows.some((row) => 'cell_tokens' in row)).toBe(false)
    expect(result.rows.some((row) => 'board_membership_id' in row)).toBe(false)
    expect(BoardQueryResultResponseSchema.safeParse(result).success).toBe(true)
    // The whole envelope, byte for byte, is the projected response this branch did not change.
    expect(JSON.stringify(result)).toBe(
      JSON.stringify({
        mode: 'schema',
        entity_type_key: 'task',
        board_id: boardId,
        storage_present: true,
        rows: compilerRows,
        has_more: false,
        next_cursor: null,
        page_size: 50,
        row_mode: 'projected',
        fields: disclosures,
      })
    )
  })

  it('reads no tokens when the row page did not carry its membership ids', async () => {
    mockProjectedPage(true, null)
    mockTokenReader()
    const fence = vi.fn(async () => true)
    const { service } = harness({ fields, mode: 'schema', valueRevisionFence: fence })
    const result = await service.runQuery(human())
    expect(executeBoardQueryCellTokens).not.toHaveBeenCalled()
    expect(JSON.stringify(result.rows)).toBe(JSON.stringify(compilerRows))
    expect('fields' in result && result.fields).toEqual(allFalse())
  })

  it('does not read tokens at all outside schema mode (read_only), rows byte-identical', async () => {
    mockProjectedPage()
    const fence = vi.fn(async () => true)
    const { service } = harness({ fields, mode: 'read_only', valueRevisionFence: fence })
    const result = await service.runQuery(human())
    expect(executeBoardQueryCellTokens).not.toHaveBeenCalled()
    expect(fence).not.toHaveBeenCalled()
    expect(JSON.stringify(result.rows)).toBe(JSON.stringify(compilerRows))
    expect('fields' in result && result.fields).toEqual(allFalse())
  })

  it.each([
    ['an agent', 'agent' as const],
    ['a system caller', 'system' as const],
    ['an undeclared requester', undefined],
  ])('never hands %s a token or a writable field', async (_label, requesterKind) => {
    mockProjectedPage()
    const fence = vi.fn(async () => true)
    const { service } = harness({ fields, mode: 'schema', valueRevisionFence: fence })
    const result = await service.runQuery(
      human({
        principal: { id: principalId, tenantRole: 'admin', isPlatformAdmin: false, requesterKind },
      })
    )
    expect(executeBoardQueryCellTokens).not.toHaveBeenCalled()
    expect(fence).not.toHaveBeenCalled()
    expect(JSON.stringify(result.rows)).toBe(JSON.stringify(compilerRows))
    expect('fields' in result && result.fields.every((f) => !('writable' in f))).toBe(true)
  })

  it('reads no tokens for a query without a Board: a cell is addressed through its membership', async () => {
    mockProjectedPage(false)
    const fence = vi.fn(async () => true)
    const { service } = harness({
      fields: fields.slice(0, 2),
      mode: 'schema',
      valueRevisionFence: fence,
    })
    const result = await service.runQuery(
      human({
        query: query({
          scope: { entity_type_key: 'task', board_id: null },
          projection: {
            row_mode: 'projected',
            fields: [
              { scope: 'object', field_id: nativeFieldId },
              { scope: 'object', field_id: objectFieldId },
            ],
          },
        }),
      })
    )
    expect(executeBoardQueryCellTokens).not.toHaveBeenCalled()
    expect('fields' in result && result.fields.every((f) => !('writable' in f))).toBe(true)
  })

  it('drops tokens and writability but keeps the rows when the token read fails', async () => {
    mockProjectedPage()
    mockTokenReader('failed')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { service } = harness({ fields, mode: 'schema', valueRevisionFence: async () => true })
    const result = await service.runQuery(human())
    expect(JSON.stringify(result.rows)).toBe(JSON.stringify(compilerRows))
    expect('fields' in result && result.fields).toEqual(allFalse())
    expect(warn).toHaveBeenCalledWith(
      '[BoardQueryService] cell tokens unavailable; rows returned without them',
      { board_id: boardId, error: 'Error', sqlstate: null }
    )
    warn.mockRestore()
  })

  it('drops tokens but keeps the rows when the token reader itself throws', async () => {
    mockProjectedPage()
    executeBoardQueryCellTokens.mockRejectedValue(new Error('savepoint refused'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { service } = harness({ fields, mode: 'schema', valueRevisionFence: async () => true })
    const result = await service.runQuery(human())
    expect(JSON.stringify(result.rows)).toBe(JSON.stringify(compilerRows))
    expect('fields' in result && result.fields).toEqual(allFalse())
    warn.mockRestore()
  })

  it('keeps a pass for 60 s, a failure for 10 s, and drops a pass on 42703', async () => {
    mockProjectedPage()
    mockTokenReader()
    let clock = now
    let passes = true
    const fence = vi.fn(async () => passes)
    const { service } = harness({
      fields,
      mode: 'schema',
      clock: () => clock,
      valueRevisionFence: fence,
    })

    await service.runQuery(human())
    expect(fence).toHaveBeenCalledTimes(1)
    expect(service.valueRevisionFenceCached).toBe(true)

    // Within the TTL the kept pass is used: the reader is handed no fence.
    clock = now + 59_999
    await service.runQuery(human())
    expect(fence).toHaveBeenCalledTimes(1)
    expect(executeBoardQueryCellTokens.mock.calls[1]?.[2]).toEqual({ fence: null })

    // After the TTL it is measured again; a failure is kept for the short read-side negative TTL.
    clock = now + 60_000
    passes = false
    const refused = await service.runQuery(human())
    expect(fence).toHaveBeenCalledTimes(2)
    expect(service.valueRevisionFenceCached).toBe(false)
    expect(service.valueRevisionFenceNegativeCached).toBe(true)
    expect(refused.rows.some((row) => 'cell_tokens' in row)).toBe(false)
    const readerCalls = executeBoardQueryCellTokens.mock.calls.length

    // Inside the negative TTL: no probe, no savepoint, no read at all — and still no tokens.
    clock = now + 60_000 + 9_999
    const skipped = await service.runQuery(human())
    expect(fence).toHaveBeenCalledTimes(2)
    expect(executeBoardQueryCellTokens.mock.calls.length).toBe(readerCalls)
    expect(JSON.stringify(skipped.rows)).toBe(JSON.stringify(compilerRows))
    expect('fields' in skipped && skipped.fields).toEqual(disclosures)

    // At 10 s it is re-probed; still failing, so it is kept again.
    clock = now + 70_000
    await service.runQuery(human())
    expect(fence).toHaveBeenCalledTimes(3)
    expect(service.valueRevisionFenceNegativeCached).toBe(true)

    // Once it passes, the failure is forgotten and the pass is kept.
    clock = now + 80_000
    passes = true
    await service.runQuery(human())
    expect(fence).toHaveBeenCalledTimes(4)
    expect(service.valueRevisionFenceNegativeCached).toBe(false)
    expect(service.valueRevisionFenceCached).toBe(true)

    // A 42703 from the read: the kept pass is dropped at once.
    mockTokenReader('failed_42703')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const dropped = await service.runQuery(human())
    warn.mockRestore()
    expect(service.valueRevisionFenceCached).toBe(false)
    expect(JSON.stringify(dropped.rows)).toBe(JSON.stringify(compilerRows))
  })

  it('emits no writable and reads nothing for an empty page, even with a passing fence', async () => {
    executeBoardQuery.mockResolvedValue({
      rows: [],
      row_membership_ids: [],
      projection_fields: disclosures,
      has_more: false,
      next_page_state: null,
      page_size: 50,
    })
    mockTokenReader()
    const fence = vi.fn(async () => true)
    const { service } = harness({ fields, mode: 'schema', valueRevisionFence: fence })
    const result = await service.runQuery(human())
    expect(executeBoardQueryCellTokens).not.toHaveBeenCalled()
    expect(fence).not.toHaveBeenCalled()
    expect(result.rows).toEqual([])
    expect(JSON.stringify('fields' in result && result.fields)).toBe(JSON.stringify(disclosures))
  })

  it.each([
    ['the savepoint itself fails', 0],
    // 0 savepoint, 1 object read, 2 Board-local read, 3 rollback to, 4 release.
    ['release fails after a successful rollback', 4],
  ])(
    'keeps the rows intact when %s (real reader, no repeated savepoint step)',
    async (_label, failingIndex) => {
      const actual = await vi.importActual<typeof import('../../services/BoardQueryCellTokens')>(
        '../../services/BoardQueryCellTokens'
      )
      const recording = createRecordingKysely((index) => {
        if (index === failingIndex) {
          throw Object.assign(new Error('savepoint step failed'), { code: '3B001' })
        }
        return []
      })
      executeBoardQueryCellTokens.mockImplementation((_tx, tokenInput, options) =>
        actual.executeBoardQueryCellTokens(recording.db, tokenInput, options)
      )
      mockProjectedPage()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { service } = harness({ fields, mode: 'schema', valueRevisionFence: async () => true })
      const result = await service.runQuery(human())
      warn.mockRestore()

      expect(JSON.stringify(result.rows)).toBe(JSON.stringify(compilerRows))
      expect(JSON.stringify('fields' in result && result.fields)).toBe(JSON.stringify(disclosures))
      const statements = recording.queries.map((query) => query.sql)
      const rollbacks = statements.filter((sql) => sql.startsWith('rollback to savepoint'))
      const releases = statements.filter((sql) => sql.startsWith('release savepoint'))
      if (failingIndex === 0) {
        // No savepoint exists, so nothing may be rolled back to or released.
        expect(statements).toEqual(['savepoint board_query_cell_tokens'])
      } else {
        expect(rollbacks).toHaveLength(1)
        expect(releases).toHaveLength(1)
        expect(statements.at(-1)).toBe('release savepoint board_query_cell_tokens')
      }
    }
  )

  it('keeps a Task query without projection free of cell tokens for a human in schema mode', async () => {
    const { service } = harness({ mode: 'schema', valueRevisionFence: async () => true })
    const result = await service.runQuery(human({ query: query() }))
    expect(executeBoardQueryCellTokens).not.toHaveBeenCalled()
    expect(result).toEqual({
      mode: 'schema',
      entity_type_key: 'task',
      board_id: boardId,
      storage_present: true,
      total: 1,
      unfiltered_total: 1,
      facets: {},
      rows: [{ id: objectRefId }],
      has_more: false,
      next_cursor: null,
      page_size: 50,
    })
  })
})

describe('BoardQueryService Kanban move inputs (projection.include_membership)', () => {
  const fieldId = '66666666-6666-4666-8666-666666666666'
  const recordId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const membershipId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const disclosure = {
    field: { scope: 'object', field_id: fieldId },
    field_key: 'client_code',
    field_type: 'text',
    name: 'Client code',
  }
  const compilerRows = [
    { object_ref_id: objectRefId, record_id: recordId, cells: { [fieldId]: { text: 'ACME' } } },
  ]

  function flagged(include_membership?: boolean, board: string | null = boardId): BoardQuery {
    return query({
      scope: { entity_type_key: 'task', board_id: board },
      projection: {
        row_mode: 'projected',
        fields: [{ scope: 'object', field_id: fieldId }],
        ...(include_membership === undefined ? {} : { include_membership }),
      },
    })
  }

  function mockPage(
    extra: { row_membership_ids?: string[]; row_membership_versions?: string[] } = {
      row_membership_ids: [membershipId],
      row_membership_versions: ['7'],
    },
    page: Partial<{ has_more: boolean; next_page_state: unknown }> = {}
  ) {
    executeBoardQuery.mockResolvedValue({
      rows: compilerRows.map((row) => ({ ...row, cells: { ...row.cells } })),
      ...extra,
      projection_fields: [disclosure],
      has_more: false,
      next_page_state: null,
      page_size: 50,
      ...page,
    })
  }

  const run = (service: BoardQueryService, query: BoardQuery, cursor?: string | null) =>
    service.runQuery(input({ query, ...(cursor === undefined ? {} : { page: { cursor } }) }))

  it('carries board_membership_id and membership_version per row, without any fence', async () => {
    mockPage()
    const fence = vi.fn(async () => true)
    // read_only mode and an undeclared requester: neither gates move inputs.
    const { service } = harness({ mode: 'read_only', valueRevisionFence: fence })
    const result = await run(service, flagged(true))
    expect(fence).not.toHaveBeenCalled()
    expect(executeBoardQueryCellTokens).not.toHaveBeenCalled()
    expect(result.rows).toEqual([
      { ...compilerRows[0], board_membership_id: membershipId, membership_version: '7' },
    ])
    expect(JSON.stringify(result.rows[0])).toBe(
      JSON.stringify({
        ...compilerRows[0],
        board_membership_id: membershipId,
        membership_version: '7',
      })
    )
    expect(BoardQueryResultResponseSchema.safeParse(result).success).toBe(true)
    // No view context in a BoardQuery: no view order token is invented.
    expect(JSON.stringify(result)).not.toContain('order_version')
  })

  it.each([
    ['absent', undefined],
    ['false', false],
  ])(
    'is byte-identical to a plain projected response when the flag is %s',
    async (_label, flag) => {
      mockPage({ row_membership_ids: [membershipId] })
      const { service } = harness({ mode: 'read_only' })
      const result = await run(service, flagged(flag))
      expect(JSON.stringify(result)).toBe(
        JSON.stringify({
          mode: 'read_only',
          entity_type_key: 'task',
          board_id: boardId,
          storage_present: true,
          rows: compilerRows,
          has_more: false,
          next_cursor: null,
          page_size: 50,
          row_mode: 'projected',
          fields: [disclosure],
        })
      )
    }
  )

  it('adds nothing on a query without a Board', async () => {
    mockPage({})
    const { service } = harness({ mode: 'read_only' })
    const result = await run(service, flagged(true, null))
    expect(JSON.stringify(result.rows)).toBe(JSON.stringify(compilerRows))
  })

  it.each([
    ['a missing version list', { row_membership_ids: [membershipId] }],
    ['a malformed version', { row_membership_ids: [membershipId], row_membership_versions: ['0'] }],
    [
      'a malformed membership id',
      { row_membership_ids: ['not-a-uuid'], row_membership_versions: ['3'] },
    ],
  ])('gives no row move inputs for %s', async (_label, extra) => {
    mockPage(extra)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { service } = harness({ mode: 'read_only' })
    const result = await run(service, flagged(true))
    warn.mockRestore()
    expect(JSON.stringify(result.rows)).toBe(JSON.stringify(compilerRows))
  })

  it("keeps the tokens' membership id but drops the version when versions are malformed", async () => {
    mockPage({ row_membership_ids: [membershipId], row_membership_versions: ['0'] })
    executeBoardQueryCellTokens.mockResolvedValue({
      state: 'read',
      tokens: new Map([[objectRefId, { [fieldId]: null }]]),
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { service } = harness({
      mode: 'schema',
      fields: [field()],
      valueRevisionFence: async () => true,
    })
    const result = await service.runQuery(
      input({
        principal: {
          id: principalId,
          tenantRole: 'user',
          isPlatformAdmin: false,
          requesterKind: 'human',
        },
        query: flagged(true),
      })
    )
    warn.mockRestore()
    // Move inputs fail closed as a set; the cell-token path still addresses the row.
    expect(Object.keys(result.rows[0]!)).toEqual([
      'object_ref_id',
      'record_id',
      'cells',
      'board_membership_id',
      'cell_tokens',
    ])
    expect(result.rows[0]).toMatchObject({
      board_membership_id: membershipId,
      cell_tokens: { [fieldId]: null },
    })
    expect('membership_version' in result.rows[0]!).toBe(false)
  })

  it('emits board_membership_id once, before the tokens, when tokens and move inputs coincide', async () => {
    mockPage()
    executeBoardQueryCellTokens.mockResolvedValue({
      state: 'read',
      tokens: new Map([[objectRefId, { [fieldId]: null }]]),
    })
    const { service } = harness({
      mode: 'schema',
      fields: [field()],
      valueRevisionFence: async () => true,
    })
    const result = await service.runQuery(
      input({
        principal: {
          id: principalId,
          tenantRole: 'user',
          isPlatformAdmin: false,
          requesterKind: 'human',
        },
        query: flagged(true),
      })
    )
    expect(Object.keys(result.rows[0]!)).toEqual([
      'object_ref_id',
      'record_id',
      'cells',
      'board_membership_id',
      'membership_version',
      'cell_tokens',
    ])
    expect(result.rows[0]).toMatchObject({
      board_membership_id: membershipId,
      membership_version: '7',
      cell_tokens: { [fieldId]: null },
    })
  })

  it('continues a cursor minted without the flag when the flag is added, and not across a row change', async () => {
    const { service } = harness({ mode: 'read_only' })
    const withoutFlag = flagged(undefined)
    mockPage(
      { row_membership_ids: [membershipId] },
      {
        has_more: true,
        next_page_state: {
          version: 1,
          // The page state carries the service's own fingerprint: resolved fields included.
          query_fingerprint: boardQueryFingerprint(tenantId, withoutFlag, 50, [
            {
              id: fieldId,
              key: 'client_code',
              name: 'Client code',
              field_type: 'text',
              scope: 'object',
              is_system: false,
              native_column: null,
            },
          ]),
          sort_values: [],
          object_ref_id: objectRefId,
        },
      }
    )
    const first = await run(service, withoutFlag)
    expect(first.next_cursor).toEqual(expect.any(String))

    mockPage()
    await expect(run(service, flagged(true), first.next_cursor)).resolves.toMatchObject({
      rows: [{ board_membership_id: membershipId, membership_version: '7' }],
    })
    // The other pole: a query that changes rows does not accept the same cursor.
    await expect(
      run(
        service,
        {
          ...flagged(true),
          sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: null }],
        },
        first.next_cursor
      )
    ).rejects.toBeInstanceOf(BoardQueryCursorError)
  })
})
