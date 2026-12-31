/**
 * What the stored calendar copy is missing, one sentence per account, for the head of a calendar read.
 *
 * SARA reads appointments from the stored copy. Without these sentences "next week is free" can be wrong, because an
 * account has not been synced for hours or because the asked days lie outside the synced time. When every calendar is
 * synced there is nothing to say, and nothing is said.
 */
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { readInDatabaseTransaction } from '../config/database-query-access'
import { calendarActiveSql, effectiveCalendarSettings } from './CalendarOwnerSettings'
import { CALENDAR_GAP, CALENDAR_SYNC_FRESH_MS } from './processCatalogCalendarSync'

/** One calendar of one account. An account that never got as far as its first calendar has a row without one. */
export interface CalendarSyncStateRow {
  account_id: string
  provider: string
  account: string | null
  calendar: string | null
  owner_settings: unknown
  /** Start of the last run that read this calendar to its end. What changed after it is not in the copy. */
  synced_at: Date | string | null
  /** The time the sync covers. Without a bound the side is open. */
  window_start: string | null
  window_end: string | null
}

export interface CalendarSyncGapScope {
  /** Combined views may include calendar coverage without exposing mailbox identities. */
  omitAccountNames?: boolean
  /** The time the read looks at. Without it only the age of the copy counts. */
  range?: { start: string; end: string }
  /** Only the calendar of this one event. */
  eventId?: string
}

const names: Record<string, string> = { google: 'Google', microsoft: 'Microsoft', caldav: 'CalDAV' }
const instant = (value: Date | string | null) => value === null ? null : new Date(value).toISOString()

/** The tokens in the account's cursor stay in the database, only the two bounds leave it. */
export async function loadCalendarSyncState(
  db: Kysely<Database>, scope: { tenantId: string; userId: string }, eventId?: string,
): Promise<CalendarSyncStateRow[]> {
  const { rows } = await sql<CalendarSyncStateRow>`
    SELECT a.id::text AS account_id, a.provider::text AS provider, coalesce(a.account_email, a.account_label) AS account,
      ec.name AS calendar, ec.owner_settings, greatest(ok.started_at, part.started_at) AS synced_at,
      coalesce(cur.google->>'window_start', cur.other->>'window_start') AS window_start,
      coalesce(cur.google->>'window_end', cur.other->>'window_end') AS window_end
    FROM integration_account a
    LEFT JOIN external_container ec ON ec.source_account_id = a.id AND ec.tenant_id = a.tenant_id AND ec.user_id = a.user_id
      AND ec.product = 'calendar' AND ec.container_type = 'calendar' AND ec.deleted_at IS NULL AND ec.sync_state <> 'tombstoned'
    LEFT JOIN LATERAL (
      -- The follow-up of a single series is a run too, but it says nothing about the calendar.
      SELECT r.started_at FROM sync_run r
      WHERE r.integration_account_id = a.id AND r.tenant_id = a.tenant_id AND r.product = 'calendar' AND r.status = 'success'
        AND NOT r.request_profile ? 'calendar_series_reconcile'
      ORDER BY r.started_at DESC LIMIT 1
    ) ok ON true
    LEFT JOIN LATERAL (
      -- A run that failed at one calendar still read the others to their end and names them.
      SELECT max(r.started_at) AS started_at FROM sync_run r
      WHERE r.integration_account_id = a.id AND r.tenant_id = a.tenant_id AND r.product = 'calendar'
        AND r.status IN ('error', 'partial') AND r.started_at > coalesce(ok.started_at, '-infinity'::timestamptz)
        AND coalesce(r.counters->'calendar_windows', r.error->'completed_calendar_windows')
          @> jsonb_build_array(jsonb_build_object('calendar_id', ec.source_container_id, 'complete', true))
    ) part ON ec.id IS NOT NULL
    CROSS JOIN LATERAL (
      SELECT a.delta_cursor #> ARRAY['calendar', '_sara_google_series_v1', ec.source_container_id] AS google,
        a.delta_cursor #> ARRAY['calendar', ec.source_container_id] AS other
    ) cur
    WHERE a.tenant_id = ${scope.tenantId}::uuid AND a.user_id = ${scope.userId}::uuid AND a.deleted_at IS NULL
      AND a.provider IN ('google', 'microsoft', 'caldav')
      AND (ec.id IS NULL OR ${calendarActiveSql('ec')})
      AND (${eventId ?? null}::uuid IS NULL OR ec.id = (SELECT ce.calendar_container_id FROM calendar_event ce
        WHERE ce.id = ${eventId ?? null}::uuid AND ce.tenant_id = a.tenant_id AND ce.user_id = a.user_id))
      AND CASE WHEN a.status IN ('active', 'error') AND a.heartbeat_sync_enabled IS NOT FALSE
          AND coalesce((a.enabled_products->>'calendar')::boolean, true)
        -- A connected account whose first sync has begun counts, also before its first calendar is stored.
        THEN ec.id IS NOT NULL OR EXISTS (SELECT 1 FROM sync_run r WHERE r.integration_account_id = a.id
          AND r.tenant_id = a.tenant_id AND r.product = 'calendar')
        -- A sync that was switched off matters only while its appointments are still shown.
        ELSE EXISTS (SELECT 1 FROM calendar_event ce WHERE ce.tenant_id = a.tenant_id AND ce.user_id = a.user_id
          AND ce.source_account_id = a.id AND ce.calendar_container_id = ec.id AND ce.deleted_at IS NULL) END
    ORDER BY a.provider, a.created_at, a.id, ec.name`.execute(db)
  return rows
}

