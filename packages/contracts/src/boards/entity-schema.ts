import { z } from 'zod'

/**
 * BRD3 entity and typed-field wire contract.
 *
 * This module is the single committed source for the field model frozen in
 * `docs/plans/boards/BRD3-entity-and-field-contract.md`. Everything downstream — the migrations,
 * `EntitySchemaService`, `EntityValueService`, the governed CoreEngine intents and the `/api/boards`
 * reads — derives its enums, its typed-column mapping and its rule set from here rather than
 * restating them. A restatement is a second source of truth for a contract whose whole purpose is
 * to have exactly one.
 *
 * Deliberately NOT the same enum as `BOARD_MANIFEST_FIELD_TYPES_V1` in `./manifest-v1`. That list
 * mixes field types with target entities (`contact`, `company`, `task`, `asset`, …), which the
 * frozen contract rejects: "the frozen enum keeps the types and expresses 'relation to a Contact'
 * as a `relation` field whose `config_json` names the allowed target entity types". The divergence
 * is asserted explicitly in `entity-schema.test.ts` so it stays a reviewed fact rather than drift.
 */

const RUNTIME_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** `object_type` under which a generic custom record is addressed in `object_ref`. */
export const BOARD_CUSTOM_RECORD_OBJECT_TYPE = 'custom_entity_record' as const

/** The one platform-seeded `relationship_type_definition` row Board relation edges carry. */
export const BOARD_FIELD_RELATION_TYPE_KEY = 'board_field_relation' as const

/** Rollout flag values for `SARA_BOARD_ENTITY_SCHEMA_MODE`. */
export const BOARD_ENTITY_SCHEMA_MODES_V1 = ['legacy', 'read_only', 'schema'] as const
export const BOARD_ENTITY_KINDS_V1 = ['system', 'custom'] as const
export const BOARD_ENTITY_BACKING_TYPES_V1 = ['native_table', 'generic_record'] as const
export const BOARD_ENTITY_TYPE_STATUSES_V1 = ['active', 'archived'] as const
export const BOARD_FIELD_SCOPES_V1 = ['object', 'board_membership'] as const
export const BOARD_RECORD_CREATED_BY_TYPES_V1 = ['user', 'agent', 'system', 'import'] as const
export const BOARD_RELATION_CARDINALITIES_V1 = ['single', 'multi'] as const

export type BoardEntitySchemaMode = (typeof BOARD_ENTITY_SCHEMA_MODES_V1)[number]
export type BoardEntityKind = (typeof BOARD_ENTITY_KINDS_V1)[number]
export type BoardEntityBackingType = (typeof BOARD_ENTITY_BACKING_TYPES_V1)[number]
export type BoardEntityTypeStatus = (typeof BOARD_ENTITY_TYPE_STATUSES_V1)[number]
export type BoardFieldScope = (typeof BOARD_FIELD_SCOPES_V1)[number]
export type BoardRecordCreatedByType = (typeof BOARD_RECORD_CREATED_BY_TYPES_V1)[number]
export type BoardRelationCardinality = (typeof BOARD_RELATION_CARDINALITIES_V1)[number]

/**
 * The closed v1 `field_type` enum. Closed means: a value outside this list has no storage shape,
 * so it cannot be written, and adding one is a contract change, not a code change.
 */
export const BOARD_ENTITY_FIELD_TYPES_V1 = [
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
] as const

export type BoardEntityFieldType = (typeof BOARD_ENTITY_FIELD_TYPES_V1)[number]

/**
 * Every value-carrying column on `entity_field_value` and `board_membership_field_value`.
 *
 * `value_json` is present on both tables and is mapped to by no field type in v1: the frozen
 * storage table assigns `rich_text` to `value_text`, and `multi_select` to the child mapping. It is
 * therefore always NULL under the per-type check. That is the frozen contract's shape, recorded
 * here rather than quietly reinterpreted.
 */
export const BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1 = [
  'value_text',
  'value_number',
  'value_boolean',
  'value_date',
  'value_datetime',
  'value_date_end',
  'value_json',
  'option_id',
] as const

export type BoardEntityFieldValueColumn = (typeof BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1)[number]

