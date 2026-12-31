import { type Kysely, type Selectable, sql, type Transaction } from 'kysely'
import {
  BOARD_CUSTOM_RECORD_OBJECT_TYPE,
  DEFAULT_TIME_ZONE,
  isValidTimeZone,
  type BoardEntityFieldType,
  type BoardFieldValueInput,
  type BoardQueryComputedCell,
  BoardQueryComputedCellSchema,
  BOARD_QUERY_FIELD_TYPES_V1,
  BOARD_QUERY_RELATION_GROUP_LIMIT_V1,
  BOARD_QUERY_RELATION_OVERFLOW_KEY_V1,
  BOARD_FIELD_RELATION_TYPE_KEY,
  type BoardEntitySchemaMode,
  type BoardQuery,
  type BoardQueryFilter,
  type BoardQueryProjectedField,
  type BoardQueryRelationGroup,
  type BoardQueryRelationGrouping,
  type BoardQueryResultResponse,
  type BoardQueryRuntimeFieldRef,
  type BoardViewQuery,
  boardNumericUnitFromConfig,
  boardRelationTargetEntityTypeKeys,
} from '@sara/contracts'

import { type Database, getDatabase } from '../config/database'
import { env } from '../config/env'
import { OperationError } from '../utils/errors'
import { applyTestObjectMarkers } from './TestObjectMarkerService'
import {
  BOARD_QUERY_PAGE_SIZE_DEFAULT_V1,
  BOARD_QUERY_PROJECTION_FIELD_TYPES_V1,
  BoardQueryCompileError,
  boardQueryFingerprint,
  boardQueryPageSharesEligibleSet,
  compileBoardContentMatch,
  compileBoardQueryMetrics,
  executeBoardQuery,
  executeBoardQueryDigest,
  executeBoardQueryMetrics,
  executeBoardQueryWithMetrics,
  executeBoardTaskQueryCounts,
  hasRelativeDate,
  resolveBoardQueryGroupScope,
  type BoardQueryCustomField,
  type BoardQueryCustomEntity,
  type BoardQueryMetricField,
  type BoardQueryProjectionField,
  type BoardQueryValidatedPageState,
} from './BoardQueryCompiler'
import {
  BOARD_QUERY_CURSOR_TTL_MS,
  BoardQueryCursorConfigurationError,
  assertBoardQueryCursorSecret,
  assertBoardQueryCursorFence,
  boardQueryCursorSecretFromEnvironment,
  decodeBoardQueryCursor,
  encodeBoardQueryCursor,
  type BoardQueryCursorClaims,
  type BoardQueryCursorFence,
} from './BoardQueryCursor'
import {
  type BoardNativeEntityTypeEnsurerLike,
  boardNativeEntityTypeEnsurer,
} from './BoardNativeEntityTypeSeed'
import { BOARD_NATIVE_CONTACT_ADAPTER_V1 } from './BoardNativeEntityAdapters'
import {
  executeBoardQueryCellTokens,
  type BoardQueryCellTokenMap,
  boardQueryTokenFields,
} from './BoardQueryCellTokens'
import {
  boardEntityFieldCapabilities,
  boardFieldValueWriteability,
  hasBoardEntitySchemaStorage,
  hasBoardValueRevisionStorage,
} from './EntitySchemaService'
import {
  BOARD_NATIVE_ENTITY_ADAPTERS_V1,
  resolveBoardNativeContactDisplayTitle,
} from './BoardNativeEntityAdapters'
import { activeContactPredicate } from './contacts/read/selection/predicate'
import {
  BoardFormulaError,
  boardFormulaDependencyOrder,
  compileBoardFormula,
  evaluateBoardFormula,
  type FormulaFieldDescriptor,
  type FormulaInput,
  type FormulaRelationRows,
  type FormulaSchema,
  type FormulaType,
  type FormulaValue,
} from './BoardFormulaEvaluator'

type Executor = Kysely<Database> | Transaction<Database>
type TenantRole = 'admin' | 'user' | 'viewer' | 'platform_admin'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** `board_membership.version` is a positive int8 (`board_membership_version_check`). */
const MEMBERSHIP_VERSION_PATTERN = /^[1-9][0-9]{0,18}$/

/**
 * Types a projected response can decode. Relation remains filter-only because it has no scalar cell.
 */
const PROJECTION_FIELD_TYPES: ReadonlySet<string> = new Set<string>(
  BOARD_QUERY_PROJECTION_FIELD_TYPES_V1
)

const QUERY_COMPILABLE_FIELD_TYPES: ReadonlySet<string> = new Set<string>(
  BOARD_QUERY_FIELD_TYPES_V1
)

/**
 * Who is asking, as far as inline editing is concerned. Only `human` can ever receive cell tokens
 * or a `writable: true` field; an absent value is treated as not human. It never shapes the rows.
 */
export type BoardQueryRequesterKind = 'human' | 'agent' | 'system'

export interface BoardQueryPrincipalContext {
  /** Authenticated server subject. Client payloads never supply this value. */
  readonly id: string
  readonly tenantRole: TenantRole
  readonly isPlatformAdmin: boolean
  /** Server-derived by the route. Absent means "not proven human": no tokens, nothing writable. */
  readonly requesterKind?: BoardQueryRequesterKind
}

export interface BoardQueryWirePageRequest {
  readonly limit?: number
  readonly cursor?: string | null
  /**
   * One lane of the query's grouping: the page (and its cursor) walks only that lane's rows. Such
   * a page carries no metrics or Task counts; the ungrouped read of the same query states them.
   */
  readonly group?: { readonly key: string | null }
}

export interface RunBoardQueryInput {
  /** Server-derived by authentication middleware. Never read from the query AST. */
  readonly tenantId: string
  readonly principal: BoardQueryPrincipalContext
  readonly query: BoardQuery
  readonly page?: BoardQueryWirePageRequest
  /** Original caller page size when the server rereads with a smaller byte-fitting limit. */
  readonly cursorPageSize?: number
}

export type { BoardQueryResultResponse }

export class BoardQueryUnavailableError extends OperationError {
  constructor(message = 'Board query snapshot state is unavailable.') {
    super(message, 'BOARD_QUERY_UNAVAILABLE', 503)
    this.name = 'BoardQueryUnavailableError'
  }
}

export interface BoardQueryServiceDependencies {
  readonly now?: () => number
  readonly cursorSecret?: () => Buffer
  /** The value-revision storage fence. Defaults to the canonical `hasBoardValueRevisionStorage`. */
  readonly valueRevisionFence?: (executor: Executor) => Promise<boolean>
  /**
   * The lazy native entity type seed. Defaults to the process-wide `boardNativeEntityTypeEnsurer`;
   * specs over a FakeDb inject `NOOP_NATIVE_ENTITY_TYPE_ENSURER`.
   */
  readonly nativeEntityTypes?: BoardNativeEntityTypeEnsurerLike
}

/**
 * How long a passing value-revision fence is trusted before it is measured again. The same bound
 * and the same shape as the inline cell write's fence (`EntityValueService`,
 * `VALUE_REVISION_FENCE_TTL_MS`): a pass is kept for at most this long, a failure is never kept,
 * and a 42703 from a token read drops a kept pass at once.
 */
export const BOARD_QUERY_VALUE_REVISION_FENCE_TTL_MS = 60_000

/**
 * How long a FAILING value-revision fence is trusted on this read path. Read-side only: the query
 * flag is a UI hint, so a short negative answer costs at most this long of "not editable" after the
 * migration lands, and saves every schema-mode query on an un-migrated database a savepoint and a
 * catalog census. The write path's fence is the gate and keeps never caching a failure.
 */
export const BOARD_QUERY_VALUE_REVISION_FENCE_NEGATIVE_TTL_MS = 10_000

interface ProjectionFieldResolution {
  readonly fields: readonly BoardQueryProjectionField[]
  /** Field ids the canonical schema rule admits for a direct value write. */
  readonly schemaWritable: ReadonlySet<string>
}

/** The queried entity type's active definition in the request's snapshot, or absent. */
type ActiveEntityType =
  | Pick<
      Selectable<Database['entity_type_definition']>,
      | 'id'
      | 'key'
      | 'schema_version'
      | 'entity_kind'
      | 'backing_type'
      | 'backing_object_type'
      | 'backing_table'
      | 'title_field_id'
      | 'archived_at'
    >
  | undefined

/** One live (not retired) field definition of the queried entity type, as the request read it. */
type FieldDefinitionRow = Pick<
  Selectable<Database['entity_field_definition']>,
  | 'id'
  | 'key'
  | 'name'
  | 'field_type'
  | 'scope'
  | 'is_system'
  | 'native_column'
  | 'board_id'
  | 'archived_at'
  | 'retired_in_schema_version'
  | 'config_json'
>

function formulaTypeFromConfig(value: unknown): FormulaType | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const config = value as Record<string, unknown>
  switch (config.kind) {
    case 'scalar':
      return { kind: 'scalar' }
    case 'basis_points':
      return { kind: 'basis_points' }
    case 'hours':
      return { kind: 'hours' }
    case 'boolean':
      return { kind: 'boolean' }
    case 'text':
      return { kind: 'text' }
    case 'date':
      return { kind: 'date' }
    case 'minor_units':
      return typeof config.currency === 'string' &&
        /^[A-Z]{3}$/.test(config.currency) &&
        Number.isInteger(config.scale) &&
        Number(config.scale) >= 0 &&
        Number(config.scale) <= 8
        ? { kind: 'minor_units', currency: config.currency, scale: Number(config.scale) }
        : null
    default:
      return null
  }
}

function formulaTypeForField(
  fieldType: BoardEntityFieldType,
  config: Record<string, unknown> | null
): FormulaType | null {
  switch (fieldType) {
    case 'number':
      return boardNumericUnitFromConfig(config)
    case 'human_hours':
      return { kind: 'hours' }
    case 'checkbox':
      return { kind: 'boolean' }
    case 'date':
    case 'datetime':
      return { kind: 'date' }
    case 'text':
    case 'rich_text':
    case 'url':
    case 'email':
    case 'select':
    case 'status':
    case 'user':
    case 'ai_employee':
      return { kind: 'text' }
    case 'formula':
    case 'rollup':
      return formulaTypeFromConfig(config?.result_type)
    default:
      return null
  }
}

function formulaValueFromStoredValue(
  field: FieldDefinitionRow,
  raw: Record<string, unknown>,
  optionKey?: string
): FormulaValue | null {
  const type = formulaTypeForField(field.field_type, field.config_json)
  if (type === null) return null
  let value: unknown
  switch (field.field_type) {
    case 'number':
    case 'human_hours':
      value = raw.value_number
      break
    case 'checkbox':
      value = raw.value_boolean
      break
    case 'date':
      value = raw.value_date
      break
    case 'datetime':
      value = raw.value_datetime
      break
    case 'select':
    case 'status':
      value = optionKey
      break
    case 'text':
    case 'rich_text':
    case 'url':
    case 'email':
    case 'user':
    case 'ai_employee':
      value = raw.value_text
      break
    default:
      return null
  }
  if (value === null || value === undefined) return { type, value: null }
  if (field.field_type === 'number' || field.field_type === 'human_hours') {
    return { type, value: typeof value === 'string' ? value : String(value) }
  }
  if (field.field_type === 'date' || field.field_type === 'datetime') {
    return { type, value: value instanceof Date ? value.toISOString() : String(value) }
  }
  if (field.field_type === 'checkbox') {
    return typeof value === 'boolean' ? { type, value } : null
  }
  return typeof value === 'string' ? { type, value } : null
}

