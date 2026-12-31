import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/database')>(),
  getDatabase: vi.fn(() => ({})),
}))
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
      SARA_BOARD_ENTITY_SCHEMA_MODE: 'legacy',
    },
  }
})
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../middleware/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({ traceId: 'brd3-entity-read' })),
}))

import {
  type BoardEntitySchemaResponse,
  type BoardEntityValuesResponse,
  BoardEntitySchemaReadSchema,
  BoardEntityValuesReadSchema,
  boardEntityReadInvariantViolations,
} from '@sara/contracts'
import { boardRoutesWithDependencies } from '../../routes/boards'
import { EntityValueService } from '../../services/EntityValueService'
import { OperationError } from '../../utils/errors'
import { BRD3_TABLES, FakeDb, type FakeRow } from './brd3-entity-schema-fake-db'

/**
 * BRD3 slice 7: the canonical `/api/boards` reads, and the disclosure surface that receives them.
 *
 * The eight BRD3 tables exist in no database — slice 4's migrations are blocked on an open owner
 * decision — so **every** one of these reads runs against absent storage in every environment
 * today, and `SARA_BOARD_ENTITY_SCHEMA_MODE` is pinned to `legacy` on top of that. That is not an
 * awkward corner to be tolerated: it is the case the surface has to get right, and the assertions
 * below are on the HTTP body a caller actually receives, not on a value a service returned to
 * itself.
 *
 * The property under test is the three-way distinction the frozen contract demands — *"so a
 * surface can distinguish empty from not-loaded from not-wired"* — measured as: no two of those
 * situations produce the same rendered body. Both poles, with the collapsed variants proven to
 * report exactly the pair they collapsed.
 */

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherBoardId = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'
const entityTypeId = '55555555-5555-4555-8555-555555555555'
const fieldId = '66666666-6666-4666-8666-666666666666'
const secondFieldId = '6e6e6e6e-6e6e-4e6e-8e6e-6e6e6e6e6e6e'
const objectRefId = '88888888-8888-4888-8888-888888888888'
const membershipId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const valueId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const optionId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const recordId = '77777777-7777-4777-8777-777777777777'
const taskId = '99999999-9999-4999-8999-999999999991'
const targetTaskId = '99999999-9999-4999-8999-999999999992'
const targetObjectRefId = '99999999-9999-4999-8999-999999999993'
const ownerPrivateTargetRefId = '99999999-9999-4999-8999-999999999994'
const hiddenTargetRefId = '99999999-9999-4999-8999-999999999995'
const foreignTargetRefId = '99999999-9999-4999-8999-999999999996'
const otherTenantId = '12121212-1212-4121-8121-121212121212'
const otherOwnerId = '13131313-1313-4131-8131-131313131313'
const otherMembershipId = '14141414-1414-4141-8141-141414141414'
const relationFieldId = '15151515-1515-4151-8151-151515151515'

// -------------------------------------------------------------------------------------------------
// Service-level reads
// -------------------------------------------------------------------------------------------------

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
    ...overrides,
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
    value_text: 'Contoso',
    value_number: null,
    value_boolean: null,
    value_date: null,
    value_datetime: null,
    value_date_end: null,
    value_json: null,
    option_id: null,
    updated_by: userId,
    created_at: new Date('2026-09-08T10:00:00.000Z'),
    updated_at: new Date('2026-09-08T10:00:00.000Z'),
    ...overrides,
  }
}

interface HarnessOptions {
  readonly fields?: FakeRow[]
  readonly options?: FakeRow[]
  readonly values?: FakeRow[]
  readonly membershipValues?: FakeRow[]
  readonly valueOptions?: FakeRow[]
  readonly membershipValueOptions?: FakeRow[]
  readonly refs?: FakeRow[]
  readonly types?: FakeRow[]
  readonly memberships?: FakeRow[]
  readonly tasks?: FakeRow[]
  readonly relationships?: FakeRow[]
  readonly presentTables?: readonly string[]
  readonly mode?: 'legacy' | 'read_only' | 'schema'
}

