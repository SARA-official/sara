import type { BoardViewConfig } from '@sara/contracts'
import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

vi.mock('./BoardService', () => ({
  boardService: { get: vi.fn(), getForShareWithinTransaction: vi.fn() },
}))
vi.mock('../config/env', () => ({ env: { SARA_BOARD_ENTITY_SCHEMA_MODE: 'read_only' } }))

import type { Database } from '../config/database'
import type { BoardQueryService } from './BoardQueryService'
import { BoardViewConfigService } from './BoardViewConfigService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '22222222-2222-4222-8222-222222222222'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherBoardId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ownerId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const otherUserId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

interface Row {
  id: string
  tenant_id: string
  board_id: string
  key: string
  name: string
  view_type: 'kanban' | 'table' | 'list' | 'calendar' | 'timeline'
  config_json: BoardViewConfig
  config_revision: string
  visibility: 'private' | 'shared'
  owner_user_id: string | null
  is_default: boolean
  archived_at: Date | null
  created_at: Date
  updated_at: Date
}

interface ComparePredicate {
  type: 'compare'
  column: keyof Row
  operator: string
  value: unknown
}

interface CompoundPredicate {
  type: 'and' | 'or'
  items: Predicate[]
}

type Predicate = ComparePredicate | CompoundPredicate

function expressionBuilder() {
  const expression = (column: keyof Row, operator: string, value: unknown): Predicate => ({
    type: 'compare',
    column,
    operator,
    value,
  })
  expression.and = (items: Predicate[]): Predicate => ({ type: 'and', items })
  expression.or = (items: Predicate[]): Predicate => ({ type: 'or', items })
  return expression
}

function matches(row: Row, predicate: Predicate): boolean {
  if (predicate.type !== 'compare') {
    return predicate.type === 'and'
      ? predicate.items.every((item) => matches(row, item))
      : predicate.items.some((item) => matches(row, item))
  }
  if (predicate.operator === '=') return row[predicate.column] === predicate.value
  if (predicate.operator === 'is') return row[predicate.column] === predicate.value
  throw new Error(`Unsupported fake operator: ${predicate.operator}`)
}

class SelectBuilder {
  private readonly predicates: Predicate[] = []

  constructor(
    private readonly rows: Row[],
    private readonly afterRead?: () => void
  ) {}
  select(): this {
    return this
  }
  where(...args: unknown[]): this {
    if (typeof args[0] === 'function') {
      this.predicates.push(args[0](expressionBuilder()))
    } else {
      this.predicates.push({
        type: 'compare',
        column: args[0] as keyof Row,
        operator: args[1] as string,
        value: args[2],
      })
    }
    return this
  }
  orderBy(): this {
    return this
  }
  forUpdate(): this {
    return this
  }
  forShare(): this {
    return this
  }
  async execute(): Promise<Row[]> {
    const snapshot = this.rows
      .filter((row) => this.predicates.every((predicate) => matches(row, predicate)))
      .map((row) => ({ ...row }))
    this.afterRead?.()
    return snapshot
  }
  async executeTakeFirst(): Promise<Row | undefined> {
    return (await this.execute())[0]
  }
}

class InsertBuilder {
  private valuesRecord!: Partial<Row>

  constructor(private readonly rows: Row[]) {}
  values(value: Partial<Row>): this {
    this.valuesRecord = value
    return this
  }
  returning(): this {
    return this
  }
  async executeTakeFirstOrThrow(): Promise<Row> {
    const now = new Date('2026-09-25T00:00:00.000Z')
    const row = {
      created_at: now,
      updated_at: now,
      ...this.valuesRecord,
      config_revision: String(this.valuesRecord.config_revision ?? 1),
    } as Row
    this.rows.push(row)
    return row
  }
}

class UpdateBuilder {
  private readonly predicates: Predicate[] = []
  private valuesRecord!: Partial<Row>

  constructor(private readonly rows: Row[]) {}
  set(value: Partial<Row>): this {
    this.valuesRecord = value
    return this
  }
  where(column: keyof Row, operator: string, value: unknown): this {
    this.predicates.push({ type: 'compare', column, operator, value })
    return this
  }
  returning(): this {
    return this
  }
  async executeTakeFirst(): Promise<Row | undefined> {
    const row = this.rows.find((candidate) =>
      this.predicates.every((predicate) => matches(candidate, predicate))
    )
    if (!row) return undefined
    const now = new Date('2026-09-25T00:01:00.000Z')
    Object.assign(row, this.valuesRecord, {
      config_revision: String(BigInt(row.config_revision) + 1n),
      updated_at: now,
      ...(this.valuesRecord.archived_at ? { archived_at: now } : {}),
    })
    return row
  }
  async executeTakeFirstOrThrow(): Promise<Row> {
    const row = await this.executeTakeFirst()
    if (!row) throw new Error('Expected one updated row')
    return row
  }
}

class FakeDatabase {
  readonly rows: Row[] = []
  readonly selectCalls: string[] = []
  afterFieldRead: (() => void) | null = null
  insertErrorCode: string | null = null
  readonly boards: Record<string, unknown>[] = [
    { id: boardId, tenant_id: tenantId, primary_entity_type_id: null, archived_at: null },
  ]
  readonly entityTypes: Record<string, unknown>[] = [
    {
      id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      tenant_id: tenantId,
      key: 'task',
      status: 'active',
      schema_version: 1,
      entity_kind: 'system',
      backing_type: 'native_table',
      backing_object_type: 'task',
      title_field_id: null,
      archived_at: null,
    },
  ]
  readonly fields: Record<string, unknown>[] = [
    {
      id: '99999999-9999-4999-8999-999999999999',
      tenant_id: tenantId,
      entity_type_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      key: 'title',
      field_type: 'text',
      scope: 'object',
      board_id: null,
      is_system: true,
      native_column: 'title',
      archived_at: null,
      retired_in_schema_version: null,
    },
  ]
  addField(key: string, overrides: Record<string, unknown> = {}): void {
    this.fields.push({
      ...this.fields[0],
      id: `99999999-9999-4999-8999-${String(this.fields.length).padStart(12, '0')}`,
      key,
      is_system: false,
      native_column: null,
      ...overrides,
    })
  }
  selectFrom(table: string): SelectBuilder {
    this.selectCalls.push(table)
    const records =
      table === 'task_board'
        ? this.boards
        : table === 'entity_type_definition'
          ? this.entityTypes
          : table === 'entity_field_definition'
            ? this.fields
            : this.rows
    return new SelectBuilder(
      records as unknown as Row[],
      table === 'entity_field_definition' ? () => this.afterFieldRead?.() : undefined
    )
  }
  insertInto(): InsertBuilder {
    if (this.insertErrorCode) {
      throw Object.assign(new Error('simulated concurrent schema edit'), {
        code: this.insertErrorCode,
      })
    }
    return new InsertBuilder(this.rows)
  }
  updateTable(): UpdateBuilder {
    return new UpdateBuilder(this.rows)
  }
  transaction() {
    return {
      execute: async <T>(callback: (transaction: FakeDatabase) => Promise<T>) => callback(this),
    }
  }
}