function formulaCellValue(value: FormulaValue): BoardQueryComputedCell {
  return BoardQueryComputedCellSchema.parse({
    state: 'available',
    type: value.type,
    value: value.value,
  })
}

function sameFormulaType(left: FormulaType, right: FormulaType): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function formulaUnavailable(error: unknown): BoardQueryComputedCell {
  const code = error instanceof BoardFormulaError ? error.code : ''
  const reason: Extract<BoardQueryComputedCell, { state: 'unavailable' }>['reason'] =
    code === 'FORMULA_CYCLE'
      ? 'dependency_cycle'
      : code === 'SCHEMA_CHANGED' || code === 'UNIT_MISMATCH'
        ? 'type_mismatch'
        : code === 'ROLLUP_INCOMPLETE'
          ? 'rollup_incomplete'
          : code === 'FIELD_UNAVAILABLE' || code === 'RELATION_UNAVAILABLE'
            ? 'dependency_unavailable'
            : 'invalid_config'
  return { state: 'unavailable', reason }
}

interface SnapshotState {
  readonly schemaRevision: string
  readonly viewId: string | null
  readonly viewRevision: string | null
  readonly epoch: string
}

/** Read the tenant's canonical Board query invalidation epoch through the caller's snapshot. */
export async function readBoardQueryEpoch(
  executor: Executor,
  tenantId: string
): Promise<string | null> {
  const row = await executor
    .selectFrom('board_query_epoch_current')
    .select('epoch')
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst()
  return row?.epoch ?? null
}

/**
 * Advance the Board query invalidation epoch in the transaction that changed Board-visible data.
 *
 * The database function is transaction-idempotent. Requiring a Transaction here prevents a
 * governed writer from accidentally committing the source write and its invalidation separately.
 */
export async function bumpBoardQueryEpoch(
  transaction: Transaction<Database>,
  tenantId: string
): Promise<void> {
  await sql`SELECT public.board_query_epoch_bump_v1(${tenantId}::uuid)`.execute(transaction)
}

/**
 * Canonical backend seam for one signed, revision-fenced Board query page.
 *
 * Snapshot facts and rows are read in one short repeatable-read/read-only transaction. The
 * transaction ends before the signed cursor is returned and is never held across HTTP requests.
 */