function harness(options: HarnessOptions = {}) {
  const db = new FakeDb({
    presentTables: options.presentTables ?? BRD3_TABLES,
    rows: {
      entity_type_definition: options.types ?? [entityType()],
      entity_field_definition: options.fields ?? [field()],
      entity_field_option: options.options ?? [],
      entity_field_value: options.values ?? [],
      entity_field_value_option: options.valueOptions ?? [],
      board_membership_field_value: options.membershipValues ?? [],
      board_membership_field_value_option: options.membershipValueOptions ?? [],
      custom_entity_record: [],
      object_ref: options.refs ?? [objectRef()],
      board_membership: options.memberships ?? [],
      task_board: [{ id: boardId, tenant_id: tenantId, archived_at: null }],
      task: options.tasks ?? [],
      object_relationship: options.relationships ?? [],
    },
  })
  return new EntityValueService(db as never, options.mode ?? 'read_only')
}

describe('BRD3 value reads name which "nothing here" they mean', () => {
  it('reports absent storage as absent, not as empty', async () => {
    const service = harness({ presentTables: [] })
    const read = await service.readObjectValues({ tenantId, objectRefId })
    expect(read.storage_present).toBe(false)
    expect(read.disclosure.unavailable_reason).toBe('schema_storage_absent')
    expect(read.values).toEqual([])
  })

  it('reports a partially applied migration set as absent storage', async () => {
    const service = harness({ presentTables: BRD3_TABLES.slice(0, 4) })
    const read = await service.readObjectValues({ tenantId, objectRefId })
    expect(read.storage_present).toBe(false)
  })

  it('reports an object reference that does not exist as subject_not_found', async () => {
    const service = harness({ refs: [] })
    const read = await service.readObjectValues({ tenantId, objectRefId })
    expect(read.storage_present).toBe(true)
    expect(read.disclosure).toMatchObject({
      subject_present: false,
      unavailable_reason: 'subject_not_found',
    })
  })

  it('reports a soft-deleted object reference as subject_not_found rather than as empty', async () => {
    const service = harness({ refs: [objectRef({ deleted_at: new Date() })] })
    const read = await service.readObjectValues({ tenantId, objectRefId })
    expect(read.disclosure.unavailable_reason).toBe('subject_not_found')
  })

  it('reports an object whose entity type never resolved as entity_type_unresolved', async () => {
    const service = harness({ types: [] })
    const read = await service.readObjectValues({ tenantId, objectRefId })
    expect(read.disclosure).toMatchObject({
      subject_present: true,
      entity_type_key: null,
      unavailable_reason: 'entity_type_unresolved',
    })
  })

  it('separates "no field can hold a value" from "no field holds one"', async () => {
    const noFields = await harness({ fields: [] }).readObjectValues({ tenantId, objectRefId })
    expect(noFields.disclosure).toMatchObject({
      field_count: 0,
      value_count: 0,
      unavailable_reason: 'no_value_carrying_fields',
    })

    const noValues = await harness().readObjectValues({ tenantId, objectRefId })
    expect(noValues.disclosure).toMatchObject({
      field_count: 1,
      value_count: 0,
      fields_without_value_keys: ['account_name'],
      unavailable_reason: null,
    })
  })

  it('excludes relation, computed and adapter-projected fields from the value-carrying count', async () => {
    const service = harness({
      fields: [
        field(),
        field({
          id: '11111111-2222-4333-8444-555555555551',
          key: 'linked',
          field_type: 'relation',
        }),
        field({ id: '11111111-2222-4333-8444-555555555552', key: 'total', field_type: 'formula' }),
        field({
          id: '11111111-2222-4333-8444-555555555553',
          key: 'title',
          is_system: true,
          native_column: 'title',
        }),
        field({
          id: '11111111-2222-4333-8444-555555555554',
          key: 'retired',
          retired_in_schema_version: 2,
        }),
      ],
    })
    const read = await service.readObjectValues({ tenantId, objectRefId })
    expect(read.disclosure.field_count).toBe(1)
    expect(read.disclosure.fields_without_value_keys).toEqual(['account_name'])
  })

  it('reads a stored value back in the write vocabulary, never as a column or an option id', async () => {
    const service = harness({ values: [valueRow()] })
    const read = await service.readObjectValues({ tenantId, objectRefId })
    expect(read.values).toEqual([
      {
        scope: 'object',
        field_id: fieldId,
        field_key: 'account_name',
        field_type: 'text',
        value_id: valueId,
        value: { text: 'Contoso' },
        option_keys: [],
        updated_at: '2026-09-08T10:00:00.000Z',
      },
    ])
    expect(read.disclosure).toMatchObject({ field_count: 1, value_count: 1 })
    expect(JSON.stringify(read.values)).not.toContain('value_text')
  })

  it('resolves a select value to its stable option key', async () => {
    const service = harness({
      fields: [field({ field_type: 'select' })],
      options: [{ id: optionId, tenant_id: tenantId, field_definition_id: fieldId, key: 'open' }],
      values: [valueRow({ field_type: 'select', value_text: null, option_id: optionId })],
    })
    const read = await service.readObjectValues({ tenantId, objectRefId })
    expect(read.values[0]?.value).toEqual({ option_key: 'open' })
    expect(read.values[0]?.option_keys).toEqual(['open'])
    expect(JSON.stringify(read.values)).not.toContain(optionId)
  })

  it('resolves a multi-select value from the child mapping, in mapping order', async () => {
    const secondOptionId = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1'
    const service = harness({
      fields: [field({ field_type: 'multi_select' })],
      options: [
        { id: optionId, tenant_id: tenantId, field_definition_id: fieldId, key: 'red' },
        { id: secondOptionId, tenant_id: tenantId, field_definition_id: fieldId, key: 'blue' },
      ],
      values: [valueRow({ field_type: 'multi_select', value_text: null })],
      valueOptions: [
        { tenant_id: tenantId, value_id: valueId, option_id: secondOptionId, sort_order: 1 },
        { tenant_id: tenantId, value_id: valueId, option_id: optionId, sort_order: 0 },
      ],
    })
    const read = await service.readObjectValues({ tenantId, objectRefId })
    expect(read.values[0]?.value).toEqual({ option_keys: ['red', 'blue'] })
  })

  it('reads a date back as a date and not as a timestamp', async () => {
    const service = harness({
      fields: [field({ field_type: 'date' })],
      values: [
        valueRow({
          field_type: 'date',
          value_text: null,
          value_date: new Date('2026-09-08T00:00:00.000Z'),
        }),
      ],
    })
    const read = await service.readObjectValues({ tenantId, objectRefId })
    expect(read.values[0]?.value).toEqual({ date: '2026-09-08' })
  })

  it('reads visible Task relation targets, including a valid cross-Board target', async () => {
    const service = harness({
      types: [
        entityType({
          key: 'task',
          entity_kind: 'system',
          backing_type: 'native_table',
          backing_object_type: 'task',
        }),
      ],
      fields: [
        field({
          id: relationFieldId,
          key: 'related_tasks',
          field_type: 'relation',
          config_json: { target_entity_type_keys: ['task'] },
        }),
      ],
      refs: [
        objectRef({
          object_type: 'task',
          object_id: taskId,
          entity_type_definition_id: null,
        }),
        objectRef({
          id: targetObjectRefId,
          object_type: 'task',
          object_id: targetTaskId,
          visibility_scope: 'tenant',
        }),
        objectRef({
          id: ownerPrivateTargetRefId,
          object_type: 'task',
          object_id: '99999999-9999-4999-8999-999999999997',
          visibility_scope: 'private',
          owner_user_id: userId,
        }),
        objectRef({
          id: hiddenTargetRefId,
          object_type: 'task',
          object_id: '99999999-9999-4999-8999-999999999998',
          visibility_scope: 'private',
          owner_user_id: otherOwnerId,
        }),
        objectRef({
          id: foreignTargetRefId,
          tenant_id: otherTenantId,
          object_type: 'task',
          object_id: '99999999-9999-4999-8999-999999999999',
          visibility_scope: 'tenant',
        }),
      ],
      tasks: [
        { id: taskId, tenant_id: tenantId, title: 'Source task', deleted_at: null },
        { id: targetTaskId, tenant_id: tenantId, title: 'Cross-Board target', deleted_at: null },
        {
          id: '99999999-9999-4999-8999-999999999997',
          tenant_id: tenantId,
          title: 'Owner-private target',
          deleted_at: null,
        },
        {
          id: '99999999-9999-4999-8999-999999999998',
          tenant_id: tenantId,
          title: 'Hidden target',
          deleted_at: null,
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
        {
          id: otherMembershipId,
          tenant_id: tenantId,
          board_id: otherBoardId,
          object_ref_id: targetObjectRefId,
          is_active: true,
          resolved_effect: 'include',
        },
      ],
      relationships: [
        targetObjectRefId,
        ownerPrivateTargetRefId,
        hiddenTargetRefId,
        foreignTargetRefId,
      ].map((target_object_ref_id) => ({
        tenant_id: tenantId,
        source_object_ref_id: objectRefId,
        target_object_ref_id,
        entity_field_definition_id: relationFieldId,
        relationship_type: 'board_field_relation',
        is_active: true,
        valid_to: null,
      })),
    })

    const read = await service.readObjectValues({
      tenantId,
      objectRefId,
      boardId,
      principalId: userId,
    })
    expect(read).toMatchObject({
      board_id: boardId,
      board_membership_id: membershipId,
      relation_targets: [
        {
          field_id: relationFieldId,
          targets: [
            {
              object_ref_id: targetObjectRefId,
              object_type: 'task',
              object_id: targetTaskId,
              label: 'Cross-Board target',
            },
            {
              object_ref_id: ownerPrivateTargetRefId,
              object_type: 'task',
              object_id: '99999999-9999-4999-8999-999999999997',
              label: 'Owner-private target',
            },
          ],
        },
      ],
    })
    expect(JSON.stringify(read)).not.toContain('Hidden target')
    expect(JSON.stringify(read)).not.toContain(foreignTargetRefId)
  })

  it('requires an authenticated principal for a Board-scoped relation read', async () => {
    const service = harness()
    await expect(
      service.readObjectValues({ tenantId, objectRefId, boardId })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      statusCode: 401,
    })
  })

  it.each([
    ['missing membership', []],
    [
      'inactive membership',
      [
        {
          id: membershipId,
          tenant_id: tenantId,
          board_id: boardId,
          object_ref_id: objectRefId,
          is_active: false,
          resolved_effect: 'include',
        },
      ],
    ],
    [
      'foreign Board membership',
      [
        {
          id: membershipId,
          tenant_id: tenantId,
          board_id: otherBoardId,
          object_ref_id: objectRefId,
          is_active: true,
          resolved_effect: 'include',
        },
      ],
    ],
    [
      'foreign tenant membership',
      [
        {
          id: membershipId,
          tenant_id: otherTenantId,
          board_id: boardId,
          object_ref_id: objectRefId,
          is_active: true,
          resolved_effect: 'include',
        },
      ],
    ],
    [
      'excluded membership',
      [
        {
          id: membershipId,
          tenant_id: tenantId,
          board_id: boardId,
          object_ref_id: objectRefId,
          is_active: true,
          resolved_effect: 'exclude',
        },
      ],
    ],
  ])('does not disclose Task relation targets with %s', async (_name, memberships) => {
    const service = harness({
      types: [
        entityType({
          key: 'task',
          entity_kind: 'system',
          backing_type: 'native_table',
          backing_object_type: 'task',
        }),
      ],
      fields: [
        field({ field_type: 'relation', config_json: { target_entity_type_keys: ['task'] } }),
      ],
      refs: [objectRef({ object_type: 'task', object_id: taskId })],
      tasks: [{ id: taskId, tenant_id: tenantId, title: 'Source task', deleted_at: null }],
      memberships,
    })

    const read = await service.readObjectValues({
      tenantId,
      objectRefId,
      boardId,
      principalId: userId,
    })
    expect(read.values).toEqual([])
    expect(read.disclosure).toMatchObject({
      subject_present: false,
      unavailable_reason: 'subject_not_found',
    })
    expect(read.relation_targets).toBeUndefined()
  })

  it('answers a Board-local read with that Board’s fields and never another Board’s', async () => {
    const service = harness({
      fields: [
        field({ scope: 'board_membership', board_id: boardId, key: 'board_a_local' }),
        field({
          id: secondFieldId,
          scope: 'board_membership',
          board_id: otherBoardId,
          key: 'board_b_local',
        }),
      ],
      memberships: [
        { id: membershipId, tenant_id: tenantId, board_id: boardId, object_ref_id: objectRefId },
      ],
    })
    const read = await service.readMembershipValues({
      tenantId,
      boardId,
      boardMembershipId: membershipId,
    })
    expect(read.scope).toBe('board_membership')
    expect(read.board_id).toBe(boardId)
    expect(read.disclosure.fields_without_value_keys).toEqual(['board_a_local'])
    expect(JSON.stringify(read)).not.toContain('board_b_local')
  })

  it('reports a membership that is not on this Board as subject_not_found', async () => {
    const service = harness({
      memberships: [
        {
          id: membershipId,
          tenant_id: tenantId,
          board_id: otherBoardId,
          object_ref_id: objectRefId,
        },
      ],
    })
    const read = await service.readMembershipValues({
      tenantId,
      boardId,
      boardMembershipId: membershipId,
    })
    expect(read.disclosure.unavailable_reason).toBe('subject_not_found')
  })

  it('never answers another tenant’s object', async () => {
    const service = harness({ values: [valueRow()] })
    const read = await service.readObjectValues({
      tenantId: '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e',
      objectRefId,
    })
    expect(read.disclosure.unavailable_reason).toBe('subject_not_found')
    expect(read.values).toEqual([])
  })

  it('refuses to read at all while the rollout flag is legacy', async () => {
    const service = harness({ mode: 'legacy' })
    await expect(service.readObjectValues({ tenantId, objectRefId })).rejects.toMatchObject({
      code: 'FEATURE_DISABLED',
    })
    await expect(
      service.readMembershipValues({ tenantId, boardId, boardMembershipId: membershipId })
    ).rejects.toMatchObject({ code: 'FEATURE_DISABLED' })
  })
})

