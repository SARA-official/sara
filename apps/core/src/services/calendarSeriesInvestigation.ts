import { calendarOccurrenceRows, calendarMarkerRefs } from './calendarOccurrenceRows'
import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import type { Database } from '../config/database'
import { OperationError } from '../utils/errors'
import type { PreparedOperationKind } from '@sara/contracts'
import { calendarWritableSql } from './calendarWriteAccess'
import { readCalendarEventContexts } from './CalendarEventContext'
import { calendarItemVisibleSql, calendarActiveSql, effectiveCalendarSettings } from './CalendarOwnerSettings'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { ownIdentityService } from './OwnIdentityService'
import { applyTestObjectMarkers } from './TestObjectMarkerService'

type Scope = { tenantId: string; userId: string }
type Seed = { ref: string; title: string; ical_uid?: string | null
  occurrences?: {count: number; step_ms: number; first: string; last: string; duration_ms: number; through: string} }
type Entry = {
  id: string; title: string; ical_uid: string | null; provider: string; account: string; account_email: string
  container: string; name: string; owner_settings: unknown; master: string | null; occurrence: string
  start_at: Date; end_at: Date; original: Date | null; status: string; revision: string | null
  modified: Date | null; organizer: string | null; organizer_self: boolean; guests: number
  copy_responses: string[]; private_copy: boolean; restricted: boolean; access: string | null
  pending_reminders: number; writable: boolean; deletable: boolean; scheduled: boolean; alarms: number | null
  reconciled: string | null; master_seen: boolean | null
}
type Operation = Extract<PreparedOperationKind, `calendar_${string}` | 'email_draft'>
export type CalendarSeriesEvidence = {
  ref: string; title: string; start_at: string; end_at: string; calendar_name: string; provider: string
  own_response_status: string | null; series_master_id: string; source_refs: string[]; series_context: string
  occurrence_refs: string[]; organizer_key: string | null
  supported_operations: Operation[]
  recommended_draft: { retained_refs: string[]; reason_code: 'clarify_slots' } | null
  candidate: { kind: 'calendar_remove' | 'calendar_remove_copy'; retained_refs: string[]; reason: string; reason_code: 'covered_duplicate' | 'declined_replacement' } | null
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const eventId = (ref: string) => /^calendar_event:([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i.exec(ref)?.[1]?.toLowerCase()
const reference = (row: Entry) => 'calendar_event:' + row.id
const masterKey = (row: Entry) => digest([row.provider, row.account, row.container, row.master])
// Parenthetical slot labels may change when a meeting moves. A title hit discovers
// a candidate, never identity, succession or permission to write.
const topic = (title: string) => title.normalize('NFKC').toLowerCase().replace(/\s*\([^()]*\)\s*$/u, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

// Discover possible choices only. Each master retains its own identity, role,
// original slot and permissions through preparation and execution.
export function sameDeclinedSlot(a: CalendarSeriesEvidence, b: CalendarSeriesEvidence) {
  return a.own_response_status === 'declined' && b.own_response_status === 'declined' &&
    a.start_at === b.start_at && a.end_at === b.end_at && !!topic(a.title) && topic(a.title) === topic(b.title)
}

function assertScope(scope: Scope) {
  const actor = getDatabaseTenantContext()
  if (!scope.userId || actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId)
    throw new OperationError('CALENDAR_OWNER_REQUIRED', 'FORBIDDEN', 403)
}

// Selection starts with caller-admitted local IDs. Recheck current visibility before
// using the title, organizer or checkpoint, including when a saved packet is stale.
async function entries(db: Kysely<Database>, scope: Scope, ids: string[], zone: string) {
  if (!ids.length) return []
  const { rows } = await sql<Entry>`
    SELECT e.id, e.title, e.ical_uid, e.source_provider AS provider, a.id AS account, a.account_email,
      c.id AS container, c.name, c.owner_settings, e.series_master_source_object_id AS master,
      e.source_object_id AS occurrence, e.status, e.source_etag AS revision,
      e.source_last_modified_at AS modified, e.original_start_time AS original,
      coalesce(e.start_time, e.start_date::timestamp AT TIME ZONE ${zone}) AS start_at,
      coalesce(e.end_time, (e.end_date+1)::timestamp AT TIME ZONE ${zone}) AS end_at,
      lower(trim(coalesce(e.raw#>>'{organizer,email}', e.raw#>>'{organizer,emailAddress,address}',
        (select email from public.calendar_attendee ca where ca.calendar_event_id=e.id and ca.is_organizer order by ca.id limit 1)))) AS organizer,
      coalesce(e.raw#>>'{organizer,self}',e.raw->>'isOrganizer',
        (select bool_or(is_self)::text from public.calendar_attendee ca where ca.calendar_event_id=e.id and ca.is_organizer),'false')='true' AS organizer_self,
      (select count(*)::int from public.calendar_event_reminders reminder
        where reminder.tenant_id=e.tenant_id and reminder.user_id=e.user_id and reminder.calendar_event_id=e.id
        and reminder.status='pending' and reminder.sent_at is null) as pending_reminders,
      (${calendarWritableSql('c','a')} or (e.source_provider='caldav' and c.attributes->'canEdit'='true'::jsonb)) as writable,
      (e.source_provider<>'caldav' or c.attributes->'canDelete'='true'::jsonb) as deletable,
      (e.source_provider<>'caldav' or c.attributes->'canSchedule'='true'::jsonb) as scheduled,
      case when e.source_provider='google' and e.raw#>>'{reminders,useDefault}'='false'
        then (select count(*)::int from jsonb_array_elements(coalesce(e.raw#>'{reminders,overrides}','[]')) a where a->>'method'='popup')
        when e.source_provider='microsoft' and e.raw ? 'isReminderOn' then (e.raw->>'isReminderOn')::boolean::int end as alarms,
      ARRAY(SELECT DISTINCT attendee.response_status FROM public.calendar_attendee attendee
        WHERE attendee.calendar_event_id=e.id AND attendee.is_self AND attendee.response_status IS NOT NULL
        ORDER BY attendee.response_status) AS copy_responses,
      e.raw->>'privateCopy'='true' AS private_copy, c.attributes->>'accessRole' AS access,
      coalesce(e.raw->>'attendeesOmitted','false')='true' OR coalesce(e.raw->>'locked','false')='true' AS restricted,
      (SELECT count(*)::int FROM jsonb_array_elements(coalesce(nullif(e.raw->'attendees','null'),e.raw->'caldav_attendees', '[]')) guest
        WHERE guest->>'self' IS DISTINCT FROM 'true' OR guest->>'organizer' IS DISTINCT FROM 'true'
          OR coalesce(guest->>'additionalGuests','0')<>'0') AS guests,
      checkpoint.value->>'last_reconciled_day' AS reconciled,
      checkpoint.value->'master_ids' ? e.series_master_source_object_id AS master_seen
    FROM ${calendarOccurrenceRows(scope, { ids })} e
    JOIN public.external_container c ON c.id=e.calendar_container_id AND c.tenant_id=e.tenant_id
      AND c.user_id=e.user_id AND c.source_account_id=e.source_account_id AND c.source_provider=e.source_provider
    JOIN public.integration_account a ON a.id=e.source_account_id AND a.tenant_id=e.tenant_id
      AND a.user_id=e.user_id AND a.provider=e.source_provider::text
    CROSS JOIN LATERAL (SELECT a.delta_cursor->'calendar'->'_sara_google_series_v1'->c.source_container_id AS value) checkpoint
    WHERE e.tenant_id=${scope.tenantId}::uuid AND e.user_id=${scope.userId}::uuid AND e.id=ANY(${ids}::uuid[])
      AND a.status='active' AND a.deleted_at IS NULL AND a.enabled_products->>'calendar'='true'
      AND c.product='calendar' AND c.container_type='calendar' AND c.deleted_at IS NULL
      AND c.sync_state<>'tombstoned' AND ${calendarActiveSql('c')} AND ${calendarItemVisibleSql('e','c')}
      AND e.deleted_at IS NULL AND e.sync_state<>'tombstoned' AND e.status<>'cancelled' AND NOT e.is_cancelled_instance
      AND e.visibility NOT IN ('private','confidential')
      AND NOT EXISTS (SELECT 1 FROM public.object_ref r WHERE r.tenant_id=e.tenant_id
        AND r.object_type='calendar_event' AND r.object_id=e.id AND (r.no_ai_usage OR r.deleted_at IS NOT NULL))
    ORDER BY start_at, e.id`.execute(db)
  const markerRefs = await calendarMarkerRefs(db, scope, rows.filter(row => row.provider === 'sara').map(row => row.id))
  const marked = await applyTestObjectMarkers(db, scope.tenantId,
    rows.map(row => ({ ...row, calendar_name: effectiveCalendarSettings(row).display_name })), row => markerRefs.get(row.id) ?? reference(row))
  return marked.filter(row => !row.is_test)
}

// Stored capabilities admit a proposal only. The provider re-resolves all roles,
// affected exceptions, privileges and notification behavior before publication.
function possibleOperations(row: Entry, response: string | null): Operation[] {
  const operations: Operation[] = ['calendar_hide']
  if (row.pending_reminders) operations.push('calendar_stop_reminders')
  if (row.provider === 'sara') return [...operations, 'calendar_remove_copy', 'calendar_move']
  if (!row.writable || !row.revision) return operations
  if (row.alarms !== 0) operations.push('calendar_silence')
  if (row.restricted) return operations
  if (row.organizer_self || (row.provider === 'caldav' && !row.organizer && !row.guests)) {
    if (!row.guests && row.deletable) operations.push('calendar_remove_copy')
    if (row.guests && row.scheduled && !row.private_copy) operations.push('calendar_cancel')
    if (!row.guests || (row.scheduled && !row.private_copy)) operations.push('calendar_move', 'calendar_end')
  } else if (row.scheduled && row.organizer && !row.private_copy && response && response !== 'declined' && response !== 'unknown') {
    operations.push('calendar_decline')
  }
  return operations
}

// The broker exposes the same stored evidence as System C for each admitted
// event. Only preparation turns a candidate into a provider-verified effect.
export async function calendarOperationHints(db: Kysely<Database>, scope: Scope, refs: readonly string[], own: Promise<ReadonlySet<string>>) {
  assertScope(scope)
  const rows = await entries(db, scope, refs.flatMap(ref => eventId(ref) ?? []), 'UTC')
  const contexts = await readCalendarEventContexts(db, scope, rows.map(row => row.id), own)
  return new Map(rows.map(row => {
    const response = contexts.get(row.id)?.own_response_status ?? null
    const operations = possibleOperations(row, response)
    return [reference(row), {
      provider: row.provider, account: row.account_email, organizer: row.organizer, own_response_status: response,
      original_start: row.original?.toISOString(), recurring: !!row.master, private_copy: row.private_copy,
      pending_sara_reminders: row.pending_reminders, provider_popups: row.alarms,
      proposal_candidates: row.master ? operations : operations.filter(kind => kind !== 'calendar_end'),
    }] as const
  }))
}

function draftRecipient(row: Entry, own: ReadonlySet<string>) {
  const address = row.organizer
  return address && !row.organizer_self && !own.has(address) && address !== row.account_email?.trim().toLowerCase() &&
    !address.endsWith('@group.calendar.google.com') && z.string().email().safeParse(address).success ? address : null
}

/** The model never chooses the organizer address. Re-read it on preparation and dispatch. */
export async function readCalendarDraftTarget(input: Scope & { db: Kysely<Database>; eventId: string }) {
  assertScope(input)
  const [event] = await entries(input.db, input, [input.eventId], 'UTC')
  const recipient = event && draftRecipient(event, await ownIdentityService.getOwnAddresses(input))
  if (!event || !recipient) throw new OperationError('CALENDAR_ORGANIZER_UNAVAILABLE', 'STALE_SOURCE', 409)
  return { name: event.title, recipient, revision: digest([input.tenantId, input.userId, event.id, masterKey(event),
    event.occurrence, event.revision, event.modified, event.status, event.start_at, event.end_at, event.title, recipient]) }
}

/** Resolve separate provider masters from the complete scoped saved inventory. Do not
 * collapse a declined copy into an accepted one, or infer the end of an open rule. */
export async function investigateCalendarSeries(
  db: Kysely<Database>, scope: Scope, refs: readonly string[], now: Date, timeZone: string,
  inventory: readonly Seed[] = [],
): Promise<{ rows: CalendarSeriesEvidence[]; limitations: string[]; occurrenceOperations: Map<string,Operation[]> }> {
  assertScope(scope)
  const ids = [...new Set(refs.flatMap(ref => eventId(ref) ?? []))]
  const seeds = await entries(db, scope, ids, timeZone)
  const occurrenceOperations = new Map<string, Operation[]>()
  if (!seeds.length) return { rows: [], limitations: [], occurrenceOperations }
  const titles = new Set(seeds.map(row => topic(row.title)).filter(Boolean))
  const uids = new Set(seeds.map(row => row.ical_uid).filter(Boolean))
  const organizers = new Set(seeds.filter(row => !row.organizer_self).map(row => row.organizer).filter(Boolean))
  const related = (row: Pick<Seed, 'title' | 'ical_uid'> & { organizer?: string | null }) =>
    !!row.ical_uid && uids.has(row.ical_uid) || !!row.title && titles.has(topic(row.title)) ||
    !!row.organizer && organizers.has(row.organizer.toLowerCase())
  // Also keep moved/renamed exceptions of a newly matched master with a different UID.
  for (const row of inventory) if (row.ical_uid && row.title && titles.has(topic(row.title))) uids.add(row.ical_uid)
  const selected = new Set(ids)
  const candidates = new Set<string>()
  for (const row of inventory) {
    const id = eventId(row.ref)
    if (id && !selected.has(id) && related(row)) candidates.add(id)
  }
  const extra = await entries(db, scope, [...candidates], timeZone)
  const groups = new Map<string, Entry[]>()
  for (const row of [...seeds, ...extra]) {
    if (!row.master || row.master === row.occurrence || !row.start_at || !row.end_at || !related(row)) continue
    const key = masterKey(row)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(row)
  }
  const contexts = await readCalendarEventContexts(db, scope, [...seeds, ...extra].map(m => m.id))
  for (const event of seeds) {
    const possible = possibleOperations(event, contexts.get(event.id)?.own_response_status ?? null)
    occurrenceOperations.set(reference(event), event.master ? possible : possible.filter(kind => kind !== 'calendar_end'))
  }
  if (!groups.size) return { rows: [], limitations: [], occurrenceOperations }
  const own = await ownIdentityService.getOwnAddresses(scope)
  const local = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' })
  const stamp = (date: Date) => local.format(date)
  const day = now.toISOString().slice(0, 10)
  const limitations = new Set<string>()
  if (!inventory.length || candidates.size !== extra.length)
    limitations.add('Related calendar coverage is incomplete. Recheck the current visible inventory before relying on counts.')
  const runs = new Map(inventory.flatMap(seed => seed.occurrences ? [[seed.ref, seed.occurrences] as const] : []))
  const reports = [...groups].map(([key, events]) => {
    events.sort((a, b) => +a.start_at - +b.start_at || a.id.localeCompare(b.id))
    const upcoming = events.filter(e => e.end_at > now)
    const admitted = events.filter(event => selected.has(event.id))
    const row = admitted.find(event => event.end_at > now) ?? admitted.at(-1) ?? upcoming[0] ?? events.at(-1)!
    const responses = new Set(events.map(e => contexts.get(e.id)?.own_response_status ?? 'unknown'))
    const canonical = contexts.get(row.id)?.own_response_status ?? null
    const copyConflict = row.provider === 'google' && canonical && row.copy_responses.some(r => r !== canonical)
    const moves = events.filter(e => e.original && +e.start_at !== +e.original)
    const peers = [...groups.values()].map(g => g[0]!).filter(other =>
      masterKey(other) !== key && (topic(other.title) === topic(row.title) || !!row.ical_uid && row.ical_uid === other.ical_uid))
    const sameUid = peers.filter(other => row.ical_uid && row.ical_uid === other.ical_uid)
    const sameOrganizer = peers.filter(other => row.organizer && row.organizer === other.organizer)
    const operations = possibleOperations(row, canonical)
    const possibleRemoval = row.writable && row.provider === 'google' && ['owner', 'writer'].includes(row.access ?? '') &&
      events.every(e => e.organizer_self && !e.guests && !e.restricted && e.revision && e.ical_uid && e.master_seen !== false)
    if (possibleRemoval) operations.push('calendar_remove')
    if (events.some(event => event.pending_reminders) && !operations.includes('calendar_stop_reminders'))
      operations.push('calendar_stop_reminders')
    if (row.provider !== 'sara' && row.writable && events.some(event => event.alarms !== 0) && !operations.includes('calendar_silence'))
      operations.push('calendar_silence')
    if (draftRecipient(row, own)) operations.push('email_draft')
    const compact = events.flatMap(event => {
      const run = runs.get(reference(event))
      return run ? [`${run.count} occurrences starting ${run.first} through ${run.last}, every ${run.step_ms} ms, each ${run.duration_ms} ms. Projected through ${run.through}. The cited event represents the first slot. Read the calendar range for exact events.`] : []
    })
    const note = [
      ...compact,
      compact.length ? `${events.length} displayed rows including grouped occurrences` :
      `${events.length - upcoming.length} past and ${upcoming.length} upcoming visible instances, ${stamp(events[0]!.start_at)} to ${stamp(events.at(-1)!.start_at)}`,
      'Observed dates only, recurrence end unverified',
      events.reduce((n, event) => n + event.pending_reminders, 0) + ' pending SARA reminders on observed dates',
      [row.account_email, row.organizer && 'Organizer ' + row.organizer, row.alarms != null && row.alarms + ' provider popups on the cited occurrence'].filter(Boolean).join(', '),
      copyConflict ? 'Calendar copy self response ' + row.copy_responses.join(', ') + ' conflicts with owner address response ' + canonical : '',
      `${moves.length} visible moves` + moves.map(e => ` (${stamp(e.original!)} to ${stamp(e.start_at)})`).join(''),
      responses.size > 1 ? 'Responses vary across dates: ' + [...responses].join(', ') : '',
      `Calendar access ${row.access ?? 'unknown'}, ${row.organizer_self ? 'organizer' : row.organizer ? 'other organizer' : 'organizer unverified'}, ${row.guests} other attendee entries`,
      row.private_copy ? 'Provider private copy, ancestry unproven' : '',
      peers.length ? `${peers.length} related masters, ${sameUid.length} share UID, ${sameOrganizer.length} share organizer` : '',
      row.reconciled ? `Sync checkpoint ${row.reconciled === day ? 'current UTC day' : 'earlier UTC day'}, master ${row.master_seen ? 'listed' : 'not confirmed'}` : 'Sync coverage unknown',
      possibleRemoval ? 'Removal includes history and exceptions. Verify the provider master first.' :
        operations.includes('email_draft') ? 'Removal could change RSVP or notify guests. Clarify the current slot with its organizer before any change.' :
          'No verified participant-safe series change. Leave the existing RSVP and history intact.',
    ].filter(Boolean)
    const result: CalendarSeriesEvidence = {
      ref: reference(row), title: row.title, calendar_name: effectiveCalendarSettings(row).display_name, provider: row.provider,
      start_at: row.start_at.toISOString(), end_at: row.end_at.toISOString(), series_master_id: key,
      source_refs: [reference(row)], occurrence_refs: events.map(reference),
      organizer_key: row.organizer ? digest([scope.tenantId, scope.userId, row.organizer]) : null,
      own_response_status: canonical, recommended_draft: null,
      supported_operations: operations, series_context: note.join('. '), candidate: null,
    }
    return { result, row, events, upcoming }
  })
  for (const target of reports) {
    if (!target.upcoming.length) continue
    const related = reports.filter(other => other !== target && other.upcoming.length &&
      topic(other.row.title) === topic(target.row.title) && target.row.organizer && other.row.organizer === target.row.organizer)
    if (target.result.supported_operations.includes('email_draft') && target.result.own_response_status === 'declined' &&
        related.length === 1 && related[0]!.result.own_response_status === 'accepted') {
      target.result.recommended_draft = { reason_code: 'clarify_slots', retained_refs: [related[0]!.result.ref] }
      target.result.series_context += ' One accepted series shares this organizer. Ask which slot is current, which if any should end and who should act. Succession is unproven.'
    }
    const kind = target.result.supported_operations.includes('calendar_remove') ? 'calendar_remove' : 'calendar_remove_copy'
    if (!target.result.supported_operations.includes(kind)) continue
    // A proposed duplicate must preserve every observed slot, including history.
    // Different UIDs are also actionable when an accepted replacement is evident.
    const retained = reports.filter(other => other !== target && (kind === 'calendar_remove_copy' || other.row.provider === 'google') &&
      (target.row.private_copy && !other.row.private_copy && other.row.ical_uid === target.row.ical_uid ||
       target.result.own_response_status === 'declined' && other.result.own_response_status === 'accepted' &&
         topic(target.row.title) === topic(other.row.title)) &&
      target.events.every(e => other.events.some(o => +o.start_at === +e.start_at && +o.end_at === +e.end_at)))
    if (retained.length === 1) target.result.candidate = { kind, retained_refs: [retained[0]!.result.ref],
      reason: target.row.title, reason_code: target.row.private_copy && target.row.ical_uid === retained[0]!.row.ical_uid
        ? 'covered_duplicate' : 'declined_replacement' }
  }
  limitations.add('Only visible synced instances were compared. Missing or cancelled exceptions and series boundaries require provider verification. Matching slots alone do not prove replacement.')
  return { rows: reports.map(report => report.result), limitations: [...limitations], occurrenceOperations }
}