/**
 * How a field type is physically stored.
 *
 * - `typed_column`   — one value row, the listed typed columns non-null, every other column null.
 * - `option_single`  — one value row carrying `option_id`.
 * - `option_mapping` — one value row with no typed column, plus rows in the multi-select child map.
 * - `relation_edge`  — no value row at all; the value is a row in `object_relationship`.
 * - `not_stored`     — BRD9 computes it; a value write is rejected.
 */
export type BoardFieldStorageKind =
  | 'typed_column'
  | 'option_single'
  | 'option_mapping'
  | 'relation_edge'
  | 'not_stored'

export interface BoardFieldStorage {
  readonly kind: BoardFieldStorageKind
  /** Columns that MUST be non-null for this type. Every other value column MUST be null. */
  readonly columns: readonly BoardEntityFieldValueColumn[]
}

const storage = (
  kind: BoardFieldStorageKind,
  ...columns: BoardEntityFieldValueColumn[]
): BoardFieldStorage => Object.freeze({ kind, columns: Object.freeze(columns) })

/** The frozen contract's "Field types and typed-column mapping" table, as data. */
export const BOARD_ENTITY_FIELD_STORAGE_V1: Readonly<
  Record<BoardEntityFieldType, BoardFieldStorage>
> = Object.freeze({
  text: storage('typed_column', 'value_text'),
  rich_text: storage('typed_column', 'value_text'),
  url: storage('typed_column', 'value_text'),
  email: storage('typed_column', 'value_text'),
  number: storage('typed_column', 'value_number'),
  human_hours: storage('typed_column', 'value_number'),
  checkbox: storage('typed_column', 'value_boolean'),
  date: storage('typed_column', 'value_date'),
  datetime: storage('typed_column', 'value_datetime'),
  date_range: storage('typed_column', 'value_date', 'value_date_end'),
  select: storage('option_single', 'option_id'),
  status: storage('option_single', 'option_id'),
  multi_select: storage('option_mapping'),
  user: storage('typed_column', 'value_text'),
  ai_employee: storage('typed_column', 'value_text'),
  relation: storage('relation_edge'),
  formula: storage('not_stored'),
  rollup: storage('not_stored'),
})

/** Field types on which `is_unique` may be declared. `is_unique` is object-scope only. */
export const BOARD_UNIQUE_CAPABLE_FIELD_TYPES_V1 = ['text', 'url', 'email', 'number'] as const

export function boardFieldStorage(fieldType: BoardEntityFieldType): BoardFieldStorage {
  return BOARD_ENTITY_FIELD_STORAGE_V1[fieldType]
}

/** Columns this type populates. Empty for mapping-, relation- and computed-typed fields. */
export function boardFieldValueColumns(
  fieldType: BoardEntityFieldType
): readonly BoardEntityFieldValueColumn[] {
  return boardFieldStorage(fieldType).columns
}

/** Columns that must be NULL for this type — the complement, derived, never restated. */
export function boardFieldNullValueColumns(
  fieldType: BoardEntityFieldType
): readonly BoardEntityFieldValueColumn[] {
  const populated = new Set<string>(boardFieldValueColumns(fieldType))
  return BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1.filter((column) => !populated.has(column))
}

/** True when a write produces a row in a value table at all. */
export function boardFieldStoresValueRow(fieldType: BoardEntityFieldType): boolean {
  const { kind } = boardFieldStorage(fieldType)
  return kind !== 'relation_edge' && kind !== 'not_stored'
}

/** True for `select`, `status` and `multi_select` — the only types that may own options. */
export function boardFieldSupportsOptions(fieldType: BoardEntityFieldType): boolean {
  const { kind } = boardFieldStorage(fieldType)
  return kind === 'option_single' || kind === 'option_mapping'
}

/** True for `multi_select` — the only type using a child mapping table. */
export function boardFieldUsesOptionMapping(fieldType: BoardEntityFieldType): boolean {
  return boardFieldStorage(fieldType).kind === 'option_mapping'
}