export class BoardQueryService {
  private readonly now: () => number
  private readonly cursorSecret: () => Buffer
  private readonly valueRevisionFence: (executor: Executor) => Promise<boolean>
  private readonly nativeEntityTypes: BoardNativeEntityTypeEnsurerLike
  /** When the value-revision fence last passed, or `null`. */
  private valueRevisionFencePassedAt: number | null = null
  /** When the value-revision fence last failed, or `null`; trusted for the short negative TTL. */
  private valueRevisionFenceFailedAt: number | null = null

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly mode: BoardEntitySchemaMode = env.SARA_BOARD_ENTITY_SCHEMA_MODE,
    dependencies: BoardQueryServiceDependencies = {}
  ) {
    this.now = dependencies.now ?? Date.now
    this.cursorSecret = dependencies.cursorSecret ?? boardQueryCursorSecretFromEnvironment
    this.valueRevisionFence = dependencies.valueRevisionFence ?? hasBoardValueRevisionStorage
    this.nativeEntityTypes = dependencies.nativeEntityTypes ?? boardNativeEntityTypeEnsurer
  }

  /** Whether a failing value-revision fence is currently kept. Exposed for the committed suite. */
  get valueRevisionFenceNegativeCached(): boolean {
    return (
      this.valueRevisionFenceFailedAt !== null &&
      this.now() - this.valueRevisionFenceFailedAt <
        BOARD_QUERY_VALUE_REVISION_FENCE_NEGATIVE_TTL_MS
    )
  }

  /** Whether a passing value-revision fence is currently kept. Exposed for the committed suite. */
  get valueRevisionFenceCached(): boolean {
    return (
      this.valueRevisionFencePassedAt !== null &&
      this.now() - this.valueRevisionFencePassedAt < BOARD_QUERY_VALUE_REVISION_FENCE_TTL_MS
    )
  }

  get rolloutMode(): BoardEntitySchemaMode {
    return this.mode
  }

  get allowsQueryReads(): boolean {
    return this.mode === 'read_only' || this.mode === 'schema'
  }

  private assertQueryReadEnabled(): void {
    if (!this.allowsQueryReads) {
      throw new OperationError(
        'Board query reads are disabled until SARA_BOARD_ENTITY_SCHEMA_MODE is read_only or schema',
        'FEATURE_DISABLED',
        503
      )
    }
  }

  /**
   * The queried entity type's active definition, read once per request: the snapshot's schema
   * revision and every field load below use this one row of the request's own snapshot, where each
   * of them used to repeat the identical lookup (four statements, now one).
   */
  private async loadActiveEntityType(
    executor: Executor,
    tenantId: string,
    entityTypeKey: string
  ): Promise<ActiveEntityType> {
    return executor
      .selectFrom('entity_type_definition')
      .select([
        'id',
        'key',
        'schema_version',
        'entity_kind',
        'backing_type',
        'backing_object_type',
        'backing_table',
        'title_field_id',
        'archived_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('key', '=', entityTypeKey)
      .where('status', '=', 'active')
      .executeTakeFirst()
  }

  /** The Board binding is authority for the AST's type, inside the row snapshot. */
  private async assertBoardEntityBinding(
    executor: Executor,
    tenantId: string,
    query: BoardQuery,
    entityType: ActiveEntityType
  ): Promise<void> {
    if (query.scope.board_id === null) return
    const board = await executor
      .selectFrom('task_board')
      .select(['primary_entity_type_id', 'archived_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', query.scope.board_id)
      .executeTakeFirst()
    // An absent or foreign Board still reaches the tenant-qualified membership source, which
    // returns an empty page (and zero metrics). An own archived or differently bound Board is a
    // known invalid binding. Pre-binding Task Boards have a null primary type.
    if (
      board !== undefined &&
      (board.archived_at !== null ||
        (board.primary_entity_type_id === null
          ? query.scope.entity_type_key !== 'task'
          : entityType === undefined || board.primary_entity_type_id !== entityType.id) ||
        (query.scope.entity_type_key === 'task' &&
          board.primary_entity_type_id !== null &&
          (entityType?.entity_kind !== 'system' ||
            entityType.backing_type !== 'native_table' ||
            entityType.backing_object_type !== 'task')))
    ) {
      throw new BoardQueryCompileError(
        'entity_type_not_supported',
        'The query entity type is unavailable for this Board.',
        query.scope.entity_type_key
      )
    }
  }

  private customEntityForQuery(
    query: BoardQuery,
    entityType: ActiveEntityType,
    definitions: readonly FieldDefinitionRow[]
  ): BoardQueryCustomEntity | undefined {
    if (query.scope.entity_type_key === 'task') return undefined
    if (query.scope.entity_type_key === BOARD_NATIVE_CONTACT_ADAPTER_V1.entity_type_key) {
      const title = definitions.find((row) => row.id === entityType?.title_field_id)
      if (
        query.scope.board_id === null ||
        entityType?.entity_kind !== 'system' ||
        entityType.backing_type !== 'native_table' ||
        entityType.backing_object_type !== BOARD_NATIVE_CONTACT_ADAPTER_V1.object_type ||
        entityType.backing_table !== BOARD_NATIVE_CONTACT_ADAPTER_V1.backing_table ||
        title?.key !== BOARD_NATIVE_CONTACT_ADAPTER_V1.title_column ||
        title.native_column !== BOARD_NATIVE_CONTACT_ADAPTER_V1.title_column ||
        title.field_type !== 'text' ||
        title.scope !== 'object' ||
        title.is_system !== true ||
        title.board_id !== null ||
        title.archived_at !== null ||
        title.retired_in_schema_version !== null
      ) {
        throw new BoardQueryCompileError(
          'entity_type_not_supported',
          'The query entity type is unavailable for this Board.',
          query.scope.entity_type_key
        )
      }
      return undefined
    }
    const title = definitions.find((row) => row.id === entityType?.title_field_id)
    if (
      entityType?.entity_kind !== 'custom' ||
      entityType.backing_type !== 'generic_record' ||
      title?.scope !== 'object' ||
      title.field_type !== 'text' ||
      title.is_system !== false ||
      title.native_column !== null ||
      title.board_id !== null ||
      title.archived_at !== null ||
      title.retired_in_schema_version !== null
    ) {
      throw new BoardQueryCompileError(
        'entity_type_not_supported',
        'The query entity type is unavailable for this Board.',
        query.scope.entity_type_key
      )
    }
    return { id: entityType.id, titleFieldId: title.id, titleFieldKey: title.key }
  }

  /**
   * Every live (not retired) field definition of the queried entity type, in the tenant, read once
   * per request. The filterable custom fields, the projection fields and the metric and grouping
   * fields are each selected from these rows below, by exactly the predicates their own reads used to
   * apply in SQL (three statements, now one).
   */
  private async loadFieldDefinitions(
    executor: Executor,
    tenantId: string,
    entityType: ActiveEntityType
  ): Promise<readonly FieldDefinitionRow[]> {
    if (entityType === undefined) return []
    return executor
      .selectFrom('entity_field_definition')
      .select([
        'id',
        'key',
        'name',
        'field_type',
        'scope',
        'is_system',
        'native_column',
        'board_id',
        'archived_at',
        'retired_in_schema_version',
        'config_json',
      ])
      .where('tenant_id', '=', tenantId)
      .where('entity_type_id', '=', entityType.id)
      .where('retired_in_schema_version', 'is', null)
      .execute()
  }

  /** Live query- or projection-readable definitions in this authenticated entity and Board. */
  private loadCustomFields(
    definitions: readonly FieldDefinitionRow[],
    query: BoardQuery
  ): readonly BoardQueryCustomField[] {
    return definitions
      .filter(
        (row) =>
          row.is_system === false &&
          row.archived_at === null &&
          ((row.scope === 'object' && row.board_id === null) ||
            (row.scope === 'board_membership' &&
              query.scope.board_id !== null &&
              row.board_id === query.scope.board_id))
      )
      .filter(
        (row) =>
          QUERY_COMPILABLE_FIELD_TYPES.has(row.field_type) ||
          (row.field_type === 'user' && PROJECTION_FIELD_TYPES.has(row.field_type))
      )
      .map((row) => ({
        id: row.id,
        key: row.key,
        field_type: row.field_type,
        scope: row.scope,
        board_id: row.board_id,
        config_json:
          row.config_json !== null &&
          typeof row.config_json === 'object' &&
          !Array.isArray(row.config_json)
            ? (row.config_json as Record<string, unknown>)
            : null,
      }))
  }

  /**
   * Resolve runtime `{scope, field_id}` references to live, readable definitions of the queried
   * entity type in the authenticated tenant and Board. Every refusal is the same `unknown_field`
   * answer, so a foreign-tenant, archived, retired or other-Board field is indistinguishable from
   * one that never existed.
   */
  private loadRuntimeFields(
    definitions: readonly FieldDefinitionRow[],
    query: BoardQuery,
    requested: readonly BoardQueryRuntimeFieldRef[],
    unavailableMessage: string,
    entityType: ActiveEntityType
  ): readonly (BoardQueryMetricField & { readonly retired: number | null })[] {
    if (requested.length === 0) return []
    if (entityType === undefined) {
      throw new BoardQueryCompileError(
        'entity_type_not_supported',
        'The requested entity type is unavailable in the authenticated tenant.',
        query.scope.entity_type_key
      )
    }

    const requestedIds = new Set(requested.map((field) => field.field_id))
    const rows = definitions.filter(
      (row) =>
        requestedIds.has(row.id) &&
        row.retired_in_schema_version === null &&
        row.archived_at === null
    )

    const byId = new Map(rows.map((row) => [row.id, row]))
    return requested.map((field) => {
      const row = byId.get(field.field_id)
      const boardMatches =
        field.scope === 'object'
          ? row?.board_id === null || row?.board_id === undefined
          : query.scope.board_id !== null && row?.board_id === query.scope.board_id
      if (
        row === undefined ||
        row.scope !== field.scope ||
        !boardMatches ||
        !boardEntityFieldCapabilities(this.mode, row).readable
      ) {
        throw new BoardQueryCompileError('unknown_field', unavailableMessage, field.field_id)
      }
      const config = row.config_json as unknown
      return {
        id: row.id,
        key: row.key,
        name: row.name,
        field_type: row.field_type,
        scope: row.scope,
        is_system: row.is_system,
        native_column: row.native_column,
        config_json:
          config !== null && typeof config === 'object' && !Array.isArray(config)
            ? (config as Record<string, unknown>)
            : null,
        retired: row.retired_in_schema_version,
      }
    })
  }

  private loadProjectionFields(
    definitions: readonly FieldDefinitionRow[],
    query: BoardQuery,
    entityType: ActiveEntityType
  ): ProjectionFieldResolution {
    if (query.projection === undefined) return { fields: [], schemaWritable: new Set() }
    const message = 'A requested projection field is unavailable in the authenticated Board schema.'
    const fields = this.loadRuntimeFields(
      definitions,
      query,
      query.projection.fields,
      message,
      entityType
    )
    const schemaWritable = new Set(
      fields
        .filter(
          (field) =>
            boardFieldValueWriteability({
              field_type: field.field_type,
              is_system: field.is_system,
              retired_in_schema_version: field.retired,
            }).writable
        )
        .map((field) => field.id)
    )
    const resolved = fields.map((field) => {
      if (!PROJECTION_FIELD_TYPES.has(field.field_type)) {
        throw new BoardQueryCompileError(
          'field_type_mismatch',
          'The requested projection field type is not supported by this read projection.',
          field.id
        )
      }
      return {
        id: field.id,
        key: field.key,
        name: field.name,
        field_type: field.field_type,
        scope: field.scope,
        is_system: field.is_system,
        native_column: field.native_column,
      }
    })
    return { fields: resolved, schemaWritable }
  }

  /** Read formula source values by the authorized row and field anchors in this snapshot. */
  private async readFormulaSourceValues(
    transaction: Transaction<Database>,
    tenantId: string,
    query: BoardQuery,
    definitions: readonly FieldDefinitionRow[],
    rows: readonly Record<string, unknown>[],
    membershipIds: readonly string[] | undefined,
    requestedKeys: ReadonlySet<string>
  ): Promise<Map<string, Map<string, FormulaValue>>> {
    const valuesByRow = new Map<string, Map<string, FormulaValue>>()
    for (const row of rows) valuesByRow.set(String(row.object_ref_id), new Map())
    const boardId = query.scope.board_id
    const nativeAdapter = BOARD_NATIVE_ENTITY_ADAPTERS_V1.find(
      (candidate) => candidate.entity_type_key === query.scope.entity_type_key
    )
    const queryOnlyKeys = new Set(nativeAdapter?.query_fields?.map((field) => field.key))
    const keyCounts = new Map<string, number>()
    for (const field of definitions) keyCounts.set(field.key, (keyCounts.get(field.key) ?? 0) + 1)
    const allowed = definitions.filter((field) => {
      const boardMatches =
        field.scope === 'object'
          ? field.board_id === null
          : boardId !== null && field.board_id === boardId
      return (
        requestedKeys.has(field.key) &&
        keyCounts.get(field.key) === 1 &&
        field.archived_at === null &&
        field.retired_in_schema_version === null &&
        boardMatches &&
        // The evaluator reports query-only sources as unavailable.
        !(field.is_system && queryOnlyKeys.has(field.key)) &&
        boardEntityFieldCapabilities(this.mode, field).readable &&
        formulaTypeForField(field.field_type, field.config_json) !== null &&
        field.field_type !== 'formula' &&
        field.field_type !== 'rollup'
      )
    })
    if (allowed.length === 0 || rows.length === 0) return valuesByRow

    // Absence is an available typed NULL. A malformed/mismatched storage row removes that key,
    // causing the evaluator to report an unavailable dependency instead of treating it as empty.
    for (const row of rows) {
      const rowValues = valuesByRow.get(String(row.object_ref_id))!
      for (const field of allowed) {
        const type = formulaTypeForField(field.field_type, field.config_json)!
        rowValues.set(field.key, { type, value: null })
      }
    }

    const pageRefIds = rows.map((row) => String(row.object_ref_id))
    const pageRecordIds = rows.map((row) => String(row.record_id))
    const nativeFields = allowed.filter(
      (field) =>
        field.native_column !== null &&
        nativeAdapter?.native_fields.some(
          (candidate) =>
            candidate.native_column === field.native_column &&
            candidate.field_type === field.field_type
        )
    )
    if (nativeAdapter !== undefined && nativeFields.length > 0 && pageRecordIds.length > 0) {
      const columns = [...new Set(nativeFields.map((field) => field.native_column!))]
      const nativeRows = await (transaction as any)
        .selectFrom(nativeAdapter.backing_table)
        .select(['id', 'tenant_id', ...columns])
        .where('tenant_id', '=', tenantId)
        .where('id', 'in', pageRecordIds)
        .execute()
      const rowByRecord = new Map(
        rows.map((row) => [String(row.record_id), String(row.object_ref_id)])
      )
      for (const nativeRow of nativeRows as Record<string, unknown>[]) {
        const objectRefId = rowByRecord.get(String(nativeRow.id))
        if (objectRefId === undefined) continue
        const rowValues = valuesByRow.get(objectRefId)!
        for (const field of nativeFields) {
          const type = formulaTypeForField(field.field_type, field.config_json)!
          const rawValue = nativeRow[field.native_column!]
          const normalized =
            field.field_type === 'number' || field.field_type === 'human_hours'
              ? { value_number: rawValue }
              : field.field_type === 'checkbox'
                ? { value_boolean: rawValue }
                : field.field_type === 'date'
                  ? { value_date: rawValue }
                  : field.field_type === 'datetime'
                    ? { value_datetime: rawValue }
                    : { value_text: rawValue }
          const value = formulaValueFromStoredValue(field, normalized)
          if (value === null) rowValues.delete(field.key)
          else rowValues.set(field.key, { ...value, type })
        }
      }
    }

    const objectFields = allowed.filter(
      (field) => field.scope === 'object' && field.native_column === null
    )
    const membershipFields = allowed.filter((field) => field.scope === 'board_membership')
    const readStoredValues = async (
      fields: readonly FieldDefinitionRow[],
      table: 'entity_field_value' | 'board_membership_field_value',
      anchorColumn: 'object_ref_id' | 'board_membership_id',
      anchorIds: readonly string[]
    ) => {
      if (fields.length === 0 || anchorIds.length === 0) return
      const fieldById = new Map(fields.map((field) => [field.id, field]))
      const stored = (await (transaction as any)
        .selectFrom(table)
        .select([
          'tenant_id',
          anchorColumn,
          'field_definition_id',
          'field_type',
          'value_text',
          'value_number',
          'value_boolean',
          'value_date',
          'value_datetime',
          'option_id',
        ])
        .where('tenant_id', '=', tenantId)
        .where(anchorColumn, 'in', anchorIds)
        .where(
          'field_definition_id',
          'in',
          fields.map((field) => field.id)
        )
        .$if(table === 'board_membership_field_value' && boardId !== null, (builder: any) =>
          builder.where('board_id', '=', boardId)
        )
        .execute()) as Record<string, unknown>[]
      const optionIds = stored
        .map((entry) => entry.option_id)
        .filter((id): id is string => typeof id === 'string')
      const options =
        optionIds.length === 0
          ? []
          : await transaction
              .selectFrom('entity_field_option')
              .select(['id', 'field_definition_id', 'key'])
              .where('tenant_id', '=', tenantId)
              .where('id', 'in', optionIds)
              .execute()
      const optionByIdentity = new Map(
        options.map((option) => [`${option.field_definition_id}:${option.id}`, option.key])
      )
      for (const entry of stored) {
        const field = fieldById.get(String(entry.field_definition_id))
        if (field === undefined) continue
        const anchorId = String(entry[anchorColumn])
        const objectRefId =
          table === 'entity_field_value'
            ? anchorId
            : rows.find((row, index) => membershipIds?.[index] === anchorId)?.object_ref_id
        if (objectRefId === undefined) continue
        const rowValues = valuesByRow.get(String(objectRefId))
        if (rowValues === undefined) continue
        if (entry.field_type !== field.field_type) {
          rowValues.delete(field.key)
          continue
        }
        const optionKey =
          typeof entry.option_id === 'string'
            ? optionByIdentity.get(`${field.id}:${entry.option_id}`)
            : undefined
        const value = formulaValueFromStoredValue(field, entry, optionKey)
        if (value === null) rowValues.delete(field.key)
        else rowValues.set(field.key, value)
      }
    }
    await readStoredValues(objectFields, 'entity_field_value', 'object_ref_id', pageRefIds)
    const membershipAnchors = (membershipIds ?? []).filter((id) => UUID_PATTERN.test(id))
    await readStoredValues(
      membershipFields,
      'board_membership_field_value',
      'board_membership_id',
      membershipAnchors
    )
    return valuesByRow
  }

  /** Evaluate selected computed fields from authorized sources without emitting write tokens. */
  private async projectComputedCells(
    transaction: Transaction<Database>,
    tenantId: string,
    query: BoardQuery,
    definitions: readonly FieldDefinitionRow[],
    projectionFields: readonly BoardQueryProjectionField[],
    page: {
      readonly rows: readonly Record<string, unknown>[]
      readonly row_membership_ids?: readonly string[]
    }
  ): Promise<readonly Record<string, unknown>[]> {
    const selected = projectionFields.filter(
      (field) => field.field_type === 'formula' || field.field_type === 'rollup'
    )
    if (selected.length === 0 || page.rows.length === 0) return page.rows

    const readable = (field: FieldDefinitionRow) => {
      const boardMatches =
        field.scope === 'object'
          ? field.board_id === null
          : query.scope.board_id !== null && field.board_id === query.scope.board_id
      return (
        field.archived_at === null &&
        field.retired_in_schema_version === null &&
        boardMatches &&
        boardEntityFieldCapabilities(this.mode, field).readable
      )
    }
    const definitionsByKey = new Map<string, FieldDefinitionRow[]>()
    const byId = new Map(definitions.map((field) => [field.id, field]))
    for (const field of definitions) {
      if (!readable(field)) continue
      const group = definitionsByKey.get(field.key) ?? []
      group.push(field)
      definitionsByKey.set(field.key, group)
    }
    const byKey = new Map(
      [...definitionsByKey.entries()]
        .filter(([, fields]) => fields.length === 1)
        .map(([key, fields]) => [key, fields[0]!])
    )
    const selectedByKey = new Map<string, FieldDefinitionRow>()
    const selectedErrors = new Map<string, BoardQueryComputedCell>()
    for (const field of selected) {
      const definition = byId.get(field.id)
      if (definition === undefined) continue
      if ((definitionsByKey.get(definition.key)?.length ?? 0) !== 1) {
        selectedErrors.set(definition.id, {
          state: 'unavailable',
          reason: 'dependency_unavailable',
        })
      } else if (!readable(definition)) {
        selectedErrors.set(definition.id, {
          state: 'unavailable',
          reason: 'dependency_unavailable',
        })
      } else {
        selectedByKey.set(definition.key, definition)
      }
    }
    const schemaFields: Record<string, FormulaFieldDescriptor> = Object.create(null) as Record<
      string,
      FormulaFieldDescriptor
    >
    for (const field of byKey.values()) {
      const type = formulaTypeForField(field.field_type, field.config_json)
      if (type === null) continue
      schemaFields[field.key] = { type, readable: readable(field) }
    }
    const relationFields = [...byKey.values()].filter(
      (field) => field.field_type === 'relation' && field.scope === 'object' && readable(field)
    )
    const relations: Record<
      string,
      { readonly readable: boolean; readonly targetFields: Record<string, FormulaFieldDescriptor> }
    > = Object.create(null) as Record<
      string,
      { readonly readable: boolean; readonly targetFields: Record<string, FormulaFieldDescriptor> }
    >
    const targetDefinitionsByRelation = new Map<
      string,
      readonly {
        readonly entityType: NonNullable<ActiveEntityType>
        readonly definitions: readonly FieldDefinitionRow[]
      }[]
    >()
    const targetDefinitionsByEntityType = new Map<
      string,
      {
        readonly entityType: NonNullable<ActiveEntityType>
        readonly definitions: readonly FieldDefinitionRow[]
      } | null
    >()
    const activeTargetTypeKeys =
      relationFields.length === 0
        ? []
        : await transaction
            .selectFrom('entity_type_definition')
            .select('key')
            .where('tenant_id', '=', tenantId)
            .where('status', '=', 'active')
            .where('archived_at', 'is', null)
            .execute()
    for (const field of relationFields) {
      const allowedKeys = boardRelationTargetEntityTypeKeys(field.config_json)
      const targetTypeKeys = [...new Set(allowedKeys ?? activeTargetTypeKeys.map((row) => row.key))]
      const targetTypes: {
        readonly entityType: NonNullable<ActiveEntityType>
        readonly definitions: readonly FieldDefinitionRow[]
      }[] = []
      let allAllowedTypesResolved = targetTypeKeys.length > 0
      for (const entityTypeKey of targetTypeKeys) {
        if (!targetDefinitionsByEntityType.has(entityTypeKey)) {
          const entityType = await this.loadActiveEntityType(transaction, tenantId, entityTypeKey)
          if (entityType === undefined || entityType.archived_at !== null) {
            targetDefinitionsByEntityType.set(entityTypeKey, null)
          } else {
            const targetDefinitions = await this.loadFieldDefinitions(
              transaction,
              tenantId,
              entityType
            )
            targetDefinitionsByEntityType.set(entityTypeKey, {
              entityType,
              definitions: targetDefinitions.filter(
                (targetField) =>
                  targetField.scope === 'object' &&
                  targetField.board_id === null &&
                  targetField.archived_at === null &&
                  targetField.retired_in_schema_version === null &&
                  targetField.field_type !== 'formula' &&
                  targetField.field_type !== 'rollup' &&
                  formulaTypeForField(targetField.field_type, targetField.config_json) !== null &&
                  boardEntityFieldCapabilities(this.mode, targetField).readable
              ),
            })
          }
        }
        const targetType = targetDefinitionsByEntityType.get(entityTypeKey)
        if (targetType === undefined || targetType === null) {
          allAllowedTypesResolved = false
          continue
        }
        targetTypes.push(targetType)
      }

      // A numeric target is meaningful only when every allowed type has one readable object
      // field of that key and the same declared unit. This prevents a mixed-target relation from
      // silently aggregating only the entity types that happen to expose the field.
      const targetFields: Record<string, FormulaFieldDescriptor> = Object.create(null) as Record<
        string,
        FormulaFieldDescriptor
      >
      if (allAllowedTypesResolved && targetTypes.length === targetTypeKeys.length) {
        const firstFieldsByKey = new Map<string, FieldDefinitionRow>()
        const firstCounts = new Map<string, number>()
        for (const targetField of targetTypes[0]?.definitions ?? []) {
          firstFieldsByKey.set(targetField.key, targetField)
          firstCounts.set(targetField.key, (firstCounts.get(targetField.key) ?? 0) + 1)
        }
        for (const [key, firstField] of firstFieldsByKey) {
          if (firstCounts.get(key) !== 1) continue
          const firstType = formulaTypeForField(firstField.field_type, firstField.config_json)
          if (firstType === null) continue
          const common = targetTypes.every((targetType) => {
            const matches = targetType.definitions.filter((candidate) => candidate.key === key)
            const candidate = matches[0]
            const candidateType =
              matches.length === 1 && candidate !== undefined
                ? formulaTypeForField(candidate.field_type, candidate.config_json)
                : null
            return candidateType !== null && sameFormulaType(candidateType, firstType)
          })
          if (common) targetFields[key] = { type: firstType, readable: true }
        }
      }
      targetDefinitionsByRelation.set(field.key, targetTypes)
      // Count rollups have no target field to validate; an unresolved configured target type
      // must still make the relation unavailable rather than look like a complete empty set.
      relations[field.key] = { readable: allAllowedTypesResolved, targetFields }
    }
    const compiledByKey = new Map<string, ReturnType<typeof compileBoardFormula>>()
    const failureByKey = new Map<string, BoardQueryComputedCell>()
    const closure = new Set<string>()
    const pending = [...selectedByKey.keys()]
    while (pending.length > 0 && closure.size < 32) {
      const key = pending.shift()!
      if (closure.has(key)) continue
      closure.add(key)
      const field = byKey.get(key)
      if (
        field === undefined ||
        (field.field_type !== 'formula' && field.field_type !== 'rollup')
      ) {
        continue
      }
      const expression = field.config_json?.expression
      const declaredType = formulaTypeFromConfig(field.config_json?.result_type)
      if (expression === undefined || declaredType === null) {
        failureByKey.set(field.key, { state: 'unavailable', reason: 'invalid_config' })
        continue
      }
      try {
        const compiled = compileBoardFormula(expression, { fields: schemaFields, relations })
        if (!sameFormulaType(compiled.resultType, declaredType)) {
          throw new BoardFormulaError(
            'SCHEMA_CHANGED',
            'Declared result type does not match expression.'
          )
        }
        compiledByKey.set(field.key, compiled)
        for (const dependency of compiled.dependencies) {
          if (!dependency.startsWith('field:')) continue
          const dependencyKey = dependency.slice('field:'.length)
          const dependencyField = byKey.get(dependencyKey)
          if (
            dependencyField !== undefined &&
            (dependencyField.field_type === 'formula' || dependencyField.field_type === 'rollup')
          ) {
            pending.push(dependencyKey)
          }
        }
      } catch (error) {
        failureByKey.set(field.key, formulaUnavailable(error))
      }
    }
    if (pending.length > 0) {
      for (const key of pending)
        failureByKey.set(key, { state: 'unavailable', reason: 'invalid_config' })
    }
    const graph: Record<string, readonly string[]> = Object.create(null) as Record<
      string,
      readonly string[]
    >
    for (const key of closure) {
      graph[key] = (compiledByKey.get(key)?.dependencies ?? [])
        .filter((dependency) => dependency.startsWith('field:'))
        .map((dependency) => dependency.slice('field:'.length))
        .filter((dependencyKey) => closure.has(dependencyKey))
    }
    let order: readonly string[]
    try {
      order = boardFormulaDependencyOrder(graph)
    } catch (error) {
      const cell = formulaUnavailable(error)
      for (const key of closure) failureByKey.set(key, cell)
      order = []
    }
    const sourceKeys = new Set<string>()
    const targetFieldKeysByRelation = new Map<string, Set<string>>()
    for (const compiled of compiledByKey.values()) {
      for (const dependency of compiled.dependencies) {
        if (dependency.startsWith('field:')) {
          const key = dependency.slice('field:'.length)
          if (!closure.has(key)) sourceKeys.add(key)
          continue
        }
        if (!dependency.startsWith('target:')) continue
        try {
          const [relationKey, targetFieldKey] = JSON.parse(dependency.slice('target:'.length)) as [
            string,
            string,
          ]
          if (typeof relationKey !== 'string' || typeof targetFieldKey !== 'string') continue
          const keys = targetFieldKeysByRelation.get(relationKey) ?? new Set<string>()
          keys.add(targetFieldKey)
          targetFieldKeysByRelation.set(relationKey, keys)
        } catch {
          // The evaluator owns dependency encoding; malformed internal dependencies fail closed
          // during evaluation rather than being interpreted as a target field name.
        }
      }
    }
    const sourceValues = await this.readFormulaSourceValues(
      transaction,
      tenantId,
      query,
      definitions,
      page.rows,
      page.row_membership_ids,
      sourceKeys
    )
    const relationCache = new Map<string, FormulaRelationRows>()
    const result: Record<string, unknown>[] = []
    for (const row of page.rows) {
      const objectRefId = String(row.object_ref_id)
      const fieldValues = new Map(sourceValues.get(objectRefId) ?? [])
      const cells = { ...((row.cells ?? {}) as Record<string, unknown>) }
      const rowSchemaFields: Record<string, FormulaFieldDescriptor> = { ...schemaFields }
      for (const [id, failure] of selectedErrors) cells[id] = failure
      for (const key of selectedByKey.keys()) {
        const failure = failureByKey.get(key)
        const definition = selectedByKey.get(key)!
        if (failure !== undefined) cells[definition.id] = failure
      }
      for (const key of order) {
        if (failureByKey.has(key)) continue
        const definition = byKey.get(key)
        if (definition === undefined) continue
        try {
          const declaredType = formulaTypeFromConfig(definition.config_json?.result_type)
          if (definition.config_json?.expression === undefined || declaredType === null) {
            throw new BoardFormulaError('INVALID_CONFIG', 'Formula definition is unavailable.')
          }
          const compiled = compileBoardFormula(definition.config_json.expression, {
            fields: rowSchemaFields,
            relations,
          })
          if (!sameFormulaType(compiled.resultType, declaredType)) {
            throw new BoardFormulaError(
              'SCHEMA_CHANGED',
              'Declared result type does not match expression.'
            )
          }
          const relationsForRow: Record<string, FormulaRelationRows> = Object.create(
            null
          ) as Record<string, FormulaRelationRows>
          for (const dependency of compiled.dependencies) {
            if (!dependency.startsWith('relation:')) continue
            const relationKey = dependency.slice('relation:'.length)
            let relationRows = relationCache.get(`${objectRefId}:${relationKey}`)
            if (relationRows === undefined) {
              const relationField = relationFields.find((field) => field.key === relationKey)
              if (relationField === undefined) {
                throw new BoardFormulaError('RELATION_UNAVAILABLE', 'Relation is unavailable.')
              }
              const grouped = await this.readRelationGrouping(
                transaction,
                tenantId,
                relationField,
                [row]
              )
              const keys = grouped.rowKeys.get(objectRefId) ?? []
              const complete =
                !grouped.grouping.groups_has_more &&
                !keys.includes(BOARD_QUERY_RELATION_OVERFLOW_KEY_V1)
              const targetPairs = complete
                ? keys
                    .filter((targetKey): targetKey is string => targetKey !== null)
                    .map((targetKey) => JSON.parse(targetKey) as [string, string])
                : []
              const targetFieldKeys =
                targetFieldKeysByRelation.get(relationKey) ?? new Set<string>()
              const targetTypeDefinitions = targetDefinitionsByRelation.get(relationKey) ?? []
              const targetRows =
                targetFieldKeys.size > 0 && targetPairs.length > 0
                  ? await transaction
                      .selectFrom('object_ref')
                      .select([
                        'id as object_ref_id',
                        'object_type',
                        'object_id as record_id',
                        'entity_type_definition_id',
                      ])
                      .where('tenant_id', '=', tenantId)
                      .where('deleted_at', 'is', null)
                      .where((eb) =>
                        eb.or(
                          targetPairs.map(([objectType, objectId]) =>
                            eb.and([
                              eb('object_type', '=', objectType),
                              eb('object_id', '=', objectId),
                            ])
                          )
                        )
                      )
                      .execute()
                  : []
              const targetRowsByType = new Map<string, Record<string, unknown>[]>()
              for (const targetRow of targetRows as Record<string, unknown>[]) {
                const targetType = targetTypeDefinitions.filter((candidate) => {
                  if (candidate.entityType.entity_kind === 'custom') {
                    return (
                      targetRow.object_type === BOARD_CUSTOM_RECORD_OBJECT_TYPE &&
                      targetRow.entity_type_definition_id === candidate.entityType.id
                    )
                  }
                  const adapter = BOARD_NATIVE_ENTITY_ADAPTERS_V1.find(
                    (entry) => entry.entity_type_key === candidate.entityType.key
                  )
                  return (
                    adapter?.object_type === targetRow.object_type &&
                    targetRow.entity_type_definition_id === null
                  )
                })
                if (targetType.length !== 1) continue
                const group = targetRowsByType.get(targetType[0]!.entityType.key) ?? []
                group.push(targetRow)
                targetRowsByType.set(targetType[0]!.entityType.key, group)
              }
              const targetValues = new Map<string, Map<string, FormulaValue>>()
              for (const targetType of targetTypeDefinitions) {
                const rowsForType = targetRowsByType.get(targetType.entityType.key) ?? []
                if (rowsForType.length === 0) continue
                const targetQuery: BoardQuery = {
                  ...query,
                  scope: {
                    ...query.scope,
                    entity_type_key: targetType.entityType.key,
                    board_id: null,
                  },
                }
                const valuesForType = await this.readFormulaSourceValues(
                  transaction,
                  tenantId,
                  targetQuery,
                  targetType.definitions,
                  rowsForType,
                  undefined,
                  targetFieldKeys
                )
                for (const [targetRefId, values] of valuesForType) {
                  targetValues.set(targetRefId, values)
                }
              }
              const targetRefByKey = new Map(
                (targetRows as Record<string, unknown>[]).map((targetRow) => [
                  `${String(targetRow.object_type)}:${String(targetRow.record_id)}`,
                  String(targetRow.object_ref_id),
                ])
              )
              const targets = complete
                ? targetPairs.map(([objectType, objectId]) => {
                    const targetKey = `${objectType}:${objectId}`
                    const targetRefId = targetRefByKey.get(targetKey)
                    return {
                      id: targetKey,
                      tenantId,
                      readable: true,
                      values:
                        targetRefId === undefined
                          ? {}
                          : Object.fromEntries(targetValues.get(targetRefId) ?? []),
                    }
                  })
                : []
              relationRows = { complete, targets }
              relationCache.set(`${objectRefId}:${relationKey}`, relationRows)
            }
            relationsForRow[relationKey] = relationRows
          }
          const value = evaluateBoardFormula(compiled, {
            tenantId,
            fields: Object.fromEntries(fieldValues),
            relations: relationsForRow,
          } satisfies FormulaInput)
          const cell = formulaCellValue(value)
          if (selectedByKey.has(key)) cells[definition.id] = cell
          fieldValues.set(key, { type: value.type, value: value.value })
          rowSchemaFields[key] = { type: value.type, readable: true }
        } catch (error) {
          if (selectedByKey.has(key)) cells[definition.id] = formulaUnavailable(error)
        }
      }
      result.push({ ...row, cells })
    }
    return result
  }

  /**
   * Whether this request may carry cell tokens at all. Every condition is necessary: value writes
   * exist only in `schema` mode, only for a proven human (the cell write refuses agent and chat
   * sources), and only on a Board (a cell is addressed by its Board membership).
   */
  private tokensApplicable(input: RunBoardQueryInput, fields: ProjectionFieldResolution): boolean {
    return (
      input.query.projection !== undefined &&
      this.mode === 'schema' &&
      input.principal.requesterKind === 'human' &&
      input.query.scope.board_id !== null &&
      boardQueryTokenFields(fields.fields).length > 0
    )
  }

  /**
   * Kanban move inputs for each row — `board_membership_id` and `membership_version` — or `null`.
   *
   * Only for a Board-scoped projected query that asked for them, and only from the row statement's
   * own membership join: nothing is read here. Independent of the value-revision fence, since a move
   * compares membership versions. There is no view context in a `BoardQuery`, so no view order
   * token (`expected_order_version`) is produced. If the join's answer is not well formed for every
   * row, no row gets inputs: a partial set would let a client move one card on a guessed version.
   */
  private membershipInputs(
    input: RunBoardQueryInput,
    page: {
      readonly rows: readonly unknown[]
      readonly row_membership_ids?: readonly string[]
      readonly row_membership_versions?: readonly string[]
    }
  ): { board_membership_id: string; membership_version: string }[] | null {
    if (input.query.projection?.include_membership !== true) return null
    if (input.query.scope.board_id === null) return null
    const ids = page.row_membership_ids
    const versions = page.row_membership_versions
    if (
      ids === undefined ||
      versions === undefined ||
      ids.length !== page.rows.length ||
      versions.length !== page.rows.length ||
      ids.some((id) => !UUID_PATTERN.test(id)) ||
      versions.some((version) => !MEMBERSHIP_VERSION_PATTERN.test(version))
    ) {
      console.warn(
        '[BoardQueryService] membership inputs unavailable; rows returned without them',
        {
          board_id: input.query.scope.board_id,
        }
      )
      return null
    }
    return ids.map((id, index) => ({
      board_membership_id: id,
      membership_version: versions[index]!,
    }))
  }

  /**
   * Read the page's cell tokens in the caller's snapshot, or `null` for "no tokens on this page".
   * Never throws: a failed fence or a failed read is a page without tokens, and the rows stand.
   */
  private async readCellTokens(
    transaction: Transaction<Database>,
    input: RunBoardQueryInput,
    fields: ProjectionFieldResolution,
    rows: readonly Record<string, unknown>[],
    membershipIds: readonly string[] | undefined
  ): Promise<BoardQueryCellTokenMap | null> {
    if (!this.tokensApplicable(input, fields)) return null
    // Every row must carry the membership its own read joined; otherwise no row gets a token.
    if (
      membershipIds === undefined ||
      membershipIds.length !== rows.length ||
      membershipIds.some((id) => !UUID_PATTERN.test(id))
    ) {
      return null
    }
    // No rows, no tokens: `writable` then stays absent too, since it only means "this page carries a
    // token to write against". Nothing is read, fenced or cached for an empty page.
    if (rows.length === 0) return null
    // A recent failure is trusted briefly: no savepoint, no census, no read.
    if (this.valueRevisionFenceNegativeCached) return null
    const cached = this.valueRevisionFenceCached
    if (!cached) this.valueRevisionFencePassedAt = null
    let passedNow = false
    let fenceRan = false
    try {
      const read = await executeBoardQueryCellTokens(
        transaction,
        {
          tenantId: input.tenantId,
          boardId: input.query.scope.board_id,
          fields: fields.fields,
          rows: rows.map((row, index) => ({
            object_ref_id: String(row.object_ref_id),
            board_membership_id: membershipIds[index]!,
          })),
        },
        {
          fence: cached
            ? null
            : async (executor) => {
                fenceRan = true
                passedNow = await this.valueRevisionFence(executor)
                return passedNow
              },
        }
      )
      if (fenceRan) {
        this.valueRevisionFenceFailedAt = passedNow ? null : this.now()
      }
      if (read.state === 'read') {
        if (passedNow) this.valueRevisionFencePassedAt = this.now()
        return read.tokens
      }
      if (read.state === 'failed') {
        // A 42703 means the column the fence vouched for is gone: drop the kept pass at once.
        if (read.undefinedColumn) this.valueRevisionFencePassedAt = null
        // No values and no row data: only the Board and the failure class.
        console.warn('[BoardQueryService] cell tokens unavailable; rows returned without them', {
          board_id: input.query.scope.board_id,
          error: read.error instanceof Error ? read.error.name : 'unknown',
          sqlstate: (read.error as { code?: unknown } | null)?.code ?? null,
        })
      }
      return null
    } catch (error) {
      this.valueRevisionFencePassedAt = null
      console.warn('[BoardQueryService] cell tokens unavailable; rows returned without them', {
        board_id: input.query.scope.board_id,
        error: error instanceof Error ? error.name : 'unknown',
        sqlstate: (error as { code?: unknown } | null)?.code ?? null,
      })
      return null
    }
  }

  /** Definitions for the grouping field and every metric field; empty when neither is requested. */
  private loadMetricFields(
    definitions: readonly FieldDefinitionRow[],
    query: BoardQuery,
    entityType: ActiveEntityType
  ): readonly BoardQueryMetricField[] {
    const requested: BoardQueryRuntimeFieldRef[] = []
    if (query.grouping !== undefined) {
      requested.push(query.grouping.field)
      if (query.grouping.subgroup !== undefined) requested.push(query.grouping.subgroup.field)
    }
    for (const metric of query.metrics ?? []) {
      if (metric.field !== null) requested.push(metric.field)
    }
    const fields = this.loadRuntimeFields(
      definitions,
      query,
      requested,
      'A requested metric or grouping field is unavailable in the authenticated Board schema.',
      entityType
    )
    return fields.map(({ retired: _retired, ...field }) => field)
  }

  private loadRelationGroupingField(
    definitions: readonly FieldDefinitionRow[],
    query: BoardQuery,
    entityType: ActiveEntityType
  ): BoardQueryMetricField | null {
    const ref = query.projection?.relation_grouping
    if (ref === undefined) return null
    const [field] = this.loadRuntimeFields(
      definitions,
      query,
      [ref],
      'The requested relation grouping field is unavailable in the authenticated Board schema.',
      entityType
    )
    if (field?.scope !== 'object' || field.field_type !== 'relation') {
      throw new BoardQueryCompileError(
        'field_type_mismatch',
        'Relation grouping requires a readable object-scoped relation field.',
        ref.field_id
      )
    }
    return field
  }

  /** Resolve relation memberships for this projected page under the existing query snapshot. */
  private async readRelationGrouping(
    transaction: Transaction<Database>,
    tenantId: string,
    field: BoardQueryMetricField,
    rows: readonly Record<string, unknown>[]
  ): Promise<{
    readonly grouping: BoardQueryRelationGrouping
    readonly rowKeys: ReadonlyMap<string, readonly (string | null)[]>
  }> {
    const pageObjectRefIds = [...new Set(rows.map((row) => String(row.object_ref_id)))]
    const activeTypes = await transaction
      .selectFrom('entity_type_definition')
      .select(['id', 'key', 'entity_kind', 'backing_object_type', 'status', 'archived_at'])
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'active')
      .where('archived_at', 'is', null)
      .execute()
    const activeCustomTypeIds = activeTypes
      .filter((type) => type.entity_kind === 'custom')
      .map((type) => type.id)
    const activeNativeObjectTypes = activeTypes
      .filter((type) => type.entity_kind === 'system' && type.backing_object_type !== null)
      .map((type) => type.backing_object_type!)
    const allowedTypeKeys = boardRelationTargetEntityTypeKeys(field.config_json)
    const allowedTypes =
      allowedTypeKeys === null
        ? null
        : activeTypes.filter((type) => allowedTypeKeys.includes(type.key))
    const allowedNativeTypes =
      allowedTypes?.flatMap((type) =>
        type.entity_kind === 'system' && type.backing_object_type !== null
          ? [type.backing_object_type]
          : []
      ) ?? []
    const allowedCustomTypeIds =
      allowedTypes?.filter((type) => type.entity_kind === 'custom').map((type) => type.id) ?? []

    const targetQuery = () => {
      let query = transaction
        .selectFrom('object_relationship as edge')
        .innerJoin('object_ref as target', (join) =>
          join
            .onRef('target.id', '=', 'edge.target_object_ref_id')
            .onRef('target.tenant_id', '=', 'edge.tenant_id')
        )
        .where('edge.tenant_id', '=', tenantId)
        .where('target.tenant_id', '=', tenantId)
        .where('edge.entity_field_definition_id', '=', field.id)
        .where('edge.relationship_type', '=', BOARD_FIELD_RELATION_TYPE_KEY)
        .where('edge.is_active', '=', true)
        .where('edge.valid_to', 'is', null)
        .where('target.deleted_at', 'is', null)
        .where(
          sql<boolean>`(target.object_type <> 'contact' OR EXISTS (
            SELECT 1 FROM public.contact p
            WHERE p.tenant_id = ${tenantId}::uuid
              AND p.id = target.object_id
              AND ${activeContactPredicate('p')}
          ))`
        )
      if (activeNativeObjectTypes.length === 0 && activeCustomTypeIds.length === 0) {
        query = query.where(sql<boolean>`false`)
      } else if (activeCustomTypeIds.length === 0) {
        query = query.where('target.object_type', 'in', activeNativeObjectTypes)
      } else if (activeNativeObjectTypes.length === 0) {
        query = query.where((eb) =>
          eb.and([
            eb('target.object_type', '=', BOARD_CUSTOM_RECORD_OBJECT_TYPE),
            eb('target.entity_type_definition_id', 'in', activeCustomTypeIds),
          ])
        )
      } else {
        query = query.where((eb) =>
          eb.or([
            eb('target.object_type', 'in', activeNativeObjectTypes),
            eb.and([
              eb('target.object_type', '=', BOARD_CUSTOM_RECORD_OBJECT_TYPE),
              eb('target.entity_type_definition_id', 'in', activeCustomTypeIds),
            ]),
          ])
        )
      }
      if (allowedTypeKeys !== null) {
        if (allowedNativeTypes.length === 0 && allowedCustomTypeIds.length === 0) {
          query = query.where(sql<boolean>`false`)
        } else if (allowedNativeTypes.length === 0) {
          query = query.where((eb) =>
            eb.and([
              eb('target.object_type', '=', BOARD_CUSTOM_RECORD_OBJECT_TYPE),
              eb('target.entity_type_definition_id', 'in', allowedCustomTypeIds),
            ])
          )
        } else if (allowedCustomTypeIds.length === 0) {
          query = query.where('target.object_type', 'in', allowedNativeTypes)
        } else {
          query = query.where((eb) =>
            eb.or([
              eb('target.object_type', 'in', allowedNativeTypes),
              eb.and([
                eb('target.object_type', '=', BOARD_CUSTOM_RECORD_OBJECT_TYPE),
                eb('target.entity_type_definition_id', 'in', allowedCustomTypeIds),
              ]),
            ])
          )
        }
      }
      return query
    }

    const pageTargetQuery = () =>
      pageObjectRefIds.length === 0
        ? targetQuery().where(sql<boolean>`false`)
        : targetQuery().where('edge.source_object_ref_id', 'in', pageObjectRefIds)
    const targetTotal =
      pageObjectRefIds.length === 0
        ? { count: '0' }
        : await pageTargetQuery()
            .select(
              sql<string>`count(distinct (target.object_type, target.object_id))::text`.as('count')
            )
            .executeTakeFirst()
    const groupTotal = Number(targetTotal?.count ?? 0)
    const candidateTargets =
      pageObjectRefIds.length === 0
        ? []
        : await pageTargetQuery()
            .select(['target.object_type', 'target.object_id'])
            .distinct()
            .orderBy('target.object_type', 'asc')
            .orderBy('target.object_id', 'asc')
            .limit(BOARD_QUERY_RELATION_GROUP_LIMIT_V1 + 1)
            .execute()
    const targetSourceRows =
      pageObjectRefIds.length === 0
        ? []
        : await pageTargetQuery().select('edge.source_object_ref_id').distinct().execute()
    const targetSourceIds = new Set(targetSourceRows.map((edge) => edge.source_object_ref_id))
    const unassignedSources = pageObjectRefIds.filter((id) => !targetSourceIds.has(id))
    const pageGroupTotal = groupTotal + (unassignedSources.length > 0 ? 1 : 0)
    const groupLimitOverflow = pageGroupTotal > BOARD_QUERY_RELATION_GROUP_LIMIT_V1

    // Candidate enumeration is bounded. The count above remains exact even when the label list is
    // truncated; one reserved slot names the overflow bucket in the UI.
    const candidates = candidateTargets
      .map((target) => ({
        key: JSON.stringify([target.object_type, target.object_id]),
        object_type: target.object_type,
        object_id: target.object_id,
        label: target.object_id,
        kind: 'record' as const,
      }))
      .filter((target, index, list) => list.findIndex((item) => item.key === target.key) === index)
    const labelByKey = await this.readRelationTargetLabels(transaction, tenantId, candidates)
    for (const candidate of candidates)
      candidate.label = labelByKey.get(candidate.key) ?? candidate.object_id
    const orderedCandidates = candidates.sort(
      (left, right) =>
        left.label.localeCompare(right.label, 'en') || left.key.localeCompare(right.key)
    )
    const unassignedGroup: BoardQueryRelationGroup | null =
      unassignedSources.length > 0 ? { kind: 'unassigned', key: null, label: 'Unassigned' } : null
    const actualGroupSlots = groupLimitOverflow
      ? BOARD_QUERY_RELATION_GROUP_LIMIT_V1 - 1
      : BOARD_QUERY_RELATION_GROUP_LIMIT_V1
    const visibleCandidates = orderedCandidates.slice(
      0,
      Math.max(0, actualGroupSlots - (unassignedGroup ? 1 : 0))
    )
    const visibleCandidateKeys = new Set(visibleCandidates.map((target) => target.key))
    const overflowGroup: BoardQueryRelationGroup = {
      kind: 'overflow',
      key: BOARD_QUERY_RELATION_OVERFLOW_KEY_V1,
      label: 'More related records',
    }
    const groups: BoardQueryRelationGroup[] = [
      ...(unassignedGroup ? [unassignedGroup] : []),
      ...visibleCandidates.map((target) => ({
        kind: 'record' as const,
        key: target.key,
        label: target.label,
      })),
      ...(groupLimitOverflow ? [overflowGroup] : []),
    ]

    const visibleTargetRows =
      visibleCandidates.length === 0 || pageObjectRefIds.length === 0
        ? []
        : await pageTargetQuery()
            .select(['edge.source_object_ref_id', 'target.object_type', 'target.object_id'])
            .where(
              sql<boolean>`(target.object_type, target.object_id) IN (${sql.join(
                visibleCandidates.map(
                  (candidate) => sql`(${candidate.object_type}, ${candidate.object_id})`
                )
              )})`
            )
            .distinct()
            .execute()
    const overflowSourceRows =
      !groupLimitOverflow || visibleCandidates.length === 0 || pageObjectRefIds.length === 0
        ? []
        : await pageTargetQuery()
            .select('edge.source_object_ref_id')
            .where(
              sql<boolean>`(target.object_type, target.object_id) NOT IN (${sql.join(
                visibleCandidates.map(
                  (candidate) => sql`(${candidate.object_type}, ${candidate.object_id})`
                )
              )})`
            )
            .distinct()
            .execute()
    const overflowSourceIds = new Set(overflowSourceRows.map((edge) => edge.source_object_ref_id))
    const rowKeys = new Map<string, readonly (string | null)[]>()
    for (const sourceId of pageObjectRefIds) {
      if (unassignedSources.includes(sourceId)) {
        rowKeys.set(sourceId, [null])
        continue
      }
      const sourceRows = visibleTargetRows.filter((edge) => edge.source_object_ref_id === sourceId)
      const visibleKeys = sourceRows
        .map((edge) => JSON.stringify([edge.object_type, edge.object_id]))
        .filter((key) => visibleCandidateKeys.has(key))
      const distinctVisibleKeys = [...new Set(visibleKeys)]
      if (groupLimitOverflow && overflowSourceIds.has(sourceId)) {
        distinctVisibleKeys.push(BOARD_QUERY_RELATION_OVERFLOW_KEY_V1)
      }
      rowKeys.set(sourceId, distinctVisibleKeys)
    }

    return {
      grouping: {
        field: { scope: field.scope, field_id: field.id },
        field_key: field.key,
        name: field.name,
        groups,
        group_total: String(pageGroupTotal),
        groups_has_more:
          pageGroupTotal > groups.filter((group) => group.kind !== 'overflow').length,
      },
      rowKeys,
    }
  }

  private async readRelationTargetLabels(
    transaction: Transaction<Database>,
    tenantId: string,
    targets: readonly {
      readonly key: string
      readonly object_type: string
      readonly object_id: string
    }[]
  ): Promise<ReadonlyMap<string, string>> {
    const labels = new Map<string, string>()
    const idsByType = new Map<string, string[]>()
    for (const target of targets) {
      const ids = idsByType.get(target.object_type) ?? []
      ids.push(target.object_id)
      idsByType.set(target.object_type, ids)
    }
    const adapters = new Map(
      BOARD_NATIVE_ENTITY_ADAPTERS_V1.map((adapter) => [adapter.object_type, adapter])
    )
    for (const [objectType, ids] of idsByType) {
      if (objectType === BOARD_CUSTOM_RECORD_OBJECT_TYPE) {
        const records = await transaction
          .selectFrom('custom_entity_record as record')
          .innerJoin('entity_type_definition as type', (join) =>
            join
              .onRef('type.id', '=', 'record.entity_type_id')
              .onRef('type.tenant_id', '=', 'record.tenant_id')
          )
          .select(['record.id as object_id', 'record.title as label'])
          .where('record.tenant_id', '=', tenantId)
          .where('record.id', 'in', ids)
          .where('record.archived_at', 'is', null)
          .where('type.status', '=', 'active')
          .where('type.archived_at', 'is', null)
          .where('type.entity_kind', '=', 'custom')
          .execute()
        for (const record of records) {
          const key = JSON.stringify([objectType, record.object_id])
          if (record.label.trim()) labels.set(key, record.label.trim())
        }
        continue
      }
      if (objectType === 'contact') {
        const contacts = await sql<{
          id: string
          title_before: string | null
          first_name: string
          last_name: string
          title_after: string | null
          nickname: string | null
          contacts: Record<string, unknown> | null
        }>`SELECT p.id::text AS id, p.title_before, p.first_name, p.last_name,
                  p.title_after, p.nickname, p.contacts
           FROM public.contact p
           WHERE p.tenant_id = ${tenantId}::uuid
             AND p.id::text = ANY(${ids}::text[])
             AND ${activeContactPredicate('p')}`.execute(transaction)
        for (const contact of contacts.rows) {
          const label = resolveBoardNativeContactDisplayTitle(contact)
          if (label) labels.set(JSON.stringify([objectType, contact.id]), label)
        }
        continue
      }
      const adapter = adapters.get(objectType)
      if (!adapter) continue
      const title = sql.ref(`target.${adapter.title_column}`)
      const fallback = adapter.title_fallback_column
        ? sql`NULLIF(BTRIM(${sql.ref(`target.${adapter.title_fallback_column}`)}::text), '')`
        : sql`NULL::text`
      const result = await sql<{ object_id: string; label: string | null }>`
        SELECT target.id::text AS object_id,
          COALESCE(NULLIF(BTRIM(${title}::text), ''), ${fallback}) AS label
        FROM ${sql.id('public', adapter.backing_table)} AS target
        WHERE target.tenant_id = ${tenantId}::uuid
          AND target.id::text = ANY(${ids}::text[])
      `.execute(transaction)
      for (const row of result.rows) {
        if (row.label?.trim())
          labels.set(JSON.stringify([objectType, row.object_id]), row.label.trim())
      }
    }
    return labels
  }

  private async loadEpoch(executor: Executor, tenantId: string): Promise<string> {
    let epoch: string | null
    try {
      epoch = await readBoardQueryEpoch(executor, tenantId)
    } catch {
      throw new BoardQueryUnavailableError(
        'Board query epoch storage is unavailable; the query cannot run safely.'
      )
    }
    if (epoch === null || !/^[1-9]\d*$/.test(epoch)) {
      throw new BoardQueryUnavailableError(
        'Board query epoch state is unavailable for the authenticated tenant.'
      )
    }
    return epoch
  }

  private async loadSnapshotState(
    executor: Executor,
    tenantId: string,
    query: BoardQuery,
    entityType: ActiveEntityType
  ): Promise<SnapshotState> {
    const epoch = await this.loadEpoch(executor, tenantId)

    const systemView =
      query.scope.board_id === null
        ? undefined
        : await executor
            .selectFrom('board_view')
            .select(['id', 'version'])
            .where('tenant_id', '=', tenantId)
            .where('board_id', '=', query.scope.board_id)
            .where('key', '=', 'legacy-kanban')
            .where('is_system', '=', true)
            .executeTakeFirst()

    return {
      schemaRevision: String(entityType?.schema_version ?? 0),
      viewId: systemView?.id ?? null,
      viewRevision: systemView === undefined ? null : String(systemView.version),
      epoch,
    }
  }

  /**
   * A Board-scoped cursor fences on `dataDigest` (the rows its page sequence walks) instead of the
   * tenant-wide epoch, which every write in the tenant advances; a boardless one keeps the epoch.
   */
  private cursorFence(
    input: RunBoardQueryInput,
    fingerprint: string,
    snapshot: SnapshotState,
    windowAnchor: string,
    dataDigest: string | null,
    groupingKey: string | null
  ): BoardQueryCursorFence {
    const digestFenced = input.query.scope.board_id !== null
    return {
      tenant_id: input.tenantId,
      principal_id: input.principal.id,
      tenant_role: input.principal.tenantRole,
      is_platform_admin: input.principal.isPlatformAdmin,
      board_id: input.query.scope.board_id,
      query_fingerprint: fingerprint,
      schema_revision: snapshot.schemaRevision,
      view_id: snapshot.viewId,
      view_revision: snapshot.viewRevision,
      access_epoch: digestFenced ? null : snapshot.epoch,
      data_epoch: digestFenced ? null : snapshot.epoch,
      data_digest: digestFenced ? dataDigest : null,
      window_anchor: windowAnchor,
      grouping_key: groupingKey,
    }
  }

  private cursorClaims(
    fence: BoardQueryCursorFence,
    pageState: BoardQueryValidatedPageState,
    issuedAtMs: number,
    expiresAtMs: number
  ): BoardQueryCursorClaims {
    return {
      version: 1,
      ...fence,
      issued_at_ms: issuedAtMs,
      expires_at_ms: expiresAtMs,
      page_state: { ...pageState, sort_values: [...pageState.sort_values] },
    }
  }

  private async compileContentFilter(
    executor: Executor,
    input: { tenantId: string; entityTypeKey: string; filter: BoardQueryFilter },
    objectRefIds: readonly string[] | null
  ) {
    const { tenantId, entityTypeKey, filter } = input
    const query: BoardQuery = {
      scope: { entity_type_key: entityTypeKey, board_id: null },
      filter,
      sort: [],
    }
    const entityType = await this.loadActiveEntityType(executor, tenantId, entityTypeKey)
    const definitions = await this.loadFieldDefinitions(executor, tenantId, entityType)
    const customEntity = this.customEntityForQuery(query, entityType, definitions)
    const customFields = this.loadCustomFields(definitions, query)
    return compileBoardContentMatch(executor, {
      tenantId,
      query,
      customEntity,
      customFields,
      objectRefIds,
    })
  }

  async matchContentFilter(
    executor: Executor,
    input: {
      tenantId: string
      entityTypeKey: string
      filter: BoardQueryFilter
      objectRefIds: readonly string[] | null
    }
  ): Promise<string[]> {
    if (input.objectRefIds?.length === 0) return []
    const statement = await this.compileContentFilter(executor, input, input.objectRefIds)
    const rows = await statement.execute()
    return rows.map((row) => row.object_ref_id)
  }

  async contentFilterError(
    executor: Executor,
    input: { tenantId: string; entityTypeKey: string; filter: BoardQueryFilter }
  ): Promise<{ code: string; message: string } | null> {
    try {
      const statement = await this.compileContentFilter(executor, input, null)
      statement.compile()
      return null
    } catch (error) {
      if (error instanceof BoardQueryCompileError) {
        return { code: error.code, message: error.message }
      }
      throw error
    }
  }

  private async loadViewerClock(
    executor: Executor,
    tenantId: string,
    principalId: string,
    asOf: string
  ) {
    const profile = await executor
      .selectFrom('user_profiles')
      .select(['id', 'timezone'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', principalId)
      .executeTakeFirst()
    return {
      asOf,
      timezone: isValidTimeZone(profile?.timezone) ? profile.timezone : DEFAULT_TIME_ZONE,
      profileId: profile?.id ?? null,
    }
  }

  /** Called after saved-view access and schema validation, in the same list transaction. */
  async countSavedTaskViews(
    transaction: Transaction<Database>,
    input: {
      readonly tenantId: string
      readonly principal: BoardQueryPrincipalContext
      readonly views: readonly { readonly id: string; readonly query: BoardViewQuery }[]
    }
  ): Promise<ReadonlyMap<string, number>> {
    const { tenantId, principal, views } = input
    const entityType = await this.loadActiveEntityType(transaction, tenantId, 'task')
    const definitions = await this.loadFieldDefinitions(transaction, tenantId, entityType)
    const viewerClock = await this.loadViewerClock(
      transaction,
      tenantId,
      principal.id,
      new Date(this.now()).toISOString()
    )
    const counts = new Map<string, number>()
    for (const { id, query: { scope, filter, sort } } of views) {
      // Facets and presentation fields do not affect the matching population.
      const query = { scope, filter, sort }
      const { total } = await executeBoardTaskQueryCounts(transaction, {
        tenantId,
        principalId: principal.id,
        query,
        customFields: this.loadCustomFields(definitions, query),
        viewerClock,
        excludeNoAi: principal.requesterKind === 'agent',
      })
      counts.set(id, total)
    }
    return counts
  }

  async runQuery(input: RunBoardQueryInput): Promise<BoardQueryResultResponse> {
    this.assertQueryReadEnabled()
    const base = {
      mode: this.mode,
      entity_type_key: input.query.scope.entity_type_key,
      board_id: input.query.scope.board_id,
    }
    const nowMs = this.now()
    const cursorPageSize = input.cursorPageSize ?? input.page?.limit ?? BOARD_QUERY_PAGE_SIZE_DEFAULT_V1

    // A tenant created after the BRD3 migrations holds no native entity types until this runs. It
    // writes, so it runs on the root handle and commits its own short transaction BEFORE the
    // read-only snapshot below opens -- never inside it, where the insert would be refused and the
    // snapshot would not see its rows. It never throws: on failure the query reads exactly what it
    // read before the seed existed. Gated like readSchema and BoardService.create: in `legacy`
    // nothing is seeded (and assertQueryReadEnabled has already refused the read there).
    if (this.mode === 'read_only' || this.mode === 'schema') {
      await this.nativeEntityTypes.ensure(this.db, input.tenantId)
    }

    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (transaction) => {
        if (!(await hasBoardEntitySchemaStorage(transaction))) {
          const absent = {
            ...base,
            storage_present: false,
            rows: [],
            has_more: false,
            next_cursor: null,
            page_size: 0,
          }
          return input.query.projection === undefined
            ? absent
            : { ...absent, row_mode: 'projected' as const, fields: [] }
        }

        let secret: Buffer
        try {
          secret = this.cursorSecret()
          assertBoardQueryCursorSecret(secret)
        } catch (error) {
          if (error instanceof BoardQueryCursorConfigurationError) throw error
          throw new BoardQueryCursorConfigurationError()
        }

        const token = input.page?.cursor ?? null
        const priorClaims = token === null ? null : decodeBoardQueryCursor(token, secret, nowMs)
        const windowAnchor = priorClaims?.window_anchor ?? new Date(nowMs).toISOString()
        const entityType = await this.loadActiveEntityType(
          transaction,
          input.tenantId,
          input.query.scope.entity_type_key
        )
        await this.assertBoardEntityBinding(transaction, input.tenantId, input.query, entityType)
        const snapshot = await this.loadSnapshotState(
          transaction,
          input.tenantId,
          input.query,
          entityType
        )
        const definitions = await this.loadFieldDefinitions(transaction, input.tenantId, entityType)
        const customEntity = this.customEntityForQuery(input.query, entityType, definitions)
        const isTaskQuery = input.query.scope.entity_type_key === 'task' && customEntity === undefined
        if (!isTaskQuery && input.query.facets !== undefined) {
          throw new BoardQueryCompileError(
            'entity_type_not_supported',
            'Facets are available for Task queries.',
            input.query.scope.entity_type_key
          )
        }
        const usesViewerClock =
          isTaskQuery ||
          hasRelativeDate(input.query.filter) ||
          input.query.metrics?.some((metric) => hasRelativeDate(metric.filter))
        const viewerClock = usesViewerClock
          ? await this.loadViewerClock(transaction, input.tenantId, input.principal.id, windowAnchor)
          : { asOf: windowAnchor, timezone: DEFAULT_TIME_ZONE, profileId: null }
        const excludeNoAi = input.principal.requesterKind === 'agent'
        // Board-scoped generic records still need the exact included membership that authorizes a
        // row; boardless object queries instead use the tenant/type binding in the custom adapter.
        // Membership-scoped definitions remain unavailable without a Board binding.
        const customFields = this.loadCustomFields(definitions, input.query)
        const projection = this.loadProjectionFields(definitions, input.query, entityType)
        const projectionFields = projection.fields
        const relationGroupingField = this.loadRelationGroupingField(
          definitions,
          input.query,
          entityType
        )
        const groupPage = input.page?.group
        const wantsGrouping = input.query.grouping !== undefined || input.query.metrics !== undefined
        // A group page needs the grouping's fields to resolve its lane, but computes no metrics.
        const wantsMetrics = wantsGrouping && groupPage === undefined
        const metricFields = wantsGrouping
          ? this.loadMetricFields(definitions, input.query, entityType)
          : []
        const metricsInput = {
          tenantId: input.tenantId,
          principalId: input.principal.id,
          query: input.query,
          customFields,
          customEntity,
          metricFields,
          viewerClock,
          excludeNoAi,
        }
        // Validate the metric request before any row work; a bad metric is a 400, not a partial.
        if (wantsMetrics) compileBoardQueryMetrics(transaction, metricsInput)
        const group =
          groupPage === undefined
            ? undefined
            : resolveBoardQueryGroupScope(metricsInput, groupPage.key)
        const groupingKey = groupPage === undefined ? null : JSON.stringify([groupPage.key])
        const fingerprint = boardQueryFingerprint(
          input.tenantId,
          input.query,
          cursorPageSize,
          projectionFields,
          viewerClock,
          excludeNoAi
        )
        const walkInput = {
          tenantId: input.tenantId,
          principalId: input.principal.id,
          query: input.query,
          customFields,
          customEntity,
          projectionFields,
          viewerClock,
          excludeNoAi,
          ...(group === undefined ? {} : { group }),
          page: { limit: input.page?.limit, page_state: null, cursorPageSize },
        }
        // Read once per request, in this snapshot, and only when a cursor is checked or issued.
        let dataDigest: string | null = null
        const fenceNow = async () => {
          if (input.query.scope.board_id !== null && dataDigest === null) {
            dataDigest = await executeBoardQueryDigest(transaction, walkInput)
          }
          return this.cursorFence(input, fingerprint, snapshot, windowAnchor, dataDigest, groupingKey)
        }
        const pageState =
          priorClaims === null ? null : assertBoardQueryCursorFence(priorClaims, await fenceNow())
        const pageInput = {
          ...walkInput,
          page: { limit: input.page?.limit, page_state: pageState, cursorPageSize },
        }
        // No filter values or row data are logged: only the Board and the failure class.
        const onMetricsFailure = (error: unknown) =>
          console.warn('[BoardQueryService] metrics unavailable; rows returned without them', {
            board_id: input.query.scope.board_id,
            error: error instanceof Error ? error.name : 'unknown',
            // SQLSTATE only (e.g. 57014 cancel, 55P03 lock timeout): no message, no values.
            sqlstate: (error as { code?: unknown } | null)?.code ?? null,
          })
        // A sorted or filtered projected page with metrics reads both from one statement over one
        // eligible set; the page still returns when the metrics fail (the section is then
        // `unavailable`).
        const combined = group === undefined && boardQueryPageSharesEligibleSet(input.query)
          ? await executeBoardQueryWithMetrics(transaction, pageInput, metricsInput, {
              onFailure: onMetricsFailure,
              // Not the metrics timing out: the combined statement failed where the separate
              // statements need not, so it is an error, and the separate statements answered.
              onCombinedFailure: (error: unknown) =>
                console.error(
                  '[BoardQueryService] combined page statement failed; separate statements used',
                  {
                    board_id: input.query.scope.board_id,
                    error: error instanceof Error ? error.name : 'unknown',
                    sqlstate: (error as { code?: unknown } | null)?.code ?? null,
                  }
                ),
            })
          : null
        const page = combined?.page ?? (await executeBoardQuery(transaction, pageInput))
        const taskCounts = isTaskQuery && group === undefined
          ? await executeBoardTaskQueryCounts(transaction, pageInput)
          : undefined
        const projectedRows = await this.projectComputedCells(
          transaction,
          input.tenantId,
          input.query,
          definitions,
          projectionFields,
          page
        )
        // Test classification is an exact tenant/backing-record annotation, never a row filter.
        // Projected rows expose record_id; object_ref_id is a different, Board-local read handle.
        const markerObjectType = entityType?.entity_kind === 'custom'
          ? BOARD_CUSTOM_RECORD_OBJECT_TYPE
          : entityType?.backing_object_type ?? input.query.scope.entity_type_key
        const markedRows = await applyTestObjectMarkers(
          transaction, input.tenantId, projectedRows,
          row => `${markerObjectType}:${String(row.id ?? row.record_id ?? '')}`
        )
        const relationGrouping =
          relationGroupingField === null
            ? null
            : await this.readRelationGrouping(
                transaction,
                input.tenantId,
                relationGroupingField,
                page.rows
              )

        // Cell tokens in the same snapshot as the rows, for exactly these rows; `null` = none.
        const cellTokens =
          input.query.projection === undefined
            ? null
            : await this.readCellTokens(
                transaction,
                input,
                projection,
                page.rows,
                page.row_membership_ids
              )

        const membershipInputs = this.membershipInputs(input, page)

        // Full-set metrics in the same snapshot, independent of the row page and its cursor.
        const metrics =
          combined !== null
            ? combined.metrics
            : wantsMetrics
              ? await executeBoardQueryMetrics(transaction, metricsInput, {
                  isolateFailure: true,
                  onFailure: onMetricsFailure,
                })
              : null

        const issuedAtMs = priorClaims?.issued_at_ms ?? nowMs
        const expiresAtMs = priorClaims?.expires_at_ms ?? nowMs + BOARD_QUERY_CURSOR_TTL_MS
        const nextCursor =
          page.next_page_state === null
            ? null
            : encodeBoardQueryCursor(
                this.cursorClaims(await fenceNow(), page.next_page_state, issuedAtMs, expiresAtMs),
                secret
              )

        const rowResponse = {
          ...base,
          ...taskCounts,
          storage_present: true,
          // Test annotations preserve the compiler's complete row set and order. Each row may
          // additionally carry the membership its own read joined
          // (the cell write's and the move's key), its version (the move's object version) and/or
          // its cell tokens.
          rows:
            cellTokens === null && membershipInputs === null && relationGrouping === null
              ? [...markedRows]
              : markedRows.map((row, index) => ({
                  ...row,
                  ...(membershipInputs === null ? {} : membershipInputs[index]),
                  ...(cellTokens === null
                    ? {}
                    : {
                        board_membership_id: page.row_membership_ids![index]!,
                        cell_tokens: cellTokens.get(String(row.object_ref_id)) ?? {},
                      }),
                  ...(relationGrouping === null
                    ? {}
                    : {
                        relation_group_keys: [
                          ...(relationGrouping.rowKeys.get(String(row.object_ref_id)) ?? []),
                        ],
                      }),
                })),
          has_more: page.has_more,
          next_cursor: nextCursor,
          page_size: page.page_size,
        }
        // The key is added only when requested, so a rows-only response stays byte-identical.
        const response =
          metrics === null && relationGrouping === null
            ? rowResponse
            : {
                ...rowResponse,
                ...(metrics === null
                  ? {}
                  : { metrics: { ...metrics, as_of: windowAnchor, data_epoch: snapshot.epoch } }),
                ...(relationGrouping === null
                  ? {}
                  : { relation_grouping: relationGrouping.grouping }),
              }
        if (input.query.projection === undefined) return response
        // `writable` is emitted only as `true` (absent = not writable), so a page without tokens
        // carries exactly the field disclosures it always did. A UI hint, never the write gate.
        const fields: BoardQueryProjectedField[] = (page.projection_fields ?? []).map((field) =>
          cellTokens !== null && projection.schemaWritable.has(field.field.field_id)
            ? { ...field, writable: true }
            : field
        )
        return {
          ...response,
          row_mode: 'projected' as const,
          fields,
        }
      })
  }
}

export const boardQueryService = new BoardQueryService()
