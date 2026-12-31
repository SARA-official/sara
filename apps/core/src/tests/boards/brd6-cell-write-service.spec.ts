import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
} from 'kysely'
import type { BoardEntityFieldType, BoardFieldValueInput } from '@sara/contracts'

vi.mock('../../config/env', () => ({
  env: { SARA_BOARD_ENTITY_SCHEMA_MODE: 'schema', SARA_BOARD_MEMBERSHIP_MODE: 'membership' },
}))

import {
  BoardCellValueConflictError,
  EntityValueService,
  VALUE_REVISION_FENCE_TTL_MS,
  type WriteCellValueInput,
  type WriteCellValuesInput,
} from '../../services/EntityValueService'
import {
  BOARD_VALUE_REVISION_TRIGGER_CENSUS_ALIAS,
  boardFieldValueWriteability,
  hasBoardValueRevisionStorage,
} from '../../services/EntitySchemaService'
import { BRD3_TABLES, FakeDb, type FakeRow, type FakeWhere } from './brd3-entity-schema-fake-db'

/**
 * BRD6 inline edit, service half: `EntityValueService.writeCellValue`.
 *
 * The shared BRD3 double stores rows and evaluates `where` triples, but it knows nothing of the
 * revision migration. `RevisionFakeDb` adds exactly the database behaviour the compare-and-set
 * relies on, as the migration states it: inserts force `value_revision = 1`, every update bumps it
 * by one, a `*_value_option` change bumps the parent, deleting a value row cascades to its option
 * rows, the per-cell unique constraint raises `23505` naming itself, and the option mapping's
 * primary key `(tenant_id, value_id, option_id)` raises `23505` naming `<table>_pkey`.
 *
 * The revision fence is recognised by the aliases of its census columns, so the suite counts
 * revision probes exactly rather than inferring them from every `selectNoFrom`. What the probe
 * sends to Postgres is asserted separately, by compiling it with Kysely's real Postgres compiler.
 */

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e'
const userId = '22222222-2222-4222-8222-222222222222'
const entityTypeId = '55555555-5555-4555-8555-555555555555'
const taskEntityTypeId = '5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a'
const fieldId = '66666666-6666-4666-8666-666666666666'
const secondFieldId = '6e6e6e6e-6e6e-4e6e-8e6e-6e6e6e6e6e6e'
const recordId = '77777777-7777-4777-8777-777777777777'
const taskId = '7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a'
const objectRefId = '88888888-8888-4888-8888-888888888888'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherBoardId = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'
const membershipId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const valueId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const otherValueId = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1'
const red = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1'
const blue = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2'

const actor = { type: 'user', id: userId } as const

const VALUE_TABLES: Record<string, { subject: string; constraint: string; child: string }> = {
  entity_field_value: {
    subject: 'object_ref_id',
    constraint: 'entity_field_value_object_field_unique',
    child: 'entity_field_value_option',
  },
  board_membership_field_value: {
    subject: 'board_membership_id',
    constraint: 'board_membership_field_value_membership_field_unique',
    child: 'board_membership_field_value_option',
  },
}
const CHILD_TABLES: Record<string, string> = {
  entity_field_value_option: 'entity_field_value',
  board_membership_field_value_option: 'board_membership_field_value',
}

const REVISION_COLUMN_ALIASES = [
  'entity_field_value__value_revision',
  'board_membership_field_value__value_revision',
]

function bump(row: FakeRow): void {
  row.value_revision = String(Number(row.value_revision) + 1)
}

function whereMatches(row: FakeRow, wheres: FakeWhere[]): boolean {
  return wheres.every(([column, operator, value]) => {
    if (operator === '=') return row[column] === value
    if (operator === 'in') return Array.isArray(value) && value.includes(row[column])
    if (operator === 'is') return value === null ? row[column] === null : row[column] === value
    throw new Error(`RevisionFakeDb does not implement "${operator}"`)
  })
}

/** The alias each `selectNoFrom` column carries, read from Kysely's operation node. */
function selectionAliases(selections: unknown): string[] {
  const list = Array.isArray(selections) ? selections : [selections]
  return list.map((selection) => {
    const node = (selection as { toOperationNode?: () => any }).toOperationNode?.()
    return node?.kind === 'AliasNode' ? String(node.alias?.name ?? '') : ''
  })
}

function pgError(code: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`pg error ${code}`), { code, ...extra })
}

type WriteOp = 'insert' | 'update' | 'delete'

class RevisionFakeDb extends FakeDb {
  /** What the revision census answers: both columns, and how many of the four triggers match. */
  revisionColumnsPresent: boolean
  revisionTriggerCount = 4
  probeFails = false
  /** Every revision census, as the aliases it asked for. The storage census is not counted. */
  readonly revisionProbes: string[][] = []
  /** One scripted failure, raised by the next matching write instead of performing it. */
  private scripted: { op: WriteOp; table: string; error: Error } | null = null

  constructor(options: ConstructorParameters<typeof FakeDb>[0] & { revisions?: boolean }) {
    super(options)
    this.revisionColumnsPresent = options.revisions ?? true
  }

  failNext(op: WriteOp, table: string, error: Error): void {
    this.scripted = { op, table, error }
  }

  private raiseScripted(op: WriteOp, table: string): void {
    if (this.scripted && this.scripted.op === op && this.scripted.table === table) {
      const { error } = this.scripted
      this.scripted = null
      throw error
    }
  }

  override selectNoFrom(selections: unknown) {
    const aliases = selectionAliases(selections)
    const isRevisionCensus = aliases.includes(BOARD_VALUE_REVISION_TRIGGER_CENSUS_ALIAS)
    const base = super.selectNoFrom(selections)
    return {
      executeTakeFirst: async () => {
        if (!isRevisionCensus) return base.executeTakeFirst()
        this.revisionProbes.push(aliases)
        if (this.probeFails) throw new Error('census failed')
        const census: FakeRow = {}
        for (const alias of REVISION_COLUMN_ALIASES) census[alias] = this.revisionColumnsPresent
        census[BOARD_VALUE_REVISION_TRIGGER_CENSUS_ALIAS] = this.revisionTriggerCount
        return census
      },
    }
  }

  private parentOf(childTable: string, valueIdOfChild: unknown): FakeRow | undefined {
    const parentTable = CHILD_TABLES[childTable] as string
    return (this.tables[parentTable] ?? []).find((row) => row.id === valueIdOfChild)
  }

