import { describe, expect, it } from 'vitest'
import { EntitySchemaService } from '../../services/EntitySchemaService'
import {
  EntityValueService,
  type CreateRecordInput,
  type RecordBoardMembershipPort,
} from '../../services/EntityValueService'
import { BRD3_TABLES, FakeDb, type FakeRow } from './brd3-entity-schema-fake-db'

/**
 * BRD-M03 `criterion:edd5570a-75fc-4a88-920a-a139c77541b4` — create-with-values/membership commits
 * as one transaction or leaves no record, `object_ref`, value or membership residue.
 *
 * The in-memory double stores rows and restores its snapshot on a thrown transaction, so "nothing
 * left" is asserted against the tables, not against a mock's call list. The record's `object_ref`
 * comes from an `afterInsert` stand-in for `custom_entity_record_maintain_object_ref`, and the
 * membership from a port that writes the `board_membership` row the real service would. What the
 * double cannot run — the real triggers, the composite keys, a real rollback — is proved against
 * PostgreSQL in `brd3-atomic-record-create.integration.spec.ts`.
 */

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e'
const userId = '22222222-2222-4222-8222-222222222222'
const entityTypeId = '55555555-5555-4555-8555-555555555555'
const otherEntityTypeId = '5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e'
const textFieldId = '66666666-6666-4666-8666-666666666601'
const statusFieldId = '66666666-6666-4666-8666-666666666602'
const contactFieldId = '66666666-6666-4666-8666-666666666603'
const localFieldId = '66666666-6666-4666-8666-666666666604'
const systemFieldId = '66666666-6666-4666-8666-666666666605'
const formulaFieldId = '66666666-6666-4666-8666-666666666606'
const foreignFieldId = '66666666-6666-4666-8666-666666666607'
const otherTypeFieldId = '66666666-6666-4666-8666-666666666608'
const targetRefId = '99999999-9999-4999-8999-999999999999'
const foreignRefId = '9f9f9f9f-9f9f-4f9f-8f9f-9f9f9f9f9f9f'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherBoardId = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'
const foreignBoardId = 'afafafaf-afaf-4faf-8faf-afafafafafaf'

const actor = { type: 'user', id: userId } as const

