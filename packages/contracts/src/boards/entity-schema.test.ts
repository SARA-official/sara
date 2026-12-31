import { describe, expect, it } from 'vitest'
import { BOARD_MANIFEST_FIELD_TYPES_V1 } from './manifest-v1'
import {
  BOARD_ENTITY_FIELD_STORAGE_V1,
  BOARD_ENTITY_FIELD_TYPES_V1,
  BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1,
  BOARD_FIELD_VALUE_INPUT_COLUMN_V1,
  BOARD_FIELD_VALUE_INPUT_KEYS_V1,
  BOARD_UNIQUE_CAPABLE_FIELD_TYPES_V1,
  BoardFieldValueInputSchema,
  boardFieldValueInputColumns,
  boardFieldValueInputOptionKeys,
  boardFieldValueInputUnmappedColumns,
  boardRelationCardinalityFromConfig,
  boardRelationTargetEntityTypeKeys,
  BoardEntitySchemaResponseSchema,
  boardFieldIsComputed,
  boardFieldIsRelation,
  boardFieldNullValueColumns,
  boardFieldStoresValueRow,
  boardFieldSupportsOptions,
  boardFieldSupportsUnique,
  boardFieldValueColumns,
  evaluateBoardFieldDefinitionRules,
  evaluateBoardFieldValueRules,
  type BoardEntityFieldType,
  type BoardFieldDefinitionShape,
} from './entity-schema'

const id = (suffix: string) => `00000000-0000-4000-8000-${suffix.padStart(12, '0')}`

const objectField: BoardFieldDefinitionShape = {
  field_type: 'text',
  scope: 'object',
  board_id: null,
  is_system: false,
  native_column: null,
  is_required: false,
  is_unique: false,
  introduced_in_schema_version: 1,
  retired_in_schema_version: null,
}

const boardLocalField: BoardFieldDefinitionShape = {
  ...objectField,
  scope: 'board_membership',
  board_id: id('1'),
}

