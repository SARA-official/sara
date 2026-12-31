import { sql, type Kysely, type Selectable, type Transaction } from 'kysely'
import { jsonArrayFrom } from 'kysely/helpers/postgres'
import type { z } from 'zod'
import {
  TASK_STATUS_GROUP_KEYS,
  type BoardTaskStatus,
  type BoardTaskStatusCatalog,
  type BoardTaskStatusCreateSchema,
  type BoardTaskStatusUpdateSchema,
  type BoardTaskStatusDeleteSchema,
  type TaskStatusGroupKey,
  type TaskWorkflowStatusKey,
} from '@sara/contracts'
import { getDatabase, type Database, type TaskBoardStatusTable } from '../config/database'
import { OperationError } from '../utils/errors'
import { auditLogService } from './logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from './logging/types'
import type { TaskService } from './TaskService'

type StatusRow = Selectable<TaskBoardStatusTable>
type StatusScope = { tenantId: string; boardId: string }

const GROUP_WORKFLOW_STATUS: Record<TaskStatusGroupKey, TaskWorkflowStatusKey> = {
  inbox: 'backlog',
  todo: 'todo',
  in_progress: 'in_progress',
  waiting: 'in_progress',
  review: 'review',
  complete: 'done',
  closed_not_done: 'cancelled',
}

export const taskStatusJoin = sql`
  left join task_board_status as board_status
    on board_status.tenant_id = task.tenant_id
   and board_status.board_id = task.board_id
   and board_status.id = task.status_id
`

export const legacyTaskStatusDisplay = {
  backlog: { group: 'todo', label: 'Backlog' },
  todo: { group: 'todo', label: 'To do' },
  in_progress: { group: 'in_progress', label: 'In progress' },
  review: { group: 'review', label: 'Review' },
  done: { group: 'complete', label: 'Done' },
  cancelled: { group: 'closed_not_done', label: 'Cancelled' },
} as const satisfies Record<TaskWorkflowStatusKey, { group: TaskStatusGroupKey; label: string }>

const legacyDisplayEntries = Object.entries(legacyTaskStatusDisplay)
export const taskStatusGroupSql = sql<TaskStatusGroupKey>`
  coalesce(board_status.status_group, case task.status
    ${sql.join(
      legacyDisplayEntries.map(
        ([status, value]) => sql`when ${sql.lit(status)} then ${sql.lit(value.group)}`
      ),
      sql` `
    )}
  end)
`
export const taskStatusLabelSql = sql<string>`
  coalesce(board_status.label, case task.status
    ${sql.join(
      legacyDisplayEntries.map(
        ([status, value]) => sql`when ${sql.lit(status)} then ${sql.lit(value.label)}`
      ),
      sql` `
    )}
  end)
`

function toStatus(row: StatusRow, defaultStatusId: string | null): BoardTaskStatus {
  return {
    id: row.id,
    status_group: row.status_group,
    label: row.label,
    color: row.color,
    sort_order: row.sort_order,
    parked: row.parked,
    is_default: row.id === defaultStatusId,
    legacy_status: row.legacy_status,
  }
}

function statusNotFound() {
  return new OperationError('Task status not found for this Board', 'TASK_STATUS_NOT_FOUND', 404)
}

export function requireWaitingReason(reason: string | null | undefined): string {
  const value = reason?.trim()
  if (!value) {
    throw new OperationError(
      'A Waiting task needs a reason explaining whom or what it is waiting for',
      'TASK_WAITING_REASON_REQUIRED',
      400
    )
  }
  return value
}

export class BoardTaskStatusService {
  constructor(private readonly injectedDb?: Kysely<Database>) {}

  private get db() {
    return this.injectedDb ?? getDatabase()
  }

  private statuses(db: Kysely<Database>, scope: StatusScope) {
    return db
      .selectFrom('task_board_status')
      .selectAll()
      .where('tenant_id', '=', scope.tenantId)
      .where('board_id', '=', scope.boardId)
  }

  private board(db: Kysely<Database>, scope: StatusScope) {
    return db
      .selectFrom('task_board')
      .select('default_status_id')
      .where('tenant_id', '=', scope.tenantId)
      .where('id', '=', scope.boardId)
      .where('archived_at', 'is', null)
  }

  private async lockBoard(trx: Transaction<Database>, scope: StatusScope) {
    // Serialize catalog edits while allowing new Tasks to take the Board FK's key-share lock.
    const board = await this.board(trx, scope).forNoKeyUpdate().executeTakeFirst()
    if (!board) throw new OperationError('Board not found', 'NOT_FOUND', 404)
    return board
  }

