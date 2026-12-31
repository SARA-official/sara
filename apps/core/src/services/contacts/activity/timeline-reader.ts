import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { ContactsTimelinePageSchema } from '@sara/contracts'
import { getDatabase, type Database } from '../../../config/database'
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

type TimelinePage = ReturnType<typeof ContactsTimelinePageSchema.parse>

/**
 * Event families that record what the system did, not what happened with the person. The spec
 * keeps activity telemetry out of the contact's timeline; the read still counts what it omits.
 */
export const TELEMETRY_EVENT_PREFIXES = ['coreengine.', 'tools.', 'test.'] as const

interface TimelineRow {
  id: string
  source: 'timeline_event' | 'interaction'
  type: string
  occurred_at: Date
  title: string | null
  status: string | null
  direction: string | null
  task_id: string | null
  /** `task`: reached through a task linked to the contact, not recorded on the contact. */
  link?: 'direct' | 'task'
  sort_key?: string
}

const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function presentTimelineRow(row: TimelineRow) {
  return {
    id: row.id,
    source: row.source,
    type: row.type,
    occurred_at: iso(row.occurred_at)!,
    title: row.title,
    status: row.status,
    direction: row.direction,
    href: row.task_id && TASK_ID.test(row.task_id) ? `/tasks/${row.task_id}` : null,
    link: row.link ?? 'direct',
  }
}

/**
 * The contact's typed CRM timeline, newest first: `timeline_event` rows whose `contact_id` is the
 * contact, `task.*` events of the contact's live tasks (`task.person_id`) that do not name the
 * contact themselves (marked `link: 'task'`, so no event is listed twice), and legacy CRM
 * `interaction` rows recorded for them (directly or as a participant). All are SARA's own
 * records, so the count is exact. Mail is not repeated here: it lives on the Communication tab.
 * `timeline_event(tenant_id, contact_id, occurred_at)` is served by an index once migration M4 is
 * applied; the read is the same without it.
 */
export class ContactTimelineReader {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async read(
    request: FastifyRequest,
    contactId: string,
    input: { limit?: number; cursor?: string } = {}
  ): Promise<TimelinePage> {
    const scope = await resolveAuthorizedContactScope(this.db, request, contactId)
    const cursor = decodeActivityCursor('timeline', input.cursor)
    const limit = boundedLimit(input.limit)
    const tenantId = scope.tenantId
    const base = {
      kind: 'timeline' as const,
      contact_id: contactId,
      scope: activityScope(scope),
      sources: ['timeline_event', 'task', 'interaction'],
    }
    const telemetry = sql.join(
      TELEMETRY_EVENT_PREFIXES.map((prefix) => sql`te.event_type LIKE ${`${prefix}%`}`),
      sql` OR `
    )
    const items = sql`
      SELECT te.id, 'timeline_event'::text AS source, te.event_type AS type, te.occurred_at,
        nullif(btrim(te.payload->>'title'), '') AS title,
        nullif(btrim(te.payload->>'status'), '') AS status,
        NULL::text AS direction, te.task_id::text AS task_id, 'direct'::text AS link
      FROM timeline_event te
      WHERE te.tenant_id = ${tenantId}::uuid AND te.contact_id = ${contactId}::uuid
        AND NOT (${telemetry})
      UNION ALL
      SELECT te.id, 'timeline_event'::text, te.event_type, te.occurred_at,
        nullif(btrim(te.payload->>'title'), ''), nullif(btrim(te.payload->>'status'), ''),
        NULL::text, te.task_id::text, 'task'::text
      FROM timeline_event te
      JOIN task t ON t.id = te.task_id AND t.tenant_id = te.tenant_id
      WHERE te.tenant_id = ${tenantId}::uuid AND t.person_id = ${contactId}::uuid
        AND t.deleted_at IS NULL AND te.event_type LIKE 'task.%'
        AND te.contact_id IS DISTINCT FROM ${contactId}::uuid
      UNION ALL
      SELECT i.id, 'interaction'::text, 'interaction.' || coalesce(nullif(btrim(i.channel), ''), 'other'),
        coalesce(i.timestamp_start, i.created_at), nullif(btrim(i.subject), ''),
        nullif(btrim(i.status), ''), nullif(btrim(i.direction), ''), NULL::text, 'direct'::text
      FROM interaction i
      WHERE i.tenant_id = ${tenantId}::uuid
        AND (i.person_id = ${contactId}::uuid OR EXISTS (
          SELECT 1 FROM interaction_participant ip
          WHERE ip.interaction_id = i.id AND ip.person_id = ${contactId}::uuid))`
    const after = cursor
      ? sql`WHERE (occurred_at, id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
      : sql``
    try {
      const [total, omitted, page] = await Promise.all([
        sql<{ total: string }>`WITH items AS (${items})
          SELECT count(*)::text AS total FROM items`.execute(this.db),
        sql<{ total: string }>`SELECT count(*)::text AS total FROM timeline_event te
          WHERE te.tenant_id = ${tenantId}::uuid AND te.contact_id = ${contactId}::uuid
            AND (${telemetry})`.execute(this.db),
        sql<TimelineRow>`WITH items AS (${items})
          SELECT *, ${sortKey(sql`occurred_at`)} AS sort_key FROM items ${after}
          ORDER BY occurred_at DESC, id DESC LIMIT ${limit + 1}`.execute(this.db),
      ])
      const rows = page.rows.slice(0, limit)
      const last = rows.at(-1)
      return ContactsTimelinePageSchema.parse({
        ...base,
        items: rows.map(presentTimelineRow),
        count: { value: Number(total.rows[0]?.total ?? 0), relation: 'exact' },
        next_cursor:
          page.rows.length > limit && last
            ? encodeActivityCursor('timeline', { at: last.sort_key!, id: last.id })
            : null,
        coverage: { quality: 'complete', reason_codes: [] },
        omitted_telemetry: Number(omitted.rows[0]?.total ?? 0),
      })
    } catch (error) {
      if (!isMissingSchema(error)) throw error
      return ContactsTimelinePageSchema.parse({
        ...base,
        items: [],
        count: { value: null, relation: 'unknown' },
        next_cursor: null,
        coverage: { quality: 'unknown', reason_codes: ['timeline_source_unavailable'] },
        omitted_telemetry: 0,
      })
    }
  }
}