  override insertInto(table: string) {
    const base = super.insertInto(table)
    return {
      values: (values: FakeRow | FakeRow[]) => {
        const list = Array.isArray(values) ? values : [values]
        const inner = base.values(values)
        return {
          execute: async () => {
            this.raiseScripted('insert', table)
            const spec = VALUE_TABLES[table]
            if (spec) {
              for (const value of list) {
                if ('value_revision' in value) throw new Error('Core must never write a revision')
                const clash = (this.tables[table] ?? []).some(
                  (row) =>
                    row.tenant_id === value.tenant_id &&
                    row[spec.subject] === value[spec.subject] &&
                    row.field_definition_id === value.field_definition_id
                )
                if (clash) throw pgError('23505', { constraint: spec.constraint })
              }
            }
            if (CHILD_TABLES[table]) {
              // PRIMARY KEY (tenant_id, value_id, option_id), within the statement and against
              // the rows already stored.
              const seen = new Set(
                (this.tables[table] ?? []).map(
                  (row) => `${row.tenant_id}|${row.value_id}|${row.option_id}`
                )
              )
              for (const value of list) {
                const key = `${value.tenant_id}|${value.value_id}|${value.option_id}`
                if (seen.has(key)) throw pgError('23505', { constraint: `${table}_pkey` })
                seen.add(key)
              }
            }
            const result = await inner.execute()
            const rows = this.tables[table] ?? []
            if (spec) {
              for (const row of rows.slice(rows.length - list.length)) row.value_revision = '1'
            }
            if (CHILD_TABLES[table]) {
              for (const value of list) {
                const parent = this.parentOf(table, value.value_id)
                if (parent) bump(parent)
              }
            }
            return result
          },
        }
      },
    } as any
  }

  override updateTable(table: string) {
    const base = super.updateTable(table)
    const wheres: FakeWhere[] = []
    const node = {
      set: (values: FakeRow) => {
        if ('value_revision' in values) throw new Error('Core must never write a revision')
        base.set(values)
        return node
      },
      where: (...args: unknown[]) => {
        wheres.push([args[0] as string, args[1] as string, args[2]])
        base.where(...args)
        return node
      },
      execute: async () => {
        this.raiseScripted('update', table)
        const matched = (this.tables[table] ?? []).filter((row) => whereMatches(row, wheres))
        const result = await base.execute()
        if (VALUE_TABLES[table]) for (const row of matched) bump(row)
        return result
      },
    }
    return node as any
  }

  override deleteFrom(table: string) {
    const base = super.deleteFrom(table)
    const wheres: FakeWhere[] = []
    const node = {
      where: (...args: unknown[]) => {
        wheres.push([args[0] as string, args[1] as string, args[2]])
        base.where(...args)
        return node
      },
      execute: async () => {
        this.raiseScripted('delete', table)
        const matched = (this.tables[table] ?? []).filter((row) => whereMatches(row, wheres))
        const result = await base.execute()
        const spec = VALUE_TABLES[table]
        if (spec) {
          // ON DELETE CASCADE from the value row to its option mapping.
          const gone = new Set(matched.map((row) => row.id))
          this.tables[spec.child] = (this.tables[spec.child] ?? []).filter(
            (row) => !gone.has(row.value_id)
          )
        }
        if (CHILD_TABLES[table]) {
          for (const valueIdOfChild of new Set(matched.map((row) => row.value_id))) {
            const parent = this.parentOf(table, valueIdOfChild)
            if (parent) bump(parent)
          }
        }
        return result
      },
    }
    return node as any
  }
}

function field(overrides: FakeRow = {}): FakeRow {
  return {
    id: fieldId,
    tenant_id: tenantId,
    entity_type_id: entityTypeId,
    board_id: null,
    key: 'account_name',
    name: 'Account name',
    description: null,
    field_type: 'text',
    scope: 'object',
    is_system: false,
    native_column: null,
    is_required: false,
    is_unique: false,
    default_value: null,
    validation_json: {},
    config_json: {},
    sort_order: 0,
    introduced_in_schema_version: 1,
    retired_in_schema_version: null,
    archived_at: null,
    ...overrides,
  }
}

function option(key: string, id: string, fieldDefinitionId = fieldId): FakeRow {
  return {
    id,
    tenant_id: tenantId,
    field_definition_id: fieldDefinitionId,
    key,
    label: key,
    archived_at: null,
  }
}

function valueRow(overrides: FakeRow = {}): FakeRow {
  return {
    id: valueId,
    tenant_id: tenantId,
    object_ref_id: objectRefId,
    field_definition_id: fieldId,
    field_type: 'text',
    field_scope: 'object',
    field_is_system: false,
    value_text: 'ACME',
    value_number: null,
    value_boolean: null,
    value_date: null,
    value_datetime: null,
    value_date_end: null,
    value_json: null,
    option_id: null,
    updated_by: userId,
    created_at: new Date('2026-09-25T08:00:00.000Z'),
    updated_at: new Date('2026-09-25T08:00:00.000Z'),
    value_revision: '3',
    ...overrides,
  }
}

function membershipRow(overrides: FakeRow = {}): FakeRow {
  return {
    id: membershipId,
    tenant_id: tenantId,
    board_id: boardId,
    object_ref_id: objectRefId,
    is_active: true,
    resolved_effect: 'include',
    ...overrides,
  }
}

function objectRefRow(overrides: FakeRow = {}): FakeRow {
  return {
    id: objectRefId,
    tenant_id: tenantId,
    object_type: 'custom_entity_record',
    object_id: recordId,
    entity_type_definition_id: entityTypeId,
    deleted_at: null,
    ...overrides,
  }
}

interface HarnessOptions {
  readonly fields?: FakeRow[]
  readonly options?: FakeRow[]
  readonly values?: FakeRow[]
  readonly valueOptions?: FakeRow[]
  readonly membershipValues?: FakeRow[]
  readonly memberships?: FakeRow[]
  readonly refs?: FakeRow[]
  readonly boards?: FakeRow[]
  readonly tasks?: FakeRow[]
  readonly revisions?: boolean
  readonly mode?: 'legacy' | 'read_only' | 'schema'
  readonly clock?: () => number
}