/** Times are instants, the text view writes them in the user's clock. */
export function calendarSyncGapSentences(
  rows: readonly CalendarSyncStateRow[], now: Date, range?: { start: string; end: string }, omitAccountNames = false,
): string[] {
  const accounts = new Map<string, CalendarSyncStateRow[]>()
  for (const row of rows) accounts.set(row.account_id, [...accounts.get(row.account_id) ?? [], row])
  return [...accounts.values()].flatMap((calendars, index) => {
    const { provider, account } = calendars[0]!
    // Calendars with the same gap share a sentence. Only a part of an account's calendars needs their names.
    const said = new Map<string, CalendarSyncStateRow[]>()
    const say = (gap: string, row: CalendarSyncStateRow) => said.set(gap, [...said.get(gap) ?? [], row])
    for (const row of calendars) {
      const synced = instant(row.synced_at)
      if (!synced) say('has not been synced completely yet, so any appointment in it can be missing here', row)
      else if (now.getTime() - Date.parse(synced) >= CALENDAR_SYNC_FRESH_MS)
        say(`was last synced completely at ${synced}, so appointments added, moved or cancelled there since then can be missing or outdated here, on any day`, row)
      const from = row.window_start, to = row.window_end
      if (range && ((from && Date.parse(range.start) < Date.parse(from)) || (to && Date.parse(range.end) > Date.parse(to))))
        // Google lists single appointments of any time, only the dates of a series are read for a span of time.
        say(`is synced only ${[from && 'from ' + from.slice(0, 10), to && 'to ' + to.slice(0, 10)].filter(Boolean).join(' ')}, so its ${
          provider === 'google' ? 'repeating ' : ''}appointments outside that time can be missing here`, row)
    }
    if (omitAccountNames) {
      return [...said].map(([gap, affected]) => CALENDAR_GAP +
        `in account ${index + 1}, each of ${affected.length} affected calendars ${gap}.`)
    }
    const owner = `the ${names[provider] ?? provider} account${account ? ' ' + account : ''}`
    return [...said].map(([gap, affected]) => CALENDAR_GAP + (affected.length === calendars.length ? owner
      : affected.length === 1 ? `the calendar ${title(affected[0]!)} of ${owner}`
        : `each of the calendars ${affected.map(title).join(', ')} of ${owner}`) + ' ' + gap + '.')
  })
}

const title = (row: CalendarSyncStateRow) => JSON.stringify(effectiveCalendarSettings({ name: row.calendar ?? '', owner_settings: row.owner_settings ?? {} }).display_name)

/** A failed look at the sync state never costs the read. It is said, because silence means that nothing is missing. */
export async function readCalendarSyncGaps(
  db: Kysely<Database>, scope: { tenantId: string; userId: string }, { range, eventId, omitAccountNames }: CalendarSyncGapScope = {}, now = new Date(),
): Promise<string[]> {
  try {
    return calendarSyncGapSentences(await readInDatabaseTransaction(db, trx => loadCalendarSyncState(trx, scope, eventId), 'read committed'), now, range, omitAccountNames)
  } catch (error) {
    console.warn('[calendar sync gaps]', error instanceof Error ? error.message : String(error))
    return [CALENDAR_GAP + 'it could not be checked whether the calendars are synced completely, so appointments can be missing here.']
  }
}