/** True for `relation` — stored as an `object_relationship` edge, never a value row. */
export function boardFieldIsRelation(fieldType: BoardEntityFieldType): boolean {
  return boardFieldStorage(fieldType).kind === 'relation_edge'
}

/** True for `formula` and `rollup` — definition accepted, value write rejected. */
export function boardFieldIsComputed(fieldType: BoardEntityFieldType): boolean {
  return boardFieldStorage(fieldType).kind === 'not_stored'
}

export function boardFieldSupportsUnique(fieldType: BoardEntityFieldType): boolean {
  return (BOARD_UNIQUE_CAPABLE_FIELD_TYPES_V1 as readonly string[]).includes(fieldType)
}

export const BoardStableKeySchema = z
  .string()
  .min(1, 'Stable keys cannot be empty')
  .refine((value) => value === value.trim(), {
    message: 'Stable keys cannot have surrounding whitespace',
  })
  .refine((value) => !RUNTIME_UUID_PATTERN.test(value), {
    message: 'Stable keys cannot be runtime UUIDs',
  })

export const BoardEntityFieldTypeSchema = z.enum(BOARD_ENTITY_FIELD_TYPES_V1)
export const BoardFieldScopeSchema = z.enum(BOARD_FIELD_SCOPES_V1)
export const BoardEntityKindSchema = z.enum(BOARD_ENTITY_KINDS_V1)
export const BoardEntityBackingTypeSchema = z.enum(BOARD_ENTITY_BACKING_TYPES_V1)
export const BoardEntityTypeStatusSchema = z.enum(BOARD_ENTITY_TYPE_STATUSES_V1)
export const BoardEntitySchemaModeSchema = z.enum(BOARD_ENTITY_SCHEMA_MODES_V1)
export const BoardRecordCreatedByTypeSchema = z.enum(BOARD_RECORD_CREATED_BY_TYPES_V1)
export const BoardRelationCardinalitySchema = z.enum(BOARD_RELATION_CARDINALITIES_V1)
export const BoardSchemaVersionSchema = z.number().int().positive()

/**
 * Stable machine codes for every rule the frozen contract states at the service boundary.
 *
 * These are codes, not messages: the governed intents, the services and the tests all name the same
 * violation, and a rule that is enforced only by a database constraint is not listed here — it is
 * listed in the migration contract instead.
 */
export const BOARD_FIELD_RULE_CODES_V1 = [
  'board_local_field_cannot_be_required',
  'board_local_field_cannot_be_unique',
  'board_local_field_cannot_be_relation',
  'unique_unsupported_for_field_type',
  'object_scope_requires_null_board_id',
  'board_membership_scope_requires_board_id',
  'system_field_requires_object_scope',
  'system_field_requires_native_column',
  'native_column_requires_system_field',
  'options_unsupported_for_field_type',
  'introduced_schema_version_must_be_positive',
  'retired_schema_version_must_exceed_introduced',
] as const

export type BoardFieldRuleCode = (typeof BOARD_FIELD_RULE_CODES_V1)[number]

export interface BoardFieldDefinitionShape {
  readonly field_type: BoardEntityFieldType
  readonly scope: BoardFieldScope
  readonly board_id: string | null
  readonly is_system: boolean
  readonly native_column: string | null
  readonly is_required: boolean
  readonly is_unique: boolean
  readonly introduced_in_schema_version: number
  readonly retired_in_schema_version: number | null
  /** Whether the same write declares an option set for this field. */
  readonly has_options?: boolean
}

/**
 * Evaluate every service-boundary field-definition rule and return the codes that were violated.
 *
 * Returning all violations rather than throwing on the first one is deliberate: a governed intent
 * reports what is wrong with a definition, and a surface that shows one of four problems at a time
 * is the "disclosure without a receiver" failure this lane has already paid for.
 */
