import { z } from 'zod'
import {
  BoardFieldScopeSchema,
  BoardStableKeySchema,
  type BoardEntityFieldType,
} from './entity-schema'

/**
 * BRD4 Query Engine — the public Query AST (Phase 1 of the ACT-07/08 Query Engine slice).
 *
 * This module is the wire contract a caller builds a Board query out of, and the only contract
 * downstream phases compile against:
 *
 * - Phase 2 translates `BoardQuery` into a Kysely query, resolving `field_key` through the existing
 *   `BoardNativeEntityAdapters.ts` registry (native columns) or `entity_field_definition` (typed
 *   custom fields) — never through a client-supplied table or column name.
 * - Phase 3 exercises this AST's cross-tenant and complexity-limit safety fixtures against Phase 2's
 *   compiler.
 * - Phase 4's web Table/List consumer builds `BoardQuery` objects as its only query-building client
 *   contract — no ad hoc query strings from the web layer.
 *
 * Scope, deliberately: this phase is the AST and its operator registry for Scope/Filter/Sort only.
 * Relation fields are filter-only. Core resolves relation target identity server-side and uses one
 * tenant/type/actor-authorized eligible-edge predicate for `contains` and `does_not_contain`, so
 * hidden, wrong-tenant, unsupported, deleted, and otherwise ineligible targets are indistinguishable
 * from absent for either filter result. Target identity values are lookup inputs, never client
 * authority. CB-METRICS later added the optional `grouping` and `metrics` request sections (runtime
 * `{scope, field_id}` refs, at most six metrics); the aggregates themselves are computed by the same
 * compiler over the same eligible set. Pagination and cursor semantics are Phase 2's concern,
 * folded into the compiler because cursor correctness is inseparable from the compiled query shape;
 * this module intentionally has no `limit`/`cursor` field.
 *
 * Field-kind vocabulary: grounded in `BoardNativeEntityAdapters.ts`'s `field()` calls and
 * `BOARD_ENTITY_FIELD_TYPES_V1` in `./entity-schema` — not a parallel vocabulary. A fresh read of
 * every `field()` call in `BoardNativeEntityAdapters.ts` (2026-09-19) found seven field kinds in use,
 * not six: `text`, `number`, `date`, `datetime`, `checkbox`, `url`, and `email` (the last used once,
 * by `email_message.from_email_norm`). `email` shares `text`'s storage column (`value_text`, per
 * `BOARD_ENTITY_FIELD_STORAGE_V1`) and its operator set below, so covering it costs nothing and keeps
 * this registry honest about what the adapters actually contain rather than the shorter list a prose
 * description named. `BOARD_QUERY_FIELD_TYPES_V1_SUBSET_OF_ENTITY_FIELD_TYPES` below proves, at both
 * compile time and in the test suite, that this list never drifts into inventing a field kind
 * `BOARD_ENTITY_FIELD_TYPES_V1` does not already recognize.
 */

// ---------------------------------------------------------------------------------------------
// Field-kind vocabulary
// ---------------------------------------------------------------------------------------------

/**
 * The field kinds this phase's filter operator registry covers.
 *
 * Every value here is one of `BOARD_ENTITY_FIELD_TYPES_V1` (`./entity-schema`) — this is a subset,
 * not a parallel enum. `formula`, `rollup`, `rich_text`, `human_hours`, `date_range`, `user` and
 * `ai_employee` are real BRD3 field types this phase does not build filter operators for; a query
 * naming one of them fails Zod validation rather than silently matching nothing.
 */
export const BOARD_QUERY_SORT_FIELD_TYPES_V1 = [
  'text',
  'url',
  'email',
  'number',
  'date',
  'datetime',
  'checkbox',
] as const

/**
 * Filter fields include option-backed and relation fields. Task select sorts use named
 * scalar values, with the supported select keys declared by BoardQuerySortSchema.
 */
export const BOARD_QUERY_FIELD_TYPES_V1 = [
  ...BOARD_QUERY_SORT_FIELD_TYPES_V1,
  'select',
  'status',
  'multi_select',
  'relation',
] as const

export type BoardQueryFieldType = (typeof BOARD_QUERY_FIELD_TYPES_V1)[number]

export const BoardQueryFieldTypeSchema = z.enum(BOARD_QUERY_FIELD_TYPES_V1)

/**
 * Compile-time proof that every query field type is a real BRD3 field type. If this line stops
 * compiling, `BOARD_QUERY_FIELD_TYPES_V1` named something `BOARD_ENTITY_FIELD_TYPES_V1` does not —
 * exactly the parallel-vocabulary mistake this module is written to avoid. The mirror-image runtime
 * assertion lives in `query-ast.test.ts`.
 */
