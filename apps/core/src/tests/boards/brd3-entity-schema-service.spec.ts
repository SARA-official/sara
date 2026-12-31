import { describe, expect, it, vi } from 'vitest'
import {
  BOARD_ENTITY_FIELD_TYPES_V1,
  boardFieldIsRelation,
  boardFieldSupportsOptions,
  boardFieldSupportsUnique,
} from '@sara/contracts'
import { boardNativeEntityTypeEnsurer } from '../../services/BoardNativeEntityTypeSeed'
import {
  EntitySchemaService,
  boardEntityFieldCapabilities,
  type EntitySchemaActor,
} from '../../services/EntitySchemaService'
import { OperationError } from '../../utils/errors'
import { BRD3_TABLES, FakeDb, type FakeDbOptions, type FakeRow } from './brd3-entity-schema-fake-db'
import { NOOP_NATIVE_ENTITY_TYPE_ENSURER } from './brd3-native-entity-type-seed-fake-db'

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '1111aaaa-1111-4111-8111-111111111111'
const entityTypeId = '22222222-2222-4222-8222-222222222222'
const fieldId = '33333333-3333-4333-8333-333333333333'
const boardId = '44444444-4444-4444-8444-444444444444'
const userId = '55555555-5555-4555-8555-555555555555'
const agentId = '66666666-6666-4666-8666-666666666666'

const human: EntitySchemaActor = { type: 'user', id: userId }
const agent: EntitySchemaActor = { type: 'agent', id: agentId }

function entityTypeRow(overrides: FakeRow = {}): FakeRow {
  return {
    id: entityTypeId,
    tenant_id: tenantId,
    key: 'deal',
    name_singular: 'Deal',
    name_plural: 'Deals',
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
    created_at: new Date('2026-09-08T00:00:00.000Z'),
    updated_at: new Date('2026-09-08T00:00:00.000Z'),
    ...overrides,
  }
}

function fieldRow(overrides: FakeRow = {}): FakeRow {
  return {
    id: fieldId,
    tenant_id: tenantId,
    entity_type_id: entityTypeId,
    board_id: null,
    key: 'stage',
    name: 'Stage',
    description: null,
    field_type: 'select',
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
    created_at: new Date('2026-09-08T00:00:00.000Z'),
    updated_at: new Date('2026-09-08T00:00:00.000Z'),
    ...overrides,
  }
}

function seededDb(options: Omit<FakeDbOptions, 'rows'> = {}): FakeDb {
  return new FakeDb({
    rows: {
      entity_type_definition: [entityTypeRow()],
      entity_field_definition: [fieldRow()],
      task_board: [{ id: boardId, tenant_id: tenantId, archived_at: null }],
    },
    ...options,
  })
}

function schemaService(db: FakeDb, mode: 'legacy' | 'read_only' | 'schema' = 'schema') {
  return new EntitySchemaService(db as never, mode, NOOP_NATIVE_ENTITY_TYPE_ENSURER)
}

async function captureError(operation: () => Promise<unknown>): Promise<OperationError> {
  try {
    await operation()
  } catch (error) {
    if (error instanceof OperationError) return error
    throw error
  }
  throw new Error('Expected the operation to fail closed, but it resolved')
}

/** Every schema-authoring entry point, so a new one cannot be added without a fence test. */
function schemaWrites(service: EntitySchemaService, actor: EntitySchemaActor) {
  return {
    'boards.entity_types.create': () =>
      service.createEntityType(
        tenantId,
        { key: 'invoice', name_singular: 'Invoice', name_plural: 'Invoices' },
        actor
      ),
    'boards.entity_types.update': () =>
      service.updateEntityType(tenantId, entityTypeId, { name_singular: 'Renamed' }, actor),
    'boards.entity_types.archive': () => service.archiveEntityType(tenantId, entityTypeId, actor),
    'boards.fields.create': () =>
      service.createField(
        tenantId,
        {
          entity_type_id: entityTypeId,
          key: 'amount',
          name: 'Amount',
          field_type: 'number',
          scope: 'object',
        },
        actor
      ),
    'boards.fields.update': () => service.updateField(tenantId, fieldId, { name: 'Phase' }, actor),
    'boards.fields.archive': () => service.archiveField(tenantId, fieldId, actor),
    'boards.field_options.replace': () =>
      service.replaceFieldOptions(tenantId, fieldId, [{ key: 'won', label: 'Won' }], actor),
  }
}