export function evaluateBoardFieldDefinitionRules(
  definition: BoardFieldDefinitionShape
): BoardFieldRuleCode[] {
  const violations: BoardFieldRuleCode[] = []
  const boardLocal = definition.scope === 'board_membership'

  if (boardLocal && definition.is_required) violations.push('board_local_field_cannot_be_required')
  if (boardLocal && definition.is_unique) violations.push('board_local_field_cannot_be_unique')
  if (boardLocal && boardFieldIsRelation(definition.field_type)) {
    violations.push('board_local_field_cannot_be_relation')
  }
  if (definition.is_unique && !boardFieldSupportsUnique(definition.field_type)) {
    violations.push('unique_unsupported_for_field_type')
  }
  if (definition.scope === 'object' && definition.board_id !== null) {
    violations.push('object_scope_requires_null_board_id')
  }
  if (boardLocal && definition.board_id === null) {
    violations.push('board_membership_scope_requires_board_id')
  }
  if (definition.is_system && definition.scope !== 'object') {
    violations.push('system_field_requires_object_scope')
  }
  if (definition.is_system && definition.native_column === null) {
    violations.push('system_field_requires_native_column')
  }
  if (!definition.is_system && definition.native_column !== null) {
    violations.push('native_column_requires_system_field')
  }
  if (definition.has_options === true && !boardFieldSupportsOptions(definition.field_type)) {
    violations.push('options_unsupported_for_field_type')
  }
  if (
    !Number.isInteger(definition.introduced_in_schema_version) ||
    definition.introduced_in_schema_version < 1
  ) {
    violations.push('introduced_schema_version_must_be_positive')
  }
  if (
    definition.retired_in_schema_version !== null &&
    definition.retired_in_schema_version <= definition.introduced_in_schema_version
  ) {
    violations.push('retired_schema_version_must_exceed_introduced')
  }

  return violations
}

export const BOARD_VALUE_RULE_CODES_V1 = [
  'relation_field_rejects_value_row',
  'computed_field_rejects_value_write',
  'system_field_rejects_value_row',
  'value_column_missing_for_field_type',
  'value_column_forbidden_for_field_type',
  'date_range_end_before_start',
  'multi_select_requires_option_mapping',
] as const

export type BoardValueRuleCode = (typeof BOARD_VALUE_RULE_CODES_V1)[number]

export interface BoardFieldValueShape {
  readonly field_type: BoardEntityFieldType
  readonly field_is_system: boolean
  /** Value columns the write sets to a non-null value. */
  readonly populated_columns: readonly BoardEntityFieldValueColumn[]
  /** Number of option rows the write puts in the multi-select child mapping. */
  readonly option_mapping_count?: number
  readonly value_date?: string | null
  readonly value_date_end?: string | null
}

/**
 * Evaluate every service-boundary value-write rule.
 *
 * The database enforces the same shape by composite foreign key and per-type check; this is the
 * boundary that answers *before* the write, so a governed intent can name the problem instead of
 * surfacing a constraint violation.
 */
export function evaluateBoardFieldValueRules(value: BoardFieldValueShape): BoardValueRuleCode[] {
  const violations: BoardValueRuleCode[] = []

  if (boardFieldIsRelation(value.field_type)) violations.push('relation_field_rejects_value_row')
  if (boardFieldIsComputed(value.field_type)) violations.push('computed_field_rejects_value_write')
  if (value.field_is_system) violations.push('system_field_rejects_value_row')
  if (violations.length > 0) return violations

  const populated = new Set<string>(value.populated_columns)
  for (const column of boardFieldValueColumns(value.field_type)) {
    if (!populated.has(column)) {
      violations.push('value_column_missing_for_field_type')
      break
    }
  }
  for (const column of boardFieldNullValueColumns(value.field_type)) {
    if (populated.has(column)) {
      violations.push('value_column_forbidden_for_field_type')
      break
    }
  }
  if (
    value.field_type === 'date_range' &&
    typeof value.value_date === 'string' &&
    typeof value.value_date_end === 'string' &&
    value.value_date_end < value.value_date
  ) {
    violations.push('date_range_end_before_start')
  }
  if (boardFieldUsesOptionMapping(value.field_type) && (value.option_mapping_count ?? 0) < 1) {
    violations.push('multi_select_requires_option_mapping')
  }

  return violations
}