function config(overrides: Partial<BoardViewConfig> = {}): BoardViewConfig {
  return {
    view_type: 'table',
    schema_version: 1,
    config_version: 1,
    query: {
      scope: { entity_type_key: 'task', board_id: boardId },
      filter: null,
      sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: null }],
    },
    order_mode: 'sorted',
    grouping: null,
    visible_fields: [],
    card_fields: [],
    column_layout: [],
    density: 'comfortable',
    metrics: [],
    hidden_group_keys: [],
    show_empty_groups: false,
    ...overrides,
  }
}

function row(overrides: Partial<Row> = {}): Row {
  const now = new Date('2026-09-25T00:00:00.000Z')
  return {
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    tenant_id: tenantId,
    board_id: boardId,
    key: 'saved-view',
    name: 'Saved view',
    view_type: 'table',
    config_json: config(),
    config_revision: '1',
    visibility: 'private',
    owner_user_id: ownerId,
    is_default: false,
    archived_at: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  }
}

function principal(
  id = ownerId,
  tenantRole: 'admin' | 'user' | 'viewer' | 'platform_admin' = 'viewer',
  isPlatformAdmin = false
) {
  return { id, tenantRole, isPlatformAdmin }
}

function service(database = new FakeDatabase()) {
  const boards = {
    get: vi.fn(async (id: string, tenant: string) =>
      id === boardId && tenant === tenantId ? {} : null
    ),
    getForShareWithinTransaction: vi.fn(
      async (_transaction: unknown, id: string, tenant: string) => {
        database.selectCalls.push('task_board')
        const board = database.boards.find(
          (candidate) =>
            candidate.id === id && candidate.tenant_id === tenant && candidate.archived_at === null
        )
        return board
          ? {
              id: board.id as string,
              primary_entity_type_id: (board.primary_entity_type_id as string | null) ?? null,
            }
          : null
      }
    ),
  }
  const countSavedTaskViews = vi.fn<BoardQueryService['countSavedTaskViews']>(
    async (_transaction, { views }) => new Map(views.map(({ id }) => [id, 0]))
  )
  return {
    database,
    boards,
    countSavedTaskViews,
    service: new BoardViewConfigService(database as unknown as Kysely<Database>, boards as never, {
      countSavedTaskViews,
    }),
  }
}