describe('BRD3 EntitySchemaService rollout gating', () => {
  it('refuses every schema mutation in the default legacy mode', async () => {
    const service = schemaService(seededDb(), 'legacy')
    for (const [intent, run] of Object.entries(schemaWrites(service, human))) {
      const error = await captureError(run)
      expect(error.code, intent).toBe('FEATURE_DISABLED')
      expect(error.statusCode, intent).toBe(503)
    }
  })

  it('refuses schema reads in legacy and answers them in read_only', async () => {
    const legacy = await captureError(() =>
      schemaService(seededDb(), 'legacy').readSchema({ tenantId })
    )
    expect(legacy.code).toBe('FEATURE_DISABLED')

    const readOnly = await schemaService(seededDb(), 'read_only').readSchema({ tenantId })
    expect(readOnly.mode).toBe('read_only')
    expect(readOnly.storage_present).toBe(true)
    expect(readOnly.entity_types).toHaveLength(1)
  })

  it('reads through the default native-type seed, which fails open when it cannot run', async () => {
    // The one read in this suite that keeps the process-wide seed. The double cannot answer its
    // SQL, so the seed fails; the read must still answer exactly what it answered before.
    boardNativeEntityTypeEnsurer.clearCache()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const response = await new EntitySchemaService(seededDb() as never, 'read_only').readSchema({
        tenantId,
      })
      expect(response.storage_present).toBe(true)
      expect(response.entity_types).toHaveLength(1)
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('seed failed; read proceeds'),
        expect.objectContaining({ tenant_id: tenantId })
      )
    } finally {
      warn.mockRestore()
      boardNativeEntityTypeEnsurer.clearCache()
    }
  })

  it('refuses mutations in read_only while still allowing the read', async () => {
    const service = schemaService(seededDb(), 'read_only')
    for (const [intent, run] of Object.entries(schemaWrites(service, human))) {
      expect((await captureError(run)).code, intent).toBe('FEATURE_DISABLED')
    }
    await expect(service.readSchema({ tenantId })).resolves.toMatchObject({ storage_present: true })
  })

  it('derives field read/write capabilities from lifecycle, rollout, and canonical value owners', async () => {
    const readOnly = await schemaService(seededDb(), 'read_only').readSchema({ tenantId })
    expect(readOnly.entity_types[0]?.fields[0]).toMatchObject({
      readable: true,
      writable: false,
    })

    const writable = await schemaService(seededDb(), 'schema').readSchema({ tenantId })
    expect(writable.entity_types[0]?.fields[0]).toMatchObject({
      readable: true,
      writable: true,
    })

    const unavailableDb = seededDb()
    unavailableDb.tables.entity_field_definition[0] = {
      ...unavailableDb.tables.entity_field_definition[0],
      retired_in_schema_version: 2,
      archived_at: new Date('2026-09-24T00:00:00.000Z'),
    }
    const unavailable = await schemaService(unavailableDb, 'schema').readSchema({
      tenantId,
      includeArchived: true,
    })
    expect(unavailable.entity_types[0]?.fields[0]).toMatchObject({
      readable: false,
      writable: false,
    })

    const live = {
      archived_at: null,
      retired_in_schema_version: null,
      is_system: false,
      field_type: 'text' as const,
    }
    expect(boardEntityFieldCapabilities('schema', { ...live, is_system: true })).toEqual({
      readable: true,
      writable: false,
    })
    expect(boardEntityFieldCapabilities('schema', { ...live, field_type: 'formula' })).toEqual({
      readable: true,
      writable: false,
    })
    expect(boardEntityFieldCapabilities('schema', { ...live, field_type: 'relation' })).toEqual({
      readable: true,
      writable: true,
    })
  })

  it('writes nothing at all while the mode is legacy', async () => {
    const db = seededDb()
    const service = schemaService(db, 'legacy')
    for (const run of Object.values(schemaWrites(service, human))) {
      await captureError(run)
    }
    expect(db.writes).toEqual([])
    expect(db.transactionCount).toBe(0)
  })
})

