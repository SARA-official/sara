import { createHash, randomUUID } from 'node:crypto'
import type { BoardQueryFilter } from '@sara/contracts'
import { type Kysely, type NotNull, sql, type Transaction } from 'kysely'
import {
  type BoardMembershipEffect,
  type BoardMembershipOriginKind,
  type Database,
  getDatabase,
} from '../config/database'
import { env } from '../config/env'
import { countActiveCustomRecordRefsByBoard, countActiveTaskRefsByBoard } from '../db/repositories/objectRef'
import { OperationError } from '../utils/errors'
import { BoardQueryCompileError } from './BoardQueryCompiler'
import { boardQueryService, bumpBoardQueryEpoch } from './BoardQueryService'

type DbExecutor = Kysely<Database> | Transaction<Database>
export type BoardMembershipMode = 'legacy' | 'dual_write' | 'membership'

interface MembershipTaskRow {
  id: string
  tenant_id: string
  board_id: string | null
  initiative_id: string | null
  goal_id: string | null
  hat_id: string
  title: string
  description: string | null
  status: string
  priority: string
  due_date: Date | null
  company_id: string | null
  project_id: string | null
  assignee_user_profile_id: string | null
  assigned_agent_id: string | null
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}

export interface BoardMembershipOriginSummary {
  id: string
  origin_kind: BoardMembershipOriginKind
  effect: BoardMembershipEffect
  origin_key: string
  board_scope_id: string | null
  created_by: string | null
}

export interface BoardMembershipSummary {
  id: string
  board_id: string
  object_ref_id: string
  is_active: boolean
  resolved_effect: 'include' | 'exclude' | 'none'
  winning_origin_kind: 'pinned' | BoardMembershipOriginKind | null
  version: string
  board: { id: string; name: string; archived_at: string | null }
  origins: BoardMembershipOriginSummary[]
}

export interface BoardMembershipListItem extends BoardMembershipSummary {
  object: {
    object_type: 'task' | 'custom_entity_record'
    object_id: string
    title: string | null
  }
}

export interface BoardSystemViewSummary {
  id: string
  board_id: string
  key: 'legacy-kanban'
  name: string
  view_type: 'kanban'
  is_system: boolean
  version: string
}

export interface BoardViewPositionSummary {
  membership_id: string
  group_key: string
  position: number
  version: string
}

export interface BoardViewPositionsResult {
  items: BoardViewPositionSummary[]
  order_version: string
}

/** A locked, live Task membership as the anchor move sees it. */
export interface BoardMoveSubject {
  membership_id: string
  version: string
  task_id: string
  status: string
  status_id?: string | null
  priority: string
}

/** Integer-position decision for one legacy move, computed before the grouped field changes. */
export interface LegacyMovePlan {
  tenantId: string
  viewId: string
  membershipId: string
  targetGroupKey: string
  position: number
  writes: Array<{ membership_id: string; position: number }>
  noop: boolean
}

/** Same bound as a complete `positions.replace` group. */
const MAX_MOVE_GROUP_SIZE = 5000

export interface TaskBoardMembershipsResult {
  task_id: string
  primary_board_id: string | null
  memberships: BoardMembershipSummary[]
  /** Rollout mode the read was served under, so a client can explain what it is showing. */
  mode: BoardMembershipMode
  /** False while the explicit-membership mutation routes answer 503. */
  mutations_enabled: boolean
}

export interface ExplicitMembershipMutationResult {
  membership: BoardMembershipSummary | null
  changed: boolean
}

interface StoredMembershipRow {
  id: string
  tenant_id: string
  board_id: string
  object_ref_id: string
  is_active: boolean
  resolved_effect: 'include' | 'exclude' | 'none'
  winning_origin_kind: 'pinned' | BoardMembershipOriginKind | null
  version: string
  board_name: string
  board_archived_at: Date | null
}

interface DesiredOrigin {
  boardId: string
  kind: 'legacy_primary' | 'scope'
  effect: BoardMembershipEffect
  originKey: string
  boardScopeId: string | null
}

interface FilterScopeRow {
  id: string
  board_id: string
  mode: BoardMembershipEffect
  filter_json: BoardQueryFilter
  key: string
}

class BoardContentFilterError extends OperationError {
  constructor(error: BoardQueryCompileError) {
    super(error.message, error.code, error.code === 'query_too_complex' ? 422 : 400)
  }
}

function filterScopeOrigin(scope: FilterScopeRow): DesiredOrigin {
  return {
    boardId: scope.board_id,
    kind: 'scope',
    effect: scope.mode,
    originKey: `scope:${scope.id}`,
    boardScopeId: scope.id,
  }
}

export const BOARD_MEMBERSHIP_PRECEDENCE_REFERENCE = [
  'pinned:include',
  'legacy_primary:include',
  'explicit:exclude',
  'explicit:include',
  'scope:exclude',
  'scope:include',
] as const

function toIso(value: Date | string | null): string | null {
  if (value === null) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function decimal(value: string | number | bigint): string {
  return String(value)
}

function safePosition(value: string | number | bigint): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new OperationError('Stored Board position is outside the safe range', 'DATA_ERROR', 500)
  }
  return parsed
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const expected = new Set(left)
  return right.every((item) => expected.has(item))
}

interface ViewGroupMember {
  id: string
  created_at: Date
  task_id: string
}

interface PersistedViewPosition {
  membership_id: string
  group_key: string
  position: string | number | bigint
  version: string | number | bigint
}

export interface OrderedViewGroupEntry {
  membership_id: string
  position: number
  version: string
  persisted: boolean
}

/**
 * The one ordering rule of a legacy status group: persisted positions ascending (membership ID
 * breaks ties), then every member without a persisted row newest-first, each 1024 after the
 * previous. `getViewPositions` renders it and the anchor move inserts into it, so a client's
 * anchors are resolved against exactly the order the client was shown.
 */
function orderViewGroup(
  groupKey: string,
  groupMembers: readonly ViewGroupMember[],
  persistedByMemberGroup: ReadonlyMap<string, PersistedViewPosition>
): OrderedViewGroupEntry[] {
  const positioned = groupMembers
    .filter((member) => persistedByMemberGroup.has(`${member.id}:${groupKey}`))
    .sort(
      (left, right) =>
        safePosition(persistedByMemberGroup.get(`${left.id}:${groupKey}`)!.position) -
          safePosition(persistedByMemberGroup.get(`${right.id}:${groupKey}`)!.position) ||
        left.id.localeCompare(right.id)
    )
  const fallback = groupMembers
    .filter((member) => !persistedByMemberGroup.has(`${member.id}:${groupKey}`))
    .sort(
      (left, right) =>
        right.created_at.getTime() - left.created_at.getTime() ||
        right.task_id.localeCompare(left.task_id)
    )
  let nextPosition = positioned.reduce(
    (max, member) =>
      Math.max(max, safePosition(persistedByMemberGroup.get(`${member.id}:${groupKey}`)!.position)),
    0
  )
  const entries: OrderedViewGroupEntry[] = []
  for (const member of positioned) {
    const position = persistedByMemberGroup.get(`${member.id}:${groupKey}`)!
    entries.push({
      membership_id: member.id,
      position: safePosition(position.position),
      version: decimal(position.version),
      persisted: true,
    })
  }
  for (const member of fallback) {
    nextPosition += 1024
    entries.push({
      membership_id: member.id,
      position: nextPosition,
      version: '0',
      persisted: false,
    })
  }
  return entries
}

