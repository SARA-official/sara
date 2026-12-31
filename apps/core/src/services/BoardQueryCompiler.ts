import {
  expressionBuilder,
  sql,
  type Expression,
  type Kysely,
  type RawBuilder,
  type SelectQueryBuilder,
  type SqlBool,
  type Transaction,
} from 'kysely'
import { jsonArrayFrom } from 'kysely/helpers/postgres'
import {
  BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1,
  DEFAULT_TIME_ZONE,
  BOARD_QUERY_FIELD_TYPES_V1,
  BOARD_QUERY_MAX_FILTER_CONDITIONS_V1,
  BOARD_QUERY_MAX_FILTER_DEPTH_V1,
  BOARD_QUERY_METRICS_MAX_V1,
  BOARD_QUERY_METRIC_AVERAGE_SCALE_V1,
  BOARD_QUERY_METRIC_GROUP_LIMIT_V1,
  BOARD_QUERY_OPERATOR_REGISTRY_V1,
  BOARD_FIELD_RELATION_TYPE_KEY,
  BOARD_TASK_SORT_LIMIT_V1,
  TASK_STATUS_GROUP_KEYS,
  BoardStableKeySchema,
  boardRelationTargetEntityTypeKeys,
  boardFieldStorage,
  boardFieldValueColumns,
  boardNumericUnitFromConfig,
  type BoardEntityFieldType,
  type BoardEntityFieldValueColumn,
  type BoardFieldScope,
  type BoardFieldValueInput,
  type BoardQuery,
  type BoardQueryFacetOption,
  type BoardQueryFieldType,
  type BoardQueryFilter,
  type BoardQueryFilterCondition,
  type BoardQuerySort,
  type BoardQuerySortDirection,
  type BoardQuerySortNulls,
  type BoardQueryGrouping,
  type BoardQueryMetric,
  type BoardQueryMetricDescriptor,
  type BoardQueryMetricOperation,
  type BoardQueryMetricResult,
  type BoardQueryMetricValueKind,
  type BoardQueryMetricsSection,
  type BoardQueryRelationTarget,
  type BoardQueryRuntimeFieldRef,
} from '@sara/contracts'

import type { Database } from '../config/database'
import { selectOpenTaskHumanQuestionRows } from '../db/repositories/taskHumanQuestionRows'
import { legacyTaskStatusDisplay } from './BoardTaskStatusService'
import { taskNotMovingSql } from './taskMovement'
import {
  BOARD_NATIVE_ENTITY_ADAPTERS_V1,
  type BoardNativeEntityAdapter,
  type BoardNativeFieldDescriptor,
} from './BoardNativeEntityAdapters'
import { activeContactViewPredicate } from './contacts/read/selection/predicate'
import { readBoardDateOnly } from './boardDateOnly'

/**
 * BRD4 Query Engine — the canonical Kysely compiler for Task and Board-bound custom records.
 *
 * This module turns a Phase 1 `BoardQuery` (`packages/contracts/src/boards/query-ast.ts`) into a
 * real Kysely statement against the fixed Task or custom-record source and its typed object and
 * Board-membership values. It is a pure compiler plus a thin executor: it reads, it never writes,
 * and it never learns a table or column name from a request.
 *
 * ## The security property, stated as a rule rather than an intention
 *
 * Every table, alias and column that reaches SQL comes from one of three committed constants:
 *
 *  - `BOARD_NATIVE_ENTITY_ADAPTERS_V1` (`./BoardNativeEntityAdapters`) for Task, and the fixed
 *    `custom_entity_record` adapter below — the physical table and native column;
 *  - `BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1` / `boardFieldValueColumns()` (`@sara/contracts`) — the
 *    frozen typed-column mapping of `entity_field_value`;
 *  - `BOARD_QUERY_STRUCTURAL_COLUMNS_V1` below — the join, tenancy and identity columns this
 *    compiler needs.
 *
 * `BOARD_QUERY_RELATIONS_V1` and `BOARD_QUERY_ALLOWED_IDENTIFIERS_V1` keep relation names separate
 * from column names. `ref()` checks each half against its own registry before it becomes a
 * `sql.ref(...)`. A request's `field_key` is matched *against* the registry to select
 * a descriptor; it is never itself rendered, and a custom field reaches the statement as its
 * database UUID in a bound parameter. The AST's `BoardStableKeySchema` is deliberately permissive
 * — any non-empty, trimmed, non-UUID string passes it, an SQL-injection payload included —
 * so "Zod validated it" is not a defence and is not relied on here. An unmatched key is a typed
 * `unknown_field` rejection, not a column.
 *
 * `sql.raw` appears nowhere in this file and no identifier is built by concatenation into a
 * template. Filter *values* never touch the statement text either: they are bound parameters, LIKE
 * patterns included, whose wildcards are escaped before binding.
 * `BoardQueryCompiler.security.test.ts` proves all of this by compiling adversarial input and
 * inspecting the emitted SQL text.
 *
 * ## Pagination
 *
 * Keyset (seek) pagination, never `OFFSET`. `BOARD_QUERY_PAGINATION_CONTRACT` below states the
 * behaviour under a visibility change between two page fetches, which is the reason for the choice
 * rather than a side effect of it.
 */

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

export const BOARD_QUERY_COMPILE_ERROR_CODES_V1 = [
  /** The scope named an entity type without a supported, server-resolved source. */
  'entity_type_not_supported',
  /** `field_key` matched neither a native adapter field nor a supplied custom-field definition. */
  'unknown_field',
  /** The AST stated a field kind the resolved field does not have. */
  'field_type_mismatch',
  /** The operator is not in `BOARD_QUERY_OPERATOR_REGISTRY_V1` for that field kind. */
  'operator_not_supported',
  /** A field scope is unavailable in the query position where it was referenced. */
  'field_scope_not_supported',
  /** More sort keys than the plan allows, or the same key twice. */
  'sort_plan_invalid',
  /** `limit` outside `BOARD_QUERY_PAGE_SIZE_MIN_V1..MAX_V1`. */
  'page_size_out_of_range',
  /** The caller supplied page state that was not validated by the server boundary. */
  'page_state_invalid',
  /** The query exceeds the compiled-query complexity budget and is refused whole. */
  'query_too_complex',
  /** A metric names a field whose type its operation cannot aggregate. */
  'metric_field_incompatible',
  /** The grouping field or mode cannot be grouped as requested. */
  'grouping_invalid',
] as const

export type BoardQueryCompileErrorCode = (typeof BOARD_QUERY_COMPILE_ERROR_CODES_V1)[number]

/**
 * A refusal, not a silent narrowing.
 *
 * The design doc's non-goal is explicit that a limit must reject visibly and never quietly drop a
 * requested filter to stay inside a budget. The same discipline applies to every rejection here:
 * an unresolvable field is an error, never a predicate that happens to match nothing.
 */
export class BoardQueryCompileError extends Error {
  readonly code: BoardQueryCompileErrorCode
  /** The offending key or operator, echoed for the caller's error envelope. Never used in SQL. */
  readonly subject: string | null

  constructor(code: BoardQueryCompileErrorCode, message: string, subject: string | null = null) {
    super(message)
    this.name = 'BoardQueryCompileError'
    this.code = code
    this.subject = subject
  }
}

// ---------------------------------------------------------------------------------------------
// The identifier allowlist
// ---------------------------------------------------------------------------------------------

/** The native Task source key; custom types use their Board-bound definition. */
export const BOARD_QUERY_COMPILED_ENTITY_TYPE_KEY_V1 = 'task'

/**
 * Join, tenancy and identity columns this compiler references that are not field descriptors.
 *
 * Listed per relation rather than as one flat bag, so a reader can see which relation each name
 * belongs to and the allowlist cannot accidentally authorise `value_text` on `task`.
 */
export const BOARD_QUERY_STRUCTURAL_COLUMNS_V1 = Object.freeze({
  task: Object.freeze([
    'id',
    'tenant_id',
    'deleted_at',
    'assignee_user_profile_id',
    'assigned_agent_id',
    'review_state',
  ] as const),
  contact: Object.freeze(['id', 'tenant_id'] as const),
  custom_entity_record: Object.freeze([
    'id',
    'tenant_id',
    'entity_type_id',
    'title',
    'archived_at',
  ] as const),
  object_ref: Object.freeze([
    'id',
    'tenant_id',
    'object_type',
    'object_id',
    'entity_type_definition_id',
    'deleted_at',
    'owner_user_id',
    'visibility_scope',
    'no_ai_usage',
  ] as const),
  object_relationship: Object.freeze([
    'tenant_id',
    'source_object_ref_id',
    'target_object_ref_id',
    'relationship_type',
    'is_active',
    'valid_to',
    'entity_field_definition_id',
  ] as const),
  entity_type_definition: Object.freeze([
    'id',
    'tenant_id',
    'key',
    'entity_kind',
    'backing_type',
    'backing_object_type',
    'backing_table',
    'status',
    'archived_at',
  ] as const),
  person: Object.freeze(['id', 'tenant_id', 'deleted_at'] as const),
  contact_merge_redirect: Object.freeze(['tenant_id', 'source_id'] as const),
  email_message: Object.freeze(['sync_state'] as const),
  email_thread: Object.freeze(['sync_state'] as const),
  entity_field_value: Object.freeze([
    'id',
    'tenant_id',
    'object_ref_id',
    'field_definition_id',
  ] as const),
  board_membership: Object.freeze([
    'id',
    'tenant_id',
    'board_id',
    'object_ref_id',
    'is_active',
    'resolved_effect',
    'version',
  ] as const),
  board_membership_field_value: Object.freeze([
    'tenant_id',
    'board_id',
    'board_membership_id',
    'field_definition_id',
  ] as const),
  entity_field_option: Object.freeze([
    'id',
    'tenant_id',
    'key',
    'label',
    'field_definition_id',
    'sort_order',
    'archived_at',
  ] as const),
  entity_field_value_option: Object.freeze([
    'tenant_id',
    'value_id',
    'option_id',
    'sort_order',
  ] as const),
  board_membership_field_value_option: Object.freeze([
    'tenant_id',
    'value_id',
    'option_id',
    'sort_order',
  ] as const),
})

/** Relations this compiler may name. */
export const BOARD_QUERY_RELATIONS_V1 = Object.freeze([
  'task',
  'contact',
  'custom_entity_record',
  'object_ref',
  'object_relationship',
  'entity_type_definition',
  'person',
  'contact_merge_redirect',
  'entity_field_value',
  'board_membership',
  'board_membership_field_value',
  'entity_field_option',
  'entity_field_value_option',
  'board_membership_field_value_option',
  ...BOARD_NATIVE_ENTITY_ADAPTERS_V1.map((adapter) => adapter.backing_table),
] as const)

/** The object-ref alias. Fixed, so it is an allowlist entry like any other. */
const REF_ALIAS = 'ref'
/** The Board-membership alias. */
const MEMBERSHIP_ALIAS = 'bm'
/** Fixed aliases used only by the correlated relation-filter predicates. */
const RELATION_EDGE_ALIAS = 'brf_edge'
const RELATION_TARGET_ALIAS = 'brf_target'
const RELATION_TYPE_ALIAS = 'brf_type'
const RELATION_RECORD_ALIAS = 'brf_record'
/** Prefix of the per-sort-key `entity_field_value` left-join aliases: `efv_s0`, `efv_s1`, … */
const SORT_VALUE_ALIAS_PREFIX = 'efv_s'
/** Prefix of the per-sort-key output aliases: `__sort_0`, `__sort_1`, … */
const SORT_OUTPUT_ALIAS_PREFIX = '__sort_'
/** Per-selected-field value join and output aliases. */
const PROJECTION_OBJECT_VALUE_ALIAS_PREFIX = 'efv_p'
const PROJECTION_MEMBERSHIP_VALUE_ALIAS_PREFIX = 'bmfv_p'
const PROJECTION_OUTPUT_ALIAS_PREFIX = '__projection_'
/** Per-selected option-backed field: the option row (`opt_p<n>`), and for `multi_select` the
 * child-mapping row (`mvo_p<n>`) and its option (`mo_p<n>`) inside the key-list subquery. */
const PROJECTION_OPTION_ALIAS_PREFIX = 'opt_p'
const PROJECTION_MAPPING_ALIAS_PREFIX = 'mvo_p'
const PROJECTION_MAPPING_OPTION_ALIAS_PREFIX = 'mo_p'
/** The key-list column of that subquery. */
const PROJECTION_OPTION_KEYS_ALIAS = '__option_keys'
/** The projected row's Board membership id, from the row read's own `bm` join. */
const MEMBERSHIP_OUTPUT_ALIAS = '__membership_id'
/** The projected row's `board_membership.version` (decimal text), same join, on request only. */
const MEMBERSHIP_VERSION_OUTPUT_ALIAS = '__membership_version'
/** The output alias of the mandatory object-reference tie-breaker. */
const TIEBREAK_OUTPUT_ALIAS = '__tiebreak_object_ref_id'
/**
 * The alias of the late-materialized page: the keyset-ordered, limited identity-and-sort-key
 * subquery the projection's value joins are applied to.
 */
const PAGE_ALIAS = '__page'
/** The cursor digest's subquery alias and output column (`executeBoardQueryDigest`). */
const DIGEST_ALIAS = '__digest'
/** The constant projection of an `EXISTS` subquery. Named so the allowlist can account for it. */
const EXISTS_PROBE_ALIAS = '__exists_probe'
const FILTER_VALUES_ALIAS = 'efv_f'

/** The `task` adapter, from the committed registry. */
export function boardQueryTaskAdapter(): BoardNativeEntityAdapter {
  const adapter = BOARD_NATIVE_ENTITY_ADAPTERS_V1.find(
    (candidate) => candidate.entity_type_key === BOARD_QUERY_COMPILED_ENTITY_TYPE_KEY_V1
  )
  if (adapter === undefined) {
    // Not a request-triggered path: the registry is committed source. If this throws, the registry
    // lost its `task` entry and every compile is wrong, which is a build defect, not a bad request.
    throw new Error('BOARD_NATIVE_ENTITY_ADAPTERS_V1 has no "task" entry.')
  }
  return adapter
}

/** Server-resolved metadata for the tenant-scoped custom type (and Board binding, when present). */
export interface BoardQueryCustomEntity {
  readonly id: string
  readonly titleFieldId: string
  readonly titleFieldKey: string
}

const UUID_V1 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function boardQueryAdapter(
  query: BoardQuery,
  customEntity?: BoardQueryCustomEntity
): BoardNativeEntityAdapter {
  if (
    query.scope.entity_type_key === BOARD_QUERY_COMPILED_ENTITY_TYPE_KEY_V1 &&
    customEntity === undefined
  ) {
    return boardQueryTaskAdapter()
  }
  if (query.scope.entity_type_key === 'contact') {
    if (query.scope.board_id === null || customEntity !== undefined) {
      throw new BoardQueryCompileError(
        'entity_type_not_supported',
        'The query entity type is unavailable for this Board.',
        query.scope.entity_type_key
      )
    }
    const adapter = BOARD_NATIVE_ENTITY_ADAPTERS_V1.find(
      (candidate) =>
        candidate.entity_type_key === 'contact' &&
        candidate.object_type === 'contact' &&
        candidate.backing_table === 'contact'
    )
    if (adapter === undefined)
      throw new Error('BOARD_NATIVE_ENTITY_ADAPTERS_V1 has no Contact entry.')
    return adapter
  }
  if (
    customEntity === undefined ||
    query.scope.entity_type_key === BOARD_QUERY_COMPILED_ENTITY_TYPE_KEY_V1 ||
    !UUID_V1.test(customEntity.id) ||
    !UUID_V1.test(customEntity.titleFieldId)
  ) {
    throw new BoardQueryCompileError(
      'entity_type_not_supported',
      'The query entity type is unavailable for this Board.',
      query.scope.entity_type_key
    )
  }
  // The table, object type and column are fixed here. The tenant's title key is used only for
  // descriptor lookup and disclosure, never as a SQL identifier or output alias.
  return {
    object_type: 'custom_entity_record',
    entity_type_key: query.scope.entity_type_key,
    name_singular: 'Record',
    name_plural: 'Records',
    backing_table: 'custom_entity_record',
    title_column: 'title',
    native_fields: [
      {
        key: customEntity.titleFieldKey,
        name: 'Title',
        field_type: 'text',
        native_column: 'title',
      },
    ],
  }
}

/**
 * Column names and output aliases this compiler may emit, derived from the registries.
 *
 * Relation names live in `BOARD_QUERY_ALLOWED_RELATIONS_V1`; keeping them out of this set means a
 * table name can never authorize a same-spelled column. Native fields are derived from the
 * compiler-supported Task and Contact adapters rather than restated here.
 */
export const BOARD_QUERY_ALLOWED_IDENTIFIERS_V1: ReadonlySet<string> = new Set<string>([
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.task,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.contact,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.custom_entity_record,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.object_ref,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.object_relationship,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.entity_type_definition,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.person,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.contact_merge_redirect,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.email_message,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.email_thread,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.entity_field_value,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.board_membership,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.board_membership_field_value,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.entity_field_option,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.entity_field_value_option,
  ...BOARD_QUERY_STRUCTURAL_COLUMNS_V1.board_membership_field_value_option,
  ...BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1,
  ...boardQueryTaskAdapter().native_fields.map((field) => field.native_column),
  ...boardQueryTaskAdapter().native_fields.map((field) => field.key),
  ...(boardQueryTaskAdapter().query_fields ?? []).map((field) => field.native_column),
  ...[...boardQueryTaskAdapter().native_fields, ...(boardQueryTaskAdapter().query_fields ?? [])]
    .flatMap((field) => field.sort_column === undefined ? [] : [field.sort_column]),
  ...BOARD_NATIVE_ENTITY_ADAPTERS_V1.filter(
    (adapter) => adapter.entity_type_key === 'contact'
  ).flatMap((adapter) =>
    adapter.native_fields.flatMap((field) => [field.native_column, field.key])
  ),
  'object_ref_id',
  'board_membership_id',
  // Fixed aliases rendered by the canonical active Contact-view predicate.
  'lifecycle',
  'merged_away',
])

/** Relation names and fixed aliases accepted in the relation position of a qualified reference. */
export const BOARD_QUERY_ALLOWED_RELATIONS_V1: ReadonlySet<string> = new Set<string>([
  ...BOARD_QUERY_RELATIONS_V1,
  REF_ALIAS,
  MEMBERSHIP_ALIAS,
  RELATION_EDGE_ALIAS,
  RELATION_TARGET_ALIAS,
  RELATION_TYPE_ALIAS,
  RELATION_RECORD_ALIAS,
  'question',
])

/**
 * The `efv_s<n>`, `__sort_<n>`, `__tiebreak_object_ref_id`, `__page` and `__exists_probe` names this compiler
 * mints, plus the fixed CTE/alias names of the metrics pass (`eligible`, `valued`, `grouped`,
 * `efv_m<n>`, `bmfv_m<n>`, `efv_g`, `bmfv_g`, `opt_g`, `group_keys`, `gv`, `gm`, `go`) and its
 * `__m<n>_*` / `__group_*` output aliases.
 */
const GENERATED_ALIAS_PATTERN =
  /^(efv_s\d+|efv_f|efv_fv|__fvalue_\d+|efv_p\d+|bmfv_p\d+|opt_p\d+|mvo_p\d+|mo_p\d+|__option_keys|__sort_\d+|__projection_\d+|__tiebreak_object_ref_id|__page|__exists_probe|eligible|valued|grouped|efv_m\d+|bmfv_m\d+|efv_g|bmfv_g|efv_sg|bmfv_sg|opt_g|opt_sg|group_keys|empty_options|empty_option_rows|existing_groups|actual_groups|all_parent_keys|subgroup_options|task_group_options|gv|gm|go|__object_ref_id|__membership_id|__membership_version|__mnative_\d+|__mfilter_\d+|__mvalue_\d+|__m\d+_(population|values|agg)|__gnative|__sgnative|__group_key|__subgroup_key|__group_option_order|__group_label|__population|__total|__hidden|__is_parent|__group_total|__hidden_total|__subgroup_total|__metrics|__metrics_row|__metrics_json|__digest)$/

export function isBoardQueryAllowedColumn(identifier: string): boolean {
  return (
    BOARD_QUERY_ALLOWED_IDENTIFIERS_V1.has(identifier) || GENERATED_ALIAS_PATTERN.test(identifier)
  )
}

/** Generic SQL token check for source-emission tests; runtime refs use the positional checks below. */
export function isBoardQueryAllowedIdentifier(identifier: string): boolean {
  return isBoardQueryAllowedColumn(identifier) || isBoardQueryAllowedRelation(identifier)
}

/** A table or alias must be in the relation registry, not merely share a permitted column name. */
export function isBoardQueryAllowedRelation(relation: string): boolean {
  return BOARD_QUERY_ALLOWED_RELATIONS_V1.has(relation) || GENERATED_ALIAS_PATTERN.test(relation)
}

/**
 * Column and output-alias validation. Qualified references also validate their relation position.
 *
 * It throws a plain `Error`, not a `BoardQueryCompileError`: reaching it means a registry-derived
 * name escaped the allowlist, which is a defect in this file rather than a rejected request. Every
 * request-shaped rejection has already happened by the time a name gets this far.
 */
function assertAllowedIdentifier(identifier: string): string {
  if (!isBoardQueryAllowedColumn(identifier)) {
    throw new Error(
      `BoardQueryCompiler refused an identifier outside its allowlist: ${JSON.stringify(identifier)}`
    )
  }
  return identifier
}

function assertAllowedRelation(relation: string): string {
  if (!isBoardQueryAllowedRelation(relation)) {
    throw new Error(
      `BoardQueryCompiler refused a relation outside its allowlist: ${JSON.stringify(relation)}`
    )
  }
  return relation
}

/** A qualified column reference, both halves allowlisted, rendered as an escaped identifier. */
function ref(relation: string, column: string): RawBuilder<any> {
  return sql.ref(`${assertAllowedRelation(relation)}.${assertAllowedIdentifier(column)}`)
}

// ---------------------------------------------------------------------------------------------
// Field resolution
// ---------------------------------------------------------------------------------------------

/**
 * One live custom field, as the caller resolved it from `entity_field_definition`.
 *
 * `id` is the database's own UUID for the definition row. It and any validated relation target
 * keys from `config_json` reach SQL only as bound values, never as identifiers. `key` is
 * tenant-authored text used solely to match the AST's `field_key`; it never reaches SQL at all.
 */
export interface BoardQueryCustomField {
  readonly id: string
  readonly key: string
  readonly field_type: BoardEntityFieldType
  readonly scope: BoardFieldScope
  /** Null for object fields; the owning Board for membership-scoped fields. */
  readonly board_id?: string | null
  /** Server-loaded field metadata used to enforce the relation field's target type allowlist. */
  readonly config_json?: Record<string, unknown> | null
}

/**
 * One tenant-resolved live field definition authorized for runtime projection.
 *
 * The request supplies only `{scope, field_id}`. Keys, types, names and native-column ownership are
 * server metadata loaded by BoardQueryService and are never accepted from the client.
 */
export interface BoardQueryProjectionField {
  readonly id: string
  readonly key: string
  readonly name: string
  readonly field_type: BoardEntityFieldType
  readonly scope: BoardFieldScope
  readonly is_system: boolean
  readonly native_column: string | null
}

export interface BoardQueryProjectionFieldDisclosure {
  readonly field: { readonly scope: BoardFieldScope; readonly field_id: string }
  readonly field_key: string
  readonly field_type: BoardEntityFieldType
  readonly name: string
}

interface BoardQueryProjectionPlanEntry extends BoardQueryProjectionFieldDisclosure {
  readonly index: number
  readonly source: 'native' | 'object_value' | 'membership_value' | 'computed'
  readonly relation: string
  readonly column: string
  readonly outputAlias: string
  readonly definitionId: string | null
  /**
   * How an option-backed value becomes option keys: `single` (select/status) joins the one option
   * its `option_id` names; `mapping` (multi_select) aggregates the child-mapping options. `null`
   * for every other type, whose cell is its typed column.
   */
  readonly optionMode: 'single' | 'mapping' | null
}

/**
 * Field types a runtime projection can decode. Relation filters are graph predicates and remain
 * filter-only; relation targets are not projected as a second identity or disclosure surface.
 */
export const BOARD_QUERY_PROJECTION_FIELD_TYPES_V1: readonly BoardEntityFieldType[] = [
  ...BOARD_QUERY_FIELD_TYPES_V1.filter((fieldType) => fieldType !== 'relation'),
  'user',
  'formula',
  'rollup',
]

interface ResolvedNativeField {
  readonly source: 'native'
  readonly key: string
  readonly field_type: BoardEntityFieldType
  readonly relation: string
  readonly column: string
  readonly sort_column?: string
}

interface ResolvedCustomField {
  readonly source: 'custom'
  readonly key: string
  readonly field_type: BoardEntityFieldType
  readonly scope: BoardFieldScope
  readonly definition_id: string
  readonly config_json: Record<string, unknown> | null
  /** Null for `multi_select` and `relation`, which are represented by child rows or graph edges. */
  readonly value_column: BoardEntityFieldValueColumn | null
  readonly option_mode: 'single' | 'mapping' | null
}

type ResolvedField = ResolvedNativeField | ResolvedCustomField

/** The storage column of a query-compilable field kind. All seven are single-column `typed_column`. */
function typedValueColumn(
  fieldType: BoardEntityFieldType,
  key: string
): BoardEntityFieldValueColumn {
  const columns = boardFieldValueColumns(fieldType)
  if (columns.length !== 1) {
    throw new BoardQueryCompileError(
      'field_type_mismatch',
      `Field kind "${fieldType}" is not stored in exactly one typed column, so this phase cannot compile a predicate for it.`,
      key
    )
  }
  return columns[0] as BoardEntityFieldValueColumn
}

class FieldResolver {
  private readonly nativeByKey: ReadonlyMap<string, BoardNativeFieldDescriptor>
  private readonly queryByKey: ReadonlyMap<string, BoardNativeFieldDescriptor>
  private readonly customByKey: ReadonlyMap<string, BoardQueryCustomField>
  private readonly ambiguousCustomKeys: ReadonlySet<string>
  private readonly relation: string