type BoardQueryFieldTypesAreEntityFieldTypes = BoardQueryFieldType extends BoardEntityFieldType
  ? true
  : ['BOARD_QUERY_FIELD_TYPES_V1 contains a field kind entity-schema.ts does not recognize']
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _boardQueryFieldTypesAreEntityFieldTypes: BoardQueryFieldTypesAreEntityFieldTypes = true

// ---------------------------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------------------------

/**
 * What a query addresses: exactly one entity type, optionally scoped to one Board.
 *
 * `entity_type_key` is the same stable-key vocabulary as `BoardEntityTypeSchema.key` /
 * `BoardNativeEntityAdapter.entity_type_key` (`./entity-schema`, `BoardNativeEntityAdapters.ts`) — a
 * query names an entity type, never a physical table. Resolving `entity_type_key` to a
 * `backing_table`/`backing_object_type` is the compiler's job (Phase 2), not this AST's.
 *
 * `board_id` is required whenever the query's filter or sort touches a `board_membership`-scoped
 * field (`BoardFieldScope` in `./entity-schema`); it is optional context otherwise, e.g. an
 * object-scoped query run inside one Board's view. `tenant_id` has deliberately no place here: it is
 * never client-supplied. The compiler injects it as the first `.where()`, the same idiom already
 * established in `EntityValueService.ts` (`.where('tenant_id', '=', tenantId)` before any other
 * predicate) — a query AST that could carry a tenant id would be a query AST a caller could forge.
 */
export interface BoardQueryScope {
  readonly entity_type_key: string
  readonly board_id: string | null
  /** Optional exact object read. A Board is required so membership still gates the row. */
  readonly object_ref_id?: string
}

export const BoardQueryScopeSchema = z
  .strictObject({
    entity_type_key: BoardStableKeySchema,
    board_id: z.string().uuid().nullable(),
    object_ref_id: z.string().uuid().optional(),
  })
  .superRefine((scope, context) => {
    if (scope.object_ref_id !== undefined && scope.board_id === null) {
      context.addIssue({
        code: 'custom',
        path: ['board_id'],
        message: 'an exact object read requires a Board scope',
      })
    }
  })

// ---------------------------------------------------------------------------------------------
// Operator registry
// ---------------------------------------------------------------------------------------------

/** Operators available on `text`, `url` and `email` fields — all three share `value_text` storage. */
export const BOARD_QUERY_TEXT_OPERATORS_V1 = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'in',
  'not_in',
  'is_empty',
  'is_not_empty',
] as const
export type BoardQueryTextOperator = (typeof BOARD_QUERY_TEXT_OPERATORS_V1)[number]

/** Operators available on `number` fields. */
export const BOARD_QUERY_NUMBER_OPERATORS_V1 = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'in',
  'not_in',
  'is_empty',
  'is_not_empty',
] as const
export type BoardQueryNumberOperator = (typeof BOARD_QUERY_NUMBER_OPERATORS_V1)[number]

/** Operators available on `date` and `datetime` fields. */
export const BOARD_QUERY_DATE_OPERATORS_V1 = [
  'eq',
  'neq',
  'before',
  'after',
  'on_or_before',
  'on_or_after',
  'between',
  'is_empty',
  'is_not_empty',
] as const
export type BoardQueryDateOperator = (typeof BOARD_QUERY_DATE_OPERATORS_V1)[number]

/** Operators available on `checkbox` fields. No `in`/`not_in`/`between`: a boolean has two values. */
export const BOARD_QUERY_CHECKBOX_OPERATORS_V1 = ['eq', 'is_empty', 'is_not_empty'] as const
export type BoardQueryCheckboxOperator = (typeof BOARD_QUERY_CHECKBOX_OPERATORS_V1)[number]

/** Operators over the stable option key of `select` and `status` values. */
export const BOARD_QUERY_SINGLE_OPTION_OPERATORS_V1 = [
  'in',
  'not_in',
  'is_empty',
  'is_not_empty',
] as const
export type BoardQuerySingleOptionOperator = (typeof BOARD_QUERY_SINGLE_OPTION_OPERATORS_V1)[number]

/** Operators over the stable option-key set of a `multi_select` value. */
export const BOARD_QUERY_MULTI_SELECT_OPERATORS_V1 = [
  'contains_any',
  'contains_all',
  'contains_none',
  'is_empty',
  'is_not_empty',
] as const
export type BoardQueryMultiSelectOperator = (typeof BOARD_QUERY_MULTI_SELECT_OPERATORS_V1)[number]

/** Operators over one typed target identity in a relation field. */
export const BOARD_QUERY_RELATION_OPERATORS_V1 = [
  'contains',
  'does_not_contain',
  'is_empty',
] as const
export type BoardQueryRelationOperator = (typeof BOARD_QUERY_RELATION_OPERATORS_V1)[number]