describe('BRD3 field-type enum', () => {
  it('is closed at the eighteen types the frozen contract lists', () => {
    expect([...BOARD_ENTITY_FIELD_TYPES_V1]).toEqual([
      'text',
      'rich_text',
      'url',
      'email',
      'number',
      'human_hours',
      'checkbox',
      'date',
      'datetime',
      'date_range',
      'select',
      'status',
      'multi_select',
      'user',
      'ai_employee',
      'relation',
      'formula',
      'rollup',
    ])
    expect(new Set(BOARD_ENTITY_FIELD_TYPES_V1).size).toBe(BOARD_ENTITY_FIELD_TYPES_V1.length)
  })

  it('gives every type exactly one storage shape and no orphan mapping entry', () => {
    expect(Object.keys(BOARD_ENTITY_FIELD_STORAGE_V1).sort()).toEqual(
      [...BOARD_ENTITY_FIELD_TYPES_V1].sort()
    )
  })

  it.each(BOARD_ENTITY_FIELD_TYPES_V1)(
    '%s maps to the frozen typed columns and nulls every other column',
    (fieldType) => {
      const populated = boardFieldValueColumns(fieldType)
      const nulled = boardFieldNullValueColumns(fieldType)
      expect([...populated, ...nulled].sort()).toEqual(
        [...BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1].sort()
      )
      expect(populated.some((column) => nulled.includes(column))).toBe(false)
    }
  )

  it('pins the exact typed-column mapping from the contract table', () => {
    const mapping = Object.fromEntries(
      BOARD_ENTITY_FIELD_TYPES_V1.map((fieldType) => [
        fieldType,
        [...boardFieldValueColumns(fieldType)],
      ])
    )
    expect(mapping).toEqual({
      text: ['value_text'],
      rich_text: ['value_text'],
      url: ['value_text'],
      email: ['value_text'],
      number: ['value_number'],
      human_hours: ['value_number'],
      checkbox: ['value_boolean'],
      date: ['value_date'],
      datetime: ['value_datetime'],
      date_range: ['value_date', 'value_date_end'],
      select: ['option_id'],
      status: ['option_id'],
      multi_select: [],
      user: ['value_text'],
      ai_employee: ['value_text'],
      relation: [],
      formula: [],
      rollup: [],
    })
  })

  it('leaves value_json unmapped in v1, so the per-type check always nulls it', () => {
    const mapped = new Set(
      BOARD_ENTITY_FIELD_TYPES_V1.flatMap((fieldType) => [...boardFieldValueColumns(fieldType)])
    )
    expect(mapped.has('value_json')).toBe(false)
  })

  it('derives the option-bearing, relation and computed types from the mapping', () => {
    const supportsOptions = BOARD_ENTITY_FIELD_TYPES_V1.filter(boardFieldSupportsOptions)
    expect([...supportsOptions]).toEqual(['select', 'status', 'multi_select'])
    expect(BOARD_ENTITY_FIELD_TYPES_V1.filter(boardFieldIsRelation)).toEqual(['relation'])
    expect(BOARD_ENTITY_FIELD_TYPES_V1.filter(boardFieldIsComputed)).toEqual(['formula', 'rollup'])
    expect(BOARD_ENTITY_FIELD_TYPES_V1.filter((t) => !boardFieldStoresValueRow(t))).toEqual([
      'relation',
      'formula',
      'rollup',
    ])
    expect(BOARD_ENTITY_FIELD_TYPES_V1.filter(boardFieldSupportsUnique)).toEqual([
      ...BOARD_UNIQUE_CAPABLE_FIELD_TYPES_V1,
    ])
  })

  /**
   * The manifest enum is BRD11's wire vocabulary and diverges from BRD3's storage enum on purpose.
   * Asserting the exact delta keeps it a reviewed decision: if either list moves, this fails and
   * somebody has to say which contract changed, instead of the two drifting apart in silence.
   */
  it('diverges from the BRD11 manifest enum in exactly the documented places', () => {
    const manifest = new Set<string>(BOARD_MANIFEST_FIELD_TYPES_V1)
    const runtime = new Set<string>(BOARD_ENTITY_FIELD_TYPES_V1)
    const manifestOnly = [...manifest].filter((t) => !runtime.has(t)).sort()
    const runtimeOnly = [...runtime].filter((t) => !manifest.has(t)).sort()

    // Entity-named manifest members are `relation` fields whose config names the target type.
    expect(manifestOnly).toEqual([
      'asset',
      'company',
      'contact',
      'goal',
      'hat',
      'initiative',
      'milestone',
      'project',
      'task',
    ])
    // `datetime` has storage in BRD3 and no manifest member: a BRD11 gap, recorded not smoothed.
    expect(runtimeOnly).toEqual(['datetime'])
  })
})

