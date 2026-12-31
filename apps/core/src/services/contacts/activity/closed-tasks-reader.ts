import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { ContactsClosedTasksPageSchema } from '@sara/contracts'
import { getDatabase, type Database } from '../../../config/database'
import { TASK_CLOSED_STATUSES } from '../../../config/workspaceTaskReadLimits'
import { resolveAuthorizedContactScope } from '../read/scope/AuthorizedContactScope'
import {
  activityScope,
  boundedLimit,
  decodeActivityCursor,
  encodeActivityCursor,
  iso,
  isMissingSchema,
  sortKey,
} from './page'

type ClosedTasksPage = ReturnType<typeof ContactsClosedTasksPageSchema.parse>

interface ClosedTaskRow {
  id: string
  title: string | null
  status: 'done' | 'cancelled'
  completed_at: Date | null
  updated_at: Date
  closed_at: Date
  sort_key?: string
}

export function presentClosedTask(row: ClosedTaskRow) {
  return {
    id: row.id,
    title: row.title ?? '',
    status: row.status,
    completed_at: iso(row.completed_at),
    updated_at: iso(row.updated_at)!,
    href: `/tasks/${encodeURIComponent(row.id)}`,
  }
}

/**
 * Tasks linked to the contact (`task.person_id`, as the open-task read) that are behind the user:
 * the closed half of the task vocabulary, `done` and `cancelled`, most recently closed first
 * (completion time, else the last change). With the open-task read this covers every status.
 */
export class ContactClosedTasksReader {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async read(
    request: FastifyRequest,
    contactId: string,
    input: { limit?: number; cursor?: string } = {}
  ): Promise<ClosedTasksPage> {
    const scope = await resolveAuthorizedContactScope(this.db, request, contactId)
    const cursor = decodeActivityCursor('closed_tasks', input.cursor)
    const limit = boundedLimit(input.limit)
    const base = {
      kind: 'closed_tasks' as const,
      contact_id: contactId,
      scope: activityScope(scope),
      sources: ['task'],
    }
    const statuses = sql.join(TASK_CLOSED_STATUSES.map((status) => sql`${status}`))
    const closedAt = sql`coalesce(completed_at, updated_at)`
    const predicate = sql`tenant_id = ${scope.tenantId}::uuid AND deleted_at IS NULL
      AND person_id = ${contactId}::uuid AND status IN (${statuses})`
    const after = cursor
      ? sql`AND (${closedAt}, id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
      : sql``
    try {
      const [total, page] = await Promise.all([
        sql<{ total: string }>`SELECT count(*)::text AS total FROM task
          WHERE ${predicate}`.execute(this.db),
        sql<ClosedTaskRow>`SELECT id, title, status, completed_at, updated_at,
            ${closedAt} AS closed_at, ${sortKey(closedAt)} AS sort_key
          FROM task WHERE ${predicate} ${after}
          ORDER BY closed_at DESC, id DESC LIMIT ${limit + 1}`.execute(this.db),
      ])
      const rows = page.rows.slice(0, limit)
      const last = rows.at(-1)
      return ContactsClosedTasksPageSchema.parse({
        ...base,
        items: rows.map(presentClosedTask),
        count: { value: Number(total.rows[0]?.total ?? 0), relation: 'exact' },
        next_cursor:
          page.rows.length > limit && last
            ? encodeActivityCursor('closed_tasks', { at: last.sort_key!, id: last.id })
            : null,
        coverage: { quality: 'complete', reason_codes: [] },
      })
    } catch (error) {
      if (!isMissingSchema(error)) throw error
      return ContactsClosedTasksPageSchema.parse({
        ...base,
        items: [],
        count: { value: null, relation: 'unknown' },
        next_cursor: null,
        coverage: { quality: 'unknown', reason_codes: ['task_source_unavailable'] },
      })
    }
  }
}