function harness(options: HarnessOptions = {}) {
  const db = new RevisionFakeDb({
    presentTables: BRD3_TABLES,
    revisions: options.revisions,
    rows: {
      entity_type_definition: [
        {
          id: entityTypeId,
          tenant_id: tenantId,
          key: 'invoice',
          entity_kind: 'custom',
          status: 'active',
          backing_object_type: null,
        },
        {
          id: taskEntityTypeId,
          tenant_id: tenantId,
          key: 'task',
          entity_kind: 'system',
          status: 'active',
          backing_object_type: 'task',
        },
      ],
      entity_field_definition: options.fields ?? [field()],
      entity_field_option: options.options ?? [],
      entity_field_value: options.values ?? [],
      entity_field_value_option: options.valueOptions ?? [],
      board_membership_field_value: options.membershipValues ?? [],
      board_membership_field_value_option: [],
      object_ref: options.refs ?? [objectRefRow()],
      board_membership: options.memberships ?? [membershipRow()],
      task_board: options.boards ?? [{ id: boardId, tenant_id: tenantId, archived_at: null }],
      task: options.tasks ?? [],
    },
  })
  const service = new EntityValueService(
    db as never,
    options.mode ?? 'schema',
    options.clock,
    undefined,
    {
      logMutation: async () => {},
    }
  )
  return { db, service }
}

function write(overrides: Partial<WriteCellValueInput> = {}): WriteCellValueInput {
  return {
    board_id: boardId,
    board_membership_id: membershipId,
    field: { scope: 'object', field_id: fieldId },
    expected: null,
    value: { text: 'ACME' },
    ...overrides,
  }
}

async function rejection(
  promise: Promise<unknown>
): Promise<{ code: string; statusCode: number; message: string; error: unknown }> {
  try {
    await promise
  } catch (error) {
    const failure = error as { code?: string; statusCode?: number; message?: string }
    if (failure.code === undefined) throw error
    return {
      code: failure.code,
      statusCode: failure.statusCode ?? 0,
      message: failure.message ?? '',
      error,
    }
  }
  throw new Error('expected a rejection')
}

function valueWrites(db: FakeDb) {
  return db.writes.filter((entry) => entry.table.includes('field_value'))
}

afterEach(() => {
  vi.restoreAllMocks()
})

/**
 * A Kysely instance on the real Postgres compiler whose driver records every compiled query and
 * answers from a script — so the probe's SQL and parameters are asserted as Postgres would get them.
 */
