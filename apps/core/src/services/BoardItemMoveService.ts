import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { BoardViewConfigSchema, type TaskWorkflowStatusKey } from '@sara/contracts'
import { type Database, getDatabase } from '../config/database'
import { TASK_PRIORITIES, TASK_STATUSES } from '../config/workspaceTaskReadLimits'
import { OperationError } from '../utils/errors'
import { boardMembershipService, type BoardMoveSubject } from './BoardMembershipService'
import { boardTaskStatusService } from './BoardTaskStatusService'
import { boardViewConfigService } from './BoardViewConfigService'
import {
  BoardCellValueConflictError,
  BoardSelectMoveSourceConflictError,
  entityValueService,
  isBoardCellWriteConflict,
  type BoardCellValueToken,
} from './EntityValueService'
import type { RequestActorContext } from './logging/types'
import { type Task, taskService } from './TaskService'

/**
 * BRD-M07 anchor-based Board item move (`boards.items.move`).
 *
 * One transaction: authorize → lock and compare versions → validate anchors → change the grouped
 * field through its canonical write authority → renumber integer positions (legacy view only) →
 * advance the membership's object version. Post-commit side effects of the Task write run only
 * after that transaction has committed.
 *
 * Two view kinds, selected by the view identity the caller addresses:
 *
 * - The legacy Task Kanban (`board_view`, key `legacy-kanban`, `order_mode = manual`). Groups are
 *   `status:<task status>`; anchors place the card between its neighbours; positions are integers
 *   and `expected_order_version` is `board_view.version`.
 * - A saved custom view (`board_view_config`, any other key). V1 custom views are query-sorted —
 *   `board_view_config_order_mode_check` enforces it — so a move there only changes the grouped
 *   field, never a position. Anchors and same-group reorders are denied (`sorted_view`), and
 *   `expected_order_version` is the view's `config_revision`, so a view whose grouping changed
 *   underneath the client is a conflict rather than a write to the wrong field.
 *
 * `expected_object_version` is `board_membership.version` in both kinds and is advanced by every
 * applied move. The grouped-field write goes through the field's canonical authority: Task
 * `status`/`priority` through `TaskService.updateWithinTransaction`, with Task close-readiness
 * re-validated server-side before a move into `done`. An active same-Board non-system membership
 * select, including a Task Board's own select, uses the canonical cell writer with an explicit
 * observed cell token in this transaction;
 * other custom fields remain denied rather than becoming last-write-wins writes.
 *
 * `expected_source_group_key` is the group the client saw the card in. The membership version does
 * not advance when a Task's status or priority changes through any other writer, so without this
 * compare a drag from a stale lane would silently overwrite another user's change.
 *
 * Board query epoch: `BoardMembershipService.applyLegacyMove` bumps it after each of its three
 * writes and `advanceMembershipVersion` after the CAS, all on the move's transaction (the four sites
 * are pinned in `BoardQueryEpoch.test.ts`); the bump after the CAS is the last statement before
 * commit. An unchanged drop writes nothing and does not bump. The Task status/priority write
 * advances the epoch through the `task` trigger.
 *
 * Idempotency: CoreEngine persists a failed result under its idempotency key as well as a
 * successful one, so a retry with the same key replays the failure. A client MUST mint a new
 * idempotency key after any 5xx or retryable error (`BOARD_MOVE_RETRY`, `IDEMPOTENCY_IN_PROGRESS`
 * once it has cleared) and reuse a key only to re-send the identical request after a transport
 * failure whose outcome it never saw.
 */

export const BOARD_ITEM_MOVE_DENIAL_REASONS = [
  'sorted_view',
  'view_not_grouped',
  'readonly_group_field',
  'multivalue_group_field',
  'grouped_field_cas_unavailable',
] as const
export type BoardItemMoveDenialReason = (typeof BOARD_ITEM_MOVE_DENIAL_REASONS)[number]

/** A capability refusal. The `code` is stable per reason so a client can branch without parsing. */
export class BoardItemMoveDeniedError extends OperationError {
  constructor(
    public readonly reason: BoardItemMoveDenialReason,
    message: string
  ) {
    super(message, `BOARD_MOVE_DENIED_${reason.toUpperCase()}`, 422)
    this.name = 'BoardItemMoveDeniedError'
  }
}

