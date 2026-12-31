import { z } from 'zod'
import { BoardNumericUnitSchema } from './entity-schema'
import {
  type BoardEntityFieldType,
  type BoardEntityFieldValueColumn,
  BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1,
  BOARD_FIELD_VALUE_INPUT_COLUMN_V1,
  BOARD_FIELD_VALUE_INPUT_KEYS_V1,
  BoardEntityFieldTypeSchema,
  BoardEntitySchemaModeSchema,
  BoardEntitySchemaResponseSchema,
  BoardFieldScopeSchema,
  BoardFieldValueInputSchema,
  BoardStableKeySchema,
  type BoardEntitySchemaMode,
  type BoardEntitySchemaResponse,
  type BoardFieldScope,
  boardFieldStorage,
  boardFieldValueColumns,
} from './entity-schema'
import {
  BOARD_QUERY_GROUPING_MODES_V1,
  BOARD_QUERY_METRICS_MAX_V1,
  BoardQueryGroupKeySchema,
  BoardQueryMetricOperationSchema,
  BoardQueryOptionValueSchema,
  BoardQueryRuntimeFieldRefSchema,
} from './query-ast'

/**
 * BRD3 canonical read envelope: the receiver for the disclosure `entity-schema.ts` produces.
 *
 * `BoardEntitySchemaResponseSchema` already answers "is the storage there" (`storage_present`) and,
 * per entity type, "did this resolve, is its adapter table there, which fields are retired"
 * (`BoardEntityTypeDisclosureSchema`). A read that only produced those would still leave a surface
 * guessing, because a *service* answer only exists when the service answered at all. The frozen
 * contract's sentence is exact:
 *
 *   "A schema read states, per entity type, whether the type resolved, whether its adapter table
 *    exists, and which fields were retired, so a surface can distinguish empty from not-loaded from
 *    not-wired. No endpoint returns null on a failed dependency."
 *
 * Three states, and the third one — *not-loaded* — is not expressible inside the payload, because
 * the payload is what does not exist when a read fails or is switched off. So it lives here, in an
 * envelope wrapped around the payload, together with the rendered sentences that state it:
 *
 * - `storage_state: 'absent'`  — the eight BRD3 tables are not in this database. Today's real
 *   state, for every environment, because the migrations are an open owner decision.
 * - `read_state: 'not_loaded'` — nobody looked, or looking failed. The rollout flag is `legacy`, or
 *   the dependency threw. `storage_state` is then `'unknown'`, never `'absent'`: "we could not
 *   look" and "it is not there" are different sentences, the same distinction
 *   `censusBoardNativeEntityAdapters` already draws between `unknown` and `absent`.
 * - `content_state: 'empty'`   — the storage exists, the read ran, and there is nothing in it.
 *
 * `data: null` appears on exactly one member of each union, and that member *requires* a non-null
 * `unavailable` naming the reason. A null payload therefore cannot reach a caller without the
 * sentence that explains it, which is the thing "never return null on a failed dependency" is
 * actually protecting against. `boardEntityReadInvariantViolations` asserts that biconditional and
 * seven more, and the committed suite runs it against a damaged envelope per code.
 */

export const BOARD_ENTITY_READ_STATES_V1 = ['loaded', 'not_loaded'] as const
export type BoardEntityReadState = (typeof BOARD_ENTITY_READ_STATES_V1)[number]

/** `unknown` is reserved for `not_loaded`. A measured answer is `present` or `absent`, never both. */
export const BOARD_ENTITY_READ_STORAGE_STATES_V1 = ['present', 'absent', 'unknown'] as const
export type BoardEntityReadStorageState = (typeof BOARD_ENTITY_READ_STORAGE_STATES_V1)[number]

/**
 * `unavailable` is not a third word for empty. It means the question "how much is in there" was
 * never asked, because the storage is absent or the read did not run.
 */
export const BOARD_ENTITY_READ_CONTENT_STATES_V1 = ['populated', 'empty', 'unavailable'] as const
export type BoardEntityReadContentState = (typeof BOARD_ENTITY_READ_CONTENT_STATES_V1)[number]

export const BOARD_ENTITY_READ_UNAVAILABLE_REASONS_V1 = [
  /** `SARA_BOARD_ENTITY_SCHEMA_MODE` is `legacy`, so the read is switched off by rollout. */
  'rollout_mode_disabled',
  /** The read threw before it could answer. The detail carries what it threw. */
  'dependency_failed',
] as const
export type BoardEntityReadUnavailableReason =
  (typeof BOARD_ENTITY_READ_UNAVAILABLE_REASONS_V1)[number]

export const BoardEntityReadUnavailableSchema = z.strictObject({
  reason: z.enum(BOARD_ENTITY_READ_UNAVAILABLE_REASONS_V1),
  /** Human-readable, always non-empty: a reason with no detail is half a disclosure. */
  detail: z.string().min(1),
  /** The machine code the dependency failed with, when it had one. */
  code: z.string().min(1).nullable(),
})
export type BoardEntityReadUnavailable = z.infer<typeof BoardEntityReadUnavailableSchema>

/** Which read a caller is looking at. The label is what the rendered sentences name. */
export const BOARD_ENTITY_READ_SUBJECTS_V1 = [
  'entity_schema',
  'object_values',
  'membership_values',
  /** BRD4 Query Engine (Phase 4): one page of `BoardQuery` results. */
  'board_query',
] as const
export type BoardEntityReadSubject = (typeof BOARD_ENTITY_READ_SUBJECTS_V1)[number]

export const BOARD_ENTITY_READ_SUBJECT_LABELS_V1: Readonly<Record<BoardEntityReadSubject, string>> =
  Object.freeze({
    // Singular-agreeing noun phrases: every rendered sentence puts the label in subject position
    // ("… was not loaded", "… is empty"), and "values was not loaded" is not a sentence.
    entity_schema: 'Board entity schema',
    object_values: 'Board object field data',
    membership_values: 'Board-local field data',
    board_query: 'Board query result',
  })

