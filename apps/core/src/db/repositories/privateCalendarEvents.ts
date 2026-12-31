// The one rule for a private or confidential calendar event: SARA sees when it is and nothing of what it is. The calendar,
// its search, the stored overview, the prepared objects and the readers around a person use it. The user's own screens do not.
import { sql, type Kysely, type RawBuilder } from 'kysely'
import { calendarOccurrenceRows } from '../../services/calendarOccurrenceRows'
import type { Database } from '../../config/database'

export const PRIVATE_EVENT_TITLE = 'Private event'

export const isPrivateCalendarEvent = (event: { visibility?: unknown }) => event.visibility === 'private' || event.visibility === 'confidential'

/** The same rule in a statement. The alias can come from an outer join. */
export const privateCalendarEvent = (alias: string): RawBuilder<boolean> =>
  sql<boolean>`coalesce(${sql.ref(`${alias}.visibility`)} in ('private', 'confidential'), false)`

/** The rule for a generic reference to an object, which can be a calendar event. */
export const openObjectReference = (reference: { tenantId: string; objectType: string; objectId: string }): RawBuilder<boolean> =>
  sql<boolean>`(${sql.ref(reference.objectType)} IS DISTINCT FROM 'calendar_event' OR NOT EXISTS (SELECT 1 FROM public.calendar_event private_event
    WHERE private_event.tenant_id = ${sql.ref(reference.tenantId)} AND private_event.id = ${sql.ref(reference.objectId)} AND ${privateCalendarEvent('private_event')}))`

/** Said with every search for words or people, whether there are private events or not. So it tells nothing about them. */
export const PRIVATE_EVENT_SEARCH_NOTE = 'Private events are never found by words or people. A list without a search shows their time.'

/** Of these event references the ones whose content SARA may see. An event that no longer exists is not among them:
 * what cannot be checked is not shown. */
export async function readOpenCalendarEventRefs(db: Kysely<Database>, scope: { tenantId: string; userId: string }, refs: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(refs.flatMap(ref => /^calendar_event:([0-9a-f-]{36})$/i.exec(ref)?.[1] ?? []))]
  if (!ids.length) return new Set()
  const { rows } = await sql<{ id: string }>`SELECT ce.id FROM ${calendarOccurrenceRows(scope, { ids })} ce WHERE ce.tenant_id = ${scope.tenantId}::uuid AND ce.user_id = ${scope.userId}::uuid
    AND ce.id = ANY(${ids}::uuid[]) AND NOT ${privateCalendarEvent('ce')}`.execute(db)
  return new Set(rows.map(row => 'calendar_event:' + row.id))
}