// -------------------------------------------------------------------------------------------------
// HTTP-level reads: the rendered output
// -------------------------------------------------------------------------------------------------

async function authenticate(request: FastifyRequest, _reply: FastifyReply) {
  request.tenantId = tenantId
  request.user = {
    id: userId,
    email: 'brd3-read@example.invalid',
    tenant_id: tenantId,
    role: 'user',
    tenant_role: 'user',
  }
}

function schemaResponse(
  storagePresent: boolean,
  entityTypes: BoardEntitySchemaResponse['entity_types'] = []
): BoardEntitySchemaResponse {
  return {
    storage_present: storagePresent,
    mode: 'read_only',
    board_id: null,
    entity_types: entityTypes,
  }
}

const oneEntityType: BoardEntitySchemaResponse['entity_types'] = [
  {
    entity_type: {
      id: entityTypeId,
      key: 'invoice',
      name_singular: 'Invoice',
      name_plural: 'Invoices',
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
      entity_type_key: 'invoice',
      resolved: true,
      adapter_table_present: null,
      retired_field_keys: [],
      unavailable_reason: null,
    },
  },
]

function valuesResponse(
  overrides: Partial<BoardEntityValuesResponse> = {}
): BoardEntityValuesResponse {
  return {
    storage_present: true,
    mode: 'read_only',
    scope: 'object',
    board_id: null,
    object_ref_id: objectRefId,
    board_membership_id: null,
    values: [],
    disclosure: {
      subject_present: true,
      entity_type_key: 'invoice',
      field_count: 0,
      value_count: 0,
      fields_without_value_keys: [],
      unavailable_reason: null,
    },
    ...overrides,
  }
}