describe('BRD3 agent-originated schema writes are fail-closed', () => {
  it('refuses all seven schema operations for an agent actor', async () => {
    const db = seededDb()
    const service = schemaService(db, 'schema')
    for (const [intent, run] of Object.entries(schemaWrites(service, agent))) {
      const error = await captureError(run)
      expect(error.code, intent).toBe('POLICY_VIOLATION')
      expect(error.statusCode, intent).toBe(403)
    }
    // The fence is *before* the transaction: an agent's schema write never opens one, so there is
    // no window in which a partially applied change could exist.
    expect(db.transactionCount).toBe(0)
    expect(db.writes).toEqual([])
  })

  /**
   * The opposite pole. A fence that has only ever been observed rejecting is indistinguishable
   * from a method that rejects everything, so the identical calls are re-run with a human actor
   * and must get past the fence into the transaction.
   */
  it('lets the identical calls through for a human actor, so the fence is the actor type', async () => {
    // One database per call: `archiveEntityType` legitimately makes the later writes illegal, and
    // sharing a store would prove ordering rather than the fence.
    for (const intent of Object.keys(schemaWrites(schemaService(seededDb()), human))) {
      const db = seededDb()
      const run = schemaWrites(schemaService(db, 'schema'), human)[
        intent as keyof ReturnType<typeof schemaWrites>
      ]
      await expect(run(), intent).resolves.toBeDefined()
      expect(db.transactionCount, intent).toBe(1)
    }
  })

  /**
   * The deliberately broken variant. Subclassing away the executor-independent fence is the only
   * way to prove the test above is load-bearing: with the fence gone the very same agent call
   * succeeds, so the assertion is measuring the fence and not some other refusal on the path.
   */
  it('succeeds for an agent once the fence is removed, proving the guard is what refuses', async () => {
    // @ts-expect-error the guard is private on purpose; overriding it is the deliberate breakage
    class FenceRemovedService extends EntitySchemaService {
      private assertSchemaAuthoringAllowed(): void {}
    }
    const db = seededDb()
    const broken = new FenceRemovedService(db as never, 'schema')
    await expect(
      broken.createField(
        tenantId,
        {
          entity_type_id: entityTypeId,
          key: 'amount',
          name: 'Amount',
          field_type: 'number',
          scope: 'object',
        },
        agent
      )
    ).resolves.toBeDefined()
    expect(db.transactionCount).toBe(1)
  })
})

