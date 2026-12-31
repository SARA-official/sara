import { describe, expect, it } from 'vitest'
import {
  BOARD_ENTITY_FIELD_TYPES_V1,
  BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1,
  type BoardEntityField,
  type BoardEntityFieldType,
  type BoardEntitySchemaResponse,
  type BoardEntityType,
  type BoardEntityTypeDisclosure,
  boardFieldStorage,
  boardFieldValueColumns,
  boardFieldValueInputColumns,
  boardFieldValueInputOptionKeys,
} from './entity-schema'
import {
  BOARD_ENTITY_READ_INVARIANT_CODES_V1,
  BOARD_ENTITY_READ_SUBJECT_LABELS_V1,
  type BoardEntityReadEnvelopeShape,
  type BoardEntityValuesResponse,
  type BoardQueryResultResponse,
  BoardEntitySchemaReadSchema,
  BoardEntityRelationTargetSchema,
  BoardEntityRelationTargetGroupSchema,
  BoardEntityValuesReadSchema,
  BoardQueryComputedCellSchema,
  BoardQueryProjectedFieldSchema,
  BoardQueryRelationGroupingSchema,
  BoardQueryProjectedResultResponseSchema,
  BoardQueryProjectedRowSchema,
  BoardQueryResultReadSchema,
  boardEntityReadInvariantViolations,
  boardEntitySchemaReadLoaded,
  boardEntitySchemaReadUnavailable,
  boardEntityValuesReadLoaded,
  boardEntityValuesReadUnavailable,
  boardFieldValueFromColumns,
  boardQueryResultReadLoaded,
  boardQueryResultReadUnavailable,
} from './entity-read'

/**
 * The receiver test for BRD3's disclosure.
 *
 * Slice 1 froze `storage_present` and `BoardEntityTypeDisclosureSchema`; nothing consumed either
 * until this slice. The property under test is therefore not "the field is produced" — a field
 * nobody renders is not a disclosure — but *"no two situations a caller must tell apart render the
 * same output"*, asserted on the rendered lines the API body actually carries.
 *
 * Both poles, as the lane requires. The green assertion below passes for a renderer that returns a
 * different random string every call, so the same detector is run against a rendered set with one
 * situation deliberately collapsed onto another, once per unordered pair. One hundred and thirty-six
 * collapses, one hundred and thirty-six reports naming exactly the collapsed pair. The pair
 * `["storage_absent", "empty"]` — the tables do not exist, versus the tables exist and hold
 * nothing — is one of them, and is the collapse this whole slice exists to prevent.
 */

const TENANT_TYPE_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_TYPE_ID_2 = '11111111-1111-4111-8111-111111111112'
const FIELD_ID = '22222222-2222-4222-8222-222222222221'
const VALUE_ID = '33333333-3333-4333-8333-333333333331'
const BOARD_ID = '44444444-4444-4444-8444-444444444441'
const OBJECT_REF_ID = '55555555-5555-4555-8555-555555555551'
const MEMBERSHIP_ID = '66666666-6666-4666-8666-666666666661'

function entityType(id: string, key: string): BoardEntityType {
  return {
    id,
    key,
    name_singular: key,
    name_plural: `${key}s`,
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
  }
}

function field(key: string, retiredIn: number | null = null): BoardEntityField {
  return {
    id: FIELD_ID,
    entity_type_id: TENANT_TYPE_ID,
    board_id: null,
    key,
    name: key,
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
    retired_in_schema_version: retiredIn,
    archived_at: null,
    readable: retiredIn === null,
    writable: retiredIn === null,
    options: [],
  }
}

function disclosure(
  key: string,
  overrides: Partial<BoardEntityTypeDisclosure> = {}
): BoardEntityTypeDisclosure {
  return {
    entity_type_key: key,
    resolved: true,
    adapter_table_present: null,
    retired_field_keys: [],
    unavailable_reason: null,
    ...overrides,
  }
}

function schemaResponse(
  storagePresent: boolean,
  entityTypes: BoardEntitySchemaResponse['entity_types']
): BoardEntitySchemaResponse {
  return {
    storage_present: storagePresent,
    mode: 'read_only',
    board_id: null,
    entity_types: entityTypes,
  }
}

function valuesResponse(
  overrides: Partial<BoardEntityValuesResponse> = {}
): BoardEntityValuesResponse {
  return {
    storage_present: true,
    mode: 'read_only',
    scope: 'object',
    board_id: null,
    object_ref_id: OBJECT_REF_ID,
    board_membership_id: null,
    values: [],
    disclosure: {
      subject_present: true,
      entity_type_key: 'task',
      field_count: 0,
      value_count: 0,
      fields_without_value_keys: [],
      unavailable_reason: null,
    },
    ...overrides,
  }
}