/**
 * The operator registry the design doc calls for: which operators each filter field kind supports.
 *
 * `text`, `url` and `email` intentionally share one operator list — they share storage
 * (`value_text`) and there is no operator among them that makes sense for one but not the others.
 * `date` and `datetime` likewise share one list; the difference between them is entirely in the value
 * shape (`YYYY-MM-DD` vs. an ISO-8601 instant), enforced by the Zod schemas below, not by the
 * operator names.
 */
export const BOARD_QUERY_OPERATOR_REGISTRY_V1: Readonly<
  Record<BoardQueryFieldType, readonly string[]>
> = Object.freeze({
  text: BOARD_QUERY_TEXT_OPERATORS_V1,
  url: BOARD_QUERY_TEXT_OPERATORS_V1,
  email: BOARD_QUERY_TEXT_OPERATORS_V1,
  number: BOARD_QUERY_NUMBER_OPERATORS_V1,
  date: BOARD_QUERY_DATE_OPERATORS_V1,
  datetime: BOARD_QUERY_DATE_OPERATORS_V1,
  checkbox: BOARD_QUERY_CHECKBOX_OPERATORS_V1,
  select: BOARD_QUERY_SINGLE_OPTION_OPERATORS_V1,
  status: BOARD_QUERY_SINGLE_OPTION_OPERATORS_V1,
  multi_select: BOARD_QUERY_MULTI_SELECT_OPERATORS_V1,
  relation: BOARD_QUERY_RELATION_OPERATORS_V1,
})

// ---------------------------------------------------------------------------------------------
// Filter — value schemas and condition-schema builders
// ---------------------------------------------------------------------------------------------

/** `YYYY-MM-DD`, matching the date-only shape already used for `date`/`date_range` in `./entity-schema`. */
export const BoardQueryDateOnlySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected date format YYYY-MM-DD')

/** ISO-8601 instant, matching `datetime`'s wire shape already used in `./entity-schema`. */
export const BoardQueryDateTimeSchema = z.string().datetime()

/** A signed offset from the authenticated viewer's current calendar day. */
export const BoardQueryRelativeDateSchema = z.strictObject({ relative_days: z.number().int() })

/**
 * A relation target's client-supplied identity. Core resolves it server-side and applies the same
 * tenant/type/actor-authorized eligible-edge predicate to both positive and negative operators;
 * these values identify the lookup target and never grant authority.
 */
export const BoardQueryRelationTargetSchema = z.strictObject({
  entity_type_key: BoardStableKeySchema,
  object_id: z.string().uuid(),
})
export type BoardQueryRelationTarget = z.infer<typeof BoardQueryRelationTargetSchema>

const conditionShared = <FT extends BoardQueryFieldType, Op extends string>(
  fieldType: FT,
  operator: Op
) =>
  z.object({
    kind: z.literal('condition' as const),
    field_key: BoardStableKeySchema,
    field_type: z.literal(fieldType),
    operator: z.literal(operator),
  })

/** A single-value operator, e.g. `{ operator: 'eq', value: 'foo' }`. Strict: an operator that takes
 * no value (e.g. `is_empty`) must reject one, matching this module's `.strictObject()` convention
 * used throughout `./entity-schema`. */
const valueOp = <FT extends BoardQueryFieldType, Op extends string, V extends z.ZodTypeAny>(
  fieldType: FT,
  operator: Op,
  valueSchema: V
) => conditionShared(fieldType, operator).extend({ value: valueSchema }).strict()

/** A no-value operator, e.g. `{ operator: 'is_empty' }`. Strict, so a stray `value` is rejected. */
const noValueOp = <FT extends BoardQueryFieldType, Op extends string>(
  fieldType: FT,
  operator: Op
) => conditionShared(fieldType, operator).strict()

/** A set-membership operator, e.g. `{ operator: 'in', values: ['a', 'b'] }`. */
const valuesOp = <FT extends BoardQueryFieldType, Op extends string, V extends z.ZodTypeAny>(
  fieldType: FT,
  operator: Op,
  itemSchema: V
) =>
  conditionShared(fieldType, operator)
    .extend({
      // 500 matches the precedent already set for a bounded option-key array
      // (`BoardFieldValueInputSchema.option_keys` in `./entity-schema`).
      values: z.array(itemSchema).min(1).max(500),
    })
    .strict()

/** A range operator, e.g. `{ operator: 'between', min: 1, max: 10 }`. */
const betweenOp = <FT extends BoardQueryFieldType, Op extends string, V extends z.ZodTypeAny>(
  fieldType: FT,
  operator: Op,
  valueSchema: V
) => conditionShared(fieldType, operator).extend({ min: valueSchema, max: valueSchema }).strict()