describe('BRD3 schema storage census', () => {
  it('reports storage_present false rather than returning null on a missing dependency', async () => {
    const db = new FakeDb({ presentTables: [] })
    const response = await schemaService(db, 'read_only').readSchema({ tenantId })
    expect(response).toEqual({
      storage_present: false,
      mode: 'read_only',
      board_id: null,
      entity_types: [],
    })
  })

  it.each(BRD3_TABLES)('fails a mutation closed when %s is absent', async (missing) => {
    const db = seededDb({ presentTables: BRD3_TABLES.filter((table) => table !== missing) })
    const error = await captureError(() =>
      schemaService(db, 'schema').archiveEntityType(tenantId, entityTypeId, human)
    )
    expect(error.code).toBe('SCHEMA_STORAGE_ABSENT')
    expect(error.statusCode).toBe(503)
  })

  it('discloses a missing adapter table instead of an empty field list', async () => {
    const db = new FakeDb({
      adapterTablePresent: false,
      rows: {
        entity_type_definition: [
          entityTypeRow({
            entity_kind: 'system',
            backing_type: 'native_table',
            backing_object_type: 'contact',
            backing_table: 'public.contact',
          }),
        ],
      },
    })
    const response = await schemaService(db, 'read_only').readSchema({ tenantId })
    expect(response.entity_types[0]?.disclosure).toEqual({
      entity_type_key: 'deal',
      resolved: false,
      adapter_table_present: false,
      retired_field_keys: [],
      unavailable_reason: 'adapter_table_missing',
    })
  })

  it('reports a generic record type as having no adapter table to check', async () => {
    const response = await schemaService(seededDb(), 'read_only').readSchema({ tenantId })
    expect(response.entity_types[0]?.disclosure).toMatchObject({
      adapter_table_present: null,
      resolved: true,
      unavailable_reason: null,
    })
  })

  it('names retired fields so an empty surface is never mistaken for a missing one', async () => {
    const db = new FakeDb({
      rows: {
        entity_type_definition: [entityTypeRow({ schema_version: 4 })],
        entity_field_definition: [
          fieldRow({ key: 'live' }),
          fieldRow({
            id: '77777777-7777-4777-8777-777777777777',
            key: 'legacy_stage',
            retired_in_schema_version: 3,
          }),
        ],
      },
    })
    const response = await schemaService(db, 'read_only').readSchema({ tenantId })
    expect(response.entity_types[0]?.disclosure.retired_field_keys).toEqual(['legacy_stage'])
  })
})

describe('BRD3 tenant isolation at the service boundary', () => {
  it('never resolves another tenant entity type', async () => {
    const service = schemaService(seededDb(), 'schema')
    const error = await captureError(() =>
      service.archiveEntityType(otherTenantId, entityTypeId, human)
    )
    expect(error.code).toBe('NOT_FOUND')
  })

  it('tenant-scopes every read it issues', async () => {
    const db = seededDb()
    await schemaService(db, 'read_only').readSchema({ tenantId })
    expect(db.reads.length).toBeGreaterThan(0)
    for (const read of db.reads) {
      expect(
        read.wheres.some(
          ([column, operator, value]) =>
            column === 'tenant_id' && operator === '=' && value === tenantId
        ),
        `${read.table} read was not tenant-scoped`
      ).toBe(true)
    }
  })
})

describe('BRD3 entity type creation', () => {
  it('creates the type, its title field and the title pointer in one transaction', async () => {
    const db = new FakeDb()
    const result = await schemaService(db, 'schema').createEntityType(
      tenantId,
      {
        key: 'invoice',
        name_singular: 'Invoice',
        name_plural: 'Invoices',
        title_field: { key: 'invoice_number', name: 'Invoice number' },
      },
      human
    )
    expect(db.transactionCount).toBe(1)
    expect(db.writes.every((write) => write.inTransaction)).toBe(true)
    expect(db.writes.map((write) => `${write.op}:${write.table}`)).toEqual([
      'insert:entity_type_definition',
      'insert:entity_field_definition',
      'update:entity_type_definition',
    ])
    expect(result.entity_type).toMatchObject({
      key: 'invoice',
      entity_kind: 'custom',
      backing_type: 'generic_record',
      backing_object_type: null,
      backing_table: null,
      schema_version: 1,
      status: 'active',
    })
    expect(result.entity_type.title_field_id).toBe(result.fields[0]?.id)
    expect(result.fields[0]).toMatchObject({
      key: 'invoice_number',
      name: 'Invoice number',
      field_type: 'text',
      scope: 'object',
      is_system: false,
      is_required: true,
      introduced_in_schema_version: 1,
    })
  })

  it('rejects a duplicate key for the same tenant', async () => {
    const error = await captureError(() =>
      schemaService(seededDb(), 'schema').createEntityType(
        tenantId,
        { key: 'deal', name_singular: 'Deal', name_plural: 'Deals' },
        human
      )
    )
    expect(error.code).toBe('CONFLICT')
  })

  it('rejects a runtime UUID as a stable key', async () => {
    const error = await captureError(() =>
      schemaService(new FakeDb(), 'schema').createEntityType(
        tenantId,
        { key: entityTypeId, name_singular: 'Deal', name_plural: 'Deals' },
        human
      )
    )
    expect(error.code).toBe('BOARD_STABLE_KEY_INVALID')
  })
})

