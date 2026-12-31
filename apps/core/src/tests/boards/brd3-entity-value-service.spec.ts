import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/env', () => ({
  env: { SARA_BOARD_MEMBERSHIP_MODE: 'membership', SARA_BOARD_ENTITY_SCHEMA_MODE: 'schema' },
}))
import {
  BOARD_ENTITY_FIELD_STORAGE_V1,
  BOARD_ENTITY_FIELD_TYPES_V1,
  BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1,
  BOARD_FIELD_RELATION_TYPE_KEY,
  BOARD_FIELD_VALUE_INPUT_COLUMN_V1,
  BOARD_FIELD_VALUE_INPUT_KEYS_V1,
  type BoardEntityFieldType,
  type BoardFieldValueInput,
  boardFieldValueInputColumns,
  boardFieldValueInputUnmappedColumns,
} from '@sara/contracts'
import { EntityValueService, type RecordBoardMembershipPort } from '../../services/EntityValueService'
import { boardMembershipService } from '../../services/BoardMembershipService'
import { BRD3_TABLES, FakeDb, type FakeRow } from './brd3-entity-schema-fake-db'

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e'
const userId = '22222222-2222-4222-8222-222222222222'
const agentId = '33333333-3333-4333-8333-333333333333'
const entityTypeId = '55555555-5555-4555-8555-555555555555'
const otherEntityTypeId = '5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e'
const fieldId = '66666666-6666-4666-8666-666666666666'
const recordId = '77777777-7777-4777-8777-777777777777'
const objectRefId = '88888888-8888-4888-8888-888888888888'
const otherObjectRefId = '8e8e8e8e-8e8e-4e8e-8e8e-8e8e8e8e8e8e'
const targetRefId = '99999999-9999-4999-8999-999999999999'
const secondTargetRefId = '9e9e9e9e-9e9e-4e9e-8e9e-9e9e9e9e9e9e'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherBoardId = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'
const membershipId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const actor = { type: 'user', id: userId } as const
const agentActor = { type: 'agent', id: agentId } as const

// auditRecordMutation also syncs Board content filters. This suite asserts the value
// service over the fake executor, which implements no joins, and its subject is not the filter
// projection. Every other member stays the real service, so membership behaviour is unchanged.
const membershipPort = Object.assign(
  Object.create(boardMembershipService) as RecordBoardMembershipPort,
  { syncObjectContentFilters: async () => {} }
)

function entityType(overrides: FakeRow = {}): FakeRow {
  return {
    id: entityTypeId,
    tenant_id: tenantId,
    key: 'invoice',
    name_singular: 'Invoice',
    name_plural: 'Invoices',
    entity_kind: 'custom',
    backing_type: 'generic_record',
    backing_object_type: null,
    backing_table: null,
    title_field_id: null,
    schema_version: 1,
    status: 'active',
    archived_at: null,
    ...overrides,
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

function objectRef(overrides: FakeRow = {}): FakeRow {
  return {
    id: objectRefId,
    tenant_id: tenantId,
    object_type: 'custom_entity_record',
    object_id: recordId,
    entity_type_definition_id: entityTypeId,
    deleted_at: null,
    visibility_scope: 'tenant',
    owner_user_id: null,
    ...overrides,
  }
}

interface HarnessOptions {
  readonly fields?: FakeRow[]
  readonly options?: FakeRow[]
  readonly values?: FakeRow[]
  readonly refs?: FakeRow[]
  readonly types?: FakeRow[]
  readonly memberships?: FakeRow[]
  readonly relationships?: FakeRow[]
  readonly records?: FakeRow[]
  readonly tasks?: FakeRow[]
  readonly boards?: FakeRow[]
  readonly presentTables?: readonly string[]
  readonly mode?: 'legacy' | 'read_only' | 'schema'
  readonly serializeTransactions?: boolean
}

function harness(options: HarnessOptions = {}) {
  const db = new FakeDb({
    ...(options.serializeTransactions === undefined
      ? {}
      : { serializeTransactions: options.serializeTransactions }),
    presentTables: options.presentTables ?? BRD3_TABLES,
    rows: {
      entity_type_definition: options.types ?? [entityType()],
      entity_field_definition: options.fields ?? [field()],
      entity_field_option: options.options ?? [],
      entity_field_value: options.values ?? [],
      entity_field_value_option: [],
      board_membership_field_value: [],
      board_membership_field_value_option: [],
      custom_entity_record: options.records ?? [],
      task: options.tasks ?? [],
      object_ref: options.refs ?? [objectRef()],
      object_relationship: options.relationships ?? [],
      board_membership: options.memberships ?? [],
      task_board: options.boards ?? [
        {
          id: boardId,
          tenant_id: tenantId,
          primary_entity_type_id: entityTypeId,
          archived_at: null,
        },
      ],
    },
  })
  const service = new EntityValueService(
    db as never,
    options.mode ?? 'schema',
    Date.now,
    membershipPort,
    {
      logMutation: async () => {},
    }
  )
  return { db, service }
}

async function rejection(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise
    throw new Error('expected a rejection')
  } catch (error) {
    const failure = error as { code?: string; message?: string }
    if (failure.code === undefined) throw error
    return { code: failure.code, message: failure.message ?? '' }
  }
}

/**
 * A representative legal write for each of the eighteen frozen field types, derived from
 * `BOARD_ENTITY_FIELD_STORAGE_V1` rather than listed against it.
 *
 * Deriving matters: a list would be a second statement of the storage table and would keep passing
 * after the table changed. `relation`, `formula` and `rollup` produce no legal value write at all,
 * which is itself part of the contract and is asserted separately.
 */
const LEGAL_VALUE: Readonly<Record<BoardEntityFieldType, BoardFieldValueInput | null>> = {
  text: { text: 'ACME' },
  rich_text: { text: '<p>ACME</p>' },
  url: { text: 'https://example.test' },
  email: { text: 'a@example.test' },
  number: { number: 42 },
  human_hours: { number: 7.5 },
  checkbox: { boolean: true },
  date: { date: '2026-09-08' },
  datetime: { datetime: '2026-09-08T12:00:00.000Z' },
  date_range: { date: '2026-09-08', date_end: '2026-09-09' },
  select: { option_key: 'open' },
  status: { option_key: 'open' },
  multi_select: { option_keys: ['open'] },
  user: { text: 'user:fabian' },
  ai_employee: { text: 'agent:sara' },
  relation: null,
  formula: null,
  rollup: null,
}

describe('EntityValueService rollout mode', () => {
  const calls = (service: EntityValueService) =>
    [
      [
        'createRecord',
        () => service.createRecord(tenantId, { entity_type_id: entityTypeId, title: 'X' }, actor),
      ],
      [
        'updateRecord',
        () =>
          service.updateRecord(
            tenantId,
            { board_id: boardId, record_id: recordId, expected_record_version: '1', title: 'X' },
            actor
          ),
      ],
      [
        'archiveRecord',
        () =>
          service.archiveRecord(
            tenantId,
            { board_id: boardId, record_id: recordId, expected_record_version: '2' },
            actor
          ),
      ],
      [
        'setObjectValue',
        () =>
          service.setObjectValue(
            tenantId,
            { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
            actor
          ),
      ],
      [
        'setMembershipValue',
        () =>
          service.setMembershipValue(
            tenantId,
            {
              board_id: boardId,
              board_membership_id: membershipId,
              field_id: fieldId,
              value: { text: 'X' },
            },
            actor
          ),
      ],
      [
        'setRelation',
        () =>
          service.setRelation(
            tenantId,
            { source_object_ref_id: objectRefId, field_id: fieldId, target_object_ref_ids: [] },
            actor
          ),
      ],
    ] as const

  it.each(['legacy', 'read_only'] as const)('refuses every mutation under %s', async (mode) => {
    const { db, service } = harness({ mode })
    for (const [name, call] of calls(service)) {
      const failure = await rejection(call())
      expect(failure.code, name).toBe('FEATURE_DISABLED')
    }
    expect(db.writes).toEqual([])
    expect(db.transactionCount).toBe(0)
  })

  /**
   * The opposite pole. Without it, "the flag refuses everything" and "every one of these methods is
   * broken" are the same green — and the flag would be indistinguishable from a service that
   * cannot work at all.
   */
  it('admits the same calls under schema', async () => {
    const { service } = harness({
      mode: 'schema',
      records: [
        {
          id: recordId,
          tenant_id: tenantId,
          entity_type_id: entityTypeId,
          entity_kind: 'custom',
          title: 'Invoice',
          canonical_key: null,
          created_by_type: 'user',
          created_by_id: userId,
          updated_by: userId,
          archived_at: null,
        },
      ],
      fields: [
        field(),
        field({
          id: 'f0000000-0000-4000-8000-000000000001',
          field_type: 'relation',
          key: 'contact',
        }),
      ],
      memberships: [
        {
          id: membershipId,
          tenant_id: tenantId,
          board_id: boardId,
          object_ref_id: objectRefId,
          is_active: true,
        },
      ],
    })
    await expect(
      service.createRecord(tenantId, { entity_type_id: entityTypeId, title: 'X' }, actor)
    ).resolves.toMatchObject({ mode: 'schema' })
    await expect(
      service.updateRecord(
        tenantId,
        { board_id: boardId, record_id: recordId, expected_record_version: '1', title: 'Y' },
        actor
      )
    ).resolves.toMatchObject({ record: { title: 'Y' } })
    await expect(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
        actor
      )
    ).resolves.toMatchObject({ outcome: 'set' })
    await expect(
      service.archiveRecord(
        tenantId,
        { board_id: boardId, record_id: recordId, expected_record_version: '2' },
        actor
      )
    ).resolves.toMatchObject({
      record: { archived_at: expect.any(String) },
    })
  })

  it('reports the mode it is running under', () => {
    expect(harness({ mode: 'legacy' }).service.rolloutMode).toBe('legacy')
    expect(harness({ mode: 'read_only' }).service.allowsValueReads).toBe(true)
    expect(harness({ mode: 'read_only' }).service.allowsValueMutations).toBe(false)
    expect(harness({ mode: 'schema' }).service.allowsValueMutations).toBe(true)
    expect(harness({ mode: 'legacy' }).service.allowsValueReads).toBe(false)
  })
})

describe('EntityValueService storage census', () => {
  /**
   * Both poles, one per table: removing any single one of the eight tables makes every value write
   * refuse with `SCHEMA_STORAGE_ABSENT`, and the complete set admits the same write. A census that
   * only ever saw the complete set would be indistinguishable from no census.
   */
  it.each(BRD3_TABLES)('refuses a value write when %s is absent', async (absent) => {
    const { db, service } = harness({
      presentTables: BRD3_TABLES.filter((table) => table !== absent),
    })
    const failure = await rejection(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
        actor
      )
    )
    expect(failure.code).toBe('SCHEMA_STORAGE_ABSENT')
    expect(db.writes).toEqual([])
    expect(db.rolledBack).toBe(1)
  })

  it('admits the write when all eight are present', async () => {
    const { service } = harness()
    await expect(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
        actor
      )
    ).resolves.toMatchObject({ outcome: 'set', storage_present: true })
  })
})