describe('BRD3 field-definition rules', () => {
  it('accepts a plain object-scoped field', () => {
    expect(evaluateBoardFieldDefinitionRules(objectField)).toEqual([])
  })

  it('accepts a plain Board-local field', () => {
    expect(evaluateBoardFieldDefinitionRules(boardLocalField)).toEqual([])
  })

  it('rejects required on Board-local scope', () => {
    expect(evaluateBoardFieldDefinitionRules({ ...boardLocalField, is_required: true })).toContain(
      'board_local_field_cannot_be_required'
    )
  })

  it('rejects unique on Board-local scope', () => {
    expect(evaluateBoardFieldDefinitionRules({ ...boardLocalField, is_unique: true })).toContain(
      'board_local_field_cannot_be_unique'
    )
  })

  it('rejects a relation-typed Board-local field', () => {
    expect(
      evaluateBoardFieldDefinitionRules({ ...boardLocalField, field_type: 'relation' })
    ).toContain('board_local_field_cannot_be_relation')
  })

  it.each(['checkbox', 'select', 'date', 'multi_select', 'relation', 'formula'] as const)(
    'rejects unique on the unsupported type %s',
    (fieldType) => {
      expect(
        evaluateBoardFieldDefinitionRules({
          ...objectField,
          field_type: fieldType,
          is_unique: true,
        })
      ).toContain('unique_unsupported_for_field_type')
    }
  )

  it.each(BOARD_UNIQUE_CAPABLE_FIELD_TYPES_V1)('permits unique on %s', (fieldType) => {
    expect(
      evaluateBoardFieldDefinitionRules({
        ...objectField,
        field_type: fieldType as BoardEntityFieldType,
        is_unique: true,
      })
    ).toEqual([])
  })

  it('binds board_id to scope in both directions', () => {
    expect(evaluateBoardFieldDefinitionRules({ ...objectField, board_id: id('2') })).toContain(
      'object_scope_requires_null_board_id'
    )
    expect(evaluateBoardFieldDefinitionRules({ ...boardLocalField, board_id: null })).toContain(
      'board_membership_scope_requires_board_id'
    )
  })

  it('binds is_system to object scope and a native column', () => {
    expect(
      evaluateBoardFieldDefinitionRules({
        ...boardLocalField,
        is_system: true,
        native_column: 'title',
      })
    ).toContain('system_field_requires_object_scope')
    expect(evaluateBoardFieldDefinitionRules({ ...objectField, is_system: true })).toContain(
      'system_field_requires_native_column'
    )
    expect(evaluateBoardFieldDefinitionRules({ ...objectField, native_column: 'title' })).toContain(
      'native_column_requires_system_field'
    )
    expect(
      evaluateBoardFieldDefinitionRules({ ...objectField, is_system: true, native_column: 'title' })
    ).toEqual([])
  })

  it('rejects an option set on a type that cannot own options', () => {
    expect(evaluateBoardFieldDefinitionRules({ ...objectField, has_options: true })).toContain(
      'options_unsupported_for_field_type'
    )
    expect(
      evaluateBoardFieldDefinitionRules({ ...objectField, field_type: 'status', has_options: true })
    ).toEqual([])
  })

  it('keeps schema versions positive and monotonic', () => {
    expect(
      evaluateBoardFieldDefinitionRules({ ...objectField, introduced_in_schema_version: 0 })
    ).toContain('introduced_schema_version_must_be_positive')
    expect(
      evaluateBoardFieldDefinitionRules({
        ...objectField,
        introduced_in_schema_version: 3,
        retired_in_schema_version: 3,
      })
    ).toContain('retired_schema_version_must_exceed_introduced')
    expect(
      evaluateBoardFieldDefinitionRules({
        ...objectField,
        introduced_in_schema_version: 3,
        retired_in_schema_version: 4,
      })
    ).toEqual([])
  })

  it('reports every violation at once rather than stopping at the first', () => {
    expect(
      evaluateBoardFieldDefinitionRules({
        ...boardLocalField,
        field_type: 'relation',
        is_required: true,
        is_unique: true,
      }).sort()
    ).toEqual([
      'board_local_field_cannot_be_relation',
      'board_local_field_cannot_be_required',
      'board_local_field_cannot_be_unique',
      'unique_unsupported_for_field_type',
    ])
  })
})

describe('BRD3 value-write rules', () => {
  it('accepts a well-shaped scalar write', () => {
    expect(
      evaluateBoardFieldValueRules({
        field_type: 'number',
        field_is_system: false,
        populated_columns: ['value_number'],
      })
    ).toEqual([])
  })

  it('rejects a value row for a relation field', () => {
    expect(
      evaluateBoardFieldValueRules({
        field_type: 'relation',
        field_is_system: false,
        populated_columns: ['value_text'],
      })
    ).toContain('relation_field_rejects_value_row')
  })

  it.each(['formula', 'rollup'] as const)('rejects a value write against %s', (fieldType) => {
    expect(
      evaluateBoardFieldValueRules({
        field_type: fieldType,
        field_is_system: false,
        populated_columns: ['value_text'],
      })
    ).toContain('computed_field_rejects_value_write')
  })

  it('rejects a value row against an adapter-projected native field', () => {
    expect(
      evaluateBoardFieldValueRules({
        field_type: 'text',
        field_is_system: true,
        populated_columns: ['value_text'],
      })
    ).toContain('system_field_rejects_value_row')
  })

  it('rejects a missing and a foreign typed column', () => {
    expect(
      evaluateBoardFieldValueRules({
        field_type: 'date_range',
        field_is_system: false,
        populated_columns: ['value_date'],
      })
    ).toContain('value_column_missing_for_field_type')
    expect(
      evaluateBoardFieldValueRules({
        field_type: 'text',
        field_is_system: false,
        populated_columns: ['value_text', 'value_number'],
      })
    ).toContain('value_column_forbidden_for_field_type')
  })

  it('requires a date range to end no earlier than it starts', () => {
    const base = {
      field_type: 'date_range',
      field_is_system: false,
      populated_columns: ['value_date', 'value_date_end'],
    } as const
    expect(
      evaluateBoardFieldValueRules({
        ...base,
        value_date: '2026-09-08',
        value_date_end: '2026-09-07',
      })
    ).toContain('date_range_end_before_start')
    expect(
      evaluateBoardFieldValueRules({
        ...base,
        value_date: '2026-09-08',
        value_date_end: '2026-09-08',
      })
    ).toEqual([])
  })

  it('requires at least one child-mapping row for a multi-select value', () => {
    expect(
      evaluateBoardFieldValueRules({
        field_type: 'multi_select',
        field_is_system: false,
        populated_columns: [],
      })
    ).toContain('multi_select_requires_option_mapping')
    expect(
      evaluateBoardFieldValueRules({
        field_type: 'multi_select',
        field_is_system: false,
        populated_columns: [],
        option_mapping_count: 2,
      })
    ).toEqual([])
  })
})