describe('BRD3 field definition rules come from the contract package', () => {
  it('refuses a required Board-local field and names the contract rule code', async () => {
    const error = await captureError(() =>
      schemaService(seededDb(), 'schema').createField(
        tenantId,
        {
          entity_type_id: entityTypeId,
          board_id: boardId,
          key: 'priority_note',
          name: 'Priority note',
          field_type: 'text',
          scope: 'board_membership',
          is_required: true,
        },
        human
      )
    )
    expect(error.code).toBe('BOARD_FIELD_RULE_VIOLATION')
    expect(error.message).toContain('board_local_field_cannot_be_required')
  })

  it('refuses a unique Board-local field', async () => {
    const error = await captureError(() =>
      schemaService(seededDb(), 'schema').createField(
        tenantId,
        {
          entity_type_id: entityTypeId,
          board_id: boardId,
          key: 'code',
          name: 'Code',
          field_type: 'text',
          scope: 'board_membership',
          is_unique: true,
        },
        human
      )
    )
    expect(error.message).toContain('board_local_field_cannot_be_unique')
  })

  it('refuses a relation-typed Board-local field rather than inventing a membership edge', async () => {
    const error = await captureError(() =>
      schemaService(seededDb(), 'schema').createField(
        tenantId,
        {
          entity_type_id: entityTypeId,
          board_id: boardId,
          key: 'owner',
          name: 'Owner',
          field_type: 'relation',
          scope: 'board_membership',
        },
        human
      )
    )
    expect(error.message).toContain('board_local_field_cannot_be_relation')
  })

  it('refuses board_membership scope with no board_id and object scope with one', async () => {
    const service = schemaService(seededDb(), 'schema')
    const missingBoard = await captureError(() =>
      service.createField(
        tenantId,
        {
          entity_type_id: entityTypeId,
          key: 'note',
          name: 'Note',
          field_type: 'text',
          scope: 'board_membership',
        },
        human
      )
    )
    expect(missingBoard.message).toContain('board_membership_scope_requires_board_id')

    const strayBoard = await captureError(() =>
      service.createField(
        tenantId,
        {
          entity_type_id: entityTypeId,
          board_id: boardId,
          key: 'note',
          name: 'Note',
          field_type: 'text',
          scope: 'object',
        },
        human
      )
    )
    expect(strayBoard.message).toContain('object_scope_requires_null_board_id')
  })

  /**
   * Driven off the frozen enum rather than a hand-written list, so a nineteenth field type cannot
   * be added without this test having an opinion about whether it may be unique.
   */
  it.each(BOARD_ENTITY_FIELD_TYPES_V1.filter((type) => !boardFieldSupportsUnique(type)))(
    'refuses is_unique on the %s field type',
    async (fieldType) => {
      const error = await captureError(() =>
        schemaService(seededDb(), 'schema').createField(
          tenantId,
          {
            entity_type_id: entityTypeId,
            key: `unique_${fieldType}`,
            name: 'Unique candidate',
            field_type: fieldType,
            scope: 'object',
            is_unique: true,
          },
          human
        )
      )
      expect(error.message).toContain('unique_unsupported_for_field_type')
    }
  )

  it.each(
    BOARD_ENTITY_FIELD_TYPES_V1.filter(
      (type) => !boardFieldSupportsOptions(type) && !boardFieldIsRelation(type)
    )
  )('refuses an option set on the %s field type', async (fieldType) => {
    const error = await captureError(() =>
      schemaService(seededDb(), 'schema').createField(
        tenantId,
        {
          entity_type_id: entityTypeId,
          key: `optioned_${fieldType}`,
          name: 'Optioned',
          field_type: fieldType,
          scope: 'object',
          options: [{ key: 'one', label: 'One' }],
        },
        human
      )
    )
    expect(error.message).toContain('options_unsupported_for_field_type')
  })

  it('accepts a status field only with a non-empty option set', async () => {
    const service = schemaService(seededDb(), 'schema')
    const empty = await captureError(() =>
      service.createField(
        tenantId,
        {
          entity_type_id: entityTypeId,
          key: 'lifecycle',
          name: 'Lifecycle',
          field_type: 'status',
          scope: 'object',
        },
        human
      )
    )
    expect(empty.code).toBe('BOARD_FIELD_RULE_VIOLATION')

    await expect(
      service.createField(
        tenantId,
        {
          entity_type_id: entityTypeId,
          key: 'lifecycle',
          name: 'Lifecycle',
          field_type: 'status',
          scope: 'object',
          options: [{ key: 'open', label: 'Open', is_default: true }],
        },
        human
      )
    ).resolves.toBeDefined()
  })
})