interface AppOptions {
  readonly mode?: 'legacy' | 'read_only' | 'schema'
  readonly readSchema?: () => Promise<BoardEntitySchemaResponse>
  readonly readObjectValues?: (input: {
    tenantId: string
    objectRefId: string
    boardId?: string
    principalId?: string
  }) => Promise<BoardEntityValuesResponse>
  readonly readMembershipValues?: () => Promise<BoardEntityValuesResponse>
}

async function buildApp(options: AppOptions = {}) {
  const mode = options.mode ?? 'read_only'
  const disabled = () => {
    throw new OperationError(
      'Board entity schema reads are disabled until SARA_BOARD_ENTITY_SCHEMA_MODE is read_only or schema',
      'FEATURE_DISABLED',
      503
    )
  }
  const readSchema = vi.fn(async (input: { boardId?: string | null }) => {
    if (mode === 'legacy') disabled()
    const base = options.readSchema
      ? await options.readSchema()
      : schemaResponse(true, oneEntityType)
    return { ...base, mode, board_id: input.boardId ?? null }
  })
  const readObjectValues = vi.fn(
    async (input: {
      tenantId: string
      objectRefId: string
      boardId?: string
      principalId?: string
    }) => {
      if (mode === 'legacy') disabled()
      return options.readObjectValues ? options.readObjectValues(input) : valuesResponse({ mode })
    }
  )
  const readMembershipValues = vi.fn(async () => {
    if (mode === 'legacy') disabled()
    return options.readMembershipValues
      ? options.readMembershipValues()
      : valuesResponse({
          mode,
          scope: 'board_membership',
          board_id: boardId,
          object_ref_id: null,
          board_membership_id: membershipId,
        })
  })

  const app = Fastify()
  await app.register(
    boardRoutesWithDependencies({
      boardService: {
        list: vi.fn(async () => []),
        get: vi.fn(async () => null),
        listScopes: vi.fn(async () => []),
        getOwnerOptions: vi.fn(async () => ({ initiatives: [], goals: [] })),
      },
      boardMembershipService: {
        getSystemView: vi.fn(async () => null),
        listBoardMemberships: vi.fn(async () => ({ items: [], next_cursor: null })),
        getViewPositions: vi.fn(async () => ({ items: [], order_version: '0' })),
      } as never,
      coreEngine: { execute: vi.fn() } as never,
      authenticate: authenticate as never,
      entitySchemaService: { readSchema, rolloutMode: mode } as never,
      entityValueService: {
        readObjectValues,
        readMembershipValues,
        rolloutMode: mode,
      } as never,
    }),
    { prefix: '/api/boards' }
  )
  await app.ready()
  return { app, readSchema, readObjectValues, readMembershipValues }
}