// -------------------------------------------------------------------------------------------------
// Value read payload
// -------------------------------------------------------------------------------------------------

/**
 * One stored value, read back in the same vocabulary a write uses.
 *
 * `value` is a `BoardFieldValueInput`, not a row: a caller that wrote `{ text: 'x' }` reads back
 * `{ text: 'x' }` and never learns which physical column that landed in. The column is the storage
 * contract's business, and `boardFieldValueFromColumns` is the one place the two vocabularies meet
 * on the way out, exactly as `BOARD_FIELD_VALUE_INPUT_COLUMN_V1` is on the way in.
 */
export const BoardEntityValueSchema = z.strictObject({
  scope: BoardFieldScopeSchema,
  field_id: z.string().uuid(),
  field_key: BoardStableKeySchema,
  field_type: BoardEntityFieldTypeSchema,
  value_id: z.string().uuid(),
  /** The record revision for a custom record title. */
  value_revision: z.string().regex(/^[1-9][0-9]{0,17}$/).optional(),
  value: BoardFieldValueInputSchema,
  /** Stable option keys attached to this value, in mapping order. Empty for a non-option field. */
  option_keys: z.array(BoardStableKeySchema),
  updated_at: z.string().datetime().nullable(),
})
export type BoardEntityValue = z.infer<typeof BoardEntityValueSchema>

/** One tenant-authorized live target linked through an object-scoped relation field. */
const BoardEntityRelationTargetBaseSchema = z.strictObject({
  object_ref_id: z.string().uuid(),
  object_id: z.string().uuid(),
  /** Null when a live target has no human-readable display value; callers should localize a fallback. */
  label: z.string().trim().min(1).nullable(),
})
export const BoardEntityRelationTargetSchema = z.discriminatedUnion('object_type', [
  BoardEntityRelationTargetBaseSchema.extend({ object_type: z.enum(['task', 'company', 'contact']) }),
  BoardEntityRelationTargetBaseSchema.extend({
    object_type: z.literal('custom_entity_record'),
    /** Actual type key, needed to route a custom record without guessing its entity family. */
    entity_type_key: BoardStableKeySchema,
  }),
])
export type BoardEntityRelationTarget = z.infer<typeof BoardEntityRelationTargetSchema>

/** Current relation targets grouped by the field that owns their canonical object edges. */
export const BoardEntityRelationTargetGroupSchema = z.strictObject({
  field_id: z.string().uuid(),
  targets: z.array(BoardEntityRelationTargetSchema),
  /** Missing means coverage was not measured; never infer empty from an omitted target. */
  unresolved_target_count: z.number().int().nonnegative().optional(),
})
export type BoardEntityRelationTargetGroup = z.infer<typeof BoardEntityRelationTargetGroupSchema>

/**
 * Why a value read could not answer fully.
 *
 * `subject_present` is the value half of `storage_present`: the tables can exist while the object
 * reference or the Board membership the caller asked about does not. Rendering that as "no values"
 * is the same collapse as rendering absent storage as empty, one level down.
 */
export const BoardEntityValuesDisclosureSchema = z.strictObject({
  /** Did the `object_ref` / `board_membership` row the read addresses exist in this tenant? */
  subject_present: z.boolean(),
  /** The entity type the subject resolved to, or null when it resolved to none. */
  entity_type_key: BoardStableKeySchema.nullable(),
  /** Live, value-carrying fields in scope for this subject. */
  field_count: z.number().int().nonnegative(),
  value_count: z.number().int().nonnegative(),
  /** Fields in scope that hold no value row — "no value" stated, never inferred from absence. */
  fields_without_value_keys: z.array(BoardStableKeySchema),
  unavailable_reason: z
    .enum([
      'schema_storage_absent',
      'subject_not_found',
      'entity_type_unresolved',
      'no_value_carrying_fields',
    ])
    .nullable(),
})
export type BoardEntityValuesDisclosure = z.infer<typeof BoardEntityValuesDisclosureSchema>

export const BoardEntityValuesResponseSchema = z.strictObject({
  /** `false` means the BRD3 tables are not present in this database — not "no values". */
  storage_present: z.boolean(),
  mode: BoardEntitySchemaModeSchema,
  scope: BoardFieldScopeSchema,
  board_id: z.string().uuid().nullable(),
  object_ref_id: z.string().uuid().nullable(),
  board_membership_id: z.string().uuid().nullable(),
  values: z.array(BoardEntityValueSchema),
  /** Present on a Board-scoped object read; relation edges remain separate from value rows. */
  relation_targets: z.array(BoardEntityRelationTargetGroupSchema).optional(),
  disclosure: BoardEntityValuesDisclosureSchema,
})
export type BoardEntityValuesResponse = z.infer<typeof BoardEntityValuesResponseSchema>

/**
 * Turn stored columns back into the write vocabulary, derived from the frozen storage table.
 *
 * Nothing here restates which column a type uses: `boardFieldValueColumns` answers that, and a key
 * whose column this type does not populate is simply absent from the result. `option_key` and
 * `option_keys` come from the resolved option keys rather than from a column, because the frozen
 * mapping assigns `select`/`status` to `option_id` (a runtime id a caller must never see) and
 * `multi_select` to a child mapping with no column on the value row at all.
 */
