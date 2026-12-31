import type { DetailCount } from '../DetailBlocks'

/**
 * Presentation helpers for the contact activity reads (calendar, timeline, linked notes and
 * records, closed tasks, documents from e-mail). Core computes every count and coverage; these
 * only pick what to render.
 */

type ActivityCount =
  | { value: number; relation: 'exact' | 'lower_bound' }
  | { value: null; relation: 'unknown' }

/**
 * Each activity page carries the whole list's count (Core counts the full set on every page), so
 * the chain's count is its newest page's: exact, "at least", or unknown — never summed here.
 */
export function chainCount(pages: readonly { count: ActivityCount }[]): DetailCount | null {
  const last = pages[pages.length - 1]
  if (!last) return null
  const { count } = last
  if (count.relation === 'unknown') return { value: null, relation: 'unknown' }
  return count.relation === 'exact'
    ? { value: count.value, relation: 'exact' }
    : { value: count.value, relation: 'lower_bound' }
}

const ALLOWED = [
  /^\/calendar\?view=day&date=\d{4}-\d{2}-\d{2}$/,
  /^\/notes\?note=[0-9a-f-]{36}$/i,
  /^\/tasks\/[0-9a-f-]{36}$/i,
  /^\/companies\/[0-9a-f-]{36}$/i,
  /^\/contacts\/[0-9a-f-]{36}$/i,
  /^\/dam\?asset=[0-9a-f-]{36}$/i,
  /^\/emails\?message=[0-9a-f-]{36}$/i,
]

/** Only in-app routes this Web build has become links; anything else stays text. */
export function activityHref(value: string | null | undefined): string | null {
  if (!value) return null
  return ALLOWED.some((pattern) => pattern.test(value)) ? value : null
}

type ActivityRead =
  | 'calendar'
  | 'timeline'
  | 'linkedNotes'
  | 'linkedRecords'
  | 'closedTasks'
  | 'emailDocuments'

const NOTES: Record<ActivityRead, Record<string, string>> = {
  calendar: {
    calendar_sync_window: 'calendarNote.syncWindow',
    no_provider_calendar: 'calendarNote.noProvider',
    contact_has_no_address: 'calendarNote.noAddress',
    calendar_source_unavailable: 'calendarNote.unavailable',
  },
  timeline: { timeline_source_unavailable: 'activityUnavailable' },
  linkedNotes: { notes_source_unavailable: 'activityUnavailable' },
  linkedRecords: {
    record_kinds_not_listed: '',
    linked_records_source_unavailable: 'activityUnavailable',
  },
  closedTasks: { task_source_unavailable: 'activityUnavailable' },
  emailDocuments: {
    no_mailbox: 'emailDocsNote.noMailbox',
    contact_has_no_address: 'emailDocsNote.noAddress',
    source_unknown: 'emailDocsNote.unknown',
    source_sync_incomplete: 'emailDocsNote.syncIncomplete',
  },
}

/**
 * The sentence keys (under `detail3.data`) that explain a read's coverage codes. A code this Web
 * build does not know is stated generically, never shown raw; `''` = explained elsewhere.
 */
export function coverageNotes(reasonCodes: readonly string[], read: ActivityRead): string[] {
  const keys = reasonCodes.map((code) => NOTES[read][code] ?? 'activityUnknownReason')
  return [...new Set(keys.filter(Boolean))]
}