async function get(options: AppOptions, url: string) {
  const { app, readSchema, readObjectValues } = await buildApp(options)
  const response = await app.inject({ method: 'GET', url })
  await app.close()
  return {
    response,
    body: response.json() as Record<string, unknown>,
    readSchema,
    readObjectValues,
  }
}

describe('BRD3 canonical reads answer under /api/boards', () => {
  it('serves the four read routes the frozen contract names', async () => {
    const { app } = await buildApp()
    for (const url of [
      '/api/boards/entity-schema',
      `/api/boards/${boardId}/entity-schema`,
      `/api/boards/objects/${objectRefId}/values`,
      `/api/boards/${boardId}/memberships/${membershipId}/values`,
    ]) {
      const response = await app.inject({ method: 'GET', url })
      expect(response.statusCode, url).toBe(200)
    }
    await app.close()
  })

  it('leaves the pre-existing Board routes reachable and unchanged in shape', async () => {
    const { app } = await buildApp()
    const list = await app.inject({ method: 'GET', url: '/api/boards' })
    expect(list.statusCode).toBe(200)
    expect(list.json()).toEqual([])
    const memberships = await app.inject({
      method: 'GET',
      url: `/api/boards/${boardId}/memberships`,
    })
    expect(memberships.statusCode).toBe(200)
    expect(memberships.json()).toEqual({ items: [], next_cursor: null })
    await app.close()
  })

  it('passes the Board through to the Board-scoped schema read and not to the tenant one', async () => {
    const scoped = await get({}, `/api/boards/${boardId}/entity-schema`)
    expect(scoped.readSchema).toHaveBeenCalledWith(expect.objectContaining({ tenantId, boardId }))
    const global = await get({}, '/api/boards/entity-schema')
    expect(global.readSchema).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId, boardId: null })
    )
  })

  it('passes authenticated Board context through the existing object-value route', async () => {
    const { readObjectValues } = await get(
      {},
      `/api/boards/objects/${objectRefId}/values?board_id=${boardId}`
    )
    expect(readObjectValues).toHaveBeenCalledWith({
      tenantId,
      objectRefId,
      boardId,
      principalId: userId,
    })
  })

  it('forwards include_archived and repeated entity_type_id filters', async () => {
    const { readSchema } = await get(
      {},
      `/api/boards/entity-schema?include_archived=true&entity_type_id=${entityTypeId}&entity_type_id=${objectRefId}`
    )
    expect(readSchema).toHaveBeenCalledWith(
      expect.objectContaining({
        includeArchived: true,
        entityTypeIds: [entityTypeId, objectRefId],
      })
    )
  })

  it('refuses an unauthenticated read', async () => {
    const app = Fastify()
    await app.register(
      boardRoutesWithDependencies({
        boardService: {
          list: vi.fn(async () => []),
          get: vi.fn(async () => null),
          listScopes: vi.fn(async () => []),
          getOwnerOptions: vi.fn(async () => ({ initiatives: [], goals: [] })),
        },
        coreEngine: { execute: vi.fn() } as never,
        authenticate: (async () => {}) as never,
        entitySchemaService: { readSchema: vi.fn(), rolloutMode: 'read_only' } as never,
      }),
      { prefix: '/api/boards' }
    )
    const response = await app.inject({ method: 'GET', url: '/api/boards/entity-schema' })
    expect(response.statusCode).toBe(401)
    await app.close()
  })

  it('rejects a malformed object reference rather than answering about it', async () => {
    const { app } = await buildApp()
    const response = await app.inject({
      method: 'GET',
      url: '/api/boards/objects/not-a-uuid/values',
    })
    expect(response.statusCode).toBe(400)
    await app.close()
  })

  it('rejects a malformed Board context rather than skipping the membership fence', async () => {
    const { response } = await get(
      {},
      `/api/boards/objects/${objectRefId}/values?board_id=not-a-uuid`
    )
    expect(response.statusCode).toBe(400)
  })
})