/** Rejects a `between` condition whose `max` is smaller than its `min` — an unsatisfiable range. */
function rejectInvertedBetween(
  condition: { readonly operator: string; readonly min?: unknown; readonly max?: unknown },
  ctx: z.RefinementCtx
): void {
  if (condition.operator !== 'between') return
  const { min, max } = condition as {
    min: string | number | z.infer<typeof BoardQueryRelativeDateSchema>
    max: string | number | z.infer<typeof BoardQueryRelativeDateSchema>
  }
  const inverted =
    (typeof min === 'object' && typeof max === 'object' && max.relative_days < min.relative_days) ||
    (typeof min === 'string' && typeof max === 'string' && max < min) ||
    (typeof min === 'number' && typeof max === 'number' && max < min)
  if (inverted) {
    ctx.addIssue({
      code: 'custom',
      message: 'A "between" condition must have max >= min.',
      path: ['max'],
    })
  }
}

function textLikeConditionSchema(fieldType: 'text' | 'url' | 'email') {
  // 4000 is a product-reasonableness ceiling on one condition's value, not the Query Engine's
  // complexity/cost gate — that gate is Phase 3's `BRD4.query-safety` fixture, bounding rows/bindings
  // actually issued, per the design doc's §0.5 `knowledge-trace-query-cost.spec.ts` precedent.
  const value = z.string().max(4000)
  const pattern = z.string().min(1).max(4000)
  return z.discriminatedUnion('operator', [
    valueOp(fieldType, 'eq', value),
    valueOp(fieldType, 'neq', value),
    valueOp(fieldType, 'contains', pattern),
    valueOp(fieldType, 'not_contains', pattern),
    valueOp(fieldType, 'starts_with', pattern),
    valueOp(fieldType, 'ends_with', pattern),
    valuesOp(fieldType, 'in', value),
    valuesOp(fieldType, 'not_in', value),
    noValueOp(fieldType, 'is_empty'),
    noValueOp(fieldType, 'is_not_empty'),
  ])
}

function numberConditionSchema() {
  const num = z.number().finite()
  return z
    .discriminatedUnion('operator', [
      valueOp('number', 'eq', num),
      valueOp('number', 'neq', num),
      valueOp('number', 'gt', num),
      valueOp('number', 'gte', num),
      valueOp('number', 'lt', num),
      valueOp('number', 'lte', num),
      betweenOp('number', 'between', num),
      valuesOp('number', 'in', num),
      valuesOp('number', 'not_in', num),
      noValueOp('number', 'is_empty'),
      noValueOp('number', 'is_not_empty'),
    ])
    .superRefine(rejectInvertedBetween)
}

function dateLikeConditionSchema<T extends 'date' | 'datetime'>(
  fieldType: T,
  absoluteDateSchema: typeof BoardQueryDateOnlySchema | typeof BoardQueryDateTimeSchema
) {
  const valueSchema = z.union([absoluteDateSchema, BoardQueryRelativeDateSchema])
  return z
    .discriminatedUnion('operator', [
      valueOp(fieldType, 'eq', valueSchema),
      valueOp(fieldType, 'neq', valueSchema),
      valueOp(fieldType, 'before', valueSchema),
      valueOp(fieldType, 'after', valueSchema),
      valueOp(fieldType, 'on_or_before', valueSchema),
      valueOp(fieldType, 'on_or_after', valueSchema),
      betweenOp(fieldType, 'between', valueSchema),
      noValueOp(fieldType, 'is_empty'),
      noValueOp(fieldType, 'is_not_empty'),
    ])
    .superRefine(rejectInvertedBetween)
}

function checkboxConditionSchema() {
  return z.discriminatedUnion('operator', [
    valueOp('checkbox', 'eq', z.boolean()),
    noValueOp('checkbox', 'is_empty'),
    noValueOp('checkbox', 'is_not_empty'),
  ])
}

// Native option-backed Task fields use the IDs of existing objects, rather than option rows.
export const BoardQueryOptionValueSchema = z.union([BoardStableKeySchema, z.string().uuid()])

function singleOptionConditionSchema(fieldType: 'select' | 'status') {
  return z.discriminatedUnion('operator', [
    valuesOp(fieldType, 'in', BoardQueryOptionValueSchema),
    valuesOp(fieldType, 'not_in', BoardQueryOptionValueSchema),
    noValueOp(fieldType, 'is_empty'),
    noValueOp(fieldType, 'is_not_empty'),
  ])
}

function multiSelectConditionSchema() {
  return z.discriminatedUnion('operator', [
    valuesOp('multi_select', 'contains_any', BoardQueryOptionValueSchema),
    valuesOp('multi_select', 'contains_all', BoardQueryOptionValueSchema),
    valuesOp('multi_select', 'contains_none', BoardQueryOptionValueSchema),
    noValueOp('multi_select', 'is_empty'),
    noValueOp('multi_select', 'is_not_empty'),
  ])
}