describe('BRD3 schema versioning', () => {
  it('bumps the entity type version by one and stamps introduced_in_schema_version', async () => {
    const db = seededDb()
    const result = await schemaService(db, 'schema').createField(
      tenantId,
      {
        entity_type_id: entityTypeId,
        key: 'amount',
        name: 'Amount',
        field_type: 'number',
        scope: 'object',
      },
      human
    )
    expect(result.entity_type.schema_version).toBe(2)
    expect(result.fields.find((field) => field.key === 'amount')).toMatchObject({
      introduced_in_schema_version: 2,
      retired_in_schema_version: null,
    })
  })

  it('retires a field at the next version and never reuses one', async () => {
    const db = seededDb()
    const service = schemaService(db, 'schema')
    const created = await service.createField(
      tenantId,
      {
        entity_type_id: entityTypeId,
        key: 'amount',
        name: 'Amount',
        field_type: 'number',
        scope: 'object',
      },
      human
    )
    const createdField = created.fields.find((field) => field.key === 'amount')
    const retired = await service.archiveField(tenantId, createdField!.id, human)
    expect(retired.entity_type.schema_version).toBe(3)
    expect(retired.fields.find((field) => field.key === 'amount')).toMatchObject({
      introduced_in_schema_version: 2,
      retired_in_schema_version: 3,
    })
    expect(retired.disclosure.retired_field_keys).toEqual(['amount'])
  })

  it('does not bump the version for a presentation-only entity type update', async () => {
    const db = seededDb()
    const result = await schemaService(db, 'schema').updateEntityType(
      tenantId,
      entityTypeId,
      { name_singular: 'Opportunity', icon: 'target' },
      human
    )
    expect(result.entity_type.schema_version).toBe(1)
    expect(result.entity_type).toMatchObject({ name_singular: 'Opportunity', icon: 'target' })
  })

  it('refuses the write when the version moved under it', async () => {
    const db = seededDb()
    const service = schemaService(db, 'schema')
    // Simulate a concurrent bump landing between the FOR UPDATE read and the guarded update.
    const original = db.updateTable.bind(db)
    let intercepted = false
    ;(db as { updateTable: unknown }).updateTable = (table: string) => {
      if (table === 'entity_type_definition' && !intercepted) {
        intercepted = true
        const row = db.tables.entity_type_definition?.[0]
        if (row) row.schema_version = 99
      }
      return original(table)
    }
    const error = await captureError(() =>
      service.createField(
        tenantId,
        {
          entity_type_id: entityTypeId,
          key: 'amount',
          name: 'Amount',
          field_type: 'number',
          scope: 'object',
        },
        human
      )
    )
    expect(error.code).toBe('CONFLICT')
    // One transaction: the field insert that preceded the failed bump is rolled back with it.
    expect(db.tables.entity_field_definition).toHaveLength(1)
  })
})