describe('EntityValueService writes exactly the columns the frozen storage table allows', () => {
  const storableTypes = BOARD_ENTITY_FIELD_TYPES_V1.filter((type) => LEGAL_VALUE[type] !== null)
  const optionsFor = (fieldType: BoardEntityFieldType): FakeRow[] =>
    fieldType === 'select' || fieldType === 'status' || fieldType === 'multi_select'
      ? [
          {
            id: 'op000000-0000-4000-8000-000000000001',
            tenant_id: tenantId,
            field_definition_id: fieldId,
            key: 'open',
            label: 'Open',
            archived_at: null,
          },
        ]
      : []

  it.each(storableTypes)('writes %s into exactly its own typed columns', async (fieldType) => {
    const { db, service } = harness({
      fields: [field({ field_type: fieldType })],
      options: optionsFor(fieldType),
    })
    const result = await service.setObjectValue(
      tenantId,
      { object_ref_id: objectRefId, field_id: fieldId, value: LEGAL_VALUE[fieldType] },
      actor
    )
    expect(result.outcome).toBe('set')

    const row = db.tables.entity_field_value[0] as FakeRow
    expect(row).toBeDefined()
    // Every value column is present on the row, always: the storage contract's per-type check is
    // "exactly these are non-null and every other one is null", which only means something if the
    // writer sets all of them.
    for (const column of BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1) {
      expect(Object.hasOwn(row, column), `${fieldType}.${column}`).toBe(true)
    }
    const nonNull = BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1.filter((column) => row[column] !== null)
    const expected =
      fieldType === 'select' || fieldType === 'status'
        ? ['option_id']
        : [...BOARD_ENTITY_FIELD_STORAGE_V1[fieldType].columns]
    expect(nonNull, fieldType).toEqual(expected)
    expect(row.field_type).toBe(fieldType)
    expect(row.field_scope).toBe('object')
    expect(row.field_is_system).toBe(false)
  })

  it('never populates value_json, the column no field type maps to', async () => {
    for (const fieldType of storableTypes) {
      const { db, service } = harness({
        fields: [field({ field_type: fieldType })],
        options: optionsFor(fieldType),
      })
      await service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: LEGAL_VALUE[fieldType] },
        actor
      )
      expect((db.tables.entity_field_value[0] as FakeRow).value_json, fieldType).toBeNull()
    }
    // …and it is unaddressable from the wire in the first place, which is the reason it stays null.
    expect(boardFieldValueInputUnmappedColumns()).toEqual(['value_json'])
  })

  /**
   * The opposite pole for the mapping: for every storable type, a write that populates a column the
   * type does not own is refused, and a write that omits one the type requires is refused.
   */
  it.each(storableTypes)('refuses a %s write into a column it does not own', async (fieldType) => {
    const forbidden = BOARD_FIELD_VALUE_INPUT_KEYS_V1.find((key) => {
      const column = BOARD_FIELD_VALUE_INPUT_COLUMN_V1[key]
      return (
        column !== null &&
        !BOARD_ENTITY_FIELD_STORAGE_V1[fieldType].columns.includes(column) &&
        column !== 'option_id'
      )
    })
    expect(forbidden, `${fieldType} has a column it does not own`).toBeDefined()
    const sample: Record<string, unknown> = {
      text: 'x',
      number: 1,
      boolean: true,
      date: '2026-09-08',
      datetime: '2026-09-08T00:00:00.000Z',
      date_end: '2026-09-09',
    }
    const { db, service } = harness({
      fields: [field({ field_type: fieldType })],
      options: optionsFor(fieldType),
    })
    const failure = await rejection(
      service.setObjectValue(
        tenantId,
        {
          object_ref_id: objectRefId,
          field_id: fieldId,
          value: {
            ...(LEGAL_VALUE[fieldType] as BoardFieldValueInput),
            [forbidden as string]: sample[forbidden as string],
          } as BoardFieldValueInput,
        },
        actor
      )
    )
    expect(failure.code).toBe('BOARD_VALUE_RULE_VIOLATION')
    expect(db.tables.entity_field_value).toEqual([])
  })

  it('refuses a write that omits a column the type requires', async () => {
    const { service } = harness({ fields: [field({ field_type: 'date_range' })] })
    const failure = await rejection(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { date: '2026-09-08' } },
        actor
      )
    )
    expect(failure.message).toContain('value_column_missing_for_field_type')
  })

  it('refuses a date range that ends before it starts and accepts one that does not', async () => {
    const { service } = harness({ fields: [field({ field_type: 'date_range' })] })
    const failure = await rejection(
      service.setObjectValue(
        tenantId,
        {
          object_ref_id: objectRefId,
          field_id: fieldId,
          value: { date: '2026-09-09', date_end: '2026-09-08' },
        },
        actor
      )
    )
    expect(failure.message).toContain('date_range_end_before_start')

    const ok = harness({ fields: [field({ field_type: 'date_range' })] })
    await expect(
      ok.service.setObjectValue(
        tenantId,
        {
          object_ref_id: objectRefId,
          field_id: fieldId,
          value: { date: '2026-09-08', date_end: '2026-09-08' },
        },
        actor
      )
    ).resolves.toMatchObject({ outcome: 'set' })
  })

  it('mirrors every value column in the patch the service builds', async () => {
    // The service builds its column patch from `BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1` and casts it
    // to a hand-written interface once. This is the assertion that the cast is honest.
    const { db, service } = harness()
    await service.setObjectValue(
      tenantId,
      { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'ACME' } },
      actor
    )
    const row = db.tables.entity_field_value[0] as FakeRow
    const valueColumns = Object.keys(row).filter((key) =>
      (BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1 as readonly string[]).includes(key)
    )
    expect(valueColumns.sort()).toEqual([...BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1].sort())
    expect(boardFieldValueInputColumns({ text: 'ACME' })).toEqual(['value_text'])
  })
})