/**
 * The wire shape of one value write, and the mapping from its members onto the typed columns.
 *
 * A write names values by what they are (`text`, `number`, `option_key`) and never by which
 * physical column they land in, because the column is the storage contract's business and the
 * caller's business is the field. `BOARD_FIELD_VALUE_INPUT_COLUMN_V1` is the one place the two
 * vocabularies meet, so `evaluateBoardFieldValueRules` can judge a write in terms of the frozen
 * per-type column mapping without the service ever restating that mapping.
 *
 * `value_json` is deliberately the image of no input key. The frozen storage table maps no field
 * type to it in v1, so a writer that could populate it would be able to produce a row the per-type
 * check rejects. `boardFieldValueInputUnmappedColumns` states that as a derived fact rather than a
 * comment, and the committed suite asserts it.
 */
export const BOARD_FIELD_VALUE_INPUT_KEYS_V1 = [
  'text',
  'number',
  'boolean',
  'date',
  'datetime',
  'date_end',
  'option_key',
  'option_keys',
] as const

export type BoardFieldValueInputKey = (typeof BOARD_FIELD_VALUE_INPUT_KEYS_V1)[number]

/** Which value column each input member populates. `option_keys` populates none: it is the child
 * mapping, which has no column on the value row. */
export const BOARD_FIELD_VALUE_INPUT_COLUMN_V1: Readonly<
  Record<BoardFieldValueInputKey, BoardEntityFieldValueColumn | null>
> = Object.freeze({
  text: 'value_text',
  number: 'value_number',
  boolean: 'value_boolean',
  date: 'value_date',
  datetime: 'value_datetime',
  date_end: 'value_date_end',
  option_key: 'option_id',
  option_keys: null,
})

export interface BoardFieldValueInput {
  readonly text?: string | null
  readonly number?: number | null
  readonly boolean?: boolean | null
  /** `YYYY-MM-DD`. */
  readonly date?: string | null
  /** ISO-8601 instant. */
  readonly datetime?: string | null
  /** `YYYY-MM-DD`; the end of a `date_range`. */
  readonly date_end?: string | null
  /** The stable option `key`, never a runtime option id. */
  readonly option_key?: string | null
  /** Stable option keys for a `multi_select`. An empty array is not a clear — `null` is. */
  readonly option_keys?: readonly string[] | null
}

/** Value columns the input sets to something non-null, in the frozen column order. */
export function boardFieldValueInputColumns(
  input: BoardFieldValueInput
): readonly BoardEntityFieldValueColumn[] {
  const populated = new Set<BoardEntityFieldValueColumn>()
  for (const key of BOARD_FIELD_VALUE_INPUT_KEYS_V1) {
    const column = BOARD_FIELD_VALUE_INPUT_COLUMN_V1[key]
    if (column === null) continue
    const value = input[key]
    if (value !== undefined && value !== null) populated.add(column)
  }
  return BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1.filter((column) => populated.has(column))
}

/** Stable option keys the input carries for the multi-select child mapping. */
export function boardFieldValueInputOptionKeys(input: BoardFieldValueInput): readonly string[] {
  return input.option_keys === undefined || input.option_keys === null ? [] : [...input.option_keys]
}

/** Value columns no input member can populate. Always exactly `value_json` in v1. */
export function boardFieldValueInputUnmappedColumns(): readonly BoardEntityFieldValueColumn[] {
  const mapped = new Set(
    BOARD_FIELD_VALUE_INPUT_KEYS_V1.map((key) => BOARD_FIELD_VALUE_INPUT_COLUMN_V1[key]).filter(
      (column): column is BoardEntityFieldValueColumn => column !== null
    )
  )
  return BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1.filter((column) => !mapped.has(column))
}

const boardDateOnlySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected date format YYYY-MM-DD')
  .refine(value => {
    const instant = Date.parse(`${value}T00:00:00.000Z`)
    return !value.startsWith('0000-') && Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === value
  }, 'Expected a valid calendar date')

/**
 * One value write on the wire. `null` in place of the whole object is the clear.
 *
 * Every member is optional and nullable so that a caller can send exactly the members its field
 * type has; which members are legal for which type is not restated here, because
 * `evaluateBoardFieldValueRules` already decides it from `BOARD_ENTITY_FIELD_STORAGE_V1`.
 */