export function boardFieldValueFromColumns(
  fieldType: BoardEntityFieldType,
  columns: Readonly<Partial<Record<BoardEntityFieldValueColumn, unknown>>>,
  optionKeys: readonly string[]
): z.infer<typeof BoardFieldValueInputSchema> {
  const populated = new Set<BoardEntityFieldValueColumn>(boardFieldValueColumns(fieldType))
  const { kind } = boardFieldStorage(fieldType)
  const value: Record<string, unknown> = {}
  for (const key of BOARD_FIELD_VALUE_INPUT_KEYS_V1) {
    const column = BOARD_FIELD_VALUE_INPUT_COLUMN_V1[key]
    if (column === null) continue
    if (key === 'option_key') {
      if (kind === 'option_single') value.option_key = optionKeys[0] ?? null
      continue
    }
    if (!populated.has(column)) continue
    value[key] = columns[column] ?? null
  }
  if (kind === 'option_mapping') value.option_keys = [...optionKeys]
  // The declared return type is the *parsed* shape of `BoardFieldValueInputSchema`, whose
  // `option_keys` is a mutable array, and not the `BoardFieldValueInput` interface, whose is
  // `readonly`. Every array here is freshly built, so the parsed shape is the honest one — and it
  // is assignable to `BoardFieldValueInput`, which is the direction a read needs.
  return value as z.infer<typeof BoardFieldValueInputSchema>
}

/** Every value column, so a caller can hand a whole row to `boardFieldValueFromColumns`. */
export const BOARD_ENTITY_VALUE_READ_COLUMNS_V1 = BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1

// -------------------------------------------------------------------------------------------------
// Query result read payload — BRD4 Query Engine, Phase 4
// -------------------------------------------------------------------------------------------------

/**
 * One row of a compiled `BoardQuery` result page.
 *
 * The compiler owns the projected field set. This envelope deliberately does not duplicate the
 * native adapter registry; it only requires a JSON-object row.
 */
export const BoardQueryResultRowSchema = z.record(z.string(), z.unknown())
export type BoardQueryResultRow = z.infer<typeof BoardQueryResultRowSchema>

/**
 * The optimistic-concurrency token of one Board cell, exactly as the inline cell write expects it
 * back: the value row's id and its database-owned `value_revision` (a `BIGINT`, carried as a
 * decimal string so no precision is lost). The pattern is the cell-write route's `expected` rule.
 */
export const BoardQueryCellTokenSchema = z.strictObject({
  value_id: z.string().uuid(),
  value_revision: z.string().regex(/^[1-9][0-9]{0,17}$/),
})
export type BoardQueryCellToken = z.infer<typeof BoardQueryCellTokenSchema>

/** One relation target group; record keys identify semantic type/id pairs, never graph row ids. */
export const BOARD_QUERY_RELATION_GROUP_LIMIT_V1 = 50
export const BOARD_QUERY_RELATION_OVERFLOW_KEY_V1 = '__board_relation_overflow__'
const BoardQueryRelationRecordGroupKeySchema = z
  .string()
  .min(1)
  .max(500)
  .refine((key) => {
    try {
      const identity: unknown = JSON.parse(key)
      return (
        Array.isArray(identity) &&
        identity.length === 2 &&
        identity.every((part) => typeof part === 'string' && part.length > 0) &&
        JSON.stringify(identity) === key
      )
    } catch {
      return false
    }
  }, 'Expected the canonical JSON tuple [object_type, object_id].')
const BoardQueryRelationRowGroupKeySchema = z.union([
  BoardQueryRelationRecordGroupKeySchema,
  z.literal(BOARD_QUERY_RELATION_OVERFLOW_KEY_V1),
])
export const BoardQueryRelationGroupSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('record'),
    key: BoardQueryRelationRecordGroupKeySchema,
    label: z.string().trim().min(1).max(300),
  }),
  z.strictObject({
    kind: z.literal('unassigned'),
    key: z.null(),
    label: z.string().trim().min(1).max(300),
  }),
  z.strictObject({
    kind: z.literal('overflow'),
    key: z.literal(BOARD_QUERY_RELATION_OVERFLOW_KEY_V1),
    label: z.string().trim().min(1).max(300),
  }),
])
export type BoardQueryRelationGroup = z.infer<typeof BoardQueryRelationGroupSchema>

/** Resolved relation groups for the one authorized live field named by the query projection. */
export const BoardQueryRelationGroupingSchema = z.strictObject({
  field: BoardQueryRuntimeFieldRefSchema,
  field_key: BoardStableKeySchema,
  name: z.string().trim().min(1),
  groups: z.array(BoardQueryRelationGroupSchema).max(BOARD_QUERY_RELATION_GROUP_LIMIT_V1),
  /** Count of distinct actual targets and the unassigned bucket, excluding the overflow marker. */
  group_total: z.string().regex(/^(0|[1-9]\d*)$/),
  groups_has_more: z.boolean(),
})
export type BoardQueryRelationGrouping = z.infer<typeof BoardQueryRelationGroupingSchema>