/**
 * The disclosure surface, measured on the body a caller receives.
 *
 * Every case here is answered `200`. That is deliberate and stated in the route: a disclosure
 * delivered under a status code that a surface routinely discards is not delivered, and a client
 * that renders its error boundary for a non-2xx would show exactly the blank box these routes
 * exist to prevent. The state is in the body, in a shape that cannot omit it.
 */
describe('BRD3 reads render absent, not-loaded and empty as three different bodies', () => {
  const cases = {
    not_loaded_rollout_disabled: { mode: 'legacy' as const },
    not_loaded_dependency_failed: {
      readSchema: async () => {
        throw new Error('connection terminated unexpectedly')
      },
    },
    storage_absent: { readSchema: async () => schemaResponse(false) },
    empty: { readSchema: async () => schemaResponse(true, []) },
    populated: { readSchema: async () => schemaResponse(true, oneEntityType) },
  }

  async function bodies(): Promise<Record<string, Record<string, unknown>>> {
    const entries = await Promise.all(
      Object.entries(cases).map(async ([key, options]) => {
        const { body } = await get(options, '/api/boards/entity-schema')
        return [key, body] as const
      })
    )
    return Object.fromEntries(entries)
  }

  it('answers 200 with a rendered disclosure in every one of the five states', async () => {
    for (const [key, options] of Object.entries(cases)) {
      const { response, body } = await get(options, '/api/boards/entity-schema')
      expect(response.statusCode, key).toBe(200)
      expect(Array.isArray(body.disclosure_lines), key).toBe(true)
      expect((body.disclosure_lines as string[]).length, key).toBeGreaterThan(0)
    }
  })

  it('names absent storage as absent', async () => {
    const { body } = await get(cases.storage_absent, '/api/boards/entity-schema')
    expect(body).toMatchObject({
      read_state: 'loaded',
      storage_state: 'absent',
      content_state: 'unavailable',
      item_count: 0,
      unavailable: null,
    })
    expect((body.disclosure_lines as string[]).join(' ')).toContain(
      'storage is absent: the eight BRD3 tables do not exist in this database'
    )
  })

  it('names an empty schema as empty, and says the storage exists', async () => {
    const { body } = await get(cases.empty, '/api/boards/entity-schema')
    expect(body).toMatchObject({
      read_state: 'loaded',
      storage_state: 'present',
      content_state: 'empty',
      item_count: 0,
    })
    expect((body.disclosure_lines as string[]).join(' ')).toContain('the storage exists')
  })

  it('names the switched-off rollout flag rather than reporting no data', async () => {
    const { body } = await get(cases.not_loaded_rollout_disabled, '/api/boards/entity-schema')
    expect(body).toMatchObject({
      read_state: 'not_loaded',
      storage_state: 'unknown',
      content_state: 'unavailable',
      data: null,
      unavailable: { reason: 'rollout_mode_disabled', code: 'FEATURE_DISABLED' },
    })
    expect((body.disclosure_lines as string[]).join(' ')).toContain('Not loaded is not empty')
  })

  it('names a failed dependency, and never answers null without one', async () => {
    const { body } = await get(cases.not_loaded_dependency_failed, '/api/boards/entity-schema')
    expect(body).toMatchObject({
      read_state: 'not_loaded',
      data: null,
      unavailable: { reason: 'dependency_failed', code: null },
    })
    expect((body.unavailable as { detail: string }).detail).toContain(
      'connection terminated unexpectedly'
    )
  })

  it('renders no two of the five states identically', async () => {
    const rendered = await bodies()
    const keys = Object.keys(rendered)
    const collapsed: string[][] = []
    for (let i = 0; i < keys.length; i += 1) {
      for (let j = i + 1; j < keys.length; j += 1) {
        const left = keys[i] as string
        const right = keys[j] as string
        if (
          JSON.stringify(rendered[left]?.disclosure_lines) ===
          JSON.stringify(rendered[right]?.disclosure_lines)
        ) {
          collapsed.push([left, right])
        }
      }
    }
    expect(collapsed).toEqual([])
  })

  /**
   * The opposite pole, on the HTTP bodies themselves.
   *
   * The assertion above passes for any surface whose five states happen to differ, so the same
   * comparison is run against a body set with one state's rendering replaced by another's, once
   * per unordered pair. Ten collapses, ten reports naming exactly the collapsed pair — and the
   * `["storage_absent", "empty"]` entry is the one this slice exists for.
   */
  it('reports the exact pair when one rendered state is collapsed onto another', async () => {
    const rendered = await bodies()
    const keys = Object.keys(rendered)
    let variants = 0
    for (let i = 0; i < keys.length; i += 1) {
      for (let j = i + 1; j < keys.length; j += 1) {
        const survivor = keys[i] as string
        const collapsed = keys[j] as string
        const damaged: Record<string, unknown> = {
          ...rendered,
          [collapsed]: rendered[survivor] as unknown,
        }
        const report: string[][] = []
        for (let a = 0; a < keys.length; a += 1) {
          for (let b = a + 1; b < keys.length; b += 1) {
            const left = keys[a] as string
            const right = keys[b] as string
            if (
              JSON.stringify((damaged[left] as Record<string, unknown>)?.disclosure_lines) ===
              JSON.stringify((damaged[right] as Record<string, unknown>)?.disclosure_lines)
            ) {
              report.push([left, right])
            }
          }
        }
        expect(report, `${collapsed} rendered as ${survivor}`).toEqual([[survivor, collapsed]])
        variants += 1
      }
    }
    expect(variants).toBe(10)
  })

  it('holds the same distinction for both value reads', async () => {
    const absent = await get(
      { readObjectValues: async () => valuesResponse({ storage_present: false }) },
      `/api/boards/objects/${objectRefId}/values`
    )
    const empty = await get({}, `/api/boards/objects/${objectRefId}/values`)
    const notLoaded = await get({ mode: 'legacy' }, `/api/boards/objects/${objectRefId}/values`)
    expect(absent.body.storage_state).toBe('absent')
    expect(empty.body.storage_state).toBe('present')
    expect(notLoaded.body.storage_state).toBe('unknown')
    const lines = [absent, empty, notLoaded].map((entry) =>
      JSON.stringify(entry.body.disclosure_lines)
    )
    expect(new Set(lines).size).toBe(3)
  })

  it('labels the Board-local read differently from the object read', async () => {
    const object = await get({}, `/api/boards/objects/${objectRefId}/values`)
    const membership = await get({}, `/api/boards/${boardId}/memberships/${membershipId}/values`)
    expect(object.body.subject).toBe('object_values')
    expect(membership.body.subject).toBe('membership_values')
    expect(JSON.stringify(object.body.disclosure_lines)).not.toEqual(
      JSON.stringify(membership.body.disclosure_lines)
    )
  })
})

