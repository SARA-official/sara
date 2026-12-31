/**
 * "Kalendersync" rows of Settings → Prozesse: the last successful calendar sync run per connected
 * Google / Microsoft account, as a pure mapping so it can be read without the catalogue's
 * dependencies. Source: `sync_run` (one durable row per run, `product = 'calendar'`), because
 * `calendar_event.last_synced_at` only moves when an event row changes and a run without changes
 * is still a healthy run.
 */

/** Calendar runs happen every 5-15 minutes; a success older than this is no longer "on". */
export const CALENDAR_SYNC_FRESH_MS = 30 * 60 * 1000

/** Every sentence of `calendarSyncGaps` begins with it, so that a page built on a calendar read can pass it on. */
export const CALENDAR_GAP = 'Calendar gap: '

export interface CalendarSyncFacts {
  provider: 'google' | 'microsoft'
  account: string | null
  last_success_at: string | null
  /** Rows written (inserted or updated) by that run, and rows deleted. */
  changed: number | null
  deleted: number | null
  /** `errors` counter of that run. */
  errors: number | null
  /** The newest failed or partial run after the last success; null when there is none. */
  last_error_at: string | null
  last_error: string | null
}

export interface CalendarSyncRow {
  provider: string | null
  account_email: string | null
  account_label: string | null
  status: string | null
  heartbeat_sync_enabled: boolean | null
  ok_finished_at: unknown
  ok_started_at: unknown
  ok_counters: unknown
  bad_finished_at: unknown
  bad_started_at: unknown
  bad_error: unknown
}

function toIso(value: unknown): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function counter(counters: unknown, key: string): number | null {
  if (!counters || typeof counters !== 'object') return null
  const value = Number((counters as Record<string, unknown>)[key])
  return Number.isFinite(value) ? value : null
}

/** Error code, else the first short message; never a stack or a payload. */
function errorText(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const record = error as Record<string, unknown>
  if (typeof record.code === 'string' && record.code) return record.code
  if (typeof record.message === 'string' && record.message) return record.message.slice(0, 160)
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    return `${record.errors.length} item errors`
  }
  return 'error'
}

export function calendarSyncFacts(row: CalendarSyncRow): CalendarSyncFacts {
  return {
    provider: row.provider === 'microsoft' ? 'microsoft' : 'google',
    account: row.account_email ?? row.account_label ?? null,
    last_success_at: toIso(row.ok_finished_at) ?? toIso(row.ok_started_at),
    changed: counter(row.ok_counters, 'upserted'),
    deleted: counter(row.ok_counters, 'deleted'),
    errors: counter(row.ok_counters, 'errors'),
    last_error_at: toIso(row.bad_finished_at) ?? toIso(row.bad_started_at),
    last_error: row.bad_started_at || row.bad_finished_at ? errorText(row.bad_error) : null,
  }
}

/** on = switched on and a success inside the freshness window, off = sync switched off, else unknown. */
export function calendarSyncState(
  row: Pick<CalendarSyncRow, 'status' | 'heartbeat_sync_enabled'>,
  lastSuccessAt: string | null,
  now: number = Date.now()
): 'on' | 'off' | null {
  if (row.status !== 'active' || row.heartbeat_sync_enabled === false) return 'off'
  if (!lastSuccessAt) return null
  return now - new Date(lastSuccessAt).getTime() < CALENDAR_SYNC_FRESH_MS ? 'on' : null
}