describe('BRD3 native adapter fields are not tenant-writable', () => {
  const systemFieldId = '88888888-8888-4888-8888-888888888888'

  function withSystemField(): FakeDb {
    return new FakeDb({
      rows: {
        entity_type_definition: [
          entityTypeRow({
            entity_kind: 'system',
            backing_type: 'native_table',
            backing_object_type: 'contact',
            backing_table: 'public.contact',
          }),
        ],
        entity_field_definition: [
          fieldRow({
            id: systemFieldId,
            key: 'full_name',
            name: 'Full name',
            field_type: 'text',
            is_system: true,
            native_column: 'full_name',
          }),
        ],
      },
    })
  }

  it('accepts only name and sort_order on a native field', async () => {
    const service = schemaService(withSystemField(), 'schema')
    await expect(
      service.updateField(tenantId, systemFieldId, { name: 'Name', sort_order: 3 }, human)
    ).resolves.toBeDefined()

    const refused = await captureError(() =>
      service.updateField(tenantId, systemFieldId, { is_required: true }, human)
    )
    expect(refused.code).toBe('POLICY_VIOLATION')
    expect(refused.message).toContain('is_required')
  })

  it('refuses to retire a native field or give it an option set', async () => {
    const service = schemaService(withSystemField(), 'schema')
    expect(
      (await captureError(() => service.archiveField(tenantId, systemFieldId, human))).code
    ).toBe('POLICY_VIOLATION')
    expect(
      (
        await captureError(() =>
          service.replaceFieldOptions(tenantId, systemFieldId, [{ key: 'a', label: 'A' }], human)
        )
      ).code
    ).toBe('POLICY_VIOLATION')
  })

  it('never mints an is_system field through the governed create path', async () => {
    const db = seededDb()
    await schemaService(db, 'schema').createField(
      tenantId,
      {
        entity_type_id: entityTypeId,
        key: 'amount',
        name: 'Amount',
        field_type: 'number',
        scope: 'object',
        // `is_system` and `native_column` are not inputs at all; a caller that forces them through
        // an unchecked cast still gets a tenant-owned field.
        ...({ is_system: true, native_column: 'amount' } as Record<string, unknown>),
      },
      human
    )
    const inserted = db.writes.find(
      (write) => write.op === 'insert' && write.table === 'entity_field_definition'
    )
    expect(inserted?.values).toMatchObject({ is_system: false, native_column: null })
  })

  it('refuses to archive a system entity type', async () => {
    const error = await captureError(() =>
      schemaService(withSystemField(), 'schema').archiveEntityType(tenantId, entityTypeId, human)
    )
    expect(error.code).toBe('POLICY_VIOLATION')
  })
})

