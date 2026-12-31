import { auditLogService } from './logging/AuditLogService'
import type { RequestActorContext } from './logging/types'
import { assertOwnsProject } from './work/ownerDecides'
import { createHash, randomUUID } from 'node:crypto'
import { type Kysely, sql, type Transaction } from 'kysely'
import {
  stableStringifyPortable as canonicalJson,
  TASK_WORKFLOW_STATUS_KEYS,
  type BoardEntitySchemaMode,
  type BoardQueryFilter,
} from '@sara/contracts'
import {
  EntitySchemaService,
  type CreateFieldInput,
  type EntitySchemaActor,
  type EntityTypeSchemaResult,
} from './EntitySchemaService'
import { EntityValueService } from './EntityValueService'
import {
  type BoardScopeMode,
  type BoardScopeType,
  type BoardTypeRule,
  type Database,
  getDatabase,
} from '../config/database'
import { env } from '../config/env'
import { OperationError } from '../utils/errors'
import { boardMembershipService } from './BoardMembershipService'
import { boardNativeEntityAdapter } from './BoardNativeEntityAdapters'
import {
  type BoardNativeEntityTypeEnsurerLike,
  boardNativeEntityTypeEnsurer,
  ensureBoardTaskTypeWithinTransaction,
} from './BoardNativeEntityTypeSeed'
import { boardQueryService, bumpBoardQueryEpoch } from './BoardQueryService'
import { getOrCreateUnassignedHatId } from './hat-context'
import { isTestMarker } from './lagebild/semantics'
import { applyTestObjectMarkers } from './TestObjectMarkerService'

export type TaskBoardOwnerType = 'none' | 'initiative' | 'goal'

type DbExecutor = Kysely<Database> | Transaction<Database>

interface TaskBoardRow {
  id: string
  tenant_id: string
  name: string
  description: string | null
  inactivity_days: string
  owner_type: TaskBoardOwnerType
  initiative_id: string | null
  goal_id: string | null
  hat_id: string | null
  primary_entity_type_id: string | null
  type_rule: BoardTypeRule
  /** PostgreSQL int8 is decoded by node-postgres as an exact decimal string. */
  version: string
  archived_at: Date | null
  created_at: Date
  updated_at: Date
}

interface StoredBoardScopeRow {
  id: string
  tenant_id: string
  board_id: string
  scope_type: BoardScopeType
  mode: BoardScopeMode
  scope_object_ref_id: string | null
  filter_json: BoardQueryFilter | null
  include_descendants: boolean
  is_default_creation_context: boolean
  sort_order: number
  created_at: Date
  updated_at: Date
}

interface JoinedBoardScopeRow extends StoredBoardScopeRow {
  scope_object_id: string | null
  entity_type_key: string | null
  backing_object_type: string | null
}

interface ResolvedScopeTarget {
  scopeType: BoardScopeType
  scopeObjectId: string
  objectType: 'initiative' | 'initiative_goal'
  activeHatId: string
  ownerType: Exclude<TaskBoardOwnerType, 'none'>
  initiativeId: string
  goalId: string | null
}

interface ResolvedScope {
  input: NormalizedBoardScopeInput
  target: ResolvedScopeTarget | null
  objectRefId: string | null
}

type NormalizedBoardScopeTarget =
  | { scopeType: 'initiative' | 'goal'; scopeObjectId: string; filter: null }
  | { scopeType: 'filter'; scopeObjectId: null; filter: BoardQueryFilter }

type NormalizedBoardScopeInput = NormalizedBoardScopeTarget & {
  mode: BoardScopeMode
  includeDescendants: boolean
  isDefaultCreationContext: boolean
  sortOrder: number
}

export interface BoardScopePreview {
  keep: string
  add: string
  remove: string
}

class BoardScopePreviewRollback extends Error {
  constructor(readonly result: BoardScopePreview) {
    super('Roll back Board scope preview')
  }
}

interface BoardSummaryActor {
  type: 'user' | 'agent' | 'system'
  id: string
}

interface BoardSummary {
  text: string
  updated_at: string
  version: number
  written_by: { type: 'user' | 'agent'; id: string; label: string | null }
}

interface BoardMilestone {
  id: string
  title: string
  due_date: string | null
  done: number
  total: number
}

export interface TaskBoard {
  id: string
  tenant_id: string
  name: string
  description: string | null
  inactivity_days: number
  owner_type: TaskBoardOwnerType
  owner_company?: { id: string; name: string } | null
  owner_person?: { id: string; label: string } | null
  summary?: BoardSummary | null
  initiative_id: string | null
  initiative_name: string | null
  goal_id: string | null
  goal_title: string | null
  hat_id: string | null
  task_count: number
  archived_at: string | null
  created_at: string
  updated_at: string
  is_test?: boolean
  test_marker_reason?: string
}

export interface CanonicalBoardCapabilities {
  /** Schema and query reads share the Board entity-schema rollout authority. */
  entity_schema_read: boolean
  object_query: boolean
  /** False when the current canonical membership counter cannot count this entity family. */
  object_count: boolean
  /** Saved views are read from the tenant- and Board-qualified board_view_config authority. */
  saved_views: true
}

export interface CanonicalBoard extends Omit<TaskBoard, 'task_count'> {
  is_task_board: boolean
  is_test: boolean
  primary_entity_type_id: string | null
  /**
   * Whether the Board includes every live entry of its primary type (DB-managed `entity_type`
   * scope). `auto` means on for record Boards and off for Task Boards.
   */
  type_rule: BoardTypeRule
  default_view_id: string | null
  version: string
  capabilities: CanonicalBoardCapabilities
  object_count: number | null
  /** Retained only for native Task Boards so existing canonical Task consumers stay compatible. */
  task_count?: number
}

export interface BoardContentSource {
  kind: 'type' | 'filter' | 'manual' | 'combination'
  includes_all_of_type: boolean
  manual_only_count: string
}

interface CanonicalBoardRow extends TaskBoardRow {
  owner_company?: TaskBoard['owner_company']
  owner_person?: TaskBoard['owner_person']
  summary?: BoardSummary | null
  initiative_name?: string | null
  goal_title?: string | null
  task_count?: string | number | null
  primary_entity_kind?: string | null
  primary_entity_backing_type?: string | null
  primary_entity_backing_object_type?: string | null
  default_view_id?: string | null
}

interface BoardPrimaryEntityTypeRow {
  id: string
  key: string
  entity_kind: string
  backing_type: string
  backing_object_type: string | null
  backing_table: string | null
  status: string
  archived_at: Date | null
}

/** Locked active-Board identity needed by transaction-aware Board writers. */
export interface BoardTransactionIdentity {
  readonly id: string
  readonly primary_entity_type_id: string | null
}

export interface TaskBoardTaskContext {
  boardId: string
  ownerType: TaskBoardOwnerType
  projectId: null
  initiativeId: string | null
  goalId: string | null
  hatId: string
}

export interface TaskBoardOwnerOptions {
  initiatives: Array<{
    id: string
    name: string
    hat_id: string
    status: string
  }>
  goals: Array<{
    id: string
    title: string
    initiative_id: string
    initiative_name: string
    hat_id: string
    status: string
  }>
}

export interface BoardScopeInput {
  scopeType: BoardScopeType
  scopeObjectId: string | null
  filter?: BoardQueryFilter | null
  mode: BoardScopeMode
  includeDescendants?: boolean
  isDefaultCreationContext?: boolean
  sortOrder?: number
}

export interface BoardScope {
  id: string
  tenantId: string
  boardId: string
  scopeType: BoardScopeType
  mode: BoardScopeMode
  scopeObjectRefId: string | null
  scopeObjectId: string | null
  filter: BoardQueryFilter | null
  filterError: { code: string; message: string } | null
  includeDescendants: boolean
  isDefaultCreationContext: boolean
  sortOrder: number
  createdAt: string
  updatedAt: string
}

export interface CreateBoardInput {
  tenantId: string
  name: string
  description?: string | null
  primaryEntityTypeId?: string
  typeRule?: BoardTypeRule
  scopes?: BoardScopeInput[]
}

export interface UpdateBoardInput {
  name?: string
  description?: string | null
  inactivityDays?: number
  ownerCompanyId?: string | null
  ownerPersonId?: string | null
  summary?: { text: string; actor: BoardSummaryActor }
  defaultScope?: BoardScopeInput | null
}