function field(id: string, overrides: FakeRow = {}): FakeRow {
  return {
    id,
    tenant_id: tenantId,
    entity_type_id: entityTypeId,
    board_id: null,
    key: `field_${id.slice(-2)}`,
    name: `Field ${id.slice(-2)}`,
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

const baseFields = (): FakeRow[] => [
  field(textFieldId, { key: 'account_name' }),
  field(statusFieldId, { key: 'status', field_type: 'select' }),
  field(contactFieldId, { key: 'contact', field_type: 'relation' }),
  field(localFieldId, { key: 'lane', scope: 'board_membership', board_id: boardId }),
  field(systemFieldId, { key: 'native_title', is_system: true, native_column: 'title' }),
  field(formulaFieldId, { key: 'score', field_type: 'formula' }),
  field(foreignFieldId, { key: 'foreign', tenant_id: otherTenantId }),
  field(otherTypeFieldId, { key: 'other_type', entity_type_id: otherEntityTypeId }),
]

interface HarnessOptions {
  readonly fields?: FakeRow[]
  /** Emulate the `object_ref` trigger. False models a database without it. */
  readonly refTrigger?: boolean
  readonly membershipMode?: boolean
  /** Make the membership write fail the way `board_membership_validate_object_ref` does. */
  readonly membershipRefused?: boolean
}

function harness(options: HarnessOptions = {}) {
  let refSeq = 0
  const db = new FakeDb({
    presentTables: BRD3_TABLES,
    rows: {
      entity_type_definition: [
        {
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
        },
        {
          id: otherEntityTypeId,
          tenant_id: tenantId,
          key: 'contact',
          entity_kind: 'custom',
          backing_object_type: null,
          status: 'active',
        },
      ],
      entity_field_definition: options.fields ?? baseFields(),
      entity_field_option: [
        {
          id: 'op000000-0000-4000-8000-000000000001',
          tenant_id: tenantId,
          field_definition_id: statusFieldId,
          key: 'open',
          archived_at: null,
        },
      ],
      object_ref: [
        {
          id: targetRefId,
          tenant_id: tenantId,
          object_type: 'custom_entity_record',
          object_id: 'c0000000-0000-4000-8000-000000000001',
          entity_type_definition_id: otherEntityTypeId,
          deleted_at: null,
        },
        {
          id: foreignRefId,
          tenant_id: otherTenantId,
          object_type: 'custom_entity_record',
          object_id: 'c0000000-0000-4000-8000-000000000002',
          entity_type_definition_id: null,
          deleted_at: null,
        },
      ],
      task_board: [
        { id: boardId, tenant_id: tenantId, archived_at: null },
        { id: otherBoardId, tenant_id: tenantId, archived_at: null },
        { id: foreignBoardId, tenant_id: otherTenantId, archived_at: null },
      ],
    },
    afterInsert: (table, row, fake) => {
      if (table !== 'custom_entity_record' || options.refTrigger === false) return
      refSeq += 1
      fake.tables.object_ref.push({
        id: `e0000000-0000-4000-8000-00000000000${refSeq}`,
        tenant_id: row.tenant_id,
        object_type: 'custom_entity_record',
        object_id: row.id,
        entity_type_definition_id: row.entity_type_id,
        deleted_at: null,
      })
    },
  })
  const membershipCalls: unknown[] = []
  const membership: RecordBoardMembershipPort = {
    allowsExplicitMembershipMutations: options.membershipMode ?? true,
    async syncObjectContentFilters() {},
    async includeObjectInTransaction(executor, input) {
      membershipCalls.push(input)
      if (options.membershipRefused) {
        throw Object.assign(
          new Error(
            'Board membership requires an active tenant-qualified Task or custom entity object_ref'
          ),
          { code: '23514' }
        )
      }
      const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01'
      await (executor as unknown as FakeDb)
        .insertInto('board_membership')
        .values({
          id,
          tenant_id: input.tenantId,
          board_id: input.boardId,
          object_ref_id: input.objectRefId,
          is_active: true,
        })
        .execute()
      return { membership_id: id, is_active: true }
    },
  }
  const service = new EntityValueService(db as never, 'schema', Date.now, membership, {
    logMutation: async () => {},
  })
  return { db, service, membershipCalls }
}

async function rejection(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise
  } catch (error) {
    const failure = error as { code?: string; message?: string }
    if (failure.code === undefined) throw error
    return { code: failure.code, message: failure.message ?? '' }
  }
  throw new Error('expected a rejection')
}

const TOUCHED = [
  'custom_entity_record',
  'object_ref',
  'entity_field_value',
  'entity_field_value_option',
  'board_membership',
  'board_membership_field_value',
  'object_relationship',
] as const

function census(db: FakeDb): Record<string, number> {
  return Object.fromEntries(TOUCHED.map((table) => [table, db.tables[table]?.length ?? 0]))
}

function create(overrides: Partial<CreateRecordInput> = {}): CreateRecordInput {
  return { entity_type_id: entityTypeId, title: 'Invoice 0001', ...overrides }
}

const fullInput = (): CreateRecordInput =>
  create({
    initial_values: [
      { field: { scope: 'object', field_id: textFieldId }, value: { text: 'ACME' } },
      { field: { scope: 'object', field_id: statusFieldId }, value: { option_key: 'open' } },
      { field: { scope: 'board_membership', field_id: localFieldId }, value: { text: 'Now' } },
    ],
    initial_relations: [
      {
        field: { scope: 'object', field_id: contactFieldId },
        target_object_ref_ids: [targetRefId],
      },
    ],
    board_id: boardId,
  })

describe('boards.records.create — atomic create with values, relations and membership', () => {
  it('writes record, object_ref, values, edge and membership in one transaction', async () => {
    const { db, service, membershipCalls } = harness()
    const before = census(db)
    const result = await service.createRecord(tenantId, fullInput(), actor)

    expect(db.transactionCount).toBe(1)
    expect(db.writes.every((write) => write.inTransaction)).toBe(true)
    expect(census(db)).toEqual({
      ...before,
      custom_entity_record: 1,
      object_ref: before.object_ref + 1,
      entity_field_value: 2,
      board_membership: 1,
      board_membership_field_value: 1,
      object_relationship: 1,
    })

    const ref = result.object_ref_id
    expect(result.object_ref_present).toBe(true)
    expect(ref).toEqual(expect.any(String))
    expect(db.tables.entity_field_value.every((row) => row.object_ref_id === ref)).toBe(true)
    expect(db.tables.object_relationship[0]).toMatchObject({
      source_object_ref_id: ref,
      target_object_ref_id: targetRefId,
      entity_field_definition_id: contactFieldId,
    })
    // A single select stores its option on the value row itself, as `boards.values.set` does.
    expect(
      db.tables.entity_field_value.find((row) => row.field_definition_id === statusFieldId)
    ).toMatchObject({ option_id: 'op000000-0000-4000-8000-000000000001' })
    expect(membershipCalls).toEqual([{ tenantId, boardId, objectRefId: ref, createdBy: userId }])
    expect(db.tables.board_membership_field_value[0]).toMatchObject({
      board_id: boardId,
      board_membership_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01',
      field_definition_id: localFieldId,
      value_text: 'Now',
    })

    expect(result.initial).toEqual({
      values: [
        expect.objectContaining({ scope: 'object', field_key: 'account_name', outcome: 'set' }),
        expect.objectContaining({ scope: 'object', field_key: 'status', outcome: 'set' }),
        expect.objectContaining({ scope: 'board_membership', field_key: 'lane', outcome: 'set' }),
      ],
      relations: [
        expect.objectContaining({
          field_key: 'contact',
          added: 1,
          target_object_ref_ids: [targetRefId],
        }),
      ],
      defaulted_field_keys: [],
      membership: {
        board_id: boardId,
        board_membership_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01',
        is_active: true,
      },
    })
  })

  it('rolls everything back when one value is invalid, even after the others were written', async () => {
    const { db, service } = harness()
    const before = census(db)
    const input = fullInput()
    const failure = await rejection(
      service.createRecord(
        tenantId,
        {
          ...input,
          initial_values: [
            ...(input.initial_values ?? []).slice(0, 2),
            // Valid shape on the wire, wrong member for a text field: the frozen storage table
            // refuses it only after the record and two values exist inside the transaction.
            { field: { scope: 'board_membership', field_id: localFieldId }, value: { number: 7 } },
          ],
        },
        actor
      )
    )
    expect(failure.code).toBe('BOARD_VALUE_RULE_VIOLATION')
    expect(db.rolledBack).toBe(1)
    expect(census(db)).toEqual(before)
  })

  it('rolls back an unknown option, leaving no record and no object_ref', async () => {
    const { db, service } = harness()
    const before = census(db)
    const failure = await rejection(
      service.createRecord(
        tenantId,
        create({
          initial_values: [
            { field: { scope: 'object', field_id: textFieldId }, value: { text: 'ACME' } },
            { field: { scope: 'object', field_id: statusFieldId }, value: { option_key: 'gone' } },
          ],
        }),
        actor
      )
    )
    expect(failure.code).toBe('BOARD_VALUE_RULE_VIOLATION')
    expect(failure.message).toContain('option_not_found_for_field')
    expect(census(db)).toEqual(before)
  })

  it('rolls back the membership when the database refuses it', async () => {
    const { db, service } = harness({ membershipRefused: true })
    const before = census(db)
    const failure = await rejection(service.createRecord(tenantId, fullInput(), actor))
    expect(failure.code).toBe('BOARD_MEMBERSHIP_REFUSED')
    expect(failure.message).toContain('Task or custom entity object_ref')
    expect(census(db)).toEqual(before)
  })

  it('refuses non-writable fields through the value path’s own rules, with no residue', async () => {
    for (const fieldId of [systemFieldId, formulaFieldId, contactFieldId]) {
      const { db, service } = harness()
      const before = census(db)
      const failure = await rejection(
        service.createRecord(
          tenantId,
          create({
            initial_values: [
              { field: { scope: 'object', field_id: fieldId }, value: { text: 'x' } },
            ],
          }),
          actor
        )
      )
      expect(failure.code, fieldId).toBe('BOARD_VALUE_RULE_VIOLATION')
      expect(census(db), fieldId).toEqual(before)
    }
  })

  it('answers a cross-tenant field and a cross-tenant Board with NOT_FOUND and writes nothing', async () => {
    const foreignField = harness()
    const beforeField = census(foreignField.db)
    expect(
      (
        await rejection(
          foreignField.service.createRecord(
            tenantId,
            create({
              initial_values: [
                { field: { scope: 'object', field_id: foreignFieldId }, value: { text: 'x' } },
              ],
            }),
            actor
          )
        )
      ).code
    ).toBe('NOT_FOUND')
    expect(census(foreignField.db)).toEqual(beforeField)

    const foreignBoard = harness()
    const beforeBoard = census(foreignBoard.db)
    expect(
      (
        await rejection(
          foreignBoard.service.createRecord(tenantId, create({ board_id: foreignBoardId }), actor)
        )
      ).code
    ).toBe('NOT_FOUND')
    expect(census(foreignBoard.db)).toEqual(beforeBoard)
    expect(foreignBoard.db.writes).toEqual([])
  })

  it('refuses a cross-tenant relation target and a field of another entity type', async () => {
    const relation = harness()
    const before = census(relation.db)
    const target = await rejection(
      relation.service.createRecord(
        tenantId,
        create({
          initial_relations: [
            {
              field: { scope: 'object', field_id: contactFieldId },
              target_object_ref_ids: [foreignRefId],
            },
          ],
        }),
        actor
      )
    )
    expect(target.message).toContain('relation_target_not_in_tenant')
    expect(census(relation.db)).toEqual(before)

    const mismatch = harness()
    const failure = await rejection(
      mismatch.service.createRecord(
        tenantId,
        create({
          initial_values: [
            { field: { scope: 'object', field_id: otherTypeFieldId }, value: { text: 'x' } },
          ],
        }),
        actor
      )
    )
    expect(failure.message).toContain('field_entity_type_mismatch')
    expect(mismatch.db.tables.custom_entity_record).toEqual([])
  })

  it('refuses a Board-local value for another Board’s field', async () => {
    const { db, service } = harness()
    const before = census(db)
    const failure = await rejection(
      service.createRecord(
        tenantId,
        create({
          board_id: otherBoardId,
          initial_values: [
            { field: { scope: 'board_membership', field_id: localFieldId }, value: { text: 'x' } },
          ],
        }),
        actor
      )
    )
    expect(failure.message).toContain('field_board_mismatch')
    expect(census(db)).toEqual(before)
  })

  it('refuses a missing object_ref and keeps no record', async () => {
    const { db, service } = harness({ refTrigger: false })
    const before = census(db)
    const failure = await rejection(
      service.createRecord(
        tenantId,
        create({
          initial_values: [
            { field: { scope: 'object', field_id: textFieldId }, value: { text: 'x' } },
          ],
        }),
        actor
      )
    )
    expect(failure.code).toBe('BOARD_RECORD_IDENTITY_MISSING')
    expect(db.rolledBack).toBe(1)
    expect(census(db)).toEqual(before)
  })
})

describe('boards.records.create — required fields and defaults', () => {
  const requiredText = () => field(textFieldId, { key: 'account_name', is_required: true })
  const requiredRelation = () =>
    field(contactFieldId, { key: 'contact', field_type: 'relation', is_required: true })

  it('lets a bare create through on a type with required fields, writing only the record', async () => {
    // Binding decision: a legacy client sends no values, so a bare create enforces
    // no required field and stays byte-identical.
    const { db, service } = harness({ fields: [requiredText(), requiredRelation()] })
    const result = await service.createRecord(tenantId, create(), actor)
    expect('initial' in result).toBe(false)
    expect(db.writes.map((write) => `${write.op}:${write.table}`)).toEqual([
      'insert:custom_entity_record',
    ])
  })

  it('refuses the same create once it opts in with initial_values: [], before writing anything', async () => {
    const { db, service } = harness({ fields: [requiredText(), requiredRelation()] })
    const failure = await rejection(
      service.createRecord(tenantId, create({ initial_values: [] }), actor)
    )
    expect(failure.code).toBe('BOARD_REQUIRED_FIELD_MISSING')
    expect(failure.message).toContain('account_name')
    expect(failure.message).toContain('contact')
    expect(db.writes).toEqual([])
  })

  it('accepts the same create once the required value and target are named', async () => {
    const { db, service } = harness({ fields: [requiredText(), requiredRelation()] })
    const result = await service.createRecord(
      tenantId,
      create({
        initial_values: [
          { field: { scope: 'object', field_id: textFieldId }, value: { text: 'A' } },
        ],
        initial_relations: [
          {
            field: { scope: 'object', field_id: contactFieldId },
            target_object_ref_ids: [targetRefId],
          },
        ],
      }),
      actor
    )
    expect(result.initial?.values).toHaveLength(1)
    expect(db.tables.object_relationship).toHaveLength(1)
  })

  it('refuses an empty target set for a required relation', async () => {
    const { db, service } = harness({ fields: [requiredRelation()] })
    const failure = await rejection(
      service.createRecord(
        tenantId,
        create({
          initial_relations: [
            { field: { scope: 'object', field_id: contactFieldId }, target_object_ref_ids: [] },
          ],
        }),
        actor
      )
    )
    expect(failure.code).toBe('BOARD_REQUIRED_FIELD_MISSING')
    expect(db.writes).toEqual([])
  })

  it('satisfies a required field from its stored default and says so', async () => {
    const { db, service } = harness({
      fields: [
        field(textFieldId, {
          key: 'account_name',
          is_required: true,
          default_value: { text: 'Unassigned' },
        }),
      ],
    })
    const result = await service.createRecord(tenantId, create({ initial_values: [] }), actor)
    expect(result.initial?.defaulted_field_keys).toEqual(['account_name'])
    expect(db.tables.entity_field_value[0]).toMatchObject({ value_text: 'Unassigned' })
  })

  it('never defaults a field the caller named', async () => {
    const { db, service } = harness({
      fields: [field(textFieldId, { key: 'account_name', default_value: { text: 'Unassigned' } })],
    })
    const result = await service.createRecord(
      tenantId,
      create({
        initial_values: [
          { field: { scope: 'object', field_id: textFieldId }, value: { text: 'ACME' } },
        ],
      }),
      actor
    )
    expect(result.initial?.defaulted_field_keys).toEqual([])
    expect(db.tables.entity_field_value).toHaveLength(1)
    expect(db.tables.entity_field_value[0]).toMatchObject({ value_text: 'ACME' })
  })

  it('refuses a stored default that is not a value write, and one the storage table forbids', async () => {
    const malformed = harness({
      fields: [field(textFieldId, { key: 'account_name', default_value: 'Unassigned' })],
    })
    expect(
      (
        await rejection(
          malformed.service.createRecord(tenantId, create({ initial_values: [] }), actor)
        )
      ).code
    ).toBe('BOARD_FIELD_DEFAULT_INVALID')
    expect(malformed.db.writes).toEqual([])

    const wrongMember = harness({
      fields: [field(textFieldId, { key: 'account_name', default_value: { number: 3 } })],
    })
    const before = census(wrongMember.db)
    expect(
      (
        await rejection(
          wrongMember.service.createRecord(tenantId, create({ initial_values: [] }), actor)
        )
      ).code
    ).toBe('BOARD_VALUE_RULE_VIOLATION')
    expect(census(wrongMember.db)).toEqual(before)
  })
})

describe('boards.records.create — gates and backward compatibility', () => {
  it('refuses a membership target when membership mutations are disabled, before a transaction', async () => {
    const { db, service } = harness({ membershipMode: false })
    expect(
      (await rejection(service.createRecord(tenantId, create({ board_id: boardId }), actor))).code
    ).toBe('FEATURE_DISABLED')
    expect(db.transactionCount).toBe(0)
  })

  it('refuses a Board-local value without a membership target, and a field named twice', async () => {
    const { db, service } = harness()
    expect(
      (
        await rejection(
          service.createRecord(
            tenantId,
            create({
              initial_values: [
                {
                  field: { scope: 'board_membership', field_id: localFieldId },
                  value: { text: 'x' },
                },
              ],
            }),
            actor
          )
        )
      ).message
    ).toContain('field_scope_mismatch')
    expect(
      (
        await rejection(
          service.createRecord(
            tenantId,
            create({
              initial_values: [
                { field: { scope: 'object', field_id: textFieldId }, value: { text: 'a' } },
                { field: { scope: 'object', field_id: textFieldId }, value: { text: 'b' } },
              ],
            }),
            actor
          )
        )
      ).code
    ).toBe('VALIDATION_ERROR')
    expect(db.transactionCount).toBe(0)
  })

  it('keeps the bare create shape and its record CAS token', async () => {
    const { db, service } = harness({ refTrigger: false })
    const result = await service.createRecord(tenantId, create({ canonical_key: 'inv-1' }), actor)
    expect(Object.keys(result)).toEqual([
      'record',
      'object_ref_present',
      'object_ref_id',
      'storage_present',
      'mode',
    ])
    expect('initial' in result).toBe(false)
    expect(JSON.stringify(result)).toBe(
      JSON.stringify({
        record: {
          id: db.tables.custom_entity_record[0]?.id,
          entity_type_id: entityTypeId,
          title: 'Invoice 0001',
          canonical_key: 'inv-1',
          created_by_type: 'user',
          created_by_id: userId,
          record_version: '1',
          archived_at: null,
        },
        object_ref_present: false,
        object_ref_id: null,
        storage_present: true,
        mode: 'schema',
      })
    )
    // Unchanged writes too: the record row and nothing else.
    expect(db.writes.map((write) => write.table)).toEqual(['custom_entity_record'])
  })

  it('answers an explicitly empty request in the new shape without writing anything else', async () => {
    const { db, service } = harness()
    const result = await service.createRecord(
      tenantId,
      create({ initial_values: [], initial_relations: [] }),
      actor
    )
    expect(result.initial).toEqual({
      values: [],
      relations: [],
      defaulted_field_keys: [],
      membership: null,
    })
    expect(db.writes.map((write) => write.table)).toEqual(['custom_entity_record'])
  })
})

describe('boards.records.create — the title field and bare-create defaults (review F1/N1/N2)', () => {
  const schema = (db: FakeDb) => new EntitySchemaService(db as never, 'schema')

  async function governedType(db: FakeDb) {
    const created = await schema(db).createEntityType(
      tenantId,
      { key: 'deal', name_singular: 'Deal', name_plural: 'Deals' },
      actor
    )
    const typeId = created.entity_type.id
    const titleFieldId = db.tables.entity_type_definition.find((row) => row.id === typeId)
      ?.title_field_id as string
    return { typeId, titleFieldId }
  }

  it('creates a bare record on a governed type whose required title field comes from title', async () => {
    const { db, service } = harness()
    const { typeId, titleFieldId } = await governedType(db)
    expect(db.tables.entity_field_definition.find((row) => row.id === titleFieldId)).toMatchObject({
      is_required: true,
      field_type: 'text',
      default_value: null,
    })
    const writesBefore = db.writes.length

    const result = await service.createRecord(
      tenantId,
      { entity_type_id: typeId, title: 'Big deal' },
      actor
    )
    expect(Object.keys(result)).toEqual([
      'record',
      'object_ref_present',
      'object_ref_id',
      'storage_present',
      'mode',
    ])
    expect(result.record.title).toBe('Big deal')
    // The title lives on the record row only; no value row is written for the title field.
    expect(db.writes.slice(writesBefore).map((write) => write.table)).toEqual([
      'custom_entity_record',
    ])
    expect(db.tables.entity_field_value).toEqual([])
  })

  it('satisfies the title field in a create with initial values too, without a value row for it', async () => {
    const { db, service } = harness()
    const { typeId } = await governedType(db)
    await schema(db).createField(
      tenantId,
      {
        entity_type_id: typeId,
        key: 'amount',
        name: 'Amount',
        field_type: 'number',
        scope: 'object',
      },
      actor
    )
    const amountId = db.tables.entity_field_definition.find(
      (row) => row.entity_type_id === typeId && row.key === 'amount'
    )?.id as string
    const result = await service.createRecord(
      tenantId,
      {
        entity_type_id: typeId,
        title: 'Big deal',
        initial_values: [{ field: { scope: 'object', field_id: amountId }, value: { number: 5 } }],
      },
      actor
    )
    expect(result.initial?.values.map((value) => value.field_key)).toEqual(['amount'])
    expect(db.tables.entity_field_value).toHaveLength(1)
  })

  it('refuses the title field named as an initial value, with no residue', async () => {
    const { db, service } = harness()
    const { typeId, titleFieldId } = await governedType(db)
    const before = census(db)
    const failure = await rejection(
      service.createRecord(
        tenantId,
        {
          entity_type_id: typeId,
          title: 'Big deal',
          initial_values: [
            { field: { scope: 'object', field_id: titleFieldId }, value: { text: 'Other' } },
          ],
        },
        actor
      )
    )
    expect(failure.code).toBe('VALIDATION_ERROR')
    expect(failure.message).toContain('title field')
    expect(census(db)).toEqual(before)
  })

  it('applies no stored default to a bare create, and applies it once the create opts in', async () => {
    const withDefault = () => [
      field(textFieldId, { key: 'account_name', default_value: { text: 'Unassigned' } }),
    ]
    const bare = harness({ fields: withDefault() })
    const result = await bare.service.createRecord(tenantId, create(), actor)
    expect('initial' in result).toBe(false)
    expect(bare.db.writes.map((write) => write.table)).toEqual(['custom_entity_record'])

    const optedIn = harness({ fields: withDefault() })
    const opted = await optedIn.service.createRecord(
      tenantId,
      create({ initial_values: [] }),
      actor
    )
    expect(opted.initial?.defaulted_field_keys).toEqual(['account_name'])
    expect(optedIn.db.tables.entity_field_value[0]).toMatchObject({ value_text: 'Unassigned' })
  })

  it('reads the entity type FOR SHARE so a create serializes against schema writes', async () => {
    const { db, service } = harness()
    await service.createRecord(tenantId, create(), actor)
    const typeReads = db.reads.filter((read) => read.table === 'entity_type_definition')
    expect(typeReads[0]).toMatchObject({ forShare: true })
  })
})

describe('field default_value is judged when it is authored (review N1)', () => {
  const schema = (db: FakeDb) => new EntitySchemaService(db as never, 'schema')
  const createInput = (overrides: Record<string, unknown>) => ({
    entity_type_id: entityTypeId,
    key: 'priority',
    name: 'Priority',
    field_type: 'text' as const,
    scope: 'object' as const,
    ...overrides,
  })

  it.each([
    ['not a value write', { default_value: 'High' }],
    ['a member the wire does not declare', { default_value: { value_text: 'High' } }],
    ['a number on a text field', { default_value: { number: 3 } }],
    ['a relation field', { field_type: 'relation', default_value: { text: 'x' } }],
    ['a multi-select without option keys', { field_type: 'multi_select', default_value: {} }],
  ])('refuses a default that is %s', async (_label, overrides) => {
    const { db } = harness()
    const failure = await rejection(schema(db).createField(tenantId, createInput(overrides), actor))
    expect(failure.code).toBe('BOARD_FIELD_DEFAULT_INVALID')
    expect(db.writes).toEqual([])
  })

  it('refuses a default on a unique field, at create and by update in either order', async () => {
    const { db } = harness({
      fields: [
        field(textFieldId, { key: 'account_name', default_value: { text: 'Unassigned' } }),
        field(statusFieldId, { key: 'code', is_unique: true }),
      ],
    })
    expect(
      (
        await rejection(
          schema(db).createField(
            tenantId,
            createInput({ is_unique: true, default_value: { text: 'X' } }),
            actor
          )
        )
      ).code
    ).toBe('BOARD_FIELD_DEFAULT_ON_UNIQUE')
    expect(
      (await rejection(schema(db).updateField(tenantId, textFieldId, { is_unique: true }, actor)))
        .code
    ).toBe('BOARD_FIELD_DEFAULT_ON_UNIQUE')
    expect(
      (
        await rejection(
          schema(db).updateField(tenantId, statusFieldId, { default_value: { text: 'X' } }, actor)
        )
      ).code
    ).toBe('BOARD_FIELD_DEFAULT_ON_UNIQUE')
    expect(
      (
        await rejection(
          schema(db).updateField(tenantId, textFieldId, { default_value: { number: 1 } }, actor)
        )
      ).code
    ).toBe('BOARD_FIELD_DEFAULT_INVALID')
    expect(db.writes).toEqual([])
  })

  it('accepts a default that fits the field type, and a cleared default', async () => {
    const { db } = harness({ fields: [field(textFieldId, { key: 'account_name' })] })
    await schema(db).createField(
      tenantId,
      createInput({ field_type: 'number', default_value: { number: 3 } }),
      actor
    )
    await schema(db).updateField(tenantId, textFieldId, { default_value: { text: 'Open' } }, actor)
    await schema(db).updateField(tenantId, textFieldId, { default_value: null }, actor)
    expect(db.tables.entity_field_definition.find((row) => row.key === 'priority')).toMatchObject({
      default_value: { number: 3 },
    })
    expect(db.tables.entity_field_definition.find((row) => row.id === textFieldId)).toMatchObject({
      default_value: null,
    })
  })
})