describe('EntityValueService refuses the field types that store no value row', () => {
  it.each(['relation', 'formula', 'rollup'] as const)(
    'refuses a value write on %s',
    async (fieldType) => {
      const { db, service } = harness({ fields: [field({ field_type: fieldType })] })
      const failure = await rejection(
        service.setObjectValue(
          tenantId,
          { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
          actor
        )
      )
      expect(failure.code).toBe('BOARD_VALUE_RULE_VIOLATION')
      expect(db.tables.entity_field_value).toEqual([])
      expect(db.tables.object_relationship).toEqual([])
    }
  )

  it('refuses a value write on an adapter-projected native field', async () => {
    const { service } = harness({
      fields: [field({ is_system: true, native_column: 'title', key: 'title' })],
    })
    const failure = await rejection(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
        actor
      )
    )
    expect(failure.message).toContain('system_field_rejects_value_row')
  })

  it('accepts the identical write on the identical non-system field', async () => {
    const { service } = harness({ fields: [field()] })
    await expect(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
        actor
      )
    ).resolves.toMatchObject({ outcome: 'set' })
  })

  it('refuses a value on a retired field', async () => {
    const { service } = harness({ fields: [field({ retired_in_schema_version: 4 })] })
    const failure = await rejection(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
        actor
      )
    )
    expect(failure.code).toBe('CONFLICT')
  })

  it('omits labels for retired but unarchived fields in custom record history', async () => {
    const occurredAt = new Date('2026-09-28T18:00:00.000Z')
    const activityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const { db, service } = harness({
      fields: [field({ retired_in_schema_version: 2, archived_at: null })],
      records: [
        {
          id: recordId,
          tenant_id: tenantId,
          entity_type_id: entityTypeId,
          title: 'History record',
          archived_at: null,
        },
      ],
      memberships: [
        {
          id: membershipId,
          tenant_id: tenantId,
          board_id: boardId,
          object_ref_id: objectRefId,
          is_active: true,
          resolved_effect: 'include',
        },
      ],
    })
    db.tables.audit_activity = [
      {
        id: activityId,
        tenant_id: tenantId,
        entity_type: 'custom_entity_record',
        entity_id: recordId,
        created_at: occurredAt,
        actor_type: 'user',
        source: 'entity_value_service.custom_record.user',
        parent_entity_type: null,
        parent_entity_id: null,
        status: 'success',
      },
    ]
    db.tables.audit_revisions = [
      {
        activity_id: activityId,
        tenant_id: tenantId,
        table_name: 'entity_field_value',
        before: null,
        after: { kind: 'field_set', field_id: fieldId },
        created_at: occurredAt,
      },
    ]

    const result = await service.readBoardRecord({
      tenantId,
      boardId,
      recordId,
      includeHistory: true,
    })

    expect(result.history?.entries[0]).toMatchObject({ kind: 'field_set', field_label: null })
    expect(
      db.reads.find(
        (read) =>
          read.table === 'entity_field_definition' &&
          read.wheres.some(([column, operator]) => column === 'id' && operator === 'in')
      )?.wheres
    ).toContainEqual(['retired_in_schema_version', 'is', null])
  })
})

describe('EntityValueService option sets', () => {
  const optionRow = (key: string, id: string, archived: Date | null = null): FakeRow => ({
    id,
    tenant_id: tenantId,
    field_definition_id: fieldId,
    key,
    label: key,
    archived_at: archived,
  })

  it('resolves a single-select option by its stable key', async () => {
    const { db, service } = harness({
      fields: [field({ field_type: 'select' })],
      options: [optionRow('open', 'op000000-0000-4000-8000-000000000001')],
    })
    await service.setObjectValue(
      tenantId,
      { object_ref_id: objectRefId, field_id: fieldId, value: { option_key: 'open' } },
      actor
    )
    expect((db.tables.entity_field_value[0] as FakeRow).option_id).toBe(
      'op000000-0000-4000-8000-000000000001'
    )
  })

  it('refuses an option key that is not on this field, and one that is archived', async () => {
    const { service } = harness({
      fields: [field({ field_type: 'select' })],
      options: [optionRow('open', 'op000000-0000-4000-8000-000000000001', new Date())],
    })
    expect(
      (
        await rejection(
          service.setObjectValue(
            tenantId,
            { object_ref_id: objectRefId, field_id: fieldId, value: { option_key: 'open' } },
            actor
          )
        )
      ).message
    ).toContain('option_not_found_for_field')

    const missing = harness({ fields: [field({ field_type: 'select' })], options: [] })
    expect(
      (
        await rejection(
          missing.service.setObjectValue(
            tenantId,
            { object_ref_id: objectRefId, field_id: fieldId, value: { option_key: 'closed' } },
            actor
          )
        )
      ).message
    ).toContain('option_not_found_for_field')
  })

  it('writes and replaces the multi-select child mapping', async () => {
    const { db, service } = harness({
      fields: [field({ field_type: 'multi_select' })],
      options: [
        optionRow('open', 'op000000-0000-4000-8000-000000000001'),
        optionRow('closed', 'op000000-0000-4000-8000-000000000002'),
      ],
    })
    await service.setObjectValue(
      tenantId,
      { object_ref_id: objectRefId, field_id: fieldId, value: { option_keys: ['open', 'closed'] } },
      actor
    )
    expect(db.tables.entity_field_value_option).toHaveLength(2)
    expect(db.tables.entity_field_value_option.map((row) => row.sort_order)).toEqual([0, 1])
    expect(
      db.tables.entity_field_value_option.every((row) => row.field_type === 'multi_select')
    ).toBe(true)
    // The value row itself carries no typed column for a multi-select.
    const row = db.tables.entity_field_value[0] as FakeRow
    expect(BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1.filter((column) => row[column] !== null)).toEqual([])

    await service.setObjectValue(
      tenantId,
      { object_ref_id: objectRefId, field_id: fieldId, value: { option_keys: ['closed'] } },
      actor
    )
    expect(db.tables.entity_field_value_option).toHaveLength(1)
    expect(db.tables.entity_field_value_option[0]?.option_id).toBe(
      'op000000-0000-4000-8000-000000000002'
    )
  })

  it('refuses a multi-select write with no options', async () => {
    const { service } = harness({ fields: [field({ field_type: 'multi_select' })] })
    expect(
      (
        await rejection(
          service.setObjectValue(
            tenantId,
            { object_ref_id: objectRefId, field_id: fieldId, value: { option_keys: [] } },
            actor
          )
        )
      ).message
    ).toContain('multi_select_requires_option_mapping')
  })

  /**
   * Transactionality, proved by damage: one good option key and one unknown one leaves no value row
   * and no mapping row at all. Without this, "every write is one transaction" would be an assertion
   * about the code's shape rather than its behaviour.
   */
  it('leaves nothing behind when one option of a set does not resolve', async () => {
    const { db, service } = harness({
      fields: [field({ field_type: 'multi_select' })],
      options: [optionRow('open', 'op000000-0000-4000-8000-000000000001')],
    })
    await rejection(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { option_keys: ['open', 'gone'] } },
        actor
      )
    )
    expect(db.tables.entity_field_value).toEqual([])
    expect(db.tables.entity_field_value_option).toEqual([])
    expect(db.rolledBack).toBe(1)
  })
})

describe('EntityValueService required and unique', () => {
  it('refuses to clear a required field and allows clearing one that is not', async () => {
    const seededValue = {
      id: 'v0000000-0000-4000-8000-000000000001',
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
    }
    const required = harness({ fields: [field({ is_required: true })], values: [seededValue] })
    expect(
      (
        await rejection(
          required.service.setObjectValue(
            tenantId,
            { object_ref_id: objectRefId, field_id: fieldId, value: null },
            actor
          )
        )
      ).message
    ).toContain('required_field_cannot_be_cleared')
    expect(required.db.tables.entity_field_value).toHaveLength(1)

    const optional = harness({ fields: [field()], values: [seededValue] })
    await expect(
      optional.service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: null },
        actor
      )
    ).resolves.toMatchObject({ outcome: 'cleared', value_id: null })
    expect(optional.db.tables.entity_field_value).toEqual([])
  })

  it('reports a clear of a field that held nothing as unchanged', async () => {
    const { db, service } = harness()
    await expect(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: null },
        actor
      )
    ).resolves.toMatchObject({ outcome: 'unchanged' })
    expect(db.tables.entity_field_value).toEqual([])
  })

  const uniqueSeed = (text: string, refId: string): FakeRow => ({
    id: `v0000000-0000-4000-8000-00000000000${refId === objectRefId ? '1' : '2'}`,
    tenant_id: tenantId,
    object_ref_id: refId,
    field_definition_id: fieldId,
    field_type: 'text',
    field_scope: 'object',
    field_is_system: false,
    value_text: text,
    value_number: null,
    value_boolean: null,
    value_date: null,
    value_datetime: null,
    value_date_end: null,
    value_json: null,
    option_id: null,
  })

  it('refuses a duplicate on a unique field, comparing btrim(lower(...))', async () => {
    const { service } = harness({
      fields: [field({ is_unique: true })],
      values: [uniqueSeed('acme', otherObjectRefId)],
      refs: [objectRef(), objectRef({ id: otherObjectRefId, object_id: 'other' })],
    })
    const failure = await rejection(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { text: '  ACME ' } },
        actor
      )
    )
    expect(failure.code).toBe('BOARD_VALUE_RULE_VIOLATION')
    expect(failure.message).toContain('unique_value_already_used')
  })

  /**
   * Three opposite poles for the same guard: the identical value on a field that is not unique, the
   * identical value written by the object that already holds it, and a different value.
   */
  it('admits the same value when the field is not unique', async () => {
    const { service } = harness({
      fields: [field({ is_unique: false })],
      values: [uniqueSeed('acme', otherObjectRefId)],
      refs: [objectRef(), objectRef({ id: otherObjectRefId, object_id: 'other' })],
    })
    await expect(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'ACME' } },
        actor
      )
    ).resolves.toMatchObject({ outcome: 'set' })
  })

  it('admits an object rewriting the value it already holds', async () => {
    const { service } = harness({
      fields: [field({ is_unique: true })],
      values: [uniqueSeed('acme', objectRefId)],
    })
    await expect(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'ACME' } },
        actor
      )
    ).resolves.toMatchObject({ outcome: 'set' })
  })

  it('compares numbers exactly rather than by normalised text', async () => {
    const numberSeed = {
      ...uniqueSeed('', otherObjectRefId),
      field_type: 'number',
      value_text: null,
      value_number: '42',
    }
    const { service } = harness({
      fields: [field({ field_type: 'number', is_unique: true })],
      values: [numberSeed],
      refs: [objectRef(), objectRef({ id: otherObjectRefId, object_id: 'other' })],
    })
    expect(
      (
        await rejection(
          service.setObjectValue(
            tenantId,
            { object_ref_id: objectRefId, field_id: fieldId, value: { number: 42 } },
            actor
          )
        )
      ).message
    ).toContain('unique_value_already_used')

    const different = harness({
      fields: [field({ field_type: 'number', is_unique: true })],
      values: [numberSeed],
      refs: [objectRef(), objectRef({ id: otherObjectRefId, object_id: 'other' })],
    })
    await expect(
      different.service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { number: 43 } },
        actor
      )
    ).resolves.toMatchObject({ outcome: 'set' })
  })
})