/** Read-only result of evaluating a formula or relation rollup in the row's query snapshot. */
export const BoardQueryComputedCellSchema = z.discriminatedUnion('state', [
  z
    .strictObject({
      state: z.literal('available'),
      type: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('scalar') }),
        z.strictObject({ kind: z.literal('hours') }),
        z.strictObject({ kind: z.literal('basis_points') }),
        z.strictObject({
          kind: z.literal('minor_units'),
          currency: z.string().regex(/^[A-Z]{3}$/),
          scale: z.number().int().min(0).max(8),
        }),
        z.strictObject({ kind: z.literal('boolean') }),
        z.strictObject({ kind: z.literal('text') }),
        z.strictObject({ kind: z.literal('date') }),
      ]),
      /** Exact decimal/integer text; boolean remains boolean and null is a computed empty value. */
      value: z.union([z.string(), z.boolean(), z.null()]),
    })
    .superRefine((cell, context) => {
      const numeric =
        typeof cell.value === 'string' &&
        cell.value.length <= 256 &&
        /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(cell.value)
      const integer =
        typeof cell.value === 'string' &&
        cell.value.length <= 256 &&
        /^-?(?:0|[1-9]\d*)$/.test(cell.value)
      const dateTime =
        typeof cell.value === 'string'
          ? /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(cell.value)
          : null
      const validDate =
        typeof cell.value === 'string' &&
        (/^\d{4}-\d{2}-\d{2}$/.test(cell.value)
          ? Number.isFinite(new Date(`${cell.value}T00:00:00Z`).getTime()) &&
            new Date(`${cell.value}T00:00:00Z`).toISOString().slice(0, 10) === cell.value
          : dateTime !== null &&
            Number.isFinite(new Date(cell.value).getTime()) &&
            new Date(cell.value).toISOString() ===
              `${dateTime[1]}T${dateTime[2]}.${(dateTime[3] ?? '').padEnd(3, '0')}Z`)
      const valid =
        cell.value === null ||
        (cell.type.kind === 'boolean'
          ? typeof cell.value === 'boolean'
          : cell.type.kind === 'text'
            ? typeof cell.value === 'string'
            : cell.type.kind === 'date'
              ? validDate
              : cell.type.kind === 'basis_points' || cell.type.kind === 'minor_units'
                ? integer
                : numeric)
      if (!valid) {
        context.addIssue({
          code: 'custom',
          path: ['value'],
          message: 'Computed value does not match its exact result type.',
        })
      }
    }),
  z.strictObject({
    state: z.literal('unavailable'),
    reason: z.enum([
      'invalid_config',
      'dependency_unavailable',
      'dependency_cycle',
      'type_mismatch',
      'rollup_incomplete',
    ]),
  }),
])
export type BoardQueryComputedCell = z.infer<typeof BoardQueryComputedCellSchema>

/**
 * A projected cell uses the same typed value vocabulary as the canonical BRD3 value reads: `text`,
 * `number`, `boolean`, `date` or `datetime` for the plain types; `{option_key}` for `select` and
 * `status` (the option's stable key, the same key the metrics section groups by); and
 * `{option_keys}` for `multi_select`, in the order the user wrote them — the same order the
 * canonical record read returns — with the options' `sort_order`, then key, only breaking ties.
 * System Task fields can carry the identity of the related object as an option value. `null`
 * means the row has no value for that field; a `multi_select` value without options is `{option_keys: []}`.
 */
const BoardQueryProjectedValueSchema = BoardFieldValueInputSchema.extend({
  option_key: BoardQueryOptionValueSchema.nullable().optional(),
  option_keys: z.array(BoardQueryOptionValueSchema).nullable().optional(),
})

export const BoardQueryProjectedRowSchema = z.strictObject({
  /** Exact explicit title/calendar or tenant-scoped test registry classification. */
  is_test: z.boolean().optional(),
  test_marker_reason: z.string().optional(),
  object_ref_id: z.string().uuid(),
  record_id: z.string().uuid(),
  cells: z.record(
    z.string().uuid(),
    z.union([BoardQueryProjectedValueSchema.nullable(), BoardQueryComputedCellSchema])
  ),
  /**
   * The row's Board membership, which addresses the inline cell write
   * (`PUT /boards/:boardId/memberships/:membershipId/cell`) and the Kanban move. Taken from the row
   * read's own membership join, never from a second read. Present when move inputs
   * (`projection.include_membership` on a Board-scoped query) or cell tokens are available; either
   * path fails closed by dropping it, so its absence never means "not on a Board".
   */
  board_membership_id: z.string().uuid().optional(),
  /**
   * `board_membership.version` as a decimal string: the Kanban move's `expected_object_version`.
   * Present only when move inputs are available (`projection.include_membership` on a Board-scoped
   * query), from the same join. Independent of the value-revision fence: a move compares membership
   * versions, not cell revisions. A positive int8, so at most 19 digits — the same bound the
   * server checks before emitting it.
   */
  membership_version: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .optional(),
  /**
   * Per-cell compare-and-set tokens, read in the same snapshot as `cells`, keyed by field id for
   * the projected fields whose value lives in a value row (native columns have none). `null` is an
   * observed absence of a value row — the token a first write sends. The key is absent unless the
   * value-revision storage fence passed for this request in `schema` mode for a human requester on
   * a Board-scoped query; its absence means "no token", never "no value".
   */
  cell_tokens: z.record(z.string().uuid(), BoardQueryCellTokenSchema.nullable()).optional(),
  /** Page-local memberships in the resolved relation groups; overflow is an explicit group key. */
  relation_group_keys: z.array(BoardQueryRelationRowGroupKeySchema.nullable()).max(50).optional(),
})
export type BoardQueryProjectedRow = z.infer<typeof BoardQueryProjectedRowSchema>

/** Server-resolved disclosure for one selected field; request keys are never echoed as authority. */
export const BoardQueryProjectedFieldSchema = z.strictObject({
  field: BoardQueryRuntimeFieldRefSchema,
  field_key: BoardStableKeySchema,
  field_type: BoardEntityFieldTypeSchema,
  name: z.string().trim().min(1),
  /**
   * A UI hint: this field's cells may be offered for inline editing on this page. Absent means not
   * writable; the server emits only `true`, and only when the canonical `boardFieldValueWriteability`
   * rule admits the field AND the page carries cell tokens. It is never the authority: the cell
   * write enforces its own rules, whatever this says.
   */
  writable: z.boolean().optional(),
})
export type BoardQueryProjectedField = z.infer<typeof BoardQueryProjectedFieldSchema>

// -------------------------------------------------------------------------------------------------
// Metrics section — CB-METRICS
// -------------------------------------------------------------------------------------------------

/**
 * How a numeric field's stored value is to be read. Stored values are exact decimals in this unit;
 * `minor_units` means the stored integer counts `10^-scale` of `currency` (cents for scale 2).
 * Carried in `entity_field_definition.config_json[BOARD_NUMERIC_UNIT_CONFIG_KEY]`; absent means
 * `scalar`.
 */
export { BoardNumericUnitSchema, type BoardNumericUnit, BOARD_NUMERIC_UNIT_CONFIG_KEY, boardNumericUnitFromConfig } from './entity-schema'