function relationConditionSchema() {
  return z.discriminatedUnion('operator', [
    valueOp('relation', 'contains', BoardQueryRelationTargetSchema),
    valueOp('relation', 'does_not_contain', BoardQueryRelationTargetSchema),
    noValueOp('relation', 'is_empty'),
  ])
}

/**
 * One filter condition: a field, its kind, an operator drawn from that kind's registry entry, and
 * whatever value shape the operator needs. `field_type` is carried on the wire (not resolved from a
 * schema lookup) because Phase 1 has no database dependency — the caller states the kind it is
 * filtering, and Phase 2's compiler is the place that confirms it against the real field definition
 * before compiling a predicate.
 */
export const BoardQueryFilterConditionSchema = z.discriminatedUnion('field_type', [
  textLikeConditionSchema('text'),
  textLikeConditionSchema('url'),
  textLikeConditionSchema('email'),
  numberConditionSchema(),
  dateLikeConditionSchema('date', BoardQueryDateOnlySchema),
  dateLikeConditionSchema('datetime', BoardQueryDateTimeSchema),
  checkboxConditionSchema(),
  singleOptionConditionSchema('select'),
  singleOptionConditionSchema('status'),
  multiSelectConditionSchema(),
  relationConditionSchema(),
])

export type BoardQueryFilterCondition = z.infer<typeof BoardQueryFilterConditionSchema>

// ---------------------------------------------------------------------------------------------
// Filter — the recursive tree (condition / group / not)
// ---------------------------------------------------------------------------------------------

export const BOARD_QUERY_FILTER_GROUP_OPERATORS_V1 = ['and', 'or'] as const
export type BoardQueryFilterGroupOperator = (typeof BOARD_QUERY_FILTER_GROUP_OPERATORS_V1)[number]

/**
 * Plan `boards` rev0001 technical default: at most 100 filter rules per request. A rule is a leaf
 * `condition`. Metric filters count against the same number: the compiler's budget reads this
 * constant for the query filter and for every metric filter. The compiler
 * (`BOARD_QUERY_COMPLEXITY_BUDGET_V1.maxFilterConditions`) is the single enforcer of the total and
 * refuses an excess visibly as `query_too_complex`.
 */
export const BOARD_QUERY_MAX_FILTER_CONDITIONS_V1 = 100

/**
 * Plan `boards` rev0001 technical default: at most 8 filter nesting levels. Depth counts every
 * `group` and `not` on the path plus the leaf condition itself, so a lone condition is depth 1 and
 * `and(condition)` is depth 2. Enforced by the compiler only
 * (`BOARD_QUERY_COMPLEXITY_BUDGET_V1.maxFilterDepth`); the AST places no depth bound of its own.
 */
export const BOARD_QUERY_MAX_FILTER_DEPTH_V1 = 8

/** An `and`/`or` group of filters. `filters` is capped at `BOARD_QUERY_MAX_FILTER_CONDITIONS_V1`:
 * every child carries at least one leaf, so a larger group is always over the compiler's total and
 * the cap never refuses a group the compiler would accept. The total and the depth are the
 * compiler's to enforce, not the AST's. */
export interface BoardQueryFilterGroup {
  readonly kind: 'group'
  readonly operator: BoardQueryFilterGroupOperator
  readonly filters: readonly BoardQueryFilter[]
}

/** A logical negation of one filter (condition, group, or another `not`). */
export interface BoardQueryFilterNot {
  readonly kind: 'not'
  readonly filter: BoardQueryFilter
}

/**
 * The filter tree: one condition, or a group/negation composing other filters. This is the public
 * `BoardQueryFilter` the design doc calls for — `BoardQueryFilterCondition` is its leaf.
 */
export type BoardQueryFilter =
  | BoardQueryFilterCondition
  | BoardQueryFilterGroup
  | BoardQueryFilterNot

// `z.lazy` breaks the circular reference between the tree and its group/not branches; declared with
// an explicit `z.ZodType<T>` annotation, the standard pattern for a recursive Zod schema, since Zod
// cannot infer a self-referential type on its own. Plain `z.union` rather than `z.discriminatedUnion`
// here: TypeScript's discriminated-union typing cannot resolve a `z.ZodType<T>`-boxed, mutually
// recursive member (verified against zod 4.3.6 — the equivalent `z.discriminatedUnion('kind', …)`
// fails to typecheck with "Type 'unknown' is not assignable to type 'BoardQueryFilter'" even though
// it parses correctly at runtime). Each branch still carries a distinct literal `kind`, so `z.union`
// discriminates just as precisely at parse time; only the TS-level fast path differs.
export const BoardQueryFilterSchema: z.ZodType<BoardQueryFilter> = z.lazy(() =>
  z.union([BoardQueryFilterConditionSchema, BoardQueryFilterGroupSchema, BoardQueryFilterNotSchema])
)