const storedValue = {
  scope: 'object' as const,
  field_id: FIELD_ID,
  field_key: 'title',
  field_type: 'text' as const,
  value_id: VALUE_ID,
  value: { text: 'hello' },
  option_keys: [] as string[],
  updated_at: '2026-09-08T10:00:00.000Z',
}

/**
 * Every situation a caller must be able to tell apart, as the envelopes the production
 * constructors actually build. Hand-writing the rendered strings would test the fixture; building
 * them through `boardEntitySchemaReadLoaded` / `boardEntityValuesReadLoaded` tests the path the
 * route takes.
 */
const SITUATIONS = {
  schema_not_loaded_rollout_disabled: boardEntitySchemaReadUnavailable('legacy', {
    reason: 'rollout_mode_disabled',
    detail:
      'Board entity schema reads are disabled until SARA_BOARD_ENTITY_SCHEMA_MODE is read_only or schema',
    code: 'FEATURE_DISABLED',
  }),
  schema_not_loaded_dependency_failed: boardEntitySchemaReadUnavailable('read_only', {
    reason: 'dependency_failed',
    detail: 'Error: connection terminated unexpectedly',
    code: null,
  }),
  schema_storage_absent: boardEntitySchemaReadLoaded(schemaResponse(false, [])),
  schema_empty: boardEntitySchemaReadLoaded(schemaResponse(true, [])),
  schema_populated: boardEntitySchemaReadLoaded(
    schemaResponse(true, [
      {
        entity_type: entityType(TENANT_TYPE_ID, 'task'),
        fields: [field('title')],
        disclosure: disclosure('task'),
      },
      {
        entity_type: entityType(TENANT_TYPE_ID_2, 'deal'),
        fields: [],
        disclosure: disclosure('deal'),
      },
    ])
  ),
  schema_adapter_table_missing: boardEntitySchemaReadLoaded(
    schemaResponse(true, [
      {
        entity_type: entityType(TENANT_TYPE_ID, 'task'),
        fields: [field('title')],
        disclosure: disclosure('task', {
          resolved: false,
          adapter_table_present: false,
          unavailable_reason: 'adapter_table_missing',
        }),
      },
    ])
  ),
  schema_entity_type_archived: boardEntitySchemaReadLoaded(
    schemaResponse(true, [
      {
        entity_type: { ...entityType(TENANT_TYPE_ID, 'task'), status: 'archived' },
        fields: [field('title')],
        disclosure: disclosure('task', {
          resolved: false,
          unavailable_reason: 'entity_type_archived',
        }),
      },
    ])
  ),
  schema_retired_fields: boardEntitySchemaReadLoaded(
    schemaResponse(true, [
      {
        entity_type: entityType(TENANT_TYPE_ID, 'task'),
        fields: [field('title'), field('legacy_estimate', 2)],
        disclosure: disclosure('task', { retired_field_keys: ['legacy_estimate'] }),
      },
    ])
  ),
  values_not_loaded_rollout_disabled: boardEntityValuesReadUnavailable('object', 'legacy', {
    reason: 'rollout_mode_disabled',
    detail:
      'Board entity value reads are disabled until SARA_BOARD_ENTITY_SCHEMA_MODE is read_only or schema',
    code: 'FEATURE_DISABLED',
  }),
  values_not_loaded_dependency_failed: boardEntityValuesReadUnavailable('object', 'read_only', {
    reason: 'dependency_failed',
    detail: 'Error: relation "entity_field_value" does not exist',
    code: null,
  }),
  values_storage_absent: boardEntityValuesReadLoaded(
    valuesResponse({
      storage_present: false,
      disclosure: {
        subject_present: false,
        entity_type_key: null,
        field_count: 0,
        value_count: 0,
        fields_without_value_keys: [],
        unavailable_reason: 'schema_storage_absent',
      },
    })
  ),
  values_subject_not_found: boardEntityValuesReadLoaded(
    valuesResponse({
      disclosure: {
        subject_present: false,
        entity_type_key: null,
        field_count: 0,
        value_count: 0,
        fields_without_value_keys: [],
        unavailable_reason: 'subject_not_found',
      },
    })
  ),
  values_entity_type_unresolved: boardEntityValuesReadLoaded(
    valuesResponse({
      disclosure: {
        subject_present: true,
        entity_type_key: null,
        field_count: 0,
        value_count: 0,
        fields_without_value_keys: [],
        unavailable_reason: 'entity_type_unresolved',
      },
    })
  ),
  values_no_value_carrying_fields: boardEntityValuesReadLoaded(
    valuesResponse({
      disclosure: {
        subject_present: true,
        entity_type_key: 'task',
        field_count: 0,
        value_count: 0,
        fields_without_value_keys: [],
        unavailable_reason: 'no_value_carrying_fields',
      },
    })
  ),
  values_fields_but_none_set: boardEntityValuesReadLoaded(
    valuesResponse({
      disclosure: {
        subject_present: true,
        entity_type_key: 'task',
        field_count: 2,
        value_count: 0,
        fields_without_value_keys: ['title', 'notes'],
        unavailable_reason: null,
      },
    })
  ),
  values_populated: boardEntityValuesReadLoaded(
    valuesResponse({
      values: [storedValue],
      disclosure: {
        subject_present: true,
        entity_type_key: 'task',
        field_count: 1,
        value_count: 1,
        fields_without_value_keys: [],
        unavailable_reason: null,
      },
    })
  ),
  membership_values_populated: boardEntityValuesReadLoaded(
    valuesResponse({
      scope: 'board_membership',
      board_id: BOARD_ID,
      object_ref_id: null,
      board_membership_id: MEMBERSHIP_ID,
      values: [{ ...storedValue, scope: 'board_membership' }],
      disclosure: {
        subject_present: true,
        entity_type_key: 'task',
        field_count: 1,
        value_count: 1,
        fields_without_value_keys: [],
        unavailable_reason: null,
      },
    })
  ),
} as const