export interface LegacyCreateBoardInput {
  tenantId: string
  name: string
  description?: string | null
  ownerType: TaskBoardOwnerType
  initiativeId?: string | null
  goalId?: string | null
}

export interface LegacyUpdateBoardInput {
  name?: string
  description?: string | null
  ownerType?: TaskBoardOwnerType
  initiativeId?: string | null
  goalId?: string | null
}

function canonicalFilterKey(filter: BoardQueryFilter): string {
  return 'filter:' + createHash('sha256').update(canonicalJson(filter)).digest('hex')
}

function storedScopeKey(
  scopeType: BoardScopeType,
  objectRefId: string | null,
  filterJson: BoardQueryFilter | null
): string {
  return scopeType === 'filter' && filterJson
    ? canonicalFilterKey(filterJson)
    : `${scopeType}:${objectRefId}`
}

type BoardScopeWireInput = { mode: BoardScopeMode; sort_order?: number } & (
  | {
      scope_type: 'initiative' | 'goal'
      scope_object_id: string
      include_descendants?: boolean
      is_default_creation_context?: boolean
    }
  | { scope_type: 'filter'; filter: BoardQueryFilter }
)

export function boardScopeInputFromWire(scope: BoardScopeWireInput): BoardScopeInput {
  const common = { mode: scope.mode, sortOrder: scope.sort_order }
  if (scope.scope_type === 'filter') {
    return {
      ...common,
      scopeType: scope.scope_type,
      scopeObjectId: null,
      filter: scope.filter,
      includeDescendants: false,
      isDefaultCreationContext: false,
    }
  }
  return {
    ...common,
    scopeType: scope.scope_type,
    scopeObjectId: scope.scope_object_id,
    filter: null,
    includeDescendants: scope.include_descendants,
    isDefaultCreationContext: scope.is_default_creation_context,
  }
}

function legacyScopeInput(
  ownerType: TaskBoardOwnerType,
  initiativeId?: string | null,
  goalId?: string | null
): BoardScopeInput | null {
  if (ownerType === 'none') return null
  if (ownerType === 'initiative') {
    if (!initiativeId) {
      throw new OperationError(
        'initiative_id is required for initiative task boards',
        'VALIDATION_ERROR',
        400
      )
    }
    return {
      scopeType: 'initiative',
      scopeObjectId: initiativeId,
      mode: 'include',
      isDefaultCreationContext: true,
    }
  }
  if (!goalId) {
    throw new OperationError('goal_id is required for goal task boards', 'VALIDATION_ERROR', 400)
  }
  return {
    scopeType: 'goal',
    scopeObjectId: goalId,
    mode: 'include',
    isDefaultCreationContext: true,
  }
}

