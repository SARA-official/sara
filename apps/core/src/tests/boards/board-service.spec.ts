import { beforeEach, describe, expect, it, vi } from 'vitest'

const { bumpBoardQueryEpoch } = vi.hoisted(() => ({
  bumpBoardQueryEpoch: vi.fn(async () => undefined),
}))

vi.mock('../../config/database', () => ({ getDatabase: vi.fn(() => undefined) }))
vi.mock('../../services/BoardQueryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/BoardQueryService')>()
  return { ...actual, bumpBoardQueryEpoch }
})

import { BoardService, type TaskBoard } from '../../services/BoardService'
import { boardMembershipService } from '../../services/BoardMembershipService'
import { TaskBoardService } from '../../services/TaskBoardService'
import { NOOP_NATIVE_ENTITY_TYPE_ENSURER } from './brd3-native-entity-type-seed-fake-db'

interface QueryResult {
  first?: unknown
  rows?: unknown[] | (() => unknown[])
}

function query(result: QueryResult = {}) {
  const joins: Array<{ table: string; refs: unknown[][]; predicates: unknown[][] }> = []
  const chain: any = { joins }
  for (const method of [
    'select',
    'selectAll',
    'where',
    'groupBy',
    'orderBy',
    'limit',
    'returning',
    'returningAll',
    'set',
    'values',
    'forUpdate',
    'forShare',
  ]) {
    chain[method] = vi.fn(() => chain)
  }
  for (const method of ['leftJoin', 'innerJoin']) {
    chain[method] = vi.fn((table: string, callback: unknown) => {
      const refs: unknown[][] = []
      const predicates: unknown[][] = []
      const join: any = {
        onRef: vi.fn((...args: unknown[]) => {
          refs.push(args)
          return join
        }),
        on: vi.fn((...args: unknown[]) => {
          predicates.push(args)
          return join
        }),
      }
      if (typeof callback === 'function') callback(join)
      joins.push({ table, refs, predicates })
      return chain
    })
  }
  chain.onConflict = vi.fn(() => chain)
  const rows = () => (typeof result.rows === 'function' ? result.rows() : (result.rows ?? []))
  chain.execute = vi.fn(async () => rows())
  chain.executeTakeFirst = vi.fn(async () => result.first ?? rows()[0])
  chain.executeTakeFirstOrThrow = vi.fn(async () => {
    const value = result.first ?? rows()[0]
    if (value === undefined) throw new Error('No result')
    return value
  })
  return chain
}

function fakeDatabase(input: {
  selects?: Record<string, any[]>
  inserts?: Record<string, any[]>
  updates?: Record<string, any[]>
  deletes?: Record<string, any[]>
  capabilities?: boolean[]
}) {
  const take = (kind: string, table: string, queues: Record<string, any[]>) => {
    const next = queues[table]?.shift()
    if (!next) throw new Error(`Unexpected ${kind} for ${table}`)
    return next
  }
  const selects = Object.fromEntries(
    Object.entries(input.selects ?? {}).map(([table, queues]) => [table, [...queues]])
  )
  const inserts = Object.fromEntries(
    Object.entries(input.inserts ?? {}).map(([table, queues]) => [table, [...queues]])
  )
  const updates = Object.fromEntries(
    Object.entries(input.updates ?? {}).map(([table, queues]) => [table, [...queues]])
  )
  const deletes = Object.fromEntries(
    Object.entries(input.deletes ?? {}).map(([table, queues]) => [table, [...queues]])
  )
  const capabilities = [...(input.capabilities ?? [])]
  const db: any = {
    selectNoFrom: vi.fn(() => {
      const available = capabilities.shift()
      if (available === undefined) throw new Error('Unexpected board_scope capability check')
      return query({ first: { board_scope_table: available ? 'board_scope' : null } })
    }),
    selectFrom: vi.fn((table: string) => take('select', table, selects)),
    insertInto: vi.fn((table: string) => take('insert', table, inserts)),
    updateTable: vi.fn((table: string) => take('update', table, updates)),
    deleteFrom: vi.fn((table: string) => take('delete', table, deletes)),
  }
  db.transaction = vi.fn(() => ({ execute: (callback: (trx: any) => unknown) => callback(db) }))
  return db
}