export const BoardFieldValueInputSchema = z
  .strictObject({
    text: z.string().nullable().optional(),
    number: z.number().finite().nullable().optional(),
    boolean: z.boolean().nullable().optional(),
    date: boardDateOnlySchema.nullable().optional(),
    datetime: z.string().datetime().nullable().optional(),
    date_end: boardDateOnlySchema.nullable().optional(),
    option_key: BoardStableKeySchema.nullable().optional(),
    option_keys: z.array(BoardStableKeySchema).max(500).nullable().optional(),
  })
  .strict()

/**
 * The value an `is_unique` comparison compares, or `null` when the write carries no comparable
 * value (an empty value takes part in no uniqueness check).
 *
 * The frozen contract: *"Comparison is `btrim(lower(value_text))` for `text`, `url` and `email`,
 * and exact for `number`."* This is the same key `EntityValueService`'s pre-check builds
 * (`value_text.trim().toLowerCase()`, `String(value_number)`), stated once here so the manifest
 * normalizer's seed check and the runtime pre-check cannot drift apart. The constraint trigger
 * remains the authoritative enforcement.
 */
export function boardFieldUniqueComparisonKey(
  fieldType: BoardEntityFieldType,
  value: BoardFieldValueInput
): string | null {
  if (fieldType === 'number') {
    return typeof value.number === 'number' ? String(value.number) : null
  }
  if (fieldType === 'text' || fieldType === 'url' || fieldType === 'email') {
    return typeof value.text === 'string' ? value.text.trim().toLowerCase() : null
  }
  return null
}

/**
 * Rules the service boundary can only decide against stored state.
 *
 * `BOARD_VALUE_RULE_CODES_V1` are decidable from the write alone, so they are a pure function.
 * These are not: each needs the field definition, the option set, the object reference or the
 * existing edge set. They are listed as codes for the same reason as the pure ones — the intents,
 * the services and the tests name the same violation — but they are deliberately a separate list
 * so that "checkable without a database" stays a visible property of the first one.
 */
export const BOARD_VALUE_STATE_RULE_CODES_V1 = [
  'required_field_cannot_be_cleared',
  'unique_value_already_used',
  'option_not_found_for_field',
  'field_scope_mismatch',
  'field_entity_type_mismatch',
  'field_board_mismatch',
  'relation_field_expected',
  'relation_cardinality_single_exceeded',
  'relation_target_entity_type_not_allowed',
  'relation_target_not_in_tenant',
] as const

export type BoardValueStateRuleCode = (typeof BOARD_VALUE_STATE_RULE_CODES_V1)[number]

/**
 * Where a relation field's cardinality and target restriction live.
 *
 * The frozen contract states both belong to `config_json` and names neither key, so the keys are
 * fixed here, in the module every consumer already imports, rather than in whichever service
 * touched them first.
 */
export const BOARD_RELATION_CARDINALITY_CONFIG_KEY = 'cardinality' as const
export const BOARD_RELATION_TARGET_ENTITY_TYPES_CONFIG_KEY = 'target_entity_type_keys' as const

/**
 * A relation field's cardinality.
 *
 * Absent or unreadable config means `multi`: the storage is a graph, whose natural cardinality is
 * many, and the contract describes `single` as the constrained case that an additional deferred
 * constraint trigger enforces. `single` is therefore opt-in, and a field that never declared it
 * does not silently acquire a limit the database would not be enforcing either.
 */
export function boardRelationCardinalityFromConfig(
  config: Record<string, unknown> | null | undefined
): BoardRelationCardinality {
  const declared = config?.[BOARD_RELATION_CARDINALITY_CONFIG_KEY]
  return declared === 'single' ? 'single' : 'multi'
}

/**
 * The entity type keys a relation field may point at, or `null` for an unrestricted relation.
 *
 * `null` is the specification's "generic relation": no target restriction. An empty array is not
 * the same statement and is refused as a restriction that nothing can satisfy, so it also reads
 * back as `null` only when the key is absent.
 */