export const BoardQueryFilterGroupSchema: z.ZodType<BoardQueryFilterGroup> = z
  .object({
    kind: z.literal('group'),
    operator: z.enum(BOARD_QUERY_FILTER_GROUP_OPERATORS_V1),
    filters: z
      .array(z.lazy(() => BoardQueryFilterSchema))
      .min(1)
      .max(BOARD_QUERY_MAX_FILTER_CONDITIONS_V1),
  })
  .strict()

export const BoardQueryFilterNotSchema: z.ZodType<BoardQueryFilterNot> = z
  .object({
    kind: z.literal('not'),
    filter: z.lazy(() => BoardQueryFilterSchema),
  })
  .strict()

// ---------------------------------------------------------------------------------------------
// Sort
// ---------------------------------------------------------------------------------------------

export const BOARD_QUERY_SORT_DIRECTIONS_V1 = ['asc', 'desc'] as const
export type BoardQuerySortDirection = (typeof BOARD_QUERY_SORT_DIRECTIONS_V1)[number]

/** Explicit NULL placement. `null` (the field, not this union) means "compiler default" — Phase 2
 * decides the default placement; this AST only carries an explicit override when the caller states one. */
export const BOARD_QUERY_SORT_NULLS_V1 = ['first', 'last'] as const
export type BoardQuerySortNulls = (typeof BOARD_QUERY_SORT_NULLS_V1)[number]

/**
 * One sort key. `field_type` travels with the key for the same reason it travels with a filter
 * condition: Phase 2's stable pagination (tie-breakers, cursor encoding) needs to know how to compare
 * two values of this field before it can build a keyset predicate, and that is cheaper to state here
 * than to re-derive from a schema lookup on every compile.
 */
export interface BoardQuerySort {
  readonly field_key: string
  readonly field_type: (typeof BOARD_QUERY_SORT_FIELD_TYPES_V1)[number] | 'select'
  readonly direction: BoardQuerySortDirection
  readonly nulls: BoardQuerySortNulls | null
}

export const BOARD_TASK_NAMED_SORT_KEYS_V1 = ['assignee_id', 'area_id', 'milestone_id', 'category_id'] as const
export const BOARD_TASK_SORT_LIMIT_V1 = 4

export const BoardQuerySortSchema = z.strictObject({
  field_key: BoardStableKeySchema,
  field_type: z.enum([...BOARD_QUERY_SORT_FIELD_TYPES_V1, 'select']),
  direction: z.enum(BOARD_QUERY_SORT_DIRECTIONS_V1),
  nulls: z.enum(BOARD_QUERY_SORT_NULLS_V1).nullable(),
}).superRefine((sort, context) => {
  if (
    sort.field_type === 'select' &&
    !BOARD_TASK_NAMED_SORT_KEYS_V1.some((key) => key === sort.field_key)
  ) {
    context.addIssue({
      code: 'custom',
      path: ['field_key'],
      message: 'Select sorting is available for named Task fields only.',
    })
  }
})

// ---------------------------------------------------------------------------------------------
// Runtime projection
// ---------------------------------------------------------------------------------------------

/**
 * Canonical runtime field identity.
 *
 * Portable manifests and saved-view compatibility adapters may name a field by stable key, but
 * the query runtime receives only the tenant-resolved definition id plus its value-owner scope.
 * This prevents a tenant-authored key from becoming authority at the compiler boundary.
 */
export const BoardQueryRuntimeFieldRefSchema = z.strictObject({
  scope: BoardFieldScopeSchema,
  field_id: z.string().uuid(),
})
export type BoardQueryRuntimeFieldRef = z.infer<typeof BoardQueryRuntimeFieldRefSchema>

/** The most runtime fields one projected Board query may request. */
export const BOARD_QUERY_PROJECTION_MAX_FIELDS_V1 = 50

export const BoardQueryProjectionSchema = z
  .strictObject({
    row_mode: z.literal('projected'),
    fields: z
      .array(BoardQueryRuntimeFieldRefSchema)
      .min(1)
      .max(BOARD_QUERY_PROJECTION_MAX_FIELDS_V1),
    /**
     * Kanban move inputs. When `true` on a Board-scoped query, each projected row also carries
     * `board_membership_id` and `membership_version` (the move's `expected_object_version`), read
     * from the same membership join that made the row visible. It never changes which rows a page
     * holds or their order, so it is not part of the cursor fingerprint. On a query without a Board
     * there is no membership, and the flag adds nothing. Absent or `false`: the response is
     * byte-identical to a projection without it.
     */
    include_membership: z.boolean().optional(),
    /**
     * Opt in to resolved groups for a live relation field. This is view metadata, not a value
     * projection: the server resolves the field and every target under the query tenant.
     */
    relation_grouping: BoardQueryRuntimeFieldRefSchema.optional(),
  })
  .superRefine((projection, context) => {
    const seen = new Set<string>()
    projection.fields.forEach((field, index) => {
      const identity = `${field.scope}:${field.field_id}`
      if (seen.has(identity)) {
        context.addIssue({
          code: 'custom',
          path: ['fields', index],
          message: 'Projection field references must be unique.',
        })
      }
      seen.add(identity)
    })
  })