export class BoardMembershipService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly mode: BoardMembershipMode = env.SARA_BOARD_MEMBERSHIP_MODE
  ) {}

  get rolloutMode(): BoardMembershipMode {
    return this.mode
  }

  get usesMembershipReads(): boolean {
    return this.mode === 'membership'
  }

  get writesMembershipProjection(): boolean {
    return this.mode === 'dual_write' || this.mode === 'membership'
  }

  private async hasMembershipStorage(executor: DbExecutor): Promise<boolean> {
    const capability = await executor
      .selectNoFrom([
        sql<string | null>`to_regclass('public.board_membership')::text`.as(
          'board_membership_table'
        ),
        sql<string | null>`to_regclass('public.board_membership_origin')::text`.as(
          'board_membership_origin_table'
        ),
      ])
      .executeTakeFirst()
    return Boolean(capability?.board_membership_table && capability.board_membership_origin_table)
  }

  private assertMembershipMutationEnabled(): void {
    if (this.mode !== 'membership') {
      throw new OperationError(
        'Board membership mutations are disabled until membership rollout mode is active',
        'FEATURE_DISABLED',
        503
      )
    }
  }

  private async loadTask(
    executor: DbExecutor,
    tenantId: string,
    taskId: string,
    forUpdate = false
  ): Promise<MembershipTaskRow> {
    let query = executor
      .selectFrom('task')
      .select([
        'id',
        'tenant_id',
        'board_id',
        'initiative_id',
        'goal_id',
        'hat_id',
        'title',
        'description',
        'status',
        'priority',
        'due_date',
        'company_id',
        'project_id',
        'assignee_user_profile_id',
        'assigned_agent_id',
        'created_by_user_profile_id',
        'created_by_agent_id',
        'created_at',
        'updated_at',
        'deleted_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .where('deleted_at', 'is', null)
    if (forUpdate) query = query.forUpdate()
    const task = await query.executeTakeFirst()
    if (!task) throw new OperationError('Task not found', 'NOT_FOUND', 404)
    return task as MembershipTaskRow
  }

  private sourceHash(task: MembershipTaskRow): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          title: task.title,
          description: task.description,
          status: task.status,
          priority: task.priority,
          due_date: task.due_date?.toISOString() ?? null,
          company_id: task.company_id,
          board_id: task.board_id,
          initiative_id: task.initiative_id,
          goal_id: task.goal_id,
          project_id: task.project_id,
          hat_id: task.hat_id,
          assignee_user_profile_id: task.assignee_user_profile_id,
          assigned_agent_id: task.assigned_agent_id,
        })
      )
      .digest('hex')
  }

  private async ensureTaskObjectRef(
    executor: DbExecutor,
    task: MembershipTaskRow
  ): Promise<string> {
    const existing = await executor
      .selectFrom('object_ref')
      .select(['id', 'deleted_at'])
      .where('tenant_id', '=', task.tenant_id)
      .where('object_type', '=', 'task')
      .where('object_id', '=', task.id)
      .executeTakeFirst()

    if (existing) {
      if (existing.deleted_at) {
        await executor
          .updateTable('object_ref')
          .set({
            deleted_at: null,
            source_provider: 'sara',
            active_hat_id: task.hat_id,
            updated_at: new Date(),
          })
          .where('tenant_id', '=', task.tenant_id)
          .where('id', '=', existing.id)
          .execute()
      }
      return existing.id
    }

    const id = randomUUID()
    await executor
      .insertInto('object_ref')
      .values({
        id,
        tenant_id: task.tenant_id,
        workspace_id: null,
        object_type: 'task',
        object_id: task.id,
        source_kind: task.created_by_agent_id
          ? 'agent_created'
          : task.created_by_user_profile_id
            ? 'user_created'
            : 'system_created',
        source_provider: 'sara',
        source_external_id: null,
        source_account_id: null,
        owner_user_id: null,
        creator_user_id: null,
        active_hat_id: task.hat_id,
        source_hash: this.sourceHash(task),
        source_version: 1,
        visibility_scope: 'tenant',
        privacy_flags: {} as any,
        no_ai_usage: false,
        ai_enrichment_state: 'pending',
        last_enriched_at: null,
        next_enrichment_after: null,
        enrichment_error: null,
        deleted_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict((conflict) =>
        conflict.columns(['tenant_id', 'object_type', 'object_id']).doNothing()
      )
      .execute()

    const created = await executor
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', task.tenant_id)
      .where('object_type', '=', 'task')
      .where('object_id', '=', task.id)
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow()
    return created.id
  }

  private async ensureMembership(
    executor: Transaction<Database>,
    tenantId: string,
    boardId: string,
    objectRefId: string
  ): Promise<string> {
    const existing = await executor
      .selectFrom('board_membership')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .where('object_ref_id', '=', objectRefId)
      .executeTakeFirst()
    if (existing) return existing.id

    const id = randomUUID()
    await executor
      .insertInto('board_membership')
      .values({
        id,
        tenant_id: tenantId,
        board_id: boardId,
        object_ref_id: objectRefId,
        is_active: false,
        resolved_effect: 'none',
        winning_origin_kind: null,
        winning_origin_id: null,
        version: 1,
        resolved_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict((conflict) =>
        conflict.columns(['tenant_id', 'board_id', 'object_ref_id']).doNothing()
      )
      .execute()

    const created = (
      await executor
        .selectFrom('board_membership')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('board_id', '=', boardId)
        .where('object_ref_id', '=', objectRefId)
        .executeTakeFirstOrThrow()
    ).id
    await bumpBoardQueryEpoch(executor, tenantId)
    return created
  }

  /** Serialize type changes without conflicting with a membership FK's Board KEY SHARE lock. */
  private async lockMembershipBoard(
    executor: Transaction<Database>,
    tenantId: string,
    boardId: string
  ): Promise<{ primary_entity_type_id: string | null }> {
    const board = await executor
      .selectFrom('task_board')
      .select('primary_entity_type_id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', boardId)
      .where('archived_at', 'is', null)
      .forNoKeyUpdate()
      .executeTakeFirst()
    if (!board) throw new OperationError('Board not found', 'NOT_FOUND', 404)
    return board
  }

  /**
   * Resolve an active ref exactly as the entity-value path does: an explicit type ID for a custom
   * record, or the registered backing object type for a native object. A null Board binding is the
   * legacy Task-only state permitted by the primary-type migration until the native Task seed runs.
   * These reads happen under the Board lock and before membership or origin writes. The active
   * type row is SHARE-locked so a concurrent archive cannot invalidate the decision before commit.
   */
  private async assertObjectMatchesBoardPrimaryType(
    executor: Transaction<Database>,
    tenantId: string,
    board: { primary_entity_type_id: string | null },
    objectRefId: string
  ): Promise<void> {
    const ref = await executor
      .selectFrom('object_ref')
      .select(['object_type', 'entity_type_definition_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRefId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!ref) throw new OperationError('Object reference not found', 'NOT_FOUND', 404)

    const mismatch = () =>
      new OperationError('Object type does not match this Board', 'BOARD_ENTITY_TYPE_MISMATCH', 409)
    if (board.primary_entity_type_id === null) {
      if (ref.object_type === 'task') return
      throw mismatch()
    }

    const entityType = await executor
      .selectFrom('entity_type_definition')
      .select(['id', 'entity_kind', 'backing_type', 'backing_object_type'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', board.primary_entity_type_id)
      .where('status', '=', 'active')
      .where('archived_at', 'is', null)
      .forShare()
      .executeTakeFirst()
    if (!entityType) throw mismatch()

    if (ref.object_type === 'custom_entity_record') {
      if (
        ref.entity_type_definition_id === entityType.id &&
        entityType.entity_kind === 'custom' &&
        entityType.backing_type === 'generic_record'
      )
        return
    } else if (
      entityType.entity_kind === 'system' &&
      entityType.backing_type === 'native_table' &&
      entityType.backing_object_type === ref.object_type &&
      (ref.entity_type_definition_id === null || ref.entity_type_definition_id === entityType.id)
    ) {
      return
    }
    throw mismatch()
  }

  private async upsertOrigin(
    executor: Transaction<Database>,
    input: {
      tenantId: string
      boardId: string
      membershipId: string
      kind: BoardMembershipOriginKind
      effect: BoardMembershipEffect
      originKey: string
      boardScopeId?: string | null
      createdBy?: string | null
    }
  ): Promise<boolean> {
    // Lock the parent before child DML. The origin AFTER trigger resolves and
    // locks this same row; pre-locking avoids concurrent FK KEY SHARE -> UPDATE
    // lock-upgrade deadlocks.
    await executor
      .selectFrom('board_membership')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('board_id', '=', input.boardId)
      .where('id', '=', input.membershipId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow()

    const boardScopeId = input.boardScopeId ?? null
    const createdBy = input.createdBy ?? null
    const changed = await executor
      .insertInto('board_membership_origin')
      .values({
        id: randomUUID(),
        tenant_id: input.tenantId,
        board_id: input.boardId,
        membership_id: input.membershipId,
        origin_kind: input.kind,
        effect: input.effect,
        origin_key: input.originKey,
        board_scope_id: boardScopeId,
        created_by: createdBy,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict((conflict) =>
        conflict
          .columns(['tenant_id', 'membership_id', 'origin_key'])
          .doUpdateSet({
            origin_kind: input.kind,
            effect: input.effect,
            board_scope_id: boardScopeId,
            updated_at: new Date(),
          })
          .where(
            sql<boolean>`(
              board_membership_origin.origin_kind IS DISTINCT FROM excluded.origin_kind
              OR board_membership_origin.effect IS DISTINCT FROM excluded.effect
              OR board_membership_origin.board_scope_id IS DISTINCT FROM excluded.board_scope_id
            )`
          )
      )
      .returning('id')
      .executeTakeFirst()
    await bumpBoardQueryEpoch(executor, input.tenantId)
    return Boolean(changed)
  }

  private async loadOrigins(
    executor: DbExecutor,
    tenantId: string,
    membershipIds: readonly string[]
  ): Promise<Map<string, BoardMembershipOriginSummary[]>> {
    const grouped = new Map<string, BoardMembershipOriginSummary[]>()
    if (membershipIds.length === 0) return grouped
    const origins = await executor
      .selectFrom('board_membership_origin')
      .select([
        'id',
        'membership_id',
        'origin_kind',
        'effect',
        'origin_key',
        'board_scope_id',
        'created_by',
      ])
      .where('tenant_id', '=', tenantId)
      .where('membership_id', 'in', [...membershipIds])
      .orderBy('origin_key', 'asc')
      .execute()
    for (const origin of origins) {
      const values = grouped.get(origin.membership_id) ?? []
      values.push({
        id: origin.id,
        origin_kind: origin.origin_kind,
        effect: origin.effect,
        origin_key: origin.origin_key,
        board_scope_id: origin.board_scope_id,
        created_by: origin.created_by,
      })
      grouped.set(origin.membership_id, values)
    }
    return grouped
  }

  private mapMembership(
    row: StoredMembershipRow,
    origins: BoardMembershipOriginSummary[]
  ): BoardMembershipSummary {
    return {
      id: row.id,
      board_id: row.board_id,
      object_ref_id: row.object_ref_id,
      is_active: row.is_active,
      resolved_effect: row.resolved_effect,
      winning_origin_kind: row.winning_origin_kind,
      version: decimal(row.version),
      board: {
        id: row.board_id,
        name: row.board_name,
        archived_at: toIso(row.board_archived_at),
      },
      origins,
    }
  }

  private async loadMembershipById(
    executor: DbExecutor,
    tenantId: string,
    membershipId: string
  ): Promise<BoardMembershipSummary | null> {
    const row = await executor
      .selectFrom('board_membership as membership')
      .innerJoin('task_board as board', (join) =>
        join
          .onRef('board.id', '=', 'membership.board_id')
          .onRef('board.tenant_id', '=', 'membership.tenant_id')
      )
      .select([
        'membership.id',
        'membership.tenant_id',
        'membership.board_id',
        'membership.object_ref_id',
        'membership.is_active',
        'membership.resolved_effect',
        'membership.winning_origin_kind',
        'membership.version',
        'board.name as board_name',
        'board.archived_at as board_archived_at',
      ])
      .where('membership.tenant_id', '=', tenantId)
      .where('membership.id', '=', membershipId)
      .executeTakeFirst()
    if (!row) return null
    const origins = await this.loadOrigins(executor, tenantId, [membershipId])
    return this.mapMembership(row as StoredMembershipRow, origins.get(membershipId) ?? [])
  }

  /**
   * Derive the Task's legacy primary Board as a read-only membership.
   *
   * Outside `membership` mode there is no `board_membership` row to read — the rollout migrations
   * may not even be applied — so the summary comes from `task.board_id` joined to `task_board`. It
   * carries the same `legacy_primary` origin shape the membership projection writes, so a client
   * renders both modes through one code path. The identifiers are derived and stable rather than
   * stored: nothing accepts them back, because the mutation routes stay gated.
   */
  private async legacyPrimaryMemberships(
    tenantId: string,
    task: MembershipTaskRow
  ): Promise<BoardMembershipSummary[]> {
    if (!task.board_id) return []
    const board = await this.db
      .selectFrom('task_board')
      .select(['id', 'name', 'archived_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', task.board_id)
      .executeTakeFirst()
    if (!board) return []
    const derivedId = `legacy_primary:${task.id}:${board.id}`
    return [
      {
        id: derivedId,
        board_id: board.id,
        object_ref_id: derivedId,
        is_active: true,
        resolved_effect: 'include',
        winning_origin_kind: 'legacy_primary',
        version: '0',
        board: { id: board.id, name: board.name, archived_at: toIso(board.archived_at) },
        origins: [
          {
            id: `${derivedId}:origin`,
            origin_kind: 'legacy_primary',
            effect: 'include',
            origin_key: 'legacy_primary',
            board_scope_id: null,
            created_by: null,
          },
        ],
      },
    ]
  }

  async getTaskBoards(tenantId: string, taskId: string): Promise<TaskBoardMembershipsResult> {
    const task = await this.loadTask(this.db, tenantId, taskId)
    /* The census is asked only in `membership` mode, exactly as the fallback guard below used to
       ask it, so a legacy read still costs the same two queries it always did. */
    const hasStorage = this.usesMembershipReads ? await this.hasMembershipStorage(this.db) : false
    const capability = {
      mode: this.mode,
      /* `membership` mode is a configuration statement, not a working write path: without the
         rollout relations the PUT this flag enables dies on a 42P01 and the client has already
         drawn an editable editor. The capability must mean "a mutation can land", so it carries
         the same storage census the read below falls back on. */
      mutations_enabled: this.usesMembershipReads && hasStorage,
    }

    // A read is not a mutation. Outside `membership` mode — and inside it before the rollout
    // migrations land — answer with the legacy primary Board instead of the 503 the mutation gate
    // raises, so the client can state the capability instead of losing the section.
    if (!this.usesMembershipReads || !hasStorage) {
      return {
        task_id: taskId,
        primary_board_id: task.board_id,
        memberships: await this.legacyPrimaryMemberships(tenantId, task),
        ...capability,
      }
    }

    const objectRef = await this.db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'task')
      .where('object_id', '=', taskId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!objectRef) {
      return { task_id: taskId, primary_board_id: task.board_id, memberships: [], ...capability }
    }

    const rows = await this.db
      .selectFrom('board_membership as membership')
      .innerJoin('task_board as board', (join) =>
        join
          .onRef('board.id', '=', 'membership.board_id')
          .onRef('board.tenant_id', '=', 'membership.tenant_id')
      )
      .select([
        'membership.id',
        'membership.tenant_id',
        'membership.board_id',
        'membership.object_ref_id',
        'membership.is_active',
        'membership.resolved_effect',
        'membership.winning_origin_kind',
        'membership.version',
        'board.name as board_name',
        'board.archived_at as board_archived_at',
      ])
      .where('membership.tenant_id', '=', tenantId)
      .where('membership.object_ref_id', '=', objectRef.id)
      .orderBy('board.name', 'asc')
      .orderBy('membership.id', 'asc')
      .execute()
    const origins = await this.loadOrigins(
      this.db,
      tenantId,
      rows.map((row) => row.id)
    )
    const memberships = rows
      .map((row) => this.mapMembership(row as StoredMembershipRow, origins.get(row.id) ?? []))
      .filter((membership) => membership.is_active || membership.origins.length > 0)
    return { task_id: taskId, primary_board_id: task.board_id, memberships, ...capability }
  }

  async listBoardMemberships(
    tenantId: string,
    boardId: string,
    options: {
      cursor?: string
      limit?: number
      state?: 'active' | 'all'
      origin?: 'explicit'
      principalId: string
    }
  ): Promise<{ items: BoardMembershipListItem[]; next_cursor: string | null }> {
    this.assertMembershipMutationEnabled()
    const board = await this.db
      .selectFrom('task_board')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', boardId)
      .executeTakeFirst()
    if (!board) throw new OperationError('Board not found', 'NOT_FOUND', 404)
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500)
    let query = this.db
      .selectFrom('board_membership as membership')
      .innerJoin('task_board as board', (join) =>
        join
          .onRef('board.id', '=', 'membership.board_id')
          .onRef('board.tenant_id', '=', 'membership.tenant_id')
      )
      .innerJoin('object_ref as ref', (join) =>
        join
          .onRef('ref.id', '=', 'membership.object_ref_id')
          .onRef('ref.tenant_id', '=', 'membership.tenant_id')
      )
      .leftJoin('task', (join) =>
        join
          .on('ref.object_type', '=', 'task')
          .onRef('task.id', '=', 'ref.object_id')
          .onRef('task.tenant_id', '=', 'ref.tenant_id')
      )
      .leftJoin('custom_entity_record as record', (join) =>
        join
          .on('ref.object_type', '=', 'custom_entity_record')
          .onRef('record.id', '=', 'ref.object_id')
          .onRef('record.tenant_id', '=', 'ref.tenant_id')
      )
      .select([
        'membership.id',
        'membership.tenant_id',
        'membership.board_id',
        'membership.object_ref_id',
        'membership.is_active',
        'membership.resolved_effect',
        'membership.winning_origin_kind',
        'membership.version',
        'board.name as board_name',
        'board.archived_at as board_archived_at',
        'ref.object_type',
        'ref.object_id',
        'ref.visibility_scope',
        'ref.owner_user_id',
      ])
      .select((eb) => eb.fn.coalesce('task.title', 'record.title').as('title'))
      .where('membership.tenant_id', '=', tenantId)
      .where('membership.board_id', '=', boardId)
      .where('ref.deleted_at', 'is', null)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('ref.object_type', '=', 'task'),
            eb('task.id', 'is not', null),
            eb('task.deleted_at', 'is', null),
          ]),
          eb.and([
            eb('ref.object_type', '=', 'custom_entity_record'),
            eb('record.id', 'is not', null),
            eb('record.archived_at', 'is', null),
            eb('ref.entity_type_definition_id', '=', eb.ref('board.primary_entity_type_id')),
          ]),
        ])
      )
      .orderBy('membership.id', 'asc')
      .limit(limit + 1)
    if (options.state !== 'all') query = query.where('membership.is_active', '=', true)
    if (options.cursor) query = query.where('membership.id', '>', options.cursor)
    if (options.origin === 'explicit') {
      query = query.where((eb) =>
        eb.exists(
          eb.selectFrom('board_membership_origin as origin')
            .select('origin.id')
            .whereRef('origin.tenant_id', '=', 'membership.tenant_id')
            .whereRef('origin.membership_id', '=', 'membership.id')
            .where('origin.origin_kind', '=', 'explicit')
            .where('origin.effect', '=', 'include')
        )
      )
    }
    const rows = await query
      .$narrowType<{ object_type: BoardMembershipListItem['object']['object_type'] }>()
      .execute()
    const page = rows.slice(0, limit)
    const origins = await this.loadOrigins(
      this.db,
      tenantId,
      page.map((row) => row.id)
    )
    return {
      items: page.map((row) => ({
        ...this.mapMembership(row, origins.get(row.id) ?? []),
        object: {
          object_type: row.object_type,
          object_id: row.object_id,
          title:
            row.visibility_scope === 'tenant' || row.owner_user_id === options.principalId
              ? row.title
              : null,
        },
      })),
      next_cursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    }
  }

  async setExplicit(
    tenantId: string,
    taskId: string,
    boardId: string,
    createdBy: string,
    effect: BoardMembershipEffect
  ): Promise<ExplicitMembershipMutationResult> {
    this.assertMembershipMutationEnabled()
    return this.db.transaction().execute(async (trx) => {
      const board = await this.lockMembershipBoard(trx, tenantId, boardId)
      const task = await this.loadTask(trx, tenantId, taskId, true)
      if (task.board_id === boardId) {
        throw new OperationError(
          'The current primary Board is controlled by legacy-primary precedence',
          'PRIMARY_BOARD_PRECEDENCE',
          409
        )
      }
      const objectRefId = await this.ensureTaskObjectRef(trx, task)
      await this.assertObjectMatchesBoardPrimaryType(trx, tenantId, board, objectRefId)
      const membershipId = await this.ensureMembership(trx, tenantId, boardId, objectRefId)
      const changed = await this.upsertOrigin(trx, {
        tenantId,
        boardId,
        membershipId,
        kind: 'explicit',
        effect,
        originKey: 'explicit',
        createdBy,
      })
      return {
        membership: await this.loadMembershipById(trx, tenantId, membershipId),
        changed,
      }
    })
  }

  /** Whether an explicit membership may be written under the current rollout mode. */
  get allowsExplicitMembershipMutations(): boolean {
    return this.mode === 'membership'
  }

  /**
   * Set a manual Board membership effect for an object inside the caller's transaction.
   *
   * This uses the same membership and explicit origin writes as `setExplicit`, so a record
   * create can put the record, its values and its membership in one commit boundary. The
   * Board type and active tenant-qualified ref are checked under a Board lock before either write.
   * The database trigger remains the final object-ref integrity check.
   */
  async includeObjectInTransaction(
    executor: Transaction<Database>,
    input: {
      tenantId: string
      boardId: string
      objectRefId: string
      createdBy: string
      effect?: BoardMembershipEffect
    }
  ): Promise<{ membership_id: string; is_active: boolean; changed: boolean }> {
    this.assertMembershipMutationEnabled()
    const board = await this.lockMembershipBoard(executor, input.tenantId, input.boardId)
    await this.assertObjectMatchesBoardPrimaryType(
      executor,
      input.tenantId,
      board,
      input.objectRefId
    )
    const membershipId = await this.ensureMembership(
      executor,
      input.tenantId,
      input.boardId,
      input.objectRefId
    )
    const changed = await this.upsertOrigin(executor, {
      tenantId: input.tenantId,
      boardId: input.boardId,
      membershipId,
      kind: 'explicit',
      effect: input.effect ?? 'include',
      originKey: 'explicit',
      createdBy: input.createdBy,
    })
    const resolved = await executor
      .selectFrom('board_membership')
      .select(['id', 'is_active'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', membershipId)
      .executeTakeFirstOrThrow()
    return { membership_id: resolved.id, is_active: resolved.is_active, changed }
  }

  /** Set a manual Board membership effect for an already-addressable custom record. */
  async includeObject(
    tenantId: string,
    boardId: string,
    objectRefId: string,
    recordId: string,
    createdBy: string,
    effect: BoardMembershipEffect = 'include'
  ): Promise<ExplicitMembershipMutationResult> {
    return this.db.transaction().execute(async (trx) => {
      await this.assertCustomRecordRef(trx, tenantId, objectRefId, recordId)
      const result = await this.includeObjectInTransaction(trx, {
        tenantId,
        boardId,
        objectRefId,
        createdBy,
        effect,
      })
      return {
        membership: await this.loadMembershipById(trx, tenantId, result.membership_id),
        changed: result.changed,
      }
    })
  }

  private async assertCustomRecordRef(
    trx: Transaction<Database>,
    tenantId: string,
    objectRefId: string,
    recordId: string
  ): Promise<void> {
    const ref = await trx
      .selectFrom('object_ref')
      .select(['object_type', 'object_id', 'deleted_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRefId)
      .executeTakeFirst()
    if (
      !ref ||
      ref.object_type !== 'custom_entity_record' ||
      ref.object_id !== recordId ||
      ref.deleted_at !== null
    ) {
      throw new OperationError('Object record not found', 'NOT_FOUND', 404)
    }
  }

  async clearObjectExplicit(
    tenantId: string,
    boardId: string,
    objectRefId: string,
    recordId: string
  ): Promise<ExplicitMembershipMutationResult> {
    this.assertMembershipMutationEnabled()
    return this.db.transaction().execute(async (trx) => {
      await this.assertCustomRecordRef(trx, tenantId, objectRefId, recordId)
      return this.clearExplicitByObjectRef(trx, tenantId, boardId, objectRefId)
    })
  }

  async clearExplicit(
    tenantId: string,
    taskId: string,
    boardId: string
  ): Promise<ExplicitMembershipMutationResult> {
    this.assertMembershipMutationEnabled()
    return this.db.transaction().execute(async (trx) => {
      const task = await this.loadTask(trx, tenantId, taskId, true)
      if (task.board_id === boardId) {
        throw new OperationError(
          'The current primary Board is controlled by legacy-primary precedence',
          'PRIMARY_BOARD_PRECEDENCE',
          409
        )
      }
      const objectRef = await trx
        .selectFrom('object_ref')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('object_type', '=', 'task')
        .where('object_id', '=', taskId)
        .executeTakeFirst()
      if (!objectRef) return { membership: null, changed: false }
      return this.clearExplicitByObjectRef(trx, tenantId, boardId, objectRef.id)
    })
  }

  private async clearExplicitByObjectRef(
    trx: Transaction<Database>,
    tenantId: string,
    boardId: string,
    objectRefId: string
  ): Promise<ExplicitMembershipMutationResult> {
    const membership = await trx
      .selectFrom('board_membership')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .where('object_ref_id', '=', objectRefId)
      .executeTakeFirst()
    if (!membership) return { membership: null, changed: false }
    await trx
      .selectFrom('board_membership')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', membership.id)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow()
    const deleted = await trx
      .deleteFrom('board_membership_origin')
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .where('membership_id', '=', membership.id)
      .where('origin_kind', '=', 'explicit')
      .where('origin_key', '=', 'explicit')
      .returning('id')
      .executeTakeFirst()
    await bumpBoardQueryEpoch(trx, tenantId)
    return {
      membership: await this.loadMembershipById(trx, tenantId, membership.id),
      changed: Boolean(deleted),
    }
  }

  private async matchFilter(
    executor: DbExecutor,
    tenantId: string,
    entityTypeKey: string,
    filter: BoardQueryFilter,
    objectRefIds: readonly string[] | null
  ): Promise<string[]> {
    try {
      return await boardQueryService.matchContentFilter(executor, {
        tenantId,
        entityTypeKey,
        filter,
        objectRefIds,
      })
    } catch (error) {
      if (error instanceof BoardQueryCompileError) throw new BoardContentFilterError(error)
      throw error
    }
  }

  private async loadFilterScopes(
    executor: DbExecutor,
    tenantId: string,
    input: { boardId?: string; taskBoards?: boolean; entityTypeId?: string }
  ): Promise<FilterScopeRow[]> {
    let query = executor
      .selectFrom('board_scope as s')
      .innerJoin('task_board as b', (join) =>
        join.onRef('b.id', '=', 's.board_id').onRef('b.tenant_id', '=', 's.tenant_id')
      )
      .innerJoin('entity_type_definition as t', (join) =>
        join.onRef('t.id', '=', 'b.primary_entity_type_id').onRef('t.tenant_id', '=', 'b.tenant_id')
      )
      .select(['s.id', 's.board_id', 's.mode', 's.filter_json', 't.key'])
      .where('s.tenant_id', '=', tenantId)
      .where('s.scope_type', '=', 'filter')
      .where('b.archived_at', 'is', null)
      .orderBy('s.board_id')
      .orderBy('s.id')
    if (input.boardId) query = query.where('s.board_id', '=', input.boardId)
    if (input.taskBoards === true) {
      query = query.where('t.backing_object_type', '=', 'task')
    } else if (input.taskBoards === false) {
      if (!input.entityTypeId) return []
      query = query.where('t.id', '=', input.entityTypeId).where('t.entity_kind', '=', 'custom')
    }
    // The filter branch of board_scope_type_check requires filter_json.
    return query.$narrowType<{ filter_json: NotNull }>().execute()
  }

  private async desiredOriginsForTask(
    executor: DbExecutor,
    task: MembershipTaskRow,
    objectRefId: string,
    targetBoardId?: string,
    filterMatches?: ReadonlyMap<string, ReadonlySet<string>>,
    unmatchable?: Set<string>
  ): Promise<DesiredOrigin[]> {
    const desired: DesiredOrigin[] = []
    if (task.board_id && (!targetBoardId || task.board_id === targetBoardId)) {
      desired.push({
        boardId: task.board_id,
        kind: 'legacy_primary',
        effect: 'include',
        originKey: 'legacy_primary',
        boardScopeId: null,
      })
    }

    let scopes = executor
      .selectFrom('board_scope as scope')
      .innerJoin('object_ref as scope_ref', (join) =>
        join
          .onRef('scope_ref.id', '=', 'scope.scope_object_ref_id')
          .onRef('scope_ref.tenant_id', '=', 'scope.tenant_id')
      )
      .select([
        'scope.id',
        'scope.board_id',
        'scope.scope_type',
        'scope.mode',
        'scope.include_descendants',
        'scope_ref.object_id as scope_object_id',
      ])
      .where('scope.tenant_id', '=', task.tenant_id)
      .where('scope_ref.deleted_at', 'is', null)
    if (targetBoardId) scopes = scopes.where('scope.board_id', '=', targetBoardId)
    for (const scope of await scopes.execute()) {
      const matches =
        scope.scope_type === 'goal'
          ? task.goal_id === scope.scope_object_id
          : task.initiative_id === scope.scope_object_id &&
            (scope.include_descendants || task.goal_id === null)
      if (!matches) continue
      desired.push({
        boardId: scope.board_id,
        kind: 'scope',
        effect: scope.mode,
        originKey: `scope:${scope.id}`,
        boardScopeId: scope.id,
      })
    }

    // A Task Board with type_rule 'on' carries the DB-managed entity_type scope for the native Task
    // type; it includes every live Task. The database maintains record origins itself, Task origins
    // are written here like every other Task scope origin.
    let typeScopes = executor
      .selectFrom('board_scope as scope')
      .innerJoin('task_board as board', (join) =>
        join
          .onRef('board.id', '=', 'scope.board_id')
          .onRef('board.tenant_id', '=', 'scope.tenant_id')
      )
      .innerJoin('entity_type_definition as type', (join) =>
        join
          .onRef('type.id', '=', 'scope.entity_type_id')
          .onRef('type.tenant_id', '=', 'scope.tenant_id')
      )
      .select(['scope.id', 'scope.board_id', 'scope.mode'])
      .where('scope.tenant_id', '=', task.tenant_id)
      .where('scope.scope_type', '=', 'entity_type')
      .where('board.archived_at', 'is', null)
      .whereRef('board.primary_entity_type_id', '=', 'scope.entity_type_id')
      .where('type.backing_type', '=', 'native_table')
      .where('type.backing_object_type', '=', 'task')
      .where('type.status', '=', 'active')
      .where('type.archived_at', 'is', null)
    if (targetBoardId) typeScopes = typeScopes.where('scope.board_id', '=', targetBoardId)
    for (const scope of await typeScopes.execute()) {
      desired.push({
        boardId: scope.board_id,
        kind: 'scope',
        effect: scope.mode,
        originKey: `scope:${scope.id}`,
        boardScopeId: scope.id,
      })
    }
    const filterScopes = filterMatches?.size === 0
      ? []
      : await this.loadFilterScopes(executor, task.tenant_id, {
          boardId: targetBoardId,
          taskBoards: true,
        })
    for (const scope of filterScopes) {
      try {
        const matches = filterMatches
          ? filterMatches.get(scope.id)?.has(objectRefId)
          : (await this.matchFilter(executor, task.tenant_id, 'task', scope.filter_json, [
              objectRefId,
            ])).length === 1
        if (matches) desired.push(filterScopeOrigin(scope))
      } catch (error) {
        if (!(error instanceof BoardContentFilterError)) throw error
        unmatchable?.add(scope.id)
      }
    }
    return desired
  }

  async syncTaskMemberships(
    executor: Transaction<Database>,
    task: MembershipTaskRow,
    targetBoardId?: string
  ): Promise<void> {
    if (!this.writesMembershipProjection) return
    const objectRefId = await this.ensureTaskObjectRef(executor, task)
    await this.projectTaskMemberships(executor, task, objectRefId, targetBoardId)
  }

  private async projectTaskMemberships(
    executor: Transaction<Database>,
    task: MembershipTaskRow,
    objectRefId: string,
    targetBoardId?: string,
    filterMatches?: ReadonlyMap<string, ReadonlySet<string>>
  ): Promise<void> {
    const unmatchable = new Set<string>()
    const desired = await this.desiredOriginsForTask(
      executor,
      task,
      objectRefId,
      targetBoardId,
      filterMatches,
      unmatchable
    )
    const desiredKeys = new Set(desired.map((origin) => `${origin.boardId}:${origin.originKey}`))

    let existingQuery = executor
      .selectFrom('board_membership_origin as origin')
      .innerJoin('board_membership as membership', (join) =>
        join
          .onRef('membership.id', '=', 'origin.membership_id')
          .onRef('membership.tenant_id', '=', 'origin.tenant_id')
      )
      .select(['origin.id', 'origin.board_id', 'origin.origin_key', 'origin.board_scope_id'])
      .where('origin.tenant_id', '=', task.tenant_id)
      .where('membership.object_ref_id', '=', objectRefId)
      .where('origin.origin_kind', 'in', ['legacy_primary', 'scope'])
    if (targetBoardId) existingQuery = existingQuery.where('origin.board_id', '=', targetBoardId)
    const existing = await existingQuery.execute()

    for (const origin of desired) {
      const membershipId = await this.ensureMembership(
        executor,
        task.tenant_id,
        origin.boardId,
        objectRefId
      )
      await this.upsertOrigin(executor, {
        tenantId: task.tenant_id,
        boardId: origin.boardId,
        membershipId,
        kind: origin.kind,
        effect: origin.effect,
        originKey: origin.originKey,
        boardScopeId: origin.boardScopeId,
      })
    }

    for (const origin of existing) {
      if (desiredKeys.has(`${origin.board_id}:${origin.origin_key}`)) continue
      if (origin.board_scope_id !== null && unmatchable.has(origin.board_scope_id)) continue
      await executor
        .deleteFrom('board_membership_origin')
        .where('tenant_id', '=', task.tenant_id)
        .where('id', '=', origin.id)
        .execute()
      await bumpBoardQueryEpoch(executor, task.tenant_id)
    }
    // Origin DML triggers own materialized resolution and version increments.
  }

  async reconcileBoardScopes(
    executor: Transaction<Database>,
    tenantId: string,
    boardId: string
  ): Promise<void> {
    if (!this.writesMembershipProjection) return
    const board = await executor
      .selectFrom('task_board as b')
      .leftJoin('entity_type_definition as t', (join) =>
        join.onRef('t.id', '=', 'b.primary_entity_type_id').onRef('t.tenant_id', '=', 'b.tenant_id')
      )
      .select(['b.primary_entity_type_id', 't.backing_object_type', 't.entity_kind'])
      .where('b.id', '=', boardId)
      .where('b.tenant_id', '=', tenantId)
      .where('b.archived_at', 'is', null)
      .executeTakeFirstOrThrow()
    const taskBoard = board.primary_entity_type_id === null || board.backing_object_type === 'task'
    const tasks = taskBoard ? await this.loadTasksForScopeReconciliation(executor, tenantId) : []
    const scopes = await this.loadFilterScopes(executor, tenantId, { boardId })
    const taskObjectRefs = new Map<string, string>()
    if (scopes.length > 0) {
      // The compiler joins the canonical ref. Legacy Tasks get that ref on their first sync.
      for (const task of tasks) {
        taskObjectRefs.set(task.id, await this.ensureTaskObjectRef(executor, task))
      }
    }

    const filterMatches = new Map<string, ReadonlySet<string>>()
    for (const scope of scopes) {
      const matches = await this.matchFilter(
        executor,
        tenantId,
        taskBoard ? 'task' : scope.key,
        scope.filter_json,
        null
      )
      if (taskBoard) {
        filterMatches.set(scope.id, new Set(matches))
      } else if (board.entity_kind === 'custom') {
        await this.reconcileRecordFilterScope(executor, tenantId, boardId, scope, new Set(matches))
      }
    }
    for (const task of tasks) {
      const objectRefId =
        taskObjectRefs.get(task.id) ?? (await this.ensureTaskObjectRef(executor, task))
      await this.projectTaskMemberships(executor, task, objectRefId, boardId, filterMatches)
    }
  }

  private async applyFilterScopeOrigin(
    executor: Transaction<Database>,
    tenantId: string,
    scope: FilterScopeRow,
    objectRefId: string
  ): Promise<void> {
    const membershipId = await this.ensureMembership(executor, tenantId, scope.board_id, objectRefId)
    await this.upsertOrigin(executor, {
      ...filterScopeOrigin(scope),
      tenantId,
      membershipId,
    })
  }

  private async reconcileRecordFilterScope(
    executor: Transaction<Database>,
    tenantId: string,
    boardId: string,
    scope: FilterScopeRow,
    matches: ReadonlySet<string>
  ): Promise<void> {
    for (const objectRefId of matches) {
      await this.applyFilterScopeOrigin(executor, tenantId, scope, objectRefId)
    }
    const existing = await executor
      .selectFrom('board_membership_origin as o')
      .innerJoin('board_membership as m', (join) =>
        join.onRef('m.id', '=', 'o.membership_id').onRef('m.tenant_id', '=', 'o.tenant_id')
      )
      .select(['o.id', 'm.object_ref_id'])
      .where('o.tenant_id', '=', tenantId)
      .where('o.board_id', '=', boardId)
      .where('o.board_scope_id', '=', scope.id)
      .execute()
    for (const origin of existing) {
      if (matches.has(origin.object_ref_id)) continue
      await executor
        .deleteFrom('board_membership_origin')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', origin.id)
        .execute()
    }
    await bumpBoardQueryEpoch(executor, tenantId)
  }

  async syncObjectContentFilters(
    executor: Transaction<Database>,
    tenantId: string,
    objectRefId: string
  ): Promise<void> {
    if (!this.writesMembershipProjection) return
    const ref = await executor
      .selectFrom('object_ref')
      .select(['id', 'object_type', 'object_id', 'entity_type_definition_id', 'deleted_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRefId)
      .executeTakeFirst()
    if (!ref) return

    if (ref.object_type === 'task') {
      if (ref.deleted_at !== null) return
      const task = await this.loadTask(executor, tenantId, ref.object_id).catch((error: unknown) => {
        if (error instanceof OperationError && error.code === 'NOT_FOUND') return null
        throw error
      })
      if (task) await this.syncTaskMemberships(executor, task)
      return
    }
    if (ref.object_type !== 'custom_entity_record') return

    const scopes = await this.loadFilterScopes(executor, tenantId, {
      taskBoards: false,
      entityTypeId: ref.entity_type_definition_id ?? undefined,
    })
    for (const scope of scopes) {
      try {
        const matches = await this.matchFilter(executor, tenantId, scope.key, scope.filter_json, [
          ref.id,
        ])
        if (matches.length === 1) {
          await this.applyFilterScopeOrigin(executor, tenantId, scope, ref.id)
        } else {
          const membership = executor
            .selectFrom('board_membership')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('board_id', '=', scope.board_id)
            .where('object_ref_id', '=', ref.id)
          const removed = await executor
            .deleteFrom('board_membership_origin')
            .where('tenant_id', '=', tenantId)
            .where('board_id', '=', scope.board_id)
            .where('board_scope_id', '=', scope.id)
            .where('membership_id', 'in', membership)
            .returning('id')
            .executeTakeFirst()
          if (removed) await bumpBoardQueryEpoch(executor, tenantId)
        }
      } catch (error) {
        if (!(error instanceof BoardContentFilterError)) throw error
        // A retired field must not block a record write or erase the rule's last result.
      }
    }
  }

  private async loadTasksForScopeReconciliation(
    executor: DbExecutor,
    tenantId: string
  ): Promise<MembershipTaskRow[]> {
    return (await executor
      .selectFrom('task')
      .select([
        'id',
        'tenant_id',
        'board_id',
        'initiative_id',
        'goal_id',
        'hat_id',
        'title',
        'description',
        'status',
        'priority',
        'due_date',
        'company_id',
        'project_id',
        'assignee_user_profile_id',
        'assigned_agent_id',
        'created_by_user_profile_id',
        'created_by_agent_id',
        'created_at',
        'updated_at',
        'deleted_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute()) as MembershipTaskRow[]
  }

  async lockTasksForScopeReconciliation(executor: DbExecutor, tenantId: string): Promise<void> {
    if (!this.writesMembershipProjection) return
    await this.loadTasksForScopeReconciliation(executor, tenantId)
  }

  async tombstoneTask(
    executor: Transaction<Database>,
    tenantId: string,
    taskId: string
  ): Promise<void> {
    const objectRef = await executor
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'task')
      .where('object_id', '=', taskId)
      .executeTakeFirst()
    if (!objectRef) return
    await executor
      .updateTable('object_ref')
      .set({
        ai_enrichment_state: 'stale',
        next_enrichment_after: null,
        deleted_at: new Date(),
        updated_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRef.id)
      .execute()
    if (!(await this.hasMembershipStorage(executor))) return
    const memberships = await executor
      .selectFrom('board_membership')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRef.id)
      .orderBy('id', 'asc')
      .forNoKeyUpdate()
      .execute()
    if (memberships.length > 0) {
      await executor
        .deleteFrom('board_membership_origin')
        .where('tenant_id', '=', tenantId)
        .where(
          'membership_id',
          'in',
          memberships.map((membership) => membership.id)
        )
        .execute()
      await bumpBoardQueryEpoch(executor, tenantId)
    }
  }

  async countActiveByBoard(
    tenantId: string,
    includeCustomRecords = false,
    boardIds?: readonly string[],
    openToAi = false
  ): Promise<Map<string, number>> {
    const rows = await countActiveTaskRefsByBoard(this.db, tenantId, boardIds, openToAi)
    const counts = new Map(rows.map((row) => [row.board_id, Number(row.count)]))
    if (!includeCustomRecords) return counts
    // Start at each supported Board so an actually empty Board is measured as zero. Unsupported
    // or unavailable types remain absent, rather than acquiring an invented zero count.
    const customRows = await countActiveCustomRecordRefsByBoard(this.db, tenantId, boardIds)
    for (const row of customRows) counts.set(row.board_id, Number(row.count))
    return counts
  }

  async ensureSystemView(
    executor: Transaction<Database>,
    tenantId: string,
    boardId: string
  ): Promise<BoardSystemViewSummary> {
    await executor
      .insertInto('board_view')
      .values({
        id: randomUUID(),
        tenant_id: tenantId,
        board_id: boardId,
        key: 'legacy-kanban',
        name: 'Kanban',
        view_type: 'kanban',
        is_system: true,
        version: 1,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict((conflict) => conflict.columns(['tenant_id', 'board_id', 'key']).doNothing())
      .execute()
    const view = await executor
      .selectFrom('board_view')
      .select(['id', 'board_id', 'key', 'name', 'view_type', 'is_system', 'version'])
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .where('key', '=', 'legacy-kanban')
      .where('is_system', '=', true)
      .executeTakeFirstOrThrow()
    await bumpBoardQueryEpoch(executor, tenantId)
    return {
      id: view.id,
      board_id: view.board_id,
      key: 'legacy-kanban',
      name: view.name,
      view_type: 'kanban',
      is_system: view.is_system,
      version: decimal(view.version),
    }
  }

  async getSystemView(tenantId: string, boardId: string): Promise<BoardSystemViewSummary | null> {
    if (this.mode !== 'membership') return null
    const view = await this.db
      .selectFrom('board_view')
      .select(['id', 'board_id', 'key', 'name', 'view_type', 'is_system', 'version'])
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .where('key', '=', 'legacy-kanban')
      .where('is_system', '=', true)
      .executeTakeFirst()
    if (!view) return null
    return {
      id: view.id,
      board_id: view.board_id,
      key: 'legacy-kanban',
      name: view.name,
      view_type: 'kanban',
      is_system: view.is_system,
      version: decimal(view.version),
    }
  }

  private async loadView(
    executor: DbExecutor,
    tenantId: string,
    boardId: string,
    viewId: string,
    forUpdate = false
  ) {
    let query = executor
      .selectFrom('board_view')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .where('id', '=', viewId)
      .where('key', '=', 'legacy-kanban')
      .where('is_system', '=', true)
    if (forUpdate) query = query.forUpdate()
    const view = await query.executeTakeFirst()
    if (!view) throw new OperationError('Board view not found', 'NOT_FOUND', 404)
    return view
  }

  private async activeViewMembers(
    executor: DbExecutor,
    tenantId: string,
    boardId: string,
    status?: string
  ) {
    let query = executor
      .selectFrom('board_membership as membership')
      .innerJoin('object_ref as ref', (join) =>
        join
          .onRef('ref.id', '=', 'membership.object_ref_id')
          .onRef('ref.tenant_id', '=', 'membership.tenant_id')
      )
      .innerJoin('task', (join) =>
        join.onRef('task.id', '=', 'ref.object_id').onRef('task.tenant_id', '=', 'ref.tenant_id')
      )
      .select(['membership.id', 'task.status', 'task.created_at', 'task.id as task_id'])
      .where('membership.tenant_id', '=', tenantId)
      .where('membership.board_id', '=', boardId)
      .where('membership.is_active', '=', true)
      .where('ref.object_type', '=', 'task')
      .where('ref.deleted_at', 'is', null)
      .where('task.deleted_at', 'is', null)
    if (status !== undefined) query = query.where('task.status', '=', status)
    return query.execute()
  }

  async getViewPositions(
    tenantId: string,
    boardId: string,
    viewId: string
  ): Promise<BoardViewPositionsResult> {
    this.assertMembershipMutationEnabled()
    const view = await this.loadView(this.db, tenantId, boardId, viewId)
    const members = await this.activeViewMembers(this.db, tenantId, boardId)
    const persisted = await this.db
      .selectFrom('board_view_item_position')
      .select(['membership_id', 'group_key', 'position', 'version'])
      .where('tenant_id', '=', tenantId)
      .where('view_id', '=', viewId)
      .execute()
    const persistedByMemberGroup = new Map(
      persisted.map((position) => [`${position.membership_id}:${position.group_key}`, position])
    )
    const groups = new Map<string, typeof members>()
    for (const member of members) {
      const key = `status:${member.status}`
      const group = groups.get(key) ?? []
      group.push(member)
      groups.set(key, group)
    }
    const items: BoardViewPositionSummary[] = []
    for (const [groupKey, groupMembers] of [...groups.entries()].sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      for (const entry of orderViewGroup(groupKey, groupMembers, persistedByMemberGroup)) {
        items.push({
          membership_id: entry.membership_id,
          group_key: groupKey,
          position: entry.position,
          version: entry.version,
        })
      }
    }
    return { items, order_version: decimal(view.version) }
  }

  async replaceViewPositions(input: {
    tenantId: string
    boardId: string
    viewId: string
    groupKey: string
    membershipIds: string[]
    expectedOrderVersion: string
  }): Promise<{ result: BoardViewPositionsResult; changed: boolean }> {
    this.assertMembershipMutationEnabled()
    if (!/^status:[^:]+$/.test(input.groupKey)) {
      throw new OperationError(
        'Board group key must use status:<task-status>',
        'VALIDATION_ERROR',
        400
      )
    }
    if (new Set(input.membershipIds).size !== input.membershipIds.length) {
      throw new OperationError('Membership IDs must be unique', 'VALIDATION_ERROR', 400)
    }
    let changed = false
    await this.db.transaction().execute(async (trx) => {
      const view = await this.loadView(trx, input.tenantId, input.boardId, input.viewId, true)
      if (decimal(view.version) !== input.expectedOrderVersion) {
        throw new OperationError(
          'Board position order changed; reload before replacing it',
          'ORDER_VERSION_CONFLICT',
          409
        )
      }
      const status = input.groupKey.slice('status:'.length)
      const members = (await this.activeViewMembers(trx, input.tenantId, input.boardId)).filter(
        (member) => member.status === status
      )
      const expectedIds = members.map((member) => member.id)
      if (!sameSet(expectedIds, input.membershipIds)) {
        throw new OperationError(
          'Position replacement must contain every live membership in the requested status group',
          'ORDER_VERSION_CONFLICT',
          409
        )
      }
      const current = await trx
        .selectFrom('board_view_item_position')
        .select(['membership_id', 'position'])
        .where('tenant_id', '=', input.tenantId)
        .where('view_id', '=', input.viewId)
        .where('group_key', '=', input.groupKey)
        .orderBy('position', 'asc')
        .orderBy('membership_id', 'asc')
        .execute()
      if (
        current.length === input.membershipIds.length &&
        current.every((row, index) => row.membership_id === input.membershipIds[index])
      ) {
        return
      }
      changed = true
      const nextVersion = (BigInt(decimal(view.version)) + 1n).toString()
      await trx
        .deleteFrom('board_view_item_position')
        .where('tenant_id', '=', input.tenantId)
        .where('view_id', '=', input.viewId)
        .where('group_key', '=', input.groupKey)
        .execute()
      await bumpBoardQueryEpoch(trx, input.tenantId)
      if (input.membershipIds.length > 0) {
        await trx
          .insertInto('board_view_item_position')
          .values(
            input.membershipIds.map((membershipId, index) => ({
              id: randomUUID(),
              tenant_id: input.tenantId,
              view_id: input.viewId,
              membership_id: membershipId,
              group_key: input.groupKey,
              position: (index + 1) * 1024,
              version: nextVersion,
              created_at: new Date(),
              updated_at: new Date(),
            }))
          )
          .execute()
        await bumpBoardQueryEpoch(trx, input.tenantId)
      }
      await trx
        .updateTable('board_view')
        .set({ version: nextVersion, updated_at: new Date() })
        .where('tenant_id', '=', input.tenantId)
        .where('board_id', '=', input.boardId)
        .where('id', '=', input.viewId)
        .execute()
      await bumpBoardQueryEpoch(trx, input.tenantId)
    })
    return {
      result: await this.getViewPositions(input.tenantId, input.boardId, input.viewId),
      changed,
    }
  }

  /** The rollout gate every Board position mutation shares, exposed for the anchor move. */
  assertPositionMutationEnabled(): void {
    this.assertMembershipMutationEnabled()
  }

  /**
   * Lock the legacy manual-order view of a Board for the rest of the caller's transaction.
   *
   * `viewId` addresses the BRD2 `board_view` identity directly; `null` resolves it by its fixed
   * `legacy-kanban` key, which is how a saved-view row for the same key reaches the one table that
   * owns manual positions. Returns null instead of throwing so the caller can try the saved-view
   * identity without distinguishing "absent" from "another tenant's".
   */
  async lockLegacyView(
    executor: DbExecutor,
    tenantId: string,
    boardId: string,
    viewId: string | null
  ): Promise<{ id: string; version: string } | null> {
    let query = executor
      .selectFrom('board_view')
      .select(['id', 'version'])
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .where('key', '=', 'legacy-kanban')
      .where('is_system', '=', true)
    if (viewId !== null) query = query.where('id', '=', viewId)
    const view = await query.forUpdate().executeTakeFirst()
    return view ? { id: view.id, version: decimal(view.version) } : null
  }

  /**
   * Lock one live Task membership of a Board together with its Task row.
   *
   * Only an active membership whose object is a live Task qualifies; everything else — another
   * tenant's ID, another Board's membership, an excluded or tombstoned one — is the same null.
   *
   * Lock order is Task → membership → object_ref, each its own `FOR NO KEY UPDATE` statement,
   * because every other writer takes them in that order: `TaskService.update` writes the Task row
   * and then resolves memberships through `board_membership_resolve_v1`. Locking the membership
   * first — or all three rows in one joined `FOR UPDATE` — closes a cycle with that writer and
   * deadlocks. The identity read before the locks takes none; every lock re-checks liveness.
   */
  async lockMoveSubject(
    executor: DbExecutor,
    tenantId: string,
    boardId: string,
    membershipId: string
  ): Promise<BoardMoveSubject | null> {
    const identity = await executor
      .selectFrom('board_membership as membership')
      .innerJoin('object_ref as ref', (join) =>
        join
          .onRef('ref.id', '=', 'membership.object_ref_id')
          .onRef('ref.tenant_id', '=', 'membership.tenant_id')
      )
      .select(['membership.object_ref_id', 'ref.object_id'])
      .where('membership.tenant_id', '=', tenantId)
      .where('membership.board_id', '=', boardId)
      .where('membership.id', '=', membershipId)
      .where('ref.object_type', '=', 'task')
      .executeTakeFirst()
    if (!identity) return null

    const task = await executor
      .selectFrom('task')
      .select(['id', 'status', 'status_id', 'priority'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', identity.object_id)
      .where('deleted_at', 'is', null)
      .forNoKeyUpdate()
      .executeTakeFirst()
    if (!task) return null

    const membership = await executor
      .selectFrom('board_membership')
      .select(['id', 'version'])
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .where('id', '=', membershipId)
      .where('object_ref_id', '=', identity.object_ref_id)
      .where('is_active', '=', true)
      .forNoKeyUpdate()
      .executeTakeFirst()
    if (!membership) return null

    const ref = await executor
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', identity.object_ref_id)
      .where('object_type', '=', 'task')
      .where('object_id', '=', task.id)
      .where('deleted_at', 'is', null)
      .forNoKeyUpdate()
      .executeTakeFirst()
    if (!ref) return null

    return {
      membership_id: membership.id,
      version: decimal(membership.version),
      task_id: task.id,
      status: task.status,
      status_id: task.status_id,
      priority: task.priority,
    }
  }

  /**
   * Resolve anchors against the complete target status group and decide the integer positions.
   *
   * Runs before the grouped field changes, so the moved membership is excluded explicitly rather
   * than by status. The group is materialized server-side from every live member, never from what
   * a client happened to load: a partial page can therefore anchor to the one neighbour it knows
   * without deleting or reordering the cards it never saw. When the neighbours leave an integer
   * gap only the moved row is written; otherwise the whole group is renumbered in one bounded
   * statement.
   */
  async planLegacyMove(
    executor: DbExecutor,
    input: {
      tenantId: string
      boardId: string
      viewId: string
      membershipId: string
      sourceGroupKey: string
      targetGroupKey: string
      beforeMembershipId: string | null
      afterMembershipId: string | null
    }
  ): Promise<LegacyMovePlan> {
    const targetStatus = input.targetGroupKey.slice('status:'.length)
    const members = await this.activeViewMembers(
      executor,
      input.tenantId,
      input.boardId,
      targetStatus
    )
    const persisted = await executor
      .selectFrom('board_view_item_position')
      .select(['membership_id', 'group_key', 'position', 'version'])
      .where('tenant_id', '=', input.tenantId)
      .where('view_id', '=', input.viewId)
      .where('group_key', '=', input.targetGroupKey)
      .execute()
    const persistedByMemberGroup = new Map(
      persisted.map((position) => [`${position.membership_id}:${position.group_key}`, position])
    )
    const current = orderViewGroup(input.targetGroupKey, members, persistedByMemberGroup)
    const others = current.filter((entry) => entry.membership_id !== input.membershipId)
    if (others.length >= MAX_MOVE_GROUP_SIZE) {
      throw new OperationError(
        `Board group exceeds the ${MAX_MOVE_GROUP_SIZE}-card manual-order bound`,
        'BOARD_GROUP_TOO_LARGE',
        409
      )
    }

    const indexOf = (anchorId: string | null): number | null => {
      if (anchorId === null) return null
      const index = others.findIndex((entry) => entry.membership_id === anchorId)
      if (index < 0) {
        throw new OperationError(
          'Move anchor is not a live card of the target group; reload the group',
          'BOARD_MOVE_ANCHOR_NOT_FOUND',
          409
        )
      }
      return index
    }
    const afterIndex = indexOf(input.afterMembershipId)
    const beforeIndex = indexOf(input.beforeMembershipId)
    if (afterIndex !== null && beforeIndex !== null && beforeIndex !== afterIndex + 1) {
      throw new OperationError(
        'Move anchors are no longer adjacent; reload the group',
        'BOARD_MOVE_ANCHOR_CONFLICT',
        409
      )
    }
    const insertAt =
      afterIndex !== null ? afterIndex + 1 : beforeIndex !== null ? beforeIndex : others.length

    const nextOrder = [
      ...others.slice(0, insertAt).map((entry) => entry.membership_id),
      input.membershipId,
      ...others.slice(insertAt).map((entry) => entry.membership_id),
    ]
    const existing = current.find((entry) => entry.membership_id === input.membershipId)
    if (
      input.sourceGroupKey === input.targetGroupKey &&
      existing?.persisted === true &&
      current.every((entry, index) => entry.membership_id === nextOrder[index])
    ) {
      return {
        tenantId: input.tenantId,
        viewId: input.viewId,
        membershipId: input.membershipId,
        targetGroupKey: input.targetGroupKey,
        position: existing.position,
        writes: [],
        noop: true,
      }
    }

    const lower = insertAt > 0 ? others[insertAt - 1] : null
    const upper = insertAt < others.length ? others[insertAt] : null
    const neighboursPersisted = others.every((entry) => entry.persisted)
    if (neighboursPersisted) {
      const lowerPosition = lower ? lower.position : -1
      const candidate =
        upper === null
          ? (lower ? lower.position : 0) + 1024
          : Math.floor((lowerPosition + upper.position) / 2)
      if (
        Number.isSafeInteger(candidate) &&
        candidate > lowerPosition &&
        (upper === null || candidate < upper.position)
      ) {
        return {
          tenantId: input.tenantId,
          viewId: input.viewId,
          membershipId: input.membershipId,
          targetGroupKey: input.targetGroupKey,
          position: candidate,
          writes: [{ membership_id: input.membershipId, position: candidate }],
          noop: false,
        }
      }
    }

    const writes = nextOrder.map((membershipId, index) => ({
      membership_id: membershipId,
      position: (index + 1) * 1024,
    }))
    return {
      tenantId: input.tenantId,
      viewId: input.viewId,
      membershipId: input.membershipId,
      targetGroupKey: input.targetGroupKey,
      position: (insertAt + 1) * 1024,
      writes,
      noop: false,
    }
  }

  /**
   * Persist a planned legacy move inside the caller's transaction and advance the view's order
   * version. The moved membership's rows under any other group of the view are removed; rows of
   * every other membership are only ever upserted, never deleted.
   */
  async applyLegacyMove(
    executor: Transaction<Database>,
    plan: LegacyMovePlan,
    currentOrderVersion: string
  ): Promise<{ position: number; order_version: string; changed: boolean }> {
    if (plan.noop) {
      return { position: plan.position, order_version: currentOrderVersion, changed: false }
    }
    const nextVersion = (BigInt(currentOrderVersion) + 1n).toString()
    const now = new Date()
    await executor
      .deleteFrom('board_view_item_position')
      .where('tenant_id', '=', plan.tenantId)
      .where('view_id', '=', plan.viewId)
      .where('membership_id', '=', plan.membershipId)
      .where('group_key', '<>', plan.targetGroupKey)
      .execute()
    await bumpBoardQueryEpoch(executor, plan.tenantId)
    await executor
      .insertInto('board_view_item_position')
      .values(
        plan.writes.map((write) => ({
          id: randomUUID(),
          tenant_id: plan.tenantId,
          view_id: plan.viewId,
          membership_id: write.membership_id,
          group_key: plan.targetGroupKey,
          position: write.position,
          version: nextVersion,
          created_at: now,
          updated_at: now,
        }))
      )
      .onConflict((conflict) =>
        conflict.columns(['tenant_id', 'view_id', 'membership_id', 'group_key']).doUpdateSet({
          position: (eb) => eb.ref('excluded.position'),
          version: (eb) => eb.ref('excluded.version'),
          updated_at: now,
        })
      )
      .execute()
    await bumpBoardQueryEpoch(executor, plan.tenantId)
    await executor
      .updateTable('board_view')
      .set({ version: nextVersion, updated_at: now })
      .where('tenant_id', '=', plan.tenantId)
      .where('id', '=', plan.viewId)
      .execute()
    await bumpBoardQueryEpoch(executor, plan.tenantId)
    return { position: plan.position, order_version: nextVersion, changed: true }
  }

  /**
   * Advance one membership's object version with a compare-and-set.
   *
   * The caller already holds the row lock from {@link lockMoveSubject}; the conditional UPDATE is
   * the second, independent guard, so a zero-row result is a conflict rather than a silent write.
   * The epoch bump after it is the last statement of an applied move's transaction.
   */
  async advanceMembershipVersion(
    executor: Transaction<Database>,
    tenantId: string,
    membershipId: string,
    expectedVersion: string
  ): Promise<string> {
    const updated = await executor
      .updateTable('board_membership')
      .set({ version: sql<string>`version + 1`, updated_at: new Date() })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', membershipId)
      .where('version', '=', expectedVersion)
      .returning('version')
      .executeTakeFirst()
    if (!updated) {
      throw new OperationError(
        'Board card changed; reload before moving it',
        'OBJECT_VERSION_CONFLICT',
        409
      )
    }
    await bumpBoardQueryEpoch(executor, tenantId)
    return decimal(updated.version)
  }
}

export const boardMembershipService = new BoardMembershipService()