export function boardRelationTargetEntityTypeKeys(
  config: Record<string, unknown> | null | undefined
): readonly string[] | null {
  const declared = config?.[BOARD_RELATION_TARGET_ENTITY_TYPES_CONFIG_KEY]
  if (!Array.isArray(declared)) return null
  const keys = declared.filter((entry): entry is string => typeof entry === 'string')
  return keys.length === declared.length ? keys : null
}

export const BoardEntityFieldOptionSchema = z.strictObject({
  id: z.string().uuid(),
  field_definition_id: z.string().uuid(),
  key: BoardStableKeySchema,
  label: z.string().trim().min(1),
  color: z.string().nullable(),
  sort_order: z.number().int(),
  is_default: z.boolean(),
  archived_at: z.string().datetime().nullable(),
})

export const BoardNumericUnitSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('scalar') }),
  z.strictObject({ kind: z.literal('basis_points') }),
  z.strictObject({
    kind: z.literal('minor_units'),
    currency: z.string().regex(/^[A-Z]{3}$/),
    scale: z.number().int().min(0).max(8),
  }),
])
export type BoardNumericUnit = z.infer<typeof BoardNumericUnitSchema>

/** The `config_json` key a number field's unit lives under, fixed here like the relation keys. */
export const BOARD_NUMERIC_UNIT_CONFIG_KEY = 'numeric_unit' as const

/**
 * A number field's unit: `scalar` when the key is absent, the parsed unit when it is valid, and
 * `null` when a unit is declared but unreadable — which makes the numeric metrics over that field
 * `unavailable` rather than silently reinterpreting currency as a plain number.
 */
export function boardNumericUnitFromConfig(
  config: Record<string, unknown> | null | undefined
): BoardNumericUnit | null {
  const declared = config?.[BOARD_NUMERIC_UNIT_CONFIG_KEY]
  if (declared === undefined) return { kind: 'scalar' }
  const parsed = BoardNumericUnitSchema.safeParse(declared)
  return parsed.success ? parsed.data : null
}

/** Display metadata reuses the existing numeric storage unit; unrelated keys remain valid. */
export const BoardFieldFormatSchema = z.enum(['plain', 'currency', 'percent', 'phone'])
export type BoardFieldFormat = z.infer<typeof BoardFieldFormatSchema>
export const BoardFieldFormatConfigSchema = z.object({
  format: BoardFieldFormatSchema.optional(),
  decimals: z.number().int().min(0).max(20).optional(),
}).passthrough()

export function normalizeBoardFieldFormatConfig(
  fieldType: BoardEntityFieldType,
  input: Record<string, unknown>,
  existing?: Record<string, unknown>
): Record<string, unknown> {
  const parsed = BoardFieldFormatConfigSchema.parse(input)
  const format = parsed.format
  if (format === undefined) return { ...parsed }
  if ((fieldType === 'number' && format === 'phone') ||
      (fieldType === 'text' && !['plain', 'phone'].includes(format)) ||
      !['number', 'text'].includes(fieldType)) {
    throw new Error('Display format is not supported for this field type')
  }
  const config: Record<string, unknown> = { ...parsed }
  if (config[BOARD_NUMERIC_UNIT_CONFIG_KEY] === undefined && existing?.[BOARD_NUMERIC_UNIT_CONFIG_KEY] !== undefined) {
    config[BOARD_NUMERIC_UNIT_CONFIG_KEY] = existing[BOARD_NUMERIC_UNIT_CONFIG_KEY]
  }
  if (format === 'currency') {
    const unit = boardNumericUnitFromConfig(config)
    if (!unit || unit.kind === 'basis_points') throw new Error('Currency requires a scalar or currency storage unit')
    // Existing minor units keep their scale and currency. New currency fields retain raw major
    // values (scale 0), so adding a display format never silently divides existing values by 100.
    if (unit.kind === 'scalar') config[BOARD_NUMERIC_UNIT_CONFIG_KEY] = { kind: 'minor_units', currency: 'EUR', scale: 0 }
  }
  if (format === 'percent' && boardNumericUnitFromConfig(config)?.kind !== 'scalar') {
    throw new Error('Percent uses raw values from 0 to 100, not minor units or basis points')
  }
  return config
}