  async list(scope: StatusScope): Promise<BoardTaskStatusCatalog> {
    const board = await this.board(this.db, scope)
      .select(() =>
        jsonArrayFrom(this.statuses(this.db, scope).orderBy('sort_order').orderBy('id')).as(
          'statuses'
        )
      )
      .executeTakeFirst()
    if (!board) throw new OperationError('Board not found', 'NOT_FOUND', 404)
    return {
      default_status_id: board.default_status_id,
      groups: TASK_STATUS_GROUP_KEYS.map((key) => ({
        key,
        statuses: board.statuses
          .filter((row) => row.status_group === key)
          .map((row) => toStatus(row, board.default_status_id)),
      })),
    }
  }

  async resolve(
    trx: Transaction<Database>,
    input: {
      tenantId: string
      boardId: string | null
      statusId?: string
      status?: TaskWorkflowStatusKey
      useDefault?: boolean
      lock?: boolean
    }
  ): Promise<StatusRow | null> {
    if (input.boardId === null) {
      if (input.statusId !== undefined) throw statusNotFound()
      return null
    }
    const boardId = input.boardId
    const statuses = this.statuses(trx, { tenantId: input.tenantId, boardId })
    if (input.statusId !== undefined) {
      const row = await statuses.where('id', '=', input.statusId)
        .$if(input.lock !== false, (query) => query.forShare())
        .executeTakeFirst()
      if (!row) throw statusNotFound()
      return row
    }
    if (input.useDefault && input.status === undefined) {
      return (
        (await statuses
          .where('id', '=', (eb) =>
            eb
              .selectFrom('task_board')
              .select('default_status_id')
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', boardId)
          )
          .forShare()
          .executeTakeFirst()) ?? null
      )
    }
    if (input.status === undefined) return null
    return (
      (await statuses
        .where('legacy_status', '=', input.status)
        .where('status_group', '!=', 'waiting')
        .orderBy('parked')
        .orderBy('sort_order')
        .orderBy('id')
        .forShare()
        .executeTakeFirst()) ?? null
    )
  }

  /** The first column of a group, if the Board has one. */
  async findByGroup(
    trx: Kysely<Database>,
    input: { tenantId: string; boardId: string | null; group: TaskStatusGroupKey }
  ): Promise<StatusRow | null> {
    if (input.boardId === null) return null
    return (
      (await this.statuses(trx, { tenantId: input.tenantId, boardId: input.boardId })
        .where('status_group', '=', input.group)
        .orderBy('sort_order')
        .orderBy('id')
        .executeTakeFirst()) ?? null
    )
  }

  private async nextSortOrder(
    trx: Transaction<Database>,
    scope: StatusScope,
    group: TaskStatusGroupKey
  ) {
    const last = await this.statuses(trx, scope)
      .where('status_group', '=', group)
      .orderBy('sort_order', 'desc')
      .limit(1)
      .executeTakeFirst()
    return last ? last.sort_order + 1 : 0
  }

  private async setDefault(trx: Transaction<Database>, scope: StatusScope, id: string | null) {
    await trx
      .updateTable('task_board')
      .set({ default_status_id: id })
      .where('tenant_id', '=', scope.tenantId)
      .where('id', '=', scope.boardId)
      .execute()
  }