type SituationKey = keyof typeof SITUATIONS

const SITUATION_KEYS = Object.keys(SITUATIONS) as SituationKey[]

/** What a caller actually sees, per situation. The detector reads only this. */
function renderedSet(): Record<string, readonly string[]> {
  return Object.fromEntries(SITUATION_KEYS.map((key) => [key, SITUATIONS[key].disclosure_lines]))
}

/**
 * Every pair of situations whose rendered output is byte-identical.
 *
 * This is the whole guard: two situations that render the same are, to a reader, one situation.
 * An empty report is the only pass.
 */
function collapsedPairs(rendered: Record<string, readonly string[]>): string[][] {
  const keys = Object.keys(rendered)
  const pairs: string[][] = []
  for (let i = 0; i < keys.length; i += 1) {
    for (let j = i + 1; j < keys.length; j += 1) {
      const left = keys[i] as string
      const right = keys[j] as string
      if (JSON.stringify(rendered[left]) === JSON.stringify(rendered[right])) {
        pairs.push([left, right])
      }
    }
  }
  return pairs
}

describe('BRD3 read disclosure renders every situation distinguishably', () => {
  it('accepts additive relation-target groups on an object value read', () => {
    const relationTarget = {
      object_ref_id: '77777777-7777-4777-8777-777777777771',
      object_type: 'task' as const,
      object_id: '77777777-7777-4777-8777-777777777772',
      label: 'Follow up with the owner',
    }
    const unnamedContactTarget = {
      object_ref_id: '77777777-7777-4777-8777-777777777773',
      object_type: 'contact' as const,
      object_id: '77777777-7777-4777-8777-777777777774',
      label: null,
    }
    const read = boardEntityValuesReadLoaded(
      valuesResponse({
        relation_targets: [{ field_id: FIELD_ID, targets: [relationTarget, unnamedContactTarget] }],
      })
    )

    expect(BoardEntityValuesReadSchema.safeParse(read).success).toBe(true)
    expect(read).toMatchObject({
      content_state: 'populated',
      item_count: 2,
      data: {
        relation_targets: [{ field_id: FIELD_ID, targets: [relationTarget, unnamedContactTarget] }],
      },
    })
  })

  it('retains measured relation coverage without inventing coverage for old payloads', () => {
    const group = { field_id: FIELD_ID, targets: [] }
    expect(BoardEntityRelationTargetGroupSchema.parse(group).unresolved_target_count).toBeUndefined()
    for (const count of [0, 1]) expect(BoardEntityRelationTargetGroupSchema.parse({ ...group,
      unresolved_target_count: count }).unresolved_target_count).toBe(count)
    expect(BoardEntityRelationTargetGroupSchema.safeParse({ ...group,
      unresolved_target_count: -1 }).success).toBe(false)
  })
  it('requires the real type key for a custom relation target', () => {
    const target = { object_ref_id: '77777777-7777-4777-8777-777777777775',
      object_type: 'custom_entity_record', object_id: '77777777-7777-4777-8777-777777777776',
      entity_type_key: 'test_destination', label: 'TEST linked custom record' }
    expect(BoardEntityRelationTargetSchema.safeParse(target).success).toBe(true)
    const { entity_type_key: _key, ...missingKey } = target
    expect(BoardEntityRelationTargetSchema.safeParse(missingKey).success).toBe(false)
    expect(BoardEntityRelationTargetSchema.safeParse({ ...target, entity_type_key: '' }).success).toBe(false)
  })

  it('renders no two situations the same', () => {
    expect(collapsedPairs(renderedSet())).toEqual([])
  })

  it('states absent storage and an empty schema in different words', () => {
    const absent = SITUATIONS.schema_storage_absent.disclosure_lines.join(' ')
    const empty = SITUATIONS.schema_empty.disclosure_lines.join(' ')
    expect(absent).toContain('storage is absent')
    expect(absent).toContain('do not exist in this database')
    expect(empty).toContain('is empty')
    expect(empty).toContain('the storage exists')
    expect(absent).not.toEqual(empty)
  })

  it('states not-loaded as not-loaded rather than as empty', () => {
    for (const key of [
      'schema_not_loaded_rollout_disabled',
      'schema_not_loaded_dependency_failed',
      'values_not_loaded_rollout_disabled',
      'values_not_loaded_dependency_failed',
    ] as const) {
      const lines = SITUATIONS[key].disclosure_lines.join(' ')
      expect(lines, key).toContain('was not loaded')
      expect(lines, key).toContain('Not loaded is not empty')
      expect(lines, key).not.toContain('is empty:')
    }
  })

  it('names the rollout flag when the flag is what refused', () => {
    expect(SITUATIONS.schema_not_loaded_rollout_disabled.disclosure_lines[0]).toContain(
      'SARA_BOARD_ENTITY_SCHEMA_MODE is "legacy"'
    )
    expect(SITUATIONS.schema_not_loaded_dependency_failed.disclosure_lines[0]).toContain(
      'connection terminated unexpectedly'
    )
  })

  it('names the object-scoped and the Board-local read differently', () => {
    expect(SITUATIONS.values_populated.disclosure_lines[0]).toContain(
      BOARD_ENTITY_READ_SUBJECT_LABELS_V1.object_values
    )
    expect(SITUATIONS.membership_values_populated.disclosure_lines[0]).toContain(
      BOARD_ENTITY_READ_SUBJECT_LABELS_V1.membership_values
    )
  })

  /**
   * The opposite pole.
   *
   * The assertion above passes for any renderer that never repeats itself, so the same detector is
   * run against a rendered set with one situation replaced by another, once per unordered pair.
   * Each collapse must be reported, and reported as exactly that pair.
   */
  it('reports the exact pair when one situation is collapsed onto another', () => {
    const real = renderedSet()
    let variants = 0
    for (let i = 0; i < SITUATION_KEYS.length; i += 1) {
      for (let j = i + 1; j < SITUATION_KEYS.length; j += 1) {
        const survivor = SITUATION_KEYS[i] as string
        const collapsed = SITUATION_KEYS[j] as string
        const damaged = { ...real, [collapsed]: real[survivor] as readonly string[] }
        expect(collapsedPairs(damaged), `${collapsed} rendered as ${survivor}`).toEqual([
          [survivor, collapsed],
        ])
        variants += 1
      }
    }
    const keyCount = SITUATION_KEYS.length
    expect(variants).toBe((keyCount * (keyCount - 1)) / 2)
    expect(keyCount).toBe(17)
    expect(variants).toBe(136)
  })
})