describe('EntityValueService Board-scoped custom record value reads', () => {
  const liveRecord = { id: recordId, tenant_id: tenantId, entity_type_id: entityTypeId,
    entity_kind: 'custom', title: 'TEST invoice', archived_at: null }
  const liveBoard = { id: boardId, tenant_id: tenantId, primary_entity_type_id: entityTypeId,
    archived_at: null }
  const included = { id: membershipId, tenant_id: tenantId, board_id: boardId,
    object_ref_id: objectRefId, is_active: true, resolved_effect: 'include' }
  const storedValue = { id: 'e1000000-0000-4000-8000-000000000001', tenant_id: tenantId,
    object_ref_id: objectRefId, field_definition_id: fieldId, field_type: 'text',
    value_text: 'TEST readable value', value_number: null, value_boolean: null,
    value_date: null, value_datetime: null, value_date_end: null, value_json: null,
    option_id: null, updated_at: new Date('2026-11-09T18:00:00Z') }
  const request = { tenantId, objectRefId, boardId, principalId: userId }
  function scopedHarness(overrides: HarnessOptions = {}) {
    return harness({ records: [liveRecord], boards: [liveBoard], memberships: [included],
      values: [storedValue], ...overrides })
  }

  it('reads the existing object values of an included custom record on its primary-type Board', async () => {
    const { service, db } = scopedHarness()
    const result = await service.readObjectValues(request)
    expect(result).toMatchObject({ board_id: boardId, board_membership_id: membershipId,
      storage_present: true, disclosure: { subject_present: true, entity_type_key: 'invoice',
        unavailable_reason: null }, values: [{ field_key: 'account_name',
        value: { text: 'TEST readable value' } }] })
    expect(db.writes).toEqual([])
  })

  it('reads private custom values only for the authenticated owner', async () => {
    const { service } = scopedHarness({ refs: [objectRef({ visibility_scope: 'private',
      owner_user_id: userId })] })
    await expect(service.readObjectValues(request)).resolves.toMatchObject({
      board_membership_id: membershipId, disclosure: { subject_present: true },
      values: [{ value: { text: 'TEST readable value' } }],
    })
  })

  it('requires an authenticated principal before a Board-scoped value read', async () => {
    const { service, db } = scopedHarness()
    await expect(service.readObjectValues({ tenantId, objectRefId, boardId }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED', statusCode: 401 })
    expect(db.transactionCount).toBe(0)
  })

  it.each<[string, HarnessOptions]>([
    ['record absent', { records: [] }],
    ['record archived', { records: [{ ...liveRecord, archived_at: new Date() }] }],
    ['record in another tenant', { records: [{ ...liveRecord, tenant_id: otherTenantId }] }],
    ['record of another type', { records: [{ ...liveRecord, entity_type_id: otherEntityTypeId }] }],
    ['record not custom', { records: [{ ...liveRecord, entity_kind: 'system' }] }],
    ['private reference owned by another principal', { refs: [objectRef({
      visibility_scope: 'private', owner_user_id: agentId })] }],
    ['private reference without an owner', { refs: [objectRef({
      visibility_scope: 'private', owner_user_id: null })] }],
    ['unknown visibility even with a matching owner', { refs: [objectRef({
      visibility_scope: 'unknown', owner_user_id: userId })] }],
    ['missing visibility metadata', { refs: [objectRef({ visibility_scope: undefined })] }],
    ['reference type missing', { refs: [objectRef({ entity_type_definition_id: null })] }],
    ['reference in another tenant', { refs: [objectRef({ tenant_id: otherTenantId })] }],
    ['reference archived', { refs: [objectRef({ deleted_at: new Date() })] }],
    ['Board type differs', { boards: [{ ...liveBoard, primary_entity_type_id: otherEntityTypeId }] }],
    ['Board type missing', { boards: [{ ...liveBoard, primary_entity_type_id: null }] }],
    ['Board absent', { boards: [] }],
    ['Board archived', { boards: [{ ...liveBoard, archived_at: new Date() }] }],
    ['Board in another tenant', { boards: [{ ...liveBoard, tenant_id: otherTenantId }] }],
    ['membership absent', { memberships: [] }],
    ['membership inactive', { memberships: [{ ...included, is_active: false }] }],
    ['membership excluded', { memberships: [{ ...included, resolved_effect: 'exclude' }] }],
    ['membership on another Board', { memberships: [{ ...included, board_id: otherBoardId }] }],
    ['membership in another tenant', { memberships: [{ ...included, tenant_id: otherTenantId }] }],
    ['membership for another object', { memberships: [{ ...included, object_ref_id: otherObjectRefId }] }],
    ['unsupported native reference', { refs: [objectRef({ object_type: 'company' })] }],
    ['unknown reference type', { refs: [objectRef({ object_type: 'unknown' })] }],
  ])('does not expose custom values when %s', async (_reason, overrides) => {
    const { service } = scopedHarness(overrides)
    const result = await service.readObjectValues(request)
    expect(result).toMatchObject({ board_membership_id: null, values: [],
      disclosure: { subject_present: false, unavailable_reason: 'subject_not_found' } })
  })

  it('keeps the included native Task value read working', async () => {
    const { service } = scopedHarness({ records: [], tasks: [{ id: recordId,
      tenant_id: tenantId, deleted_at: null }], refs: [objectRef({ object_type: 'task' })],
      types: [entityType({ key: 'task', entity_kind: 'system', backing_type: 'native_table',
        backing_object_type: 'task', backing_table: 'task' })] })
    await expect(service.readObjectValues(request)).resolves.toMatchObject({
      board_membership_id: membershipId, disclosure: { subject_present: true, entity_type_key: 'task' },
      values: [{ value: { text: 'TEST readable value' } }],
    })
  })
})

describe('EntityValueService scope, Board and entity-type boundaries', () => {
  const membership = {
    id: membershipId,
    tenant_id: tenantId,
    board_id: boardId,
    object_ref_id: objectRefId,
  }

  it('refuses a Board-local field through the object-scoped intent, and the reverse', async () => {
    const boardLocal = harness({
      fields: [field({ scope: 'board_membership', board_id: boardId })],
    })
    expect(
      (
        await rejection(
          boardLocal.service.setObjectValue(
            tenantId,
            { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
            actor
          )
        )
      ).message
    ).toContain('field_scope_mismatch')

    const objectScoped = harness({ fields: [field()], memberships: [membership] })
    expect(
      (
        await rejection(
          objectScoped.service.setMembershipValue(
            tenantId,
            {
              board_id: boardId,
              board_membership_id: membershipId,
              field_id: fieldId,
              value: { text: 'X' },
            },
            actor
          )
        )
      ).message
    ).toContain('field_scope_mismatch')
  })

  it('writes a Board-local value with field_board_id pinned to the Board', async () => {
    const { db, service } = harness({
      fields: [field({ scope: 'board_membership', board_id: boardId })],
      memberships: [membership],
    })
    await expect(
      service.setMembershipValue(
        tenantId,
        {
          board_id: boardId,
          board_membership_id: membershipId,
          field_id: fieldId,
          value: { text: 'X' },
        },
        actor
      )
    ).resolves.toMatchObject({ scope: 'board_membership', outcome: 'set' })
    const row = db.tables.board_membership_field_value[0] as FakeRow
    expect(row.board_id).toBe(boardId)
    expect(row.field_board_id).toBe(boardId)
    expect(row.field_scope).toBe('board_membership')
  })

  it('refuses a field defined on another Board', async () => {
    const { db, service } = harness({
      fields: [field({ scope: 'board_membership', board_id: otherBoardId })],
      memberships: [membership],
    })
    expect(
      (
        await rejection(
          service.setMembershipValue(
            tenantId,
            {
              board_id: boardId,
              board_membership_id: membershipId,
              field_id: fieldId,
              value: { text: 'X' },
            },
            actor
          )
        )
      ).message
    ).toContain('field_board_mismatch')
    expect(db.tables.board_membership_field_value).toEqual([])
  })

  it('refuses a membership that belongs to another Board', async () => {
    const { service } = harness({
      fields: [field({ scope: 'board_membership', board_id: boardId })],
      memberships: [{ ...membership, board_id: otherBoardId }],
    })
    expect(
      (
        await rejection(
          service.setMembershipValue(
            tenantId,
            {
              board_id: boardId,
              board_membership_id: membershipId,
              field_id: fieldId,
              value: { text: 'X' },
            },
            actor
          )
        )
      ).code
    ).toBe('NOT_FOUND')
  })

  it('refuses a field belonging to another entity type than the object resolves to', async () => {
    const { db, service } = harness({
      fields: [field({ entity_type_id: otherEntityTypeId })],
      types: [entityType(), entityType({ id: otherEntityTypeId, key: 'contact' })],
    })
    expect(
      (
        await rejection(
          service.setObjectValue(
            tenantId,
            { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
            actor
          )
        )
      ).message
    ).toContain('field_entity_type_mismatch')
    expect(db.tables.entity_field_value).toEqual([])
  })

  it('resolves a native object through its adapter backing_object_type', async () => {
    const { service } = harness({
      types: [
        entityType({
          entity_kind: 'system',
          backing_type: 'native_table',
          backing_object_type: 'task',
          backing_table: 'task',
          key: 'task',
        }),
      ],
      refs: [objectRef({ object_type: 'task', entity_type_definition_id: null })],
    })
    await expect(
      service.setObjectValue(
        tenantId,
        { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
        actor
      )
    ).resolves.toMatchObject({ outcome: 'set' })
  })

  it('fails closed when the reference resolves to no entity type at all', async () => {
    const { service } = harness({
      types: [],
      refs: [objectRef({ object_type: 'task', entity_type_definition_id: null })],
    })
    expect(
      (
        await rejection(
          service.setObjectValue(
            tenantId,
            { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
            actor
          )
        )
      ).message
    ).toContain('field_entity_type_mismatch')
  })

  it('refuses an object reference from another tenant and one that is deleted', async () => {
    const foreign = harness({ refs: [objectRef({ tenant_id: otherTenantId })] })
    expect(
      (
        await rejection(
          foreign.service.setObjectValue(
            tenantId,
            { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
            actor
          )
        )
      ).code
    ).toBe('BOARD_VALUE_RULE_VIOLATION')

    const deleted = harness({ refs: [objectRef({ deleted_at: new Date() })] })
    expect(
      (
        await rejection(
          deleted.service.setObjectValue(
            tenantId,
            { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'X' } },
            actor
          )
        )
      ).code
    ).toBe('CONFLICT')
  })
})

describe('EntityValueService custom relation target labels', () => {
  const targetRecordId = 'c1000000-0000-4000-8000-000000000001'
  const source = { id: recordId, tenant_id: tenantId, entity_type_id: entityTypeId,
    entity_kind: 'custom', title: 'TEST source', archived_at: null }
  const targetRecord = { ...source, id: targetRecordId, entity_type_id: otherEntityTypeId,
    title: 'TEST linked custom record' }
  const targetType = entityType({ id: otherEntityTypeId, key: 'test_destination' })
  const targetRef = objectRef({ id: targetRefId, object_id: targetRecordId,
    entity_type_definition_id: otherEntityTypeId })
  const relation = field({ field_type: 'relation',
    config_json: { target_entity_type_keys: ['test_destination'] } })
  const edge = { id: 'e1000000-0000-4000-8000-000000000002', tenant_id: tenantId,
    source_object_ref_id: objectRefId, target_object_ref_id: targetRefId,
    entity_field_definition_id: fieldId, relationship_type: BOARD_FIELD_RELATION_TYPE_KEY,
    is_active: true, valid_to: null }
  function linkedHarness(overrides: HarnessOptions = {}) {
    return harness({ fields: [relation], records: [source, targetRecord],
      refs: [objectRef(), targetRef], types: [entityType(), targetType],
      relationships: [edge], ...overrides })
  }
  async function targets(service: EntityValueService, principalId: string | undefined = userId) {
    const detail = await service.readObjectRecord({ tenantId, recordId,
      requesterKind: 'agent', ...(principalId === undefined ? {} : { principalId }) })
    return detail.relation_targets?.flatMap(group => group.targets)
  }

  it('returns the live custom title and actual type key through the canonical record reader', async () => {
    const { service, db } = linkedHarness()
    expect(await targets(service)).toEqual([{ object_ref_id: targetRefId,
      object_type: 'custom_entity_record', object_id: targetRecordId,
      entity_type_key: 'test_destination', label: 'TEST linked custom record' }])
    expect(db.writes).toEqual([])
  })

  it('reads a link to another record of the same custom type', async () => {
    const { service } = linkedHarness({
      records: [source, { ...targetRecord, entity_type_id: entityTypeId }],
      refs: [objectRef(), { ...targetRef, entity_type_definition_id: entityTypeId }],
      types: [entityType()],
      fields: [{ ...relation, config_json: { target_entity_type_keys: ['invoice'] } }],
    })
    expect(await targets(service)).toEqual([{ object_ref_id: targetRefId,
      object_type: 'custom_entity_record', object_id: targetRecordId,
      entity_type_key: 'invoice', label: 'TEST linked custom record' }])
  })

  it('returns a private custom title only for the authenticated target owner', async () => {
    const { service } = linkedHarness({ refs: [objectRef(), { ...targetRef,
      visibility_scope: 'private', owner_user_id: userId }] })
    expect((await targets(service))?.map(target => target.label)).toEqual(['TEST linked custom record'])
    expect(await targets(service, agentId)).toEqual([])
  })

  it.each<[string, HarnessOptions]>([
    ['record archived', { records: [source, { ...targetRecord, archived_at: new Date() }] }],
    ['record missing', { records: [source] }],
    ['record in another tenant', { records: [source, { ...targetRecord, tenant_id: otherTenantId }] }],
    ['record type differs from reference', { records: [source, { ...targetRecord, entity_type_id: entityTypeId }] }],
    ['reference archived', { refs: [objectRef(), { ...targetRef, deleted_at: new Date() }] }],
    ['reference in another tenant', { refs: [objectRef(), { ...targetRef, tenant_id: otherTenantId }] }],
    ['reference type missing', { refs: [objectRef(), { ...targetRef, entity_type_definition_id: null }] }],
    ['type archived', { types: [entityType(), { ...targetType, status: 'archived', archived_at: new Date() }] }],
    ['type in another tenant', { types: [entityType(), { ...targetType, tenant_id: otherTenantId }] }],
    ['type is not a generic custom type', { types: [entityType(), { ...targetType,
      entity_kind: 'system', backing_type: 'native_table', backing_object_type: 'task' }] }],
    ['type not allowed by the field', { fields: [{ ...relation,
      config_json: { target_entity_type_keys: ['some_other_type'] } }] }],
    ['private target without an owner', { refs: [objectRef(), { ...targetRef,
      visibility_scope: 'private', owner_user_id: null }] }],
    ['unknown visibility even with matching owner', { refs: [objectRef(), { ...targetRef,
      visibility_scope: 'unknown', owner_user_id: userId }] }],
    ['expired relation edge', { relationships: [{ ...edge, valid_to: new Date() }] }],
  ])('does not disclose a linked custom target when %s', async (_reason, overrides) => {
    const { service } = linkedHarness(overrides)
    expect(await targets(service)).toEqual([])
  })

  it('retains a resolved name while reporting another omitted target in the same field', async () => {
    const { service } = linkedHarness({ relationships: [edge, { ...edge,
      id: 'e1000000-0000-4000-8000-000000000003',
      target_object_ref_id: 'c1000000-0000-4000-8000-000000000099' }] })
    const detail = await service.readObjectRecord({ tenantId, recordId, requesterKind: 'agent', principalId: userId })
    expect(detail.relation_targets).toMatchObject([{ field_id: fieldId,
      unresolved_target_count: 1, targets: [{ label: 'TEST linked custom record' }] }])
    expect(detail.relation_targets?.[0].targets).toHaveLength(1)
    expect(JSON.stringify(detail.relation_targets)).not.toContain('c1000000-0000-4000-8000-000000000099')
  })
  it.each(['missing record', 'private other owner', 'disallowed type', 'expired edge', 'no edge'])
  ('reports coverage without disclosing unavailable target identity: %s', async scenario => {
    const overrides: HarnessOptions = scenario === 'missing record' ? { records: [source] }
      : scenario === 'private other owner' ? { refs: [objectRef(), { ...targetRef,
        visibility_scope: 'private', owner_user_id: agentId }] }
      : scenario === 'disallowed type' ? { fields: [{ ...relation,
        config_json: { target_entity_type_keys: ['another_type'] } }] }
      : { relationships: scenario === 'no edge' ? [] : [{ ...edge, valid_to: new Date() }] }
    const { service } = linkedHarness(overrides)
    const detail = await service.readObjectRecord({ tenantId, recordId, requesterKind: 'agent', principalId: userId })
    expect(detail.relation_targets).toEqual([{ field_id: fieldId, targets: [],
      unresolved_target_count: ['expired edge', 'no edge'].includes(scenario) ? 0 : 1 }])
  })
  it('allows tenant custom targets without a principal but never guesses a private owner', async () => {
    const tenantVisible = linkedHarness()
    const tenantDetail = await tenantVisible.service.readObjectRecord({ tenantId, recordId, requesterKind: 'agent' })
    expect(tenantDetail.relation_targets?.flatMap(group => group.targets).map(target => target.label))
      .toEqual(['TEST linked custom record'])
    const privateTarget = linkedHarness({ refs: [objectRef(), { ...targetRef,
      visibility_scope: 'private', owner_user_id: userId }] })
    const privateDetail = await privateTarget.service.readObjectRecord({ tenantId, recordId, requesterKind: 'agent' })
    expect(privateDetail.relation_targets?.flatMap(group => group.targets)).toEqual([])
  })
})

describe('EntityValueService relation values live in the singular object_relationship graph', () => {
  const relationField = (overrides: FakeRow = {}) =>
    field({ field_type: 'relation', key: 'primary_contact', name: 'Primary contact', ...overrides })
  const target = (id: string) =>
    objectRef({ id, object_id: id, entity_type_definition_id: otherEntityTypeId })
  const bothTypes = [entityType(), entityType({ id: otherEntityTypeId, key: 'contact' })]

  it('writes an edge carrying the platform relation type and the field id, and no value row', async () => {
    const { db, service } = harness({
      fields: [relationField()],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId)],
    })
    const result = await service.setRelation(
      tenantId,
      {
        source_object_ref_id: objectRefId,
        field_id: fieldId,
        target_object_ref_ids: [targetRefId],
      },
      actor
    )
    expect(result).toMatchObject({ added: 1, retained: 0, removed: 0, cardinality: 'multi' })
    const edge = db.tables.object_relationship[0] as FakeRow
    expect(edge.relationship_type).toBe(BOARD_FIELD_RELATION_TYPE_KEY)
    expect(edge.entity_field_definition_id).toBe(fieldId)
    expect(edge.source_object_ref_id).toBe(objectRefId)
    expect(edge.target_object_ref_id).toBe(targetRefId)
    expect(edge.is_active).toBe(true)
    expect(edge.source_method).toBe('user_created')
    // The binding non-goal, asserted: no value row, on either value table.
    expect(db.tables.entity_field_value).toEqual([])
    expect(db.tables.board_membership_field_value).toEqual([])
  })

  it('records an agent-made edge as system_confirmed rather than user_created', async () => {
    const { db, service } = harness({
      fields: [relationField()],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId)],
    })
    await service.setRelation(
      tenantId,
      {
        source_object_ref_id: objectRefId,
        field_id: fieldId,
        target_object_ref_ids: [targetRefId],
      },
      agentActor
    )
    expect((db.tables.object_relationship[0] as FakeRow).source_method).toBe('system_confirmed')
  })

  it('deactivates rather than deletes an edge the new target set drops', async () => {
    const { db, service } = harness({
      fields: [relationField()],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId), target(secondTargetRefId)],
      relationships: [
        {
          id: 'e0000000-0000-4000-8000-000000000001',
          tenant_id: tenantId,
          source_object_ref_id: objectRefId,
          target_object_ref_id: targetRefId,
          entity_field_definition_id: fieldId,
          relationship_type: BOARD_FIELD_RELATION_TYPE_KEY,
          is_active: true,
          valid_to: null,
        },
      ],
    })
    const result = await service.setRelation(
      tenantId,
      {
        source_object_ref_id: objectRefId,
        field_id: fieldId,
        target_object_ref_ids: [secondTargetRefId],
      },
      actor
    )
    expect(result).toMatchObject({ added: 1, removed: 1, retained: 0 })
    expect(db.tables.object_relationship).toHaveLength(2)
    const dropped = db.tables.object_relationship.find(
      (row) => row.target_object_ref_id === targetRefId
    ) as FakeRow
    expect(dropped.is_active).toBe(false)
    expect(dropped.valid_to).toBeInstanceOf(Date)
  })

  it('retains an edge that is already active and reactivates one that is not', async () => {
    const { db, service } = harness({
      fields: [relationField()],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId), target(secondTargetRefId)],
      relationships: [
        {
          id: 'e0000000-0000-4000-8000-000000000001',
          tenant_id: tenantId,
          source_object_ref_id: objectRefId,
          target_object_ref_id: targetRefId,
          entity_field_definition_id: fieldId,
          relationship_type: BOARD_FIELD_RELATION_TYPE_KEY,
          is_active: true,
          valid_to: null,
        },
        {
          id: 'e0000000-0000-4000-8000-000000000002',
          tenant_id: tenantId,
          source_object_ref_id: objectRefId,
          target_object_ref_id: secondTargetRefId,
          entity_field_definition_id: fieldId,
          relationship_type: BOARD_FIELD_RELATION_TYPE_KEY,
          is_active: false,
          valid_to: new Date('2026-01-01T00:00:00.000Z'),
        },
      ],
    })
    const result = await service.setRelation(
      tenantId,
      {
        source_object_ref_id: objectRefId,
        field_id: fieldId,
        target_object_ref_ids: [targetRefId, secondTargetRefId],
      },
      actor
    )
    expect(result).toMatchObject({ added: 1, retained: 1, removed: 0 })
    expect(db.tables.object_relationship).toHaveLength(2)
    expect(db.tables.object_relationship.every((row) => row.is_active === true)).toBe(true)
  })

  it('refuses more than one target on a single-cardinality field and accepts exactly one', async () => {
    const single = { config_json: { cardinality: 'single' } }
    const refused = harness({
      fields: [relationField(single)],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId), target(secondTargetRefId)],
    })
    expect(
      (
        await rejection(
          refused.service.setRelation(
            tenantId,
            {
              source_object_ref_id: objectRefId,
              field_id: fieldId,
              target_object_ref_ids: [targetRefId, secondTargetRefId],
            },
            actor
          )
        )
      ).message
    ).toContain('relation_cardinality_single_exceeded')
    expect(refused.db.tables.object_relationship).toEqual([])

    const accepted = harness({
      fields: [relationField(single)],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId)],
    })
    await expect(
      accepted.service.setRelation(
        tenantId,
        {
          source_object_ref_id: objectRefId,
          field_id: fieldId,
          target_object_ref_ids: [targetRefId],
        },
        actor
      )
    ).resolves.toMatchObject({ cardinality: 'single', added: 1 })

    // …and the identical two-target write is accepted when the field is multi.
    const multi = harness({
      fields: [relationField({ config_json: { cardinality: 'multi' } })],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId), target(secondTargetRefId)],
    })
    await expect(
      multi.service.setRelation(
        tenantId,
        {
          source_object_ref_id: objectRefId,
          field_id: fieldId,
          target_object_ref_ids: [targetRefId, secondTargetRefId],
        },
        actor
      )
    ).resolves.toMatchObject({ added: 2 })
  })

  it('enforces the configured target entity types and leaves an unrestricted field open', async () => {
    const restricted = harness({
      fields: [relationField({ config_json: { target_entity_type_keys: ['company'] } })],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId)],
    })
    expect(
      (
        await rejection(
          restricted.service.setRelation(
            tenantId,
            {
              source_object_ref_id: objectRefId,
              field_id: fieldId,
              target_object_ref_ids: [targetRefId],
            },
            actor
          )
        )
      ).message
    ).toContain('relation_target_entity_type_not_allowed')
    expect(restricted.db.tables.object_relationship).toEqual([])

    const allowed = harness({
      fields: [relationField({ config_json: { target_entity_type_keys: ['contact'] } })],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId)],
    })
    await expect(
      allowed.service.setRelation(
        tenantId,
        {
          source_object_ref_id: objectRefId,
          field_id: fieldId,
          target_object_ref_ids: [targetRefId],
        },
        actor
      )
    ).resolves.toMatchObject({ added: 1 })

    const unrestricted = harness({
      fields: [relationField()],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId)],
    })
    await expect(
      unrestricted.service.setRelation(
        tenantId,
        {
          source_object_ref_id: objectRefId,
          field_id: fieldId,
          target_object_ref_ids: [targetRefId],
        },
        actor
      )
    ).resolves.toMatchObject({ added: 1 })
  })

  it('refuses a target that belongs to another tenant', async () => {
    const { db, service } = harness({
      fields: [relationField()],
      types: bothTypes,
      refs: [objectRef(), { ...target(targetRefId), tenant_id: otherTenantId }],
    })
    expect(
      (
        await rejection(
          service.setRelation(
            tenantId,
            {
              source_object_ref_id: objectRefId,
              field_id: fieldId,
              target_object_ref_ids: [targetRefId],
            },
            actor
          )
        )
      ).message
    ).toContain('relation_target_not_in_tenant')
    expect(db.tables.object_relationship).toEqual([])
  })

  it('atomically refuses a target type that the calling surface cannot reread', async () => {
    const { db, service } = harness({
      fields: [relationField()],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId)],
    })
    expect(
      (
        await rejection(
          service.setRelation(
            tenantId,
            {
              source_object_ref_id: objectRefId,
              field_id: fieldId,
              target_object_ref_ids: [targetRefId],
              allowed_target_object_types: ['task', 'contact', 'company'],
            },
            actor
          )
        )
      ).message
    ).toContain('relation_target_entity_type_not_allowed')
    expect(db.tables.object_relationship).toEqual([])
  })

  it('refuses a relation write on a field that is not relation-typed', async () => {
    const { service } = harness({ fields: [field({ field_type: 'text' })] })
    expect(
      (
        await rejection(
          service.setRelation(
            tenantId,
            { source_object_ref_id: objectRefId, field_id: fieldId, target_object_ref_ids: [] },
            actor
          )
        )
      ).message
    ).toContain('relation_field_expected')
  })

  it('refuses clearing a required relation and clears an optional one', async () => {
    const required = harness({
      fields: [relationField({ is_required: true })],
      types: bothTypes,
      refs: [objectRef()],
    })
    expect(
      (
        await rejection(
          required.service.setRelation(
            tenantId,
            { source_object_ref_id: objectRefId, field_id: fieldId, target_object_ref_ids: [] },
            actor
          )
        )
      ).message
    ).toContain('required_field_cannot_be_cleared')

    const optional = harness({
      fields: [relationField()],
      types: bothTypes,
      refs: [objectRef()],
      relationships: [
        {
          id: 'e0000000-0000-4000-8000-000000000001',
          tenant_id: tenantId,
          source_object_ref_id: objectRefId,
          target_object_ref_id: targetRefId,
          entity_field_definition_id: fieldId,
          relationship_type: BOARD_FIELD_RELATION_TYPE_KEY,
          is_active: true,
          valid_to: null,
        },
      ],
    })
    await expect(
      optional.service.setRelation(
        tenantId,
        { source_object_ref_id: objectRefId, field_id: fieldId, target_object_ref_ids: [] },
        actor
      )
    ).resolves.toMatchObject({ removed: 1, added: 0 })
  })

  it('never touches an edge belonging to a different field or a pre-existing plain edge', async () => {
    const otherFieldId = 'f0000000-0000-4000-8000-000000000009'
    const { db, service } = harness({
      fields: [relationField()],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId)],
      relationships: [
        {
          id: 'e0000000-0000-4000-8000-000000000010',
          tenant_id: tenantId,
          source_object_ref_id: objectRefId,
          target_object_ref_id: targetRefId,
          entity_field_definition_id: otherFieldId,
          relationship_type: BOARD_FIELD_RELATION_TYPE_KEY,
          is_active: true,
          valid_to: null,
        },
        {
          id: 'e0000000-0000-4000-8000-000000000011',
          tenant_id: tenantId,
          source_object_ref_id: objectRefId,
          target_object_ref_id: targetRefId,
          entity_field_definition_id: null,
          relationship_type: 'mentions',
          is_active: true,
          valid_to: null,
        },
      ],
    })
    await service.setRelation(
      tenantId,
      { source_object_ref_id: objectRefId, field_id: fieldId, target_object_ref_ids: [] },
      actor
    )
    expect(db.tables.object_relationship.every((row) => row.is_active === true)).toBe(true)
    expect(db.tables.object_relationship).toHaveLength(2)
  })

  it('serializes concurrent CAS writers and refuses the stale target set', async () => {
    const { db, service } = harness({
      fields: [relationField()],
      types: bothTypes,
      refs: [objectRef(), target(targetRefId), target(secondTargetRefId)],
      serializeTransactions: true,
    })
    const writes = await Promise.allSettled([
      service.setRelation(
        tenantId,
        {
          source_object_ref_id: objectRefId,
          field_id: fieldId,
          target_object_ref_ids: [targetRefId],
          expected_target_object_ref_ids: [],
        },
        actor
      ),
      service.setRelation(
        tenantId,
        {
          source_object_ref_id: objectRefId,
          field_id: fieldId,
          target_object_ref_ids: [secondTargetRefId],
          expected_target_object_ref_ids: [],
        },
        actor
      ),
    ])
    expect(writes.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = writes.find((result) => result.status === 'rejected')
    expect(rejected).toMatchObject({
      reason: expect.objectContaining({ code: 'BOARD_RELATION_CONFLICT' }),
    })
    expect(db.tables.object_relationship.filter((edge) => edge.is_active)).toHaveLength(1)
    expect(
      db.reads.some(
        (read) =>
          read.table === 'object_ref' &&
          read.forUpdate &&
          read.wheres.some(
            ([column, operator, value]) =>
              column === 'id' && operator === '=' && value === objectRefId
          )
      )
    ).toBe(true)
  })

  it('searches only live addressable targets admitted by the source field type', async () => {
    const targetRecordId = 'c0000000-0000-4000-8000-000000000001'
    const targetObjectRefId = 'c0000000-0000-4000-8000-000000000002'
    const { service } = harness({
      fields: [relationField({ config_json: { target_entity_type_keys: ['task'] } })],
      types: [
        entityType(),
        entityType({
          id: otherEntityTypeId,
          key: 'task',
          entity_kind: 'system',
          backing_type: 'native_table',
          backing_object_type: 'task',
          backing_table: 'task',
        }),
      ],
      refs: [
        objectRef(),
        objectRef({
          id: targetObjectRefId,
          object_type: 'task',
          object_id: targetRecordId,
          entity_type_definition_id: otherEntityTypeId,
        }),
        objectRef({
          id: 'c0000000-0000-4000-8000-000000000005',
          tenant_id: otherTenantId,
          object_type: 'task',
          object_id: 'c0000000-0000-4000-8000-000000000006',
          entity_type_definition_id: otherEntityTypeId,
        }),
      ],
      tasks: [
        {
          id: targetRecordId,
          tenant_id: tenantId,
          title: 'Acme Contact',
          deleted_at: null,
        },
        {
          id: 'c0000000-0000-4000-8000-000000000003',
          tenant_id: tenantId,
          title: 'Acme archived',
          deleted_at: new Date(),
        },
        {
          id: 'c0000000-0000-4000-8000-000000000004',
          tenant_id: tenantId,
          title: 'Acme orphan',
          deleted_at: null,
        },
        {
          id: 'c0000000-0000-4000-8000-000000000006',
          tenant_id: otherTenantId,
          title: 'Acme foreign',
          deleted_at: null,
        },
      ],
    })
    await expect(
      service.searchRelationTargets({
        tenantId,
        fieldId,
        sourceObjectRefId: objectRefId,
        query: 'acme',
        limit: 20,
      })
    ).resolves.toEqual([
      {
        object_ref_id: targetObjectRefId,
        entity_type_key: 'task',
        object_type: 'task',
        object_id: targetRecordId,
        label: 'Acme Contact',
      },
    ])
  })

  it('keeps custom record reads tenant-visible or owned by the authenticated principal', async () => {
    const { service } = harness({ fields: [], records: [{ id: recordId, tenant_id: tenantId,
      entity_type_id: entityTypeId, entity_kind: 'custom', title: 'TEST private', record_version: '1', archived_at: null }],
      refs: [objectRef({ visibility_scope: 'private', owner_user_id: userId })] })
    await expect(service.readObjectRecord({ tenantId, recordId, requesterKind: 'agent', principalId: userId }))
      .resolves.toMatchObject({ record: { id: recordId } })
    await expect(service.readObjectRecord({ tenantId, recordId, requesterKind: 'agent', principalId: agentId }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('keeps agent-scoped relation targets behind the authenticated principal visibility check', async () => {
    const taskId = 'c0000000-0000-4000-8000-000000000011'
    const refId = 'c0000000-0000-4000-8000-000000000012'
    const nativeTypeId = 'c0000000-0000-4000-8000-000000000013'
    const { service } = harness({
      fields: [relationField({ config_json: { target_entity_type_keys: ['task'] } })],
      types: [entityType(), entityType({ id: nativeTypeId, key: 'task', entity_kind: 'system',
        backing_type: 'native_table', backing_object_type: 'task', backing_table: 'task' })],
      records: [{ id: recordId, tenant_id: tenantId, entity_type_id: entityTypeId,
        entity_kind: 'custom', title: 'TEST Lead', record_version: '1', archived_at: null }],
      refs: [objectRef({ visibility_scope: 'tenant' }), objectRef({ id: refId, object_type: 'task', object_id: taskId,
        entity_type_definition_id: nativeTypeId, visibility_scope: 'private', owner_user_id: agentId })],
      tasks: [{ id: taskId, tenant_id: tenantId, title: 'Private target', deleted_at: null }],
      relationships: [{ id: 'edge', tenant_id: tenantId, source_object_ref_id: objectRefId,
        target_object_ref_id: refId, relationship_type: BOARD_FIELD_RELATION_TYPE_KEY,
        entity_field_definition_id: fieldId, is_active: true, valid_to: null }],
    })
    const visible = await service.readObjectRecord({ tenantId, recordId, requesterKind: 'agent', principalId: agentId })
    expect(visible.relation_targets?.flatMap(group => group.targets).map(target => target.label)).toEqual(['Private target'])
    const hidden = await service.readObjectRecord({ tenantId, recordId, requesterKind: 'agent', principalId: userId })
    expect(hidden.relation_targets?.flatMap(group => group.targets)).toEqual([])
    expect(hidden.editable_cells).toBeUndefined()
  })

  it('rereads a linked native target with its durable display label', async () => {
    const targetTaskId = 'c0000000-0000-4000-8000-000000000011'
    const targetObjectRefId = 'c0000000-0000-4000-8000-000000000012'
    const { service } = harness({
      fields: [relationField({ config_json: { target_entity_type_keys: ['task'] } })],
      types: [entityType()],
      records: [
        {
          id: recordId,
          tenant_id: tenantId,
          entity_type_id: entityTypeId,
          title: 'Invoice 0001',
          canonical_key: null,
          created_by_type: 'user',
          created_by_id: userId,
          record_version: '1',
          archived_at: null,
        },
      ],
      memberships: [
        {
          id: membershipId,
          tenant_id: tenantId,
          board_id: boardId,
          object_ref_id: objectRefId,
          is_active: true,
          resolved_effect: 'include',
        },
      ],
      refs: [
        objectRef(),
        objectRef({
          id: targetObjectRefId,
          object_type: 'task',
          object_id: targetTaskId,
          entity_type_definition_id: null,
        }),
      ],
      tasks: [{ id: targetTaskId, tenant_id: tenantId, title: 'Acme follow-up', deleted_at: null }],
      relationships: [
        {
          id: 'c0000000-0000-4000-8000-000000000013',
          tenant_id: tenantId,
          source_object_ref_id: objectRefId,
          target_object_ref_id: targetObjectRefId,
          relationship_type: BOARD_FIELD_RELATION_TYPE_KEY,
          entity_field_definition_id: fieldId,
          is_active: true,
        },
      ],
    })

    await expect(service.readBoardRecord({ tenantId, boardId, recordId })).resolves.toMatchObject({
      relation_targets: [
        {
          field_id: fieldId,
          targets: [
            {
              object_ref_id: targetObjectRefId,
              object_type: 'task',
              object_id: targetTaskId,
              label: 'Acme follow-up',
            },
          ],
        },
      ],
    })
  })

  it('does not offer a custom target type that canonical relation rereads cannot return', async () => {
    const { service } = harness({
      fields: [relationField({ config_json: { target_entity_type_keys: ['contact'] } })],
      types: bothTypes,
    })
    await expect(
      service.searchRelationTargets({
        tenantId,
        fieldId,
        sourceObjectRefId: objectRefId,
        query: 'acme',
        limit: 20,
      })
    ).resolves.toEqual([])
  })

  it('refuses target enumeration through a relation field owned by another source type', async () => {
    const { service } = harness({
      fields: [relationField()],
      types: bothTypes,
      refs: [
        objectRef({
          entity_type_definition_id: otherEntityTypeId,
        }),
      ],
    })
    expect(
      (
        await rejection(
          service.searchRelationTargets({
            tenantId,
            fieldId,
            sourceObjectRefId: objectRefId,
            query: 'acme',
            limit: 20,
          })
        )
      ).message
    ).toContain('field_entity_type_mismatch')
  })
})

describe('EntityValueService custom records', () => {
  const record = (overrides: FakeRow = {}): FakeRow => ({
    id: recordId,
    tenant_id: tenantId,
    entity_type_id: entityTypeId,
    entity_kind: 'custom',
    title: 'Invoice 0001',
    canonical_key: null,
    created_by_type: 'user',
    created_by_id: userId,
    updated_by: userId,
    archived_at: null,
    ...overrides,
  })

  it('creates a record without minting its object_ref, and discloses that it is missing', async () => {
    const { db, service } = harness({ refs: [] })
    const result = await service.createRecord(
      tenantId,
      { entity_type_id: entityTypeId, title: 'Invoice 0001', canonical_key: 'invoice-0001' },
      actor
    )
    expect(result.object_ref_present).toBe(false)
    expect(result.object_ref_id).toBeNull()
    expect(result.record.canonical_key).toBe('invoice-0001')
    expect(db.tables.custom_entity_record).toHaveLength(1)
    expect(db.tables.custom_entity_record[0]?.entity_kind).toBe('custom')
    // The contract assigns the ref to a migration trigger; the service must not write one.
    expect(db.tables.object_ref).toEqual([])
  })

  it('discloses the object_ref once it exists', async () => {
    const { service } = harness({
      refs: [objectRef({ object_id: recordId })],
      records: [record()],
      memberships: [
        {
          id: membershipId,
          tenant_id: tenantId,
          board_id: boardId,
          object_ref_id: objectRefId,
          is_active: true,
        },
      ],
    })
    const created = await service.createRecord(
      tenantId,
      { entity_type_id: entityTypeId, title: 'Another' },
      actor
    )
    expect(created.object_ref_present).toBe(false)
    const archived = await service.archiveRecord(
      tenantId,
      { board_id: boardId, record_id: recordId, expected_record_version: '1' },
      actor
    )
    expect(archived.object_ref_present).toBe(true)
    expect(archived.object_ref_id).toBe(objectRefId)
  })

  it('records the actor type that created it', async () => {
    const { db, service } = harness({ refs: [] })
    await service.createRecord(tenantId, { entity_type_id: entityTypeId, title: 'X' }, agentActor)
    expect(db.tables.custom_entity_record[0]?.created_by_type).toBe('agent')
    expect(db.tables.custom_entity_record[0]?.created_by_id).toBe(agentId)
  })

  it('refuses a record on a system entity type and on an archived one', async () => {
    const system = harness({
      types: [
        entityType({
          entity_kind: 'system',
          backing_type: 'native_table',
          backing_object_type: 'task',
          backing_table: 'task',
        }),
      ],
    })
    expect(
      (
        await rejection(
          system.service.createRecord(tenantId, { entity_type_id: entityTypeId, title: 'X' }, actor)
        )
      ).code
    ).toBe('POLICY_VIOLATION')

    const archived = harness({ types: [entityType({ status: 'archived' })] })
    expect(
      (
        await rejection(
          archived.service.createRecord(
            tenantId,
            { entity_type_id: entityTypeId, title: 'X' },
            actor
          )
        )
      ).code
    ).toBe('CONFLICT')
  })

  it('refuses a duplicate canonical key and admits a distinct one', async () => {
    const { service } = harness({ records: [record({ canonical_key: 'invoice-0001' })] })
    expect(
      (
        await rejection(
          service.createRecord(
            tenantId,
            { entity_type_id: entityTypeId, title: 'X', canonical_key: 'invoice-0001' },
            actor
          )
        )
      ).code
    ).toBe('CONFLICT')
    await expect(
      service.createRecord(
        tenantId,
        { entity_type_id: entityTypeId, title: 'X', canonical_key: 'invoice-0002' },
        actor
      )
    ).resolves.toMatchObject({ record: { canonical_key: 'invoice-0002' } })
  })

  it('archives once and refuses a repeat or an update of an archived record', async () => {
    const { db, service } = harness({
      records: [record()],
      memberships: [
        {
          id: membershipId,
          tenant_id: tenantId,
          board_id: boardId,
          object_ref_id: objectRefId,
          is_active: true,
        },
      ],
    })
    const first = await service.archiveRecord(
      tenantId,
      { board_id: boardId, record_id: recordId, expected_record_version: '1' },
      actor
    )
    expect(first.record.archived_at).toEqual(expect.any(String))
    expect(first.record.record_version).toBe('2')
    expect(
      (
        await rejection(
          service.archiveRecord(
            tenantId,
            { board_id: boardId, record_id: recordId, expected_record_version: '2' },
            actor
          )
        )
      ).code
    ).toBe('CONFLICT')
    expect(db.tables.custom_entity_record).toHaveLength(1)

    expect(
      (
        await rejection(
          service.updateRecord(
            tenantId,
            { board_id: boardId, record_id: recordId, expected_record_version: '2', title: 'X' },
            actor
          )
        )
      ).code
    ).toBe('CONFLICT')
  })

  it('refuses a record in another tenant', async () => {
    const { service } = harness({ records: [record({ tenant_id: otherTenantId })] })
    expect(
      (
        await rejection(
          service.archiveRecord(
            tenantId,
            { board_id: boardId, record_id: recordId, expected_record_version: '1' },
            actor
          )
        )
      ).code
    ).toBe('NOT_FOUND')
  })

  it('fails closed before a record edit when the version migration is absent', async () => {
    const { db, service } = harness({
      records: [record({ record_version: undefined })],
      memberships: [
        {
          id: membershipId,
          tenant_id: tenantId,
          board_id: boardId,
          object_ref_id: objectRefId,
          is_active: true,
        },
      ],
    })
    const denied = await rejection(
      service.updateRecord(
        tenantId,
        {
          board_id: boardId,
          record_id: recordId,
          expected_record_version: '1',
          title: 'No migration',
        },
        actor
      )
    )
    expect(denied.code).toBe('BOARD_RECORD_VERSION_STORAGE_ABSENT')
    expect(db.writes).toEqual([])
  })

  it('refuses a canonical key that is a runtime UUID', async () => {
    const { service } = harness({ refs: [] })
    expect(
      (
        await rejection(
          service.createRecord(
            tenantId,
            { entity_type_id: entityTypeId, title: 'X', canonical_key: recordId },
            actor
          )
        )
      ).code
    ).toBe('BOARD_STABLE_KEY_INVALID')
  })
})

describe('EntityValueService writes inside one transaction', () => {
  it('runs every mutation inside a transaction', async () => {
    const { db, service } = harness({
      options: [
        {
          id: 'op000000-0000-4000-8000-000000000001',
          tenant_id: tenantId,
          field_definition_id: fieldId,
          key: 'open',
          label: 'Open',
          archived_at: null,
        },
      ],
    })
    await service.setObjectValue(
      tenantId,
      { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'ACME' } },
      actor
    )
    expect(db.transactionCount).toBe(1)
    expect(db.writes.length).toBeGreaterThan(0)
    expect(db.writes.every((write) => write.inTransaction)).toBe(true)
  })
})