export type BoardQueryProjection = z.infer<typeof BoardQueryProjectionSchema>

// ---------------------------------------------------------------------------------------------
// Grouping and metrics (CB-METRICS)
// ---------------------------------------------------------------------------------------------

/**
 * The eight metric operations. `view.ts` persists the same vocabulary (it re-exports this list),
 * so a saved view and a runtime query can never disagree about what an operation is called.
 */
export const BOARD_QUERY_METRIC_OPERATIONS_V1 = [
  'count_all',
  'count_values',
  'count_empty',
  'count_distinct',
  'sum',
  'average',
  'min',
  'max',
] as const
export type BoardQueryMetricOperation = (typeof BOARD_QUERY_METRIC_OPERATIONS_V1)[number]
export const BoardQueryMetricOperationSchema = z.enum(BOARD_QUERY_METRIC_OPERATIONS_V1)

/** At most six metrics per query, the same ceiling `BoardViewConfigSchema.metrics` persists. */
export const BOARD_QUERY_METRICS_MAX_V1 = 6

/**
 * One requested metric over the full authorized result set.
 *
 * `field` is the runtime `{scope, field_id}` identity; its type is server metadata, so operation /
 * field-type compatibility (sum and average need a number, min and max need a number, date or
 * datetime) is enforced by the compiler against the resolved definition, never trusted from the
 * wire. `filter` is an optional typed condition tree validated by exactly the same AST rules as
 * the query filter — a conditional count is not an arbitrary SQL expression.
 */
export const BoardQueryMetricSchema = z
  .strictObject({
    key: BoardStableKeySchema,
    operation: BoardQueryMetricOperationSchema,
    field: BoardQueryRuntimeFieldRefSchema.nullable(),
    filter: BoardQueryFilterSchema.nullable(),
  })
  .superRefine((metric, context) => {
    if (metric.operation === 'count_all' && metric.field !== null) {
      context.addIssue({
        code: 'custom',
        path: ['field'],
        message: 'count_all metrics must not declare a field',
      })
    }
    if (metric.operation !== 'count_all' && metric.field === null) {
      context.addIssue({
        code: 'custom',
        path: ['field'],
        message: 'this metric operation requires a field',
      })
    }
  })
export type BoardQueryMetric = z.infer<typeof BoardQueryMetricSchema>

/**
 * `single` groups every object into exactly one bucket. `explode` is the explicit opt-in for a
 * multi-valued field: an object appears at most once in each matching bucket and may appear in
 * several, so group totals are not additive and the response says so.
 */
export const BOARD_QUERY_GROUPING_MODES_V1 = ['single', 'explode'] as const
export type BoardQueryGroupingMode = (typeof BOARD_QUERY_GROUPING_MODES_V1)[number]

/** Custom saved Kanban ordering. Manual lane order remains owned by the legacy Kanban path. */
export const BOARD_QUERY_GROUP_ORDERS_V1 = ['option', 'alphabetical', 'count', 'metric'] as const
export type BoardQueryGroupOrder = (typeof BOARD_QUERY_GROUP_ORDERS_V1)[number]

/** A group key as it crosses the wire; `null` addresses the labelled empty bucket. */
export const BoardQueryGroupKeySchema = z.string().min(1).max(200).nullable()

/**
 * V1 groups only by bounded keys: select, status, multi_select (mode `explode`), checkbox, number,
 * date and datetime, plus the CHECK-bounded native Task columns `status` and `priority`. Other
 * free-text fields (text, rich_text, url, email, native text columns such as title) are refused by
 * the compiler with `grouping_invalid`, because an unbounded value could not be a group key within
 * `BoardQueryGroupKeySchema`. The type is server metadata, so this is enforced against the
 * resolved definition, not here.
 */