describe('BRD3 read envelope invariants', () => {
  it('accepts every envelope the constructors build', () => {
    for (const key of SITUATION_KEYS) {
      expect(
        boardEntityReadInvariantViolations(
          SITUATIONS[key] as unknown as BoardEntityReadEnvelopeShape
        ),
        key
      ).toEqual([])
    }
  })

  it('parses every schema envelope and every values envelope against its wire schema', () => {
    for (const key of SITUATION_KEYS) {
      const envelope = SITUATIONS[key]
      const schema = key.startsWith('schema_')
        ? BoardEntitySchemaReadSchema
        : BoardEntityValuesReadSchema
      const parsed = schema.safeParse(envelope)
      expect(
        parsed.success,
        `${key}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`
      ).toBe(true)
    }
  })

  /**
   * The opposite pole for the invariant checker: one damaged envelope per code.
   *
   * `absent_storage_cannot_report_content` is the machine-checkable form of the sentence this
   * slice is built around — an envelope that says the tables are absent *and* that the content is
   * empty is refused, so "absent" cannot be laundered into "empty" one layer below the renderer.
   */
  it('fires exactly once per invariant, against a variant that breaks exactly that one', () => {
    const loaded = SITUATIONS.schema_populated as unknown as BoardEntityReadEnvelopeShape
    const notLoaded =
      SITUATIONS.schema_not_loaded_rollout_disabled as unknown as BoardEntityReadEnvelopeShape

    const variants: Record<string, BoardEntityReadEnvelopeShape> = {
      not_loaded_requires_unknown_storage_state: { ...notLoaded, storage_state: 'absent' },
      not_loaded_requires_unavailable_content_state: { ...notLoaded, content_state: 'empty' },
      not_loaded_requires_a_reason: { ...notLoaded, unavailable: null },
      not_loaded_requires_null_data: { ...notLoaded, data: { storage_present: false } },
      loaded_requires_no_reason: {
        ...loaded,
        unavailable: { reason: 'dependency_failed', detail: 'x', code: null },
      },
      loaded_requires_data: { ...loaded, data: null },
      absent_storage_cannot_report_content: {
        ...loaded,
        storage_state: 'absent',
        content_state: 'empty',
        item_count: 0,
        data: { storage_present: false },
      },
      present_storage_must_report_content: {
        ...loaded,
        content_state: 'unavailable',
        item_count: 0,
      },
      storage_state_must_match_payload_storage_present: {
        ...loaded,
        data: { storage_present: false },
      },
      item_count_must_match_content_state: { ...loaded, item_count: 0 },
      disclosure_lines_must_be_rendered: { ...loaded, disclosure_lines: [] },
    }

    expect(Object.keys(variants).sort()).toEqual([...BOARD_ENTITY_READ_INVARIANT_CODES_V1].sort())
    for (const [code, envelope] of Object.entries(variants)) {
      expect(boardEntityReadInvariantViolations(envelope), code).toEqual([code])
    }
    expect(Object.keys(variants)).toHaveLength(11)
  })

  it('refuses a not-loaded envelope with no reason at the wire schema too', () => {
    const damaged = { ...SITUATIONS.schema_not_loaded_rollout_disabled, unavailable: null }
    expect(BoardEntitySchemaReadSchema.safeParse(damaged).success).toBe(false)
  })

  it('refuses a loaded envelope whose payload is null at the wire schema too', () => {
    const damaged = { ...SITUATIONS.schema_populated, data: null }
    expect(BoardEntitySchemaReadSchema.safeParse(damaged).success).toBe(false)
  })
})