  constructor(
    adapter: BoardNativeEntityAdapter,
    customFields: readonly BoardQueryCustomField[],
    boardId: string | null
  ) {
    this.relation = adapter.backing_table
    this.nativeByKey = new Map(adapter.native_fields.map((field) => [field.key, field]))
    this.queryByKey = new Map((adapter.query_fields ?? []).map((field) => [field.key, field]))
    const eligible = customFields.filter(
      (field) =>
        (field.scope === 'object' && (field.board_id === null || field.board_id === undefined)) ||
        (field.scope === 'board_membership' &&
          boardId !== null &&
          field.board_id !== undefined &&
          field.board_id === boardId)
    )
    const byKey = new Map<string, BoardQueryCustomField>()
    const ambiguous = new Set<string>()
    for (const field of eligible) {
      if (byKey.has(field.key)) ambiguous.add(field.key)
      else byKey.set(field.key, field)
    }
    this.customByKey = byKey
    this.ambiguousCustomKeys = ambiguous
  }

  /**
   * Resolve a request's `field_key` to a descriptor, or refuse.
   *
   * Legacy native fields take precedence. Additional query fields preserve the meaning of
   * previously authored filters when the tenant already uses the new key and declared type.
   */
  resolve(
    fieldKey: string,
    declaredType: BoardQueryFieldType,
    allowMembershipScope = false,
    preferNative = false
  ): ResolvedField {
    const custom = this.customByKey.get(fieldKey)
    const queryField = this.queryByKey.get(fieldKey)
    // A tenant may have authored a field under a newly registered key before this release.
    // Existing queries keep their meaning when the declared type identifies that field.
    const native = this.nativeByKey.get(fieldKey) ??
      (preferNative || (custom?.field_type !== declaredType && !this.ambiguousCustomKeys.has(fieldKey))
        ? queryField
        : undefined)
    if (native !== undefined) {
      if (native.field_type !== declaredType) {
        throw new BoardQueryCompileError(
          'field_type_mismatch',
          `Native field "${fieldKey}" is a ${native.field_type} field; the query declared ${declaredType}.`,
          fieldKey
        )
      }
      return {
        source: 'native',
        key: fieldKey,
        field_type: native.field_type,
        relation: this.relation,
        // Allowlisted at resolution as well as at render time, so a registry entry naming a column
        // the allowlist does not contain fails here rather than deep inside a predicate.
        column: assertAllowedIdentifier(native.native_column),
        sort_column: native.sort_column,
      }
    }

    if (this.ambiguousCustomKeys.has(fieldKey)) {
      throw new BoardQueryCompileError(
        'unknown_field',
        'The custom field key is ambiguous in the authenticated Board schema.',
        fieldKey
      )
    }
    if (custom === undefined) {
      throw new BoardQueryCompileError(
        'unknown_field',
        'No native adapter field and no live custom field is named by this key.',
        fieldKey
      )
    }
    if (custom.scope !== 'object' && !allowMembershipScope) {
      throw new BoardQueryCompileError(
        'field_scope_not_supported',
        `Custom field "${fieldKey}" is ${custom.scope}-scoped; this query position supports object-scoped values only.`,
        fieldKey
      )
    }
    if (custom.field_type !== declaredType) {
      throw new BoardQueryCompileError(
        'field_type_mismatch',
        `Custom field "${fieldKey}" is a ${custom.field_type} field; the query declared ${declaredType}.`,
        fieldKey
      )
    }
    const storage = boardFieldStorage(custom.field_type)
    const optionMode =
      storage.kind === 'option_single'
        ? 'single'
        : storage.kind === 'option_mapping'
          ? 'mapping'
          : null
    const relationEdge = storage.kind === 'relation_edge'
    return {
      source: 'custom',
      key: fieldKey,
      field_type: custom.field_type,
      scope: custom.scope,
      definition_id: custom.id,
      config_json: custom.config_json ?? null,
      value_column:
        optionMode === 'mapping' || relationEdge
          ? null
          : typedValueColumn(custom.field_type, fieldKey),
      option_mode: optionMode,
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Pagination contract
// ---------------------------------------------------------------------------------------------

export const BOARD_QUERY_PAGE_SIZE_MIN_V1 = 1
export const BOARD_QUERY_PAGE_SIZE_MAX_V1 = 200
export const BOARD_QUERY_PAGE_SIZE_DEFAULT_V1 = 50

/**
 * Why keyset and not `OFFSET`, written down because Phase 3 tests this behaviour and Phase 5 has
 * to explain it to an owner.
 *
 * The compiled statement orders by the caller's sort keys and then, always, by `object_ref.id`
 * ascending. The object reference is the canonical Board identity, so the full sort tuple is
 * stable across pages. The next
 * page is selected by a lexicographic "strictly after this tuple" predicate built from the previous
 * page's last row, not by a row count to skip.
 *
 * What that buys when visibility changes between page 1 and page 2 — a row deleted, a Board
 * membership resolved to `exclude`, a permission narrowed:
 *
 *  - **No row is ever returned twice** in one pagination pass. The predicate is strictly greater
 *    than the anchor tuple and the tuple is unique, so a row that appeared on page 1 cannot satisfy
 *    page 2's predicate regardless of what happened in between. `OFFSET` gives the opposite: delete
 *    one row before the cursor and every later row shifts back into the previous page's window, so
 *    the first row of page 2 is one the caller already saw.
 *  - **No row that stays visible throughout is skipped.** Its tuple does not move, so it is either
 *    before the anchor (already returned) or after it (still selected). With `OFFSET`, inserting or
 *    revealing a row before the cursor pushes exactly one visible row across the page boundary and
 *    it is never returned at all.
 *  - **A row that becomes visible mid-pass is not backfilled.** If its tuple sorts after the anchor
 *    it appears on a later page; if before, this pass does not show it. It is never duplicated and
 *    never leaked, and the next pass from a fresh cursor sees it. This is the one property keyset
 *    does not give, and no cursor scheme gives it without a database snapshot; it is stated here
 *    rather than hidden.
 *  - **A row that becomes invisible mid-pass disappears immediately.** Visibility is re-evaluated
 *    from the server-derived tenant and the live Board membership on *every* page. The validated
 *    page state carries sort values only — no tenant or permission authority — so it cannot re-open
 *    a row the second page is no longer allowed to see.
 *
 * The validated page state is additionally bound to a fingerprint of (tenant, scope, filter, sort,
 * page size). Slice B must authenticate and fence the external cursor before constructing that state;
 * this compiler never decodes an unsigned transport token.
 */
export const BOARD_QUERY_PAGINATION_CONTRACT = Object.freeze({
  strategy: 'keyset' as const,
  tie_breaker: 'object_ref_id asc' as const,
  offset_used: false as const,
  cursor_is_a_capability: false as const,
})

// ---------------------------------------------------------------------------------------------
// Server-validated page state
// ---------------------------------------------------------------------------------------------

type CursorScalar =
  | { readonly t: 's'; readonly v: string }
  | { readonly t: 'n'; readonly v: number }
  | { readonly t: 'b'; readonly v: boolean }
  | { readonly t: 'd'; readonly v: string }
  | { readonly t: 'z' }

export interface BoardQueryValidatedPageState {
  readonly version: 1
  /** The query-shape fingerprint this anchor tuple is only meaningful against. */
  readonly query_fingerprint: string
  readonly sort_values: readonly CursorScalar[]
  /** The anchor row's `object_ref.id` — the final, always-present tie-breaker. */
  readonly object_ref_id: string
}

function encodeScalar(value: unknown): CursorScalar {
  if (value === null || value === undefined) return { t: 'z' }
  if (value instanceof Date) return { t: 'd', v: value.toISOString() }
  if (typeof value === 'string') return { t: 's', v: value }
  if (typeof value === 'boolean') return { t: 'b', v: value }
  if (typeof value === 'number') return { t: 'n', v: value }
  // `numeric` arrives through pg as a string, which the `string` branch already covers. Anything
  // else is a sort key this compiler did not produce.
  throw new BoardQueryCompileError(
    'page_state_invalid',
    `A validated page-state sort key has unsupported type ${typeof value}.`
  )
}

function decodeScalar(scalar: CursorScalar): unknown {
  switch (scalar.t) {
    case 'z':
      return null
    case 'd':
      return new Date(scalar.v)
    default:
      return scalar.v
  }
}

/**
 * Page state is deliberately not an HTTP token. Slice B must verify the signed/fenced wire cursor
 * before constructing this value; the compiler only consumes this server-validated anchor.
 */
function assertValidatedPageState(
  state: BoardQueryValidatedPageState,
  fingerprint: string,
  sortKeyCount: number
): void {
  if (
    state.version !== 1 ||
    state.query_fingerprint !== fingerprint ||
    !Array.isArray(state.sort_values) ||
    state.sort_values.length !== sortKeyCount ||
    typeof state.object_ref_id !== 'string' ||
    state.object_ref_id.length === 0
  ) {
    throw new BoardQueryCompileError(
      'page_state_invalid',
      'Page state must be server-validated and match this tenant, query shape, page size, and sort plan.'
    )
  }
}

/**
 * A stable, non-secret fingerprint of everything an anchor tuple is only meaningful against.
 * Deterministic key ordering, so two structurally equal queries fingerprint identically.
 */
export function boardQueryFingerprint(
  tenantId: string,
  query: BoardQuery,
  limit: number,
  projectionFields: readonly BoardQueryProjectionField[] = [],
  viewerClock?: BoardQueryViewerClock,
  excludeNoAi?: boolean
): string {
  // Grouping and metrics never shape the row page, so they are not part of the row identity: the
  // UI loads metrics once and pages rows without them, and a cursor minted either way continues
  // either way. Removing absent keys leaves a rows-only fingerprint exactly as it was.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { grouping: _grouping, metrics: _metrics, facets: _facets, ...rowQuery } = query
  // `include_membership` adds per-row move inputs from the same join and never changes which rows
  // are on a page or their order, so it is not row identity either: a cursor minted with or without
  // it continues either way, and a query without it fingerprints exactly as before.
  const fingerprintQuery =
    rowQuery.projection === undefined
      ? rowQuery
      : {
          ...rowQuery,
          projection: {
            row_mode: rowQuery.projection.row_mode,
            fields: [...rowQuery.projection.fields].sort((left, right) =>
              `${left.scope}:${left.field_id}`.localeCompare(`${right.scope}:${right.field_id}`)
            ),
          },
        }
  const resolvedProjection = projectionFields
    .map((field) => ({ scope: field.scope, field_id: field.id, field_type: field.field_type }))
    .sort((left, right) =>
      `${left.scope}:${left.field_id}`.localeCompare(`${right.scope}:${right.field_id}`)
    )
  const identity: unknown[] = [
    tenantId,
    canonicalise(fingerprintQuery),
    canonicalise(resolvedProjection),
    limit,
  ]
  const viewerKeys = ['needs_me', 'overdue', 'due_in_7_days']
  if (viewerClock && (
    hasRelativeDate(query.filter) ||
    (query.scope.entity_type_key === 'task' && (
      query.sort.some((sort) => viewerKeys.includes(sort.field_key)) ||
      collectConditions(query.filter, []).some((filter) => viewerKeys.includes(filter.field_key))
    ))
  )) {
    identity.push(viewerClock.timezone, viewerClock.profileId)
  }
  if (excludeNoAi === true && query.scope.entity_type_key === 'task') {
    identity.push('exclude_no_ai')
  }
  // A pre-v7 priority cursor anchored a text value, while the current key is numeric.
  if (query.scope.entity_type_key === 'task' && query.sort.some((sort) => sort.field_key === 'priority')) {
    identity.push('priority_rank')
  }
  const canonical = JSON.stringify(identity)
  // FNV-1a, 32-bit, hex. A shape check, not a MAC; external cursor authentication belongs to Slice B.
  let hash = 0x811c9dc5
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function canonicalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalise)
  if (value !== null && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => [key, canonicalise((value as Record<string, unknown>)[key])])
  }
  return value
}

// ---------------------------------------------------------------------------------------------
// Sort plan
// ---------------------------------------------------------------------------------------------

export interface BoardQuerySortKeyPlan {
  readonly index: number
  readonly source: 'native' | 'custom'
  readonly field_key: string
  readonly direction: BoardQuerySortDirection
  /** Resolved placement — never `null` past this point; Postgres' own default is materialised. */
  readonly nulls: BoardQuerySortNulls
  /** The relation the key's column lives on: the backing table, or this key's `efv_s<n>` alias. */
  readonly relation: string
  readonly column: string
  readonly outputAlias: string
  /** Present only for a custom key: the `entity_field_definition.id` its left join binds. */
  readonly definitionId: string | null
  /** Present only for a custom key: which canonical value table owns the typed column. */
  readonly fieldScope: BoardFieldScope | null
}

/** Postgres' own default: `ASC` puts NULLs last, `DESC` puts them first. Materialised, not assumed. */
function resolveNulls(
  direction: BoardQuerySortDirection,
  declared: BoardQuerySortNulls | null
): BoardQuerySortNulls {
  if (declared !== null) return declared
  return direction === 'asc' ? 'last' : 'first'
}

function buildSortPlan(
  resolver: FieldResolver,
  sorts: readonly BoardQuerySort[]
): readonly BoardQuerySortKeyPlan[] {
  const seen = new Set<string>()
  return sorts.map((sort, index) => {
    if (seen.has(sort.field_key)) {
      throw new BoardQueryCompileError(
        'sort_plan_invalid',
        'The same field appears twice in the sort plan; the second key can never break a tie.',
        sort.field_key
      )
    }
    seen.add(sort.field_key)
    const field = resolver.resolve(sort.field_key, sort.field_type, true, sort.field_type === 'select')
    const isCustom = field.source === 'custom'
    if (
      (isCustom && field.value_column === null) ||
      (field.field_type === 'select' && (isCustom || field.sort_column === undefined))
    ) {
      throw new BoardQueryCompileError(
        'field_type_mismatch',
        `Field kind "${field.field_type}" has no scalar cursor value and cannot be sorted.`,
        field.key
      )
    }
    return {
      index,
      source: field.source,
      field_key: sort.field_key,
      direction: sort.direction,
      nulls: resolveNulls(sort.direction, sort.nulls),
      relation: isCustom ? `${SORT_VALUE_ALIAS_PREFIX}${index}` : field.relation,
      column: isCustom
        ? (field.value_column as BoardEntityFieldValueColumn)
        : assertAllowedIdentifier(field.sort_column ?? field.column),
      outputAlias: `${SORT_OUTPUT_ALIAS_PREFIX}${index}`,
      definitionId: isCustom ? field.definition_id : null,
      fieldScope: isCustom ? field.scope : null,
    }
  })
}

function buildProjectionPlan(
  query: BoardQuery,
  fields: readonly BoardQueryProjectionField[],
  adapter: BoardNativeEntityAdapter,
  customEntity?: BoardQueryCustomEntity
): readonly BoardQueryProjectionPlanEntry[] {
  if (query.projection === undefined) return []
  const byId = new Map(fields.map((field) => [field.id, field]))
  const nativeByColumn = new Map(
    [...adapter.native_fields, ...(adapter.query_fields ?? [])].map((field) => [field.native_column, field])
  )

  return query.projection.fields.map((requested, index) => {
    const field = byId.get(requested.field_id)
    if (field === undefined || field.scope !== requested.scope) {
      throw new BoardQueryCompileError(
        'unknown_field',
        'A requested projection field is unavailable in the authenticated entity schema.',
        requested.field_id
      )
    }
    if (field.scope === 'board_membership' && query.scope.board_id === null) {
      throw new BoardQueryCompileError(
        'field_scope_not_supported',
        'A Board-local projection field requires a Board-scoped query.',
        field.id
      )
    }
    let source: BoardQueryProjectionPlanEntry['source']
    let relation: string
    let column: string
    let definitionId: string | null
    let optionMode: BoardQueryProjectionPlanEntry['optionMode'] = null
    if (field.is_system || (customEntity !== undefined && field.id === customEntity.titleFieldId)) {
      const native =
        customEntity?.titleFieldId === field.id
          ? nativeByColumn.get('title')
          : field.native_column === null
            ? undefined
            : nativeByColumn.get(field.native_column)
      if (
        native === undefined ||
        field.scope !== 'object' ||
        native.key !== field.key ||
        native.field_type !== field.field_type
      ) {
        throw new BoardQueryCompileError(
          'field_type_mismatch',
          'The selected system field does not match the committed native adapter.',
          field.id
        )
      }
      source = 'native'
      relation = adapter.backing_table
      column = native.native_column
      definitionId = null
    } else if (field.field_type === 'formula' || field.field_type === 'rollup') {
      // Computed values have no BRD3 value row. BoardQueryService fills these cells from the
      // evaluator inside the same read transaction after the source row page is materialized.
      source = 'computed'
      relation = ''
      column = ''
      definitionId = null
    } else {
      source = field.scope === 'object' ? 'object_value' : 'membership_value'
      relation =
        field.scope === 'object'
          ? `${PROJECTION_OBJECT_VALUE_ALIAS_PREFIX}${index}`
          : `${PROJECTION_MEMBERSHIP_VALUE_ALIAS_PREFIX}${index}`
      const storage = boardFieldStorage(field.field_type).kind
      optionMode =
        storage === 'option_single' ? 'single' : storage === 'option_mapping' ? 'mapping' : null
      // A mapping value has no typed column; its keys come from the child rows of the value's `id`.
      column = optionMode === 'mapping' ? 'id' : typedValueColumn(field.field_type, field.key)
      definitionId = field.id
    }

    return {
      index,
      source,
      relation,
      column,
      outputAlias: `${PROJECTION_OUTPUT_ALIAS_PREFIX}${index}`,
      definitionId,
      optionMode,
      field: { scope: field.scope, field_id: field.id },
      field_key: field.key,
      field_type: field.field_type,
      name: field.name,
    }
  })
}

// ---------------------------------------------------------------------------------------------
// LIKE pattern escaping
// ---------------------------------------------------------------------------------------------

/**
 * Escape a user substring so it matches literally inside a LIKE pattern.
 *
 * The pattern is a bound parameter either way, so this is about semantics, not injection: without
 * it a search for `100%` silently matches everything beginning `100`. `\` is Postgres' default LIKE
 * escape character, so no `ESCAPE` clause is needed and none is emitted.
 */
export function escapeBoardQueryLikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`)
}

// ---------------------------------------------------------------------------------------------
// Predicate compilation
// ---------------------------------------------------------------------------------------------

/**
 * Kysely's expression builder, deliberately untyped here.
 *
 * Every column this compiler references is a runtime-resolved `sql.ref`, so the generic column
 * names Kysely's builder types are parameterised on are not available at compile time. The safety
 * this gives up at the type level is bought back by `assertAllowedIdentifier` at runtime and by the
 * emitted-SQL assertions in `BoardQueryCompiler.security.test.ts`, which type checking could not
 * have provided anyway.
 */
type Eb = any

function assertOperatorSupported(condition: BoardQueryFilterCondition): void {
  const supported = BOARD_QUERY_OPERATOR_REGISTRY_V1[condition.field_type]
  if (!supported.includes(condition.operator)) {
    throw new BoardQueryCompileError(
      'operator_not_supported',
      `Operator "${condition.operator}" is not in the registry for ${condition.field_type} fields.`,
      condition.field_key
    )
  }
}

/** True when an operator is represented by negating its positive twin. */
export function isBoardQueryNegativeOperator(operator: string): boolean {
  return (
    operator === 'neq' ||
    operator === 'not_contains' ||
    operator === 'does_not_contain' ||
    operator === 'not_in' ||
    operator === 'is_empty'
  )
}

/** These negative comparisons require a present value; missing/empty is selected explicitly. */
function negativeOperatorExcludesMissing(operator: string): boolean {
  return operator === 'neq' || operator === 'not_in'
}

const TEXT_LIKE_KINDS: ReadonlySet<string> = new Set(['text', 'url', 'email'])

/** The compiler's one definition of a present scalar value. */
function valueIsPresent(eb: Eb, column: Expression<any>, isTextLike: boolean): Expression<SqlBool> {
  return isTextLike
    ? eb.and([eb(column, 'is not', null), eb(column, '!=', '')])
    : eb(column, 'is not', null)
}

/**
 * The positive half of an operator, as a predicate over one column expression.
 *
 * Negative operators are compiled from their positive twin. `neq` and `not_in` additionally
 * require `valueIsPresent`; missing values enter only through an explicit `is_empty` branch.
 */
function positivePredicate(
  eb: Eb,
  column: Expression<any>,
  condition: BoardQueryFilterCondition,
  isTextLike: boolean
): Expression<SqlBool> {
  const operator: string = condition.operator
  const values = condition as unknown as Record<string, any>

  switch (operator) {
    case 'eq':
    case 'neq':
      return eb(column, '=', values.value)
    case 'gt':
    case 'after':
      return eb(column, '>', values.value)
    case 'gte':
    case 'on_or_after':
      return eb(column, '>=', values.value)
    case 'lt':
    case 'before':
      return eb(column, '<', values.value)
    case 'lte':
    case 'on_or_before':
      return eb(column, '<=', values.value)
    case 'between':
      return eb.and([eb(column, '>=', values.min), eb(column, '<=', values.max)])
    case 'in':
    case 'not_in':
      return eb(column, 'in', values.values)
    case 'contains':
    case 'not_contains':
      return eb(column, 'ilike', `%${escapeBoardQueryLikeLiteral(values.value)}%`)
    case 'starts_with':
      return eb(column, 'ilike', `${escapeBoardQueryLikeLiteral(values.value)}%`)
    case 'ends_with':
      return eb(column, 'ilike', `%${escapeBoardQueryLikeLiteral(values.value)}`)
    case 'is_empty':
    case 'is_not_empty':
      // "Has a value" excludes the empty string for text-like kinds, which the product treats as
      // no value; for the other kinds NULL is the only empty.
      return valueIsPresent(eb, column, isTextLike)
    default:
      throw new BoardQueryCompileError(
        'operator_not_supported',
        `Operator "${operator}" has no compiled form.`,
        condition.field_key
      )
  }
}

interface BoardQueryViewerClock {
  readonly asOf: string
  readonly timezone: string
  readonly profileId: string | null
}

interface CompileContext {
  readonly db: Executor
  readonly viewerClock?: BoardQueryViewerClock
  readonly tenantId: string
  /** Authenticated server actor used by the relation target visibility predicate. */
  readonly principalId?: string | null
  readonly boardId: string | null
  readonly resolver: FieldResolver
  /**
   * Full-set statements only: definition id → that field's value, read once per object from the
   * joined pivot (`joinFilterValues`). A leaf over a field in this map reads it instead of running
   * its own correlated EXISTS. The row statement leaves this empty: it stops at `limit + 1` rows,
   * so a lazily probed EXISTS is cheaper there than reading every object's values up front.
   */
  readonly valueColumns?: ReadonlyMap<string, RawBuilder<any>>
}

/** Fixed Schema V1 lifecycle columns used when a relation edge points at an adapted native row. */
const BOARD_QUERY_RELATION_TARGET_LIFECYCLE_COLUMN_V1: Readonly<
  Record<string, 'deleted_at' | 'archived_at'>
> = Object.freeze({
  task: 'deleted_at',
  notes: 'deleted_at',
  initiative: 'archived_at',
  initiative_goal: 'archived_at',
  calendar_event: 'deleted_at',
  email_message: 'deleted_at',
  email_thread: 'deleted_at',
  assets: 'deleted_at',
})

/** Native lifecycle states that remain in Schema V1 even when an archive timestamp is absent. */
const BOARD_QUERY_RELATION_TARGET_EXCLUDED_STATUS_V1: Readonly<Record<string, string>> =
  Object.freeze({
    notes: 'deleted',
    initiative: 'archived',
    initiative_goal: 'archived',
    assets: 'deleted',
  })

/** Provider tombstones are the deleted state for email rows even if their timestamp is stale. */
const BOARD_QUERY_RELATION_TARGET_EXCLUDED_SYNC_STATE_V1: Readonly<Record<string, string>> =
  Object.freeze({ email_message: 'tombstoned', email_thread: 'tombstoned' })

/**
 * The one eligible-target predicate shared by relation `contains`, `does_not_contain` and
 * `is_empty`. It resolves stable type keys through the active tenant registry, restricts field
 * targets from the server-loaded field config, and applies tenant, edge, record and actor checks in
 * SQL. A target the actor cannot read simply does not exist to any of these operators.
 */
function relationTargetQuery(
  eb: Eb,
  context: CompileContext,
  field: ResolvedCustomField,
  requestedTypeKey?: string
): any {
  const allowedTypeKeys = boardRelationTargetEntityTypeKeys(field.config_json)
  let query: any = eb
    .selectFrom(`object_relationship as ${RELATION_EDGE_ALIAS}` as any)
    .innerJoin(`object_ref as ${RELATION_TARGET_ALIAS}`, (join: Eb) =>
      join.on((inner: Eb) =>
        inner.and([
          inner(
            ref(RELATION_TARGET_ALIAS, 'id'),
            '=',
            ref(RELATION_EDGE_ALIAS, 'target_object_ref_id')
          ),
          inner(
            ref(RELATION_TARGET_ALIAS, 'tenant_id'),
            '=',
            ref(RELATION_EDGE_ALIAS, 'tenant_id')
          ),
        ])
      )
    )
    .innerJoin(`entity_type_definition as ${RELATION_TYPE_ALIAS}`, (join: Eb) =>
      join.on((inner: Eb) =>
        inner(ref(RELATION_TYPE_ALIAS, 'tenant_id'), '=', ref(RELATION_TARGET_ALIAS, 'tenant_id'))
      )
    )
    .select(sql.lit(1).as(EXISTS_PROBE_ALIAS))
    .where(ref(RELATION_EDGE_ALIAS, 'tenant_id'), '=', context.tenantId)
    .where(ref(RELATION_TARGET_ALIAS, 'tenant_id'), '=', context.tenantId)
    .where(ref(RELATION_TYPE_ALIAS, 'tenant_id'), '=', context.tenantId)
    .where(ref(RELATION_EDGE_ALIAS, 'source_object_ref_id'), '=', ref(REF_ALIAS, 'id'))
    .where(ref(RELATION_EDGE_ALIAS, 'entity_field_definition_id'), '=', field.definition_id)
    .where(ref(RELATION_EDGE_ALIAS, 'relationship_type'), '=', BOARD_FIELD_RELATION_TYPE_KEY)
    .where(ref(RELATION_EDGE_ALIAS, 'is_active'), '=', true)
    .where(ref(RELATION_EDGE_ALIAS, 'valid_to'), 'is', null)
    .where(ref(RELATION_TARGET_ALIAS, 'deleted_at'), 'is', null)
    .where((inner: Eb) =>
      inner.or([
        inner(ref(RELATION_TARGET_ALIAS, 'visibility_scope'), '=', 'tenant'),
        context.principalId === undefined || context.principalId === null
          ? sql.lit(false)
          : inner(ref(RELATION_TARGET_ALIAS, 'owner_user_id'), '=', context.principalId),
      ])
    )
    .where(ref(RELATION_TYPE_ALIAS, 'status'), '=', 'active')
    .where(ref(RELATION_TYPE_ALIAS, 'archived_at'), 'is', null)
    .where((inner: Eb) => {
      const nativeAdapters =
        requestedTypeKey === undefined
          ? BOARD_NATIVE_ENTITY_ADAPTERS_V1
          : BOARD_NATIVE_ENTITY_ADAPTERS_V1.filter(
              (adapter) => adapter.entity_type_key === requestedTypeKey
            )
      const targetKinds: Expression<SqlBool>[] = []
      for (const adapter of nativeAdapters) {
        let recordQuery: any = eb
          .selectFrom(`${assertAllowedRelation(adapter.backing_table)} as ${RELATION_RECORD_ALIAS}`)
          .select(sql.lit(1).as(EXISTS_PROBE_ALIAS))
          .where(ref(RELATION_RECORD_ALIAS, 'id'), '=', ref(RELATION_TARGET_ALIAS, 'object_id'))
          .where(ref(RELATION_RECORD_ALIAS, 'tenant_id'), '=', context.tenantId)
        const lifecycleColumn =
          BOARD_QUERY_RELATION_TARGET_LIFECYCLE_COLUMN_V1[adapter.backing_table]
        if (lifecycleColumn !== undefined) {
          recordQuery = recordQuery.where(ref(RELATION_RECORD_ALIAS, lifecycleColumn), 'is', null)
        }
        const excludedStatus = BOARD_QUERY_RELATION_TARGET_EXCLUDED_STATUS_V1[adapter.backing_table]
        if (excludedStatus !== undefined) {
          recordQuery = recordQuery.where(
            ref(RELATION_RECORD_ALIAS, 'status'),
            '!=',
            excludedStatus
          )
        }
        const excludedSyncState =
          BOARD_QUERY_RELATION_TARGET_EXCLUDED_SYNC_STATE_V1[adapter.backing_table]
        if (excludedSyncState !== undefined) {
          recordQuery = recordQuery.where(
            ref(RELATION_RECORD_ALIAS, 'sync_state'),
            '!=',
            excludedSyncState
          )
        }
        if (adapter.object_type === 'contact') {
          recordQuery = recordQuery.where(activeContactViewPredicate(RELATION_RECORD_ALIAS))
        }
        targetKinds.push(
          eb.and([
            eb(ref(RELATION_TYPE_ALIAS, 'entity_kind'), '=', 'system'),
            eb(ref(RELATION_TYPE_ALIAS, 'backing_type'), '=', 'native_table'),
            eb(ref(RELATION_TYPE_ALIAS, 'key'), '=', adapter.entity_type_key),
            eb(ref(RELATION_TYPE_ALIAS, 'backing_object_type'), '=', adapter.object_type),
            eb(ref(RELATION_TYPE_ALIAS, 'backing_table'), '=', adapter.backing_table),
            eb(ref(RELATION_TARGET_ALIAS, 'object_type'), '=', adapter.object_type),
            eb.or([
              eb(ref(RELATION_TARGET_ALIAS, 'entity_type_definition_id'), 'is', null),
              eb(
                ref(RELATION_TARGET_ALIAS, 'entity_type_definition_id'),
                '=',
                ref(RELATION_TYPE_ALIAS, 'id')
              ),
            ]),
            eb.exists(recordQuery),
          ])
        )
      }

      const customRecord = eb.exists(
        eb
          .selectFrom(`custom_entity_record as ${RELATION_RECORD_ALIAS}`)
          .select(sql.lit(1).as(EXISTS_PROBE_ALIAS))
          .where(ref(RELATION_RECORD_ALIAS, 'id'), '=', ref(RELATION_TARGET_ALIAS, 'object_id'))
          .where(ref(RELATION_RECORD_ALIAS, 'tenant_id'), '=', context.tenantId)
          .where(ref(RELATION_RECORD_ALIAS, 'entity_type_id'), '=', ref(RELATION_TYPE_ALIAS, 'id'))
          .where(ref(RELATION_RECORD_ALIAS, 'archived_at'), 'is', null)
      )
      targetKinds.push(
        eb.and([
          eb(ref(RELATION_TYPE_ALIAS, 'entity_kind'), '=', 'custom'),
          eb(ref(RELATION_TYPE_ALIAS, 'backing_type'), '=', 'generic_record'),
          eb(ref(RELATION_TYPE_ALIAS, 'backing_object_type'), 'is', null),
          eb(ref(RELATION_TYPE_ALIAS, 'backing_table'), 'is', null),
          eb(ref(RELATION_TARGET_ALIAS, 'object_type'), '=', 'custom_entity_record'),
          eb(
            ref(RELATION_TARGET_ALIAS, 'entity_type_definition_id'),
            '=',
            ref(RELATION_TYPE_ALIAS, 'id')
          ),
          customRecord,
        ])
      )
      return targetKinds.length === 1 ? targetKinds[0] : inner.or(targetKinds)
    })

  if (allowedTypeKeys !== null) {
    query =
      allowedTypeKeys.length === 0
        ? query.where(sql.lit(false))
        : query.where(ref(RELATION_TYPE_ALIAS, 'key'), 'in', allowedTypeKeys)
  }
  if (requestedTypeKey !== undefined) {
    query = query.where(ref(RELATION_TYPE_ALIAS, 'key'), '=', requestedTypeKey)
  }
  return query
}

function compileRelationCondition(
  eb: Eb,
  condition: BoardQueryFilterCondition,
  context: CompileContext,
  field: ResolvedCustomField
): Expression<SqlBool> {
  if (field.scope !== 'object') {
    throw new BoardQueryCompileError(
      'field_scope_not_supported',
      'Relation filters require an object-scoped field.',
      field.key
    )
  }

  if (condition.operator === 'is_empty') {
    return eb.not(eb.exists(relationTargetQuery(eb, context, field)))
  }

  const target = (condition as unknown as { readonly value?: BoardQueryRelationTarget }).value
  if (
    target === undefined ||
    typeof target.entity_type_key !== 'string' ||
    typeof target.object_id !== 'string' ||
    !UUID_V1.test(target.object_id)
  ) {
    throw new BoardQueryCompileError(
      'operator_not_supported',
      'The relation filter target is invalid.',
      field.key
    )
  }

  const allowedTypeKeys = boardRelationTargetEntityTypeKeys(field.config_json)
  if (allowedTypeKeys !== null && !allowedTypeKeys.includes(target.entity_type_key)) {
    // A field cannot probe target types outside its server-owned allowlist. Treat the target as
    // absent so positive and negative filtering reveal no distinction about that type or id.
    return condition.operator === 'contains' ? sql.lit(false) : sql.lit(true)
  }
  const matchingTarget = relationTargetQuery(eb, context, field, target.entity_type_key).where(
    ref(RELATION_TARGET_ALIAS, 'object_id'),
    '=',
    target.object_id
  )
  const exists = eb.exists(matchingTarget)
  switch (condition.operator) {
    case 'contains':
      return exists
    case 'does_not_contain':
      return eb.not(exists)
    default:
      throw new BoardQueryCompileError(
        'operator_not_supported',
        `Operator "${condition.operator}" has no compiled relation form.`,
        field.key
      )
  }
}

/**
 * Compile one option-backed leaf from stable option keys.
 *
 * Every path is a correlated semi-join over the already-authorized object reference or Board
 * membership. The option row is tenant- and field-bound even for multi-select mappings, whose
 * database foreign key binds only tenant plus option id. This keeps foreign-field options from
 * becoming matches and never fans the eligible object row out.
 */
function compileOptionCondition(
  eb: Eb,
  condition: BoardQueryFilterCondition,
  context: CompileContext,
  field: ResolvedCustomField
): Expression<SqlBool> {
  const membershipScoped = field.scope === 'board_membership'
  if (membershipScoped && context.boardId === null) {
    throw new BoardQueryCompileError(
      'field_scope_not_supported',
      'A Board-local filter requires a Board-scoped query.',
      field.key
    )
  }

  const valueTable = membershipScoped ? 'board_membership_field_value' : 'entity_field_value'
  const ownerColumn = membershipScoped ? 'board_membership_id' : 'object_ref_id'
  const owner = membershipScoped ? ref(MEMBERSHIP_ALIAS, 'id') : ref(REF_ALIAS, 'id')
  const values = condition as unknown as { readonly operator: string; readonly values?: string[] }
  if (values.values?.some((key) => !BoardStableKeySchema.safeParse(key).success)) {
    throw new BoardQueryCompileError(
      'operator_not_supported',
      'Custom options require stable option keys.',
      field.key
    )
  }

  const scopedValue = (query: any): any =>
    query
      .where(ref(valueTable, 'tenant_id'), '=', context.tenantId)
      .where(ref(valueTable, 'field_definition_id'), '=', field.definition_id)
      .$if(membershipScoped, (inner: any) =>
        inner.where(ref(valueTable, 'board_id'), '=', context.boardId)
      )
      .where(ref(valueTable, ownerColumn), '=', owner)

  if (field.option_mode === 'single') {
    let matches: any = eb
      .selectFrom(valueTable)
      .innerJoin('entity_field_option', (join: Eb) =>
        join.on((inner: Eb) =>
          inner.and([
            inner(
              ref('entity_field_option', 'id'),
              '=',
              ref(valueTable, field.value_column as BoardEntityFieldValueColumn)
            ),
            inner(ref('entity_field_option', 'tenant_id'), '=', context.tenantId),
            inner(ref('entity_field_option', 'field_definition_id'), '=', field.definition_id),
          ])
        )
      )
      .select(sql.lit(1).as(EXISTS_PROBE_ALIAS))
    matches = scopedValue(matches)

    if (values.operator === 'is_empty') return eb.not(eb.exists(matches))
    if (values.operator === 'is_not_empty') return eb.exists(matches)
    if (values.operator === 'in') {
      return eb.exists(matches.where(ref('entity_field_option', 'key'), 'in', values.values))
    }
    if (values.operator === 'not_in') {
      // The inner join is the presence guard: absent/invalid options do not satisfy `not_in`.
      return eb.exists(matches.where(ref('entity_field_option', 'key'), 'not in', values.values))
    }
  }

  if (field.option_mode === 'mapping') {
    const mappingTable = membershipScoped
      ? 'board_membership_field_value_option'
      : 'entity_field_value_option'
    let matches: any = eb
      .selectFrom(valueTable)
      .innerJoin(mappingTable, (join: Eb) =>
        join.on((inner: Eb) =>
          inner.and([
            inner(ref(mappingTable, 'tenant_id'), '=', context.tenantId),
            inner(ref(mappingTable, 'value_id'), '=', ref(valueTable, 'id')),
          ])
        )
      )
      .innerJoin('entity_field_option', (join: Eb) =>
        join.on((inner: Eb) =>
          inner.and([
            inner(ref('entity_field_option', 'id'), '=', ref(mappingTable, 'option_id')),
            inner(ref('entity_field_option', 'tenant_id'), '=', context.tenantId),
            inner(ref('entity_field_option', 'field_definition_id'), '=', field.definition_id),
          ])
        )
      )
      .select(sql.lit(1).as(EXISTS_PROBE_ALIAS))
    matches = scopedValue(matches)

    if (values.operator === 'is_empty') return eb.not(eb.exists(matches))
    if (values.operator === 'is_not_empty') return eb.exists(matches)
    const requested = values.values ?? []
    const matchingKeys = matches.where(ref('entity_field_option', 'key'), 'in', requested)
    if (values.operator === 'contains_any') return eb.exists(matchingKeys)
    if (values.operator === 'contains_none') return eb.not(eb.exists(matchingKeys))
    if (values.operator === 'contains_all') {
      const requiredCount = new Set(requested).size
      return eb.exists(
        matchingKeys
          .groupBy(ref(valueTable, 'id'))
          .having((inner: Eb) =>
            inner(inner.fn.count(ref('entity_field_option', 'key')).distinct(), '=', requiredCount)
          )
      )
    }
  }

  throw new BoardQueryCompileError(
    'operator_not_supported',
    `Operator "${condition.operator}" has no compiled option-backed form.`,
    condition.field_key
  )
}

function queryClock(context: CompileContext) {
  const timezone = context.viewerClock?.timezone ?? DEFAULT_TIME_ZONE
  const asOf = context.viewerClock
    ? sql`${context.viewerClock.asOf}::timestamptz`
    : sql`statement_timestamp()`
  return { timezone, asOf, today: sql`timezone(${timezone}, ${asOf})::date` }
}

function isRelativeDate(value: unknown): value is { relative_days: number } {
  return value !== null && typeof value === 'object' && 'relative_days' in value
}

export function hasRelativeDate(filter: BoardQueryFilter | null): boolean {
  return collectConditions(filter, []).some((condition) =>
    ('value' in condition && isRelativeDate(condition.value)) ||
    ('min' in condition && (isRelativeDate(condition.min) || isRelativeDate(condition.max)))
  )
}

function dateComparison(
  eb: Eb,
  column: Expression<any>,
  condition: BoardQueryFilterCondition,
  context: CompileContext
): Expression<SqlBool> | undefined {
  if (condition.field_type !== 'date' && condition.field_type !== 'datetime') return undefined

  const compare = (operator: string, value: string | { relative_days: number }) => {
    if (!isRelativeDate(value)) return eb(column, operator, value)
    const { timezone, today } = queryClock(context)
    const localDate = condition.field_type === 'date'
      ? column
      : sql`timezone(${timezone}, ${column})::date`
    return eb(sql`(${localDate} - ${today})`, operator, sql`${value.relative_days}::bigint`)
  }
  switch (condition.operator) {
    case 'eq':
    case 'neq':
      return compare('=', condition.value)
    case 'before':
      return compare('<', condition.value)
    case 'after':
      return compare('>', condition.value)
    case 'on_or_before':
      return compare('<=', condition.value)
    case 'on_or_after':
      return compare('>=', condition.value)
    case 'between':
      return eb.and([compare('>=', condition.min), compare('<=', condition.max)])
    default:
      return undefined
  }
}

function taskAssigneeName(kind: 'profile' | 'agent'): RawBuilder<string | null> {
  return kind === 'profile'
    ? sql`coalesce(nullif(btrim(option_row.display_name), ''),
        nullif(btrim(option_row.full_name), ''), nullif(btrim(option_row.email), ''))`
    : sql`coalesce(nullif(btrim(option_row.display_name), ''),
        nullif(btrim(option_row.name), ''), nullif(btrim(option_row.role_name), ''),
        nullif(btrim(option_row.role), ''))`
}

function nativeQueryValue(
  relation: string,
  column: string,
  context: CompileContext
): RawBuilder<any> {
  if (relation !== 'task') return ref(relation, column)

  const taskId = ref(relation, 'id')
  const tenantId = ref(relation, 'tenant_id')
  const boardId = ref(relation, 'board_id')
  const status = ref(relation, 'status')
  const assignee = ref(relation, 'assignee_user_profile_id')
  const agent = ref(relation, 'assigned_agent_id')
  const statusGroup = () => sql`coalesce(
    (select board_status.status_group from public.task_board_status as board_status
      where board_status.tenant_id = ${tenantId}
        and board_status.board_id = ${boardId}
        and board_status.id = ${ref(relation, 'status_id')}),
    case ${status} ${sql.join(Object.entries(legacyTaskStatusDisplay).map(
      ([legacy, { group }]) => sql`when ${sql.lit(legacy)} then ${sql.lit(group)}`
    ), sql` `)} end
  )`
  const notMoving = () => sql`${statusGroup()} = 'in_progress' and coalesce(${taskNotMovingSql({
    taskId,
    tenantId,
    boardId,
    createdAt: ref(relation, 'created_at'),
    asOf: queryClock(context).asOf,
  })}, false)`
  const dueDay = () => sql`timezone(${queryClock(context).timezone}, ${ref(relation, 'due_date')})::date`
  const open = sql`${status} not in ('done', 'cancelled')`

  switch (column) {
    case 'assignee_id':
      return sql`coalesce(${assignee}, ${agent})::text`
    case 'assignee_name':
      return sql`lower(coalesce(
        (select ${taskAssigneeName('profile')} from public.user_profiles as option_row
          where option_row.tenant_id = ${tenantId} and option_row.id = ${assignee}),
        (select ${taskAssigneeName('agent')} from public.agent as option_row
          where option_row.tenant_id = ${tenantId} and option_row.id = ${agent}
            and option_row.status <> 'archived')
      ))`
    case 'area_name':
      return sql`(select lower(area.name) from public.task_board_area as area
        where area.tenant_id = ${tenantId} and area.board_id = ${boardId}
          and area.id = ${ref(relation, 'area_id')})`
    case 'category_name':
      return sql`(select lower(category.name) from public.task_board_category as category
        where category.tenant_id = ${tenantId} and category.board_id = ${boardId}
          and category.id = ${ref(relation, 'category_id')})`
    case 'milestone_name':
      return sql`(select lower(milestone.title) from public.initiative_deliverable as milestone
        join public.task_board as board
          on board.tenant_id = milestone.tenant_id and board.initiative_id = milestone.initiative_id
        where milestone.tenant_id = ${tenantId} and board.id = ${boardId}
          and milestone.id = ${ref(relation, 'milestone_id')})`
    case 'status_group':
      return statusGroup()
    case 'tag_ids':
      return sql`array(
        select task_tag.tag_id::text
        from public.task_tag
        where task_tag.tenant_id = ${tenantId} and task_tag.task_id = ${taskId}
        order by task_tag.tag_id
      )`
    case 'with_agent':
      return sql`${agent} is not null`
    case 'needs_me':
      return sql`(coalesce(${assignee} = ${context.viewerClock?.profileId ?? null}::uuid, false)
        or (${notMoving()}))`
    case 'waits_on_my_decision': {
      if (context.principalId == null) return sql`${status} = 'review'`
      const questions = selectOpenTaskHumanQuestionRows(
        context.db,
        context.tenantId,
        { userId: context.principalId, taskId }
      )
        .clearSelect()
        .select(sql.lit(1).as(EXISTS_PROBE_ALIAS))
      return sql`(${status} = 'review' or exists (${questions}))`
    }
    case 'acceptance_without_evidence':
      return sql`exists (
        select 1 from public.task_acceptance_criterion as criterion
        where criterion.tenant_id = ${tenantId} and criterion.task_id = ${taskId}
          and nullif(btrim(criterion.evidence_text), '') is null
      )`
    case 'not_moving':
      return sql`(${notMoving()})`
    case 'overdue':
      return sql`(${open} and coalesce(${dueDay()} < ${queryClock(context).today}, false))`
    case 'due_in_7_days': {
      const { today } = queryClock(context)
      return sql`(${open} and coalesce(${dueDay()} between ${today} and ${today} + 7, false))`
    }
    case 'not_reviewed':
      return sql`coalesce(${ref(relation, 'review_state')} = 'not_reviewed', false)`
    default:
      return ref(relation, column)
  }
}

function nativeListCondition(
  eb: Eb,
  column: RawBuilder<any>,
  condition: BoardQueryFilterCondition
): Expression<SqlBool> {
  switch (condition.operator) {
    case 'is_empty':
      return eb(sql`cardinality(${column})`, '=', 0)
    case 'is_not_empty':
      return eb(sql`cardinality(${column})`, '>', 0)
    case 'contains_any':
      return sql`${column} && ${condition.values}::text[]`
    case 'contains_all':
      return sql`${column} @> ${condition.values}::text[]`
    case 'contains_none':
      return sql`not (${column} && ${condition.values}::text[])`
    default:
      throw new BoardQueryCompileError(
        'operator_not_supported',
        'The operator does not apply to a native list field.',
        condition.field_key
      )
  }
}

function compileCondition(
  eb: Eb,
  condition: BoardQueryFilterCondition,
  context: CompileContext
): Expression<SqlBool> {
  assertOperatorSupported(condition)
  const field = context.resolver.resolve(condition.field_key, condition.field_type, true)
  if (field.source === 'custom' && field.option_mode !== null) {
    return compileOptionCondition(eb, condition, context, field)
  }
  if (field.source === 'custom' && field.field_type === 'relation') {
    return compileRelationCondition(eb, condition, context, field)
  }
  const isTextLike = TEXT_LIKE_KINDS.has(condition.field_type)
  const negate = isBoardQueryNegativeOperator(condition.operator)
  const excludesMissing = negativeOperatorExcludesMissing(condition.operator)
  const positiveFor = (builder: Eb, column: Expression<any>) =>
    dateComparison(builder, column, condition, context) ??
      positivePredicate(builder, column, condition, isTextLike)

  if (field.source === 'native') {
    const value = nativeQueryValue(field.relation, field.column, context)
    if (field.field_type === 'multi_select') return nativeListCondition(eb, value, condition)
    const column = field.field_type === 'select' || field.field_type === 'status'
      ? sql`${value}::text`
      : value
    const positive = positiveFor(eb, column)
    if (excludesMissing) {
      return eb.and([valueIsPresent(eb, column, isTextLike), eb.not(positive)])
    }
    // `not(x)` is three-valued: a NULL column makes it NULL, not TRUE. `is_empty` on a NULL column
    // and `not_contains` on a missing value must be TRUE, so the NULL case is added back explicitly
    // rather than left to SQL's default.
    return negate ? eb.or([eb.not(positive), eb(column, 'is', null)]) : positive
  }

  const value = context.valueColumns?.get(field.definition_id)
  if (value !== undefined) {
    // The same answer as the EXISTS below. `entity_field_value` is UNIQUE on (tenant_id,
    // object_ref_id, field_definition_id), so "a value row satisfying P exists" is "the object's one
    // value satisfies P"; a missing row (NULL) and an unknown P are both false, as with EXISTS.
    const matched = eb.fn.coalesce(
      positiveFor(eb, value) as any,
      sql.lit(false)
    ) as unknown as Expression<SqlBool>
    if (excludesMissing) {
      return eb.and([valueIsPresent(eb, value, isTextLike), eb.not(matched)])
    }
    return negate ? eb.not(matched) : matched
  }

  const membershipScoped = field.scope === 'board_membership'
  if (membershipScoped && context.boardId === null) {
    throw new BoardQueryCompileError(
      'field_scope_not_supported',
      'A Board-local filter requires a Board-scoped query.',
      field.key
    )
  }
  if (field.value_column === null) {
    throw new BoardQueryCompileError(
      'field_type_mismatch',
      `Field kind "${field.field_type}" has no scalar predicate column.`,
      field.key
    )
  }
  const valueColumn = field.value_column
  const valueTable = membershipScoped ? 'board_membership_field_value' : 'entity_field_value'
  const ownerColumn = membershipScoped ? 'board_membership_id' : 'object_ref_id'
  const owner = membershipScoped ? ref(MEMBERSHIP_ALIAS, 'id') : ref(REF_ALIAS, 'id')

  // Custom field: a correlated EXISTS over its canonical value table, tenant-first. Correlating
  // to the already-authorized object reference or active included membership avoids widening or
  // multiplying the base row set.
  const exists = eb.exists(
    eb
      .selectFrom(valueTable)
      .select(sql.lit(1).as(EXISTS_PROBE_ALIAS))
      .where(ref(valueTable, 'tenant_id'), '=', context.tenantId)
      .where(ref(valueTable, 'field_definition_id'), '=', field.definition_id)
      .$if(membershipScoped, (query: any) =>
        query.where(ref(valueTable, 'board_id'), '=', context.boardId)
      )
      .where((inner: Eb) => {
        const column = ref(valueTable, valueColumn)
        const positive = positiveFor(inner, column)
        const valuePredicate = excludesMissing
          ? inner.and([valueIsPresent(inner, column, isTextLike), inner.not(positive)])
          : positive
        return inner.and([inner(ref(valueTable, ownerColumn), '=', owner), valuePredicate])
      })
  )
  if (excludesMissing) return exists
  return negate ? eb.not(exists) : exists
}

function compileFilter(
  eb: Eb,
  filter: BoardQueryFilter,
  context: CompileContext
): Expression<SqlBool> {
  if (filter.kind === 'group') {
    const parts = filter.filters.map((child) => compileFilter(eb, child, context))
    return filter.operator === 'and' ? eb.and(parts) : eb.or(parts)
  }
  if (filter.kind === 'not') {
    return eb.not(compileFilter(eb, filter.filter, context))
  }
  return compileCondition(eb, filter, context)
}

/** Every leaf condition of a filter tree, in tree order. */
function collectConditions(
  filter: BoardQueryFilter | null,
  into: BoardQueryFilterCondition[]
): BoardQueryFilterCondition[] {
  if (filter === null) return into
  if (filter.kind === 'group') {
    for (const child of filter.filters) collectConditions(child, into)
    return into
  }
  if (filter.kind === 'not') return collectConditions(filter.filter, into)
  into.push(filter)
  return into
}

function filterTreeDepth(filter: BoardQueryFilter | null): number {
  if (filter === null) return 0
  if (filter.kind === 'group') {
    let deepest = 0
    for (const child of filter.filters) deepest = Math.max(deepest, filterTreeDepth(child))
    return 1 + deepest
  }
  if (filter.kind === 'not') return 1 + filterTreeDepth(filter.filter)
  return 1
}

// The filter dimensions are the plan's technical defaults (100 rules, 8 nesting levels), owned by
// the contract so the AST's per-group cap and this budget cannot drift apart.
export const BOARD_QUERY_COMPLEXITY_BUDGET_V1 = Object.freeze({
  maxFilterConditions: BOARD_QUERY_MAX_FILTER_CONDITIONS_V1,
  maxFilterDepth: BOARD_QUERY_MAX_FILTER_DEPTH_V1,
  maxSortKeys: 5,
  maxCustomFieldSortJoins: 3,
})

function customFieldSortJoinCount(sortPlan: readonly BoardQuerySortKeyPlan[]): number {
  return sortPlan.filter((key) => key.definitionId !== null).length
}

function assertQueryComplexityWithinBudget(
  query: BoardQuery,
  sortPlan: readonly BoardQuerySortKeyPlan[],
  filterConditionCount: number
): void {
  const budget = BOARD_QUERY_COMPLEXITY_BUDGET_V1
  if (filterConditionCount > budget.maxFilterConditions) {
    throw new BoardQueryCompileError(
      'query_too_complex',
      `The filter tree has ${filterConditionCount} leaf conditions, over the budget of ${budget.maxFilterConditions}.`,
      'filter_condition_count'
    )
  }
  const depth = filterTreeDepth(query.filter)
  if (depth > budget.maxFilterDepth) {
    throw new BoardQueryCompileError(
      'query_too_complex',
      `The filter tree nests ${depth} levels deep, over the budget of ${budget.maxFilterDepth}.`,
      'filter_depth'
    )
  }
  const maxSortKeys = query.scope.entity_type_key === 'task'
    ? BOARD_TASK_SORT_LIMIT_V1
    : budget.maxSortKeys
  if (sortPlan.length > maxSortKeys) {
    throw new BoardQueryCompileError(
      'query_too_complex',
      `The sort plan has ${sortPlan.length} keys, over the budget of ${maxSortKeys}.`,
      'sort_key_count'
    )
  }
  const joins = customFieldSortJoinCount(sortPlan)
  if (joins > budget.maxCustomFieldSortJoins) {
    throw new BoardQueryCompileError(
      'query_too_complex',
      `Sorting by ${joins} custom fields exceeds the budget of ${budget.maxCustomFieldSortJoins}.`,
      'custom_field_sort_joins'
    )
  }
}

// ---------------------------------------------------------------------------------------------
// The compiler
// ---------------------------------------------------------------------------------------------

export interface BoardQueryPageRequest {
  readonly limit?: number
  /** Caller page size bound to the cursor when Core reduces the SQL limit. */
  readonly cursorPageSize?: number
  /** Slice B authenticates/fences external page tokens and passes trusted state here. */
  readonly page_state?: BoardQueryValidatedPageState | null
}

export interface CompileBoardQueryInput {
  /** Server-derived. Never read from the AST, which has no place to carry one. */
  readonly tenantId: string
  /** Server-derived actor identity for owner-visible relation targets. */
  readonly principalId?: string | null
  /** Server-resolved viewer's date and identity, anchored to the query's cursor window. */
  readonly viewerClock?: BoardQueryViewerClock
  readonly excludeNoAi?: boolean
  readonly query: BoardQuery
  /** Resolved by Core from the active Board binding, never from the request. */
  readonly customEntity?: BoardQueryCustomEntity
  /** Live query-compilable custom fields of this entity type, resolved by the caller. */
  readonly customFields?: readonly BoardQueryCustomField[]
  /** Server-resolved definitions for `query.projection`; request metadata never enters here. */
  readonly projectionFields?: readonly BoardQueryProjectionField[]
  readonly page?: BoardQueryPageRequest
  /**
   * One lane of the query's own grouping (`resolveBoardQueryGroupScope`): the page reads only the
   * rows whose group key is `key`, with exactly the key expression the metrics group by, so a
   * lane's pages add up to that lane's `population_count`.
   */
  readonly group?: BoardQueryGroupScope
}

export interface CompiledBoardQuery {
  /** The Kysely statement, ready to `.compile()` or `.execute()`. */
  readonly statement: any
  /** The page size the caller asked for; the statement itself selects `limit + 1`. */
  readonly limit: number
  readonly fingerprint: string
  readonly sortPlan: readonly BoardQuerySortKeyPlan[]
  readonly projectionPlan: readonly BoardQueryProjectionPlanEntry[]
  /** True when the statement joins `object_ref` (a custom-field or Board-scoped query). */
  readonly joinsObjectRef: boolean
  readonly joinsBoardMembership: boolean
}

type Executor = Kysely<Database> | Transaction<Database>

function withoutFacetFilter(filter: BoardQueryFilter | null, key: string): BoardQueryFilter | null {
  if (filter === null) return null
  if (filter.kind === 'not') {
    const child = withoutFacetFilter(filter.filter, key)
    return child === null ? null : { ...filter, filter: child }
  }
  if (filter.kind === 'group') {
    const filters = filter.filters
      .map((child) => withoutFacetFilter(child, key))
      .filter((child) => child !== null)
    return filters.length === 0 ? null : { ...filter, filters }
  }
  return filter.field_key === key ? null : filter
}

/**
 * Counts use the page's eligible source before pagination and in the same read snapshot.
 * For each facet, retain the options in the authorized population even when its count becomes
 * zero under the other filters. A multi-valued facet counts each option once per matching task.
 */
export async function executeBoardTaskQueryCounts(db: Executor, input: CompileBoardQueryInput) {
  const { query, tenantId } = input
  const adapter = boardQueryTaskAdapter()
  const nativeFields = new Map(
    [...adapter.native_fields, ...(adapter.query_fields ?? [])]
      .map((field) => [field.key, field] as const)
  )
  const requested = [...new Set(query.facets)].map((key) => {
    const field = nativeFields.get(key)
    if (field === undefined) {
      throw new BoardQueryCompileError('unknown_field', 'The Task facet field is unavailable.', key)
    }
    return field
  })

  const resolver = new FieldResolver(adapter, input.customFields ?? [], query.scope.board_id)
  const { statement, context } = eligibleBaseStatement(
    db,
    tenantId,
    { ...query, filter: null },
    adapter,
    resolver,
    input.customEntity,
    { metricFilters: query.filter === null ? [] : [query.filter] },
    input.principalId,
    input.viewerClock,
    input.excludeNoAi
  )
  const matches = (filter: BoardQueryFilter | null) =>
    filter === null ? sql.lit(true) : compileFilter(EB, filter, context)
  const counts = await statement
    .select(sql`count(*)`.as('unfiltered_total'))
    .select(sql`count(*) filter (where ${matches(query.filter)})`.as('total'))
    .executeTakeFirstOrThrow() as { total: string; unfiltered_total: string }

  const facets: [string, BoardQueryFacetOption[]][] = []
  for (const field of requested) {
    const raw = nativeQueryValue(adapter.backing_table, field.native_column, context)
    const value = TEXT_LIKE_KINDS.has(field.field_type) ? sql`nullif(${raw}, '')` : raw
    const facetRows = statement
      .select(value.as('value'))
      .select(sql`${matches(withoutFacetFilter(query.filter, field.key))}`.as('matches'))
    const options = field.field_type === 'multi_select'
      ? sql`facet_option.value from (${facetRows}) as facet_task
          left join lateral unnest(facet_task.value) as facet_option(value) on true`
      : sql`facet_task.value from (${facetRows}) as facet_task`
    const groupValue = field.field_type === 'multi_select'
      ? sql`facet_option.value`
      : sql`facet_task.value`
    const result = await sql<{ value: string | number | boolean | Date | null; count: string }>`
      select count(*) filter (where facet_task.matches) as count, ${options}
      group by ${groupValue}
      order by ${groupValue} nulls last
    `.execute(db)
    facets.push([field.key, result.rows.map(({ value, count }) => ({
      value: value instanceof Date
        ? field.field_type === 'date' ? readBoardDateOnly(value) : value.toISOString()
        : value,
      count: Number(count),
    }))])
  }
  return {
    total: Number(counts.total),
    unfiltered_total: Number(counts.unfiltered_total),
    facets: Object.fromEntries(facets),
  }
}

function resolveLimit(page: BoardQueryPageRequest | undefined): number {
  const limit = page?.limit ?? BOARD_QUERY_PAGE_SIZE_DEFAULT_V1
  if (
    !Number.isInteger(limit) ||
    limit < BOARD_QUERY_PAGE_SIZE_MIN_V1 ||
    limit > BOARD_QUERY_PAGE_SIZE_MAX_V1
  ) {
    throw new BoardQueryCompileError(
      'page_size_out_of_range',
      `Page size must be an integer between ${BOARD_QUERY_PAGE_SIZE_MIN_V1} and ${BOARD_QUERY_PAGE_SIZE_MAX_V1}; an out-of-range page size is refused, never silently clamped.`
    )
  }
  return limit
}

function strictlyAfter(
  eb: Eb,
  column: Expression<any>,
  value: unknown,
  key: BoardQuerySortKeyPlan
): Expression<SqlBool> {
  const nullsLast = key.nulls === 'last'
  if (value === null) {
    // Nothing follows a NULL when NULLs sort last; when they sort first, every non-NULL does.
    return nullsLast ? sql<SqlBool>`false` : eb(column, 'is not', null)
  }
  const comparison = key.direction === 'asc' ? eb(column, '>', value) : eb(column, '<', value)
  // With NULLS LAST a NULL sorts after every real value, so it is also "strictly after" the anchor.
  // With NULLS FIRST it sorts before, and is not.
  return nullsLast ? eb.or([comparison, eb(column, 'is', null)]) : comparison
}

/**
 * The lexicographic "strictly after the anchor tuple" predicate.
 *
 * For sort keys `k1 … kn` plus the mandatory `object_ref.id` tie-breaker this is
 * `(k1 after c1) OR (k1 = c1 AND k2 after c2) OR … OR (k1 = c1 AND … AND kn = cn AND object_ref_id > cid)`,
 * with both `=` and `after` made NULL-aware from each key's resolved NULLS placement. SQL's
 * row-value comparison `(a, b) > (x, y)` is deliberately not used: it has no per-column direction
 * and no NULLS placement, so it is wrong for any mixed-direction or nullable sort.
 */
function keysetPredicate(
  eb: Eb,
  plan: readonly BoardQuerySortKeyPlan[],
  anchor: readonly unknown[],
  anchorId: string,
  tiebreak: RawBuilder<any>,
  columnFor: (relation: string, column: string) => RawBuilder<any>
): Expression<SqlBool> {
  const equalsSoFar: Expression<SqlBool>[] = []
  const branches: Expression<SqlBool>[] = []

  plan.forEach((key, index) => {
    const column = columnFor(key.relation, key.column)
    const value = anchor[index]
    branches.push(eb.and([...equalsSoFar, strictlyAfter(eb, column, value, key)]))
    equalsSoFar.push(value === null ? eb(column, 'is', null) : eb(column, '=', value))
  })

  branches.push(eb.and([...equalsSoFar, eb(tiebreak, '>', anchorId)]))
  return eb.or(branches)
}

/**
 * The authorized eligible base shared by the row page and the metrics: the backing table joined to
 * its live object reference, the active included Board membership when Board-scoped, tenant and
 * soft-delete predicates, and the caller's filter. Rows and metrics start from this one statement,
 * so no metric can see an object the row query would not return.
 *
 * Kysely renders joins and WHERE clauses in call order within their own clause lists, so callers
 * may add further joins afterwards and the emitted SQL keeps its established shape.
 */
/**
 * The custom-field values a full-set filter reads, as ONE left join of one pivot row per object:
 * `max(<typed column>) FILTER (WHERE field_definition_id = <field>)` per field (`bool_or` for
 * booleans), grouped by object reference, over the tenant's value rows of those fields only.
 *
 * `entity_field_value` is UNIQUE on (tenant_id, object_ref_id, field_definition_id)
 * (`entity_field_value_object_field_unique`), so each aggregate sees at most one row and returns that
 * row's value, or NULL when the object has no row: exactly what a join of the value row would read.
 * The filter leaves' `coalesce(P(value), false)` being equal to the row statement's
 * `EXISTS (a value row satisfying P)` rests on that constraint: without it an object could hold two
 * value rows of one field, and `max` would test only one of them. One join keeps the planner's search space the
 * base statement's (a join per field made planning alone 140–340 ms at 13 fields), and its row
 * estimate is the number of distinct objects, so the planner hash-joins it rather than probing per
 * row the way a correlated EXISTS per leaf does.
 */
function joinFilterValues(
  db: Executor,
  statement: any,
  filters: readonly (BoardQueryFilter | null)[],
  tenantId: string,
  resolver: FieldResolver
): { statement: any; valueColumns: ReadonlyMap<string, RawBuilder<any>> } {
  const fields = new Map<string, ResolvedCustomField>()
  for (const filter of filters) {
    for (const condition of collectConditions(filter, [])) {
      const field = resolver.resolve(condition.field_key, condition.field_type, true)
      if (
        field.source === 'custom' &&
        field.scope === 'object' &&
        field.option_mode === null &&
        field.value_column !== null &&
        !fields.has(field.definition_id)
      ) {
        fields.set(field.definition_id, field)
      }
    }
  }
  const valueColumns = new Map<string, RawBuilder<any>>()
  if (fields.size === 0) return { statement, valueColumns }

  const alias = assertAllowedIdentifier(FILTER_VALUES_ALIAS)
  const inner = 'efv_fv'
  let pivot: any = (db as any)
    .selectFrom(`entity_field_value as ${inner}`)
    .where(ref(inner, 'tenant_id'), '=', tenantId)
    .where(ref(inner, 'field_definition_id'), 'in', [...fields.keys()])
    // The tenant is fixed by the WHERE above; it is grouped on only to be carried out and joined on.
    .groupBy([ref(inner, 'object_ref_id'), ref(inner, 'tenant_id')])
  const selections: any[] = [ref(inner, 'object_ref_id').as('__object_ref_id')]
  let index = 0
  for (const [definitionId, field] of fields) {
    const output = assertAllowedIdentifier(`__fvalue_${index}`)
    const column = ref(inner, field.value_column as BoardEntityFieldValueColumn)
    const aggregate: any =
      field.value_column === 'value_boolean' ? EB.fn.agg('bool_or', [column]) : EB.fn.max(column)
    selections.push(
      aggregate.filterWhere(ref(inner, 'field_definition_id'), '=', definitionId).as(output)
    )
    valueColumns.set(definitionId, ref(alias, output))
    index += 1
  }
  selections.push(ref(inner, 'tenant_id').as('tenant_id'))
  pivot = pivot.select(selections)
  // Tenant-first on the join as well, like every stored-value join (defence in depth).
  statement = statement.leftJoin(pivot.as(alias), (join: Eb) =>
    join.on((eb: Eb) =>
      eb.and([
        eb(ref(alias, '__object_ref_id'), '=', ref(REF_ALIAS, 'id')),
        eb(ref(alias, 'tenant_id'), '=', tenantId),
      ])
    )
  )
  return { statement, valueColumns }
}

function eligibleBaseStatement(
  db: Executor,
  tenantId: string,
  query: BoardQuery,
  adapter: BoardNativeEntityAdapter,
  resolver: FieldResolver,
  customEntity?: BoardQueryCustomEntity,
  fullSet: { readonly metricFilters: readonly BoardQueryFilter[] } | null = null,
  principalId?: string | null,
  viewerClock?: BoardQueryViewerClock,
  excludeNoAi?: boolean
): { statement: any; context: CompileContext } {
  const boardScoped = query.scope.board_id !== null
  if (query.scope.object_ref_id !== undefined && !boardScoped) {
    throw new BoardQueryCompileError(
      'field_scope_not_supported',
      'An exact object read requires a Board scope.'
    )
  }
  const relation = assertAllowedRelation(adapter.backing_table)
  let statement: any = db.selectFrom(relation as any)

  // The identity bridge is always INNER: object_ref.id is the canonical stable tie-breaker and the
  // object identity metrics deduplicate on, so a task without an object reference cannot
  // participate in a deterministic Board query page or a metric population.
  statement = statement.innerJoin(`object_ref as ${REF_ALIAS}`, (join: Eb) =>
    join.on((eb: Eb) =>
      eb.and([
        eb(ref(REF_ALIAS, 'object_id'), '=', ref(relation, 'id')),
        eb(ref(REF_ALIAS, 'tenant_id'), '=', tenantId),
        eb(ref(REF_ALIAS, 'object_type'), '=', adapter.object_type),
        ...(customEntity === undefined
          ? []
          : [eb(ref(REF_ALIAS, 'entity_type_definition_id'), '=', customEntity.id)]),
        eb(ref(REF_ALIAS, 'deleted_at'), 'is', null),
      ])
    )
  )

  if (boardScoped) {
    statement = statement.innerJoin(`board_membership as ${MEMBERSHIP_ALIAS}`, (join: Eb) =>
      join.on((eb: Eb) =>
        eb.and([
          eb(ref(MEMBERSHIP_ALIAS, 'object_ref_id'), '=', ref(REF_ALIAS, 'id')),
          eb(ref(MEMBERSHIP_ALIAS, 'tenant_id'), '=', tenantId),
          eb(ref(MEMBERSHIP_ALIAS, 'board_id'), '=', query.scope.board_id),
          eb(ref(MEMBERSHIP_ALIAS, 'is_active'), '=', true),
          eb(ref(MEMBERSHIP_ALIAS, 'resolved_effect'), '=', 'include'),
        ])
      )
    )
  }

  // Tenant first, always, before any other predicate — the idiom `EntityValueService.ts` establishes
  // and the reason a reviewer can see tenancy without reading to the end of the builder.
  statement = statement.where(ref(relation, 'tenant_id'), '=', tenantId)
  if ((adapter.object_type === 'task' || adapter.object_type === 'custom_entity_record') && principalId != null) {
    // Match the existing Board membership disclosure rule for private object references.
    statement = statement.where((eb: Eb) =>
      eb.or([
        eb(ref(REF_ALIAS, 'visibility_scope'), '=', 'tenant'),
        eb(ref(REF_ALIAS, 'owner_user_id'), '=', principalId),
      ])
    )
  }
  if (adapter.object_type === 'task' && excludeNoAi === true) {
    statement = statement.where(ref(REF_ALIAS, 'no_ai_usage'), '=', false)
  }
  if (query.scope.object_ref_id !== undefined) {
    statement = statement.where(ref(REF_ALIAS, 'id'), '=', query.scope.object_ref_id)
  }
  if (adapter.object_type === 'contact') {
    // The security-invoker contact view omits deleted_at. Its physical person row defines the
    // active domain, including merged-away sources, through the canonical Contact predicate.
    statement = statement.where(activeContactViewPredicate(relation))
  } else {
    statement = statement.where(
      ref(relation, customEntity === undefined ? 'deleted_at' : 'archived_at'),
      'is',
      null
    )
  }
  if (customEntity !== undefined) {
    statement = statement.where(ref(relation, 'entity_type_id'), '=', customEntity.id)
  }

  // A full-set statement (the metrics' eligible set) evaluates every filter on every object, so
  // it reads each custom field's value once per object from one pivot join rather than running a
  // correlated EXISTS per leaf per row (22 per row for a 25-leaf filter, measured at 10k).
  let context: CompileContext = {
    db,
    viewerClock,
    tenantId,
    principalId,
    boardId: query.scope.board_id,
    resolver,
  }
  if (fullSet !== null) {
    const joined = joinFilterValues(
      db,
      statement,
      [query.filter ?? null, ...fullSet.metricFilters],
      tenantId,
      resolver
    )
    statement = joined.statement
    context = { ...context, valueColumns: joined.valueColumns }
  }

  if (query.filter != null) {
    const filter = query.filter
    statement = statement.where((eb: Eb) => compileFilter(eb, filter, context))
  }

  return { statement, context }
}

export function compileBoardContentMatch(
  db: Executor,
  input: {
    tenantId: string
    query: BoardQuery
    customEntity?: BoardQueryCustomEntity
    customFields: readonly BoardQueryCustomField[]
    objectRefIds: readonly string[] | null
  }
): Pick<SelectQueryBuilder<Database, never, { object_ref_id: string }>, 'compile' | 'execute'> {
  const { tenantId, query, customEntity, customFields, objectRefIds } = input
  const adapter = boardQueryAdapter(query, customEntity)
  const resolver = new FieldResolver(adapter, customFields, null)
  const conditions = collectConditions(query.filter, [])
  for (const condition of conditions) {
    resolver.resolve(condition.field_key, condition.field_type, true)
  }
  assertQueryComplexityWithinBudget({ ...query, sort: [] }, [], conditions.length)

  const objectRefId = ref(REF_ALIAS, 'id')
  let statement = eligibleBaseStatement(
    db,
    tenantId,
    query,
    adapter,
    resolver,
    customEntity,
    null,
    null
  ).statement.select(objectRefId.as('object_ref_id'))
  if (objectRefIds !== null) {
    statement = statement.where(objectRefId, 'in', objectRefIds)
  }
  return statement.orderBy(objectRefId, 'asc')
}

/**
 * The selected expression of one projected field. Plain types select their typed column; select and
 * status select the joined option's key; multi_select selects its option keys as one array in the
 * order the user wrote them (the mapping row's `sort_order`, as the canonical record read returns
 * them; the option's `sort_order`, then key, break ties), read from the child mapping of the value row
 * its subquery reads (so it can only see this row's value). No value row gives SQL NULL; a value
 * row without options gives an empty array.
 */
function projectionSelection(
  field: BoardQueryProjectionPlanEntry,
  tenantId: string,
  columnFor = ref
): any {
  if (field.source === 'computed') return sql.lit(null)
  if (field.optionMode === 'single') {
    return ref(`${PROJECTION_OPTION_ALIAS_PREFIX}${field.index}`, 'key')
  }
  if (field.optionMode !== 'mapping') return columnFor(field.relation, field.column)

  const mapping = assertAllowedIdentifier(`${PROJECTION_MAPPING_ALIAS_PREFIX}${field.index}`)
  const option = assertAllowedIdentifier(`${PROJECTION_MAPPING_OPTION_ALIAS_PREFIX}${field.index}`)
  const mappingTable =
    field.source === 'object_value'
      ? 'entity_field_value_option'
      : 'board_membership_field_value_option'
  const keys = EB.selectFrom(`${assertAllowedRelation(mappingTable)} as ${mapping}` as any)
    .innerJoin(`entity_field_option as ${option}` as any, (join: Eb) =>
      join.on((eb: Eb) =>
        eb.and([
          eb(ref(option, 'id'), '=', ref(mapping, 'option_id')),
          eb(ref(option, 'tenant_id'), '=', tenantId),
          eb(ref(option, 'field_definition_id'), '=', field.definitionId),
        ])
      )
    )
    .where(ref(mapping, 'tenant_id'), '=', tenantId)
    .where(ref(mapping, 'value_id'), '=', ref(field.relation, 'id'))
    .select(
      EB.fn
        .agg('array_agg', [ref(option, 'key')])
        // The order the user wrote (the mapping row's own position), exactly as the canonical
        // record read returns it; the option's catalogue order and key only break ties.
        .orderBy(ref(mapping, 'sort_order'))
        .orderBy(ref(option, 'sort_order'))
        .orderBy(ref(option, 'key'))
        .as(assertAllowedIdentifier(PROJECTION_OPTION_KEYS_ALIAS))
    )
  return EB.case()
    .when(ref(field.relation, 'id'), 'is', null)
    .then(sql.lit(null))
    .else(EB.fn.coalesce(keys, sql.lit('{}')))
    .end()
}

/** Where a projection's value reads find their row: the object reference and the membership. */
interface ProjectionValueAnchor {
  readonly tenantId: string
  readonly boardId: string | null
  readonly objectRefId: RawBuilder<any>
  readonly membershipId: RawBuilder<any>
}

/**
 * One projected stored value as a scalar subquery over its own value row (and, for select/status,
 * the one option that row names), keyed by the page row's object reference or membership.
 *
 * The keys are unique — `entity_field_value (tenant_id, object_ref_id, field_definition_id)`,
 * `board_membership_field_value (board_membership_id, field_definition_id)`, the option's primary
 * key — so each subquery reads at most one row: no value row gives SQL NULL, exactly as the left
 * join it replaces did. A subquery is planned on its own, so a wide projection costs planning time
 * linear in its width instead of one join search over every value relation at once.
 */
function projectionValueSubquery(
  field: BoardQueryProjectionPlanEntry,
  anchor: ProjectionValueAnchor
): any {
  if (field.source === 'computed') return sql.lit(null)
  const { tenantId } = anchor
  const relation = assertAllowedRelation(field.relation)
  const objectScoped = field.source === 'object_value'
  const table = objectScoped ? 'entity_field_value' : 'board_membership_field_value'
  let read: any = EB.selectFrom(`${assertAllowedRelation(table)} as ${relation}` as any)
  // select/status: the one option the value names, tenant-first and owned by this very field, so
  // the projected key is the same `entity_field_option.key` the metrics group key reads.
  if (field.optionMode === 'single') {
    const optionAlias = assertAllowedIdentifier(`${PROJECTION_OPTION_ALIAS_PREFIX}${field.index}`)
    read = read.innerJoin(`entity_field_option as ${optionAlias}` as any, (join: Eb) =>
      join.on((eb: Eb) =>
        eb.and([
          eb(ref(optionAlias, 'id'), '=', ref(relation, 'option_id')),
          eb(ref(optionAlias, 'tenant_id'), '=', tenantId),
          eb(ref(optionAlias, 'field_definition_id'), '=', field.definitionId),
        ])
      )
    )
  }
  read = read.where(ref(relation, 'tenant_id'), '=', tenantId)
  read = objectScoped
    ? read.where(ref(relation, 'object_ref_id'), '=', anchor.objectRefId)
    : read
        .where(ref(relation, 'board_membership_id'), '=', anchor.membershipId)
        .where(ref(relation, 'board_id'), '=', anchor.boardId)
  return read
    .where(ref(relation, 'field_definition_id'), '=', field.definitionId)
    .select(projectionSelection(field, tenantId).as(field.outputAlias))
}

/**
 * The single-statement form of a projection's stored values: one left join per value (and per
 * select/status option) against the row's own `ref` and `bm`. Each join is on a unique key, so it
 * can never multiply the rows it is applied to.
 */
function joinProjectionValues(
  statement: any,
  projectionPlan: readonly BoardQueryProjectionPlanEntry[],
  anchor: ProjectionValueAnchor
): any {
  const { tenantId, boardId } = anchor
  for (const field of projectionPlan) {
    if (field.definitionId === null) continue
    if (field.source === 'object_value') {
      statement = statement.leftJoin(`entity_field_value as ${field.relation}`, (join: Eb) =>
        join.on((eb: Eb) =>
          eb.and([
            eb(ref(field.relation, 'object_ref_id'), '=', anchor.objectRefId),
            eb(ref(field.relation, 'tenant_id'), '=', tenantId),
            eb(ref(field.relation, 'field_definition_id'), '=', field.definitionId),
          ])
        )
      )
    } else {
      statement = statement.leftJoin(
        `board_membership_field_value as ${field.relation}`,
        (join: Eb) =>
          join.on((eb: Eb) =>
            eb.and([
              eb(ref(field.relation, 'board_membership_id'), '=', anchor.membershipId),
              eb(ref(field.relation, 'tenant_id'), '=', tenantId),
              eb(ref(field.relation, 'board_id'), '=', boardId),
              eb(ref(field.relation, 'field_definition_id'), '=', field.definitionId),
            ])
          )
      )
    }
    // select/status: the one option the value names, tenant-first and owned by this very field, so
    // the projected key is the same `entity_field_option.key` the metrics group key reads.
    if (field.optionMode === 'single') {
      const optionAlias = assertAllowedIdentifier(`${PROJECTION_OPTION_ALIAS_PREFIX}${field.index}`)
      const valueRelation = field.relation
      const definitionId = field.definitionId
      statement = statement.leftJoin(`entity_field_option as ${optionAlias}`, (join: Eb) =>
        join.on((eb: Eb) =>
          eb.and([
            eb(ref(optionAlias, 'id'), '=', ref(valueRelation, 'option_id')),
            eb(ref(optionAlias, 'tenant_id'), '=', tenantId),
            eb(ref(optionAlias, 'field_definition_id'), '=', definitionId),
          ])
        )
      )
    }
  }
  return statement
}

interface PageMaterializationOptions {
  readonly tenantId: string
  readonly boardId: string | null
  readonly boardScoped: boolean
  readonly includeMembershipVersion: boolean
}

/**
 * Wrap the ordered, limited page statement and read the projection's stored values for its rows
 * only, one scalar subquery per stored field.
 *
 * `page` already carries the tie-breaker, the record id, the native cells, the membership outputs
 * and every sort key under their final aliases, so the outer statement re-selects them unchanged,
 * adds the value cells, and orders by the same keys with the same directions and NULLS placement.
 * The page's order is total (the tie-breaker is unique), so re-sorting its `limit + 1` rows
 * reproduces it exactly; the outer statement needs no LIMIT of its own.
 */
function materializePage(
  db: Executor,
  page: any,
  projectionPlan: readonly BoardQueryProjectionPlanEntry[],
  sortPlan: readonly BoardQuerySortKeyPlan[],
  options: PageMaterializationOptions
): any {
  const alias = assertAllowedIdentifier(PAGE_ALIAS)
  // A plain object value that is also a custom sort key is already on the page as that key's
  // output: the same `entity_field_value` row and typed column. It is read from there rather than
  // joined a second time.
  const fromSortKey = new Map<number, BoardQuerySortKeyPlan>()
  for (const field of projectionPlan) {
    if (field.source !== 'object_value' || field.optionMode !== null) continue
    const key = sortPlan.find(
      (candidate) =>
        candidate.definitionId === field.definitionId && candidate.column === field.column
    )
    if (key !== undefined) fromSortKey.set(field.index, key)
  }
  let statement: any = (db as any).selectFrom(page.as(alias))
  const anchor: ProjectionValueAnchor = {
    tenantId: options.tenantId,
    boardId: options.boardId,
    objectRefId: ref(alias, TIEBREAK_OUTPUT_ALIAS),
    membershipId: ref(alias, MEMBERSHIP_OUTPUT_ALIAS),
  }

  const selections: any[] = [
    ref(alias, TIEBREAK_OUTPUT_ALIAS).as(TIEBREAK_OUTPUT_ALIAS),
    ref(alias, 'id').as('id'),
  ]
  for (const field of projectionPlan) {
    const sortKey = fromSortKey.get(field.index)
    selections.push(
      (field.definitionId === null
        ? ref(alias, field.outputAlias)
        : sortKey !== undefined
          ? ref(alias, sortKey.outputAlias)
          : projectionValueSubquery(field, anchor)
      ).as(field.outputAlias)
    )
  }
  if (options.boardScoped) {
    selections.push(ref(alias, MEMBERSHIP_OUTPUT_ALIAS).as(MEMBERSHIP_OUTPUT_ALIAS))
    if (options.includeMembershipVersion) {
      selections.push(
        ref(alias, MEMBERSHIP_VERSION_OUTPUT_ALIAS).as(MEMBERSHIP_VERSION_OUTPUT_ALIAS)
      )
    }
  }
  for (const key of sortPlan) {
    selections.push(ref(alias, key.outputAlias).as(key.outputAlias))
  }
  statement = statement.select(selections)

  for (const key of sortPlan) {
    statement = statement.orderBy(ref(alias, key.outputAlias), (builder: Eb) => {
      const directed = key.direction === 'asc' ? builder.asc() : builder.desc()
      return key.nulls === 'first' ? directed.nullsFirst() : directed.nullsLast()
    })
  }
  return statement.orderBy(ref(alias, TIEBREAK_OUTPUT_ALIAS), 'asc')
}

/**
 * Where a page reads its eligible rows from. By default it is the base join itself. With
 * `fromEligible`, it is the `eligible` CTE of the same statement (see `compileBoardQueryWithMetrics`):
 * the rows the metrics aggregate, already restricted by tenant, object reference, included Board
 * membership, soft delete and the filter, carrying the task columns the page reads under their own
 * names plus `__object_ref_id`, `__membership_id` and `__membership_version`. `outer` is the query
 * creator that carries the statement's WITH list; the page's outermost SELECT is built from it.
 */
interface PageSourceOptions {
  readonly fromEligible: { readonly outer: any } | null
  /**
   * Compile the cursor digest instead of a page: one row with the eligible set's size and the md5
   * of its (object_ref_id, sort values) tuples, without keyset, limit or projection.
   */
  readonly digest?: boolean
}

export function compileBoardQuery(
  db: Executor,
  input: CompileBoardQueryInput,
  options: PageSourceOptions = { fromEligible: null }
): CompiledBoardQuery {
  const { tenantId, query } = input
  const adapter = boardQueryAdapter(query, input.customEntity)

  const limit = resolveLimit(input.page)
  const resolver = new FieldResolver(adapter, input.customFields ?? [], query.scope.board_id)
  const sortPlan = buildSortPlan(resolver, query.sort)
  const projectionPlan = buildProjectionPlan(
    query,
    input.projectionFields ?? [],
    adapter,
    input.customEntity
  )

  // Which joins the statement needs is decided from *resolved* fields, so an unresolvable key has
  // already been refused before any SQL shape depends on it.
  const filterFields = collectConditions(query.filter, []).map((condition) =>
    resolver.resolve(condition.field_key, condition.field_type, true)
  )
  assertQueryComplexityWithinBudget(query, sortPlan, filterFields.length)
  const boardScoped = query.scope.board_id !== null
  // Always join object_ref so every page has the canonical object_ref.id tie-breaker. Slice B
  // validates signed/fenced cursor claims before supplying page_state.
  const joinsObjectRef = true

  const relation = assertAllowedRelation(adapter.backing_table)
  const fromEligible = options.fromEligible
  // Late materialization: a projection that reads stored values selects the page first — identity,
  // native cells and sort keys only, ordered and limited — and reads the value and option rows for
  // those `limit + 1` rows alone. The rows, their order and every output alias are exactly those of
  // the single-statement form; only the number of rows the value reads run for changes.
  //
  // Not for a filtered page. Its filter's selectivity is badly misestimated (correlated EXISTS
  // under OR), and a page statement without the projection joins leaves the planner free to reorder
  // the whole join tree on that estimate: measured at 10k, it then built the filtered set first and
  // joined `task` to it through a materialized nested loop with a join filter, 2.4 s instead of
  // 0.1 s. A filtered page keeps the single statement and its left joins.
  //
  // A page read from the `eligible` CTE is late-materialized with or without a filter: the filter
  // was applied once, inside the materialized CTE, so there is no join tree left to reorder.
  const lateMaterialized =
    query.projection !== undefined &&
    // Nullish on purpose: an absent filter and a null filter are both "no filter".
    (query.filter == null || fromEligible !== null) &&
    projectionPlan.some((field) => field.definitionId !== null)

  // The identity columns every page reads: the object reference (tie-breaker, value anchor) and the
  // membership that made the row visible, from the base join or from the `eligible` CTE's row.
  const objectRefId =
    fromEligible === null ? ref(REF_ALIAS, 'id') : ref(relation, '__object_ref_id')
  const membershipId =
    fromEligible === null ? ref(MEMBERSHIP_ALIAS, 'id') : ref(relation, '__membership_id')
  const membershipVersion =
    fromEligible === null ? ref(MEMBERSHIP_ALIAS, 'version') : ref(relation, '__membership_version')
  // From the CTE, the tenant, reference, membership, soft-delete and filter predicates have already
  // been applied, so the page adds only its sort joins, keyset, ORDER BY and LIMIT.
  const base =
    fromEligible === null
      ? eligibleBaseStatement(
          db,
          tenantId,
          query,
          adapter,
          resolver,
          input.customEntity,
          null,
          input.principalId,
          input.viewerClock,
          input.excludeNoAi
        )
      : null
  let statement: any = base === null
    ? ((lateMaterialized ? db : fromEligible?.outer) as any).selectFrom(
        `${ELIGIBLE_CTE} as ${relation}`
      )
    : base.statement
  const columnFor = (source: string, column: string) => base === null
    ? ref(source, column)
    : nativeQueryValue(source, column, base.context)

  // One left join per custom-field sort key. Each canonical value table is unique on its owner and
  // definition, so this cannot multiply rows. Board-local values bind to the exact `bm` row that
  // made the object visible; the tenant and Board predicates remain explicit defence in depth.
  for (const key of sortPlan) {
    if (key.definitionId === null) continue
    const alias = key.relation
    const definitionId = key.definitionId
    const membershipScoped = key.fieldScope === 'board_membership'
    const valueTable = membershipScoped ? 'board_membership_field_value' : 'entity_field_value'
    const ownerColumn = membershipScoped ? 'board_membership_id' : 'object_ref_id'
    const ownerId = membershipScoped ? membershipId : objectRefId
    statement = statement.leftJoin(`${valueTable} as ${alias}`, (join: Eb) =>
      join.on((eb: Eb) => {
        const predicates = [
          eb(ref(alias, ownerColumn), '=', ownerId),
          eb(ref(alias, 'tenant_id'), '=', tenantId),
          eb(ref(alias, 'field_definition_id'), '=', definitionId),
        ]
        if (membershipScoped) {
          predicates.push(eb(ref(alias, 'board_id'), '=', query.scope.board_id))
        }
        return eb.and(predicates)
      })
    )
  }

  const fingerprint = boardQueryFingerprint(
    tenantId,
    query,
    input.page?.cursorPageSize ?? limit,
    input.projectionFields,
    input.viewerClock,
    input.excludeNoAi
  )

  const group = input.group
  if (group !== undefined) {
    if (fromEligible !== null) {
      throw new Error('A group page reads from the base join, never from the metrics CTE.')
    }
    statement = statement.where((eb: Eb) =>
      groupScopePredicate(eb, group, {
        tenantId,
        boardId: query.scope.board_id,
        objectRefId,
        membershipId,
        nativeColumn: (column) => columnFor(relation, column),
      })
    )
  }

  if (options.digest === true) {
    const keyed = statement.select([
      objectRefId.as(TIEBREAK_OUTPUT_ALIAS),
      ...sortPlan.map((key) => columnFor(key.relation, key.column).as(key.outputAlias)),
    ])
    const alias = assertAllowedIdentifier(DIGEST_ALIAS)
    const tuple = sql.ref(alias)
    return {
      statement: (db as any).selectFrom(keyed.as(alias)).select([
        EB.cast(EB.fn.countAll(), 'text').as('__population'),
        sql<string>`md5(coalesce(string_agg(row_to_json(${tuple})::text, ',' order by ${ref(alias, TIEBREAK_OUTPUT_ALIAS)}), ''))`.as(
          DIGEST_ALIAS
        ),
      ]),
      limit,
      fingerprint,
      sortPlan,
      projectionPlan,
      joinsObjectRef,
      joinsBoardMembership: boardScoped,
    }
  }

  const pageState = input.page?.page_state ?? null
  if (pageState !== null) {
    assertValidatedPageState(pageState, fingerprint, sortPlan.length)
    const anchor = pageState.sort_values.map(decodeScalar)
    statement = statement.where((eb: Eb) =>
      keysetPredicate(eb, sortPlan, anchor, pageState.object_ref_id, objectRefId, columnFor)
    )
  }

  // Select list: the adapter's native columns under their contract keys, plus one alias per sort
  // key so the cursor is built from exactly the values the ORDER BY used, plus the tie-breaker.
  const selections: any[] = [objectRefId.as(TIEBREAK_OUTPUT_ALIAS), ref(relation, 'id').as('id')]
  if (query.projection === undefined) {
    if (input.customEntity !== undefined) {
      selections.push(objectRefId.as('object_ref_id'))
      if (boardScoped) selections.push(membershipId.as('board_membership_id'))
    }
    for (const field of adapter.native_fields) {
      selections.push(
        ref(relation, field.native_column).as(
          assertAllowedIdentifier(input.customEntity === undefined ? field.key : 'title')
        )
      )
    }
  } else {
    for (const field of projectionPlan) {
      // Stored values are selected by the outer statement when the page is late-materialized.
      if (lateMaterialized && field.definitionId !== null) continue
      selections.push(projectionSelection(field, tenantId, columnFor).as(field.outputAlias))
    }
    // The membership that made the row visible; the inline cell write is addressed by it. Carried
    // out of band (`row_membership_ids`), never into the projected row itself.
    if (boardScoped) {
      selections.push(membershipId.as(assertAllowedIdentifier(MEMBERSHIP_OUTPUT_ALIAS)))
      // Kanban move input, on request only: the same `bm` row's object version, as exact decimal
      // text (int8 never narrows through a JavaScript number). Absent flag, absent column.
      if (query.projection.include_membership === true) {
        selections.push(
          EB.cast(membershipVersion, 'text').as(
            assertAllowedIdentifier(MEMBERSHIP_VERSION_OUTPUT_ALIAS)
          )
        )
      }
    }
  }
  for (const key of sortPlan) {
    selections.push(columnFor(key.relation, key.column).as(key.outputAlias))
  }
  if (!lateMaterialized) {
    // Selected typed values are joined once each. Their unique constraints preserve one row per
    // object/membership, so projection cannot multiply the eligible result set.
    statement = joinProjectionValues(statement, projectionPlan, {
      tenantId,
      boardId: query.scope.board_id,
      objectRefId,
      membershipId,
    })
  }
  statement = statement.select(selections)

  for (const key of sortPlan) {
    statement = statement.orderBy(columnFor(key.relation, key.column), (builder: Eb) => {
      const directed = key.direction === 'asc' ? builder.asc() : builder.desc()
      return key.nulls === 'first' ? directed.nullsFirst() : directed.nullsLast()
    })
  }
  // The tie-breaker is not optional and not caller-supplied. Without it two rows with equal sort
  // values have no defined order, and a keyset cursor built on an undefined order can both skip and
  // repeat rows.
  statement = statement.orderBy(objectRefId, 'asc')

  // limit + 1: the extra row is the has-more probe and is sliced off before the page is returned —
  // the shape `knowledge-trace-query-cost.spec.ts` already uses to bound a read route's cost.
  statement = statement.limit(limit + 1)

  if (lateMaterialized) {
    statement = materializePage(fromEligible?.outer ?? db, statement, projectionPlan, sortPlan, {
      tenantId,
      boardId: query.scope.board_id,
      boardScoped,
      includeMembershipVersion: query.projection?.include_membership === true,
    })
  }

  return {
    statement,
    limit,
    fingerprint,
    sortPlan,
    projectionPlan,
    joinsObjectRef,
    joinsBoardMembership: boardScoped,
  }
}

// ---------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------

export interface BoardQueryPage {
  readonly rows: readonly Record<string, unknown>[]
  /** Present only for opt-in projected mode; legacy pages retain their exact prior envelope. */
  readonly projection_fields?: readonly BoardQueryProjectionFieldDisclosure[]
  /**
   * Projected, Board-scoped pages only: each row's Board membership id, index-aligned with `rows`,
   * from the row statement's own `bm` join. Never part of a row unless the service adds it.
   */
  readonly row_membership_ids?: readonly string[]
  /**
   * Board-scoped projected pages with `projection.include_membership` only: each row's
   * `board_membership.version` as decimal text, index-aligned with `rows`, from the same join.
   */
  readonly row_membership_versions?: readonly string[]
  readonly has_more: boolean
  readonly next_page_state: BoardQueryValidatedPageState | null
  readonly page_size: number
}

function projectedCellValue(
  fieldType: BoardEntityFieldType,
  value: unknown
): BoardFieldValueInput | null {
  if (value === null || value === undefined) return null
  switch (fieldType) {
    case 'text':
    case 'url':
    case 'email':
    case 'user':
      return { text: String(value) }
    case 'number': {
      const number = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(number)) {
        throw new Error('Board query projected a non-finite numeric field value.')
      }
      return { number }
    }
    case 'checkbox':
      return { boolean: Boolean(value) }
    case 'date':
      return { date: readBoardDateOnly(value instanceof Date ? value : String(value)) }
    case 'datetime':
      return { datetime: value instanceof Date ? value.toISOString() : String(value) }
    case 'select':
    case 'status':
      return { option_key: String(value) }
    case 'multi_select': {
      if (!Array.isArray(value)) {
        throw new Error('Board query projected a multi_select value that is not a key list.')
      }
      return { option_keys: value.map((key) => String(key)) }
    }
    default:
      throw new Error(`Board query projected unsupported field type ${JSON.stringify(fieldType)}.`)
  }
}

function projectedRow(
  row: Record<string, unknown>,
  projection: readonly BoardQueryProjectionPlanEntry[]
): Record<string, unknown> {
  const cells: Record<string, BoardFieldValueInput | null> = {}
  for (const field of projection) {
    cells[field.field.field_id] =
      field.source === 'computed'
        ? null
        : projectedCellValue(field.field_type, row[field.outputAlias])
  }
  return {
    object_ref_id: String(row[TIEBREAK_OUTPUT_ALIAS]),
    record_id: String(row.id),
    cells,
  }
}

/**
 * Run one compiled page.
 *
 * The `limit + 1` probe row is dropped here rather than in the statement, so `has_more` is a
 * measured fact about the database's answer and not an inference from a count.
 */
export async function executeBoardQuery(
  db: Executor,
  input: CompileBoardQueryInput
): Promise<BoardQueryPage> {
  const compiled = compileBoardQuery(db, input)
  const fetched = (await compiled.statement.execute()) as Record<string, unknown>[]
  return assembleBoardQueryPage(compiled, input, fetched)
}

/**
 * The cursor fence of a Board-scoped page: `<md5>:<count>` over the (object_ref_id, sort values)
 * tuples of every row the page sequence walks (the query's eligible set, narrowed to `input.group`
 * when set), in the caller's snapshot. A keyset page sequence stays exact while this value holds:
 * rows of other Boards, other lanes, or unsorted fields of these rows do not move it.
 */
export async function executeBoardQueryDigest(
  db: Executor,
  input: CompileBoardQueryInput
): Promise<string> {
  const compiled = compileBoardQuery(
    db,
    { ...input, page: { ...input.page, page_state: null } },
    { fromEligible: null, digest: true }
  )
  const row = (await compiled.statement.executeTakeFirst()) as
    | { __population?: unknown; __digest?: unknown }
    | undefined
  return `${String(row?.__digest ?? '')}:${String(row?.__population ?? '0')}`
}

/** The page of one executed row statement: probe row dropped, cursor state from the last row. */
function assembleBoardQueryPage(
  compiled: CompiledBoardQuery,
  input: CompileBoardQueryInput,
  fetched: readonly Record<string, unknown>[]
): BoardQueryPage {
  const hasMore = fetched.length > compiled.limit
  const rows = hasMore ? fetched.slice(0, compiled.limit) : fetched

  let nextPageState: BoardQueryValidatedPageState | null = null
  if (hasMore && rows.length > 0) {
    const last = rows[rows.length - 1] as Record<string, unknown>
    nextPageState = {
      version: 1,
      query_fingerprint: compiled.fingerprint,
      sort_values: compiled.sortPlan.map((key) => encodeScalar(last[key.outputAlias])),
      object_ref_id: String(last[TIEBREAK_OUTPUT_ALIAS]),
    }
  }

  const page = {
    rows:
      input.query.projection === undefined
        ? rows.map((row) => stripInternalAliases(row))
        : rows.map((row) => projectedRow(row, compiled.projectionPlan)),
    has_more: hasMore,
    next_page_state: nextPageState,
    page_size: compiled.limit,
  }
  if (input.query.projection === undefined) return page
  return {
    ...page,
    ...(compiled.joinsBoardMembership
      ? { row_membership_ids: rows.map((row) => String(row[MEMBERSHIP_OUTPUT_ALIAS] ?? '')) }
      : {}),
    ...(compiled.joinsBoardMembership && input.query.projection.include_membership === true
      ? {
          row_membership_versions: rows.map((row) =>
            String(row[MEMBERSHIP_VERSION_OUTPUT_ALIAS] ?? '')
          ),
        }
      : {}),
    projection_fields: compiled.projectionPlan.map((field) => ({
      field: field.field,
      field_key: field.field_key,
      field_type: field.field_type,
      name: field.name,
    })),
  }
}

/** The `__sort_*` and `__tiebreak_object_ref_id` aliases are compiler plumbing. */
function stripInternalAliases(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { id: row.id ?? row[TIEBREAK_OUTPUT_ALIAS] }
  for (const [key, value] of Object.entries(row)) {
    if (key === TIEBREAK_OUTPUT_ALIAS || key.startsWith(SORT_OUTPUT_ALIAS_PREFIX)) continue
    out[key] = value
  }
  return out
}

export const BOARD_QUERY_INTERNAL_ALIASES_V1 = Object.freeze({
  tiebreak: TIEBREAK_OUTPUT_ALIAS,
  sort_prefix: SORT_OUTPUT_ALIAS_PREFIX,
  sort_join_prefix: SORT_VALUE_ALIAS_PREFIX,
  exists_probe: EXISTS_PROBE_ALIAS,
  ref_alias: REF_ALIAS,
  membership_alias: MEMBERSHIP_ALIAS,
})

// ---------------------------------------------------------------------------------------------
// Full-set grouping and metrics — CB-METRICS
// ---------------------------------------------------------------------------------------------

/**
 * One tenant-resolved field a metric or the grouping names, loaded by BoardQueryService exactly
 * like a projection field (tenant, entity type, Board, live, readable), plus its `config_json` so
 * a number field's unit can be disclosed. Request metadata never enters here.
 */
export interface BoardQueryMetricField extends BoardQueryProjectionField {
  readonly config_json: Record<string, unknown> | null
}

export interface CompileBoardQueryMetricsInput {
  /** Server-derived. */
  readonly tenantId: string
  /** Server-derived actor identity for owner-visible relation targets. */
  readonly principalId?: string | null
  /** Server-resolved viewer's date and identity, anchored to the query's cursor window. */
  readonly viewerClock?: BoardQueryViewerClock
  readonly excludeNoAi?: boolean
  readonly query: BoardQuery
  readonly customEntity?: BoardQueryCustomEntity
  /** The same live custom fields the row query resolves filters against. */
  readonly customFields?: readonly BoardQueryCustomField[]
  /** Server-resolved definitions for `query.grouping.field` and every `query.metrics[].field`. */
  readonly metricFields: readonly BoardQueryMetricField[]
}

/** The row-set fields of a metrics section; `as_of` and `data_epoch` are the service's facts. */
export type BoardQueryMetricsComputed = Omit<BoardQueryMetricsSection, 'as_of' | 'data_epoch'>

const ELIGIBLE_CTE = 'eligible'
const VALUED_CTE = 'valued'
const GROUPED_CTE = 'grouped'
const GROUP_KEYS_ALIAS = 'group_keys'
const GROUP_OPTION_ALIAS = 'opt_g'
/** Marks the grand-total row of the grouped statement (`GROUPING()` = 1, or the explode total). */
const TOTAL_FLAG = '__total'

/** Count operations accept every single-valued comparable field, option-backed ones included. */
const METRIC_COUNT_FIELD_TYPES: ReadonlySet<string> = new Set<string>([
  ...BOARD_QUERY_FIELD_TYPES_V1,
  'select',
  'status',
])
const METRIC_SUM_FIELD_TYPES: ReadonlySet<string> = new Set<string>(['number'])
const METRIC_ORDERABLE_FIELD_TYPES: ReadonlySet<string> = new Set<string>([
  'number',
  'date',
  'datetime',
])
/**
 * V1 grouping is limited to types with a bounded key: option keys, booleans, numbers and dates.
 * Free text (text, rich_text, url, email) is refused: its values are unbounded, so a group key
 * could exceed the 200-character wire key and void the whole read. The only text exceptions are
 * the enum-bounded native columns in `BOARD_QUERY_GROUPABLE_NATIVE_TEXT_COLUMNS_V1`.
 */
const GROUPING_FIELD_TYPES: ReadonlySet<string> = new Set<string>([
  'select',
  'status',
  'multi_select',
  'checkbox',
  'number',
  'date',
  'datetime',
])

/**
 * Native text columns that may still be grouped by, keyed by adapter registry entry (entity type
 * plus native column) — never by field type, so free text stays refused. Each is a CHECK-bounded
 * enum in the schema (`task_status_canonical_check`, `task_priority_check`), so its values are short
 * known keys; the >200-character group-key guard still applies to them.
 */
export const BOARD_QUERY_GROUPABLE_NATIVE_TEXT_COLUMNS_V1: Readonly<
  Record<string, readonly string[]>
> = Object.freeze({
  task: Object.freeze(['status', 'priority']),
})

interface MetricSourcePlan {
  readonly field: BoardQueryMetricField
  readonly source: 'native' | 'object_value' | 'membership_value'
  /** Backing-table column (native) or typed value column; `null` for a multi-valued mapping. */
  readonly column: string | null
  readonly multiValued: boolean
  readonly taskGroupOptions?: true
}

interface MetricPlanEntry {
  readonly index: number
  readonly metric: BoardQueryMetric
  readonly source: MetricSourcePlan | null
  readonly descriptor: BoardQueryMetricDescriptor
  /** The field declares a unit this contract cannot read: numeric results are unavailable. */
  readonly unitInvalid: boolean
}

interface GroupingPlan {
  readonly grouping: BoardQueryGrouping
  readonly source: MetricSourcePlan
  readonly subgroupSource: MetricSourcePlan | null
  readonly explodes: boolean
  readonly subgroupExplodes: boolean
  readonly orderMetric: MetricPlanEntry | null
}

export interface CompiledBoardQueryMetrics {
  /** The whole-set aggregates; executed on its own only when the query has no grouping. */
  readonly globalStatement: any
  /**
   * `null` when the query has no grouping. Otherwise the one statement a grouped section runs: the
   * groups, plus the grand-total row (`__total`) the global section is read from.
   */
  readonly groupStatement: any
  readonly metrics: readonly MetricPlanEntry[]
  readonly grouping: GroupingPlan | null
  /**
   * The statement's CTE chain (`eligible`, `valued`, `grouped` when grouped) plus `__metrics`, the
   * rows `groupStatement` (or `globalStatement`) returns, as the WITH list of `creator`.
   */
  readonly withMetrics: (creator: any) => any
}

/** Task columns the shared `eligible` CTE carries for the page, under their own names. */
interface EligiblePageColumns {
  readonly nativeColumns: readonly string[]
  /**
   * The page's native sort keys before its first custom key. `eligible` is emitted in this order,
   * which PostgreSQL carries up to the page: it then joins the custom keys' values only for the
   * rows an incremental sort needs, as the separate row statement does, instead of for every row.
   */
  readonly sortPrefix: readonly BoardQuerySortKeyPlan[]
}

const METRICS_CTE = '__metrics'
const METRICS_ROW_ALIAS = '__metrics_row'
const METRICS_JSON_ALIAS = '__metrics_json'

function metricFieldError(purpose: 'metric' | 'grouping', message: string, subject: string) {
  return new BoardQueryCompileError(
    purpose === 'metric' ? 'metric_field_incompatible' : 'grouping_invalid',
    message,
    subject
  )
}

/** Resolve a runtime `{scope, field_id}` to where its value lives, or refuse. */
function resolveMetricSource(
  requested: BoardQueryRuntimeFieldRef,
  byId: ReadonlyMap<string, BoardQueryMetricField>,
  query: BoardQuery,
  adapter: BoardNativeEntityAdapter,
  customEntity: BoardQueryCustomEntity | undefined,
  purpose: 'metric' | 'grouping'
): MetricSourcePlan {
  const field = byId.get(requested.field_id)
  if (field === undefined || field.scope !== requested.scope) {
    // The same refusal a projection gives: an unavailable, foreign-tenant, archived or other-Board
    // field is indistinguishable from one that does not exist. It is never counted as empty.
    throw new BoardQueryCompileError(
      'unknown_field',
      'A requested metric or grouping field is unavailable in the authenticated entity schema.',
      requested.field_id
    )
  }
  if (field.scope === 'board_membership' && query.scope.board_id === null) {
    throw new BoardQueryCompileError(
      'field_scope_not_supported',
      'A Board-local metric or grouping field requires a Board-scoped query.',
      field.id
    )
  }
  if (field.is_system || (customEntity !== undefined && field.id === customEntity.titleFieldId)) {
    const descriptors = purpose === 'grouping'
      ? [...adapter.native_fields, ...(adapter.query_fields ?? []).filter((field) => field.task_group_options)]
      : adapter.native_fields
    const native = descriptors.find(
      (candidate) =>
        candidate.native_column ===
        (customEntity?.titleFieldId === field.id ? 'title' : field.native_column)
    )
    if (
      native === undefined ||
      field.scope !== 'object' ||
      native.key !== field.key ||
      native.field_type !== field.field_type
    ) {
      throw new BoardQueryCompileError(
        'field_type_mismatch',
        'The selected system field does not match the committed native adapter.',
        field.id
      )
    }
    return {
      field,
      source: 'native',
      column: assertAllowedIdentifier(native.native_column),
      multiValued: false,
      taskGroupOptions: native.task_group_options,
    }
  }

  const storage = boardFieldStorage(field.field_type)
  const source = field.scope === 'object' ? 'object_value' : 'membership_value'
  if (storage.kind === 'option_mapping') {
    return { field, source, column: null, multiValued: true }
  }
  if (
    (storage.kind !== 'typed_column' && storage.kind !== 'option_single') ||
    storage.columns.length !== 1
  ) {
    throw metricFieldError(
      purpose,
      `A ${field.field_type} field has no single stored value to ${purpose === 'metric' ? 'aggregate' : 'group by'}.`,
      field.id
    )
  }
  return {
    field,
    source,
    column: assertAllowedIdentifier(storage.columns[0] as string),
    multiValued: false,
  }
}

function metricValueKind(
  operation: BoardQueryMetricOperation,
  fieldType: BoardEntityFieldType | null
): BoardQueryMetricValueKind {
  if (operation.startsWith('count_')) return 'count'
  if (operation === 'sum' || operation === 'average') return 'decimal'
  if (fieldType === 'date') return 'date'
  if (fieldType === 'datetime') return 'datetime'
  return 'decimal'
}

function buildMetricPlan(
  query: BoardQuery,
  byId: ReadonlyMap<string, BoardQueryMetricField>,
  adapter: BoardNativeEntityAdapter,
  resolver: FieldResolver,
  customEntity?: BoardQueryCustomEntity
): readonly MetricPlanEntry[] {
  const metrics = query.metrics ?? []
  if (metrics.length > BOARD_QUERY_METRICS_MAX_V1) {
    throw new BoardQueryCompileError(
      'query_too_complex',
      `The query requests ${metrics.length} metrics, over the budget of ${BOARD_QUERY_METRICS_MAX_V1}.`,
      'metric_count'
    )
  }
  const seen = new Set<string>()
  return metrics.map((metric, index) => {
    if (seen.has(metric.key)) {
      throw new BoardQueryCompileError(
        'metric_field_incompatible',
        'Metric keys must be unique within one query.',
        metric.key
      )
    }
    seen.add(metric.key)
    if ((metric.operation === 'count_all') !== (metric.field === null)) {
      throw new BoardQueryCompileError(
        'metric_field_incompatible',
        'count_all takes no field; every other metric operation requires one.',
        metric.key
      )
    }
    // A metric filter obeys the query filter's resolution and depth rules; its leaves count against
    // the one per-request condition budget checked in compileBoardQueryMetrics.
    if (metric.filter !== null) {
      const conditions = collectConditions(metric.filter, [])
      for (const condition of conditions) {
        assertOperatorSupported(condition)
        resolver.resolve(condition.field_key, condition.field_type, true)
      }
      assertQueryComplexityWithinBudget(
        { ...query, filter: metric.filter, sort: [] },
        [],
        conditions.length
      )
    }

    const source =
      metric.field === null
        ? null
        : resolveMetricSource(metric.field, byId, query, adapter, customEntity, 'metric')
    const fieldType = source?.field.field_type ?? null
    if (source !== null) {
      const allowed =
        metric.operation === 'sum' || metric.operation === 'average'
          ? METRIC_SUM_FIELD_TYPES
          : metric.operation === 'min' || metric.operation === 'max'
            ? METRIC_ORDERABLE_FIELD_TYPES
            : METRIC_COUNT_FIELD_TYPES
      if (source.multiValued || !allowed.has(source.field.field_type)) {
        throw metricFieldError(
          'metric',
          `A ${metric.operation} metric cannot aggregate a ${source.field.field_type} field.`,
          metric.key
        )
      }
    }

    const valueKind = metricValueKind(metric.operation, fieldType)
    const numeric = valueKind === 'decimal' && source !== null
    const unit = numeric ? boardNumericUnitFromConfig(source.field.config_json) : null
    return {
      index,
      metric,
      source,
      unitInvalid: numeric && unit === null,
      descriptor: {
        key: metric.key,
        operation: metric.operation,
        field:
          source === null
            ? null
            : {
                field: { scope: source.field.scope, field_id: source.field.id },
                field_key: source.field.key,
                field_type: source.field.field_type,
                name: source.field.name,
              },
        filtered: metric.filter !== null,
        value_kind: valueKind,
        unit,
      },
    }
  })
}

function taskGroupOptions(
  source: MetricSourcePlan,
  tenantId: string,
  boardId: string | null
): RawBuilder<unknown> {
  const column = source.column
  if (column === 'status_group' || column === 'priority') {
    const keys = column === 'status_group' ? TASK_STATUS_GROUP_KEYS : ['urgent', 'high', 'medium', 'low']
    return sql`(
      select key, ordinality::int as sort_order, key as label
      from unnest(${keys}::text[]) with ordinality as options(key, ordinality)
    )`
  }

  let options: RawBuilder<unknown>
  switch (column) {
    case 'assignee_id':
      options = sql`
        select distinct on (key) key, null::int as sort_order, label
        from (
          select option_row.id::text as key, ${taskAssigneeName('profile')} as label, 0 as precedence
          from public.user_profiles as option_row
          where option_row.tenant_id = ${tenantId} and option_row.is_active
          union all
          select option_row.id::text as key, ${taskAssigneeName('agent')} as label, 1 as precedence
          from public.agent as option_row
          where option_row.tenant_id = ${tenantId} and option_row.status = 'active'
        ) as assignees
        order by key, precedence
      `
      break
    case 'area_id':
    case 'category_id': {
      const table = column === 'area_id' ? 'task_board_area' : 'task_board_category'
      options = sql`
        select option_row.id::text as key, option_row.sort_order, option_row.name as label
        from ${sql.table(`public.${table}`)} as option_row
        where option_row.tenant_id = ${tenantId}
          and (${boardId}::uuid is null or option_row.board_id = ${boardId}::uuid)
      `
      break
    }
    case 'milestone_id':
      options = sql`
        select option_row.id::text as key, option_row.sort_order, option_row.title as label
        from public.initiative_deliverable as option_row
        where option_row.tenant_id = ${tenantId} and exists (
          select 1 from public.task_board as board
          where board.tenant_id = option_row.tenant_id
            and board.initiative_id = option_row.initiative_id
            and (${boardId}::uuid is null or board.id = ${boardId}::uuid)
        )
      `
      break
    default:
      throw new Error('Missing native Task group options for a committed Board field.')
  }
  // Nullable Task fields also have an unassigned option, including when its count is zero.
  return sql`(
    select key, sort_order, label from (${options}) as configured_options
    union all select null::text, null::int, null::text
  )`
}

function hasTaskGrouping(plan: GroupingPlan | null): boolean {
  return plan?.source.taskGroupOptions === true || plan?.subgroupSource?.taskGroupOptions === true
}

function buildGroupingPlan(
  query: BoardQuery,
  byId: ReadonlyMap<string, BoardQueryMetricField>,
  adapter: BoardNativeEntityAdapter,
  metrics: readonly MetricPlanEntry[],
  customEntity?: BoardQueryCustomEntity
): GroupingPlan | null {
  const grouping = query.grouping
  if (grouping === undefined) return null
  const resolveGroupField = (
    fieldRef: BoardQueryRuntimeFieldRef,
    mode: BoardQueryGrouping['mode']
  ): MetricSourcePlan => {
    const source = resolveMetricSource(fieldRef, byId, query, adapter, customEntity, 'grouping')
    const boundedNativeText =
      source.source === 'native' &&
      BOARD_QUERY_GROUPABLE_NATIVE_TEXT_COLUMNS_V1[adapter.entity_type_key]?.includes(
        source.column as string
      ) === true
    if (!GROUPING_FIELD_TYPES.has(source.field.field_type) && !boundedNativeText) {
      throw metricFieldError(
        'grouping',
        `A ${source.field.field_type} field cannot be grouped by.`,
        source.field.id
      )
    }
    if (source.multiValued && mode !== 'explode') {
      throw metricFieldError(
        'grouping',
        'A multi-valued field groups only with the explicit mode "explode"; its groups are not additive.',
        source.field.id
      )
    }
    if (!source.multiValued && mode === 'explode') {
      throw metricFieldError(
        'grouping',
        'Mode "explode" applies only to a multi-valued field; a single-valued field groups with mode "single".',
        source.field.id
      )
    }
    return source
  }
  const source = resolveGroupField(grouping.field, grouping.mode)
  const subgroupSource =
    grouping.subgroup === undefined
      ? null
      : resolveGroupField(grouping.subgroup.field, grouping.subgroup.mode)
  if (
    grouping.group_order === 'option' &&
    !source.taskGroupOptions &&
    (source.source === 'native' || !['select', 'status'].includes(source.field.field_type))
  ) {
    throw metricFieldError(
      'grouping',
      'Option group order is available only for fields with canonical select/status options.',
      source.field.id
    )
  }
  if (subgroupSource !== null && (source.multiValued || subgroupSource.multiValued)) {
    throw metricFieldError(
      'grouping',
      'Nested grouping currently requires single-valued primary and subgroup fields.',
      subgroupSource.field.id
    )
  }
  if (
    grouping.show_empty_groups === true &&
    !source.taskGroupOptions &&
    !['select', 'status', 'checkbox'].includes(source.field.field_type)
  ) {
    throw metricFieldError(
      'grouping',
      'Empty groups are available only for finite option or checkbox fields.',
      source.field.id
    )
  }
  const orderMetric =
    grouping.group_order === 'metric'
      ? (metrics.find((entry) => entry.metric.key === grouping.group_metric_key) ?? null)
      : null
  if (grouping.group_order === 'metric' && orderMetric === null) {
    throw metricFieldError(
      'grouping',
      'Metric group order must name one of the requested metrics.',
      source.field.id
    )
  }
  return {
    grouping,
    source,
    subgroupSource,
    explodes: source.multiValued,
    subgroupExplodes: subgroupSource?.multiValued ?? false,
    orderMetric,
  }
}

/** One lane of a grouped query: its grouping source, resolved exactly as the metrics resolve it. */
export interface BoardQueryGroupScope {
  readonly source: MetricSourcePlan
  /** The lane's `__group_key` (`null` is the empty lane). */
  readonly key: string | null
}

/**
 * Resolve one lane of `input.query.grouping` for a group page. Refuses a query without grouping,
 * and any grouping the metrics themselves would refuse, with the same `grouping_invalid` errors.
 */
export function resolveBoardQueryGroupScope(
  input: CompileBoardQueryMetricsInput,
  key: string | null
): BoardQueryGroupScope {
  const { query } = input
  const adapter = boardQueryAdapter(query, input.customEntity)
  const resolver = new FieldResolver(adapter, input.customFields ?? [], query.scope.board_id)
  const byId = new Map(input.metricFields.map((field) => [field.id, field]))
  const metrics = buildMetricPlan(query, byId, adapter, resolver, input.customEntity)
  const grouping = buildGroupingPlan(query, byId, adapter, metrics, input.customEntity)
  if (grouping === null) {
    throw new BoardQueryCompileError(
      'grouping_invalid',
      'A group page requires the query to state its grouping.'
    )
  }
  return { source: grouping.source, key }
}

interface GroupScopeAnchor {
  readonly tenantId: string
  readonly boardId: string | null
  readonly objectRefId: RawBuilder<any>
  readonly membershipId: RawBuilder<any>
  readonly nativeColumn: (column: string) => RawBuilder<any>
}

/**
 * "This row's group key is `scope.key`", with the metrics' own key expressions (`buildValued` and
 * the explode branch of `buildGrouped`): a native column, an option key resolved through
 * `entity_field_option`, a canonical scalar key, or (explode) any mapped option key. The empty lane
 * is the complement: no value that produces a key.
 */
function groupScopePredicate(eb: Eb, scope: BoardQueryGroupScope, anchor: GroupScopeAnchor): any {
  const { source, key } = scope
  const fieldType = source.field.field_type
  const matches = (expression: any): any =>
    key === null ? eb(expression, 'is not', null) : eb(expression, '=', key)
  const keyed = (statement: any, expression: any): any => {
    const exists = eb.exists(statement.where(matches(expression)))
    return key === null ? eb.not(exists) : exists
  }
  const optionOf = (column: any): any =>
    eb
      .selectFrom(`entity_field_option as ${GROUP_OPTION_ALIAS}`)
      .select(sql.lit(1).as('__exists_probe'))
      .where(ref(GROUP_OPTION_ALIAS, 'id'), '=', column)
      .where(ref(GROUP_OPTION_ALIAS, 'tenant_id'), '=', anchor.tenantId)
      .where(ref(GROUP_OPTION_ALIAS, 'field_definition_id'), '=', source.field.id)

  if (source.source === 'native') {
    const column = anchor.nativeColumn(source.column as string)
    if (source.taskGroupOptions) {
      const value = EB.cast(column, 'text')
      return key === null ? eb(value, 'is', null) : eb(value, '=', key)
    }
    if (fieldType === 'select' || fieldType === 'status') {
      return keyed(optionOf(column), ref(GROUP_OPTION_ALIAS, 'key'))
    }
    const value = groupKeyExpression(fieldType, column)
    return key === null ? eb(value, 'is', null) : eb(value, '=', key)
  }

  const objectScoped = source.source === 'object_value'
  const valueTable = objectScoped ? 'entity_field_value' : 'board_membership_field_value'
  const ownerColumn = objectScoped ? 'object_ref_id' : 'board_membership_id'
  const owner = objectScoped ? anchor.objectRefId : anchor.membershipId
  const valueAlias = source.multiValued ? 'gv' : objectScoped ? 'efv_g' : 'bmfv_g'
  let values: any = eb
    .selectFrom(`${valueTable} as ${valueAlias}`)
    .select(sql.lit(1).as('__exists_probe'))
    .where(ref(valueAlias, ownerColumn), '=', owner)
    .where(ref(valueAlias, 'tenant_id'), '=', anchor.tenantId)
    .where(ref(valueAlias, 'field_definition_id'), '=', source.field.id)
  if (!objectScoped) values = values.where(ref(valueAlias, 'board_id'), '=', anchor.boardId)

  if (source.multiValued) {
    const mapTable = objectScoped ? 'entity_field_value_option' : 'board_membership_field_value_option'
    values = values
      .innerJoin(`${mapTable} as gm`, (join: Eb) =>
        join.on((on: Eb) =>
          on.and([
            on(ref('gm', 'value_id'), '=', ref('gv', 'id')),
            on(ref('gm', 'tenant_id'), '=', ref('gv', 'tenant_id')),
          ])
        )
      )
      .innerJoin('entity_field_option as go', (join: Eb) =>
        join.on((on: Eb) =>
          on.and([
            on(ref('go', 'id'), '=', ref('gm', 'option_id')),
            on(ref('go', 'tenant_id'), '=', ref('gm', 'tenant_id')),
            on(ref('go', 'field_definition_id'), '=', ref('gv', 'field_definition_id')),
          ])
        )
      )
    return keyed(values, ref('go', 'key'))
  }
  const column = ref(valueAlias, source.column as string)
  if (fieldType === 'select' || fieldType === 'status') {
    values = values.innerJoin(`entity_field_option as ${GROUP_OPTION_ALIAS}`, (join: Eb) =>
      join.on((on: Eb) =>
        on.and([
          on(ref(GROUP_OPTION_ALIAS, 'id'), '=', column),
          on(ref(GROUP_OPTION_ALIAS, 'tenant_id'), '=', anchor.tenantId),
          on(ref(GROUP_OPTION_ALIAS, 'field_definition_id'), '=', source.field.id),
        ])
      )
    )
    return keyed(values, ref(GROUP_OPTION_ALIAS, 'key'))
  }
  return keyed(values, groupKeyExpression(fieldType, column))
}

const TEXT_LIKE_FIELD_TYPES: ReadonlySet<string> = new Set(['text', 'url', 'email'])

/**
 * A free-standing expression builder for the metric pass. Every metric expression is built from
 * Kysely nodes (functions, casts, CASE, FILTER, OVER) rather than `sql` templates with
 * substitutions, so this file keeps its "no interpolated template" property; the only literals
 * are constant format strings passed through `sql.lit`.
 */
const EB: Eb = expressionBuilder<any, any>()
const DATE_FORMAT = 'YYYY-MM-DD'
const DATETIME_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'

/** `to_char(value, format)`, with instants rendered in UTC. */
function formattedTemporal(kind: 'date' | 'datetime', value: Expression<any>): any {
  return kind === 'date'
    ? EB.fn('to_char', [value, sql.lit(DATE_FORMAT)])
    : EB.fn('to_char', [EB.fn('timezone', [sql.lit('UTC'), value]), sql.lit(DATETIME_FORMAT)])
}

/** A value expression where SQL NULL is the only "no value" (text-like empty strings included). */
function normalisedValue(fieldType: BoardEntityFieldType, column: Expression<any>): any {
  return TEXT_LIKE_FIELD_TYPES.has(fieldType) ? EB.fn('nullif', [column, sql.lit('')]) : column
}

/** The canonical text key of a single-valued group, so equal values always share one bucket. */
function groupKeyExpression(fieldType: BoardEntityFieldType, column: Expression<any>): any {
  switch (fieldType) {
    case 'number':
      return EB.cast(EB.fn('trim_scale', [column]), 'text')
    case 'checkbox':
      return EB.case()
        .when(column, '=', sql.lit(true))
        .then(sql.lit('true'))
        .when(column, '=', sql.lit(false))
        .then(sql.lit('false'))
        .end()
    case 'date':
    case 'datetime':
      return formattedTemporal(fieldType, column)
    default:
      return normalisedValue(fieldType, column)
  }
}

/** Joins one stored value onto the `valued` CTE; the unique keys keep it one row per object. */
function joinStoredValue(
  statement: any,
  source: MetricSourcePlan,
  alias: string,
  tenantId: string,
  boardId: string | null
): any {
  const definitionId = source.field.id
  if (source.source === 'object_value') {
    return statement.leftJoin(`entity_field_value as ${alias}`, (join: Eb) =>
      join.on((eb: Eb) =>
        eb.and([
          eb(ref(alias, 'object_ref_id'), '=', ref(ELIGIBLE_CTE, '__object_ref_id')),
          eb(ref(alias, 'tenant_id'), '=', tenantId),
          eb(ref(alias, 'field_definition_id'), '=', definitionId),
        ])
      )
    )
  }
  return statement.leftJoin(`board_membership_field_value as ${alias}`, (join: Eb) =>
    join.on((eb: Eb) =>
      eb.and([
        eb(ref(alias, 'board_membership_id'), '=', ref(ELIGIBLE_CTE, '__membership_id')),
        eb(ref(alias, 'tenant_id'), '=', tenantId),
        eb(ref(alias, 'board_id'), '=', boardId),
        eb(ref(alias, 'field_definition_id'), '=', definitionId),
      ])
    )
  )
}

function metricAggregateSelections(metrics: readonly MetricPlanEntry[]): any[] {
  const selections: any[] = []
  for (const entry of metrics) {
    const i = entry.index
    const filterRef = entry.metric.filter === null ? null : ref(VALUED_CTE, `__mfilter_${i}`)
    const filtered = (aggregate: any): any =>
      filterRef === null ? aggregate : aggregate.filterWhere(filterRef)
    selections.push(EB.cast(filtered(EB.fn.countAll()), 'text').as(`__m${i}_population`))
    if (entry.metric.operation === 'count_all') continue

    const value = ref(VALUED_CTE, `__mvalue_${i}`)
    selections.push(EB.cast(filtered(EB.fn.count(value)), 'text').as(`__m${i}_values`))
    let aggregate: any = null
    switch (entry.metric.operation) {
      case 'count_distinct':
        aggregate = EB.cast(filtered(EB.fn.count(value).distinct()), 'text')
        break
      case 'sum':
      case 'average':
        // `average` is divided exactly in TypeScript from this sum and the value count, so the
        // result never depends on PostgreSQL's intermediate division scale.
        aggregate = EB.cast(filtered(EB.fn.sum(value)), 'text')
        break
      case 'min':
      case 'max': {
        const extreme = filtered(
          entry.metric.operation === 'min' ? EB.fn.min(value) : EB.fn.max(value)
        )
        const kind = entry.descriptor.value_kind
        aggregate =
          kind === 'date' || kind === 'datetime'
            ? formattedTemporal(kind, extreme)
            : EB.cast(extreme, 'text')
        break
      }
      default:
        break
    }
    if (aggregate !== null) selections.push(aggregate.as(`__m${i}_agg`))
  }
  return selections
}

/**
 * Compile the metric pass over the authorized eligible set.
 *
 * Shape:
 *
 *   WITH eligible AS (SELECT DISTINCT <object identity> … FROM <the row query's base>)
 *        valued   AS (SELECT <one value per metric/grouping field> FROM eligible LEFT JOIN …)
 *   SELECT <aggregates> FROM valued                                   -- no grouping
 *   … grouped AS (SELECT <key>, <aggregates> FROM valued              -- grouping, one statement:
 *                 GROUP BY ROLLUP(<key>))                             --   groups + total row
 *   … grouped AS (<per exploded key> UNION ALL <aggregates over valued>) -- explode: the same
 *
 * A grouped query runs only the grouped statement; its total row is the global section. Every
 * stored field is joined once in `valued`, however many metrics read it.
 *
 * `eligible` is the row query's own base — same tenant, object-reference, active-included Board
 * membership and filter predicates — without its keyset predicate, ORDER BY or LIMIT, so metrics
 * never depend on the loaded page or cursor. It is deduplicated on object identity before any
 * value join, and every value join is on a unique key, so a value is counted once per object.
 */
export function compileBoardQueryMetrics(
  db: Executor,
  input: CompileBoardQueryMetricsInput,
  pageColumns: EligiblePageColumns | null = null
): CompiledBoardQueryMetrics {
  const { tenantId, query } = input
  const adapter = boardQueryAdapter(query, input.customEntity)
  const resolver = new FieldResolver(adapter, input.customFields ?? [], query.scope.board_id)
  const filterConditions = collectConditions(query.filter, [])
  for (const condition of filterConditions) {
    resolver.resolve(condition.field_key, condition.field_type, true)
  }
  assertQueryComplexityWithinBudget({ ...query, sort: [] }, [], filterConditions.length)
  // One shared condition budget per request: every metric filter compiles to its own predicate
  // projected on every eligible row, so budgeting each filter separately would admit
  // 100 + 6 × 100 = 700 leaves. The query filter and all metric filters share maxFilterConditions.
  const totalConditions = (query.metrics ?? []).reduce(
    (total, metric) => total + collectConditions(metric.filter, []).length,
    filterConditions.length
  )
  if (totalConditions > BOARD_QUERY_COMPLEXITY_BUDGET_V1.maxFilterConditions) {
    throw new BoardQueryCompileError(
      'query_too_complex',
      `The query and metric filters have ${totalConditions} leaf conditions together, over the shared budget of ${BOARD_QUERY_COMPLEXITY_BUDGET_V1.maxFilterConditions}.`,
      'filter_condition_count'
    )
  }

  const byId = new Map(input.metricFields.map((field) => [field.id, field]))
  const metrics = buildMetricPlan(query, byId, adapter, resolver, input.customEntity)
  const grouping = buildGroupingPlan(query, byId, adapter, metrics, input.customEntity)
  const boardId = query.scope.board_id
  const boardScoped = boardId !== null
  const relation = assertAllowedRelation(adapter.backing_table)

  const metricFilters = metrics.flatMap((entry) =>
    entry.metric.filter === null ? [] : [entry.metric.filter]
  )
  const base = eligibleBaseStatement(
    db,
    tenantId,
    query,
    adapter,
    resolver,
    input.customEntity,
    { metricFilters },
    input.principalId,
    input.viewerClock,
    input.excludeNoAi
  )
  const nativeColumn = (column: string) => nativeQueryValue(relation, column, base.context)

  // ---- eligible: one row per authorized object identity.
  const eligibleSelections: any[] = [ref(REF_ALIAS, 'id').as('__object_ref_id')]
  if (boardScoped) eligibleSelections.push(ref(MEMBERSHIP_ALIAS, 'id').as('__membership_id'))
  for (const entry of metrics) {
    if (entry.source?.source === 'native') {
      eligibleSelections.push(
        nativeColumn(entry.source.column as string).as(`__mnative_${entry.index}`)
      )
    }
  }
  if (grouping?.source.source === 'native') {
    eligibleSelections.push(nativeColumn(grouping.source.column as string).as('__gnative'))
  }
  if (grouping?.subgroupSource?.source === 'native') {
    eligibleSelections.push(
      nativeColumn(grouping.subgroupSource.column as string).as('__sgnative')
    )
  }
  // Shared with the page (`compileBoardQueryWithMetrics`): the record id and the task columns the
  // page reads, under their own names, and the membership version the page may disclose. They are
  // native values of rows the base join already produced.
  if (pageColumns !== null) {
    eligibleSelections.push(ref(relation, 'id').as('id'))
    for (const column of pageColumns.nativeColumns) {
      eligibleSelections.push(nativeColumn(column).as(assertAllowedIdentifier(column)))
    }
    if (boardScoped) {
      eligibleSelections.push(ref(MEMBERSHIP_ALIAS, 'version').as('__membership_version'))
    }
  }
  let eligible: any = base.statement.select(eligibleSelections)
  for (const key of pageColumns?.sortPrefix ?? []) {
    eligible = eligible.orderBy(nativeColumn(key.column), (builder: Eb) => {
      const directed = key.direction === 'asc' ? builder.asc() : builder.desc()
      return key.nulls === 'first' ? directed.nullsFirst() : directed.nullsLast()
    })
  }
  for (const entry of metrics) {
    const filter = entry.metric.filter
    if (filter === null) continue
    eligible = eligible.select((eb: Eb) =>
      eb.parens(compileFilter(eb, filter, base.context)).as(`__mfilter_${entry.index}`)
    )
  }
  // No DISTINCT: every join of the base is unique on its key, so the base is already one row per
  // object identity. `task.id` is the primary key; `object_ref` is UNIQUE on (tenant_id,
  // object_type, object_id) and the join fixes all three; `board_membership` is UNIQUE on
  // (tenant_id, board_id, object_ref_id) and the join fixes all three; the filter-value pivot is
  // grouped by object reference, so it has one row per object. A DISTINCT here hashed the whole
  // eligible set a second time for nothing (about 12 of 100 ms, measured at 10k).

  // ---- valued: exactly one value per metric/grouping field per object.
  const buildValued = (creator: any): any => {
    let valued: any = creator.selectFrom(ELIGIBLE_CTE)
    // One join per stored field, shared by every metric (and the grouping) that reads it: three
    // metrics over `amount` read one `efv_m<n>` row, named after the first of them.
    const joinedAliases = new Map<string, string>()
    const joinOnce = (source: MetricSourcePlan, alias: string): string => {
      const key = `${source.source}:${source.field.id}`
      const existing = joinedAliases.get(key)
      if (existing !== undefined) return existing
      valued = joinStoredValue(valued, source, alias, tenantId, boardId)
      joinedAliases.set(key, alias)
      return alias
    }
    const selections: any[] = [ref(ELIGIBLE_CTE, '__object_ref_id').as('__object_ref_id')]
    if (boardScoped) selections.push(ref(ELIGIBLE_CTE, '__membership_id').as('__membership_id'))
    for (const entry of metrics) {
      const i = entry.index
      if (entry.metric.filter !== null) {
        selections.push(ref(ELIGIBLE_CTE, `__mfilter_${i}`).as(`__mfilter_${i}`))
      }
      const source = entry.source
      if (source === null) continue
      let column: RawBuilder<any>
      if (source.source === 'native') {
        column = ref(ELIGIBLE_CTE, `__mnative_${i}`)
      } else {
        const alias = joinOnce(
          source,
          `${source.source === 'object_value' ? 'efv_m' : 'bmfv_m'}${i}`
        )
        column = ref(alias, source.column as string)
      }
      selections.push(normalisedValue(source.field.field_type, column).as(`__mvalue_${i}`))
    }
    if (grouping !== null && !grouping.explodes) {
      const source = grouping.source
      let column: RawBuilder<any>
      if (source.source === 'native') {
        column = ref(ELIGIBLE_CTE, '__gnative')
      } else {
        const alias = joinOnce(source, source.source === 'object_value' ? 'efv_g' : 'bmfv_g')
        column = ref(alias, source.column as string)
      }
      const fieldType = source.field.field_type
      if (source.taskGroupOptions) {
        const key = EB.cast(column, 'text')
        const alias = 'task_group_options'
        if (grouping.grouping.group_order === 'option' || grouping.grouping.group_order === 'alphabetical') {
          valued = valued.leftJoin(taskGroupOptions(source, tenantId, boardId).as(alias), (join: Eb) =>
            join.on(key, '=', ref(alias, 'key'))
          )
          selections.push(ref(alias, 'sort_order').as('__group_option_order'))
          selections.push(EB.fn.coalesce(ref(alias, 'label'), key).as('__group_label'))
        } else {
          selections.push(EB.cast(sql.lit(null), 'integer').as('__group_option_order'))
          selections.push(EB.cast(sql.lit(null), 'text').as('__group_label'))
        }
        selections.push(key.as('__group_key'))
      } else if (fieldType === 'select' || fieldType === 'status') {
        const valueColumn = column
        valued = valued.leftJoin(`entity_field_option as ${GROUP_OPTION_ALIAS}`, (join: Eb) =>
          join.on((eb: Eb) =>
            eb.and([
              eb(ref(GROUP_OPTION_ALIAS, 'id'), '=', valueColumn),
              eb(ref(GROUP_OPTION_ALIAS, 'tenant_id'), '=', tenantId),
              eb(ref(GROUP_OPTION_ALIAS, 'field_definition_id'), '=', source.field.id),
            ])
          )
        )
        selections.push(ref(GROUP_OPTION_ALIAS, 'key').as('__group_key'))
        selections.push(ref(GROUP_OPTION_ALIAS, 'sort_order').as('__group_option_order'))
        selections.push(ref(GROUP_OPTION_ALIAS, 'label').as('__group_label'))
      } else {
        selections.push(groupKeyExpression(fieldType, column).as('__group_key'))
        selections.push(sql.lit(null).as('__group_option_order'))
        selections.push(EB.cast(sql.lit(null), 'text').as('__group_label'))
      }
    }
    if (grouping?.subgroupSource !== null && grouping?.subgroupSource !== undefined) {
      const source = grouping.subgroupSource
      let column: RawBuilder<any>
      if (source.source === 'native') {
        column = ref(ELIGIBLE_CTE, '__sgnative')
      } else {
        const alias = joinOnce(source, source.source === 'object_value' ? 'efv_sg' : 'bmfv_sg')
        column = ref(alias, source.column as string)
      }
      const fieldType = source.field.field_type
      if (source.taskGroupOptions) {
        selections.push(EB.cast(column, 'text').as('__subgroup_key'))
      } else if (fieldType === 'select' || fieldType === 'status') {
        const valueColumn = column
        valued = valued.leftJoin('entity_field_option as opt_sg', (join: Eb) =>
          join.on((eb: Eb) =>
            eb.and([
              eb(ref('opt_sg', 'id'), '=', valueColumn),
              eb(ref('opt_sg', 'tenant_id'), '=', tenantId),
              eb(ref('opt_sg', 'field_definition_id'), '=', source.field.id),
            ])
          )
        )
        selections.push(ref('opt_sg', 'key').as('__subgroup_key'))
      } else {
        selections.push(groupKeyExpression(fieldType, column).as('__subgroup_key'))
      }
    }
    return valued.select(selections)
  }

  const aggregates = metricAggregateSelections(metrics)
  const globalSelect = (creator: any): any =>
    creator
      .selectFrom(VALUED_CTE)
      .select([EB.cast(EB.fn.countAll(), 'text').as('__population'), ...aggregates])
  const globalStatement = globalSelect(
    (db as any).with(ELIGIBLE_CTE, () => eligible).with(VALUED_CTE, buildValued)
  )

  let groupStatement: any = null
  let groupSelect: ((creator: any) => any) | null = null
  let buildGroupedCte: ((creator: any) => any) | null = null
  if (grouping !== null) {
    const buildGrouped = (creator: any): any => {
      let grouped: any = creator.selectFrom(VALUED_CTE)
      let key: RawBuilder<any> = ref(VALUED_CTE, '__group_key')
      if (grouping.explodes) {
        // One row per (object, distinct option): an object appears at most once in each bucket and
        // an object without any option lands once in the empty bucket via the LEFT JOIN.
        //
        // Set-based: the distinct (owner, option key) pairs of the grouped field are computed once,
        // over the field's own value rows, and hash-joined to `valued` on the owner. A correlated
        // LATERAL here ran one index probe and one DISTINCT per eligible object. The rows are the
        // same: the pairs are distinct per owner, and an owner absent from them keeps one NULL row.
        const source = grouping.source
        const objectScoped = source.source === 'object_value'
        const valueTable = objectScoped ? 'entity_field_value' : 'board_membership_field_value'
        const mapTable = objectScoped
          ? 'entity_field_value_option'
          : 'board_membership_field_value_option'
        const ownerColumn = objectScoped ? 'object_ref_id' : 'board_membership_id'
        const ownerAlias = objectScoped ? '__object_ref_id' : '__membership_id'
        let options: any = creator
          .selectFrom(`${valueTable} as gv`)
          .innerJoin(`${mapTable} as gm`, (join: Eb) =>
            join.on((on: Eb) =>
              on.and([
                on(ref('gm', 'value_id'), '=', ref('gv', 'id')),
                on(ref('gm', 'tenant_id'), '=', ref('gv', 'tenant_id')),
              ])
            )
          )
          .innerJoin('entity_field_option as go', (join: Eb) =>
            join.on((on: Eb) =>
              on.and([
                on(ref('go', 'id'), '=', ref('gm', 'option_id')),
                on(ref('go', 'tenant_id'), '=', ref('gm', 'tenant_id')),
                // Defence in depth: the option must belong to the grouped field itself.
                on(ref('go', 'field_definition_id'), '=', ref('gv', 'field_definition_id')),
              ])
            )
          )
          .where(ref('gv', 'tenant_id'), '=', tenantId)
          .where(ref('gv', 'field_definition_id'), '=', source.field.id)
        if (!objectScoped) options = options.where(ref('gv', 'board_id'), '=', boardId)
        const keys = options
          .select([
            ref('gv', ownerColumn).as(ownerAlias),
            ref('go', 'key').as('__group_key'),
            ref('go', 'sort_order').as('__group_option_order'),
            ref('go', 'label').as('__group_label'),
            ref('gv', 'tenant_id').as('tenant_id'),
          ])
          .distinct()
        // Tenant-first on the join as well, like every stored-value join (defence in depth).
        grouped = grouped.leftJoin(keys.as(GROUP_KEYS_ALIAS), (join: Eb) =>
          join.on((on: Eb) =>
            on.and([
              on(ref(GROUP_KEYS_ALIAS, ownerAlias), '=', ref(VALUED_CTE, ownerAlias)),
              on(ref(GROUP_KEYS_ALIAS, 'tenant_id'), '=', tenantId),
            ])
          )
        )
        key = ref(GROUP_KEYS_ALIAS, '__group_key')
      }
      const groupSelections = [
        key.as('__group_key'),
        EB.cast(EB.fn.countAll(), 'text').as('__population'),
        EB.fn
          .min(
            grouping.explodes
              ? ref(GROUP_KEYS_ALIAS, '__group_option_order')
              : ref(VALUED_CTE, '__group_option_order')
          )
          .as('__group_option_order'),
        EB.fn
          .min(
            grouping.explodes
              ? ref(GROUP_KEYS_ALIAS, '__group_label')
              : ref(VALUED_CTE, '__group_label')
          )
          .as('__group_label'),
        ...aggregates,
      ]
      const subgroupKey =
        grouping.subgroupSource === null ? null : ref(VALUED_CTE, '__subgroup_key')
      if (subgroupKey !== null) groupSelections.push(subgroupKey.as('__subgroup_key'))
      const emptyGroupCandidates = (owner: any): any => {
        if (grouping.source.taskGroupOptions) {
          return owner.selectFrom(taskGroupOptions(grouping.source, tenantId, boardId).as('empty_option_rows'))
            .select([
              ref('empty_option_rows', 'key').as('__group_key'),
              ref('empty_option_rows', 'sort_order').as('__group_option_order'),
              ref('empty_option_rows', 'label').as('__group_label'),
            ])
        }
        if (grouping.source.field.field_type === 'checkbox') {
          return owner
            .selectNoFrom([
              sql.lit('false').as('__group_key'),
              EB.cast(sql.lit(null), 'integer').as('__group_option_order'),
              EB.cast(sql.lit(null), 'text').as('__group_label'),
            ])
            .unionAll(
              owner.selectNoFrom([
                sql.lit('true').as('__group_key'),
                EB.cast(sql.lit(null), 'integer').as('__group_option_order'),
                EB.cast(sql.lit(null), 'text').as('__group_label'),
              ])
            )
        }
        return owner
          .selectFrom('entity_field_option as empty_option_rows')
          .select([
            ref('empty_option_rows', 'key').as('__group_key'),
            ref('empty_option_rows', 'sort_order').as('__group_option_order'),
            ref('empty_option_rows', 'label').as('__group_label'),
          ])
          .where(ref('empty_option_rows', 'tenant_id'), '=', tenantId)
          .where(ref('empty_option_rows', 'field_definition_id'), '=', grouping.source.field.id)
          .where(ref('empty_option_rows', 'archived_at'), 'is', null)
      }
      const includeEmptyGroups = (realGroups: any, owner: any): any => {
        if (grouping.grouping.show_empty_groups !== true) return realGroups
        const zeroMetrics: any[] = []
        for (const entry of metrics) {
          const index = entry.index
          zeroMetrics.push(sql.lit('0').as(`__m${index}_population`))
          if (entry.metric.operation !== 'count_all') {
            zeroMetrics.push(sql.lit('0').as(`__m${index}_values`))
          }
          if (entry.metric.operation === 'count_distinct') {
            zeroMetrics.push(sql.lit('0').as(`__m${index}_agg`))
          } else if (['sum', 'average', 'min', 'max'].includes(entry.metric.operation)) {
            zeroMetrics.push(EB.cast(sql.lit(null), 'text').as(`__m${index}_agg`))
          }
        }
        const emptySelections = (
          key: RawBuilder<any>,
          optionOrder: RawBuilder<any>,
          label: RawBuilder<any>,
          childKey?: RawBuilder<any>
        ): any[] => [
          key.as('__group_key'),
          sql.lit('0').as('__population'),
          optionOrder.as('__group_option_order'),
          label.as('__group_label'),
          ...zeroMetrics,
          ...(subgroupKey === null ? [] : [(childKey ?? sql`null::text`).as('__subgroup_key')]),
          sql.lit(false).as(TOTAL_FLAG),
          ...(subgroupKey === null ? [] : [sql.lit(childKey === undefined).as('__is_parent')]),
        ]
        if (!hasTaskGrouping(grouping)) {
          const emptyRows = owner
            .selectFrom(emptyGroupCandidates(owner).as('empty_options'))
            .leftJoin(realGroups.as('existing_groups'), (join: Eb) =>
              join.on(ref('existing_groups', '__group_key'), '=', ref('empty_options', '__group_key'))
            )
            .where(ref('existing_groups', '__group_key'), 'is', null)
            .select(emptySelections(
              ref('empty_options', '__group_key'),
              ref('empty_options', '__group_option_order'),
              ref('empty_options', '__group_label')
            ))
          return realGroups.unionAll(emptyRows)
        }

        // Reuse the rollup for all missing-option checks. The NULL bucket is an ordinary group
        // key here, distinct from the grand total and, for nested queries, the parent row.
        const actual = 'actual_groups'
        const parentKeys = 'all_parent_keys'
        const options = 'empty_options'
        const candidates = owner.with(actual, () => realGroups)
          .with(options, emptyGroupCandidates)
        const candidateKey = ref(options, '__group_key')
        const actualRows = (query: any) => query.selectFrom(actual).where(TOTAL_FLAG, '=', false)
        const actualParents = (query: any) => subgroupKey === null
          ? actualRows(query)
          : actualRows(query).where('__is_parent', '=', true)
        const padded = candidates.with(parentKeys, (query: any) =>
          actualParents(query).selectAll(actual)
            .unionAll(query.selectFrom(options)
              .where((eb: Eb) => eb.not(eb.exists(
                actualParents(eb).select(sql.lit(1).as(EXISTS_PROBE_ALIAS))
                  .where(ref(actual, '__group_key'), 'is not distinct from', candidateKey)
              )))
              .select(emptySelections(
                candidateKey,
                ref(options, '__group_option_order'),
                ref(options, '__group_label')
              )))
        )
        const realChildrenAndTotal = owner.selectFrom(actual).selectAll(actual)
          .where((eb: Eb) => subgroupKey === null
            ? eb(TOTAL_FLAG, '=', true)
            : eb.or([eb(TOTAL_FLAG, '=', true), eb('__is_parent', '=', false)])
          )
        let completed = padded.selectFrom(parentKeys).selectAll(parentKeys).unionAll(realChildrenAndTotal)
        if (grouping.subgroupSource?.taskGroupOptions === true) {
          const childOptions = 'subgroup_options'
          const parentKey = ref(parentKeys, '__group_key')
          const childKey = ref(childOptions, 'key')
          const emptyChildren = owner.selectFrom(parentKeys)
            .crossJoin(taskGroupOptions(grouping.subgroupSource, tenantId, boardId).as(childOptions))
            .where((eb: Eb) => eb.not(eb.exists(
              actualRows(eb).select(sql.lit(1).as(EXISTS_PROBE_ALIAS))
                .where('__is_parent', '=', false)
                .where(ref(actual, '__group_key'), 'is not distinct from', parentKey)
                .where(ref(actual, '__subgroup_key'), 'is not distinct from', childKey)
            )))
            .select(emptySelections(
              parentKey,
              ref(parentKeys, '__group_option_order'),
              ref(parentKeys, '__group_label'),
              childKey
            ))
          completed = completed.unionAll(emptyChildren)
        }
        return completed
      }
      if (!grouping.explodes) {
        // Single-valued groups partition the eligible set, so one aggregation pass yields every
        // group and the grand total: ROLLUP(key) is GROUPING SETS ((key), ()). GROUPING() tells the
        // total row apart from a group whose key is NULL.
        if (subgroupKey !== null) {
          const isTotal = EB(EB.fn('grouping', [key]), '=', sql.lit(1))
          const realGroups = grouped
            .select([
              ...groupSelections,
              isTotal.as(TOTAL_FLAG),
              EB(EB.fn('grouping', [subgroupKey]), '=', sql.lit(1)).as('__is_parent'),
            ])
            .groupBy(EB.fn('rollup', [key, subgroupKey]))
          return includeEmptyGroups(realGroups, creator)
        }
        const realGroups = grouped
          .select([
            ...groupSelections,
            EB(EB.fn('grouping', [key]), '=', sql.lit(1)).as(TOTAL_FLAG),
          ])
          .groupBy(EB.fn('rollup', [key]))
        return includeEmptyGroups(realGroups, creator)
      }
      // Exploded groups overlap, so their sum is not the total: the grand total is the same
      // aggregates over `valued` itself, one row per object, in the same statement and snapshot.
      const realGroups = grouped
        .select([...groupSelections, sql.lit(false).as(TOTAL_FLAG)])
        .groupBy(key)
        .unionAll(
          creator
            .selectFrom(VALUED_CTE)
            .select([
              EB.cast(sql.lit(null), 'text').as('__group_key'),
              EB.cast(EB.fn.countAll(), 'text').as('__population'),
              EB.cast(sql.lit(null), 'integer').as('__group_option_order'),
              EB.cast(sql.lit(null), 'text').as('__group_label'),
              ...aggregates,
              sql.lit(true).as(TOTAL_FLAG),
            ])
        )
      return includeEmptyGroups(realGroups, creator)
    }

    const groupKey = ref(GROUPED_CTE, '__group_key')
    const hiddenKeys = grouping.grouping.hidden_group_keys
    const hiddenValues = [...new Set(hiddenKeys.filter((entry): entry is string => entry !== null))]
    const hiddenParts: any[] = []
    if (hiddenKeys.includes(null)) hiddenParts.push(EB(groupKey, 'is', null))
    if (hiddenValues.length > 0) {
      // Bound as one text[] parameter; a hidden key never becomes SQL text.
      hiddenParts.push(
        EB.fn.coalesce(
          EB(groupKey, '=', EB.fn.any(EB.cast(EB.val(hiddenValues), sql`text[]`))),
          sql.lit(false)
        )
      )
    }
    // The total row's key is NULL too, so with `null` among the hidden keys it carries
    // `__hidden = true`. That is harmless: it is excluded from both window counts below by
    // `__total`, and the executor separates it by `__total` before it reads `__hidden`.
    const hidden: any = hiddenParts.length === 0 ? sql.lit(false) : EB.parens(EB.or(hiddenParts))

    // The grand-total row rides along with the groups; it is neither counted nor hidden as one.
    const total = ref(GROUPED_CTE, TOTAL_FLAG)
    const isGroup = EB.not(total)
    const isParent =
      grouping.subgroupSource === null
        ? isGroup
        : EB.and([isGroup, EB(ref(GROUPED_CTE, '__is_parent'), '=', sql.lit(true))])
    const isChild =
      grouping.subgroupSource === null
        ? sql.lit(false)
        : EB.and([isGroup, EB(ref(GROUPED_CTE, '__is_parent'), '=', sql.lit(false))])
    const selectGroups = (creator: any): any => {
      let groups: any = creator
        .selectFrom(GROUPED_CTE)
        .selectAll(GROUPED_CTE)
        .select([
          hidden.as('__hidden'),
          EB.cast(EB.fn.countAll().filterWhere(isParent).over(), 'text').as('__group_total'),
          EB.cast(
            EB.fn
              .countAll()
              .filterWhere(EB.and([isParent, hidden]))
              .over(),
            'text'
          ).as('__hidden_total'),
          EB.cast(EB.fn.countAll().filterWhere(isChild).over(), 'text').as('__subgroup_total'),
        ])
        // The total row first, so the LIMIT below can never cut it off.
        .orderBy(total, 'desc')
      // Visible groups first. PostgreSQL refuses a constant ORDER BY key, so the hidden-first key is
      // added only when some group can actually be hidden.
      if (hiddenParts.length > 0) groups = groups.orderBy(hidden, 'asc')
      const groupOrder = grouping.grouping.group_order
      if (groupOrder === 'option') {
        groups = groups.orderBy(ref(GROUPED_CTE, '__group_option_order'), (builder: Eb) =>
          builder.asc().nullsLast()
        )
      } else if (groupOrder === 'count') {
        groups = groups.orderBy(EB.cast(ref(GROUPED_CTE, '__population'), 'numeric'), 'desc')
      } else if (groupOrder === 'metric' && grouping.orderMetric !== null) {
        const entry = grouping.orderMetric
        const index = entry.index
        let value: any
        if (entry.metric.operation === 'count_all') {
          value = ref(GROUPED_CTE, `__m${index}_population`)
        } else if (entry.metric.operation === 'count_values') {
          value = ref(GROUPED_CTE, `__m${index}_values`)
        } else if (entry.metric.operation === 'count_empty') {
          value = EB(
            EB.cast(ref(GROUPED_CTE, `__m${index}_population`), 'numeric'),
            '-',
            EB.cast(ref(GROUPED_CTE, `__m${index}_values`), 'numeric')
          )
        } else {
          value = ref(GROUPED_CTE, `__m${index}_agg`)
        }
        const comparable =
          entry.descriptor.value_kind === 'decimal' || entry.metric.operation.startsWith('count_')
            ? EB.cast(value, 'numeric')
            : value
        groups = groups.orderBy(comparable, (builder: Eb) => builder.desc().nullsLast())
      } else if (groupOrder === 'alphabetical') {
        groups = groups.orderBy(ref(GROUPED_CTE, '__group_label'), (builder: Eb) =>
          builder.asc().nullsLast()
        )
      }
      groups = groups.orderBy(groupKey, (builder: Eb) => builder.asc().nullsLast())
      if (grouping.subgroupSource !== null) {
        groups = groups
          .orderBy(ref(GROUPED_CTE, '__is_parent'), 'desc')
          .orderBy(ref(GROUPED_CTE, '__subgroup_key'), (builder: Eb) => builder.asc().nullsLast())
      }
      if (hasTaskGrouping(grouping)) return groups
      // Flat metrics keep their original 500-group probe; nested metrics carry a separately
      // counted, bounded set of parent and child rows so the assembler can refuse overflow.
      return groups.limit(
        grouping.subgroupSource === null
          ? BOARD_QUERY_METRIC_GROUP_LIMIT_V1 + 2
          : BOARD_QUERY_METRIC_GROUP_LIMIT_V1 * 2 + 5
      )
    }
    groupSelect = selectGroups
    buildGroupedCte = buildGrouped
    groupStatement = selectGroups(
      (db as any)
        .with(ELIGIBLE_CTE, () => eligible)
        .with(VALUED_CTE, buildValued)
        .with(GROUPED_CTE, buildGrouped)
    )
  }

  // The same CTE chain and final SELECT as a WITH list on `creator`, ending in `__metrics`: the rows
  // `globalStatement` or `groupStatement` would return, in their order.
  const withMetrics = (creator: any): any => {
    let chain: any = creator.with(ELIGIBLE_CTE, () => eligible).with(VALUED_CTE, buildValued)
    if (groupSelect !== null && buildGroupedCte !== null) {
      const selectGroups = groupSelect
      chain = chain.with(GROUPED_CTE, buildGroupedCte)
      return chain.with(METRICS_CTE, (inner: any) => selectGroups(inner))
    }
    return chain.with(METRICS_CTE, (inner: any) => globalSelect(inner))
  }

  return { globalStatement, groupStatement, metrics, grouping, withMetrics }
}

/**
 * `sum / count`, exactly, rounded half away from zero to `scale` places. `sum` is PostgreSQL's
 * exact `numeric` text; nothing here passes through a JS number.
 */
export function boardQueryExactAverage(sum: string, count: string, scale: number): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(sum)
  if (match === null || !/^[1-9]\d*$/.test(count)) {
    throw new Error('Board query metrics received a non-decimal aggregate.')
  }
  const fraction = match[3] ?? ''
  const magnitude = BigInt(`${match[2]}${fraction}`)
  const numerator = magnitude * 10n ** BigInt(scale)
  const denominator = BigInt(count) * 10n ** BigInt(fraction.length)
  const quotient = numerator / denominator
  const rounded = quotient + (2n * (numerator % denominator) >= denominator ? 1n : 0n)
  const negative = match[1] === '-' && rounded !== 0n
  const digits = rounded.toString().padStart(scale + 1, '0')
  const text = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`
  return negative ? `-${text}` : text
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

/** A bigint count as the database returned it; anything else is a malformed aggregate. */
function countText(value: unknown): string {
  const text = value === null || value === undefined ? '0' : String(value)
  if (!/^(0|[1-9]\d*)$/.test(text)) {
    throw new Error('Board query metrics received a malformed count.')
  }
  return text
}

function metricResult(
  entry: MetricPlanEntry,
  row: Record<string, unknown>
): BoardQueryMetricResult {
  const key = entry.metric.key
  if (entry.unitInvalid) {
    return { key, state: 'unavailable', value: null, unavailable_reason: 'numeric_unit_invalid' }
  }
  const i = entry.index
  const population = countText(row[`__m${i}_population`])
  if (entry.metric.operation === 'count_all') {
    const empty = population === '0'
    return {
      key,
      state: 'complete',
      value: population,
      empty,
      empty_reason: empty ? 'no_objects' : null,
      population_count: population,
      // Reference-oracle semantics: count_all reads no field, so no field values are counted.
      value_count: '0',
      missing_count: '0',
    }
  }
  const values = countText(row[`__m${i}_values`])
  const missing = (BigInt(population) - BigInt(values)).toString()
  const aggregate = textOrNull(row[`__m${i}_agg`])
  const empty = values === '0'
  let value: string | null
  switch (entry.metric.operation) {
    case 'count_values':
      value = values
      break
    case 'count_empty':
      value = missing
      break
    case 'count_distinct':
      value = countText(aggregate)
      break
    case 'average':
      value =
        empty || aggregate === null
          ? null
          : boardQueryExactAverage(aggregate, values, BOARD_QUERY_METRIC_AVERAGE_SCALE_V1)
      break
    default:
      // sum/min/max: an empty population is null with a reason — never a fabricated zero.
      value = empty ? null : aggregate
      if (value !== null && entry.descriptor.value_kind === 'decimal') {
        if (!/^-?(0|[1-9]\d*)(\.\d+)?$/.test(value)) {
          throw new Error('Board query metrics received a malformed decimal aggregate.')
        }
      }
  }
  return {
    key,
    state: 'complete',
    value,
    empty,
    empty_reason: population === '0' ? 'no_objects' : empty ? 'no_values' : null,
    population_count: population,
    value_count: values,
    missing_count: missing,
  }
}

function sectionState(
  results: readonly BoardQueryMetricResult[]
): BoardQueryMetricsComputed['state'] {
  return results.some((result) => result.state === 'unavailable') ? 'partial' : 'complete'
}

function groupingDisclosure(plan: GroupingPlan | null): BoardQueryMetricsComputed['grouping'] {
  if (plan === null) return null
  return {
    field: { scope: plan.source.field.scope, field_id: plan.source.field.id },
    field_key: plan.source.field.key,
    field_type: plan.source.field.field_type,
    name: plan.source.field.name,
    mode: plan.grouping.mode,
    ...(plan.subgroupSource === null
      ? {}
      : {
          subgroup: {
            field: {
              scope: plan.subgroupSource.field.scope,
              field_id: plan.subgroupSource.field.id,
            },
            field_key: plan.subgroupSource.field.key,
            field_type: plan.subgroupSource.field.field_type,
            name: plan.subgroupSource.field.name,
            mode: plan.grouping.subgroup!.mode,
          },
        }),
    ...(plan.grouping.group_order === undefined ? {} : { group_order: plan.grouping.group_order }),
    ...(plan.grouping.group_metric_key === undefined
      ? {}
      : { group_metric_key: plan.grouping.group_metric_key }),
    ...(plan.grouping.show_empty_groups === undefined
      ? {}
      : { show_empty_groups: plan.grouping.show_empty_groups }),
  }
}

function unavailableMetricsSection(compiled: CompiledBoardQueryMetrics): BoardQueryMetricsComputed {
  return {
    state: 'unavailable',
    descriptors: compiled.metrics.map((entry) => entry.descriptor),
    grouping: groupingDisclosure(compiled.grouping),
    groups_are_additive: compiled.grouping === null || !compiled.grouping.explodes,
    global: {
      population_count: null,
      results: compiled.metrics.map((entry) => ({
        key: entry.metric.key,
        state: 'unavailable' as const,
        value: null,
        unavailable_reason: 'metric_query_failed' as const,
      })),
    },
    groups: [],
    group_total: null,
    hidden_group_count: null,
    groups_has_more: false,
  }
}

/**
 * Statement timeout of the metric pass. The row query sets none of its own, so this is the named
 * bound: a slower aggregate yields an `unavailable` section (`metric_query_failed`) and the rows
 * read in the same transaction are still returned.
 */
export const BOARD_QUERY_METRICS_STATEMENT_TIMEOUT_MS = 5_000

export interface ExecuteBoardQueryMetricsOptions {
  /**
   * Run the aggregate statements inside a SAVEPOINT of the caller's transaction and turn a failure
   * (timeout, cancellation) into an explicit `unavailable` section, so the rows read in the same
   * transaction stay usable. Requires `db` to be a transaction; without it a failure is thrown.
   */
  readonly isolateFailure?: boolean
  readonly onFailure?: (error: unknown) => void
}

/**
 * Open the metric pass's savepoint and bound it by the metrics statement timeout, in one round trip.
 * `set_config(…, true)` is SET LOCAL: rolling back to the savepoint restores the transaction's
 * previous timeout on both the success and the failure path. Both commands are fixed text with no
 * parameters, so the driver sends them as one simple query.
 */
async function openMetricsSavepoint(db: Executor): Promise<void> {
  // The literal is BOARD_QUERY_METRICS_STATEMENT_TIMEOUT_MS; the unit suite pins the two together.
  await sql`savepoint board_query_metrics; select set_config('statement_timeout', '5000ms', true)`.execute(
    db
  )
}

/** Roll back to and release the metric pass's savepoint, in one round trip. It only read. */
async function closeMetricsSavepoint(db: Executor): Promise<void> {
  await sql`rollback to savepoint board_query_metrics; release savepoint board_query_metrics`.execute(
    db
  )
}

/** A metrics section from the rows of its statement: the total row(s) and the group rows. */
function metricsFromRows(
  compiled: CompiledBoardQueryMetrics,
  rows: readonly Record<string, unknown>[]
): BoardQueryMetricsComputed {
  if (compiled.groupStatement === null) return assembleMetricsSection(compiled, rows, [])
  return assembleMetricsSection(
    compiled,
    rows.filter((row) => row[TOTAL_FLAG] === true),
    rows.filter((row) => row[TOTAL_FLAG] !== true)
  )
}

/** Compile, then run the global and per-group statements of one metrics section. */
export async function executeBoardQueryMetrics(
  db: Executor,
  input: CompileBoardQueryMetricsInput,
  options: ExecuteBoardQueryMetricsOptions = {}
): Promise<BoardQueryMetricsComputed> {
  // Compile errors are request errors and are never converted into an unavailable section.
  const compiled = compileBoardQueryMetrics(db, input)
  const isolate = options.isolateFailure === true
  let savepointOpen = false
  let section: BoardQueryMetricsComputed | null = null
  let failure: unknown = null
  try {
    if (isolate) {
      await openMetricsSavepoint(db)
      savepointOpen = true
    }
    // One statement: the eligible set and its value joins are built once for groups and total.
    const statement = compiled.groupStatement ?? compiled.globalStatement
    const rows = (await statement.execute()) as Record<string, unknown>[]
    // Mapping is inside the isolation too: a malformed aggregate is an unavailable section, never
    // a 500 that discards the rows.
    section = metricsFromRows(compiled, rows)
  } catch (error) {
    // Without an open savepoint there is nothing safe to roll back to; the error propagates.
    if (!savepointOpen) throw error
    failure = error
  }
  if (savepointOpen) await closeMetricsSavepoint(db)
  if (section === null) {
    if (failure instanceof BoardQueryCompileError) throw failure
    options.onFailure?.(failure)
    return unavailableMetricsSection(compiled)
  }
  return section
}

/**
 * The task columns a projected page reads: its native cells and its native sort keys. The shared
 * `eligible` CTE carries exactly these, so a wide column the page does not show (a description) is
 * never copied into it.
 */
function pageNativeColumns(input: CompileBoardQueryInput): EligiblePageColumns {
  const adapter = boardQueryAdapter(input.query, input.customEntity)
  const resolver = new FieldResolver(adapter, input.customFields ?? [], input.query.scope.board_id)
  const columns = new Set<string>()
  for (const field of buildProjectionPlan(
    input.query,
    input.projectionFields ?? [],
    adapter,
    input.customEntity
  )) {
    if (field.definitionId === null) columns.add(field.column)
  }
  const sortPlan = buildSortPlan(resolver, input.query.sort)
  for (const key of sortPlan) {
    if (key.definitionId === null) columns.add(key.column)
  }
  columns.delete('id')
  const firstCustom = sortPlan.findIndex((key) => key.definitionId !== null)
  return {
    nativeColumns: [...columns],
    sortPrefix: firstCustom === -1 ? [] : sortPlan.slice(0, firstCustom),
  }
}

/**
 * Whether a projected page with metrics should share one statement with them. Only when the page
 * itself has to read the whole eligible set: a sort orders all of it before the LIMIT, and a filter
 * is evaluated on it. An unsorted, unfiltered page walks `object_ref.id` and stops after `limit + 1`
 * rows, so the separate row statement never pays for the base join and sharing it saves nothing;
 * measured at 10k (S07/S08/S09, interleaved), the shared CTE then cost 10–20 ms serially.
 */
export function boardQueryPageSharesEligibleSet(query: BoardQuery): boolean {
  return (
    query.projection !== undefined &&
    (query.grouping !== undefined || query.metrics !== undefined) &&
    (query.sort.length > 0 || query.filter != null)
  )
}

export interface CompiledBoardQueryWithMetrics {
  /** The page, read from the metrics' `eligible` CTE, plus the metric rows as one JSON text column. */
  readonly statement: any
  readonly page: CompiledBoardQuery
  readonly metrics: CompiledBoardQueryMetrics
}

/**
 * The projected page and its metrics section as ONE statement over one eligible set.
 *
 *   WITH eligible AS (<the metrics' eligible set, plus the page's task columns and membership>)
 *        valued, grouped                 -- exactly the metrics statement's CTEs
 *        __metrics AS (<the metrics statement's final SELECT, its ORDER BY and LIMIT>)
 *   SELECT <the late-materialized page over eligible>,
 *          (SELECT json_agg(<__metrics rows, in their order>)::text FROM __metrics) AS __metrics_json
 *
 * `eligible` is referenced by both the page and `valued`, so PostgreSQL materializes it once; the
 * base join (task, object reference, included membership, soft delete, filter) runs once per request
 * where the separate row and metrics statements each ran it. The page's rows, order and cursor are
 * those of the separate row statement: `eligible` is the same base with the same predicates (the
 * filter through the metrics' value pivot, whose equivalence to the row statement's EXISTS is
 * documented on `joinFilterValues`), one row per object; the page adds the same sort joins, keyset,
 * ORDER BY and LIMIT. Every metric column is text or boolean, so its JSON text decodes to the values
 * the metrics statement returns.
 */
export function compileBoardQueryWithMetrics(
  db: Executor,
  pageInput: CompileBoardQueryInput,
  metricsInput: CompileBoardQueryMetricsInput
): CompiledBoardQueryWithMetrics {
  const metrics = compileBoardQueryMetrics(db, metricsInput, pageNativeColumns(pageInput))
  const outer = metrics.withMetrics(db as any)
  const page = compileBoardQuery(db, pageInput, { fromEligible: { outer } })
  // The metric rows in the order the metrics statement returns them. The group CTE's LIMIT has
  // already applied the same deterministic order; this outer order preserves it in the JSON array.
  const row = assertAllowedIdentifier(METRICS_ROW_ALIAS)
  let metricRows: any = (db as any)
    .selectFrom(`${assertAllowedIdentifier(METRICS_CTE)} as ${row}`)
    .selectAll(row)
  if (metrics.grouping !== null) {
    metricRows = metricRows
      .orderBy(ref(row, TOTAL_FLAG), 'desc')
      .orderBy(ref(row, '__hidden'), 'asc')
    const order = metrics.grouping.grouping.group_order
    if (order === 'option') {
      metricRows = metricRows.orderBy(ref(row, '__group_option_order'), (builder: Eb) =>
        builder.asc().nullsLast()
      )
    } else if (order === 'count') {
      metricRows = metricRows.orderBy(EB.cast(ref(row, '__population'), 'numeric'), 'desc')
    } else if (order === 'metric' && metrics.grouping.orderMetric !== null) {
      const entry = metrics.grouping.orderMetric
      const index = entry.index
      let value: any
      if (entry.metric.operation === 'count_all') value = ref(row, `__m${index}_population`)
      else if (entry.metric.operation === 'count_values') value = ref(row, `__m${index}_values`)
      else if (entry.metric.operation === 'count_empty') {
        value = EB(
          EB.cast(ref(row, `__m${index}_population`), 'numeric'),
          '-',
          EB.cast(ref(row, `__m${index}_values`), 'numeric')
        )
      } else value = ref(row, `__m${index}_agg`)
      const comparable =
        entry.descriptor.value_kind === 'decimal' || entry.metric.operation.startsWith('count_')
          ? EB.cast(value, 'numeric')
          : value
      metricRows = metricRows.orderBy(comparable, (builder: Eb) => builder.desc().nullsLast())
    } else if (order === 'alphabetical') {
      metricRows = metricRows.orderBy(ref(row, '__group_label'), (builder: Eb) =>
        builder.asc().nullsLast()
      )
    }
    metricRows = metricRows.orderBy(ref(row, '__group_key'), (builder: Eb) =>
      builder.asc().nullsLast()
    )
    if (metrics.grouping.subgroupSource !== null) {
      metricRows = metricRows
        .orderBy(ref(row, '__is_parent'), 'desc')
        .orderBy(ref(row, '__subgroup_key'), (builder: Eb) => builder.asc().nullsLast())
    }
  }
  // As text: the driver hands it over unparsed for every page row, and only the first is parsed.
  const statement = page.statement.select(
    EB.cast(jsonArrayFrom(metricRows), 'text').as(assertAllowedIdentifier(METRICS_JSON_ALIAS))
  )
  return { statement, page, metrics }
}

export interface BoardQueryPageWithMetrics {
  readonly page: BoardQueryPage
  readonly metrics: BoardQueryMetricsComputed
}

/**
 * Run a projected page and its metrics section in one statement (see
 * `compileBoardQueryWithMetrics`), inside the metrics' savepoint and statement timeout.
 *
 * The page never depends on the metrics succeeding. If the combined statement fails, the savepoint
 * is rolled back and the page is read on its own by the separate row statement, without the metrics
 * timeout, exactly as before. What happens to the metrics depends on why it failed:
 * - The metrics running out of time or waiting on a lock (`isTransientMetricsFailure`): `onFailure`
 *   is told and the section is `unavailable`; a second attempt would hit the same limit.
 * - Anything else is the combined statement itself failing, which the separate statements need not
 *   share. `onCombinedFailure` is told, so a defect in this path is visible rather than a routine
 *   degraded-metrics warning, and the metrics are read by their own statement in their own
 *   savepoint, exactly as the separate path does. The page is then read unisolated, so a defect the
 *   row statement shares still fails the request.
 * An empty page carries no metrics row to ride on, so the metrics statement then runs on its own,
 * inside the same savepoint.
 */
export async function executeBoardQueryWithMetrics(
  transaction: Transaction<Database>,
  pageInput: CompileBoardQueryInput,
  metricsInput: CompileBoardQueryMetricsInput,
  options: Pick<ExecuteBoardQueryMetricsOptions, 'onFailure'> & {
    readonly onCombinedFailure?: (error: unknown) => void
  } = {}
): Promise<BoardQueryPageWithMetrics> {
  const compiled = compileBoardQueryWithMetrics(transaction, pageInput, metricsInput)
  let result: BoardQueryPageWithMetrics | null = null
  let failure: unknown = null
  await openMetricsSavepoint(transaction)
  try {
    const fetched = (await compiled.statement.execute()) as Record<string, unknown>[]
    let metricRows: Record<string, unknown>[]
    if (fetched.length > 0) {
      const text = fetched[0]![METRICS_JSON_ALIAS]
      if (typeof text !== 'string') {
        throw new Error('Board query metrics returned no metric rows.')
      }
      metricRows = JSON.parse(text) as Record<string, unknown>[]
      if (!Array.isArray(metricRows)) {
        throw new Error('Board query metrics returned malformed metric rows.')
      }
    } else {
      const statement = compiled.metrics.groupStatement ?? compiled.metrics.globalStatement
      metricRows = (await statement.execute()) as Record<string, unknown>[]
    }
    // The page rows without the metric column, so the page is assembled from exactly the columns
    // the separate row statement returns.
    const rows = fetched.map((row) => {
      const page = { ...row }
      delete page[METRICS_JSON_ALIAS]
      return page
    })
    result = {
      page: assembleBoardQueryPage(compiled.page, pageInput, rows),
      metrics: metricsFromRows(compiled.metrics, metricRows),
    }
  } catch (error) {
    failure = error
  }
  await closeMetricsSavepoint(transaction)
  if (result !== null) return result
  if (failure instanceof BoardQueryCompileError) throw failure
  if (isTransientMetricsFailure(failure)) {
    options.onFailure?.(failure)
    return {
      page: await executeBoardQuery(transaction, pageInput),
      metrics: unavailableMetricsSection(compiled.metrics),
    }
  }
  options.onCombinedFailure?.(failure)
  const page = await executeBoardQuery(transaction, pageInput)
  const metrics = await executeBoardQueryMetrics(transaction, metricsInput, {
    isolateFailure: true,
    onFailure: options.onFailure,
  })
  return { page, metrics }
}

/** SQLSTATEs the metrics hit by running out of time: their statement timeout or cancel, a lock wait. */
const TRANSIENT_METRICS_SQLSTATES: ReadonlySet<string> = new Set(['57014', '55P03'])

function isTransientMetricsFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && TRANSIENT_METRICS_SQLSTATES.has(code)
}