describe('BoardViewConfigService visibility and authority', () => {
  it('lists shared rows plus only the principal-owned private rows in the Board scope', async () => {
    const fixture = service()
    fixture.database.rows.push(
      row({
        id: '00000000-0000-4000-8000-000000000001',
        visibility: 'shared',
        owner_user_id: null,
      }),
      row({ id: '00000000-0000-4000-8000-000000000002' }),
      row({ id: '00000000-0000-4000-8000-000000000003', owner_user_id: otherUserId }),
      row({ id: '00000000-0000-4000-8000-000000000004', tenant_id: otherTenantId }),
      row({ id: '00000000-0000-4000-8000-000000000005', board_id: otherBoardId })
    )

    const viewer = { ...principal(), requesterKind: 'agent' } as const
    const result = await fixture.service.listViews({ tenantId, boardId, principal: viewer })
    expect(result.map((view) => view.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
    ])
    expect(result).toMatchObject([{ result_count: 0 }, { result_count: 0 }])
    expect(fixture.countSavedTaskViews).toHaveBeenCalledTimes(1)
    expect(fixture.countSavedTaskViews).toHaveBeenCalledWith(
      fixture.database,
      {
        tenantId,
        principal: viewer,
        views: result.map(({ id, config }) => ({ id, query: config?.query })),
      }
    )
    expect(fixture.boards.get).toHaveBeenCalledWith(boardId, tenantId)
  })

  it('lets a viewer create an owned private sorted view but not a shared view', async () => {
    const fixture = service()
    const created = await fixture.service.createView({
      tenantId,
      boardId,
      principal: principal(),
      view: { board_id: boardId, visibility: 'private', config: config() },
    })
    expect(created).toMatchObject({
      board_id: boardId,
      name: null,
      owner_user_id: ownerId,
      visibility: 'private',
      is_default: false,
      version: '1',
    })

    await expect(
      fixture.service.createView({
        tenantId,
        boardId,
        principal: principal(),
        view: { board_id: boardId, visibility: 'shared', config: config() },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 })
  })

  it('rejects custom manual order while preserving the legacy manual configuration', async () => {
    const fixture = service()
    await expect(
      fixture.service.createView({
        tenantId,
        boardId,
        principal: principal(),
        view: {
          board_id: boardId,
          visibility: 'private',
          config: config({ order_mode: 'manual', query: { ...config().query, sort: [] } }),
        },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })

    fixture.database.rows.push(
      row({
        key: 'legacy-kanban',
        visibility: 'shared',
        owner_user_id: null,
        is_default: true,
        view_type: 'kanban',
        config_json: config({
          view_type: 'kanban',
          order_mode: 'manual',
          query: { ...config().query, sort: [] },
        }),
      })
    )
    const saved = await fixture.service.saveView({
      tenantId,
      boardId,
      viewId: fixture.database.rows[0].id,
      principal: principal(ownerId, 'admin'),
      view: {
        board_id: boardId,
        expected_version: '1',
        config: fixture.database.rows[0].config_json,
      },
    })
    expect(saved).toMatchObject({ version: '2', is_default: true })
    expect(saved.config.order_mode).toBe('manual')
  })

  it.each(['table', 'list'] as const)(
    'rejects a legacy view saved with the %s type before persistence',
    async (viewType) => {
      const fixture = service()
      fixture.database.rows.push(
        row({
          key: 'legacy-kanban',
          visibility: 'shared',
          owner_user_id: null,
          is_default: true,
          view_type: 'kanban',
          config_json: config({
            view_type: 'kanban',
            order_mode: 'manual',
            query: { ...config().query, sort: [] },
          }),
        })
      )

      await expect(
        fixture.service.saveView({
          tenantId,
          boardId,
          viewId: fixture.database.rows[0].id,
          principal: principal(ownerId, 'admin'),
          view: {
            board_id: boardId,
            expected_version: '1',
            config: config({
              view_type: viewType,
              order_mode: 'manual',
              query: { ...config().query, sort: [] },
            }),
          },
        })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })
      expect(fixture.database.rows[0]).toMatchObject({
        view_type: 'kanban',
        config_revision: '1',
      })
    }
  )

  it('allows exactly one winner for the same expected revision', async () => {
    const fixture = service()
    const target = row()
    fixture.database.rows.push(target)
    const input = {
      tenantId,
      boardId,
      viewId: target.id,
      principal: principal(),
      view: { board_id: boardId, expected_version: '1', config: config() },
    } as const

    await expect(fixture.service.saveView(input)).resolves.toMatchObject({ version: '2' })
    await expect(fixture.service.saveView(input)).rejects.toMatchObject({
      code: 'BOARD_VIEW_VERSION_CONFLICT',
      statusCode: 409,
    })
  })

  it('does not save after ownership changes between authorization and CAS', async () => {
    const fixture = service()
    const target = row()
    fixture.database.rows.push(target)
    fixture.database.afterFieldRead = () => {
      target.owner_user_id = otherUserId
    }
    await expect(
      fixture.service.saveView({
        tenantId,
        boardId,
        viewId: target.id,
        principal: principal(),
        view: { board_id: boardId, expected_version: '1', config: config() },
      })
    ).rejects.toMatchObject({ code: 'BOARD_VIEW_VERSION_CONFLICT', statusCode: 409 })
    expect(target.config_revision).toBe('1')
  })

  it('hides another principal private view and rejects Board-scope mismatches', async () => {
    const fixture = service()
    fixture.database.rows.push(row({ owner_user_id: otherUserId }))
    await expect(
      fixture.service.saveView({
        tenantId,
        boardId,
        viewId: fixture.database.rows[0].id,
        principal: principal(),
        view: { board_id: boardId, expected_version: '1', config: config() },
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })

    await expect(
      fixture.service.createView({
        tenantId,
        boardId,
        principal: principal(),
        view: { board_id: otherBoardId, visibility: 'private', config: config() },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })
  })

  it('atomically transfers the shared default with exact revision increments', async () => {
    const fixture = service()
    const legacy = row({
      id: '00000000-0000-4000-8000-000000000001',
      key: 'legacy-kanban',
      visibility: 'shared',
      owner_user_id: null,
      is_default: true,
      view_type: 'kanban',
      config_json: config({
        view_type: 'kanban',
        order_mode: 'manual',
        query: { ...config().query, sort: [] },
      }),
    })
    const custom = row({
      id: '00000000-0000-4000-8000-000000000002',
      visibility: 'shared',
      owner_user_id: null,
    })
    fixture.database.rows.push(legacy, custom)

    await expect(
      fixture.service.setDefault({
        tenantId,
        boardId,
        viewId: custom.id,
        principal: principal(ownerId, 'admin'),
      })
    ).resolves.toMatchObject({ id: custom.id, is_default: true, version: '2' })
    expect(legacy).toMatchObject({ is_default: false, config_revision: '2' })
    expect(custom).toMatchObject({ is_default: true, config_revision: '2' })

    await expect(
      fixture.service.setDefault({
        tenantId,
        boardId,
        viewId: custom.id,
        principal: principal(ownerId, 'admin'),
      })
    ).resolves.toMatchObject({ id: custom.id, is_default: true, version: '2' })
    expect(legacy.config_revision).toBe('2')
    expect(custom.config_revision).toBe('2')
  })

  it('keeps private defaults per owner without changing the shared Board default', async () => {
    const fixture = service()
    const shared = row({
      id: '00000000-0000-4000-8000-000000000001',
      visibility: 'shared',
      owner_user_id: null,
      is_default: true,
    })
    const first = row({ id: '00000000-0000-4000-8000-000000000002' })
    const second = row({ id: '00000000-0000-4000-8000-000000000003' })
    const other = row({
      id: '00000000-0000-4000-8000-000000000004',
      owner_user_id: otherUserId,
      is_default: true,
    })
    fixture.database.rows.push(shared, first, second, other)

    await expect(
      fixture.service.setDefault({ tenantId, boardId, viewId: first.id, principal: principal() })
    ).resolves.toMatchObject({ id: first.id, is_default: true, version: '2' })
    await expect(
      fixture.service.setDefault({ tenantId, boardId, viewId: second.id, principal: principal() })
    ).resolves.toMatchObject({ id: second.id, is_default: true, version: '2' })
    expect(first).toMatchObject({ is_default: false, config_revision: '3' })
    expect(shared).toMatchObject({ is_default: true, config_revision: '1' })
    expect(other).toMatchObject({ is_default: true, config_revision: '1' })

    await expect(
      fixture.service.setDefault({ tenantId, boardId, viewId: other.id, principal: principal() })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
  })

  it('requires shared-default authority', async () => {
    const fixture = service()
    const shared = row({ visibility: 'shared', owner_user_id: null })
    fixture.database.rows.push(shared)

    await expect(
      fixture.service.setDefault({
        tenantId,
        boardId,
        viewId: shared.id,
        principal: principal(),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 })
  })
})

describe('BoardViewConfigService view metadata', () => {
  function setup(overrides: Partial<Row> = {}) {
    const fixture = service()
    const target = row(overrides)
    fixture.database.rows.push(target)
    const input = { tenantId, boardId, viewId: target.id, principal: principal() }
    const view = { board_id: boardId, expected_version: '1' }
    return { ...fixture, target, input, view }
  }

  it('lets the owner rename a private view without changing its default or config', async () => {
    const { service, target, input, view } = setup({ is_default: true })
    const result = await service.patchView({ ...input, view: { ...view, name: 'My tasks' } })
    expect(result).toMatchObject({
      name: 'My tasks',
      visibility: 'private',
      owner_user_id: ownerId,
      is_default: true,
      version: '2',
      config: target.config_json,
    })
    await expect(service.listViews(input)).resolves.toMatchObject([{ name: 'My tasks' }])
    await expect(
      service.saveView({
        ...input,
        view: { ...view, expected_version: '2', config: config() },
      })
    ).resolves.toMatchObject({ name: 'My tasks', version: '3' })
  })

  it('returns a name supplied when creating a view', async () => {
    const fixture = service()
    await expect(
      fixture.service.createView({
        tenantId,
        boardId,
        principal: principal(),
        view: { board_id: boardId, visibility: 'private', name: 'My Board', config: config() },
      })
    ).resolves.toMatchObject({ name: 'My Board', version: '1' })
  })

  it('refuses a shared view patch or archive from a non-admin', async () => {
    const { service, input, view, target } = setup({ visibility: 'shared', owner_user_id: null })
    await expect(
      service.patchView({ ...input, view: { ...view, name: 'New name' } })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 })
    await expect(service.archiveView({ ...input, expectedVersion: '1' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      statusCode: 403,
    })
    expect(target.config_revision).toBe('1')
  })

  it('hides a private view owned by a different user from both write operations', async () => {
    const { service, input, view } = setup({ owner_user_id: otherUserId })
    const admin = { ...input, principal: principal(ownerId, 'admin') }
    await expect(
      service.patchView({ ...admin, view: { ...view, name: 'New name' } })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
    await expect(service.archiveView({ ...admin, expectedVersion: '1' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      statusCode: 404,
    })
  })

  it('refuses to share a private view as a non-admin', async () => {
    const { service, input, view } = setup()
    await expect(
      service.patchView({ ...input, view: { ...view, visibility: 'shared' } })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 })
  })

  it('moves a shared default into the admin private scope and clears the default', async () => {
    const { service, input, view } = setup({
      visibility: 'shared',
      owner_user_id: null,
      is_default: true,
    })
    await expect(
      service.patchView({
        ...input,
        principal: principal(ownerId, 'admin'),
        view: { ...view, visibility: 'private' },
      })
    ).resolves.toMatchObject({
      visibility: 'private',
      owner_user_id: ownerId,
      is_default: false,
      version: '2',
    })
    await expect(
      service.listViews({ ...input, principal: principal(otherUserId) })
    ).resolves.toEqual([])
    await expect(
      service.patchView({
        ...input,
        principal: principal(ownerId, 'admin'),
        view: { ...view, expected_version: '2', visibility: 'shared' },
      })
    ).resolves.toMatchObject({ visibility: 'shared', owner_user_id: null, version: '3' })
    await expect(
      service.listViews({ ...input, principal: principal(otherUserId) })
    ).resolves.toMatchObject([{ visibility: 'shared' }])
  })

  it('keeps the system Kanban shared and active', async () => {
    const { service, input, view } = setup({
      key: 'legacy-kanban',
      visibility: 'shared',
      owner_user_id: null,
    })
    const admin = { ...input, principal: principal(ownerId, 'admin') }
    await expect(
      service.patchView({ ...admin, view: { ...view, visibility: 'private' } })
    ).rejects.toMatchObject({ code: 'BOARD_VIEW_SYSTEM_VIEW', statusCode: 409 })
    await expect(service.archiveView({ ...admin, expectedVersion: '1' })).rejects.toMatchObject({
      code: 'BOARD_VIEW_SYSTEM_VIEW',
      statusCode: 409,
    })
  })

  it('archives a shared default view and removes it from the list', async () => {
    const { service, input, target } = setup({
      visibility: 'shared',
      owner_user_id: null,
      is_default: true,
    })
    await expect(service.listViews(input)).resolves.toMatchObject([{ id: target.id }])
    await expect(
      service.archiveView({ ...input, principal: principal(ownerId, 'admin'), expectedVersion: '1' })
    ).resolves.toEqual({ id: target.id, archived_at: expect.any(Date) })
    expect(target).toMatchObject({ is_default: false, config_revision: '2' })
    await expect(service.listViews(input)).resolves.toEqual([])
  })

  it('refuses stale patch and archive revisions without writing', async () => {
    const { service, input, view, target } = setup({ config_revision: '2' })
    await expect(
      service.patchView({ ...input, view: { ...view, name: 'New name' } })
    ).rejects.toMatchObject({ code: 'BOARD_VIEW_VERSION_CONFLICT', statusCode: 409 })
    await expect(service.archiveView({ ...input, expectedVersion: '1' })).rejects.toMatchObject({
      code: 'BOARD_VIEW_VERSION_CONFLICT',
      statusCode: 409,
    })
    expect(target).toMatchObject({ name: 'Saved view', config_revision: '2', archived_at: null })
  })

  it.each([null, ''])('returns null after clearing a custom name with %j', async (name) => {
    const { service, input, view, target } = setup({ name: 'Custom name' })
    await expect(service.patchView({ ...input, view: { ...view, name } })).resolves.toMatchObject({
      name: null,
      version: '2',
    })
    expect(target.name).toBe('Saved view')
  })
})

describe('BoardViewConfigService active schema validation', () => {
  const title = { field_key: 'title', field_type: 'text' } as const
  const missing = { field_key: 'missing', field_type: 'text' } as const
  const missingFilter = {
    kind: 'condition',
    field_key: 'missing',
    field_type: 'text',
    operator: 'eq',
    value: 'x',
  } as const
  const invalidSections: Array<[string, BoardViewConfig]> = [
    ['filter', config({ query: { ...config().query, filter: missingFilter } })],
    [
      'sort',
      config({
        query: { ...config().query, sort: [{ ...missing, direction: 'asc', nulls: null }] },
      }),
    ],
    [
      'group',
      config({
        grouping: {
          group_by: missing,
          subgroup_by: null,
          group_order: 'alphabetical',
          group_metric_key: null,
        },
      }),
    ],
    [
      'unbounded free-text group',
      config({
        grouping: {
          group_by: title,
          subgroup_by: null,
          group_order: 'alphabetical',
          group_metric_key: null,
        },
      }),
    ],
    [
      'subgroup',
      config({
        grouping: {
          group_by: title,
          subgroup_by: missing,
          group_order: 'alphabetical',
          group_metric_key: null,
        },
      }),
    ],
    [
      'metric field',
      config({
        metrics: [
          {
            key: 'missing-count',
            operation: 'count_values',
            field: missing,
            filter: null,
            label: 'Count',
            format: null,
            placement: 'header',
          },
        ],
      }),
    ],
    [
      'metric filter',
      config({
        metrics: [
          {
            key: 'all',
            operation: 'count_all',
            field: null,
            filter: missingFilter,
            label: 'Count',
            format: null,
            placement: 'header',
          },
        ],
      }),
    ],
    ['visible field', config({ visible_fields: [missing] })],
    [
      'calendar date field',
      config({
        view_type: 'calendar',
        date_view: {
          kind: 'calendar',
          date_field: { field_key: 'missing', field_type: 'date' },
          time_zone: 'UTC',
          anchor_date: '2026-09-28',
          mode: 'month',
        },
      }),
    ],
    [
      'timeline start field',
      config({
        view_type: 'timeline',
        date_view: {
          kind: 'timeline',
          start_field: { field_key: 'missing', field_type: 'date' },
          end_field: { field_key: 'ends_at', field_type: 'datetime' },
          time_zone: 'UTC',
          range_start: '2026-09-01',
          range_end_exclusive: '2026-10-01',
          scale: 'week',
        },
      }),
    ],
    ['card field', config({ card_fields: [missing] })],
    [
      'column layout',
      config({
        column_layout: [
          { field: missing, width_px: 200, order: 0, pinned: 'left', visible: false },
        ],
      }),
    ],
  ]

  it('persists calendar and timeline configs only when their date fields are live on this Board', async () => {
    const fixture = service()
    fixture.database.addField('starts_on', { field_type: 'date' })
    fixture.database.addField('ends_at', { field_type: 'datetime' })
    const calendarConfig = config({
      view_type: 'calendar',
      date_view: {
        kind: 'calendar',
        date_field: { field_key: 'starts_on', field_type: 'date' },
        time_zone: 'America/New_York',
        anchor_date: '2026-03-08',
        mode: 'week',
      },
    })
    const timelineConfig = config({
      view_type: 'timeline',
      date_view: {
        kind: 'timeline',
        start_field: { field_key: 'starts_on', field_type: 'date' },
        end_field: { field_key: 'ends_at', field_type: 'datetime' },
        time_zone: 'Europe/Vienna',
        range_start: '2026-03-01',
        range_end_exclusive: '2026-06-01',
        scale: 'month',
      },
    })

    const calendar = await fixture.service.createView({
      tenantId,
      boardId,
      principal: principal(),
      view: { board_id: boardId, visibility: 'private', config: calendarConfig },
    })
    const timeline = await fixture.service.createView({
      tenantId,
      boardId,
      principal: principal(),
      view: { board_id: boardId, visibility: 'private', config: timelineConfig },
    })
    expect(calendar.config.date_view).toEqual(calendarConfig.date_view)
    expect(timeline.config.date_view).toEqual(timelineConfig.date_view)

    const archived = service()
    archived.database.addField('starts_on', {
      field_type: 'date',
      archived_at: new Date('2026-09-28T00:00:00.000Z'),
    })
    await expect(
      archived.service.createView({
        tenantId,
        boardId,
        principal: principal(),
        view: { board_id: boardId, visibility: 'private', config: calendarConfig },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })
  })

  it('roundtrips task adapter fields in a timeline with a quick filter, sort and swimlanes', async () => {
    const fixture = service()
    for (const [key, field_type] of [
      ['needs_me', 'checkbox'],
      ['due_date', 'datetime'],
      ['start_date', 'datetime'],
      ['status_group', 'select'],
      ['milestone_id', 'select'],
    ] as const) {
      fixture.database.addField(key, { field_type, is_system: true, native_column: key })
    }
    const base = config()
    const due = { field_key: 'due_date', field_type: 'datetime' } as const
    const start = { field_key: 'start_date', field_type: 'datetime' } as const
    const timeline = config({
      view_type: 'timeline',
      date_view: {
        kind: 'timeline',
        start_field: start,
        end_field: due,
        time_zone: 'Europe/Vienna',
        range_start: '2026-12-01',
        range_end_exclusive: '2027-01-01',
        scale: 'week',
      },
      query: {
        ...base.query,
        filter: { kind: 'condition', field_key: 'needs_me', field_type: 'checkbox', operator: 'eq', value: true },
        sort: [{ ...due, direction: 'asc', nulls: null }],
      },
      grouping: {
        group_by: { field_key: 'status_group', field_type: 'select' },
        subgroup_by: { field_key: 'milestone_id', field_type: 'select' },
        group_order: 'option',
        group_metric_key: null,
      },
      visible_fields: [start, due],
    })
    const context = { tenantId, boardId, principal: principal() }
    const created = await fixture.service.createView({
      ...context,
      view: { board_id: boardId, visibility: 'private', config: timeline },
    })
    expect(await fixture.service.listViews(context)).toMatchObject([
      { id: created.id, config: timeline, result_count: 0 },
    ])
  })

  it.each(invalidSections)(
    'rejects an unavailable %s reference before create and save writes',
    async (_section, badConfig) => {
      const fixture = service()
      await expect(
        fixture.service.createView({
          tenantId,
          boardId,
          principal: principal(),
          view: { board_id: boardId, visibility: 'private', config: badConfig },
        })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })
      expect(fixture.database.rows).toHaveLength(0)

      const existing = row()
      fixture.database.rows.push(existing)
      await expect(
        fixture.service.saveView({
          tenantId,
          boardId,
          viewId: existing.id,
          principal: principal(),
          view: { board_id: boardId, expected_version: '1', config: badConfig },
        })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })
      expect(existing.config_revision).toBe('1')
      expect(existing.config_json).toEqual(config())
    }
  )

  it('rejects stale version, wrong type, foreign tenant, other Board, retired and archived fields', async () => {
    const fixture = service()
    fixture.database.addField('budget', { field_type: 'number' })
    const budget = { field_key: 'budget', field_type: 'number' } as const
    const input = (field: BoardViewConfig['visible_fields'][number], schema_version = 1) => ({
      tenantId,
      boardId,
      principal: principal(),
      view: {
        board_id: boardId,
        visibility: 'private' as const,
        config: config({ schema_version, visible_fields: [field] }),
      },
    })
    for (const [change, field] of [
      [{ schema_version: 2 }, budget],
      [{}, { field_key: 'budget', field_type: 'text' } as const],
    ] as const) {
      await expect(
        fixture.service.createView(input(field, change.schema_version))
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    }
    for (const change of [
      { tenant_id: otherTenantId },
      { scope: 'board_membership', board_id: otherBoardId },
      { retired_in_schema_version: 2 },
      { archived_at: new Date() },
    ]) {
      Object.assign(fixture.database.fields[1], change)
      await expect(fixture.service.createView(input(budget))).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      })
      Object.assign(fixture.database.fields[1], {
        tenant_id: tenantId,
        scope: 'object',
        board_id: null,
        retired_in_schema_version: null,
        archived_at: null,
      })
    }
    expect(fixture.database.rows).toHaveLength(0)
  })

  it('rejects a predicted schema revision and a field insertion between schema snapshots before writing', async () => {
    const predicted = service()
    const existing = row()
    predicted.database.rows.push(existing)
    let fieldRead = false
    predicted.database.afterFieldRead = () => {
      fieldRead = true
      predicted.database.addField('title', { scope: 'board_membership', board_id: boardId })
      predicted.database.entityTypes[0].schema_version = 2
    }
    const nextVersion = config({ schema_version: 2 })
    await expect(
      predicted.service.createView({
        tenantId,
        boardId,
        principal: principal(),
        view: { board_id: boardId, visibility: 'private', config: nextVersion },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })
    expect(fieldRead).toBe(false)
    expect(predicted.database.rows).toEqual([existing])

    const concurrent = service()
    const saved = row()
    concurrent.database.rows.push(saved)
    concurrent.database.afterFieldRead = () => {
      concurrent.database.addField('title', { scope: 'board_membership', board_id: boardId })
      concurrent.database.entityTypes[0].schema_version = 2
    }
    await expect(
      concurrent.service.saveView({
        tenantId,
        boardId,
        viewId: saved.id,
        principal: principal(),
        view: { board_id: boardId, expected_version: '1', config: config() },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })
    expect(concurrent.database.fields).toHaveLength(2)
    expect(saved.config_revision).toBe('1')
    expect(saved.config_json).toEqual(config())
  })

  it('roundtrips a valid nested query, grouping, metric and presentation layout through create and save', async () => {
    const fixture = service()
    fixture.database.addField('budget', { field_type: 'number' })
    fixture.database.addField('status', { is_system: true, native_column: 'status' })
    fixture.database.addField('local_note', {
      field_type: 'text',
      scope: 'board_membership',
      board_id: boardId,
    })
    const budget = { field_key: 'budget', field_type: 'number' } as const
    const status = { field_key: 'status', field_type: 'text' } as const
    const localNote = { field_key: 'local_note', field_type: 'text' } as const
    const rich = config({
      query: {
        ...config().query,
        filter: {
          kind: 'not',
          filter: {
            kind: 'condition',
            field_key: 'title',
            field_type: 'text',
            operator: 'is_empty',
          },
        },
      },
      grouping: {
        group_by: status,
        subgroup_by: budget,
        group_order: 'metric',
        group_metric_key: 'total',
      },
      metrics: [
        {
          key: 'total',
          operation: 'sum',
          field: budget,
          filter: null,
          label: 'Budget',
          format: null,
          placement: 'footer',
        },
      ],
      visible_fields: [title, budget, localNote],
      card_fields: [title],
      column_layout: [{ field: budget, width_px: 240, order: 0, pinned: 'right', visible: false }],
      density: 'compact',
      hidden_group_keys: ['status:done', 'status:review'],
      show_empty_groups: true,
    })
    const created = await fixture.service.createView({
      tenantId,
      boardId,
      principal: principal(),
      view: { board_id: boardId, visibility: 'private', config: rich },
    })
    expect(created.config).toEqual(rich)
    const saved = await fixture.service.saveView({
      tenantId,
      boardId,
      viewId: created.id,
      principal: principal(),
      view: { board_id: boardId, expected_version: created.version, config: rich },
    })
    expect(saved).toMatchObject({ version: '2', config: rich })
    expect(
      (await fixture.service.listViews({ tenantId, boardId, principal: principal() }))[0].config
    ).toEqual(rich)
    expect(fixture.database.selectCalls.slice(0, 4)).toEqual([
      'task_board',
      'entity_type_definition',
      'entity_field_definition',
      'entity_type_definition',
    ])
  })

  it.each(['query filter', 'grouping', 'visible field'] as const)(
    'silently projects away a %s that retired after save on read',
    async (section) => {
      const fixture = service()
      fixture.database.addField('budget', { field_type: 'number' })
      const budget = { field_key: 'budget', field_type: 'number' } as const
      const next =
        section === 'query filter'
          ? config({
              query: {
                ...config().query,
                filter: {
                  kind: 'condition',
                  field_key: 'budget',
                  field_type: 'number',
                  operator: 'eq',
                  value: 4,
                },
              },
            })
          : section === 'grouping'
            ? config({
                grouping: {
                  group_by: budget,
                  subgroup_by: null,
                  group_order: 'alphabetical',
                  group_metric_key: null,
                },
              })
            : config({ visible_fields: [budget] })
      const created = await fixture.service.createView({
        tenantId,
        boardId,
        principal: principal(),
        view: { board_id: boardId, visibility: 'private', config: next },
      })
      expect(
        (await fixture.service.listViews({ tenantId, boardId, principal: principal() }))[0].id
      ).toBe(created.id)
      fixture.database.fields[1].retired_in_schema_version = 2
      fixture.database.entityTypes[0].schema_version = 2
      const before = JSON.stringify(fixture.database.rows)
      const logRepair = vi.fn()
      const listed = await fixture.service.listViews({ tenantId, boardId, principal: principal(), logRepair })
      expect(listed).toEqual([{
        id: created.id, board_id: boardId, name: null, owner_user_id: ownerId, visibility: 'private',
        is_default: false, version: '1', result_count: 0,
        config: {
          ...next, schema_version: 2,
          ...(section === 'query filter' ? { query: { ...next.query, filter: null } } : {}),
          ...(section === 'grouping' ? { grouping: null } : {}),
          ...(section === 'visible field' ? { visible_fields: [] } : {}),
        },
      }])
      expect(logRepair).toHaveBeenCalledWith(expect.objectContaining({
        event: 'board_saved_view_schema_repaired', dropped_field_keys: ['budget'],
        previous_schema_version: 1, schema_version: 2, projection_only: true,
      }))
      expect(JSON.stringify(fixture.database.rows)).toBe(before)
    }
  )

  it('retains usable sibling views when a saved config version is unsupported', async () => {
    const fixture = service()
    const good = row({ id: '00000000-0000-4000-8000-000000000011' })
    const unsupported = row({
      id: '00000000-0000-4000-8000-000000000012',
      name: 'Older view',
      config_json: config({ config_version: 2 }),
    })
    fixture.database.rows.push(good, unsupported)
    const listed = await fixture.service.listViews({ tenantId, boardId, principal: principal() })
    expect(listed[0]).toMatchObject({ id: good.id, config: good.config_json })
    expect(listed[1]).toEqual({
      id: unsupported.id,
      board_id: boardId,
      name: 'Older view',
      owner_user_id: ownerId,
      visibility: 'private',
      is_default: false,
      version: '1',
      config: null,
      invalid_reason: 'unsupported_config',
    })
    await expect(
      fixture.service.setDefault({
        tenantId,
        boardId,
        viewId: unsupported.id,
        principal: principal(ownerId, 'admin'),
      })
    ).rejects.toMatchObject({ code: 'BOARD_VIEW_UNSUPPORTED_CONFIG', statusCode: 409 })
  })

  it('keeps the migration-seeded fieldless legacy Kanban usable after unrelated Task schema edits', async () => {
    const fixture = service()
    fixture.database.entityTypes[0].schema_version = 2
    const legacy = row({
      key: 'legacy-kanban',
      visibility: 'shared',
      owner_user_id: null,
      is_default: true,
      view_type: 'kanban',
      config_json: config({
        view_type: 'kanban',
        order_mode: 'manual',
        query: { ...config().query, sort: [] },
      }),
    })
    fixture.database.rows.push(legacy)
    expect(
      (await fixture.service.listViews({ tenantId, boardId, principal: principal() }))[0].config
    ).toEqual(legacy.config_json)
    await expect(
      fixture.service.saveView({
        tenantId,
        boardId,
        viewId: legacy.id,
        principal: principal(ownerId, 'admin'),
        view: { board_id: boardId, expected_version: '1', config: legacy.config_json },
      })
    ).resolves.toMatchObject({ version: '2' })
  })

  it('computes a stale default from its live Board-local group without saving or dropping settings', async () => {
    const fixture = service()
    fixture.database.entityTypes[0].schema_version = 2
    fixture.database.addField('own_status', {
      scope: 'board_membership', board_id: boardId, field_type: 'select',
    })
    const saved = row({
      is_default: true,
      view_type: 'kanban',
      config_json: config({
        view_type: 'kanban',
        density: 'compact',
        hidden_group_keys: ['done'],
        show_empty_groups: true,
        grouping: {
          group_by: { field_key: 'own_status', field_type: 'select' },
          subgroup_by: null, group_order: 'option', group_metric_key: null,
        },
      }),
    })
    fixture.database.rows.push(saved)
    const before = JSON.stringify(fixture.database.rows)
    const views = await fixture.service.listViews({ tenantId, boardId, principal: principal() })
    expect(views).toEqual([{
      id: saved.id, board_id: boardId, name: null, owner_user_id: ownerId, visibility: 'private',
      is_default: true, version: '1', result_count: 0, config: { ...saved.config_json, schema_version: 2 },
    }])
    expect(JSON.stringify(fixture.database.rows)).toBe(before)
  })

  it.each([
    'archived', 'retired', 'wrong type', 'wrong board', 'wrong tenant',
    'ambiguous', 'non-default', 'future revision', 'stale layout', 'concurrent revision',
  ])('projects removable %s references but keeps unsafe identity/revision cases invalid', async (reason) => {
    const fixture = service()
    fixture.database.entityTypes[0].schema_version = 2
    fixture.database.addField('own_status', {
      scope: 'board_membership', board_id: boardId, field_type: 'select',
    })
    const field = fixture.database.fields[1]
    if (reason === 'archived') field.archived_at = new Date()
    if (reason === 'retired') field.retired_in_schema_version = 2
    if (reason === 'wrong type') field.field_type = 'number'
    if (reason === 'wrong board') field.board_id = otherBoardId
    if (reason === 'wrong tenant') field.tenant_id = otherTenantId
    if (reason === 'ambiguous') fixture.database.addField('own_status', { field_type: 'select' })
    if (reason === 'concurrent revision') {
      fixture.database.afterFieldRead = () => {
        fixture.database.entityTypes[0].schema_version = 3
      }
    }
    const saved = row({
      is_default: reason !== 'non-default',
      view_type: 'kanban',
      config_json: config({
        view_type: 'kanban',
        schema_version: reason === 'future revision' ? 3 : 1,
        visible_fields: reason === 'stale layout'
          ? [{ field_key: 'removed_field', field_type: 'text' }] : [],
        grouping: {
          group_by: { field_key: 'own_status', field_type: 'select' },
          subgroup_by: null, group_order: 'option', group_metric_key: null,
        },
      }),
    })
    fixture.database.rows.push(saved)
    const before = JSON.stringify(fixture.database.rows)
    const listed = await fixture.service.listViews({ tenantId, boardId, principal: principal() })
    const unsafe = ['ambiguous', 'future revision', 'concurrent revision'].includes(reason)
    if (unsafe) {
      expect(listed).toEqual([{
        id: saved.id, board_id: boardId, name: null, owner_user_id: ownerId, visibility: 'private',
        is_default: saved.is_default, version: '1', config: null, invalid_reason: 'stale_schema',
      }])
    } else {
      const dropGroup = ['archived', 'retired', 'wrong type', 'wrong board', 'wrong tenant'].includes(reason)
      expect(listed).toEqual([{
        id: saved.id, board_id: boardId, name: null, owner_user_id: ownerId, visibility: 'private',
        is_default: saved.is_default, version: '1', result_count: 0, config: {
          ...saved.config_json, schema_version: 2,
          ...(dropGroup ? { grouping: null } : {}),
          ...(reason === 'stale layout' ? { visible_fields: [] } : {}),
        },
      }])
    }
    expect(JSON.stringify(fixture.database.rows)).toBe(before)
  })

  it('rebinds the current portable key and drops stale nested refs without logging values or rewriting storage', async () => {
    const fixture = service()
    fixture.database.entityTypes[0].schema_version = 2
    fixture.database.addField('budget', { field_type: 'number', retired_in_schema_version: 2 })
    fixture.database.addField('budget', { field_type: 'number' })
    const budget = { field_key: 'budget', field_type: 'number' } as const
    const removed = { field_key: 'removed', field_type: 'text' } as const
    const keptFilter = {
      kind: 'condition', field_key: 'title', field_type: 'text', operator: 'contains', value: 'private-text',
    } as const
    const saved = row({ config_json: config({
      density: 'compact',
      query: { ...config().query, filter: {
        kind: 'group', operator: 'and', filters: [keptFilter, {
          kind: 'not', filter: { kind: 'condition', ...removed, operator: 'contains', value: 'secret-filter' },
        }],
      }, sort: [{ ...removed, direction: 'asc', nulls: null }] },
      visible_fields: [budget, removed], card_fields: [removed],
      column_layout: [{ field: removed, width_px: 240, order: 0, pinned: 'none', visible: true }],
    }) })
    fixture.database.rows.push(saved)
    const before = JSON.stringify(fixture.database.rows)
    const logRepair = vi.fn()
    const listed = await fixture.service.listViews({ tenantId, boardId, principal: principal(), logRepair })
    expect(listed[0].config).toEqual({
      ...saved.config_json, schema_version: 2,
      query: { ...saved.config_json.query, filter: { kind: 'group', operator: 'and', filters: [keptFilter] }, sort: [] },
      visible_fields: [budget], card_fields: [], column_layout: [],
    })
    expect(logRepair).toHaveBeenCalledWith(expect.objectContaining({ dropped_field_keys: ['removed'] }))
    expect(JSON.stringify(logRepair.mock.calls)).not.toContain('private-text')
    expect(JSON.stringify(logRepair.mock.calls)).not.toContain('secret-filter')
    expect(JSON.stringify(fixture.database.rows)).toBe(before)
  })

  it('refuses to make a retired-field view the default', async () => {
    const fixture = service()
    fixture.database.addField('budget', { field_type: 'number' })
    const shared = row({
      visibility: 'shared',
      owner_user_id: null,
      config_json: config({ visible_fields: [{ field_key: 'budget', field_type: 'number' }] }),
    })
    fixture.database.rows.push(shared)
    fixture.database.fields[1].archived_at = new Date()
    await expect(
      fixture.service.setDefault({
        tenantId,
        boardId,
        viewId: shared.id,
        principal: principal(ownerId, 'admin'),
      })
    ).rejects.toMatchObject({ code: 'BOARD_VIEW_STALE_SCHEMA', statusCode: 409 })
    expect(shared).toMatchObject({ is_default: false, config_revision: '1' })
  })

  it('binds a custom entity schema to the Board primary type and its active title field', async () => {
    const fixture = service()
    fixture.database.boards[0].primary_entity_type_id = fixture.database.entityTypes[0].id
    Object.assign(fixture.database.entityTypes[0], {
      key: 'project_record',
      entity_kind: 'custom',
      backing_type: 'generic_record',
      backing_object_type: null,
      title_field_id: fixture.database.fields[0].id,
    })
    Object.assign(fixture.database.fields[0], { is_system: false, native_column: null })
    fixture.database.addField('score', { field_type: 'number' })
    const score = { field_key: 'score', field_type: 'number' } as const
    const custom = config({
      query: { ...config().query, scope: { entity_type_key: 'project_record', board_id: boardId } },
      visible_fields: [title],
      grouping: {
        group_by: score,
        subgroup_by: null,
        group_order: 'alphabetical',
        group_metric_key: null,
      },
    })
    await expect(
      fixture.service.createView({
        tenantId,
        boardId,
        principal: principal(),
        view: { board_id: boardId, visibility: 'private', config: custom },
      })
    ).resolves.toMatchObject({ config: custom })

    fixture.database.fields[0].archived_at = new Date()
    await expect(
      fixture.service.createView({
        tenantId,
        boardId,
        principal: principal(),
        view: { board_id: boardId, visibility: 'private', config: custom },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    fixture.database.fields[0].archived_at = null
    fixture.database.boards[0].primary_entity_type_id = otherBoardId
    await expect(
      fixture.service.createView({
        tenantId,
        boardId,
        principal: principal(),
        view: { board_id: boardId, visibility: 'private', config: custom },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(fixture.database.rows).toHaveLength(1)
  })

  it('saves a same-Board custom membership select group while refusing foreign and stale field refs', async () => {
    const fixture = service()
    fixture.database.boards[0].primary_entity_type_id = fixture.database.entityTypes[0].id
    Object.assign(fixture.database.entityTypes[0], {
      key: 'project_record',
      entity_kind: 'custom',
      backing_type: 'generic_record',
      backing_object_type: null,
      title_field_id: fixture.database.fields[0].id,
    })
    Object.assign(fixture.database.fields[0], { is_system: false, native_column: null })
    fixture.database.addField('qa_lane', {
      field_type: 'select',
      scope: 'board_membership',
      board_id: boardId,
    })
    const lane = { field_key: 'qa_lane', field_type: 'select' } as const
    const grouped = config({
      view_type: 'kanban',
      query: {
        scope: { entity_type_key: 'project_record', board_id: boardId },
        filter: null,
        sort: [],
      },
      visible_fields: [title],
      card_fields: [title],
      grouping: {
        group_by: lane,
        subgroup_by: null,
        group_order: 'alphabetical',
        group_metric_key: null,
      },
    })
    const create = (viewConfig: BoardViewConfig = grouped) =>
      fixture.service.createView({
        tenantId,
        boardId,
        principal: principal(),
        view: { board_id: boardId, visibility: 'private', config: viewConfig },
      })
    const created = await create()
    expect(created).toMatchObject({ visibility: 'private', config: grouped, version: '1' })
    await expect(
      fixture.service.saveView({
        tenantId,
        boardId,
        viewId: created.id,
        principal: principal(),
        view: { board_id: boardId, expected_version: '1', config: grouped },
      })
    ).resolves.toMatchObject({ version: '2', config: grouped })

    const local = fixture.database.fields[1]
    for (const change of [
      { board_id: otherBoardId },
      { tenant_id: otherTenantId },
      { archived_at: new Date('2026-09-25T00:00:00.000Z') },
      { field_type: 'number' },
    ]) {
      Object.assign(local, change)
      await expect(create()).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      await expect(
        fixture.service.saveView({
          tenantId,
          boardId,
          viewId: created.id,
          principal: principal(),
          view: { board_id: boardId, expected_version: '2', config: grouped },
        })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      Object.assign(local, {
        tenant_id: tenantId,
        board_id: boardId,
        archived_at: null,
        field_type: 'select',
      })
    }
    fixture.database.addField('qa_lane', { field_type: 'select', scope: 'object', board_id: null })
    await expect(create()).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(fixture.database.rows).toHaveLength(1)
    expect(fixture.database.rows[0].config_revision).toBe('2')
  })

  it('rejects custom Board-local presentation, nonselect grouping and metric fields before create or save', async () => {
    const fixture = service()
    fixture.database.boards[0].primary_entity_type_id = fixture.database.entityTypes[0].id
    Object.assign(fixture.database.entityTypes[0], {
      key: 'project_record',
      entity_kind: 'custom',
      backing_type: 'generic_record',
      backing_object_type: null,
      title_field_id: fixture.database.fields[0].id,
    })
    Object.assign(fixture.database.fields[0], { is_system: false, native_column: null })
    fixture.database.addField('local_score', {
      field_type: 'number',
      scope: 'board_membership',
      board_id: boardId,
    })
    const local = { field_key: 'local_score', field_type: 'number' } as const
    const base = config({
      query: { ...config().query, scope: { entity_type_key: 'project_record', board_id: boardId } },
    })
    const invalid = [
      { ...base, visible_fields: [local] },
      { ...base, card_fields: [local] },
      {
        ...base,
        column_layout: [
          { field: local, width_px: 200, order: 0, pinned: 'none' as const, visible: true },
        ],
      },
      {
        ...base,
        grouping: {
          group_by: local,
          subgroup_by: null,
          group_order: 'alphabetical' as const,
          group_metric_key: null,
        },
      },
      {
        ...base,
        metrics: [
          {
            key: 'local',
            operation: 'sum' as const,
            field: local,
            filter: null,
            label: 'Local',
            format: null,
            placement: 'header' as const,
          },
        ],
      },
    ]
    const existing = row({ config_json: base })
    fixture.database.rows.push(existing)
    for (const badConfig of invalid) {
      await expect(
        fixture.service.createView({
          tenantId,
          boardId,
          principal: principal(),
          view: { board_id: boardId, visibility: 'private', config: badConfig },
        })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      await expect(
        fixture.service.saveView({
          tenantId,
          boardId,
          viewId: existing.id,
          principal: principal(),
          view: { board_id: boardId, expected_version: '1', config: badConfig },
        })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      expect(fixture.database.rows).toHaveLength(1)
      expect(existing.config_revision).toBe('1')
    }
  })

  it('returns a deterministic conflict on a deadlock instead of exposing storage failure', async () => {
    const fixture = service()
    fixture.database.insertErrorCode = '40P01'
    await expect(
      fixture.service.createView({
        tenantId,
        boardId,
        principal: principal(),
        view: { board_id: boardId, visibility: 'private', config: config() },
      })
    ).rejects.toMatchObject({ code: 'BOARD_VIEW_VERSION_CONFLICT', statusCode: 409 })
    expect(fixture.database.rows).toHaveLength(0)
  })
})