describe('BRD4 query-result reads reuse the entity-read envelope', () => {
  function populatedResponse(
    overrides: Partial<BoardQueryResultResponse> = {}
  ): BoardQueryResultResponse {
    return {
      storage_present: true,
      mode: 'read_only',
      entity_type_key: 'task',
      board_id: null,
      rows: [{ id: OBJECT_REF_ID, title: 'Ship it' }],
      has_more: false,
      next_cursor: null,
      page_size: 50,
      ...overrides,
    }
  }

  it('labels a query result distinctly from the other subjects', () => {
    const read = boardQueryResultReadLoaded(populatedResponse())
    expect(read.disclosure_lines[0]).toContain(BOARD_ENTITY_READ_SUBJECT_LABELS_V1.board_query)
    expect(read.disclosure_lines[0]).not.toContain(
      BOARD_ENTITY_READ_SUBJECT_LABELS_V1.object_values
    )
  })

  it('reports absent storage as absent, not as empty', () => {
    const read = boardQueryResultReadLoaded(populatedResponse({ storage_present: false, rows: [] }))
    expect(read.storage_state).toBe('absent')
    expect(read.content_state).toBe('unavailable')
  })

  it('reports a zero-row page as empty, not as absent', () => {
    const read = boardQueryResultReadLoaded(populatedResponse({ rows: [] }))
    expect(read.storage_state).toBe('present')
    expect(read.content_state).toBe('empty')
  })

  it('notes a further page only when a signed next_cursor exists', () => {
    const withMore = boardQueryResultReadLoaded(
      populatedResponse({ has_more: true, next_cursor: 'signed.cursor' })
    )
    const withoutMore = boardQueryResultReadLoaded(populatedResponse({ has_more: false }))
    expect(withMore.disclosure_lines.join(' ')).toContain('next_cursor')
    expect(withoutMore.disclosure_lines.join(' ')).not.toContain('next_cursor')
  })

  it('constructs only schema-valid envelopes that satisfy the shared invariants', () => {
    const envelopes = [
      boardQueryResultReadLoaded(populatedResponse()),
      boardQueryResultReadLoaded(populatedResponse({ rows: [] })),
      boardQueryResultReadLoaded(populatedResponse({ storage_present: false, rows: [] })),
      boardQueryResultReadUnavailable('legacy', {
        reason: 'rollout_mode_disabled',
        detail: 'SARA_BOARD_ENTITY_SCHEMA_MODE is legacy',
        code: 'FEATURE_DISABLED',
      }),
    ]
    for (const envelope of envelopes) {
      expect(BoardQueryResultReadSchema.safeParse(envelope).success).toBe(true)
      expect(
        boardEntityReadInvariantViolations(envelope as unknown as BoardEntityReadEnvelopeShape)
      ).toEqual([])
    }
  })

  it('validates projected rows with stable identity and typed field-id keyed cells', () => {
    const fieldId = '10000000-0000-4000-8000-000000000001'
    const projected = {
      storage_present: true,
      mode: 'read_only',
      entity_type_key: 'task',
      board_id: null,
      row_mode: 'projected',
      fields: [
        {
          field: { scope: 'object', field_id: fieldId },
          field_key: 'title',
          field_type: 'text',
          name: 'Title',
        },
      ],
      rows: [
        {
          object_ref_id: OBJECT_REF_ID,
          record_id: OBJECT_REF_ID,
          cells: { [fieldId]: { text: 'Ship it' } },
        },
      ],
      has_more: false,
      next_cursor: null,
      page_size: 50,
    } satisfies BoardQueryResultResponse
    expect(BoardQueryProjectedResultResponseSchema.safeParse(projected).success).toBe(true)
    expect(
      BoardQueryResultReadSchema.safeParse(boardQueryResultReadLoaded(projected)).success
    ).toBe(true)
  })

  it('bounds relation groups and distinguishes semantic, unassigned and overflow groups', () => {
    const fieldId = '10000000-0000-4000-8000-000000000001'
    const grouping = {
      field: { scope: 'object', field_id: fieldId },
      field_key: 'related_records',
      name: 'Related records',
      groups: [
        { kind: 'record', key: JSON.stringify(['task', OBJECT_REF_ID]), label: 'Launch' },
        { kind: 'unassigned', key: null, label: 'Unassigned' },
        {
          kind: 'overflow',
          key: '__board_relation_overflow__',
          label: 'More groups',
        },
      ],
      group_total: '52',
      groups_has_more: true,
    }
    expect(BoardQueryRelationGroupingSchema.safeParse(grouping).success).toBe(true)
    expect(
      BoardQueryRelationGroupingSchema.safeParse({
        ...grouping,
        groups: Array.from({ length: 51 }, (_, index) => ({
          kind: 'record',
          key: JSON.stringify(['task', `${OBJECT_REF_ID}:${index}`]),
          label: `Target ${index}`,
        })),
      }).success
    ).toBe(false)
    expect(
      BoardQueryRelationGroupingSchema.safeParse({
        ...grouping,
        groups: [{ kind: 'record', key: OBJECT_REF_ID, label: 'Invalid bare identifier' }],
      }).success
    ).toBe(false)
    expect(
      BoardQueryProjectedRowSchema.safeParse({
        object_ref_id: OBJECT_REF_ID,
        record_id: OBJECT_REF_ID,
        cells: {},
        relation_group_keys: [JSON.stringify(['task', OBJECT_REF_ID]), null],
      }).success
    ).toBe(true)
  })

  it('carries option-backed cells as option keys, never option ids', () => {
    const selectId = '10000000-0000-4000-8000-0000000000b1'
    const tagsId = '10000000-0000-4000-8000-0000000000b2'
    const row = (cells: Record<string, unknown>) =>
      BoardQueryProjectedRowSchema.safeParse({
        object_ref_id: OBJECT_REF_ID,
        record_id: OBJECT_REF_ID,
        cells,
      }).success
    expect(row({ [selectId]: { option_key: 'high' }, [tagsId]: { option_keys: ['a', 'b'] } })).toBe(
      true
    )
    expect(row({ [tagsId]: { option_keys: [] } })).toBe(true)
    expect(row({ [selectId]: null, [tagsId]: null })).toBe(true)
    expect(row({ [selectId]: { option_id: OBJECT_REF_ID } })).toBe(false)
    expect(row({ [selectId]: { option_key: ' padded ' } })).toBe(false)
  })

  it('still parses a projected fixture written before writability, tokens and memberships', () => {
    // The exact shape the web fixtures and TaskQueryTable were written against: no `writable`,
    // no `cell_tokens`, no `board_membership_id`. All three are additive.
    const fieldId = '10000000-0000-4000-8000-000000000001'
    const legacyProjected = {
      storage_present: true,
      mode: 'read_only',
      entity_type_key: 'task',
      board_id: null,
      row_mode: 'projected',
      fields: [
        {
          field: { scope: 'object', field_id: fieldId },
          field_key: 'title',
          field_type: 'text',
          name: 'Title',
        },
      ],
      rows: [
        { object_ref_id: OBJECT_REF_ID, record_id: OBJECT_REF_ID, cells: { [fieldId]: null } },
      ],
      has_more: false,
      next_cursor: null,
      page_size: 50,
    }
    const parsed = BoardQueryProjectedResultResponseSchema.safeParse(legacyProjected)
    expect(parsed.success).toBe(true)
    // Parsing adds nothing: absent stays absent, and absent `writable` reads as not writable.
    expect(parsed.data).toEqual(legacyProjected)
    expect(parsed.data?.fields[0]?.writable === true).toBe(false)
    expect('writable' in (parsed.data?.fields[0] ?? {})).toBe(false)
  })

  it('accepts per-cell tokens, a null observed absence, a membership id and optional writability', () => {
    const fieldId = '10000000-0000-4000-8000-000000000001'
    const valueId = '10000000-0000-4000-8000-0000000000aa'
    const row = {
      object_ref_id: OBJECT_REF_ID,
      record_id: OBJECT_REF_ID,
      cells: { [fieldId]: { text: 'Ship it' } },
    }
    const projectedField = {
      field: { scope: 'object', field_id: fieldId },
      field_key: 'client_code',
      field_type: 'text',
      name: 'Client code',
    }
    // Additive: a row without tokens is exactly the row it was.
    expect(BoardQueryProjectedRowSchema.safeParse(row).success).toBe(true)
    expect(
      BoardQueryProjectedRowSchema.safeParse({
        ...row,
        cell_tokens: { [fieldId]: { value_id: valueId, value_revision: '9007199254740993' } },
      }).success
    ).toBe(true)
    expect(
      BoardQueryProjectedRowSchema.safeParse({ ...row, cell_tokens: { [fieldId]: null } }).success
    ).toBe(true)
    for (const revision of ['0', '01', '-1', '1.5', '1'.padEnd(19, '0'), 4]) {
      expect(
        BoardQueryProjectedRowSchema.safeParse({
          ...row,
          cell_tokens: { [fieldId]: { value_id: valueId, value_revision: revision } },
        }).success
      ).toBe(false)
    }
    expect(
      BoardQueryProjectedRowSchema.safeParse({
        ...row,
        cell_tokens: { [fieldId]: { value_id: valueId, value_revision: '2', extra: true } },
      }).success
    ).toBe(false)
    expect(
      BoardQueryProjectedRowSchema.safeParse({
        ...row,
        board_membership_id: valueId,
        cell_tokens: { [fieldId]: null },
      }).success
    ).toBe(true)
    expect(
      BoardQueryProjectedRowSchema.safeParse({ ...row, board_membership_id: 'membership-1' })
        .success
    ).toBe(false)
    // Kanban move inputs: the membership and its version as a positive decimal string.
    expect(
      BoardQueryProjectedRowSchema.safeParse({
        ...row,
        board_membership_id: valueId,
        membership_version: '9007199254740993',
      }).success
    ).toBe(true)
    // Bounded like the server's check: a positive int8 has at most 19 digits.
    expect(
      BoardQueryProjectedRowSchema.safeParse({
        ...row,
        board_membership_id: valueId,
        membership_version: '9223372036854775807',
      }).success
    ).toBe(true)
    for (const version of ['0', '07', '-1', '1.0', 7, '1'.padEnd(20, '0')]) {
      expect(
        BoardQueryProjectedRowSchema.safeParse({
          ...row,
          board_membership_id: valueId,
          membership_version: version,
        }).success
      ).toBe(false)
    }
    expect(BoardQueryProjectedFieldSchema.safeParse(projectedField).success).toBe(true)
    expect(
      BoardQueryProjectedFieldSchema.safeParse({ ...projectedField, writable: true }).success
    ).toBe(true)
    expect(
      BoardQueryProjectedFieldSchema.safeParse({ ...projectedField, writable: 'yes' }).success
    ).toBe(false)
  })

  it('keeps legacy Task rows free of projected-mode fields', () => {
    const legacy = populatedResponse()
    expect(legacy).not.toHaveProperty('row_mode')
    expect(legacy).not.toHaveProperty('fields')
    expect(BoardQueryResultReadSchema.safeParse(boardQueryResultReadLoaded(legacy)).success).toBe(
      true
    )
  })

  it('keeps computed exact values typed and distinguishes unavailable from empty', () => {
    expect(
      BoardQueryComputedCellSchema.safeParse({
        state: 'available',
        type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
        value: '90071992547409931234',
      }).success
    ).toBe(true)
    expect(
      BoardQueryComputedCellSchema.safeParse({
        state: 'available',
        type: { kind: 'boolean' },
        value: null,
      }).success
    ).toBe(true)
    expect(
      BoardQueryComputedCellSchema.safeParse({
        state: 'unavailable',
        reason: 'dependency_unavailable',
      }).success
    ).toBe(true)
    for (const invalid of [
      { state: 'available', type: { kind: 'boolean' }, value: 'true' },
      { state: 'available', type: { kind: 'scalar' }, value: true },
      { state: 'available', type: { kind: 'basis_points' }, value: '1.5' },
      { state: 'available', type: { kind: 'date' }, value: '2026-02-30' },
      { state: 'available', type: { kind: 'date' }, value: '2026-02-30T00:00:00Z' },
      { state: 'available', type: { kind: 'date' }, value: '2026-99-99' },
      { state: 'available', type: { kind: 'date' }, value: '2026-01-01T99:00:00Z' },
      {
        state: 'available',
        type: { kind: 'minor_units', currency: 'eu1', scale: 2 },
        value: '100',
      },
      {
        state: 'available',
        type: { kind: 'minor_units', currency: 'EUR', scale: 9 },
        value: '100',
      },
    ]) {
      expect(BoardQueryComputedCellSchema.safeParse(invalid).success).toBe(false)
    }
  })
})