describe('BRD3 schema read disclosure', () => {
  const response = {
    storage_present: true,
    mode: 'read_only' as const,
    board_id: id('1'),
    entity_types: [
      {
        entity_type: {
          id: id('2'),
          key: 'task',
          name_singular: 'Task',
          name_plural: 'Tasks',
          description: null,
          icon: null,
          color: null,
          entity_kind: 'system' as const,
          backing_type: 'native_table' as const,
          backing_object_type: 'task',
          backing_table: 'task',
          title_field_id: id('3'),
          schema_version: 1,
          status: 'active' as const,
          archived_at: null,
        },
        fields: [],
        disclosure: {
          entity_type_key: 'task',
          resolved: true,
          adapter_table_present: true,
          retired_field_keys: [],
          unavailable_reason: null,
        },
      },
    ],
  }

  it('parses a fully wired read', () => {
    expect(BoardEntitySchemaResponseSchema.parse(response).entity_types).toHaveLength(1)
  })

  it('separates absent storage from an empty schema and from a missing adapter table', () => {
    const notDeployed = BoardEntitySchemaResponseSchema.parse({
      ...response,
      storage_present: false,
      entity_types: [],
    })
    expect(notDeployed.storage_present).toBe(false)

    const notWired = BoardEntitySchemaResponseSchema.parse({
      ...response,
      entity_types: [
        {
          ...response.entity_types[0],
          disclosure: {
            entity_type_key: 'task',
            resolved: false,
            adapter_table_present: false,
            retired_field_keys: [],
            unavailable_reason: 'adapter_table_missing' as const,
          },
        },
      ],
    })
    expect(notWired.entity_types[0]?.disclosure.unavailable_reason).toBe('adapter_table_missing')

    const empty = BoardEntitySchemaResponseSchema.parse(response)
    expect(empty.storage_present).toBe(true)
    expect(empty.entity_types[0]?.fields).toEqual([])
  })

  it('never accepts a null entity type list in place of a failed dependency', () => {
    expect(() =>
      BoardEntitySchemaResponseSchema.parse({ ...response, entity_types: null })
    ).toThrow()
  })
})