function recordingKysely(answer: (query: CompiledQuery) => QueryResult<unknown>) {
  const queries: CompiledQuery[] = []
  const connection: DatabaseConnection = {
    executeQuery: async <R>(query: CompiledQuery) => {
      queries.push(query)
      return answer(query) as QueryResult<R>
    },
    streamQuery: () => {
      throw new Error('not used')
    },
  }
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

function censusRow(overrides: Record<string, unknown> = {}) {
  return {
    rows: [
      {
        entity_field_value__value_revision: true,
        board_membership_field_value__value_revision: true,
        [BOARD_VALUE_REVISION_TRIGGER_CENSUS_ALIAS]: 4,
        ...overrides,
      },
    ],
  }
}

describe('BRD6 revision fence: the probe query', () => {
  it('asks for both columns and all four enabled triggers on their reviewed shape', async () => {
    const { db, queries } = recordingKysely(() => censusRow())
    await expect(hasBoardValueRevisionStorage(db)).resolves.toBe(true)
    expect(queries).toHaveLength(1)
    const [query] = queries as [CompiledQuery]
    const text = query.sql.replace(/\s+/g, ' ')
    expect(text).toContain('FROM pg_catalog.pg_attribute AS attribute')
    expect(text).toContain("attribute.attname = 'value_revision'")
    expect(text).toContain('FROM pg_catalog.pg_trigger AS trigger_record')
    expect(text).toContain('NOT trigger_record.tgisinternal')
    expect(text).toContain("trigger_record.tgenabled = 'O'")
    expect(text).toContain('trigger_record.tgfoid = to_regprocedure(')
    expect(text).toContain(`as "${BOARD_VALUE_REVISION_TRIGGER_CENSUS_ALIAS}"`)
    for (const alias of REVISION_COLUMN_ALIASES) expect(text).toContain(`as "${alias}"`)
    expect(query.parameters).toEqual(
      expect.arrayContaining([
        'public.entity_field_value',
        'public.board_membership_field_value',
        'public.entity_field_value_option',
        'public.board_membership_field_value_option',
        'entity_field_value_value_revision',
        'board_membership_field_value_value_revision',
        'entity_field_value_option_value_revision',
        'board_membership_field_value_option_value_revision',
        'public.board_value_revision_stamp_v1()',
        'public.board_value_revision_bump_parent_v1()',
        1 | 2 | 4 | 16,
        1 | 4 | 8 | 16,
      ])
    )
  })

  it.each([
    ['a missing column', censusRow({ board_membership_field_value__value_revision: false })],
    [
      'a missing or disabled trigger',
      censusRow({ [BOARD_VALUE_REVISION_TRIGGER_CENSUS_ALIAS]: 3 }),
    ],
    ['no trigger at all', censusRow({ [BOARD_VALUE_REVISION_TRIGGER_CENSUS_ALIAS]: '0' })],
    ['an empty answer', { rows: [] }],
  ])('answers absent for %s', async (_label, answer) => {
    const { db } = recordingKysely(() => answer)
    await expect(hasBoardValueRevisionStorage(db)).resolves.toBe(false)
  })

  it('reads a count the driver returns as a string', async () => {
    const { db } = recordingKysely(() =>
      censusRow({ [BOARD_VALUE_REVISION_TRIGGER_CENSUS_ALIAS]: '4' })
    )
    await expect(hasBoardValueRevisionStorage(db)).resolves.toBe(true)
  })

  it('answers absent when the census itself fails', async () => {
    const { db } = recordingKysely(() => {
      throw new Error('permission denied for pg_trigger')
    })
    await expect(hasBoardValueRevisionStorage(db)).resolves.toBe(false)
  })
})

describe('BRD6 revision fence: service transitions', () => {
  it('commits both Timeline range cells in one transaction', async () => {
    const startFieldId = '4a4a4a4a-4a4a-4a4a-8a4a-4a4a4a4a4a4a'
    const endFieldId = '4b4b4b4b-4b4b-4b4b-8b4b-4b4b4b4b4b4b'
    const startValueId = '4c4c4c4c-4c4c-4c4c-8c4c-4c4c4c4c4c4c'
    const endValueId = '4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d'
    const { db, service } = harness({
      fields: [
        field({ id: startFieldId, key: 'starts_on', field_type: 'date' }),
        field({ id: endFieldId, key: 'ends_on', field_type: 'date' }),
      ],
      values: [
        valueRow({
          id: startValueId,
          field_definition_id: startFieldId,
          field_type: 'date',
          value_text: null,
          value_date: '2026-03-08',
        }),
        valueRow({
          id: endValueId,
          field_definition_id: endFieldId,
          field_type: 'date',
          value_text: null,
          value_date: '2026-03-12',
        }),
      ],
    })
    const input: WriteCellValuesInput = {
      board_id: boardId,
      board_membership_id: membershipId,
      changes: [
        {
          field: { scope: 'object', field_id: startFieldId },
          expected: { value_id: startValueId, value_revision: '3' },
          value: { date: '2026-03-09' },
        },
        {
          field: { scope: 'object', field_id: endFieldId },
          expected: { value_id: endValueId, value_revision: '3' },
          value: { date: '2026-03-13' },
        },
      ],
    }

    await expect(service.writeCellValues(tenantId, input, actor)).resolves.toMatchObject([
      { field: { field_id: startFieldId }, outcome: 'set' },
      { field: { field_id: endFieldId }, outcome: 'set' },
    ])
    expect(db.transactionCount).toBe(1)
    expect(db.rolledBack).toBe(0)
    expect(db.tables.entity_field_value).toMatchObject([
      { id: startValueId, value_date: '2026-03-09', value_revision: '4' },
      { id: endValueId, value_date: '2026-03-13', value_revision: '4' },
    ])
  })

  it('rolls both Timeline range cells back when the second observed token is stale', async () => {
    const startFieldId = '4a4a4a4a-4a4a-4a4a-8a4a-4a4a4a4a4a4a'
    const endFieldId = '4b4b4b4b-4b4b-4b4b-8b4b-4b4b4b4b4b4b'
    const startValueId = '4c4c4c4c-4c4c-4c4c-8c4c-4c4c4c4c4c4c'
    const endValueId = '4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d'
    const { db, service } = harness({
      fields: [
        field({ id: startFieldId, key: 'starts_on', field_type: 'date' }),
        field({ id: endFieldId, key: 'ends_on', field_type: 'date' }),
      ],
      values: [
        valueRow({
          id: startValueId,
          field_definition_id: startFieldId,
          field_type: 'date',
          value_text: null,
          value_date: '2026-03-08',
        }),
        valueRow({
          id: endValueId,
          field_definition_id: endFieldId,
          field_type: 'date',
          value_text: null,
          value_date: '2026-03-12',
        }),
      ],
    })
    const failure = await rejection(
      service.writeCellValues(
        tenantId,
        {
          board_id: boardId,
          board_membership_id: membershipId,
          changes: [
            {
              field: { scope: 'object', field_id: startFieldId },
              expected: { value_id: startValueId, value_revision: '3' },
              value: { date: '2026-03-09' },
            },
            {
              field: { scope: 'object', field_id: endFieldId },
              expected: { value_id: endValueId, value_revision: '2' },
              value: { date: '2026-03-13' },
            },
          ],
        },
        actor
      )
    )
    expect(failure).toMatchObject({ code: 'BOARD_VALUE_CONFLICT', statusCode: 409 })
    expect((failure.error as BoardCellValueConflictError).current).toMatchObject({
      token: { value_id: endValueId, value_revision: '3' },
    })
    expect(db.transactionCount).toBe(1)
    expect(db.rolledBack).toBe(1)
    expect(db.tables.entity_field_value).toMatchObject([
      { id: startValueId, value_date: '2026-03-08', value_revision: '3' },
      { id: endValueId, value_date: '2026-03-12', value_revision: '3' },
    ])
  })

  it('refuses with VALUE_REVISION_STORAGE_ABSENT and writes nothing while the fence fails', async () => {
    const { db, service } = harness({ revisions: false })
    const failure = await rejection(service.writeCellValue(tenantId, write(), actor))
    expect(failure).toMatchObject({ code: 'VALUE_REVISION_STORAGE_ABSENT', statusCode: 503 })
    expect(db.revisionProbes).toHaveLength(1)
    expect(db.transactionCount).toBe(0)
    expect(db.writes).toEqual([])
    expect(service.valueRevisionFenceCached).toBe(false)
  })

  it('refuses while a trigger is missing or disabled, even with both columns present', async () => {
    const { db, service } = harness()
    db.revisionTriggerCount = 3
    const failure = await rejection(service.writeCellValue(tenantId, write(), actor))
    expect(failure.code).toBe('VALUE_REVISION_STORAGE_ABSENT')
    expect(db.writes).toEqual([])
  })

  it('never keeps a failing answer: each write re-probes, and the first passing one opens', async () => {
    const { db, service } = harness({ revisions: false })
    await rejection(service.writeCellValue(tenantId, write(), actor))
    await rejection(service.writeCellValue(tenantId, write(), actor))
    expect(db.revisionProbes).toHaveLength(2)
    db.revisionColumnsPresent = true
    await expect(service.writeCellValue(tenantId, write(), actor)).resolves.toMatchObject({
      outcome: 'set',
    })
    expect(db.revisionProbes).toHaveLength(3)
    expect(service.valueRevisionFenceCached).toBe(true)
  })

  it('keeps a pass for the TTL, then measures again', async () => {
    let now = 1_000_000
    const { db, service } = harness({ clock: () => now })
    await service.writeCellValue(tenantId, write(), actor)
    expect(db.revisionProbes).toHaveLength(1)
    await service.writeCellValue(
      tenantId,
      write({
        expected: { value_id: String(db.tables.entity_field_value?.[0]?.id), value_revision: '1' },
        value: { text: 'B' },
      }),
      actor
    )
    expect(db.revisionProbes).toHaveLength(1)
    now += VALUE_REVISION_FENCE_TTL_MS
    expect(service.valueRevisionFenceCached).toBe(false)
    db.revisionTriggerCount = 2
    const failure = await rejection(
      service.writeCellValue(
        tenantId,
        write({
          expected: {
            value_id: String(db.tables.entity_field_value?.[0]?.id),
            value_revision: '2',
          },
          value: { text: 'C' },
        }),
        actor
      )
    )
    expect(failure.code).toBe('VALUE_REVISION_STORAGE_ABSENT')
    expect(db.revisionProbes).toHaveLength(2)
    expect(db.tables.entity_field_value?.[0]?.value_text).toBe('B')
  })

  it('drops a kept pass on 42703 and answers 503, not 500', async () => {
    const { db, service } = harness({ values: [valueRow()] })
    await service.writeCellValue(
      tenantId,
      write({ expected: { value_id: valueId, value_revision: '3' }, value: { text: 'B' } }),
      actor
    )
    expect(service.valueRevisionFenceCached).toBe(true)
    db.failNext(
      'update',
      'entity_field_value',
      pgError('42703', { message: 'column "value_revision" does not exist' })
    )
    const failure = await rejection(
      service.writeCellValue(
        tenantId,
        write({ expected: { value_id: valueId, value_revision: '4' }, value: { text: 'C' } }),
        actor
      )
    )
    expect(failure).toMatchObject({ code: 'VALUE_REVISION_STORAGE_ABSENT', statusCode: 503 })
    expect(service.valueRevisionFenceCached).toBe(false)
    expect(db.tables.entity_field_value?.[0]).toMatchObject({
      value_text: 'B',
      value_revision: '4',
    })
    await service.writeCellValue(
      tenantId,
      write({ expected: { value_id: valueId, value_revision: '4' }, value: { text: 'D' } }),
      actor
    )
    expect(db.revisionProbes).toHaveLength(2)
  })

  it('stays behind the rollout flag like every other value mutation', async () => {
    const { db, service } = harness({ mode: 'read_only' })
    const failure = await rejection(service.writeCellValue(tenantId, write(), actor))
    expect(failure).toMatchObject({ code: 'FEATURE_DISABLED', statusCode: 503 })
    expect(db.writes).toEqual([])
    expect(db.revisionProbes).toHaveLength(0)
  })
})

describe('BRD6 cell write: compare-and-set', () => {
  it('inserts on an observed-empty cell and returns the database-issued token', async () => {
    const { db, service } = harness()
    const result = await service.writeCellValue(tenantId, write(), actor)
    const row = db.tables.entity_field_value?.[0] as FakeRow
    expect(row).toMatchObject({
      tenant_id: tenantId,
      object_ref_id: objectRefId,
      field_definition_id: fieldId,
      value_text: 'ACME',
      updated_by: userId,
      value_revision: '1',
    })
    expect(result).toMatchObject({
      outcome: 'set',
      board_id: boardId,
      board_membership_id: membershipId,
      object_ref_id: objectRefId,
      field: { scope: 'object', field_id: fieldId },
      cell: { token: { value_id: row.id, value_revision: '1' }, value: { text: 'ACME' } },
    })
  })

  it('updates under a matching token and returns the bumped revision', async () => {
    const { db, service } = harness({ values: [valueRow()] })
    const result = await service.writeCellValue(
      tenantId,
      write({ expected: { value_id: valueId, value_revision: '3' }, value: { text: 'Globex' } }),
      actor
    )
    expect(db.tables.entity_field_value?.[0]).toMatchObject({
      value_text: 'Globex',
      value_revision: '4',
    })
    expect(result.cell).toMatchObject({
      token: { value_id: valueId, value_revision: '4' },
      value: { text: 'Globex' },
    })
  })

  it('refuses a stale token with a 409 that carries the current cell, and writes nothing', async () => {
    const { db, service } = harness({ values: [valueRow({ value_revision: '5' })] })
    const failure = await rejection(
      service.writeCellValue(
        tenantId,
        write({ expected: { value_id: valueId, value_revision: '4' }, value: { text: 'Globex' } }),
        actor
      )
    )
    expect(failure).toMatchObject({ code: 'BOARD_VALUE_CONFLICT', statusCode: 409 })
    expect(failure.error).toBeInstanceOf(BoardCellValueConflictError)
    expect((failure.error as BoardCellValueConflictError).current).toMatchObject({
      token: { value_id: valueId, value_revision: '5' },
      value: { text: 'ACME' },
    })
    expect(db.tables.entity_field_value?.[0]).toMatchObject({
      value_text: 'ACME',
      value_revision: '5',
    })
    expect(db.rolledBack).toBe(1)
  })

  it('refuses a null token against an existing row through the unique constraint', async () => {
    const { db, service } = harness({ values: [valueRow()] })
    const failure = await rejection(
      service.writeCellValue(tenantId, write({ expected: null, value: { text: 'Globex' } }), actor)
    )
    expect(failure).toMatchObject({ code: 'BOARD_VALUE_CONFLICT', statusCode: 409 })
    expect((failure.error as BoardCellValueConflictError).current?.token).toEqual({
      value_id: valueId,
      value_revision: '3',
    })
    expect(db.tables.entity_field_value).toHaveLength(1)
    expect(db.tables.entity_field_value?.[0]?.value_text).toBe('ACME')
  })

  it('refuses a token that belongs to another cell, even at the right revision', async () => {
    const { db, service } = harness({
      fields: [field(), field({ id: secondFieldId, key: 'account_code' })],
      values: [valueRow(), valueRow({ id: otherValueId, field_definition_id: secondFieldId })],
    })
    const failure = await rejection(
      service.writeCellValue(
        tenantId,
        write({
          expected: { value_id: otherValueId, value_revision: '3' },
          value: { text: 'Hijack' },
        }),
        actor
      )
    )
    expect(failure.code).toBe('BOARD_VALUE_CONFLICT')
    expect(db.tables.entity_field_value?.map((row) => row.value_text)).toEqual(['ACME', 'ACME'])
  })

  it('clears under a matching token, cascading the option mapping', async () => {
    const { db, service } = harness({
      fields: [field({ field_type: 'multi_select' })],
      options: [option('red', 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1')],
      values: [valueRow({ field_type: 'multi_select', value_text: null })],
      valueOptions: [
        {
          tenant_id: tenantId,
          value_id: valueId,
          option_id: 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1',
          field_type: 'multi_select',
          sort_order: 0,
        },
      ],
    })
    const result = await service.writeCellValue(
      tenantId,
      write({ expected: { value_id: valueId, value_revision: '3' }, value: null }),
      actor
    )
    expect(result).toMatchObject({ outcome: 'cleared', cell: null })
    expect(db.tables.entity_field_value).toEqual([])
    expect(db.tables.entity_field_value_option).toEqual([])
    // The compare-and-set DELETE is the only statement: Core touches no child row first, which
    // would advance the revision it is about to compare.
    expect(valueWrites(db).map((entry) => `${entry.op}:${entry.table}`)).toEqual([
      'delete:entity_field_value',
    ])
  })

  it('refuses a clear under a stale token', async () => {
    const { db, service } = harness({ values: [valueRow({ value_revision: '9' })] })
    const failure = await rejection(
      service.writeCellValue(
        tenantId,
        write({ expected: { value_id: valueId, value_revision: '3' }, value: null }),
        actor
      )
    )
    expect(failure.code).toBe('BOARD_VALUE_CONFLICT')
    expect(db.tables.entity_field_value).toHaveLength(1)
  })

  it('answers a clear of an observed-empty, still-empty cell as unchanged without writing', async () => {
    const { db, service } = harness()
    const result = await service.writeCellValue(
      tenantId,
      write({ expected: null, value: null }),
      actor
    )
    expect(result).toMatchObject({ outcome: 'unchanged', cell: null })
    expect(valueWrites(db)).toEqual([])
  })

  it('refuses a clear of an observed-empty cell that has since been set', async () => {
    const { service } = harness({ values: [valueRow()] })
    const failure = await rejection(
      service.writeCellValue(tenantId, write({ expected: null, value: null }), actor)
    )
    expect(failure.code).toBe('BOARD_VALUE_CONFLICT')
    expect((failure.error as BoardCellValueConflictError).current?.value).toEqual({ text: 'ACME' })
  })

  it('refuses to clear a required field', async () => {
    const { service } = harness({ fields: [field({ is_required: true })], values: [valueRow()] })
    const failure = await rejection(
      service.writeCellValue(
        tenantId,
        write({ expected: { value_id: valueId, value_revision: '3' }, value: null }),
        actor
      )
    )
    expect(failure).toMatchObject({ code: 'BOARD_VALUE_RULE_VIOLATION', statusCode: 400 })
    expect(failure.message).toContain('required_field_cannot_be_cleared')
  })

  it('returns the final revision after a multi-select mapping change bumps it again', async () => {
    const { db, service } = harness({
      fields: [field({ field_type: 'multi_select' })],
      options: [option('red', red), option('blue', blue)],
      values: [valueRow({ field_type: 'multi_select', value_text: null })],
      valueOptions: [
        {
          tenant_id: tenantId,
          value_id: valueId,
          option_id: red,
          field_type: 'multi_select',
          sort_order: 0,
        },
      ],
    })
    const result = await service.writeCellValue(
      tenantId,
      write({
        expected: { value_id: valueId, value_revision: '3' },
        value: { option_keys: ['blue', 'red'] },
      }),
      actor
    )
    // The compare-and-set UPDATE runs before any mapping row is touched.
    expect(valueWrites(db).map((entry) => `${entry.op}:${entry.table}`)).toEqual([
      'update:entity_field_value',
      'delete:entity_field_value_option',
      'insert:entity_field_value_option',
      'insert:entity_field_value_option',
    ])
    const stored = db.tables.entity_field_value?.[0] as FakeRow
    // Row update (4), one mapping row deleted (5), two mapping rows inserted (6, 7): the token the
    // client gets back is the one after the last of them, not the one after the row update.
    expect(stored.value_revision).toBe('7')
    expect(result.cell).toMatchObject({
      token: { value_id: valueId, value_revision: '7' },
      value: { option_keys: ['blue', 'red'] },
      option_keys: ['blue', 'red'],
    })
  })
})

describe('BRD6 cell write: database refusals that are lost races', () => {
  function multiSelectHarness() {
    return harness({
      fields: [field({ field_type: 'multi_select' })],
      options: [option('red', red), option('blue', blue)],
      values: [valueRow({ field_type: 'multi_select', value_text: null })],
      valueOptions: [
        {
          tenant_id: tenantId,
          value_id: valueId,
          option_id: red,
          field_type: 'multi_select',
          sort_order: 0,
        },
      ],
    })
  }
  const setBlue = () =>
    write({
      expected: { value_id: valueId, value_revision: '3' },
      value: { option_keys: ['blue'] },
    })

  it('maps the bump trigger’s 55000 to a conflict carrying the re-read cell, and logs it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { db, service } = multiSelectHarness()
    db.failNext(
      'insert',
      'entity_field_value_option',
      pgError('55000', {
        message:
          'Board value revision bump found 0 parent rows for public.entity_field_value_option value x',
        where: 'PL/pgSQL function board_value_revision_bump_parent_v1() line 21 at RAISE',
      })
    )
    const failure = await rejection(service.writeCellValue(tenantId, setBlue(), actor))
    expect(failure).toMatchObject({ code: 'BOARD_VALUE_CONFLICT', statusCode: 409 })
    // Rolled back, and the conflict carries the row as it is after the rollback.
    expect((failure.error as BoardCellValueConflictError).current).toMatchObject({
      token: { value_id: valueId, value_revision: '3' },
      option_keys: ['red'],
    })
    expect(db.tables.entity_field_value_option?.map((row) => row.option_id)).toEqual([red])
    expect(warn).toHaveBeenCalledWith(
      '[EntityValueService] revision bump found no parent value row',
      expect.objectContaining({ code: '55000', field_id: fieldId })
    )
  })

  it('recognises the trigger by its message when the driver drops the context', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { db, service } = multiSelectHarness()
    db.failNext(
      'insert',
      'entity_field_value_option',
      pgError('55000', {
        message: 'Board value revision bump found 0 parent rows for public.x value y',
      })
    )
    const failure = await rejection(service.writeCellValue(tenantId, setBlue(), actor))
    expect(failure.code).toBe('BOARD_VALUE_CONFLICT')
  })

  it('leaves any other 55000 a server fault, unmapped and unlogged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { db, service } = multiSelectHarness()
    db.failNext(
      'insert',
      'entity_field_value_option',
      pgError('55000', {
        message: 'object not in prerequisite state',
        where: 'PL/pgSQL function some_other_guard() line 3 at RAISE',
      })
    )
    const failure = await rejection(service.writeCellValue(tenantId, setBlue(), actor))
    expect(failure.code).toBe('55000')
    expect(failure.error).not.toBeInstanceOf(BoardCellValueConflictError)
    expect(warn).not.toHaveBeenCalled()
  })

  it.each([
    ['a deadlock', '40P01'],
    ['a serialization failure', '40001'],
  ])('maps %s to a conflict with the re-read cell, without retrying', async (_label, code) => {
    const { db, service } = harness({ values: [valueRow()] })
    db.failNext('update', 'entity_field_value', pgError(code))
    const failure = await rejection(
      service.writeCellValue(
        tenantId,
        write({ expected: { value_id: valueId, value_revision: '3' }, value: { text: 'Globex' } }),
        actor
      )
    )
    expect(failure).toMatchObject({ code: 'BOARD_VALUE_CONFLICT', statusCode: 409 })
    expect((failure.error as BoardCellValueConflictError).current).toMatchObject({
      token: { value_id: valueId, value_revision: '3' },
      value: { text: 'ACME' },
    })
    expect(db.transactionCount).toBe(1)
    expect(db.tables.entity_field_value?.[0]?.value_text).toBe('ACME')
  })

  it('refuses repeated option keys as a 400 before the mapping primary key is reached', async () => {
    const { db, service } = multiSelectHarness()
    const failure = await rejection(
      service.writeCellValue(
        tenantId,
        write({
          expected: { value_id: valueId, value_revision: '3' },
          value: { option_keys: ['blue', 'red', 'blue'] },
        }),
        actor
      )
    )
    expect(failure).toMatchObject({ code: 'BOARD_VALUE_RULE_VIOLATION', statusCode: 400 })
    expect(failure.message).toContain('"blue"')
    expect(failure.message).toContain('duplicate_option_key')
    expect(valueWrites(db)).toEqual([])
  })

  it('the stand-in enforces the mapping primary key, so the 400 above is not vacuous', async () => {
    const { db } = multiSelectHarness()
    await expect(
      db
        .insertInto('entity_field_value_option')
        .values([
          {
            tenant_id: tenantId,
            value_id: valueId,
            option_id: blue,
            field_type: 'multi_select',
            sort_order: 0,
          },
          {
            tenant_id: tenantId,
            value_id: valueId,
            option_id: blue,
            field_type: 'multi_select',
            sort_order: 1,
          },
        ])
        .execute()
    ).rejects.toMatchObject({ code: '23505', constraint: 'entity_field_value_option_pkey' })
  })
})