/** A PostgreSQL bigint count, transported as a decimal string so it never narrows to a JS number. */
export const BoardMetricCountSchema = z.string().regex(/^(0|[1-9]\d*)$/)
/** An exact decimal (sum, average, numeric min/max) in the field's storage unit. */
export const BoardMetricDecimalSchema = z.string().regex(/^-?(0|[1-9]\d*)(\.\d+)?$/)

/**
 * What kind of string `value` is, so a renderer formats it without inspecting the operation:
 * `count` — a bigint count; `decimal` — an exact decimal in `unit`; `date` — `YYYY-MM-DD`;
 * `datetime` — an ISO-8601 instant.
 */
export const BOARD_QUERY_METRIC_VALUE_KINDS_V1 = ['count', 'decimal', 'date', 'datetime'] as const
export type BoardQueryMetricValueKind = (typeof BOARD_QUERY_METRIC_VALUE_KINDS_V1)[number]

/** Decimal places of an `average` value. Rounded half away from zero from the exact quotient. */
export const BOARD_QUERY_METRIC_AVERAGE_SCALE_V1 = 4

export const BoardQueryMetricDescriptorSchema = z.strictObject({
  key: BoardStableKeySchema,
  operation: BoardQueryMetricOperationSchema,
  /** Server-resolved field disclosure; `null` for `count_all`. */
  field: z
    .strictObject({
      field: BoardQueryRuntimeFieldRefSchema,
      field_key: BoardStableKeySchema,
      field_type: BoardEntityFieldTypeSchema,
      name: z.string().trim().min(1),
    })
    .nullable(),
  filtered: z.boolean(),
  value_kind: z.enum(BOARD_QUERY_METRIC_VALUE_KINDS_V1),
  /** Present for `sum`/`average`/`min`/`max` over a number field; `null` for counts and dates. */
  unit: BoardNumericUnitSchema.nullable(),
})
export type BoardQueryMetricDescriptor = z.infer<typeof BoardQueryMetricDescriptorSchema>

export const BOARD_QUERY_METRIC_EMPTY_REASONS_V1 = ['no_objects', 'no_values'] as const
export const BOARD_QUERY_METRIC_UNAVAILABLE_REASONS_V1 = [
  /** The aggregate statement failed or timed out; rows may still be usable. */
  'metric_query_failed',
  /** The number field declares a unit this contract cannot read. */
  'numeric_unit_invalid',
] as const

/**
 * One metric value for one population (a group or the whole result).
 *
 * `population_count` is the number of distinct authorized objects the metric ran over (after its
 * own filter); `value_count` of those carry a value; `missing_count` do not. Objects the caller may
 * not read are never part of any of these — a permission failure is not a missing value.
 * An empty sum/average/min/max is `value: null` with `empty_reason`, never a fabricated zero.
 */
export const BoardQueryMetricResultSchema = z.discriminatedUnion('state', [
  z.strictObject({
    key: BoardStableKeySchema,
    state: z.literal('complete'),
    value: z.string().nullable(),
    empty: z.boolean(),
    empty_reason: z.enum(BOARD_QUERY_METRIC_EMPTY_REASONS_V1).nullable(),
    population_count: BoardMetricCountSchema,
    value_count: BoardMetricCountSchema,
    missing_count: BoardMetricCountSchema,
  }),
  z.strictObject({
    key: BoardStableKeySchema,
    state: z.literal('unavailable'),
    value: z.null(),
    unavailable_reason: z.enum(BOARD_QUERY_METRIC_UNAVAILABLE_REASONS_V1),
  }),
])
export type BoardQueryMetricResult = z.infer<typeof BoardQueryMetricResultSchema>

/** Legacy grouping response budget. Native Task group lists return every requested bucket. */
export const BOARD_QUERY_METRIC_GROUP_LIMIT_V1 = 500

export const BoardQueryMetricGroupSchema = z.strictObject({
  /** `null` is the labelled empty bucket: objects with no grouping value. */
  key: BoardQueryGroupKeySchema,
  population_count: BoardMetricCountSchema,
  results: z.array(BoardQueryMetricResultSchema).max(BOARD_QUERY_METRICS_MAX_V1),
  /** Present only when the request asked for a nested grouping. */
  subgroups: z
    .array(
      z.strictObject({
        key: BoardQueryGroupKeySchema,
        population_count: BoardMetricCountSchema,
        results: z.array(BoardQueryMetricResultSchema).max(BOARD_QUERY_METRICS_MAX_V1),
      })
    )
    .optional(),
})
export type BoardQueryMetricGroup = z.infer<typeof BoardQueryMetricGroupSchema>

/**
 * Full-set metrics for one query, computed in the same snapshot as its rows and independent of
 * the row page, cursor, hidden groups and loaded group page.
 *
 * `state`: `complete` — every result is complete; `partial` — at least one result is
 * `unavailable`; `unavailable` — the aggregate statement failed, every result is unavailable, and
 * the rows in the same response are still valid (the same query can be retried).
 */