/** Serialization failure or deadlock victim: nothing was written and the same move may be retried. */
const RETRYABLE_SQLSTATES = new Set(['40P01', '40001'])

/**
 * The card is no longer in the group the client dragged it from. Carries the current group so the
 * client can reconcile without another read.
 */
export class BoardMoveSourceConflictError extends OperationError {
  constructor(public readonly current_group_key: string) {
    super('Board card changed; reload before moving it', 'OBJECT_VERSION_CONFLICT', 409)
    this.name = 'BoardMoveSourceConflictError'
  }
}

export interface BoardItemMoveInput {
  tenantId: string
  /** The authenticated human user; owns private saved views. */
  actorUserId: string
  actorContext: RequestActorContext | undefined
  boardId: string
  viewId: string
  membershipId: string
  /** The group the client saw the card in; compared under lock with its current group. */
  expectedSourceGroupKey: string
  targetGroupKey: string
  targetStatusId?: string
  waitingReason?: string | null
  beforeMembershipId: string | null
  afterMembershipId: string | null
  expectedObjectVersion: string
  expectedOrderVersion: string
  /** Required for a custom select; null is a cell the caller observed empty. */
  expectedCellToken?: BoardCellValueToken | null
  /** Trusted CoreEngine decision: the direct-human Board cell writer's source fence. */
  customCellWriteAuthorized?: boolean
}

export interface BoardItemMoveResult {
  membership_id: string
  board_id: string
  view_id: string
  view_kind: 'legacy_manual' | 'saved_sorted'
  previous_group_key: string
  group_key: string
  /** Integer position in the target group; null for query-sorted saved views. */
  position: number | null
  object_version: string
  order_version: string
  changed: boolean
}

/** The grouped fields a Task move can write, each through `TaskService`. */
const TASK_GROUP_FIELDS = {
  status: TASK_STATUSES as readonly string[],
  priority: TASK_PRIORITIES as readonly string[],
} as const
type TaskGroupField = keyof typeof TASK_GROUP_FIELDS

/** Native Task fields the adapter registry exposes that a lane drop must never write. */
const READONLY_TASK_FIELDS = new Set(['title', 'description', 'due_date', 'completed_at'])
const MULTIVALUE_FIELD_TYPES = new Set(['multi_select', 'relation', 'user', 'ai_employee'])
const DERIVED_FIELD_TYPES = new Set(['formula', 'rollup'])

/**
 * The slice of a saved view config a move depends on. Parsed leniently on purpose: the full
 * config is validated when a view is saved, and a move must not start refusing because an
 * unrelated display setting gained a property.
 */
const savedViewMoveConfigSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  order_mode: z.enum(['manual', 'sorted']),
  query: z.object({
    scope: z.object({ entity_type_key: z.string(), board_id: z.string().uuid().optional() }),
  }),
  grouping: z
    .object({
      group_by: z.object({ field_key: z.string(), field_type: z.string() }),
      subgroup_by: z.unknown().nullable().optional(),
    })
    .nullable(),
})

export interface SavedViewRow {
  id: string
  key: string
  view_type: string
  config_json: unknown
  config_revision: string
  is_default: boolean
  visibility: string
  owner_user_id: string | null
  archived_at: Date | null
}

type ResolvedView =
  | { kind: 'legacy_manual'; id: string; orderVersion: string; groupField: 'status' }
  | {
      kind: 'saved_sorted'
      id: string
      orderVersion: string
      entityTypeKey: string
      schemaVersion: number | null
      subgrouped: boolean
      groupField: string
      groupFieldType: string
    }

function parseGroupKey(groupKey: string): { field: string; value: string } {
  const separator = groupKey.indexOf(':')
  if (separator <= 0) {
    throw new OperationError(
      'Board group key must use <field_key>:<value>',
      'BOARD_MOVE_INVALID_GROUP',
      400
    )
  }
  return { field: groupKey.slice(0, separator), value: groupKey.slice(separator + 1) }
}

function notFound(): OperationError {
  return new OperationError('Board item not found', 'NOT_FOUND', 404)
}

/**
 * The two reads the move owns outright: the Board's writability and the saved-view identity.
 * `board_view_config` is read by SQL because this line has no typed table or service for it yet,
 * and its presence is probed so a database without migration train 4 answers NOT_FOUND for a
 * non-legacy view instead of failing.
 */