  async create(
    scope: StatusScope,
    input: z.infer<typeof BoardTaskStatusCreateSchema>,
    actor: RequestActorContext
  ) {
    return this.db.transaction().execute(async (trx) => {
      const board = await this.lockBoard(trx, scope)
      const row = await trx
        .insertInto('task_board_status')
        .values({
          tenant_id: scope.tenantId,
          board_id: scope.boardId,
          status_group: input.status_group,
          legacy_status: GROUP_WORKFLOW_STATUS[input.status_group],
          label: input.label,
          color: input.color ?? null,
          parked: input.parked ?? false,
          sort_order:
            input.sort_order ?? (await this.nextSortOrder(trx, scope, input.status_group)),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      const defaultId =
        input.is_default || board.default_status_id === null ? row.id : board.default_status_id
      if (defaultId !== board.default_status_id) await this.setDefault(trx, scope, defaultId)
      await auditLogService.logMutation(trx, resolveMutationContext(scope.tenantId, actor), {
        action: 'create',
        entityType: 'board',
        entityId: scope.boardId,
        revisions: [{ tableName: 'task_board_status', recordPk: row.id, op: 'I', after: row }],
      })
      return toStatus(row, defaultId)
    })
  }

  async update(
    scope: StatusScope,
    id: string,
    input: z.infer<typeof BoardTaskStatusUpdateSchema>,
    actor: RequestActorContext,
    tasks: TaskService
  ) {
    const result = await this.db.transaction().execute(async (trx) => {
      const board = await this.lockBoard(trx, scope)
      const before = await this.statuses(trx, scope)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
      if (!before) throw statusNotFound()
      const group = input.status_group ?? before.status_group
      const groupChanged = group !== before.status_group
      const row = await trx
        .updateTable('task_board_status')
        .set({
          label: input.label ?? before.label,
          color: input.color === undefined ? before.color : input.color,
          parked: input.parked ?? before.parked,
          status_group: group,
          legacy_status: groupChanged ? GROUP_WORKFLOW_STATUS[group] : before.legacy_status,
          sort_order:
            input.sort_order ??
            (groupChanged ? await this.nextSortOrder(trx, scope, group) : before.sort_order),
        })
        .where('tenant_id', '=', scope.tenantId)
        .where('board_id', '=', scope.boardId)
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow()
      const defaultId = input.is_default ? id : board.default_status_id
      if (defaultId !== board.default_status_id) await this.setDefault(trx, scope, defaultId)
      const moved = groupChanged
        ? await this.reassign(trx, scope, id, row, input.waiting_reason, actor, tasks)
        : []
      await auditLogService.logMutation(trx, resolveMutationContext(scope.tenantId, actor), {
        action: 'update',
        entityType: 'board',
        entityId: scope.boardId,
        revisions: [{ tableName: 'task_board_status', recordPk: id, op: 'U', before, after: row }],
      })
      return { status: toStatus(row, defaultId), moved }
    })
    await this.afterReassign(result.moved, actor, tasks)
    return result.status
  }

  async delete(
    scope: StatusScope,
    id: string,
    input: z.infer<typeof BoardTaskStatusDeleteSchema>,
    actor: RequestActorContext,
    tasks: TaskService
  ) {
    const result = await this.db.transaction().execute(async (trx) => {
      const board = await this.lockBoard(trx, scope)
      const before = await this.statuses(trx, scope)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
      if (!before) throw statusNotFound()
      const replacement = input.replacement_status_id
        ? await this.statuses(trx, scope)
            .where('id', '=', input.replacement_status_id)
            .where('id', '!=', id)
            .forShare()
            .executeTakeFirst()
        : undefined
      if (input.replacement_status_id && !replacement) throw statusNotFound()

      if (board.default_status_id === id) {
        const anotherStatus =
          replacement ?? (await this.statuses(trx, scope).where('id', '!=', id).executeTakeFirst())
        if (anotherStatus && !replacement) this.requireReplacement()
        await this.setDefault(trx, scope, replacement?.id ?? null)
      }
      const moved = await this.reassign(
        trx,
        scope,
        id,
        replacement,
        input.waiting_reason,
        actor,
        tasks
      )
      await trx
        .deleteFrom('task_board_status')
        .where('tenant_id', '=', scope.tenantId)
        .where('board_id', '=', scope.boardId)
        .where('id', '=', id)
        .execute()
      await auditLogService.logMutation(trx, resolveMutationContext(scope.tenantId, actor), {
        action: 'delete',
        entityType: 'board',
        entityId: scope.boardId,
        revisions: [{ tableName: 'task_board_status', recordPk: id, op: 'D', before }],
      })
      return { moved, replacement_status_id: replacement?.id ?? null }
    })
    await this.afterReassign(result.moved, actor, tasks)
    return {
      replacement_status_id: result.replacement_status_id,
      moved_task_count: result.moved.length,
    }
  }

  private requireReplacement(): never {
    throw new OperationError(
      'Select a replacement status on this Board',
      'TASK_STATUS_REPLACEMENT_REQUIRED',
      400
    )
  }

  private async reassign(
    trx: Transaction<Database>,
    scope: StatusScope,
    sourceId: string,
    target: StatusRow | undefined,
    waitingReason: string | null | undefined,
    actor: RequestActorContext,
    tasks: TaskService
  ) {
    const affected = await trx
      .selectFrom('task')
      .select('id')
      .where('tenant_id', '=', scope.tenantId)
      .where('board_id', '=', scope.boardId)
      .where('status_id', '=', sourceId)
      .where('deleted_at', 'is', null)
      .orderBy('id')
      .forUpdate()
      .execute()
    if (!target && affected.length) this.requireReplacement()
    const moved = []
    if (target) {
      for (const task of affected) {
        moved.push(
          await tasks.updateWithinTransaction(
            trx,
            task.id,
            {
              statusId: target.id,
              waitingReason,
            },
            actor,
            scope.tenantId
          )
        )
      }
    }
    // A soft-deleted task retains its historical workflow value and is no longer in the catalog.
    await trx
      .updateTable('task')
      .set({ status_id: null })
      .where('tenant_id', '=', scope.tenantId)
      .where('board_id', '=', scope.boardId)
      .where('status_id', '=', sourceId)
      .where('deleted_at', 'is not', null)
      .execute()
    return moved
  }

  private async afterReassign(
    moved: Awaited<ReturnType<TaskService['updateWithinTransaction']>>[],
    actor: RequestActorContext,
    tasks: TaskService
  ) {
    for (const result of moved) {
      await tasks.afterTaskUpdateCommitted(result.task, result.previousStatus, actor)
    }
  }
}

export const boardTaskStatusService = new BoardTaskStatusService()