const tenantId = '11111111-1111-4111-8111-111111111111'
const boardId = '22222222-2222-4222-8222-222222222222'
const taskEntityTypeId = '22222222-2222-4222-8222-222222222223'
const customEntityTypeId = '22222222-2222-4222-8222-222222222224'
const defaultViewId = '22222222-2222-4222-8222-222222222225'
const initiativeA = '33333333-3333-4333-8333-333333333333'
const initiativeB = '44444444-4444-4444-8444-444444444444'
const goalId = '55555555-5555-4555-8555-555555555555'
const hatA = '66666666-6666-4666-8666-666666666666'
const hatB = '77777777-7777-4777-8777-777777777777'
const now = new Date('2026-07-13T16:30:00.000Z')

function boardRow(overrides: Record<string, unknown> = {}) {
  return {
    id: boardId,
    tenant_id: tenantId,
    name: 'Delivery Board',
    description: 'Canonical board',
    inactivity_days: '3',
    owner_type: 'none',
    initiative_id: null,
    initiative_name: null,
    goal_id: null,
    goal_title: null,
    hat_id: null,
    primary_entity_type_id: taskEntityTypeId,
    version: '7',
    primary_entity_kind: 'system',
    primary_entity_backing_type: 'native_table',
    primary_entity_backing_object_type: 'task',
    default_view_id: defaultViewId,
    task_count: '2',
    archived_at: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  }
}

function storedScope(overrides: Record<string, unknown> = {}) {
  return {
    id: '88888888-8888-4888-8888-888888888888',
    tenant_id: tenantId,
    board_id: boardId,
    scope_type: 'initiative',
    mode: 'include',
    scope_object_ref_id: '99999999-9999-4999-8999-999999999999',
    include_descendants: false,
    is_default_creation_context: false,
    sort_order: 0,
    created_at: now,
    updated_at: now,
    ...overrides,
  }
}

function entityTypeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: taskEntityTypeId,
    key: 'task',
    entity_kind: 'system',
    backing_type: 'native_table',
    backing_object_type: 'task',
    backing_table: 'task',
    status: 'active',
    archived_at: null,
    ...overrides,
  }
}