describe('BRD3 read bodies satisfy their own wire contract', () => {
  it('parses every schema read body and breaks no envelope invariant', async () => {
    const options: AppOptions[] = [
      { mode: 'legacy' },
      { readSchema: async () => schemaResponse(false) },
      { readSchema: async () => schemaResponse(true, []) },
      { readSchema: async () => schemaResponse(true, oneEntityType) },
      {
        readSchema: async () => {
          throw new Error('boom')
        },
      },
    ]
    for (const option of options) {
      const { body } = await get(option, '/api/boards/entity-schema')
      const parsed = BoardEntitySchemaReadSchema.safeParse(body)
      expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true)
      expect(boardEntityReadInvariantViolations(body as never)).toEqual([])
    }
  })

  it('parses every values read body and breaks no envelope invariant', async () => {
    const options: AppOptions[] = [
      { mode: 'legacy' },
      { readObjectValues: async () => valuesResponse({ storage_present: false }) },
      { readObjectValues: async () => valuesResponse() },
      {
        readObjectValues: async () => {
          throw new Error('boom')
        },
      },
    ]
    for (const option of options) {
      const { body } = await get(option, `/api/boards/objects/${objectRefId}/values`)
      const parsed = BoardEntityValuesReadSchema.safeParse(body)
      expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true)
      expect(boardEntityReadInvariantViolations(body as never)).toEqual([])
    }
  })
})