describe('BRD6 cell write: only rows the Board read path shows are writable', () => {
  it.each<[string, HarnessOptions]>([
    ['an inactive membership', { memberships: [membershipRow({ is_active: false })] }],
    ['an excluded membership', { memberships: [membershipRow({ resolved_effect: 'exclude' })] }],
    [
      'an archived Board',
      { boards: [{ id: boardId, tenant_id: tenantId, archived_at: new Date('2026-09-20') }] },
    ],
    [
      'a deleted object reference',
      { refs: [objectRefRow({ deleted_at: new Date('2026-09-20') })] },
    ],
    [
      'a soft-deleted task',
      {
        fields: [field({ entity_type_id: taskEntityTypeId })],
        refs: [
          objectRefRow({ object_type: 'task', object_id: taskId, entity_type_definition_id: null }),
        ],
        tasks: [{ id: taskId, tenant_id: tenantId, deleted_at: new Date('2026-09-20') }],
      },
    ],
    [
      'a task that does not exist',
      {
        fields: [field({ entity_type_id: taskEntityTypeId })],
        refs: [
          objectRefRow({ object_type: 'task', object_id: taskId, entity_type_definition_id: null }),
        ],
        tasks: [],
      },
    ],
  ])('answers %s as the same NOT_FOUND, writing nothing', async (_label, options) => {
    const { db, service } = harness({ ...options, values: [valueRow()] })
    const failure = await rejection(
      service.writeCellValue(
        tenantId,
        write({ expected: { value_id: valueId, value_revision: '3' }, value: { text: 'Globex' } }),
        actor
      )
    )
    expect(failure).toMatchObject({
      code: 'NOT_FOUND',
      statusCode: 404,
      message: 'Board row not found',
    })
    expect(valueWrites(db)).toEqual([])
    expect(db.tables.entity_field_value?.[0]?.value_text).toBe('ACME')
  })

  it('writes a live task row, resolving its type through the native adapter', async () => {
    const { db, service } = harness({
      fields: [field({ entity_type_id: taskEntityTypeId })],
      refs: [
        objectRefRow({ object_type: 'task', object_id: taskId, entity_type_definition_id: null }),
      ],
      tasks: [{ id: taskId, tenant_id: tenantId, deleted_at: null }],
    })
    const result = await service.writeCellValue(tenantId, write(), actor)
    expect(result.outcome).toBe('set')
    expect(db.tables.entity_field_value).toHaveLength(1)
  })
})