export const BoardQueryMetricsSectionSchema = z.strictObject({
  state: z.enum(['complete', 'partial', 'unavailable']),
  /** The request time the snapshot was read at (the cursor window anchor). */
  as_of: z.string().datetime(),
  /** The tenant Board query epoch the metrics were read under. */
  data_epoch: z.string().regex(/^[1-9]\d*$/),
  descriptors: z.array(BoardQueryMetricDescriptorSchema).max(BOARD_QUERY_METRICS_MAX_V1),
  grouping: z
    .strictObject({
      field: BoardQueryRuntimeFieldRefSchema,
      field_key: BoardStableKeySchema,
      field_type: BoardEntityFieldTypeSchema,
      name: z.string().trim().min(1),
      mode: z.enum(BOARD_QUERY_GROUPING_MODES_V1),
      subgroup: z
        .strictObject({
          field: BoardQueryRuntimeFieldRefSchema,
          field_key: BoardStableKeySchema,
          field_type: BoardEntityFieldTypeSchema,
          name: z.string().trim().min(1),
          mode: z.enum(BOARD_QUERY_GROUPING_MODES_V1),
        })
        .optional(),
      group_order: z.enum(['option', 'alphabetical', 'count', 'metric']).optional(),
      group_metric_key: BoardStableKeySchema.nullable().optional(),
      show_empty_groups: z.boolean().optional(),
    })
    .nullable(),
  /** `false` when one object can count in several groups; global totals stay distinct. */
  groups_are_additive: z.boolean(),
  global: z.strictObject({
    population_count: BoardMetricCountSchema.nullable(),
    results: z.array(BoardQueryMetricResultSchema).max(BOARD_QUERY_METRICS_MAX_V1),
  }),
  groups: z.array(BoardQueryMetricGroupSchema),
  /** Distinct groups in the full result, hidden ones included; `null` when unavailable. */
  group_total: BoardMetricCountSchema.nullable(),
  hidden_group_count: BoardMetricCountSchema.nullable(),
  groups_has_more: z.boolean(),
})
export type BoardQueryMetricsSection = z.infer<typeof BoardQueryMetricsSectionSchema>

export const BoardQueryFacetOptionSchema = z.strictObject({
  value: z.union([z.string(), z.number(), z.boolean()]).nullable(),
  count: z.number().int().nonnegative(),
})
export type BoardQueryFacetOption = z.infer<typeof BoardQueryFacetOptionSchema>

const BoardQueryResultResponseBaseSchema = z.strictObject({
  /** `false` means the BRD3 storage is absent, not that the query returned an empty page. */
  storage_present: z.boolean(),
  mode: BoardEntitySchemaModeSchema,
  entity_type_key: BoardStableKeySchema,
  board_id: z.string().uuid().nullable(),
  has_more: z.boolean(),
  /** Signed opaque transport cursor. Internal page state never crosses this boundary. */
  next_cursor: z.string().nullable(),
  page_size: z.number().int().nonnegative(),
  /** Full Task match count before pagination, and its board population before view filters. */
  total: z.number().int().nonnegative().optional(),
  unfiltered_total: z.number().int().nonnegative().optional(),
  facets: z.record(BoardStableKeySchema, z.array(BoardQueryFacetOptionSchema)).optional(),
  /** Present only when the query requested `grouping` or `metrics`. */
  metrics: BoardQueryMetricsSectionSchema.optional(),
  /** Present only when a projected query requested relation grouping. */
  relation_grouping: BoardQueryRelationGroupingSchema.optional(),
})

/** Projection absence is the explicit compatibility boundary for the shipped loose Task rows. */
export const BoardQueryLegacyResultResponseSchema = BoardQueryResultResponseBaseSchema.extend({
  rows: z.array(BoardQueryResultRowSchema),
}).strict()

export const BoardQueryProjectedResultResponseSchema = BoardQueryResultResponseBaseSchema.extend({
  row_mode: z.literal('projected'),
  fields: z.array(BoardQueryProjectedFieldSchema).max(50),
  rows: z.array(BoardQueryProjectedRowSchema),
}).strict()

export const BoardQueryResultResponseSchema = z.union([
  BoardQueryProjectedResultResponseSchema,
  BoardQueryLegacyResultResponseSchema,
])
export type BoardQueryResultResponse = z.infer<typeof BoardQueryResultResponseSchema>

// -------------------------------------------------------------------------------------------------
// The envelope
// -------------------------------------------------------------------------------------------------

const loadedMember = <T extends z.ZodTypeAny>(data: T) =>
  z.strictObject({
    read_state: z.literal('loaded'),
    subject: z.enum(BOARD_ENTITY_READ_SUBJECTS_V1),
    storage_state: z.enum(['present', 'absent']),
    content_state: z.enum(BOARD_ENTITY_READ_CONTENT_STATES_V1),
    mode: BoardEntitySchemaModeSchema,
    item_count: z.number().int().nonnegative(),
    unavailable: z.null(),
    /** The rendered disclosure. At least one line, always, in every state. */
    disclosure_lines: z.array(z.string().min(1)).min(1),
    data,
  })

const notLoadedMember = z.strictObject({
  read_state: z.literal('not_loaded'),
  subject: z.enum(BOARD_ENTITY_READ_SUBJECTS_V1),
  storage_state: z.literal('unknown'),
  content_state: z.literal('unavailable'),
  mode: BoardEntitySchemaModeSchema,
  item_count: z.literal(0),
  unavailable: BoardEntityReadUnavailableSchema,
  disclosure_lines: z.array(z.string().min(1)).min(1),
  data: z.null(),
})

export const BoardEntitySchemaReadSchema = z.discriminatedUnion('read_state', [
  loadedMember(BoardEntitySchemaResponseSchema),
  notLoadedMember,
])
export type BoardEntitySchemaRead = z.infer<typeof BoardEntitySchemaReadSchema>

export const BoardEntityValuesReadSchema = z.discriminatedUnion('read_state', [
  loadedMember(BoardEntityValuesResponseSchema),
  notLoadedMember,
])
export type BoardEntityValuesRead = z.infer<typeof BoardEntityValuesReadSchema>

/** The same three-state disclosure envelope, wrapping one Board query result page. */
export const BoardQueryResultReadSchema = z.discriminatedUnion('read_state', [
  loadedMember(BoardQueryResultResponseSchema),
  notLoadedMember,
])
export type BoardQueryResultRead = z.infer<typeof BoardQueryResultReadSchema>

/** The fields every envelope carries, whatever its payload. The renderer needs only these. */
export interface BoardEntityReadSituation {
  readonly subject: BoardEntityReadSubject
  readonly read_state: BoardEntityReadState
  readonly storage_state: BoardEntityReadStorageState
  readonly content_state: BoardEntityReadContentState
  readonly mode: BoardEntitySchemaMode
  readonly item_count: number
  readonly unavailable: BoardEntityReadUnavailable | null
  /** Per-item sentences: an unresolved entity type, a missing adapter table, retired fields. */
  readonly notes: readonly string[]
}