describe('BRD3 option set replacement', () => {
  it('upserts by stable key, archives what the replacement dropped, and bumps the version', async () => {
    const db = new FakeDb({
      rows: {
        entity_type_definition: [entityTypeRow({ schema_version: 2 })],
        entity_field_definition: [fieldRow({ field_type: 'select' })],
        entity_field_option: [
          {
            id: '99999999-9999-4999-8999-999999999999',
            tenant_id: tenantId,
            field_definition_id: fieldId,
            key: 'won',
            label: 'Won',
            color: null,
            sort_order: 0,
            is_default: true,
            archived_at: null,
          },
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            tenant_id: tenantId,
            field_definition_id: fieldId,
            key: 'lost',
            label: 'Lost',
            color: null,
            sort_order: 1,
            is_default: false,
            archived_at: null,
          },
        ],
      },
    })
    const result = await schemaService(db, 'schema').replaceFieldOptions(
      tenantId,
      fieldId,
      [
        { key: 'won', label: 'Closed won', is_default: true },
        { key: 'stalled', label: 'Stalled' },
      ],
      human
    )
    expect(result.entity_type.schema_version).toBe(3)
    const options = result.fields[0]?.options ?? []
    expect(options.map((option) => option.key).sort()).toEqual(['lost', 'stalled', 'won'])
    expect(options.find((option) => option.key === 'won')).toMatchObject({
      label: 'Closed won',
      is_default: true,
      archived_at: null,
    })
    // The dropped option keeps its identity so a value row that still points at it stays valid.
    expect(options.find((option) => option.key === 'lost')?.archived_at).not.toBeNull()
    expect(options.find((option) => option.key === 'lost')?.is_default).toBe(false)
    expect(db.transactionCount).toBe(1)
    expect(db.writes.every((write) => write.inTransaction)).toBe(true)
  })

  it('refuses two options with the same key and two defaults', async () => {
    const service = schemaService(
      new FakeDb({
        rows: {
          entity_type_definition: [entityTypeRow()],
          entity_field_definition: [fieldRow({ field_type: 'multi_select' })],
        },
      }),
      'schema'
    )
    expect(
      (
        await captureError(() =>
          service.replaceFieldOptions(
            tenantId,
            fieldId,
            [
              { key: 'a', label: 'A' },
              { key: 'a', label: 'A again' },
            ],
            human
          )
        )
      ).code
    ).toBe('CONFLICT')
    expect(
      (
        await captureError(() =>
          service.replaceFieldOptions(
            tenantId,
            fieldId,
            [
              { key: 'a', label: 'A', is_default: true },
              { key: 'b', label: 'B', is_default: true },
            ],
            human
          )
        )
      ).code
    ).toBe('BOARD_FIELD_RULE_VIOLATION')
  })

  it('refuses an option set on a field type that cannot own one', async () => {
    const service = schemaService(
      new FakeDb({
        rows: {
          entity_type_definition: [entityTypeRow()],
          entity_field_definition: [fieldRow({ field_type: 'number' })],
        },
      }),
      'schema'
    )
    const error = await captureError(() =>
      service.replaceFieldOptions(tenantId, fieldId, [{ key: 'a', label: 'A' }], human)
    )
    expect(error.message).toContain('options_unsupported_for_field_type')
  })
})

describe('BRD3 Board-local field definitions do not leak between Boards', () => {
  const otherBoardId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

  it('answers a Board read with object-scoped fields plus only that Board local fields', async () => {
    const db = new FakeDb({
      rows: {
        entity_type_definition: [entityTypeRow()],
        entity_field_definition: [
          fieldRow({ id: fieldId, key: 'object_field', board_id: null }),
          fieldRow({
            id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            key: 'board_a_field',
            board_id: boardId,
            scope: 'board_membership',
          }),
          fieldRow({
            id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
            key: 'board_b_field',
            board_id: otherBoardId,
            scope: 'board_membership',
          }),
        ],
      },
    })
    const response = await schemaService(db, 'read_only').readSchema({ tenantId, boardId })
    expect(response.board_id).toBe(boardId)
    expect(response.entity_types[0]?.fields.map((field) => field.key).sort()).toEqual([
      'board_a_field',
      'object_field',
    ])
  })

  it('answers an unscoped read with object-scoped fields only', async () => {
    const db = new FakeDb({
      rows: {
        entity_type_definition: [entityTypeRow()],
        entity_field_definition: [
          fieldRow({ id: fieldId, key: 'object_field', board_id: null }),
          fieldRow({
            id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            key: 'board_a_field',
            board_id: boardId,
            scope: 'board_membership',
          }),
        ],
      },
    })
    const response = await schemaService(db, 'read_only').readSchema({ tenantId })
    expect(response.entity_types[0]?.fields.map((field) => field.key)).toEqual(['object_field'])
  })
})
