import { sql, type Kysely, type Transaction } from 'kysely'
import type { BoardTaxonomyKind, BoardTaxonomyWriteSchema } from '@sara/contracts'
import type { z } from 'zod'
import { getDatabase, type Database, type TaskTagTable } from '../config/database'
import { OperationError } from '../utils/errors'
import { auditLogService } from './logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from './logging/types'

const tables = {
  phases: 'task_board_phase',
  areas: 'task_board_area',
  categories: 'task_board_category',
} as const

type BoardScope = { tenantId: string; boardId: string }
type TaxonomyWrite = z.infer<typeof BoardTaxonomyWriteSchema>
type BoardReferenceKind = 'areas' | 'categories'

function boardTaxonomyRows(db: Kysely<Database>, scope: BoardScope, kind: BoardTaxonomyKind) {
  return db.selectFrom(tables[kind])
    .where('tenant_id', '=', scope.tenantId)
    .where('board_id', '=', scope.boardId)
}

function activeBoard(db: Kysely<Database>, scope: BoardScope) {
  return db.selectFrom('task_board')
    .select('id')
    .where('tenant_id', '=', scope.tenantId)
    .where('id', '=', scope.boardId)
    .where('archived_at', 'is', null)
}

function boardNotFound() {
  return new OperationError('Board not found', 'NOT_FOUND', 404)
}

function taxonomyItemNotFound() {
  return new OperationError('Taxonomy item not found on this Board', 'BOARD_TAXONOMY_ITEM_NOT_FOUND', 404)
}

export class BoardTaxonomyService {
  constructor(private readonly injectedDb?: Kysely<Database>) {}

  private get db() {
    return this.injectedDb ?? getDatabase()
  }

  async list(scope: BoardScope, kind: BoardTaxonomyKind) {
    const db = this.db
    if (!await activeBoard(db, scope).executeTakeFirst()) throw boardNotFound()
    return boardTaxonomyRows(db, scope, kind)
      .selectAll()
      .orderBy('sort_order')
      .orderBy('id')
      .execute()
  }

  async get(scope: BoardScope, kind: BoardTaxonomyKind, id: string) {
    const db = this.db
    if (!await activeBoard(db, scope).executeTakeFirst()) throw boardNotFound()
    const item = await boardTaxonomyRows(db, scope, kind).selectAll().where('id', '=', id)
      .executeTakeFirst()
    if (!item) throw taxonomyItemNotFound()
    return item
  }

  async write(tenantId: string, command: TaxonomyWrite, actor: RequestActorContext) {
    const { board_id: boardId, kind, change } = command
    const scope = { tenantId, boardId }
    const table = tables[kind]

    return this.db.transaction().execute(async (trx) => {
      // The board row serializes taxonomy edits and default ordering within this board.
      if (!await activeBoard(trx, scope).forNoKeyUpdate().executeTakeFirst()) throw boardNotFound()
      const rows = boardTaxonomyRows(trx, scope, kind)
      const before = change.action === 'create'
        ? null
        : await rows.selectAll().where('id', '=', change.id).executeTakeFirst()
      if (change.action !== 'create' && !before) throw taxonomyItemNotFound()

      const input = change.action === 'delete' ? undefined : change.input
      const phaseId = input && 'phase_id' in input ? input.phase_id : null
      if (phaseId && !await boardTaxonomyRows(trx, scope, 'phases')
        .select('id').where('id', '=', phaseId).executeTakeFirst()) {
        throw new OperationError('Phase does not belong to this Board', 'BOARD_PHASE_INVALID', 400)
      }

      let after = null
      if (change.action === 'create') {
        const { sort_order: lastOrder } = await rows
          .select((eb) => eb.fn.max<number>('sort_order').as('sort_order'))
          .executeTakeFirstOrThrow()
        const values = {
          ...change.input,
          tenant_id: tenantId,
          board_id: boardId,
          sort_order: change.input.sort_order ?? (lastOrder === null ? 0 : lastOrder + 1),
        }
        after = await trx.insertInto(table).values(values).returningAll().executeTakeFirstOrThrow()
      } else if (change.action === 'update') {
        if (Object.keys(change.input).length === 0) return before
        after = await trx.updateTable(table).set(change.input)
          .where('tenant_id', '=', tenantId)
          .where('board_id', '=', boardId)
          .where('id', '=', change.id)
          .returningAll()
          .executeTakeFirstOrThrow()
      } else {
        await trx.deleteFrom(table)
          .where('tenant_id', '=', tenantId)
          .where('board_id', '=', boardId)
          .where('id', '=', change.id)
          .execute()
      }

      await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actor), {
        action: change.action,
        entityType: 'board',
        entityId: boardId,
        revisions: [{
          tableName: table,
          recordPk: change.action === 'create' ? after!.id : change.id,
          op: change.action === 'create' ? 'I' : change.action === 'update' ? 'U' : 'D',
          before,
          after,
        }],
      })
      return after
    })
  }

  async findTaskReference(
    trx: Transaction<Database>,
    tenantId: string,
    boardId: string | null,
    kind: BoardReferenceKind,
    id: string | null
  ) {
    if (!boardId || !id) return null
    const row = await boardTaxonomyRows(trx, { tenantId, boardId }, kind)
      .select('id').where('id', '=', id).forKeyShare().executeTakeFirst()
    return row?.id ?? null
  }

  async replaceTaskTags(
    trx: Transaction<Database>,
    tenantId: string,
    taskId: string,
    requestedIds: string[]
  ) {
    const ids = [...new Set(requestedIds.map((id) => id.toLowerCase()))]
    if (ids.length > 0) {
      const tags = await trx.selectFrom('tag').select('id')
        .where('tenant_id', '=', tenantId)
        .where(sql<boolean>`id = any(${ids}::uuid[])`)
        .orderBy('id')
        .forKeyShare()
        .execute()
      if (tags.length !== ids.length) {
        throw new OperationError('Tag not found', 'TASK_TAG_NOT_FOUND', 404)
      }
    }

    const removed = await trx.deleteFrom('task_tag')
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .where(sql<boolean>`tag_id <> all(${ids}::uuid[])`)
      .returningAll()
      .execute()
    const { rows: added } = ids.length > 0
      ? await sql<TaskTagTable>`
          insert into task_tag (tenant_id, task_id, tag_id)
          select ${tenantId}::uuid, ${taskId}::uuid, requested.tag_id
          from unnest(${ids}::uuid[]) as requested(tag_id)
          on conflict (tenant_id, task_id, tag_id) do nothing
          returning tenant_id, task_id, tag_id
        `.execute(trx)
      : { rows: [] }

    return { added, removed }
  }
}

export const boardTaxonomyService = new BoardTaxonomyService()
