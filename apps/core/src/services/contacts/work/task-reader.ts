import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { getDatabase } from '../../../config/database'
import { TASK_OPEN_STATUSES } from '../../../config/workspaceTaskReadLimits'

export interface ContactTaskReadItem {
  readonly id: string
  readonly href: string
  readonly title: string
  readonly status: string
  readonly dueAt: string | null
  readonly nextAction: string | null
  readonly ready: boolean
}

export interface ContactTaskReadResult {
  readonly items: readonly ContactTaskReadItem[]
  readonly total: number
  readonly quality: 'complete' | 'partial' | 'unknown'
  readonly nextOffset?: number | null
}

interface TaskRow {
  id: string
  title: string
  status: string
  control_state: string
  due_date: Date | null
  next_action: string | null
}

export function presentTask(row: TaskRow): ContactTaskReadItem {
  return {
    id: row.id,
    href: `/tasks/${encodeURIComponent(row.id)}`,
    title: row.title,
    status: row.status,
    dueAt: row.due_date?.toISOString() ?? null,
    nextAction: row.next_action,
    ready: row.control_state !== 'paused' && row.control_state !== 'stopped',
  }
}

/** Schema V1 stores the contact link on task.person_id. */
export function contactTaskPredicate(tenantId: string, contactId: string) {
  const statuses = sql.join(
    TASK_OPEN_STATUSES.map((status) => sql`${status}`),
    sql`, `
  )
  return sql`tenant_id = ${tenantId}::uuid
    and deleted_at is null
    and person_id = ${contactId}::uuid
    and status in (${statuses})`
}

/** Reads actual tenant-owned task links in one bounded query; names in text are never links. */
export class ContactTaskReader {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async read(
    tenantId: string,
    contactId: string,
    limit = 5,
    offset = 0
  ): Promise<ContactTaskReadResult> {
    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit)))
    const boundedOffset = Math.max(0, Math.trunc(offset))
    const predicate = contactTaskPredicate(tenantId, contactId)
    const countResult = await sql<{
      total: string
    }>`select count(*)::text as total from task where ${predicate}`.execute(this.db)
    const rows = await sql<TaskRow>`select id, title, status, control_state, due_date, next_action
      from task where ${predicate}
      order by due_date asc nulls last, updated_at desc, id asc
      limit ${boundedLimit} offset ${boundedOffset}`.execute(this.db)
    const total = Number(countResult.rows[0]?.total ?? 0)
    return {
      items: rows.rows.map(presentTask),
      total,
      quality: 'complete',
      nextOffset:
        boundedOffset + rows.rows.length < total ? boundedOffset + rows.rows.length : null,
    }
  }
}