/**
 * The renderer. One sentence for the state, then one per note.
 *
 * This exists because a field nobody renders is not a disclosure. Every surface that shows a BRD3
 * read — the API body itself, a future detail surface, an agent summarising it — renders *these*
 * sentences rather than inventing its own empty state, which is how "no data" ends up standing for
 * four different situations. The committed suite asserts that no two distinguishable situations
 * render the same output, and runs the same check against a renderer per collapsible pair.
 */
export function renderBoardEntityReadDisclosure(
  situation: BoardEntityReadSituation
): readonly string[] {
  const subject = BOARD_ENTITY_READ_SUBJECT_LABELS_V1[situation.subject]

  if (situation.read_state === 'not_loaded') {
    const failure = situation.unavailable
    const head =
      failure !== null && failure.reason === 'rollout_mode_disabled'
        ? `${subject} was not loaded: SARA_BOARD_ENTITY_SCHEMA_MODE is "${situation.mode}", so this read is switched off.`
        : `${subject} was not loaded: the read failed before it could answer (${failure === null ? 'no reason was recorded' : failure.detail}).`
    return [`${head} Not loaded is not empty — nothing here says how much data exists.`]
  }

  if (situation.storage_state === 'absent') {
    return [
      `${subject} storage is absent: the eight BRD3 tables do not exist in this database, so there is nothing here to be empty of.`,
      ...situation.notes,
    ]
  }

  const head =
    situation.content_state === 'empty'
      ? `${subject} is empty: the storage exists, the read ran, and it holds nothing for this subject.`
      : `${subject} loaded ${situation.item_count} ${situation.item_count === 1 ? 'entry' : 'entries'}.`
  return [head, ...situation.notes]
}

/**
 * Every cross-field invariant the envelope must satisfy.
 *
 * The Zod schemas above cannot express these: a strict object cannot say "`storage_state: 'absent'`
 * forbids `content_state: 'empty'`", and that particular pair is the whole point of the slice — it
 * is the collapse that turns "these tables were never created" into "you have no entity types".
 */
export const BOARD_ENTITY_READ_INVARIANT_CODES_V1 = [
  'not_loaded_requires_unknown_storage_state',
  'not_loaded_requires_unavailable_content_state',
  'not_loaded_requires_a_reason',
  'not_loaded_requires_null_data',
  'loaded_requires_no_reason',
  'loaded_requires_data',
  /** Absent storage may not report a content state. Absent is not empty. */
  'absent_storage_cannot_report_content',
  /** Present storage always reports one. Present is never "unavailable". */
  'present_storage_must_report_content',
  'storage_state_must_match_payload_storage_present',
  'item_count_must_match_content_state',
  'disclosure_lines_must_be_rendered',
] as const
export type BoardEntityReadInvariantCode = (typeof BOARD_ENTITY_READ_INVARIANT_CODES_V1)[number]

/** The envelope, seen as data — enough for the invariants, whichever payload it carries. */
export interface BoardEntityReadEnvelopeShape extends BoardEntityReadSituation {
  readonly disclosure_lines: readonly string[]
  readonly data: { readonly storage_present: boolean } | null
}

/**
 * Return every invariant the envelope breaks. Empty is the only pass.
 *
 * All violations, never the first one: an envelope that lies about two things is a different fact
 * from one that lies about one, and a checker that stops at the first is the "one problem at a
 * time" surface this lane has already paid for.
 */
export function boardEntityReadInvariantViolations(
  envelope: BoardEntityReadEnvelopeShape
): BoardEntityReadInvariantCode[] {
  const violations: BoardEntityReadInvariantCode[] = []

  if (envelope.read_state === 'not_loaded') {
    if (envelope.storage_state !== 'unknown') {
      violations.push('not_loaded_requires_unknown_storage_state')
    }
    if (envelope.content_state !== 'unavailable') {
      violations.push('not_loaded_requires_unavailable_content_state')
    }
    if (envelope.unavailable === null) violations.push('not_loaded_requires_a_reason')
    if (envelope.data !== null) violations.push('not_loaded_requires_null_data')
  } else {
    if (envelope.unavailable !== null) violations.push('loaded_requires_no_reason')
    if (envelope.data === null) violations.push('loaded_requires_data')
    if (envelope.storage_state === 'absent' && envelope.content_state !== 'unavailable') {
      violations.push('absent_storage_cannot_report_content')
    }
    if (envelope.storage_state === 'present' && envelope.content_state === 'unavailable') {
      violations.push('present_storage_must_report_content')
    }
    if (
      envelope.storage_state !== 'unknown' &&
      envelope.data !== null &&
      envelope.data.storage_present !== (envelope.storage_state === 'present')
    ) {
      violations.push('storage_state_must_match_payload_storage_present')
    }
  }

  const expectsItems = envelope.content_state === 'populated'
  if (expectsItems !== envelope.item_count > 0)
    violations.push('item_count_must_match_content_state')
  if (envelope.disclosure_lines.length === 0) violations.push('disclosure_lines_must_be_rendered')

  return violations
}

// -------------------------------------------------------------------------------------------------
// Constructors — the only way an envelope is built
// -------------------------------------------------------------------------------------------------

export interface BoardEntityReadFailure {
  readonly reason: BoardEntityReadUnavailableReason
  readonly detail: string
  readonly code?: string | null
}