export const BoardQueryGroupingSchema = z
  .strictObject({
    field: BoardQueryRuntimeFieldRefSchema,
    mode: z.enum(BOARD_QUERY_GROUPING_MODES_V1),
    /**
     * Display state only. Hidden groups are omitted from the returned group list and counted in
     * `hidden_group_count`; they never leave the global totals.
     */
    hidden_group_keys: z.array(BoardQueryGroupKeySchema).max(500),
    /** Optional saved-view subgroup; absent preserves the original one-level request contract. */
    subgroup: z
      .strictObject({
        field: BoardQueryRuntimeFieldRefSchema,
        mode: z.enum(BOARD_QUERY_GROUPING_MODES_V1),
      })
      .optional(),
    /** Optional custom-view ordering. `manual` is intentionally not part of this runtime contract. */
    group_order: z.enum(BOARD_QUERY_GROUP_ORDERS_V1).optional(),
    /** Required only when `group_order` is `metric`; names a requested metric key. */
    group_metric_key: BoardStableKeySchema.nullable().optional(),
    /** Include empty groups only where the resolved schema exposes a finite option set. */
    show_empty_groups: z.boolean().optional(),
  })
  .superRefine((grouping, context) => {
    if (
      grouping.subgroup !== undefined &&
      grouping.subgroup.field.scope === grouping.field.scope &&
      grouping.subgroup.field.field_id === grouping.field.field_id
    ) {
      context.addIssue({
        code: 'custom',
        path: ['subgroup', 'field'],
        message: 'primary and subgroup fields must be different',
      })
    }
    if (grouping.group_order === 'metric' && grouping.group_metric_key == null) {
      context.addIssue({
        code: 'custom',
        path: ['group_metric_key'],
        message: 'metric group order requires a requested metric key',
      })
    }
    if (grouping.group_order !== 'metric' && grouping.group_metric_key != null) {
      context.addIssue({
        code: 'custom',
        path: ['group_metric_key'],
        message: 'non-metric group order must not declare a metric key',
      })
    }
  })
export type BoardQueryGrouping = z.infer<typeof BoardQueryGroupingSchema>

// ---------------------------------------------------------------------------------------------
// The query
// ---------------------------------------------------------------------------------------------

/**
 * The public Query AST: one Board query, as Scope + Filter + Sort. This is the object Phase 4's web
 * consumer builds and the object Phase 2's compiler consumes — no ad hoc query strings anywhere in
 * between.
 *
 * `filter: null` means "no filter" (every row in scope). `sort` may be empty; an empty sort is Phase
 * 2's cue to fall back to whatever stable default ordering the compiler defines (still needed for
 * pagination determinism, which is Phase 2's job, not this AST's).
 *
 * Deliberately absent: pagination (`limit`/`cursor`). The design doc folds pagination/cursor
 * semantics into Phase 2's compiler because cursor correctness is inseparable from the compiled query
 * shape; a later phase may wrap or extend this type with pagination fields rather than this module
 * inventing them ahead of the compiler that would give them meaning.
 */
export interface BoardQuery {
  readonly scope: BoardQueryScope
  readonly filter: BoardQueryFilter | null
  readonly sort: readonly BoardQuerySort[]
  /** Task field keys whose option counts should be returned with this page. */
  readonly facets?: readonly string[]
  /** Absent preserves the legacy Task row response byte-for-byte. */
  readonly projection?: BoardQueryProjection
  /** Absent (together with `metrics`) keeps the response free of a `metrics` section. */
  readonly grouping?: BoardQueryGrouping
  readonly metrics?: readonly BoardQueryMetric[]
}

export const BoardQuerySelectionSchema = z.strictObject({
  scope: BoardQueryScopeSchema,
  filter: BoardQueryFilterSchema.nullable(),
  sort: z.array(BoardQuerySortSchema).max(5),
  facets: z.array(BoardStableKeySchema).optional(),
})

export function validateBoardQuerySort(query: BoardQuery, context: z.RefinementCtx): void {
  if (query.scope.entity_type_key === 'task' && query.sort.length > BOARD_TASK_SORT_LIMIT_V1) {
    context.addIssue({
      code: 'custom',
      path: ['sort'],
      message: `Task queries support up to ${BOARD_TASK_SORT_LIMIT_V1} sort keys.`,
    })
  }
  if (query.scope.entity_type_key !== 'task' && query.sort.some((sort) => sort.field_type === 'select')) {
    context.addIssue({
      code: 'custom',
      path: ['sort'],
      message: 'Named select sorts require a Task query.',
    })
  }
}

export const BoardQuerySchema = BoardQuerySelectionSchema.extend({
  projection: BoardQueryProjectionSchema.optional(),
  grouping: BoardQueryGroupingSchema.optional(),
  metrics: z
    .array(BoardQueryMetricSchema)
    .max(BOARD_QUERY_METRICS_MAX_V1)
    .superRefine((metrics, context) => {
      const seen = new Set<string>()
      metrics.forEach((metric, index) => {
        if (seen.has(metric.key)) {
          context.addIssue({
            code: 'custom',
            path: [index, 'key'],
            message: 'metric keys must be unique',
          })
        }
        seen.add(metric.key)
      })
    })
    .optional(),
}).superRefine(validateBoardQuerySort)