/** A wire-safe group key: the contract caps keys at 200 characters. */
function groupKey(value: unknown): string | null {
  const key = textOrNull(value)
  if (key !== null && (key.length === 0 || key.length > 200)) {
    throw new Error('Board query metrics produced a group key outside the wire contract.')
  }
  return key
}

function assembleMetricsSection(
  compiled: CompiledBoardQueryMetrics,
  globalRows: readonly Record<string, unknown>[],
  groupRows: readonly Record<string, unknown>[]
): BoardQueryMetricsComputed {
  const globalRow = globalRows[0] ?? {}
  const globalResults = compiled.metrics.map((entry) => metricResult(entry, globalRow))
  const nested =
    compiled.grouping?.subgroupSource !== null && compiled.grouping?.subgroupSource !== undefined
  const totalRow = groupRows.find((row) => row[TOTAL_FLAG] === true) ?? groupRows[0]
  const parents = nested
    ? groupRows.filter((row) => row[TOTAL_FLAG] !== true && row.__is_parent === true)
    : groupRows.filter((row) => row[TOTAL_FLAG] !== true)
  const children = nested
    ? groupRows.filter((row) => row[TOTAL_FLAG] !== true && row.__is_parent === false)
    : []
  const childTotal = BigInt(String(totalRow?.__subgroup_total ?? '0'))
  const completeTaskGroups = hasTaskGrouping(compiled.grouping)
  if (nested && !completeTaskGroups && childTotal > BigInt(BOARD_QUERY_METRIC_GROUP_LIMIT_V1)) {
    throw new BoardQueryCompileError(
      'grouping_invalid',
      `Nested grouping produced more than ${BOARD_QUERY_METRIC_GROUP_LIMIT_V1} subgroup buckets; narrow the query or remove the subgroup.`,
      compiled.grouping?.subgroupSource?.field.id ?? null
    )
  }
  const visible = parents.filter((row) => row.__hidden !== true)
  const listed = completeTaskGroups ? visible : visible.slice(0, BOARD_QUERY_METRIC_GROUP_LIMIT_V1)
  const childrenByParent = new Map<string | null, Record<string, unknown>[]>()
  for (const child of children) {
    const key = groupKey(child.__group_key)
    const bucket = childrenByParent.get(key)
    if (bucket === undefined) childrenByParent.set(key, [child])
    else bucket.push(child)
  }
  const groupTotal = compiled.grouping === null ? null : String(totalRow?.__group_total ?? '0')
  const hiddenTotal = compiled.grouping === null ? null : String(totalRow?.__hidden_total ?? '0')
  const groups = listed.map((row) => {
    const key = groupKey(row.__group_key)
    const group = {
      key,
      population_count: BigInt(String(row.__population ?? '0')).toString(),
      results: compiled.metrics.map((entry) => metricResult(entry, row)),
    }
    if (!nested) return group
    return {
      ...group,
      subgroups: (childrenByParent.get(key) ?? []).map((child) => ({
        key: groupKey(child.__subgroup_key),
        population_count: BigInt(String(child.__population ?? '0')).toString(),
        results: compiled.metrics.map((entry) => metricResult(entry, child)),
      })),
    }
  })
  const allResults = [
    ...globalResults,
    ...groups.flatMap((group) => [
      ...group.results,
      ...('subgroups' in group ? group.subgroups.flatMap((subgroup) => subgroup.results) : []),
    ]),
  ]

  return {
    state: sectionState(allResults),
    descriptors: compiled.metrics.map((entry) => entry.descriptor),
    grouping: groupingDisclosure(compiled.grouping),
    groups_are_additive: compiled.grouping === null || !compiled.grouping.explodes,
    global: {
      population_count: BigInt(String(globalRow.__population ?? '0')).toString(),
      results: globalResults,
    },
    groups,
    group_total: groupTotal,
    hidden_group_count: hiddenTotal,
    groups_has_more:
      groupTotal !== null &&
      hiddenTotal !== null &&
      BigInt(groupTotal) - BigInt(hiddenTotal) > BigInt(listed.length),
  }
}