function notLoaded(
  subject: BoardEntityReadSubject,
  mode: BoardEntitySchemaMode,
  failure: BoardEntityReadFailure
) {
  const unavailable: BoardEntityReadUnavailable = {
    reason: failure.reason,
    detail: failure.detail,
    code: failure.code ?? null,
  }
  const situation = {
    subject,
    read_state: 'not_loaded',
    storage_state: 'unknown',
    content_state: 'unavailable',
    mode,
    item_count: 0,
    unavailable,
  } as const satisfies Omit<BoardEntityReadSituation, 'notes'>
  // The envelope IS the situation, plus the lines rendered from it — never a second copy of the
  // same six fields, because two copies are two chances to disagree about which state this is.
  return {
    ...situation,
    disclosure_lines: [...renderBoardEntityReadDisclosure({ ...situation, notes: [] })],
    data: null,
  }
}

function loaded<T extends { storage_present: boolean; mode: BoardEntitySchemaMode }>(
  subject: BoardEntityReadSubject,
  data: T,
  itemCount: number,
  notes: readonly string[]
) {
  const storage_state = data.storage_present ? ('present' as const) : ('absent' as const)
  const content_state: BoardEntityReadContentState = !data.storage_present
    ? 'unavailable'
    : itemCount > 0
      ? 'populated'
      : 'empty'
  const situation = {
    subject,
    read_state: 'loaded',
    storage_state,
    content_state,
    mode: data.mode,
    item_count: itemCount,
    unavailable: null,
  } as const satisfies Omit<BoardEntityReadSituation, 'notes'>
  return {
    ...situation,
    disclosure_lines: [...renderBoardEntityReadDisclosure({ ...situation, notes })],
    data,
  }
}

/**
 * The per-entity-type notes a schema read discloses.
 *
 * Derived from `BoardEntityTypeDisclosureSchema`, which slice 1 built for exactly this and which
 * nothing has rendered until now. An entity type that resolved cleanly and retired nothing
 * contributes no note, so the notes list is what is *wrong*, not a restatement of the payload.
 */
export function boardEntitySchemaNotes(schema: BoardEntitySchemaResponse): readonly string[] {
  const notes: string[] = []
  for (const entry of schema.entity_types) {
    const { disclosure } = entry
    if (disclosure.unavailable_reason === 'adapter_table_missing') {
      notes.push(
        `Entity type "${disclosure.entity_type_key}" is not wired: its native backing table does not exist in this database, so its fields cannot be read from it.`
      )
    } else if (disclosure.unavailable_reason === 'entity_type_archived') {
      notes.push(`Entity type "${disclosure.entity_type_key}" is archived.`)
    } else if (disclosure.unavailable_reason === 'schema_storage_absent') {
      notes.push(`Entity type "${disclosure.entity_type_key}" has no storage in this database.`)
    }
    if (disclosure.retired_field_keys.length > 0) {
      notes.push(
        `Entity type "${disclosure.entity_type_key}" has ${disclosure.retired_field_keys.length} retired field(s): ${disclosure.retired_field_keys.join(', ')}.`
      )
    }
  }
  return notes
}

/** The notes a value read discloses, derived from its own disclosure block. */
export function boardEntityValuesNotes(response: BoardEntityValuesResponse): readonly string[] {
  const notes: string[] = []
  const { disclosure } = response
  switch (disclosure.unavailable_reason) {
    case 'subject_not_found':
      notes.push(
        'The object this read addresses does not exist in this tenant, so no field can have a value on it.'
      )
      break
    case 'entity_type_unresolved':
      notes.push(
        'The object exists but resolves to no entity type, so no field definition is in scope for it.'
      )
      break
    case 'no_value_carrying_fields':
      notes.push(
        'The entity type has no live field that stores a value row, so there is nothing that could hold one.'
      )
      break
    case 'schema_storage_absent':
      notes.push('The BRD3 value tables have no storage in this database.')
      break
    case null:
      break
  }
  if (disclosure.fields_without_value_keys.length > 0) {
    notes.push(
      `${disclosure.fields_without_value_keys.length} field(s) in scope hold no value: ${disclosure.fields_without_value_keys.join(', ')}.`
    )
  }
  return notes
}

export function boardEntitySchemaReadLoaded(
  schema: BoardEntitySchemaResponse
): BoardEntitySchemaRead {
  return loaded('entity_schema', schema, schema.entity_types.length, boardEntitySchemaNotes(schema))
}

export function boardEntitySchemaReadUnavailable(
  mode: BoardEntitySchemaMode,
  failure: BoardEntityReadFailure
): BoardEntitySchemaRead {
  return notLoaded('entity_schema', mode, failure)
}

export function boardEntityValuesReadLoaded(
  response: BoardEntityValuesResponse
): BoardEntityValuesRead {
  const subject: BoardEntityReadSubject =
    response.scope === 'board_membership' ? 'membership_values' : 'object_values'
  const relationTargetCount =
    response.relation_targets?.reduce((count, group) => count + group.targets.length, 0) ?? 0
  return loaded(
    subject,
    response,
    response.values.length + relationTargetCount,
    boardEntityValuesNotes(response)
  )
}

export function boardEntityValuesReadUnavailable(
  scope: BoardFieldScope,
  mode: BoardEntitySchemaMode,
  failure: BoardEntityReadFailure
): BoardEntityValuesRead {
  return notLoaded(
    scope === 'board_membership' ? 'membership_values' : 'object_values',
    mode,
    failure
  )
}

/** State whether a loaded query page has a signed continuation token. */
export function boardQueryResultNotes(response: BoardQueryResultResponse): readonly string[] {
  if (!response.storage_present || !response.has_more) return []
  return ['More rows exist; request the next page with next_cursor.']
}

export function boardQueryResultReadLoaded(
  response: BoardQueryResultResponse
): BoardQueryResultRead {
  return loaded('board_query', response, response.rows.length, boardQueryResultNotes(response))
}

export function boardQueryResultReadUnavailable(
  mode: BoardEntitySchemaMode,
  failure: BoardEntityReadFailure
): BoardQueryResultRead {
  return notLoaded('board_query', mode, failure)
}