describe('boardFieldValueFromColumns is the inverse of the frozen input mapping', () => {
  const column = {
    value_text: 'text value',
    value_number: 12.5,
    value_boolean: true,
    value_date: '2026-09-08',
    value_datetime: '2026-09-08T10:00:00.000Z',
    value_date_end: '2026-09-09',
    value_json: null,
    option_id: 'ignored-runtime-id',
  }

  it('reads back exactly the columns the type populates, and never option_id', () => {
    for (const fieldType of BOARD_ENTITY_FIELD_TYPES_V1) {
      const optionKeys =
        boardFieldStorage(fieldType).kind === 'option_single'
          ? ['open']
          : boardFieldStorage(fieldType).kind === 'option_mapping'
            ? ['red', 'blue']
            : []
      const value = boardFieldValueFromColumns(fieldType, column, optionKeys)
      expect(JSON.stringify(value), fieldType).not.toContain('ignored-runtime-id')
      expect(boardFieldValueInputColumns(value), fieldType).toEqual(
        boardFieldValueColumns(fieldType)
      )
      const { kind } = boardFieldStorage(fieldType)
      expect(boardFieldValueInputOptionKeys(value), fieldType).toEqual(
        kind === 'option_mapping' ? ['red', 'blue'] : []
      )
      expect(value.option_key ?? null, fieldType).toBe(kind === 'option_single' ? 'open' : null)
    }
  })

  it('leaves every column the type does not populate out of the read-back value', () => {
    for (const fieldType of BOARD_ENTITY_FIELD_TYPES_V1) {
      const value = boardFieldValueFromColumns(fieldType, column, [])
      const populated = new Set<string>(boardFieldValueColumns(fieldType))
      for (const candidate of BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1) {
        if (populated.has(candidate)) continue
        expect(boardFieldValueInputColumns(value), `${fieldType}/${candidate}`).not.toContain(
          candidate
        )
      }
    }
  })

  it('never reads value_json back, because no v1 field type maps to it', () => {
    for (const fieldType of BOARD_ENTITY_FIELD_TYPES_V1) {
      const value = boardFieldValueFromColumns(
        fieldType as BoardEntityFieldType,
        { ...column, value_json: { leaked: true } },
        []
      )
      expect(JSON.stringify(value), fieldType).not.toContain('leaked')
    }
  })
})


describe('Board query test registry carrier', () => {
  it('round-trips the reviewed marker reason on an otherwise unchanged projected record', () => {
    const row = {object_ref_id:'10000000-0000-4000-8000-000000000001',
      record_id:'20000000-0000-4000-8000-000000000001',cells:{},
      is_test:true,test_marker_reason:'pattern-era test candidate (5.64 S3, 09.11.)'}
    expect(BoardQueryProjectedRowSchema.parse(row)).toEqual(row)
    expect(BoardQueryProjectedRowSchema.safeParse({...row,is_test:'true'}).success).toBe(false)
    expect(BoardQueryProjectedRowSchema.safeParse({...row,test_marker_reason:123}).success).toBe(false)
    expect(BoardQueryProjectedRowSchema.parse({object_ref_id:row.object_ref_id,record_id:row.record_id,cells:{}}))
      .not.toHaveProperty('is_test')
  })
})