describe('BRD6 cell write: authority', () => {
  it.each([
    ['relation', { field_type: 'relation' }, 'relation_field'],
    ['formula', { field_type: 'formula' }, 'computed_field'],
    ['rollup', { field_type: 'rollup' }, 'computed_field'],
    ['native system field', { is_system: true }, 'system_field'],
    ['retired field', { retired_in_schema_version: 2 }, 'field_retired'],
  ] as const)(
    'refuses a %s as not writable (403) before any write',
    async (_label, shape, reason) => {
      const { db, service } = harness({ fields: [field(shape)] })
      const failure = await rejection(service.writeCellValue(tenantId, write(), actor))
      expect(failure).toMatchObject({ code: 'BOARD_FIELD_NOT_WRITABLE', statusCode: 403 })
      expect(failure.message).toContain(reason)
      expect(valueWrites(db)).toEqual([])
    }
  )

  it('takes writability from EntitySchemaService, for every storable type', () => {
    const storable: BoardEntityFieldType[] = ['text', 'number', 'checkbox', 'date', 'select']
    for (const fieldType of storable) {
      expect(
        boardFieldValueWriteability({
          field_type: fieldType,
          is_system: false,
          retired_in_schema_version: null,
        }),
        fieldType
      ).toEqual({ writable: true, reason: null })
    }
  })

  it('answers another tenant’s membership as NOT_FOUND and never reads its values', async () => {
    const { db, service } = harness({
      memberships: [
        {
          id: membershipId,
          tenant_id: otherTenantId,
          board_id: boardId,
          object_ref_id: objectRefId,
        },
      ],
      values: [valueRow({ tenant_id: otherTenantId })],
    })
    const failure = await rejection(
      service.writeCellValue(
        tenantId,
        write({ expected: { value_id: valueId, value_revision: '3' } }),
        actor
      )
    )
    expect(failure).toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
    expect((failure.error as { current?: unknown }).current).toBeUndefined()
    expect(db.reads.some((read) => read.table === 'entity_field_value')).toBe(false)
    expect(db.tables.entity_field_value?.[0]?.value_text).toBe('ACME')
  })

  it('answers another tenant’s field as NOT_FOUND, not as not-writable', async () => {
    const { service } = harness({
      fields: [field({ tenant_id: otherTenantId, field_type: 'formula' })],
    })
    const failure = await rejection(service.writeCellValue(tenantId, write(), actor))
    expect(failure).toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
  })

  it('answers a membership on another Board as NOT_FOUND', async () => {
    const { service } = harness()
    const failure = await rejection(
      service.writeCellValue(tenantId, write({ board_id: otherBoardId }), actor)
    )
    expect(failure).toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
  })

  it('refuses a field reference whose scope does not match the definition', async () => {
    const { service } = harness()
    const failure = await rejection(
      service.writeCellValue(
        tenantId,
        write({ field: { scope: 'board_membership', field_id: fieldId } }),
        actor
      )
    )
    expect(failure.code).toBe('BOARD_VALUE_RULE_VIOLATION')
    expect(failure.message).toContain('field_scope_mismatch')
  })
})

