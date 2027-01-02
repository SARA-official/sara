import { todaySourceHref } from '@/features/start/data/lagebild-read-model'
import { buildEntityHref } from '@/components/notes/lib/note-links'
import { formatDisplayStamp } from '@/i18n/formats'

/** Presentation of the saved inspection payload. No source reads or inferred judgments. */
export type StoredBriefingRow = Record<string, unknown>
export const storedObject = (value: unknown): StoredBriefingRow =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as StoredBriefingRow : {}
export const storedRows = (value: unknown): StoredBriefingRow[] =>
  Array.isArray(value) ? value.filter((item): item is StoredBriefingRow =>
    !!item && typeof item === 'object' && !Array.isArray(item)) : []
export const storedStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
export const storedText = (row: StoredBriefingRow, key: string): string =>
  typeof row[key] === 'string' ? row[key] as string : ''

export function briefingEntryTitle(row: StoredBriefingRow): string {
  return storedText(row, 'sentence') || storedText(row, 'title') ||
    storedText(row, 'subject') || storedText(row, 'text')
}

/** Follow only stored application links or existing typed native-source routes. */
export function briefingEntryHref(row: StoredBriefingRow): string | null {
  const href = storedText(row, 'href')
  if (href.startsWith('/') && !href.startsWith('//') && !href.includes('\\')) return href
  const native = todaySourceHref(storedText(row, 'link_ref') || row.ref)
  if (native) return native
  const day = storedStrings(row.days)[0] || storedText(row, 'start_date')
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return `/calendar?date=${encodeURIComponent(day)}`
  const start = storedText(row, 'start_at')
  if (storedText(row, 'ref').startsWith('calendar_event:') && start && Number.isFinite(Date.parse(start))) {
    const date = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(start))
    return `/calendar?date=${encodeURIComponent(date)}`
  }
  return null
}

/** The four stored start sections use snapshot slots rather than payload.items. */
export function briefingSnapshotRows(value: unknown): StoredBriefingRow[] {
  const snapshot = storedObject(value)
  return [
    ...(Object.keys(storedObject(snapshot.dominant)).length ? [storedObject(snapshot.dominant)] : []),
    ...storedRows(snapshot.secondary),
    ...storedRows(snapshot.items),
    ...storedRows(snapshot.groups).flatMap(group => storedRows(group.updates)),
  ]
}

/** Joins source references only to entries already returned in this same scoped response. */
export function briefingSourceIndex(sections: readonly { payload: unknown }[]): Map<string, StoredBriefingRow> {
  const index = new Map<string, StoredBriefingRow>()
  const namedPeople = new Map<string, { id: string; label: string }>()
  for (const section of sections) {
    const payload = storedObject(section.payload)
    const rows = [
      ...storedRows(payload.items), ...storedRows(payload.test_items), ...storedRows(payload.excluded_items),
      ...briefingSnapshotRows(payload.snapshot),
      ...storedRows(storedObject(payload.saved_hints).items),
      ...storedRows(storedObject(payload.saved_hints).test_items),
      ...storedRows(payload.change_history).flatMap(change =>
        [storedObject(change.baseline), storedObject(change.current)]),
    ]
    for (const row of rows) {
      const ref = storedText(row, 'ref')
      if (ref && !index.has(ref)) index.set(ref, row)
      // Core resolves this explicit relation unambiguously; co-occurring source_refs alone
      // do not identify the sender. A mail's date is not a person's source date.
      const person = /^person:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(storedText(row, 'person_ref'))
      const personLabel = storedText(row, 'person_name') || storedText(row, 'from_display_name') || storedText(row, 'from')
      if (person && personLabel && !namedPeople.has(person[0])) namedPeople.set(person[0], { id: person[1], label: personLabel })
      for (const variant of storedRows(row.source_variants)) {
        const variantRef = storedText(variant, 'ref')
        if (variantRef && !index.has(variantRef)) index.set(variantRef, variant)
      }
    }
  }
  // Prefer a fully returned source row; otherwise use its already provided identity label.
  for (const [ref, person] of namedPeople) {
    const href = buildEntityHref('person', person.id)
    if (!index.has(ref)) index.set(ref, { ref, title: person.label, href })
    // The same explicit legacy alias is emitted by LagebildService for that person.
    const contactRef = `contact:${person.id}`
    if (!index.has(contactRef)) index.set(contactRef, { ref: contactRef, title: person.label, href })
  }
  return index
}

export function briefingDate(value: unknown, locale: string, withTime = true): string | null {
  if (typeof value !== 'string' || !value || !Number.isFinite(Date.parse(value))) return null
  const dayOnly = /^\d{4}-\d{2}-\d{2}$/.test(value)
  if (!dayOnly && withTime) return formatDisplayStamp(locale, value, undefined, { plain: true })
  return new Intl.DateTimeFormat(locale, {
    timeZone: dayOnly ? 'UTC' : 'Europe/Vienna', day: '2-digit', month: '2-digit', year: 'numeric',
  }).format(new Date(dayOnly ? `${value}T12:00:00Z` : value))
}

/** An empty background population is absent from the page, not an empty or "not built" card. */
export function briefingBackgroundIsEmpty(section: { section: string; payload: unknown }): boolean {
  if (section.section !== 'background') return false
  const payload = storedObject(section.payload)
  const total = Number(storedObject(payload.background).total_count)
  return !(total > 0) && !storedRows(payload.items).length && !storedRows(payload.test_items).length &&
    !(Number(payload.collapsed_test_count) > 0)
}

export type WeeklyPrioritiesFact =
  | { kind: 'lastExpired'; title: string; validUntil: string; timeZone: string; href: string }
  | { kind: 'noneCurrent'; href: string }

/** Complete zero-current case only; anything else (incomplete read, current > 0, no field) is null. */
export function briefingWeeklyFact(section: { section: string; state?: string; payload: unknown }): WeeklyPrioritiesFact | null {
  if (section.section !== 'weekly_priorities' || section.state !== 'ready') return null
  const weekly = storedObject(storedObject(section.payload).weekly_priorities)
  if (weekly.current_count !== 0) return null
  const raw = storedText(weekly, 'href')
  const href = raw.startsWith('/') && !raw.startsWith('//') && !raw.includes('\\') ? raw : ''
  if (!href) return null
  const zone = storedText(storedObject(section.payload), 'time_zone')
  const timeZone = zone && isTimeZone(zone) ? zone : 'Europe/Vienna'
  const expired = storedObject(weekly.last_expired)
  const title = storedText(expired, 'title').trim(), validUntil = storedText(expired, 'valid_until')
  return title && Number.isFinite(Date.parse(validUntil))
    ? { kind: 'lastExpired', title, validUntil, timeZone, href } : { kind: 'noneCurrent', href }
}

function isTimeZone(value: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true } catch { return false }
}

/** Calendar day in the supplied time zone, never a raw ISO string. */
export function briefingDay(value: string, locale: string, timeZone = 'Europe/Vienna'): string {
  // The sentence ends with its own full stop; German short dates already end with one ("01.11.").
  return new Intl.DateTimeFormat(locale, { timeZone, day: '2-digit', month: '2-digit' }).format(new Date(value)).replace(/\.$/, '')
}