export const boardItemMoveStore = {
  async assertBoardWritable(
    trx: Transaction<Database>,
    tenantId: string,
    boardId: string
  ): Promise<void> {
    const board = await trx
      .selectFrom('task_board')
      .select(['id', 'archived_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', boardId)
      .forShare()
      .executeTakeFirst()
    if (!board) throw new OperationError('Board not found', 'NOT_FOUND', 404)
    if (board.archived_at !== null) {
      throw new OperationError('Archived Boards cannot be edited', 'BOARD_ARCHIVED', 409)
    }
  },

  async loadSavedView(
    trx: Transaction<Database>,
    tenantId: string,
    boardId: string,
    viewId: string
  ): Promise<SavedViewRow | null> {
    const presence = await sql<{
      present: string | null
    }>`SELECT to_regclass('public.board_view_config')::text AS present`.execute(trx)
    if (!presence.rows[0]?.present) return null
    const rows = await sql<SavedViewRow>`
      SELECT id, key, view_type, config_json, config_revision::text AS config_revision,
             visibility, owner_user_id, archived_at, is_default
      FROM public.board_view_config
      WHERE tenant_id = ${tenantId} AND board_id = ${boardId} AND id = ${viewId}
      FOR SHARE
    `.execute(trx)
    return rows.rows[0] ?? null
  },

  /** Lock the live included membership returned by the Board query for a Board-local cell move. */
  async lockCustomMoveSubject(
    trx: Transaction<Database>,
    tenantId: string,
    boardId: string,
    membershipId: string
  ): Promise<{ version: string } | null> {
    const membership = await trx
      .selectFrom('board_membership')
      .select('version')
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .where('id', '=', membershipId)
      .where('is_active', '=', true)
      .where('resolved_effect', '=', 'include')
      .forNoKeyUpdate()
      .executeTakeFirst()
    return membership ? { version: String(membership.version) } : null
  },

  /** Resolve one active same-Board non-system select on a custom record or native Task Board. */
  async loadCustomSelectField(
    trx: Transaction<Database>,
    tenantId: string,
    boardId: string,
    entityTypeKey: string,
    schemaVersion: number,
    fieldKey: string
  ): Promise<string | null> {
    const board = await trx
      .selectFrom('task_board')
      .select('primary_entity_type_id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', boardId)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!board?.primary_entity_type_id) return null
    const entity = await trx
      .selectFrom('entity_type_definition')
      .select(['id', 'schema_version', 'entity_kind', 'backing_type', 'backing_object_type'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', board.primary_entity_type_id)
      .where('key', '=', entityTypeKey)
      .where('status', '=', 'active')
      .where('archived_at', 'is', null)
      .forShare()
      .executeTakeFirst()
    if (
      !entity ||
      entity.schema_version !== schemaVersion ||
      (entityTypeKey === 'task'
        ? entity.entity_kind !== 'system' ||
          entity.backing_type !== 'native_table' ||
          entity.backing_object_type !== 'task'
        : entity.entity_kind !== 'custom' || entity.backing_type !== 'generic_record')
    )
      return null
    const fields = await trx
      .selectFrom('entity_field_definition')
      .select([
        'id',
        'field_type',
        'scope',
        'board_id',
        'is_system',
        'native_column',
        'archived_at',
        'retired_in_schema_version',
      ])
      .where('tenant_id', '=', tenantId)
      .where('entity_type_id', '=', entity.id)
      .where('key', '=', fieldKey)
      .forShare()
      .execute()
    const active = fields.filter(
      (field) => field.archived_at === null && field.retired_in_schema_version === null
    )
    if (active.length !== 1) return null
    const field = active[0]!
    return field.scope === 'board_membership' &&
      field.board_id === boardId &&
      field.field_type === 'select' &&
      !field.is_system &&
      field.native_column === null
      ? field.id
      : null
  },
}

export interface BoardItemMoveDependencies {
  db: Kysely<Database>
  store: typeof boardItemMoveStore
  viewConfigs: Pick<typeof boardViewConfigService, 'computeCurrentDefault'>
  memberships: Pick<
    typeof boardMembershipService,
    | 'assertPositionMutationEnabled'
    | 'lockLegacyView'
    | 'lockMoveSubject'
    | 'planLegacyMove'
    | 'applyLegacyMove'
    | 'advanceMembershipVersion'
  >
  tasks: Pick<typeof taskService, 'updateWithinTransaction' | 'afterTaskUpdateCommitted'>
  values: Pick<
    typeof entityValueService,
    'moveSelectCellWithinTransaction' | 'currentSelectCellAfterConflict'
  >
}

export class BoardItemMoveService {
  private readonly deps: BoardItemMoveDependencies

  constructor(deps?: Partial<BoardItemMoveDependencies>) {
    this.deps = {
      db: deps?.db ?? getDatabase(),
      store: deps?.store ?? boardItemMoveStore,
      viewConfigs: deps?.viewConfigs ?? boardViewConfigService,
      memberships: deps?.memberships ?? boardMembershipService,
      tasks: deps?.tasks ?? taskService,
      values: deps?.values ?? entityValueService,
    }
  }

  async move(input: BoardItemMoveInput): Promise<BoardItemMoveResult> {
    if (
      input.beforeMembershipId === input.membershipId ||
      input.afterMembershipId === input.membershipId
    ) {
      throw new OperationError(
        'A moved card cannot be its own anchor',
        'BOARD_MOVE_SELF_ANCHOR',
        400
      )
    }
    if (input.beforeMembershipId !== null && input.beforeMembershipId === input.afterMembershipId) {
      throw new OperationError(
        'Move anchors must name two different cards',
        'BOARD_MOVE_ANCHOR_CONFLICT',
        400
      )
    }
    const target = parseGroupKey(input.targetGroupKey)
    this.deps.memberships.assertPositionMutationEnabled()

    let committedTask: { task: Task; previousStatus: string } | null = null
    let attemptedCustomFieldId: string | null = null
    const result = await this.inTransaction(async (trx) => {
      await this.deps.store.assertBoardWritable(trx, input.tenantId, input.boardId)
      const view = await this.resolveView(trx, input)
      if (view.orderVersion !== input.expectedOrderVersion) {
        throw new OperationError(
          view.kind === 'legacy_manual'
            ? 'Board position order changed; reload before moving'
            : 'Board view changed; reload before moving',
          'ORDER_VERSION_CONFLICT',
          409
        )
      }
      const boardSelectMove =
        view.kind === 'saved_sorted' &&
        (view.entityTypeKey !== 'task' ||
          (view.groupFieldType === 'select' &&
            !Object.hasOwn(TASK_GROUP_FIELDS, view.groupField) &&
            !READONLY_TASK_FIELDS.has(view.groupField)))
      if (boardSelectMove && view.kind === 'saved_sorted') {
        if (!input.customCellWriteAuthorized) {
          throw new OperationError(
            'Only a direct human UI request may move a Board-local cell',
            'POLICY_VIOLATION',
            403
          )
        }
        if (
          view.groupFieldType !== 'select' ||
          view.schemaVersion === null ||
          view.subgrouped ||
          input.beforeMembershipId !== null ||
          input.afterMembershipId !== null
        ) {
          throw new BoardItemMoveDeniedError(
            'grouped_field_cas_unavailable',
            'This Board-local grouping cannot take a move'
          )
        }
        if (!Object.hasOwn(input, 'expectedCellToken') || input.expectedCellToken === undefined) {
          throw new OperationError(
            'A Board-local move requires the observed cell token',
            'BOARD_MOVE_CELL_TOKEN_REQUIRED',
            400
          )
        }
        const source = parseGroupKey(input.expectedSourceGroupKey)
        if (source.field !== view.groupField || target.field !== view.groupField) {
          throw new OperationError(
            'Move group does not match the saved view',
            'BOARD_MOVE_INVALID_GROUP',
            409
          )
        }
        const fieldId = await this.deps.store.loadCustomSelectField(
          trx,
          input.tenantId,
          input.boardId,
          view.entityTypeKey,
          view.schemaVersion,
          view.groupField
        )
        if (fieldId === null) {
          throw new BoardItemMoveDeniedError(
            'grouped_field_cas_unavailable',
            'Saved Board-local select field is unavailable'
          )
        }
        attemptedCustomFieldId = fieldId
        const subject = await this.deps.store.lockCustomMoveSubject(
          trx,
          input.tenantId,
          input.boardId,
          input.membershipId
        )
        if (!subject) throw notFound()
        if (subject.version !== input.expectedObjectVersion) {
          throw new OperationError(
            'Board card changed; reload before moving it',
            'OBJECT_VERSION_CONFLICT',
            409
          )
        }
        if (source.value === target.value) {
          throw new BoardItemMoveDeniedError(
            'sorted_view',
            'This view is sorted by its query; cards cannot be reordered within a group'
          )
        }
        await this.deps.values.moveSelectCellWithinTransaction(
          trx,
          input.tenantId,
          {
            board_id: input.boardId,
            board_membership_id: input.membershipId,
            field_id: fieldId,
            field_key: view.groupField,
            expected: input.expectedCellToken,
            expected_source_option_key: source.value,
            target_option_key: target.value,
          },
          { type: 'user', id: input.actorUserId }
        )
        const objectVersion = await this.deps.memberships.advanceMembershipVersion(
          trx,
          input.tenantId,
          input.membershipId,
          input.expectedObjectVersion
        )
        return {
          membership_id: input.membershipId,
          board_id: input.boardId,
          view_id: view.id,
          view_kind: 'saved_sorted',
          previous_group_key: input.expectedSourceGroupKey,
          group_key: input.targetGroupKey,
          position: null,
          object_version: objectVersion,
          order_version: view.orderVersion,
          changed: true,
        } satisfies BoardItemMoveResult
      }
      const groupField = this.assertMovable(view, input, target)

      const subject = await this.deps.memberships.lockMoveSubject(
        trx,
        input.tenantId,
        input.boardId,
        input.membershipId
      )
      if (!subject) throw notFound()
      if (subject.version !== input.expectedObjectVersion) {
        throw new OperationError(
          'Board card changed; reload before moving it',
          'OBJECT_VERSION_CONFLICT',
          409
        )
      }
      const currentValue = subject[groupField]
      const previousGroupKey = `${groupField}:${currentValue}`
      if (previousGroupKey !== input.expectedSourceGroupKey) {
        throw new BoardMoveSourceConflictError(previousGroupKey)
      }
      const namedStatusChanged = groupField === 'status' &&
        input.targetStatusId !== undefined && input.targetStatusId !== subject.status_id
      const groupedFieldChanged = currentValue !== target.value || namedStatusChanged
      if (view.kind === 'saved_sorted' && !groupedFieldChanged) {
        throw new BoardItemMoveDeniedError(
          'sorted_view',
          'This view is sorted by its query; cards cannot be reordered within a group'
        )
      }

      const plan =
        view.kind === 'legacy_manual'
          ? await this.deps.memberships.planLegacyMove(trx, {
              tenantId: input.tenantId,
              boardId: input.boardId,
              viewId: view.id,
              membershipId: input.membershipId,
              sourceGroupKey: previousGroupKey,
              targetGroupKey: input.targetGroupKey,
              beforeMembershipId: input.beforeMembershipId,
              afterMembershipId: input.afterMembershipId,
            })
          : null

      let fieldChanged = false
      if (groupedFieldChanged) {
        committedTask = await this.writeGroupedField(trx, input, subject, groupField, target.value)
        fieldChanged = true
      }

      let position: number | null = null
      let orderVersion = view.orderVersion
      let positionChanged = false
      if (plan) {
        const applied = await this.deps.memberships.applyLegacyMove(trx, plan, view.orderVersion)
        position = applied.position
        orderVersion = applied.order_version
        positionChanged = applied.changed
      }

      const changed = fieldChanged || positionChanged
      const objectVersion = changed
        ? await this.deps.memberships.advanceMembershipVersion(
            trx,
            input.tenantId,
            input.membershipId,
            input.expectedObjectVersion
          )
        : subject.version

      return {
        membership_id: input.membershipId,
        board_id: input.boardId,
        view_id: view.id,
        view_kind: view.kind,
        previous_group_key: previousGroupKey,
        group_key: input.targetGroupKey,
        position,
        object_version: objectVersion,
        order_version: orderVersion,
        changed,
      } satisfies BoardItemMoveResult
    }).catch(async (error: unknown) => {
      if (error instanceof BoardSelectMoveSourceConflictError) {
        throw new BoardMoveSourceConflictError(`${error.fieldKey}:${error.currentOptionKey}`)
      }
      if (attemptedCustomFieldId !== null && isBoardCellWriteConflict(error)) {
        const current = await this.deps.values.currentSelectCellAfterConflict(input.tenantId, {
          board_id: input.boardId,
          board_membership_id: input.membershipId,
          field_id: attemptedCustomFieldId,
        })
        throw new BoardCellValueConflictError(
          'Board select cell changed; reload before moving it',
          current
        )
      }
      if (
        attemptedCustomFieldId !== null &&
        (error as { code?: unknown } | null)?.code === '42703'
      ) {
        throw new OperationError(
          'Board cell edits are unavailable until value revisions are installed in this database',
          'VALUE_REVISION_STORAGE_ABSENT',
          503
        )
      }
      throw error
    })

    const committed = committedTask as { task: Task; previousStatus: string } | null
    if (committed) {
      await this.deps.tasks.afterTaskUpdateCommitted(
        committed.task,
        committed.previousStatus,
        input.actorContext
      )
    }
    return result
  }

  /**
   * Run the move transaction, answering a deadlock or serialization failure with a stable,
   * retryable 409 instead of a 500. The transaction rolled back, so nothing was written.
   */
  private async inTransaction<T>(work: (trx: Transaction<Database>) => Promise<T>): Promise<T> {
    try {
      return await this.deps.db.transaction().execute(work)
    } catch (error) {
      const sqlState = (error as { code?: unknown } | null)?.code
      if (typeof sqlState === 'string' && RETRYABLE_SQLSTATES.has(sqlState)) {
        throw new OperationError(
          'Board move collided with a concurrent change; retry with a new idempotency key',
          'BOARD_MOVE_RETRY',
          409
        )
      }
      throw error
    }
  }

  /**
   * Address the view by its ID in the legacy identity first, then in the saved-view identity. A
   * saved-view row for the `legacy-kanban` key is the same view, so it resolves to the legacy
   * `board_view` row that owns manual positions. A private view of another user is NOT_FOUND,
   * exactly like another tenant's.
   */
  private async resolveView(
    trx: Transaction<Database>,
    input: BoardItemMoveInput
  ): Promise<ResolvedView> {
    const legacy = await this.deps.memberships.lockLegacyView(
      trx,
      input.tenantId,
      input.boardId,
      input.viewId
    )
    if (legacy) {
      return {
        kind: 'legacy_manual',
        id: legacy.id,
        orderVersion: legacy.version,
        groupField: 'status',
      }
    }

    const saved = await this.deps.store.loadSavedView(
      trx,
      input.tenantId,
      input.boardId,
      input.viewId
    )
    if (!saved) throw new OperationError('Board view not found', 'NOT_FOUND', 404)
    if (saved.visibility === 'private' && saved.owner_user_id !== input.actorUserId) {
      throw new OperationError('Board view not found', 'NOT_FOUND', 404)
    }
    if (saved.archived_at !== null) {
      throw new OperationError('Archived Board views cannot be edited', 'BOARD_VIEW_ARCHIVED', 409)
    }
    if (saved.key === 'legacy-kanban') {
      const resolved = await this.deps.memberships.lockLegacyView(
        trx,
        input.tenantId,
        input.boardId,
        null
      )
      if (!resolved) throw new OperationError('Board view not found', 'NOT_FOUND', 404)
      return {
        kind: 'legacy_manual',
        id: resolved.id,
        orderVersion: resolved.version,
        groupField: 'status',
      }
    }

    let moveConfig = saved.config_json
    {
      const fullConfig = BoardViewConfigSchema.safeParse(moveConfig)
      if (fullConfig.success) {
        // Scope, private visibility and archive checks above also guard the shared resolver.
        // Use its validated current revision, never a blind version bump or stored writeback.
        const computed = await this.deps.viewConfigs.computeCurrentDefault(trx, {
          ...saved,
          tenant_id: input.tenantId,
          board_id: input.boardId,
        }, fullConfig.data)
        if (computed) moveConfig = computed
      }
    }
    const parsed = savedViewMoveConfigSchema.safeParse(moveConfig)
    if (!parsed.success) {
      throw new OperationError('Stored Board view configuration is invalid', 'DATA_ERROR', 500)
    }
    if (parsed.data.order_mode !== 'sorted') {
      // The database admits only the legacy key as manual; anything else is corrupt storage.
      throw new OperationError('Stored Board view order mode is invalid', 'DATA_ERROR', 500)
    }
    if (parsed.data.grouping === null) {
      throw new BoardItemMoveDeniedError('view_not_grouped', 'This view is not grouped')
    }
    const group = parsed.data.grouping.group_by
    const boardSelectGroup =
      group.field_type === 'select' &&
      !Object.hasOwn(TASK_GROUP_FIELDS, group.field_key) &&
      !READONLY_TASK_FIELDS.has(group.field_key)
    if (
      (parsed.data.query.scope.entity_type_key !== 'task' || boardSelectGroup) &&
      (parsed.data.query.scope.board_id !== input.boardId ||
        parsed.data.schema_version === undefined)
    ) {
      throw new OperationError('Stored Board-local view scope is invalid', 'DATA_ERROR', 500)
    }
    return {
      kind: 'saved_sorted',
      id: saved.id,
      orderVersion: saved.config_revision,
      entityTypeKey: parsed.data.query.scope.entity_type_key,
      schemaVersion: parsed.data.schema_version ?? null,
      subgrouped: parsed.data.grouping.subgroup_by != null,
      groupField: parsed.data.grouping.group_by.field_key,
      groupFieldType: parsed.data.grouping.group_by.field_type,
    }
  }

  /**
   * Capability checks that do not depend on the card: returns the Task field a move writes, or
   * refuses with a stable denial reason.
   */
  private assertMovable(
    view: ResolvedView,
    input: BoardItemMoveInput,
    target: { field: string; value: string }
  ): TaskGroupField {
    if (view.kind === 'saved_sorted') {
      if (input.beforeMembershipId !== null || input.afterMembershipId !== null) {
        throw new BoardItemMoveDeniedError(
          'sorted_view',
          'This view is sorted by its query; cards cannot be placed between neighbours'
        )
      }
      if (MULTIVALUE_FIELD_TYPES.has(view.groupFieldType)) {
        throw new BoardItemMoveDeniedError(
          'multivalue_group_field',
          'Cards grouped by a multi-value field cannot be moved between groups'
        )
      }
      if (DERIVED_FIELD_TYPES.has(view.groupFieldType)) {
        throw new BoardItemMoveDeniedError(
          'readonly_group_field',
          'Cards grouped by a computed field cannot be moved between groups'
        )
      }
      if (view.entityTypeKey === 'task' && READONLY_TASK_FIELDS.has(view.groupField)) {
        throw new BoardItemMoveDeniedError(
          'readonly_group_field',
          'This Task field cannot be changed by moving a card'
        )
      }
      if (view.entityTypeKey !== 'task' || !(view.groupField in TASK_GROUP_FIELDS)) {
        throw new BoardItemMoveDeniedError(
          'grouped_field_cas_unavailable',
          'Moving cards grouped by this field is not available yet'
        )
      }
    }

    const field = view.groupField as TaskGroupField
    if (target.field !== field) {
      throw new OperationError(
        `This view groups by ${field}; reload before moving`,
        'BOARD_MOVE_INVALID_GROUP',
        409
      )
    }
    if (!TASK_GROUP_FIELDS[field].includes(target.value)) {
      throw new OperationError(
        `Unknown ${field} group "${target.value}"`,
        'BOARD_MOVE_INVALID_GROUP',
        400
      )
    }
    return field
  }

  /**
   * Change a Task's grouped field within the move transaction. TaskService checks completion
   * readiness before writing the status, so a failed check also leaves positions untouched.
   */
  private async writeGroupedField(
    trx: Transaction<Database>,
    input: BoardItemMoveInput,
    subject: BoardMoveSubject,
    field: TaskGroupField,
    value: string
  ): Promise<{ task: Task; previousStatus: string }> {
    if (field === 'status' && input.targetStatusId !== undefined) {
      const target = await boardTaskStatusService.resolve(trx, {
        tenantId: input.tenantId, boardId: input.boardId, statusId: input.targetStatusId,
      })
      if (target?.legacy_status !== value) {
        throw new OperationError('Target status does not belong to this group', 'BOARD_MOVE_INVALID_GROUP', 400)
      }
    }
    return this.deps.tasks.updateWithinTransaction(
      trx,
      subject.task_id,
      field === 'status'
        ? {
            status: value as TaskWorkflowStatusKey,
            ...(input.targetStatusId !== undefined ? { statusId: input.targetStatusId } : {}),
            ...(input.waitingReason !== undefined ? { waitingReason: input.waitingReason } : {}),
          }
        : { priority: value as never },
      input.actorContext,
      input.tenantId
    )
  }
}

export const boardItemMoveService = new BoardItemMoveService()