export class BoardService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly nativeEntityTypes: BoardNativeEntityTypeEnsurerLike = boardNativeEntityTypeEnsurer,
    private readonly entitySchemaMode: BoardEntitySchemaMode = env.SARA_BOARD_ENTITY_SCHEMA_MODE
  ) {}

  private async hasBoardScopeStorage(executor: DbExecutor): Promise<boolean> {
    const capability = await executor
      .selectNoFrom(
        sql<string | null>`to_regclass('public.board_scope')::text`.as('board_scope_table')
      )
      .executeTakeFirst()
    return Boolean(capability?.board_scope_table)
  }

  private assertLegacyRepresentableScopes(scopes: readonly NormalizedBoardScopeInput[]): void {
    const singleScope = scopes[0]
    if (
      scopes.length > 1 ||
      (singleScope &&
        (!singleScope.isDefaultCreationContext ||
          singleScope.includeDescendants ||
          singleScope.sortOrder !== 0))
    ) {
      throw new OperationError(
        'Canonical multi-scope Board storage is not available',
        'FEATURE_DISABLED',
        409
      )
    }
  }

  private mapBoard(row: CanonicalBoardRow): TaskBoard {
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      name: row.name,
      description: row.description,
      inactivity_days: Number(row.inactivity_days),
      owner_type: row.owner_type,
      owner_company: row.owner_company ?? null,
      owner_person: row.owner_person ?? null,
      summary: row.summary ?? null,
      initiative_id: row.initiative_id,
      initiative_name: row.initiative_name ?? null,
      goal_id: row.goal_id,
      goal_title: row.goal_title ?? null,
      hat_id: row.hat_id,
      task_count: Number(row.task_count ?? 0),
      archived_at: row.archived_at?.toISOString() ?? null,
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    }
  }

  private mapCanonicalBoard(
    row: CanonicalBoardRow,
    measuredObjectCount: number | null
  ): CanonicalBoard {
    const { task_count: _legacyTaskCount, ...legacy } = this.mapBoard(row)
    const isNativeTask =
      row.primary_entity_kind === 'system' &&
      row.primary_entity_backing_type === 'native_table' &&
      row.primary_entity_backing_object_type === 'task'
    const isBoundGenericRecord =
      row.primary_entity_type_id !== null &&
      row.primary_entity_kind === 'custom' &&
      row.primary_entity_backing_type === 'generic_record'
    const schemaReads = this.entitySchemaMode === 'read_only' || this.entitySchemaMode === 'schema'
    const objectCount =
      isNativeTask || (schemaReads && isBoundGenericRecord) ? measuredObjectCount : null
    return {
      ...legacy,
      is_test: isTestMarker(row.name),
      primary_entity_type_id: row.primary_entity_type_id,
      type_rule: row.type_rule,
      is_task_board: isNativeTask,
      default_view_id: row.default_view_id ?? null,
      version: String(row.version),
      capabilities: {
        entity_schema_read: schemaReads && row.primary_entity_type_id !== null,
        // BoardQueryService supports native Tasks and bound generic-record entity types.
        object_query: schemaReads && (isNativeTask || isBoundGenericRecord),
        object_count: objectCount !== null,
        saved_views: true,
      },
      object_count: objectCount,
      ...(isNativeTask && objectCount !== null ? { task_count: objectCount } : {}),
    }
  }

  private mapScope(row: JoinedBoardScopeRow, filterError: BoardScope['filterError']): BoardScope {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      boardId: row.board_id,
      scopeType: row.scope_type,
      mode: row.mode,
      scopeObjectRefId: row.scope_object_ref_id,
      scopeObjectId: row.scope_object_id,
      filter: row.filter_json,
      filterError,
      includeDescendants: row.include_descendants,
      isDefaultCreationContext: row.is_default_creation_context,
      sortOrder: row.sort_order,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }

  private validateScopes(scopes: readonly BoardScopeInput[]): NormalizedBoardScopeInput[] {
    const seen = new Set<string>()
    let defaultCount = 0

    return scopes.map((scope, index) => {
      if (
        scope.scopeType !== 'initiative' &&
        scope.scopeType !== 'goal' &&
        scope.scopeType !== 'filter'
      ) {
        throw new OperationError('Unsupported Board scope type', 'VALIDATION_ERROR', 400)
      }
      if (scope.mode !== 'include' && scope.mode !== 'exclude') {
        throw new OperationError('Board scope mode is invalid', 'VALIDATION_ERROR', 400)
      }
      if (scope.mode === 'exclude' && !boardMembershipService.usesMembershipReads) {
        throw new OperationError(
          'Exclude Board scopes are disabled until membership rollout mode is active',
          'FEATURE_DISABLED',
          503
        )
      }
      let target: NormalizedBoardScopeTarget
      if (scope.scopeType === 'filter') {
        if (!scope.filter) {
          throw new OperationError('Board filter rule requires a filter', 'VALIDATION_ERROR', 400)
        }
        if (scope.includeDescendants || scope.isDefaultCreationContext) {
          throw new OperationError(
            'A Board filter rule cannot include descendants or be the default creation context',
            'VALIDATION_ERROR',
            400
          )
        }
        target = { scopeType: 'filter', scopeObjectId: null, filter: scope.filter }
      } else {
        const scopeObjectId = scope.scopeObjectId?.trim()
        if (!scopeObjectId) {
          throw new OperationError('Board scope object ID is required', 'VALIDATION_ERROR', 400)
        }
        target = { scopeType: scope.scopeType, scopeObjectId, filter: null }
      }
      const key = storedScopeKey(target.scopeType, target.scopeObjectId, target.filter)
      if (seen.has(key)) {
        throw new OperationError('Duplicate Board scope', 'VALIDATION_ERROR', 400)
      }
      seen.add(key)

      const sortOrder = scope.sortOrder ?? index
      if (!Number.isSafeInteger(sortOrder) || sortOrder < 0) {
        throw new OperationError(
          'Board scope sort order must be a non-negative integer',
          'VALIDATION_ERROR',
          400
        )
      }

      const isDefaultCreationContext = scope.isDefaultCreationContext ?? false
      if (scope.mode === 'exclude' && isDefaultCreationContext) {
        throw new OperationError(
          'An exclude scope cannot be the default creation context',
          'VALIDATION_ERROR',
          400
        )
      }
      if (isDefaultCreationContext) defaultCount += 1
      if (defaultCount > 1) {
        throw new OperationError(
          'A Board can have at most one default creation scope',
          'VALIDATION_ERROR',
          400
        )
      }

      return {
        ...target,
        mode: scope.mode,
        includeDescendants: scope.includeDescendants ?? false,
        isDefaultCreationContext,
        sortOrder,
      }
    })
  }

  private async loadBoardRow(
    executor: DbExecutor,
    id: string,
    tenantId: string,
    options: { includeArchived?: boolean; forUpdate?: boolean } = {}
  ): Promise<TaskBoardRow | null> {
    let query = executor
      .selectFrom('task_board')
      .selectAll()
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)

    if (!options.includeArchived) query = query.where('archived_at', 'is', null)
    if (options.forUpdate) query = query.forUpdate()
    return ((await query.executeTakeFirst()) as TaskBoardRow | undefined) ?? null
  }

  private async resolveScopeTarget(
    executor: DbExecutor,
    tenantId: string,
    scope: NormalizedBoardScopeInput
  ): Promise<ResolvedScopeTarget | null> {
    if (scope.scopeType === 'filter') return null
    if (scope.scopeType === 'initiative') {
      const initiative = await executor
        .selectFrom('initiative')
        .select(['id', 'hat_id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', scope.scopeObjectId)
        .where('archived_at', 'is', null)
        .executeTakeFirst()

      if (!initiative) {
        throw new OperationError('Initiative not found for tenant', 'NOT_FOUND', 404)
      }
      return {
        scopeType: 'initiative',
        scopeObjectId: initiative.id,
        objectType: 'initiative',
        activeHatId: initiative.hat_id,
        ownerType: 'initiative',
        initiativeId: initiative.id,
        goalId: null,
      }
    }

    const goal = await executor
      .selectFrom('initiative_goal')
      .select(['id', 'initiative_id', 'hat_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', scope.scopeObjectId)
      .where('archived_at', 'is', null)
      .executeTakeFirst()

    if (!goal) throw new OperationError('Goal not found for tenant', 'NOT_FOUND', 404)
    return {
      scopeType: 'goal',
      scopeObjectId: goal.id,
      objectType: 'initiative_goal',
      activeHatId: goal.hat_id,
      ownerType: 'goal',
      initiativeId: goal.initiative_id,
      goalId: goal.id,
    }
  }

  private async resolveObjectRef(
    executor: DbExecutor,
    tenantId: string,
    target: ResolvedScopeTarget
  ): Promise<string> {
    const objectRef = await executor
      .selectFrom('object_ref')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', target.objectType)
      .where('object_id', '=', target.scopeObjectId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!objectRef) {
      throw new OperationError(
        'Board scope requires an active canonical object reference',
        'CONFLICT',
        409
      )
    }
    return objectRef.id
  }

  private async resolveScopes(
    executor: DbExecutor,
    tenantId: string,
    scopes: readonly NormalizedBoardScopeInput[]
  ): Promise<ResolvedScope[]> {
    const resolved: ResolvedScope[] = []
    for (const input of scopes) {
      const target = await this.resolveScopeTarget(executor, tenantId, input)
      const objectRefId = target ? await this.resolveObjectRef(executor, tenantId, target) : null
      resolved.push({ input, target, objectRefId })
    }
    return resolved
  }

  private async loadStoredScopes(
    executor: DbExecutor,
    boardId: string,
    tenantId: string
  ): Promise<StoredBoardScopeRow[]> {
    return (await executor
      .selectFrom('board_scope')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      // Primary-type scopes are DB-managed.
      .where('scope_type', 'in', ['initiative', 'goal', 'filter'])
      .orderBy('sort_order', 'asc')
      .orderBy('id', 'asc')
      .execute()) as StoredBoardScopeRow[]
  }

  private async clearDefaultScopes(
    executor: Transaction<Database>,
    boardId: string,
    tenantId: string
  ): Promise<void> {
    await executor
      .updateTable('board_scope')
      .set({ is_default_creation_context: false })
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .where('is_default_creation_context', '=', true)
      .execute()
    await bumpBoardQueryEpoch(executor, tenantId)
  }

  private async upsertScope(
    executor: Transaction<Database>,
    boardId: string,
    tenantId: string,
    scope: ResolvedScope,
    existing?: StoredBoardScopeRow
  ): Promise<void> {
    const values = {
      mode: scope.input.mode,
      include_descendants: scope.input.includeDescendants,
      is_default_creation_context: scope.input.isDefaultCreationContext,
      sort_order: scope.input.sortOrder,
      updated_at: new Date(),
    }

    if (existing) {
      await executor
        .updateTable('board_scope')
        .set(values)
        .where('tenant_id', '=', tenantId)
        .where('board_id', '=', boardId)
        .where('id', '=', existing.id)
        .execute()
      await bumpBoardQueryEpoch(executor, tenantId)
      return
    }

    const insert = executor.insertInto('board_scope').values({
      id: randomUUID(),
      tenant_id: tenantId,
      board_id: boardId,
      scope_type: scope.input.scopeType,
      scope_object_ref_id: scope.objectRefId,
      entity_type_id: null,
      filter_json: scope.input.filter
        ? sql<BoardQueryFilter>`CAST(${JSON.stringify(scope.input.filter)} AS jsonb)`
        : null,
      ...values,
      created_at: new Date(),
    })
    if (scope.input.scopeType === 'filter') {
      await insert.execute()
    } else {
      await insert
        .onConflict((conflict) =>
          conflict
            .columns(['tenant_id', 'board_id', 'scope_type', 'scope_object_ref_id'])
            .doUpdateSet(values)
        )
        .execute()
    }
    await bumpBoardQueryEpoch(executor, tenantId)
  }

  private async replaceScopeRows(
    executor: Transaction<Database>,
    boardId: string,
    tenantId: string,
    scopes: readonly ResolvedScope[]
  ): Promise<void> {
    if (scopes.some((scope) => scope.input.scopeType === 'filter')) {
      const unbound = await executor
        .selectFrom('task_board')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', boardId)
        .where('primary_entity_type_id', 'is', null)
        .executeTakeFirst()
      if (unbound) {
        const taskTypeId = await ensureBoardTaskTypeWithinTransaction(executor, tenantId)
        await executor
          .updateTable('task_board')
          .set({ primary_entity_type_id: taskTypeId })
          .where('id', '=', unbound.id)
          .where('tenant_id', '=', tenantId)
          .where('primary_entity_type_id', 'is', null)
          .execute()
      }
    }

    const existing = await this.loadStoredScopes(executor, boardId, tenantId)
    const byIdentity = new Map(
      existing.map((scope) => [
        storedScopeKey(scope.scope_type, scope.scope_object_ref_id, scope.filter_json),
        scope,
      ])
    )
    const retained = new Set<string>()

    await this.clearDefaultScopes(executor, boardId, tenantId)
    for (const scope of scopes) {
      const key = storedScopeKey(
        scope.input.scopeType,
        scope.objectRefId,
        scope.input.filter
      )
      const current = byIdentity.get(key)
      if (current) retained.add(current.id)
      await this.upsertScope(executor, boardId, tenantId, scope, current)
    }

    const removedIds = existing.filter((scope) => !retained.has(scope.id)).map((scope) => scope.id)
    if (removedIds.length > 0) {
      await executor
        .deleteFrom('board_scope')
        .where('tenant_id', '=', tenantId)
        .where('board_id', '=', boardId)
        .where('id', 'in', removedIds)
        .execute()
      await bumpBoardQueryEpoch(executor, tenantId)
    }
  }

  private projectionForDefault(scope?: ResolvedScope): {
    owner_type: TaskBoardOwnerType
    initiative_id: string | null
    goal_id: string | null
    hat_id: string | null
  } {
    return this.projectionForTarget(scope?.target ?? undefined)
  }

  private projectionForTarget(target?: ResolvedScopeTarget | null): {
    owner_type: TaskBoardOwnerType
    initiative_id: string | null
    goal_id: string | null
    hat_id: string | null
  } {
    if (!target) {
      return { owner_type: 'none', initiative_id: null, goal_id: null, hat_id: null }
    }
    return {
      owner_type: target.ownerType,
      initiative_id: target.initiativeId,
      goal_id: target.goalId,
      hat_id: target.activeHatId,
    }
  }

  private async setDefaultScope(
    executor: Transaction<Database>,
    boardId: string,
    tenantId: string,
    defaultScope: BoardScopeInput | null
  ): Promise<ResolvedScope | undefined> {
    if (defaultScope === null) {
      await this.clearDefaultScopes(executor, boardId, tenantId)
      return undefined
    }
    if (defaultScope.isDefaultCreationContext === false) {
      throw new OperationError(
        'A default Board scope cannot disable its default marker',
        'VALIDATION_ERROR',
        400
      )
    }

    const [normalized] = this.validateScopes([{ ...defaultScope, isDefaultCreationContext: true }])
    const [resolved] = await this.resolveScopes(executor, tenantId, [normalized])
    const existing = await this.loadStoredScopes(executor, boardId, tenantId)
    const current = existing.find(
      (scope) =>
        scope.scope_type === resolved.input.scopeType &&
        scope.scope_object_ref_id === resolved.objectRefId
    )
    await this.clearDefaultScopes(executor, boardId, tenantId)
    await this.upsertScope(executor, boardId, tenantId, resolved, current)
    return resolved
  }

  private async updateWithinTransaction(
    trx: Transaction<Database>,
    existing: TaskBoardRow,
    tenantId: string,
    input: UpdateBoardInput,
    defaultScope: BoardScopeInput | null | undefined
  ): Promise<void> {
    const updateData: Record<string, unknown> = { updated_at: new Date() }
    if (input.name !== undefined) {
      const name = input.name.trim()
      if (!name) {
        throw new OperationError('Task board name is required', 'VALIDATION_ERROR', 400)
      }
      updateData.name = name
    }
    if (input.description !== undefined) {
      updateData.description = input.description?.trim() || null
    }
    if (input.inactivityDays !== undefined) {
      updateData.inactivity_days = input.inactivityDays
    }

    if (input.ownerCompanyId !== undefined) {
      if (input.ownerCompanyId !== null) {
        const company = await trx
          .selectFrom('company')
          .select('id')
          .where('id', '=', input.ownerCompanyId)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst()
        if (!company) throw new OperationError('Company not found', 'NOT_FOUND', 404)
      }
      updateData.owner_company_id = input.ownerCompanyId
    }
    if (input.ownerPersonId !== undefined) {
      if (input.ownerPersonId !== null) {
        const person = await trx
          .selectFrom('person')
          .select('id')
          .where('id', '=', input.ownerPersonId)
          .where('tenant_id', '=', tenantId)
          .where(sql<boolean>`deleted_at is null`)
          .executeTakeFirst()
        if (!person) throw new OperationError('Person not found', 'NOT_FOUND', 404)
      }
      updateData.owner_person_id = input.ownerPersonId
    }

    if (defaultScope !== undefined) {
      if (await this.hasBoardScopeStorage(trx)) {
        const resolvedDefault = await this.setDefaultScope(trx, existing.id, tenantId, defaultScope)
        Object.assign(updateData, this.projectionForDefault(resolvedDefault))
      } else if (defaultScope === null) {
        Object.assign(updateData, this.projectionForTarget())
      } else {
        const [normalized] = this.validateScopes([
          { ...defaultScope, isDefaultCreationContext: true },
        ])
        this.assertLegacyRepresentableScopes([normalized])
        const target = await this.resolveScopeTarget(trx, tenantId, normalized)
        Object.assign(updateData, this.projectionForTarget(target))
      }
    }

    const updated = await trx
      .updateTable('task_board')
      .set(updateData as any)
      .where('id', '=', existing.id)
      .where('tenant_id', '=', tenantId)
      .where('archived_at', 'is', null)
      .returning(['id'])
      .executeTakeFirst()
    if (!updated) throw new OperationError('Task board not found', 'NOT_FOUND', 404)
  }

  async list(
    tenantId: string,
    options: { directory?: boolean; includeArchived?: boolean; boardIds?: readonly string[]; canonical: true; /** Counts for SARA leave out tasks that are closed to AI. */ openToAi?: true }
  ): Promise<CanonicalBoard[]>
  async list(
    tenantId: string,
    options?: { includeArchived?: boolean; boardIds?: readonly string[]; canonical?: false }
  ): Promise<TaskBoard[]>
  async list(
    tenantId: string,
    options: { directory?: boolean; includeArchived?: boolean; boardIds?: readonly string[]; canonical?: boolean; openToAi?: true } = {}
  ): Promise<TaskBoard[] | CanonicalBoard[]> {
    // A noncanonical ID could never equal the UUID text returned by the directory.
    const boardIds = options.boardIds?.filter((id) =>
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
    )
    if (boardIds?.length === 0) return []

    let query = this.db
      .selectFrom('task_board as board')
      .leftJoin('initiative as initiative', (join) =>
        join
          .onRef('initiative.id', '=', 'board.initiative_id')
          .onRef('initiative.tenant_id', '=', 'board.tenant_id')
      )
      .leftJoin('initiative_goal as goal', (join) =>
        join.onRef('goal.id', '=', 'board.goal_id').onRef('goal.tenant_id', '=', 'board.tenant_id')
      )
      .leftJoin('task as task', (join) =>
        join
          .onRef('task.board_id', '=', 'board.id')
          .onRef('task.tenant_id', '=', 'board.tenant_id')
          .on('task.deleted_at', 'is', null)
      )
      .leftJoin('entity_type_definition as primary_entity', (join) =>
        join
          .onRef('primary_entity.id', '=', 'board.primary_entity_type_id')
          .onRef('primary_entity.tenant_id', '=', 'board.tenant_id')
      )
      .leftJoin('board_view_config as default_view', (join) =>
        join
          .onRef('default_view.board_id', '=', 'board.id')
          .onRef('default_view.tenant_id', '=', 'board.tenant_id')
          .on('default_view.visibility', '=', 'shared')
          .on('default_view.is_default', '=', true)
          .on('default_view.archived_at', 'is', null)
      )
      .select([
        'board.id',
        'board.tenant_id',
        'board.name',
        'board.description',
        'board.inactivity_days',
        'board.owner_type',
        'board.initiative_id',
        'initiative.name as initiative_name',
        'board.goal_id',
        'goal.title as goal_title',
        'board.hat_id',
        'board.primary_entity_type_id',
        'board.type_rule',
        'board.version',
        'primary_entity.entity_kind as primary_entity_kind',
        'primary_entity.backing_type as primary_entity_backing_type',
        'primary_entity.backing_object_type as primary_entity_backing_object_type',
        'default_view.id as default_view_id',
        'board.archived_at',
        'board.created_at',
        'board.updated_at',
        sql<TaskBoard['owner_company']>`(
          select jsonb_build_object('id', company.id, 'name', company.name)
          from company
          where company.tenant_id = board.tenant_id and company.id = board.owner_company_id
        )`.as('owner_company'),
        sql<TaskBoard['owner_person']>`(
          select jsonb_build_object(
            'id', person.id, 'label', btrim(concat_ws(' ', person.first_name, person.last_name))
          )
          from person
          where person.tenant_id = board.tenant_id and person.id = board.owner_person_id
            and person.deleted_at is null
        )`.as('owner_person'),
        sql<BoardSummary | null>`(
          select jsonb_build_object(
            'text', summary.text, 'version', summary.version,
            'updated_at', to_char(summary.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'written_by', jsonb_build_object(
              'type', summary.written_by_type, 'id', summary.written_by_id,
              'label', summary.written_by_label
            )
          )
          from task_board_summary as summary
          where summary.tenant_id = board.tenant_id and summary.board_id = board.id
        )`.as('summary'),
        (eb) => eb.fn.count<number>('task.id').as('task_count'),
      ])
      .where('board.tenant_id', '=', tenantId)
      .groupBy([
        'board.id',
        'board.tenant_id',
        'board.name',
        'board.description',
        'board.owner_type',
        'board.owner_company_id',
        'board.owner_person_id',
        'board.initiative_id',
        'initiative.name',
        'board.goal_id',
        'goal.title',
        'board.hat_id',
        'board.primary_entity_type_id',
        'board.type_rule',
        'board.version',
        'primary_entity.entity_kind',
        'primary_entity.backing_type',
        'primary_entity.backing_object_type',
        'default_view.id',
        'board.archived_at',
        'board.created_at',
        'board.updated_at',
      ])
      .orderBy('board.archived_at', 'asc')
      .orderBy('board.updated_at', 'desc')

    if (boardIds) query = query.where('board.id', '=', sql<string>`any(${boardIds}::uuid[])`)
    if (!options.includeArchived) query = query.where('board.archived_at', 'is', null)
    const rows = await query.execute()
    const canonicalRows = rows as CanonicalBoardRow[]
    let boards = canonicalRows.map((row) => this.mapBoard(row))
    let objectCounts: Map<string, number> | null = null
    if (boardMembershipService.usesMembershipReads) {
      const counts = await boardMembershipService.countActiveByBoard(
        tenantId,
        options.canonical === true && this.entitySchemaMode !== 'legacy',
        boardIds,
        options.openToAi
      )
      objectCounts = counts
      boards = boards.map((board) => ({ ...board, task_count: counts.get(board.id) ?? 0 }))
    }
    if (!options.canonical) return applyTestObjectMarkers(this.db, tenantId, boards, board => `board:${board.id}`)
    const canonicalBoards = canonicalRows.map((row) =>
      this.mapCanonicalBoard(
        row,
        objectCounts?.get(row.id) ??
          (objectCounts && row.primary_entity_kind !== 'custom' ? 0 : null)
      )
    )
    if (options.directory && canonicalBoards.length) {
      // Attribute only recorded Board edits. Never substitute the viewer or the Board owner.
      const ids = canonicalBoards.map(board => board.id)
      const changes = await sql<{ id: string; label: string | null }>`
        select distinct on (a.entity_id) a.entity_id as id,
          case when a.actor_type = 'user' then coalesce(nullif(p.display_name, ''), p.full_name) end as label
        from audit_activity a
        left join user_profiles p on p.tenant_id = a.tenant_id and p.user_id::text = a.actor_id::text
        where a.tenant_id = ${tenantId} and a.entity_type = 'board'
          and a.entity_id = any(${ids}::text[]) and a.action in ('create', 'update', 'delete')
          and a.status = 'success'
        order by a.entity_id, a.created_at desc, a.id desc
      `.execute(this.db)
      const names = new Map(changes.rows.map(change => [change.id, change.label]))
      for (const board of canonicalBoards) {
        const name = names.get(board.id)
        if (name) Object.assign(board, { updated_by_name: name })
      }
    }
    return applyTestObjectMarkers(this.db, tenantId, canonicalBoards, board => `board:${board.id}`)
  }

  async get(
    id: string,
    tenantId: string,
    options: { includeArchived?: boolean; canonical: true }
  ): Promise<CanonicalBoard | null>
  async get(
    id: string,
    tenantId: string,
    options?: { includeArchived?: boolean; canonical?: false }
  ): Promise<TaskBoard | null>
  async get(
    id: string,
    tenantId: string,
    options: { includeArchived?: boolean; canonical?: boolean } = {}
  ): Promise<TaskBoard | CanonicalBoard | null> {
    const selection = { includeArchived: options.includeArchived, boardIds: [id] }
    const [board] = options.canonical
      ? await this.list(tenantId, { ...selection, canonical: true })
      : await this.list(tenantId, selection)
    return board ?? null
  }

  async listMilestones(id: string, tenantId: string): Promise<BoardMilestone[]> {
    const board = await this.loadBoardRow(this.db, id, tenantId, { includeArchived: true })
    if (!board) throw new OperationError('Board not found', 'NOT_FOUND', 404)
    if (!board.initiative_id) return []

    const { rows } = await sql<BoardMilestone>`
      select milestone.id, milestone.title, milestone.due_date::text as due_date,
        count(task.id) filter (where task.status = 'done')::int as done,
        count(task.id)::int as total
      from initiative_deliverable as milestone
      left join task
        on task.tenant_id = milestone.tenant_id and task.milestone_id = milestone.id
        and task.deleted_at is null and task.status <> 'cancelled'
      where milestone.tenant_id = ${tenantId} and milestone.initiative_id = ${board.initiative_id}
      group by milestone.id
      order by milestone.sort_order, milestone.id
    `.execute(this.db)
    return rows
  }

  /**
   * Read the same tenant-visible, non-archived Board identity through a caller-owned transaction.
   * The row lock keeps the Board binding stable for writers that also validate its schema.
   */
  async getForShareWithinTransaction(
    transaction: Transaction<Database>,
    id: string,
    tenantId: string
  ): Promise<BoardTransactionIdentity | null> {
    return (
      (await transaction
        .selectFrom('task_board')
        .select(['id', 'primary_entity_type_id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .where('archived_at', 'is', null)
        .forShare()
        .executeTakeFirst()) ?? null
    )
  }

  async listScopes(boardId: string, tenantId: string): Promise<BoardScope[]> {
    if (!(await this.hasBoardScopeStorage(this.db))) return []
    const rows = await this.db
      .selectFrom('board_scope as scope')
      .innerJoin('task_board as board', (join) =>
        join.onRef('board.id', '=', 'scope.board_id').onRef('board.tenant_id', '=', 'scope.tenant_id')
      )
      .leftJoin('entity_type_definition as type', (join) =>
        join
          .onRef('type.id', '=', 'board.primary_entity_type_id')
          .onRef('type.tenant_id', '=', 'board.tenant_id')
      )
      .leftJoin('object_ref as ref', (join) =>
        join
          .onRef('ref.id', '=', 'scope.scope_object_ref_id')
          .onRef('ref.tenant_id', '=', 'scope.tenant_id')
      )
      .select([
        'scope.id',
        'scope.tenant_id',
        'scope.board_id',
        'scope.scope_type',
        'scope.mode',
        'scope.scope_object_ref_id',
        'scope.filter_json',
        'scope.include_descendants',
        'scope.is_default_creation_context',
        'scope.sort_order',
        'scope.created_at',
        'scope.updated_at',
        'ref.object_id as scope_object_id',
        'type.key as entity_type_key',
        'type.backing_object_type',
      ])
      .where('scope.tenant_id', '=', tenantId)
      .where('scope.board_id', '=', boardId)
      .where('scope.scope_type', 'in', ['initiative', 'goal', 'filter'])
      .where((eb) =>
        eb.or([
          eb('scope.scope_type', '=', 'filter'),
          eb.and([eb('ref.id', 'is not', null), eb('ref.deleted_at', 'is', null)]),
        ])
      )
      .orderBy('scope.sort_order', 'asc')
      .orderBy('scope.id', 'asc')
      .execute()
    const scopes: BoardScope[] = []
    for (const row of rows as JoinedBoardScopeRow[]) {
      const filterError = row.filter_json
        ? await boardQueryService.contentFilterError(this.db, {
            tenantId,
            entityTypeKey:
              row.backing_object_type === 'task' ? 'task' : (row.entity_type_key ?? 'task'),
            filter: row.filter_json,
          })
        : null
      scopes.push(this.mapScope(row, filterError))
    }
    return scopes
  }

  async readContentSource(id: string, tenantId: string): Promise<BoardContentSource> {
    const result = await sql<{
      includes_all_of_type: boolean
      has_rules: boolean
      manual_only_count: string
    }>`
      SELECT
        EXISTS (
          SELECT 1
          FROM board_scope s
          WHERE s.tenant_id = b.tenant_id AND s.board_id = b.id
            AND s.scope_type = 'entity_type'
        ) AS includes_all_of_type,
        EXISTS (
          SELECT 1
          FROM board_scope s
          WHERE s.tenant_id = b.tenant_id AND s.board_id = b.id
            AND (
              s.scope_type = 'filter'
              OR (
                s.scope_type IN ('initiative', 'goal')
                AND (b.primary_entity_type_id IS NULL OR t.backing_object_type = 'task')
              )
            )
        ) AS has_rules,
        (
          SELECT count(*)::text
          FROM board_membership m
          JOIN object_ref r ON r.tenant_id = m.tenant_id AND r.id = m.object_ref_id
          LEFT JOIN task k
            ON r.object_type = 'task' AND k.tenant_id = r.tenant_id AND k.id = r.object_id
          LEFT JOIN custom_entity_record c
            ON r.object_type = 'custom_entity_record'
            AND c.tenant_id = r.tenant_id AND c.id = r.object_id
          WHERE m.tenant_id = b.tenant_id AND m.board_id = b.id
            AND m.is_active AND m.resolved_effect = 'include'
            AND r.deleted_at IS NULL AND k.deleted_at IS NULL AND c.archived_at IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM board_membership_origin o
              WHERE o.tenant_id = m.tenant_id AND o.membership_id = m.id
                AND o.origin_kind = 'scope' AND o.effect = 'include'
            )
        ) AS manual_only_count
      FROM task_board b
      LEFT JOIN entity_type_definition t
        ON t.tenant_id = b.tenant_id AND t.id = b.primary_entity_type_id
      WHERE b.tenant_id = ${tenantId} AND b.id = ${id}
    `.execute(this.db)
    const source = result.rows[0]
    if (!source) throw new OperationError('Task board not found', 'NOT_FOUND', 404)

    const { includes_all_of_type, has_rules, manual_only_count } = source
    let kind: BoardContentSource['kind'] = 'combination'
    if (!has_rules) {
      kind = includes_all_of_type ? 'type' : 'manual'
    } else if (!includes_all_of_type && manual_only_count === '0') {
      kind = 'filter'
    }
    return { kind, includes_all_of_type, manual_only_count }
  }

  async create(input: CreateBoardInput): Promise<TaskBoard> {
    const prepared = this.prepareCreate(input)

    // Before the Board insert, so a primary-type default bound at insert time can find the
    // tenant's native types even when the tenant was created after the BRD3 migrations. Its own
    // transaction; never throws, so a failed seed creates the Board exactly as before.
    //
    // Only where the entity schema is exposed. In `legacy` nothing reads these rows, so the seed
    // would be a write with no reader; a primary-type default there stays NULL, which the column
    // allows. readSchema is gated the same way by its own mode check.
    if (this.entitySchemaMode === 'read_only' || this.entitySchemaMode === 'schema') {
      await this.nativeEntityTypes.ensure(this.db, input.tenantId)
    }

    const createdId = await this.db
      .transaction()
      .execute((trx) => this.createPreparedWithinTransaction(trx, input, prepared))

    const created = await this.get(createdId, input.tenantId)
    if (!created) {
      throw new OperationError(
        'Task board was created but could not be loaded',
        'INTERNAL_ERROR',
        500
      )
    }
    return created
  }

  /**
   * Create the canonical Board row and its in-transaction scope/system-view projections using a
   * caller-owned transaction. The returned id is uncommitted until the caller commits. This path
   * deliberately does not run the public create method's best-effort native-type seed preflight:
   * that helper owns a root-database transaction and cannot participate atomically here.
   */
  async createWithinTransaction(
    trx: Transaction<Database>,
    input: CreateBoardInput
  ): Promise<string> {
    return this.createPreparedWithinTransaction(trx, input, this.prepareCreate(input))
  }

  private prepareCreate(input: CreateBoardInput): {
    readonly name: string
    readonly normalized: NormalizedBoardScopeInput[]
    readonly boardId: string
    readonly now: Date
  } {
    const name = input.name.trim()
    if (!name) {
      throw new OperationError('Task board name is required', 'VALIDATION_ERROR', 400)
    }
    return {
      name,
      normalized: this.validateScopes(input.scopes ?? []),
      boardId: randomUUID(),
      now: new Date(),
    }
  }

  private async createPreparedWithinTransaction(
    trx: Transaction<Database>,
    input: CreateBoardInput,
    prepared: {
      readonly name: string
      readonly normalized: NormalizedBoardScopeInput[]
      readonly boardId: string
      readonly now: Date
    }
  ): Promise<string> {
    const { name, normalized, boardId, now } = prepared
    if (input.primaryEntityTypeId !== undefined) {
      await this.assertSupportedPrimaryEntityType(trx, input.tenantId, input.primaryEntityTypeId)
    }
    const scopeStorageAvailable =
      normalized.length > 0 ? await this.hasBoardScopeStorage(trx) : false
    let scopes: ResolvedScope[] = []
    let projection = this.projectionForTarget()
    if (scopeStorageAvailable) {
      scopes = await this.resolveScopes(trx, input.tenantId, normalized)
      projection = this.projectionForDefault(
        scopes.find((scope) => scope.input.isDefaultCreationContext)
      )
    } else if (normalized.length > 0) {
      this.assertLegacyRepresentableScopes(normalized)
      const target = await this.resolveScopeTarget(trx, input.tenantId, normalized[0])
      projection = this.projectionForTarget(target)
    }
    await trx
      .insertInto('task_board')
      .values({
        id: boardId,
        tenant_id: input.tenantId,
        name,
        description: input.description?.trim() || null,
        ...(input.primaryEntityTypeId === undefined
          ? {}
          : { primary_entity_type_id: input.primaryEntityTypeId }),
        ...(input.typeRule === undefined ? {} : { type_rule: input.typeRule }),
        ...projection,
        archived_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
    if (scopeStorageAvailable) {
      await this.replaceScopeRows(trx, boardId, input.tenantId, scopes)
    }
    if (boardMembershipService.writesMembershipProjection) {
      await boardMembershipService.ensureSystemView(trx, input.tenantId, boardId)
      await boardMembershipService.reconcileBoardScopes(trx, input.tenantId, boardId)
    }
    await auditLogService.logPrincipalMailProvenance(trx, {
      tenantId: input.tenantId, tableName: 'task_board', recordPk: boardId,
    })
    return boardId
  }

  private async assertSupportedPrimaryEntityType(
    executor: DbExecutor,
    tenantId: string,
    entityTypeId: string
  ): Promise<void> {
    const row = await executor
      .selectFrom('entity_type_definition')
      .select([
        'id',
        'key',
        'entity_kind',
        'backing_type',
        'backing_object_type',
        'backing_table',
        'status',
        'archived_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', entityTypeId)
      .forShare()
      .executeTakeFirst()
    if (!row) throw new OperationError('Entity type not found', 'NOT_FOUND', 404)

    const entityType = row as BoardPrimaryEntityTypeRow
    if (entityType.status !== 'active' || entityType.archived_at !== null) {
      throw new OperationError(
        'An archived entity type cannot be bound to a Board',
        'ENTITY_TYPE_INACTIVE',
        409
      )
    }

    const isCustom =
      entityType.entity_kind === 'custom' &&
      entityType.backing_type === 'generic_record' &&
      entityType.backing_object_type === null &&
      entityType.backing_table === null
    const nativeAdapter =
      entityType.entity_kind === 'system' &&
      entityType.backing_type === 'native_table' &&
      entityType.backing_object_type !== null
        ? boardNativeEntityAdapter(entityType.backing_object_type)
        : undefined
    const isCanonicalNative =
      nativeAdapter !== undefined &&
      nativeAdapter.entity_type_key === entityType.key &&
      nativeAdapter.backing_table === entityType.backing_table

    if (!isCustom && !isCanonicalNative) {
      throw new OperationError(
        'Entity type backing is not supported for Board binding',
        'ENTITY_TYPE_UNSUPPORTED',
        409
      )
    }
  }

  /** Copy a native Board's status columns through the existing schema and cell writers. */
  async createNativeTaskStatusField(
    tenantId: string,
    input: CreateFieldInput,
    actor: EntitySchemaActor
  ): Promise<EntityTypeSchemaResult> {
    if (!input.board_id || input.scope !== 'board_membership' || input.field_type !== 'select') {
      throw new OperationError(
        'Eigene Statusspalten benötigen ein boardlokales Auswahlfeld.',
        'VALIDATION_ERROR',
        400
      )
    }
    const optionKeys = new Set((input.options ?? []).map((option) => option.key))
    if (TASK_WORKFLOW_STATUS_KEYS.some((status) => !optionKeys.has(status))) {
      throw new OperationError(
        'Für die Übernahme müssen alle bisherigen Statusspalten erhalten bleiben.',
        'VALIDATION_ERROR',
        400
      )
    }
    if (!boardMembershipService.writesMembershipProjection) {
      throw new OperationError(
        'Die Board-Zuordnung ist derzeit nicht verfügbar.',
        'FEATURE_DISABLED',
        503
      )
    }
    const schema = new EntitySchemaService(this.db, this.entitySchemaMode, this.nativeEntityTypes)
    const values = new EntityValueService(this.db, this.entitySchemaMode)
    return this.db.transaction().execute(async (trx) => {
      // Use the existing Board-scope lock order before creating fields or copying cells.
      await boardMembershipService.lockTasksForScopeReconciliation(trx, tenantId)
      const board = await this.loadBoardRow(trx, input.board_id!, tenantId, { forUpdate: true })
      if (!board || board.primary_entity_type_id !== input.entity_type_id) {
        throw new OperationError('Board nicht gefunden.', 'NOT_FOUND', 404)
      }
      const entity = await trx
        .selectFrom('entity_type_definition')
        .select(['entity_kind', 'backing_type', 'backing_object_type'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', input.entity_type_id)
        .executeTakeFirst()
      if (
        entity?.entity_kind !== 'system' ||
        entity.backing_type !== 'native_table' ||
        entity.backing_object_type !== 'task'
      ) {
        throw new OperationError(
          'Nur native Aufgaben-Boards können ihre bisherigen Statusspalten übernehmen.',
          'VALIDATION_ERROR',
          400
        )
      }
      const existing = await trx
        .selectFrom('entity_field_definition')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('board_id', '=', board.id)
        .where('archived_at', 'is', null)
        .where('retired_in_schema_version', 'is', null)
        .where(sql<boolean>`config_json @> '{"native_task_status_seed":true}'::jsonb`)
        .executeTakeFirst()
      if (existing)
        throw new OperationError(
          'Dieses Board hat bereits eigene Statusspalten. Bitte neu laden.',
          'CONFLICT',
          409
        )
      // This canonical authoring call enforces human confirmation and the schema rollout gate.
      const created = await schema.createFieldWithinTransaction(
        trx,
        tenantId,
        {
          ...input,
          config_json: { ...input.config_json, native_task_status_seed: true },
        },
        actor
      )
      const field = created.fields.find(
        (candidate) => candidate.key === input.key && candidate.board_id === board.id
      )
      if (!field)
        throw new OperationError(
          'Das neue Statusfeld konnte nicht gelesen werden.',
          'INTERNAL_ERROR',
          500
        )
      await boardMembershipService.reconcileBoardScopes(trx, tenantId, board.id)
      const cards = await trx
        .selectFrom('board_membership as membership')
        .innerJoin('object_ref as ref', (join) =>
          join
            .onRef('ref.id', '=', 'membership.object_ref_id')
            .onRef('ref.tenant_id', '=', 'membership.tenant_id')
        )
        .innerJoin('task', (join) =>
          join.onRef('task.id', '=', 'ref.object_id').onRef('task.tenant_id', '=', 'ref.tenant_id')
        )
        .select(['membership.id as membership_id', 'task.status'])
        .where('membership.tenant_id', '=', tenantId)
        .where('membership.board_id', '=', board.id)
        .where('membership.is_active', '=', true)
        .where('ref.object_type', '=', 'task')
        .where('ref.deleted_at', 'is', null)
        .where('task.deleted_at', 'is', null)
        .orderBy('membership.id')
        .forUpdate(['membership', 'task'])
        .execute()
      for (const card of cards) {
        if (!optionKeys.has(card.status))
          throw new OperationError(
            'Eine bisherige Kartenspalte fehlt in der Übernahme.',
            'VALIDATION_ERROR',
            400
          )
        await values.moveSelectCellWithinTransaction(
          trx,
          tenantId,
          {
            board_id: board.id,
            board_membership_id: card.membership_id,
            field_id: field.id,
            field_key: field.key,
            expected: null,
            expected_source_option_key: '',
            target_option_key: card.status,
          },
          actor
        )
      }
      return created
    })
  }

  async createLegacy(input: LegacyCreateBoardInput): Promise<TaskBoard> {
    const defaultScope = legacyScopeInput(input.ownerType, input.initiativeId, input.goalId)
    return this.create({
      tenantId: input.tenantId,
      name: input.name,
      description: input.description,
      scopes: defaultScope ? [defaultScope] : [],
    })
  }

  async update(id: string, tenantId: string, input: UpdateBoardInput, actor?: RequestActorContext): Promise<TaskBoard> {
    const { summary, ...boardChanges } = input
    const savedSummary = await this.db.transaction().execute(async (trx) => {
      const existing = await this.loadBoardRow(trx, id, tenantId, { forUpdate: true })
      if (!existing) throw new OperationError('Task board not found', 'NOT_FOUND', 404)
      if (!summary || Object.values(boardChanges).some((value) => value !== undefined)) {
        await this.keepingProject(trx, existing, tenantId, actor, boardChanges.name, () =>
          this.updateWithinTransaction(trx, existing, tenantId, boardChanges, input.defaultScope))
      }
      if (input.defaultScope !== undefined) {
        await boardMembershipService.reconcileBoardScopes(trx, tenantId, id)
      }
      return summary && this.writeSummary(trx, id, tenantId, summary.text, summary.actor)
    })

    const updated = await this.get(id, tenantId)
    if (!updated) throw new OperationError('Task board not found', 'NOT_FOUND', 404)
    return savedSummary ? { ...updated, summary: savedSummary } : updated
  }

  private async writeSummary(
    trx: Transaction<Database>,
    boardId: string,
    tenantId: string,
    text: string,
    actor: BoardSummaryActor,
  ): Promise<BoardSummary> {
    if (actor.type === 'system') {
      throw new OperationError('Board summary requires a user or agent author', 'POLICY_VIOLATION', 403)
    }
    const author = actor.type === 'agent'
      ? await trx.selectFrom('agent')
          .select(sql<string | null>`coalesce(nullif(btrim(display_name), ''), name)`.as('label'))
          .where('id', '=', actor.id)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst()
      : await trx.selectFrom('user_profiles')
          .select(sql<string | null>`coalesce(nullif(btrim(display_name), ''), nullif(btrim(full_name), ''))`.as('label'))
          .where('user_id', '=', actor.id)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst()
    if (actor.type === 'agent' && !author) {
      throw new OperationError('Board summary author not found', 'NOT_FOUND', 404)
    }

    const changed = await trx.insertInto('task_board_summary')
      .values({
        board_id: boardId,
        tenant_id: tenantId,
        text,
        written_by_type: actor.type,
        written_by_id: actor.id,
        written_by_label: author?.label ?? null,
      })
      .onConflict((conflict) => conflict.column('board_id').doUpdateSet((eb) => ({
        text: eb.ref('excluded.text'),
        version: eb('task_board_summary.version', '+', 1),
        updated_at: sql<Date>`statement_timestamp()`,
        written_by_type: eb.ref('excluded.written_by_type'),
        written_by_id: eb.ref('excluded.written_by_id'),
        written_by_label: eb.ref('excluded.written_by_label'),
      })).whereRef('task_board_summary.text', 'is distinct from', 'excluded.text'))
      .returningAll()
      .executeTakeFirst()
    const saved = changed ?? await trx.selectFrom('task_board_summary')
      .selectAll()
      .where('board_id', '=', boardId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow()
    return {
      text: saved.text,
      updated_at: saved.updated_at.toISOString(),
      version: saved.version,
      written_by: {
        type: saved.written_by_type,
        id: saved.written_by_id,
        label: saved.written_by_label,
      },
    }
  }

  async updateLegacy(
    id: string,
    tenantId: string,
    input: LegacyUpdateBoardInput,
    actor?: RequestActorContext
  ): Promise<TaskBoard> {
    await this.db.transaction().execute(async (trx) => {
      const existing = await this.loadBoardRow(trx, id, tenantId, { forUpdate: true })
      if (!existing) throw new OperationError('Task board not found', 'NOT_FOUND', 404)

      const ownerChangeRequested =
        input.ownerType !== undefined ||
        input.initiativeId !== undefined ||
        input.goalId !== undefined
      let defaultScope: BoardScopeInput | null | undefined
      if (ownerChangeRequested) {
        const ownerType = input.ownerType ?? existing.owner_type
        defaultScope = legacyScopeInput(
          ownerType,
          input.initiativeId !== undefined ? input.initiativeId : existing.initiative_id,
          input.goalId !== undefined ? input.goalId : existing.goal_id
        )
      }

      await this.keepingProject(trx, existing, tenantId, actor, input.name, () =>
        this.updateWithinTransaction(trx, existing, tenantId, input, defaultScope))
      if (defaultScope !== undefined) {
        await boardMembershipService.reconcileBoardScopes(trx, tenantId, id)
      }
    })

    const updated = await this.get(id, tenantId)
    if (!updated) throw new OperationError('Task board not found', 'NOT_FOUND', 404)
    return updated
  }

  async replaceScopes(
    id: string,
    tenantId: string,
    scopes: BoardScopeInput[],
    typeRule?: BoardTypeRule,
    actor?: RequestActorContext
  ): Promise<BoardScope[]> {
    const normalized = this.validateScopes(scopes)
    const scopeStorageAvailable = await this.db.transaction().execute(async (trx) => {
      const existing = await this.loadBoardRow(trx, id, tenantId, { forUpdate: true })
      if (!existing) throw new OperationError('Task board not found', 'NOT_FOUND', 404)
      return this.keepingProject(trx, existing, tenantId, actor, undefined, () =>
        this.replaceScopesWithinTransaction(trx, id, tenantId, normalized, typeRule))
    })
    return scopeStorageAvailable ? this.listScopes(id, tenantId) : []
  }

  private async replaceScopesWithinTransaction(
    trx: Transaction<Database>,
    id: string,
    tenantId: string,
    normalized: readonly NormalizedBoardScopeInput[],
    typeRule?: BoardTypeRule
  ): Promise<boolean> {
    const existing = await this.loadBoardRow(trx, id, tenantId, { forUpdate: true })
    if (!existing) throw new OperationError('Task board not found', 'NOT_FOUND', 404)
    const scopeStorageAvailable = await this.hasBoardScopeStorage(trx)
    let projection = this.projectionForTarget()
    if (scopeStorageAvailable) {
      const resolved = await this.resolveScopes(trx, tenantId, normalized)
      await boardMembershipService.lockTasksForScopeReconciliation(trx, tenantId)
      await this.replaceScopeRows(trx, id, tenantId, resolved)
      projection = this.projectionForDefault(
        resolved.find((scope) => scope.input.isDefaultCreationContext)
      )
    } else {
      this.assertLegacyRepresentableScopes(normalized)
      const target = normalized[0]
        ? await this.resolveScopeTarget(trx, tenantId, normalized[0])
        : undefined
      projection = this.projectionForTarget(target)
    }
    // Writing type_rule fires board_entity_scope_maintain, which adds or drops the DB-managed
    // entity_type scope and reconciles record origins; Task origins follow in reconcileBoardScopes.
    const updated = await trx
      .updateTable('task_board')
      .set({
        ...projection,
        ...(typeRule !== undefined && typeRule !== existing.type_rule ? { type_rule: typeRule } : {}),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .where('archived_at', 'is', null)
      .returning(['id'])
      .executeTakeFirst()
    if (!updated) throw new OperationError('Task board not found', 'NOT_FOUND', 404)
    if (scopeStorageAvailable) {
      await boardMembershipService.reconcileBoardScopes(trx, tenantId, id)
    }
    return scopeStorageAvailable
  }

  async previewScopes(
    id: string,
    tenantId: string,
    scopes: BoardScopeInput[],
    typeRule?: BoardTypeRule
  ): Promise<BoardScopePreview> {
    const normalized = this.validateScopes(scopes)
    try {
      // One snapshot keeps concurrent membership changes out of the scope delta.
      return await this.db.transaction().setIsolationLevel('repeatable read').execute(async (trx) => {
        const activeMemberships = trx
          .selectFrom('board_membership')
          .select('object_ref_id')
          .where('tenant_id', '=', tenantId)
          .where('board_id', '=', id)
          .where('is_active', '=', true)

        const before = new Set((await activeMemberships.execute()).map((row) => row.object_ref_id))
        await this.replaceScopesWithinTransaction(trx, id, tenantId, normalized, typeRule)
        const after = await activeMemberships.execute()
        const keep = after.filter((row) => before.has(row.object_ref_id)).length
        throw new BoardScopePreviewRollback({
          keep: String(keep),
          add: String(after.length - keep),
          remove: String(before.size - keep),
        })
      })
    } catch (error) {
      if (error instanceof BoardScopePreviewRollback) return error.result
      throw error
    }
  }

  /** The board of a project with order rules keeps its name and its project, and no other board joins it, unless the owner says so. */
  private async keepingProject<T>(
    trx: Transaction<Database>, existing: TaskBoardRow, tenantId: string, actor: RequestActorContext | undefined,
    name: string | undefined, change: () => Promise<T>
  ): Promise<T> {
    if (name !== undefined && name.trim() !== existing.name) await assertOwnsProject(trx, tenantId, existing.initiative_id, actor)
    const result = await change()
    const projectId = (await this.loadBoardRow(trx, existing.id, tenantId))?.initiative_id ?? null
    if (projectId !== existing.initiative_id) {
      for (const changed of [existing.initiative_id, projectId]) await assertOwnsProject(trx, tenantId, changed, actor)
    }
    return result
  }

  async archive(id: string, tenantId: string, actor?: RequestActorContext): Promise<TaskBoard> {
    const existing = await this.loadBoardRow(this.db, id, tenantId)
    await assertOwnsProject(this.db, tenantId, existing?.initiative_id ?? null, actor)
    const row = await this.db
      .updateTable('task_board')
      .set({ archived_at: new Date(), updated_at: new Date() })
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .where('archived_at', 'is', null)
      .returning(['id'])
      .executeTakeFirst()
    if (!row) throw new OperationError('Task board not found', 'NOT_FOUND', 404)

    const archived = await this.get(id, tenantId, { includeArchived: true })
    if (!archived) {
      throw new OperationError('Task board archived but could not be loaded', 'INTERNAL_ERROR', 500)
    }
    return archived
  }

  async getOwnerOptions(tenantId: string): Promise<TaskBoardOwnerOptions> {
    const [initiatives, goals] = await Promise.all([
      this.db
        .selectFrom('initiative')
        .select(['id', 'name', 'hat_id', 'status'])
        .where('tenant_id', '=', tenantId)
        .where('archived_at', 'is', null)
        .orderBy('updated_at', 'desc')
        .limit(200)
        .execute(),
      this.db
        .selectFrom('initiative_goal as goal')
        .innerJoin('initiative as initiative', (join) =>
          join
            .onRef('initiative.id', '=', 'goal.initiative_id')
            .onRef('initiative.tenant_id', '=', 'goal.tenant_id')
        )
        .select([
          'goal.id',
          'goal.title',
          'goal.initiative_id',
          'initiative.name as initiative_name',
          'goal.hat_id',
          'goal.status',
        ])
        .where('goal.tenant_id', '=', tenantId)
        .where('goal.archived_at', 'is', null)
        .where('initiative.archived_at', 'is', null)
        .orderBy('goal.updated_at', 'desc')
        .limit(300)
        .execute(),
    ])

    return {
      initiatives: initiatives.map((initiative) => ({
        id: initiative.id,
        name: initiative.name,
        hat_id: initiative.hat_id,
        status: initiative.status,
      })),
      goals: goals.map((goal) => ({
        id: goal.id,
        title: goal.title,
        initiative_id: goal.initiative_id,
        initiative_name: goal.initiative_name,
        hat_id: goal.hat_id,
        status: goal.status,
      })),
    }
  }

  async getTaskContextForBoard(
    executor: Kysely<Database> | Transaction<Database>,
    boardId: string,
    tenantId: string
  ): Promise<TaskBoardTaskContext> {
    const board = await this.loadBoardRow(executor, boardId, tenantId)
    if (!board) {
      throw new OperationError('Task board not found for tenant', 'NOT_FOUND', 404)
    }
    return {
      boardId: board.id,
      ownerType: board.owner_type,
      projectId: null,
      initiativeId: board.initiative_id,
      goalId: board.goal_id,
      hatId:
        board.hat_id ?? (await getOrCreateUnassignedHatId(executor as Kysely<Database>, tenantId)),
    }
  }
}

export const boardService = new BoardService()