describe('BRD6 cell write: Board-local values', () => {
  const boardField = () => field({ scope: 'board_membership', board_id: boardId, key: 'priority' })

  it('moves an observed-empty custom select with the canonical writer in the caller transaction', async () => {
    const { db, service } = harness({
      fields: [
        field({
          scope: 'board_membership',
          board_id: boardId,
          key: 'qa_stage',
          field_type: 'select',
        }),
      ],
      options: [option('ready', red)],
    })
    const result = await service.moveSelectCellWithinTransaction(
      db as never,
      tenantId,
      {
        board_id: boardId,
        board_membership_id: membershipId,
        field_id: fieldId,
        field_key: 'qa_stage',
        expected: null,
        expected_source_option_key: '',
        target_option_key: 'ready',
      },
      actor
    )
    expect(result).toMatchObject({
      outcome: 'set',
      cell: {
        value: { option_key: 'ready' },
        option_keys: ['ready'],
        token: { value_revision: '1' },
      },
    })
    expect(db.tables.board_membership_field_value?.[0]).toMatchObject({
      tenant_id: tenantId,
      board_id: boardId,
      board_membership_id: membershipId,
      field_definition_id: fieldId,
      option_id: red,
    })
  })

  it('writes the membership value table with the Board pinned on both keys', async () => {
    const { db, service } = harness({ fields: [boardField()] })
    const result = await service.writeCellValue(
      tenantId,
      write({ field: { scope: 'board_membership', field_id: fieldId }, value: { text: 'High' } }),
      actor
    )
    expect(db.tables.entity_field_value).toEqual([])
    expect(db.tables.board_membership_field_value?.[0]).toMatchObject({
      tenant_id: tenantId,
      board_id: boardId,
      board_membership_id: membershipId,
      field_board_id: boardId,
      field_scope: 'board_membership',
      value_text: 'High',
      value_revision: '1',
    })
    expect(result.cell?.token.value_revision).toBe('1')
  })

  it('refuses a Board-local field of another Board', async () => {
    const { service } = harness({
      fields: [field({ scope: 'board_membership', board_id: otherBoardId })],
    })
    const failure = await rejection(
      service.writeCellValue(
        tenantId,
        write({ field: { scope: 'board_membership', field_id: fieldId } }),
        actor
      )
    )
    expect(failure.message).toContain('field_board_mismatch')
  })
})