export function assertBoardFieldFormatValue(config: Record<string, unknown>, value: BoardFieldValueInput): void {
  if (config.format === 'percent' && value.number != null && (value.number < 0 || value.number > 100)) {
    throw new Error('Percent must be stored from 0 to 100 (15 means 15 %)')
  }
}

export const BoardEntityFieldSchema = z.strictObject({
  id: z.string().uuid(),
  entity_type_id: z.string().uuid(),
  board_id: z.string().uuid().nullable(),
  key: BoardStableKeySchema,
  name: z.string().trim().min(1),
  description: z.string().nullable(),
  field_type: BoardEntityFieldTypeSchema,
  scope: BoardFieldScopeSchema,
  is_system: z.boolean(),
  native_column: z.string().nullable(),
  is_required: z.boolean(),
  is_unique: z.boolean(),
  default_value: z.unknown().nullable(),
  validation_json: z.record(z.string(), z.unknown()),
  config_json: z.record(z.string(), z.unknown()),
  sort_order: z.number().int(),
  introduced_in_schema_version: BoardSchemaVersionSchema,
  retired_in_schema_version: BoardSchemaVersionSchema.nullable(),
  archived_at: z.string().datetime().nullable(),
  /** Server-derived read capability; clients never infer this from field metadata. */
  readable: z.boolean(),
  /** Server-derived write capability; false includes read-only rollout and computed/native fields. */
  writable: z.boolean(),
  options: z.array(BoardEntityFieldOptionSchema),
})

export const BoardEntityTypeSchema = z.strictObject({
  id: z.string().uuid(),
  key: BoardStableKeySchema,
  name_singular: z.string().trim().min(1),
  name_plural: z.string().trim().min(1),
  description: z.string().nullable(),
  icon: z.string().nullable(),
  color: z.string().nullable(),
  entity_kind: BoardEntityKindSchema,
  backing_type: BoardEntityBackingTypeSchema,
  backing_object_type: z.string().nullable(),
  backing_table: z.string().nullable(),
  title_field_id: z.string().uuid().nullable(),
  schema_version: BoardSchemaVersionSchema,
  status: BoardEntityTypeStatusSchema,
  archived_at: z.string().datetime().nullable(),
})

/**
 * Why a schema read could not answer fully for one entity type.
 *
 * A read never returns `null` on a failed dependency, and a surface must be able to tell an entity
 * type with no fields (`resolved: true`, empty `fields`) from one whose adapter table was never
 * created (`adapter_table_present: false`) from one the storage for is not deployed at all
 * (`storage_present: false` at the top level). Those are three different sentences to a user and
 * one of them is not "no data".
 */
export const BoardEntityTypeDisclosureSchema = z.strictObject({
  entity_type_key: BoardStableKeySchema,
  resolved: z.boolean(),
  /** Null for a `generic_record` type, which has no adapter table to check. */
  adapter_table_present: z.boolean().nullable(),
  retired_field_keys: z.array(BoardStableKeySchema),
  unavailable_reason: z
    .enum(['adapter_table_missing', 'entity_type_archived', 'schema_storage_absent'])
    .nullable(),
})

export const BoardEntitySchemaResponseSchema = z.strictObject({
  /** `false` means the BRD3 tables are not present in this database — not "no schema". */
  storage_present: z.boolean(),
  mode: BoardEntitySchemaModeSchema,
  board_id: z.string().uuid().nullable(),
  entity_types: z.array(
    z.strictObject({
      entity_type: BoardEntityTypeSchema,
      fields: z.array(BoardEntityFieldSchema),
      disclosure: BoardEntityTypeDisclosureSchema,
    })
  ),
})

export type BoardEntityFieldOption = z.infer<typeof BoardEntityFieldOptionSchema>
export type BoardEntityField = z.infer<typeof BoardEntityFieldSchema>
export type BoardEntityType = z.infer<typeof BoardEntityTypeSchema>
export type BoardEntityTypeDisclosure = z.infer<typeof BoardEntityTypeDisclosureSchema>
export type BoardEntitySchemaResponse = z.infer<typeof BoardEntitySchemaResponseSchema>