describe('BRD3 value-write wire envelope', () => {
  it('maps every input member onto a real value column, injectively', () => {
    const columns = BOARD_FIELD_VALUE_INPUT_KEYS_V1.map(
      (key) => BOARD_FIELD_VALUE_INPUT_COLUMN_V1[key]
    )
    for (const column of columns) {
      if (column === null) continue
      expect(BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1).toContain(column)
    }
    const mapped = columns.filter((column) => column !== null)
    expect(new Set(mapped).size, 'two members must not write the same column').toBe(mapped.length)
  })

  /**
   * `value_json` is the image of no input member, and that is the point: the frozen storage table
   * maps no field type to it in v1, so a writer that could address it would be able to produce a
   * row the per-type check rejects. Asserting the complement rather than the member list means a
   * future member that claimed `value_json` fails here.
   */
  it('leaves exactly value_json unaddressable from the wire', () => {
    expect(boardFieldValueInputUnmappedColumns()).toEqual(['value_json'])
    expect(BoardFieldValueInputSchema.safeParse({ json: {} }).success).toBe(false)
    expect(BoardFieldValueInputSchema.safeParse({ value_json: {} }).success).toBe(false)
  })

  it('reports populated columns in the frozen column order and ignores null members', () => {
    expect(boardFieldValueInputColumns({ date_end: '2026-09-09', date: '2026-09-08' })).toEqual([
      'value_date',
      'value_date_end',
    ])
    expect(boardFieldValueInputColumns({ text: null, number: null })).toEqual([])
    expect(boardFieldValueInputColumns({})).toEqual([])
    expect(boardFieldValueInputColumns({ option_keys: ['a', 'b'] })).toEqual([])
    expect(boardFieldValueInputOptionKeys({ option_keys: ['a', 'b'] })).toEqual(['a', 'b'])
    expect(boardFieldValueInputOptionKeys({ option_keys: null })).toEqual([])
    expect(boardFieldValueInputOptionKeys({})).toEqual([])
  })

  it('feeds the frozen value rules directly, in both directions', () => {
    expect(
      evaluateBoardFieldValueRules({
        field_type: 'date_range',
        field_is_system: false,
        populated_columns: boardFieldValueInputColumns({
          date: '2026-09-08',
          date_end: '2026-09-09',
        }),
      })
    ).toEqual([])
    expect(
      evaluateBoardFieldValueRules({
        field_type: 'date_range',
        field_is_system: false,
        populated_columns: boardFieldValueInputColumns({ date: '2026-09-08', text: 'x' }),
      })
    ).toContain('value_column_forbidden_for_field_type')
  })

  it('rejects a runtime UUID as an option key and accepts a stable one', () => {
    expect(BoardFieldValueInputSchema.safeParse({ option_key: 'open' }).success).toBe(true)
    expect(BoardFieldValueInputSchema.safeParse({ option_key: id('9') }).success).toBe(false)
    expect(BoardFieldValueInputSchema.safeParse({ option_keys: ['open'] }).success).toBe(true)
    expect(BoardFieldValueInputSchema.safeParse({ option_keys: [id('9')] }).success).toBe(false)
  })

  it('rejects a malformed date and datetime and accepts the frozen shapes', () => {
    expect(BoardFieldValueInputSchema.safeParse({ date: '2026-09-08' }).success).toBe(true)
    expect(BoardFieldValueInputSchema.safeParse({ date: '08.09.2026' }).success).toBe(false)
    expect(
      BoardFieldValueInputSchema.safeParse({ datetime: '2026-09-08T12:00:00.000Z' }).success
    ).toBe(true)
    expect(BoardFieldValueInputSchema.safeParse({ datetime: '2026-09-08' }).success).toBe(false)
  })
})

describe('BRD3 relation field configuration', () => {
  it('treats single as opt-in and everything else as multi', () => {
    expect(boardRelationCardinalityFromConfig({ cardinality: 'single' })).toBe('single')
    expect(boardRelationCardinalityFromConfig({ cardinality: 'multi' })).toBe('multi')
    expect(boardRelationCardinalityFromConfig({})).toBe('multi')
    expect(boardRelationCardinalityFromConfig(null)).toBe('multi')
    expect(boardRelationCardinalityFromConfig(undefined)).toBe('multi')
    expect(boardRelationCardinalityFromConfig({ cardinality: 1 })).toBe('multi')
  })

  it('reads a target restriction only when it is a complete list of keys', () => {
    expect(boardRelationTargetEntityTypeKeys({ target_entity_type_keys: ['contact'] })).toEqual([
      'contact',
    ])
    expect(boardRelationTargetEntityTypeKeys({ target_entity_type_keys: [] })).toEqual([])
    expect(boardRelationTargetEntityTypeKeys({})).toBeNull()
    expect(boardRelationTargetEntityTypeKeys(null)).toBeNull()
    expect(boardRelationTargetEntityTypeKeys({ target_entity_type_keys: 'contact' })).toBeNull()
    expect(
      boardRelationTargetEntityTypeKeys({ target_entity_type_keys: ['contact', 7] })
    ).toBeNull()
  })
})