describe('BRD6 cell write: typed values reproduce the table CHECKs', () => {
  const legal: ReadonlyArray<[BoardEntityFieldType, BoardFieldValueInput, FakeRow]> = [
    ['text', { text: 'ACME' }, { value_text: 'ACME' }],
    ['rich_text', { text: '<p>x</p>' }, { value_text: '<p>x</p>' }],
    ['url', { text: 'https://example.invalid' }, { value_text: 'https://example.invalid' }],
    ['email', { text: 'a@example.invalid' }, { value_text: 'a@example.invalid' }],
    ['number', { number: 42.5 }, { value_number: 42.5 }],
    ['human_hours', { number: 3 }, { value_number: 3 }],
    ['checkbox', { boolean: true }, { value_boolean: true }],
    ['date', { date: '2026-09-25' }, { value_date: '2026-09-25' }],
    [
      'datetime',
      { datetime: '2026-09-25T10:00:00.000Z' },
      { value_datetime: '2026-09-25T10:00:00.000Z' },
    ],
    [
      'date_range',
      { date: '2026-09-25', date_end: '2026-09-30' },
      { value_date: '2026-09-25', value_date_end: '2026-09-30' },
    ],
    ['select', { option_key: 'open' }, { option_id: 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3' }],
    ['status', { option_key: 'open' }, { option_id: 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3' }],
  ]

  it.each(legal)(
    '%s: a legal write lands in exactly its column',
    async (fieldType, value, columns) => {
      const { db, service } = harness({
        fields: [field({ field_type: fieldType })],
        options: [option('open', 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3')],
      })
      const result = await service.writeCellValue(tenantId, write({ value }), actor)
      expect(result.outcome).toBe('set')
      const row = db.tables.entity_field_value?.[0] as FakeRow
      expect(row).toMatchObject({ field_type: fieldType, value_json: null, ...columns })
      const populated = [
        'value_text',
        'value_number',
        'value_boolean',
        'value_date',
        'value_datetime',
        'value_date_end',
        'option_id',
      ].filter((column) => row[column] !== null && row[column] !== undefined)
      expect(populated.sort()).toEqual(Object.keys(columns).sort())
    }
  )

  it.each([
    ['text given a number', 'text', { number: 1 }, 'value_column'],
    ['number given text', 'number', { text: '1' }, 'value_column'],
    ['checkbox given nothing', 'checkbox', {}, 'value_column_missing_for_field_type'],
    [
      'date_range ending before it starts',
      'date_range',
      { date: '2026-09-30', date_end: '2026-09-25' },
      'date_range_end_before_start',
    ],
    [
      'multi_select given no keys',
      'multi_select',
      { option_keys: [] },
      'multi_select_requires_option_mapping',
    ],
  ] as const)('refuses %s', async (_label, fieldType, value, code) => {
    const { db, service } = harness({ fields: [field({ field_type: fieldType })] })
    const failure = await rejection(
      service.writeCellValue(tenantId, write({ value: value as BoardFieldValueInput }), actor)
    )
    expect(failure).toMatchObject({ code: 'BOARD_VALUE_RULE_VIOLATION', statusCode: 400 })
    expect(failure.message).toContain(code)
    expect(valueWrites(db)).toEqual([])
  })

  it('refuses an option key that belongs to another field', async () => {
    const { db, service } = harness({
      fields: [field({ field_type: 'select' }), field({ id: secondFieldId, key: 'other' })],
      options: [option('open', 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3', secondFieldId)],
    })
    const failure = await rejection(
      service.writeCellValue(tenantId, write({ value: { option_key: 'open' } }), actor)
    )
    expect(failure.message).toContain('option_not_found_for_field')
    expect(valueWrites(db)).toEqual([])
  })
})