describe('BoardService', () => {
  beforeEach(() => bumpBoardQueryEpoch.mockClear())

  it('keeps the legacy list shape and qualifies Board reads by tenant', async () => {
    const listQuery = query({ rows: [boardRow()] })
    const db = fakeDatabase({ selects: { 'task_board as board': [listQuery] } })
    const service = new BoardService(db, NOOP_NATIVE_ENTITY_TYPE_ENSURER)

    const boards = await service.list(tenantId)

    expect(boards).toEqual([
      {
        id: boardId,
        tenant_id: tenantId,
        name: 'Delivery Board',
        description: 'Canonical board',
        inactivity_days: 3,
        owner_type: 'none',
        initiative_id: null,
        initiative_name: null,
        goal_id: null,
        goal_title: null,
        hat_id: null,
        task_count: 2,
        archived_at: null,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
    ])
    expect(listQuery.where).toHaveBeenCalledWith('board.tenant_id', '=', tenantId)
    expect(listQuery.where).toHaveBeenCalledWith('board.archived_at', 'is', null)
    expect(listQuery.joins).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'initiative as initiative',
          refs: expect.arrayContaining([['initiative.tenant_id', '=', 'board.tenant_id']]),
        }),
        expect.objectContaining({
          table: 'initiative_goal as goal',
          refs: expect.arrayContaining([['goal.tenant_id', '=', 'board.tenant_id']]),
        }),
        expect.objectContaining({
          table: 'entity_type_definition as primary_entity',
          refs: expect.arrayContaining([
            ['primary_entity.id', '=', 'board.primary_entity_type_id'],
            ['primary_entity.tenant_id', '=', 'board.tenant_id'],
          ]),
        }),
        expect.objectContaining({
          table: 'board_view_config as default_view',
          refs: expect.arrayContaining([
            ['default_view.board_id', '=', 'board.id'],
            ['default_view.tenant_id', '=', 'board.tenant_id'],
          ]),
          predicates: expect.arrayContaining([
            ['default_view.visibility', '=', 'shared'],
            ['default_view.is_default', '=', true],
            ['default_view.archived_at', 'is', null],
          ]),
        }),
      ])
    )
  })

  it.each([
    { mode: 'read_only', queryEnabled: true },
    { mode: 'schema', queryEnabled: true },
    { mode: 'legacy', queryEnabled: false },
  ] as const)(
    'maps native Task and custom Boards to truthful canonical read DTOs in $mode mode',
    async ({ mode, queryEnabled }) => {
      const customBoardId = '22222222-2222-4222-8222-222222222226'
      const listQuery = query({
        rows: [
          boardRow(),
          boardRow({
            id: customBoardId,
            name: 'Opportunities',
            primary_entity_type_id: customEntityTypeId,
            version: '12',
            primary_entity_kind: 'custom',
            primary_entity_backing_type: 'generic_record',
            primary_entity_backing_object_type: null,
            default_view_id: null,
            task_count: '0',
          }),
        ],
      })
      const db = fakeDatabase({ selects: { 'task_board as board': [listQuery] } })
      const service = new BoardService(db, NOOP_NATIVE_ENTITY_TYPE_ENSURER, mode)
      const membershipReads = vi
        .spyOn(boardMembershipService, 'usesMembershipReads', 'get')
        .mockReturnValue(true)
      const membershipCounts = vi
        .spyOn(boardMembershipService, 'countActiveByBoard')
        .mockResolvedValue(
          new Map([
            [boardId, 2],
            [customBoardId, 5],
          ])
        )

      try {
        const boards = await service.list(tenantId, { canonical: true })

        expect(boards).toEqual([
          expect.objectContaining({
            id: boardId,
            is_task_board: true,
            primary_entity_type_id: taskEntityTypeId,
            default_view_id: defaultViewId,
            version: '7',
            object_count: 2,
            task_count: 2,
            capabilities: {
              entity_schema_read: queryEnabled,
              object_query: queryEnabled,
              object_count: true,
              saved_views: true,
            },
          }),
          expect.objectContaining({
            id: customBoardId,
            is_task_board: false,
            primary_entity_type_id: customEntityTypeId,
            default_view_id: null,
            version: '12',
            object_count: queryEnabled ? 5 : null,
            capabilities: {
              entity_schema_read: queryEnabled,
              object_query: queryEnabled,
              object_count: queryEnabled,
              saved_views: true,
            },
          }),
        ])
        expect(boards[1]).not.toHaveProperty('task_count')
      } finally {
        membershipReads.mockRestore()
        membershipCounts.mockRestore()
      }
    }
  )

  it('does not claim a canonical object count while membership reads are disabled', async () => {
    const listQuery = query({ rows: [boardRow()] })
    const db = fakeDatabase({ selects: { 'task_board as board': [listQuery] } })
    const service = new BoardService(db, NOOP_NATIVE_ENTITY_TYPE_ENSURER, 'schema')
    const membershipReads = vi
      .spyOn(boardMembershipService, 'usesMembershipReads', 'get')
      .mockReturnValue(false)

    try {
      const [board] = await service.list(tenantId, { canonical: true })
      expect(board).toMatchObject({
        id: boardId,
        object_count: null,
        capabilities: { object_count: false },
      })
      expect(board).not.toHaveProperty('task_count')
    } finally {
      membershipReads.mockRestore()
    }
  })

  it.each([
    {
      label: 'native Task',
      entityTypeId: taskEntityTypeId,
      entityType: entityTypeRow(),
    },
    {
      label: 'custom',
      entityTypeId: customEntityTypeId,
      entityType: entityTypeRow({
        id: customEntityTypeId,
        key: 'opportunity',
        entity_kind: 'custom',
        backing_type: 'generic_record',
        backing_object_type: null,
        backing_table: null,
      }),
    },
  ])('creates a Board bound to an active tenant-owned $label type', async (fixture) => {
    const loadEntityType = query({ first: fixture.entityType })
    const insertBoard = query()
    const insertedId = () => insertBoard.values.mock.calls[0]?.[0]?.id ?? boardId
    const db = fakeDatabase({
      selects: {
        entity_type_definition: [loadEntityType],
        'task_board as board': [
          query({
            rows: () => [
              boardRow({
                id: insertedId(),
                primary_entity_type_id: fixture.entityTypeId,
              }),
            ],
          }),
        ],
      },
      inserts: { task_board: [insertBoard] },
    })
    const service = new BoardService(db, NOOP_NATIVE_ENTITY_TYPE_ENSURER, 'schema')

    const created = await service.create({
      tenantId,
      name: 'Bound Board',
      primaryEntityTypeId: fixture.entityTypeId,
    })

    expect(created.id).toBe(insertedId())
    expect(loadEntityType.where).toHaveBeenCalledWith('tenant_id', '=', tenantId)
    expect(loadEntityType.where).toHaveBeenCalledWith('id', '=', fixture.entityTypeId)
    expect(loadEntityType.forShare).toHaveBeenCalledOnce()
    expect(insertBoard.values).toHaveBeenCalledWith(
      expect.objectContaining({ primary_entity_type_id: fixture.entityTypeId })
    )
  })

  it.each([
    {
      label: 'missing or cross-tenant',
      entityType: undefined,
      code: 'NOT_FOUND',
      statusCode: 404,
    },
    {
      label: 'archived',
      entityType: entityTypeRow({ status: 'archived', archived_at: now }),
      code: 'ENTITY_TYPE_INACTIVE',
      statusCode: 409,
    },
    {
      label: 'non-canonical native backing',
      entityType: entityTypeRow({ backing_table: 'company' }),
      code: 'ENTITY_TYPE_UNSUPPORTED',
      statusCode: 409,
    },
  ])('rejects a $label entity type before creating a Board', async (fixture) => {
    const db = fakeDatabase({
      selects: {
        entity_type_definition: [query({ first: fixture.entityType })],
      },
    })
    const service = new BoardService(db, NOOP_NATIVE_ENTITY_TYPE_ENSURER, 'schema')

    await expect(
      service.create({
        tenantId,
        name: 'Refused Board',
        primaryEntityTypeId: taskEntityTypeId,
      })
    ).rejects.toMatchObject({ code: fixture.code, statusCode: fixture.statusCode })
    expect(db.insertInto).not.toHaveBeenCalled()
  })

  it('changes the legacy default projection without touching Tasks or non-default scopes', async () => {
    const targetRefId = '99999999-9999-4999-8999-999999999999'
    const otherScope = storedScope({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      scope_type: 'goal',
      scope_object_ref_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      sort_order: 1,
    })
    const existingScopes = [storedScope(), otherScope]
    const loadBoard = query({ first: boardRow() })
    const loadInitiative = query({ first: { id: initiativeA, hat_id: hatA } })
    const loadRef = query({ first: { id: targetRefId } })
    const loadScopes = query({ rows: existingScopes })
    const clearDefault = query()
    const updateTargetScope = query()
    const updateBoard = query({ first: { id: boardId } })
    const reloadBoard = query({
      rows: [
        boardRow({
          owner_type: 'initiative',
          initiative_id: initiativeA,
          initiative_name: 'Initiative A',
          hat_id: hatA,
        }),
      ],
    })
    const db = fakeDatabase({
      capabilities: [true],
      selects: {
        task_board: [loadBoard],
        initiative: [loadInitiative],
        object_ref: [loadRef],
        board_scope: [loadScopes],
        'task_board as board': [reloadBoard],
      },
      updates: {
        board_scope: [clearDefault, updateTargetScope],
        task_board: [updateBoard],
      },
    })
    const service = new BoardService(db, NOOP_NATIVE_ENTITY_TYPE_ENSURER)

    const updated = await service.updateLegacy(boardId, tenantId, {
      ownerType: 'initiative',
      initiativeId: initiativeA,
    })

    expect(updated.owner_type).toBe('initiative')
    expect(updateTargetScope.set).toHaveBeenCalledWith(
      expect.objectContaining({ is_default_creation_context: true })
    )
    expect(updateBoard.set).toHaveBeenCalledWith(
      expect.objectContaining({
        owner_type: 'initiative',
        initiative_id: initiativeA,
        goal_id: null,
        hat_id: hatA,
      })
    )
    expect(db.deleteFrom).not.toHaveBeenCalled()
    expect(db.updateTable).not.toHaveBeenCalledWith('task')
    expect(loadBoard.where).toHaveBeenCalledWith('tenant_id', '=', tenantId)
    expect(loadBoard.forUpdate).toHaveBeenCalledOnce()
    expect(loadInitiative.where).toHaveBeenCalledWith('tenant_id', '=', tenantId)
    expect(loadRef.where).toHaveBeenCalledWith('tenant_id', '=', tenantId)
    expect(loadRef.where).toHaveBeenCalledWith('deleted_at', 'is', null)
    expect(clearDefault.where).toHaveBeenCalledWith('tenant_id', '=', tenantId)
    expect(updateBoard.where).toHaveBeenCalledWith('tenant_id', '=', tenantId)
    expect(bumpBoardQueryEpoch).toHaveBeenCalledWith(db, tenantId)
  })

  it('replaces multiple Initiative/Goal scopes and atomically projects the sole default', async () => {
    const refA = '99999999-9999-4999-8999-999999999999'
    const refB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const refGoal = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const scopeRows = [
      storedScope({
        id: 'c1111111-1111-4111-8111-111111111111',
        scope_object_ref_id: refA,
        scope_object_id: initiativeA,
        is_default_creation_context: true,
      }),
      storedScope({
        id: 'c2222222-2222-4222-8222-222222222222',
        scope_object_ref_id: refB,
        scope_object_id: initiativeB,
        sort_order: 1,
      }),
      storedScope({
        id: 'c3333333-3333-4333-8333-333333333333',
        scope_type: 'goal',
        scope_object_ref_id: refGoal,
        scope_object_id: goalId,
        sort_order: 2,
      }),
    ]
    const editableScopes = query({ rows: [] })
    const clearDefault = query()
    const loadBoardForReplace = query({ first: boardRow() })
    const scopeInserts = [query(), query(), query()]
    const updateBoard = query({ first: { id: boardId } })
    const finalScopeQuery = query({ rows: scopeRows })
    const db = fakeDatabase({
      capabilities: [true, true],
      selects: {
        task_board: [loadBoardForReplace],
        initiative: [
          query({ first: { id: initiativeA, hat_id: hatA } }),
          query({ first: { id: initiativeB, hat_id: hatB } }),
        ],
        initiative_goal: [
          query({ first: { id: goalId, initiative_id: initiativeA, hat_id: hatA } }),
        ],
        object_ref: [
          query({ first: { id: refA } }),
          query({ first: { id: refB } }),
          query({ first: { id: refGoal } }),
        ],
        board_scope: [editableScopes],
        'board_scope as scope': [finalScopeQuery],
      },
      inserts: { board_scope: scopeInserts },
      updates: { board_scope: [clearDefault], task_board: [updateBoard] },
    })
    const service = new BoardService(db, NOOP_NATIVE_ENTITY_TYPE_ENSURER)

    const scopes = await service.replaceScopes(boardId, tenantId, [
      {
        scopeType: 'initiative',
        scopeObjectId: initiativeA,
        mode: 'include',
        isDefaultCreationContext: true,
      },
      { scopeType: 'initiative', scopeObjectId: initiativeB, mode: 'include' },
      { scopeType: 'goal', scopeObjectId: goalId, mode: 'include' },
    ])

    // A context edit must never load/delete the DB-managed primary-type rule.
    expect(editableScopes.where).toHaveBeenCalledWith(
      'scope_type', 'in', ['initiative', 'goal']
    )
    expect(scopes).toHaveLength(3)
    const inserted = scopeInserts.map((scope) => scope.values.mock.calls[0][0])
    expect(inserted.filter((scope) => scope.is_default_creation_context)).toHaveLength(1)
    expect(inserted.map((scope) => scope.scope_object_ref_id)).toEqual([refA, refB, refGoal])
    expect(updateBoard.set).toHaveBeenCalledWith(
      expect.objectContaining({
        owner_type: 'initiative',
        initiative_id: initiativeA,
        goal_id: null,
        hat_id: hatA,
      })
    )
    expect(db.insertInto).not.toHaveBeenCalledWith('object_ref')
    expect(db.updateTable).not.toHaveBeenCalledWith('object_ref')
    expect(db.updateTable).not.toHaveBeenCalledWith('task')
    expect(clearDefault.where).toHaveBeenCalledWith('tenant_id', '=', tenantId)
    expect(updateBoard.where).toHaveBeenCalledWith('tenant_id', '=', tenantId)
    expect(loadBoardForReplace.forUpdate).toHaveBeenCalledOnce()
    expect(finalScopeQuery.where).toHaveBeenCalledWith('scope.tenant_id', '=', tenantId)
  })

  it('rejects missing or stale canonical object refs before writing Board scopes', async () => {
    const objectRefQuery = query({ first: undefined })
    const db = fakeDatabase({
      capabilities: [true],
      selects: {
        task_board: [query({ first: boardRow() })],
        initiative: [query({ first: { id: initiativeA, hat_id: hatA } })],
        object_ref: [objectRefQuery],
      },
    })
    const service = new BoardService(db, NOOP_NATIVE_ENTITY_TYPE_ENSURER)

    await expect(
      service.replaceScopes(boardId, tenantId, [
        {
          scopeType: 'initiative',
          scopeObjectId: initiativeA,
          mode: 'include',
          isDefaultCreationContext: true,
        },
      ])
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 })
    expect(objectRefQuery.where).toHaveBeenCalledWith('tenant_id', '=', tenantId)
    expect(objectRefQuery.where).toHaveBeenCalledWith('deleted_at', 'is', null)
    expect(db.insertInto).not.toHaveBeenCalled()
    expect(db.updateTable).not.toHaveBeenCalled()
    expect(db.deleteFrom).not.toHaveBeenCalled()
  })

  it('rejects more than one default scope before opening a transaction', async () => {
    const db = fakeDatabase({})
    const service = new BoardService(db, NOOP_NATIVE_ENTITY_TYPE_ENSURER)

    await expect(
      service.replaceScopes(boardId, tenantId, [
        {
          scopeType: 'initiative',
          scopeObjectId: initiativeA,
          mode: 'include',
          isDefaultCreationContext: true,
        },
        {
          scopeType: 'goal',
          scopeObjectId: goalId,
          mode: 'include',
          isDefaultCreationContext: true,
        },
      ])
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it('rejects exclude scope writes until membership reads own Board semantics', async () => {
    const membershipReads = vi
      .spyOn(boardMembershipService, 'usesMembershipReads', 'get')
      .mockReturnValue(false)
    const db = fakeDatabase({})
    const service = new BoardService(db, NOOP_NATIVE_ENTITY_TYPE_ENSURER)

    try {
      await expect(
        service.replaceScopes(boardId, tenantId, [
          {
            scopeType: 'initiative',
            scopeObjectId: initiativeA,
            mode: 'exclude',
          },
        ])
      ).rejects.toMatchObject({ code: 'FEATURE_DISABLED', statusCode: 503 })
      expect(db.transaction).not.toHaveBeenCalled()
    } finally {
      membershipReads.mockRestore()
    }
  })

  it('preserves legacy create, update, archive, and empty scope reads without board_scope', async () => {
    const insertBoard = query()
    const updateBoard = query({ first: { id: boardId } })
    const archiveBoard = query({ first: { id: boardId } })
    const insertedId = () => insertBoard.values.mock.calls[0]?.[0]?.id ?? boardId
    const createReload = query({
      rows: () => [
        boardRow({
          id: insertedId(),
          owner_type: 'initiative',
          initiative_id: initiativeA,
          initiative_name: 'Initiative A',
          hat_id: hatA,
        }),
      ],
    })
    const loadForUpdate = query({
      rows: () => [
        boardRow({
          id: insertedId(),
          owner_type: 'initiative',
          initiative_id: initiativeA,
          hat_id: hatA,
        }),
      ],
    })
    const updateReload = query({
      rows: () => [
        boardRow({
          id: insertedId(),
          owner_type: 'goal',
          initiative_id: initiativeA,
          goal_id: goalId,
          goal_title: 'Goal',
          hat_id: hatA,
        }),
      ],
    })
    const archiveReload = query({
      rows: () => [
        boardRow({
          id: insertedId(),
          owner_type: 'goal',
          initiative_id: initiativeA,
          goal_id: goalId,
          hat_id: hatA,
          archived_at: now,
        }),
      ],
    })
    const db = fakeDatabase({
      capabilities: [false, false, false],
      selects: {
        initiative: [query({ first: { id: initiativeA, hat_id: hatA } })],
        initiative_goal: [
          query({ first: { id: goalId, initiative_id: initiativeA, hat_id: hatA } }),
        ],
        task_board: [loadForUpdate],
        'task_board as board': [createReload, updateReload, archiveReload],
      },
      inserts: { task_board: [insertBoard] },
      updates: { task_board: [updateBoard, archiveBoard] },
    })
    const service = new BoardService(db, NOOP_NATIVE_ENTITY_TYPE_ENSURER)

    const created = await service.createLegacy({
      tenantId,
      name: 'Delivery Board',
      ownerType: 'initiative',
      initiativeId: initiativeA,
    })
    const updated = await service.updateLegacy(created.id, tenantId, {
      ownerType: 'goal',
      goalId,
    })
    const archived = await service.archive(created.id, tenantId)

    await expect(service.listScopes(created.id, tenantId)).resolves.toEqual([])
    expect(created.owner_type).toBe('initiative')
    expect(updated.owner_type).toBe('goal')
    expect(archived.archived_at).toBe(now.toISOString())
    expect(insertBoard.values).toHaveBeenCalledWith(
      expect.objectContaining({
        owner_type: 'initiative',
        initiative_id: initiativeA,
        goal_id: null,
        hat_id: hatA,
      })
    )
    expect(insertBoard.values.mock.calls[0][0]).not.toHaveProperty('primary_entity_type_id')
    expect(updateBoard.set).toHaveBeenCalledWith(
      expect.objectContaining({
        owner_type: 'goal',
        initiative_id: initiativeA,
        goal_id: goalId,
        hat_id: hatA,
      })
    )
    expect(db.selectFrom).not.toHaveBeenCalledWith('board_scope')
    expect(db.selectFrom).not.toHaveBeenCalledWith('board_scope as scope')
    expect(db.insertInto).not.toHaveBeenCalledWith('board_scope')
    expect(db.updateTable).not.toHaveBeenCalledWith('board_scope')
    expect(db.updateTable).not.toHaveBeenCalledWith('task')
  })

  it('fails closed on non-representable canonical scopes when board_scope is absent', async () => {
    const db = fakeDatabase({
      capabilities: [false, false, false],
      selects: {
        task_board: [
          query({ first: boardRow() }),
          query({ first: boardRow() }),
          query({ first: boardRow() }),
        ],
      },
    })
    const service = new BoardService(db, NOOP_NATIVE_ENTITY_TYPE_ENSURER)

    await expect(
      service.replaceScopes(boardId, tenantId, [
        {
          scopeType: 'initiative',
          scopeObjectId: initiativeA,
          mode: 'include',
          isDefaultCreationContext: true,
        },
        { scopeType: 'goal', scopeObjectId: goalId, mode: 'include' },
      ])
    ).rejects.toMatchObject({ code: 'FEATURE_DISABLED', statusCode: 409 })
    await expect(
      service.replaceScopes(boardId, tenantId, [
        {
          scopeType: 'initiative',
          scopeObjectId: initiativeA,
          mode: 'include',
          includeDescendants: true,
          isDefaultCreationContext: true,
        },
      ])
    ).rejects.toMatchObject({ code: 'FEATURE_DISABLED', statusCode: 409 })
    await expect(
      service.replaceScopes(boardId, tenantId, [
        {
          scopeType: 'initiative',
          scopeObjectId: initiativeA,
          mode: 'include',
          isDefaultCreationContext: true,
          sortOrder: 10,
        },
      ])
    ).rejects.toMatchObject({ code: 'FEATURE_DISABLED', statusCode: 409 })
    expect(db.insertInto).not.toHaveBeenCalled()
    expect(db.updateTable).not.toHaveBeenCalled()
    expect(db.deleteFrom).not.toHaveBeenCalled()
  })
})

describe('TaskBoardService compatibility facade', () => {
  it('delegates legacy create to the one canonical BoardService', async () => {
    const expected = boardRow() as unknown as TaskBoard
    const canonical = {
      createLegacy: vi.fn(async () => expected),
    }
    const service = new TaskBoardService(canonical as unknown as BoardService)
    const input = {
      tenantId,
      name: 'Delivery Board',
      ownerType: 'none' as const,
    }

    await expect(service.create(input)).resolves.toBe(expected)
    expect(canonical.createLegacy).toHaveBeenCalledWith(input)
  })
})
