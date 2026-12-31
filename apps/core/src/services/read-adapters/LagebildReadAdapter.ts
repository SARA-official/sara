import { PRIVATE_EVENT_TITLE } from '../../db/repositories/privateCalendarEvents'
import { lagebildModelView } from './lagebildModelView'
import type { LagebildRead, LagebildScope, LagebildSection } from '../lagebild/types'
import { addDay } from '../lagebild/semantics'
import { dayStartInstant } from '../contacts/attention/rules/workingDays'
import type { CalendarSyncGapScope } from '../calendarSyncGaps'
import {
  buildReadAdapterResult,
  ReadAdapterRequestError,
  type ReadAdapter,
  type WorkspaceReadInputBase,
} from './ReadAdapter'

export interface LagebildWorkspaceReadInput extends WorkspaceReadInputBase {
  domain: 'lagebild'
  readMode: 'overview'
  days?: number
  section?: LagebildSection
  contextAccess?: { mail?: true | string }
}

type Item = Record<string, unknown>
type OpenEvents = (scope: LagebildScope, refs: readonly string[]) => Promise<ReadonlySet<string>>
const eventRefs = (item: Item, key = 'source_refs') => [item.ref, ...(Array.isArray(item[key]) ? item[key] : [])]
  .filter((ref): ref is string => typeof ref === 'string' && ref.startsWith('calendar_event:'))
// When something is, and whether it takes the time. Everything else of an entry tells what it is.
const timeFields = ['ref', 'source_refs', 'start_at', 'end_at', 'start_at_local', 'end_at_local', 'start_date', 'end_date', 'time_range_local', 'is_all_day', 'days', 'fringe',
  'status', 'availability', 'blocks_time', 'show_as', 'hint_meaning', 'calendar_name', 'calendar_names', 'is_test']

/** The Heute page shows the user his private events. SARA reads the same stored overview and sees only their time, as in
 * the calendar. A stored hint about one is not shown to her, because its sentence names the event. */
async function withoutPrivateEvents(snapshot: LagebildRead, scope: LagebildScope, openEvents: OpenEvents): Promise<LagebildRead> {
  const lists = (data: LagebildRead['hints'] | null) => data ? [data.items, data.test_items, ...(Array.isArray((data as unknown as Item).marker_items) ? [(data as unknown as { marker_items: Item[] }).marker_items] : [])] : []
  const all = [...snapshot.sections.flatMap(row => lists(row.data)), ...lists(snapshot.hints)].flat()
  const refs = [...new Set(all.flatMap(item => [...eventRefs(item), ...eventRefs(item, 'related_event_refs')]))]
  const open = refs.length ? await openEvents(scope, refs) : new Set<string>()
  if (refs.every(ref => open.has(ref))) return snapshot
  const closed = (item: Item) => eventRefs(item).some(ref => !open.has(ref))
  // The stored mail names its events among its sources too. It stays a mail and only loses the link to a private one.
  const linked = (item: Item) => Object.fromEntries(['source_refs', 'related_event_refs'].flatMap(key => Array.isArray(item[key])
    ? [[key, (item[key] as unknown[]).filter(ref => !String(ref).startsWith('calendar_event:') || open.has(String(ref)))]] : []))
  const isEvent = (item: Item) => typeof item.ref === 'string' && item.ref.startsWith('calendar_event:')
  const shown = (item: Item): Item => !isEvent(item) ? { ...item, ...linked(item) } : !closed(item) ? item
    : { ...Object.fromEntries(timeFields.flatMap(key => item[key] === undefined ? [] : [[key, item[key]]])), title: PRIVATE_EVENT_TITLE }
  const view = (data: LagebildRead['hints'], change: (items: Item[]) => Item[]) => ({ ...data, items: change(data.items), test_items: change(data.test_items),
    ...(Array.isArray((data as unknown as Item).marker_items) ? { marker_items: change((data as unknown as { marker_items: Item[] }).marker_items) } : {}) })
  // A holiday hint names the holiday and counts the entries of that day.
  const told = (hint: Item) => hint.type === 'holiday' || !closed(hint)
  const withheld = snapshot.hints.items.filter(hint => !told(hint)).length
  return { ...snapshot, sections: snapshot.sections.map(row => row.data ? { ...row, data: view(row.data, items => items.map(shown)) } : row),
    hints: { ...view(snapshot.hints, items => items.filter(told)),
      limitations: [...snapshot.hints.limitations, ...(withheld ? [`${withheld} stored ${withheld === 1 ? 'hint is' : 'hints are'} about private events and not shown. The calendar lists the time of these events.`] : [])] } }
}

/** The same authenticated stored-view reader as the Heute page; never a source rebuild. */
export class LagebildReadAdapter implements ReadAdapter<LagebildWorkspaceReadInput, Record<string, unknown>> {
  readonly entity = 'lagebild'

  constructor(private readonly service: {read(scope: LagebildScope): Promise<LagebildRead>}, private readonly clock: () => Date = () => new Date(),
    private readonly openEvents: OpenEvents = async (_scope, refs) => new Set(refs),
    /** What the stored calendar copy is missing, nothing while every calendar is synced. */
    private readonly syncGaps: (scope: LagebildScope, looked: CalendarSyncGapScope) => Promise<string[]> = async () => []) {}

  async read(input: LagebildWorkspaceReadInput) {
    if (input.days !== undefined && (!Number.isInteger(input.days) || input.days < 1 || input.days > 8)) {
      throw new ReadAdapterRequestError('invalid_request', 'LAGEBILD days must be an integer from 1 to 8.')
    }
    const started = performance.now()
    const scope = { tenantId: input.tenantId, userId: input.userId }
    const snapshot = await withoutPrivateEvents(await this.service.read(scope), scope, this.openEvents)
    const selected = snapshot.sections.filter(row => !input.section || row.section === input.section)
    let outsideConfiguredHorizon=false
    const sections = selected.map(row => {
      // Only project stored local calendar days. Other sections and their recorded counters
      // retain their original horizon, as on Heute; never recompute facts while reading.
      if (input.days === undefined || row.section !== 'calendar' || !row.data) return row
      const from = row.data.from_day
      if (typeof from !== 'string') return row
      const requestedThrough = addDay(from, input.days - 1)
      const savedThrough=typeof row.data.through_day==='string' ? row.data.through_day : requestedThrough
      const through=requestedThrough<savedThrough ? requestedThrough : savedThrough
      if(requestedThrough>savedThrough)outsideConfiguredHorizon=true
      const inWindow = (item: Record<string, unknown>) => Array.isArray(item.days) &&
        item.days.some(day => typeof day === 'string' && day >= from && day <= through)
      const items = row.data.items.filter(inWindow)
      const testItems = row.data.test_items.filter(inWindow)
      return { ...row, data: { ...row.data, items, test_items: testItems,
        ...(Array.isArray(row.data.marker_items) ? {marker_items: row.data.marker_items.filter(inWindow)} : {}),
        collapsed_test_count: testItems.length, through_day: through,
        limitations: [...row.data.limitations, `Kalender auf den gespeicherten lokalen Zeitraum ${from} bis ${through} begrenzt; andere Abschnitte behalten ihren gespeicherten Zeitraum.`,
          ...(requestedThrough>savedThrough ? ['Der angefragte Zeitraum reicht über den eingestellten Briefing-Horizont hinaus. Der ausgelassene Zeitraum ist nicht geprüft; die gewählte Eingrenzung wird nicht automatisch durch Live-Lesungen ergänzt.'] : [])] } }
    })
    const current = !outsideConfiguredHorizon && sections.length > 0 && sections.every(row => row.enabled!==false && row.state === 'ready' && row.as_of !== null && row.data !== null)
    const limitations = [...(input.section ? [] : snapshot.hints.limitations), ...sections.flatMap(row => [
      ...(row.data?.limitations ?? []),
      ...(row.enabled===false ? [`${row.section}: in der angewandten Briefing-Konfiguration ausgeschaltet; nicht als leerer Quellenbestand interpretieren.`] : []),
      ...(row.state === 'ready' ? [] : [row.state === 'stale'
        ? `${row.section}: wird gerade neu gebaut, Stand ${row.as_of ?? 'unbekannt'}.`
        : `${row.section}: ${row.state}, Stand ${row.as_of ?? 'unbekannt'}; keine vollständige Aussage möglich.`]),
    ])]
    // The overview is built from the same copy, so it has the same gaps as a calendar read of its days.
    const days = sections.find(row => row.section === 'calendar' && row.enabled !== false && row.data)?.data
    const gaps = !days ? [] : await this.syncGaps(scope, {
      ...(typeof days.from_day === 'string' && typeof days.through_day === 'string' && typeof days.time_zone === 'string'
        ? { range: { start: dayStartInstant(days.from_day, days.time_zone), end: dayStartInstant(addDay(days.through_day, 1), days.time_zone) } } : {}),
      ...(input.contextAccess?.mail === true ? {} : { omitAccountNames: true }),
    })
    const sourceRefs = [...new Set([...sections.flatMap(row => row.source_refs), ...(input.section ? [] : snapshot.hints.source_refs)])]
    const result = buildReadAdapterResult({
      records: [{ ...lagebildModelView({ ...snapshot, hints: input.section ? null : snapshot.hints, sections, requested_days: input.days ?? null,
        scope: input.section ?? 'all',
      }, this.clock()), ...(gaps.length ? { calendar_gaps: gaps } : {}) }],
      sourceRefs,
      // The addressed population is one snapshot, not one record per stored section.
      examinedCount: 1,
      hasMore: false,
      predicateExhausted: current,
      negativeClaimsAllowed: current && !gaps.length,
      derivedViewCurrent: current && !gaps.length,
      limitations,
      authority: { entity: this.entity, source_of_truth: 'stored-lagebild-section', tenant_scoped: true, read_path: 'prepared_overview' },
      queryShape: 'lagebild.overview',
      answerContract: input.answerContract,
    })
    console.info(JSON.stringify({event:'lagebild_read',lagebild_read_ms:Math.round(performance.now()-started),
      model_view_bytes:Buffer.byteLength(JSON.stringify(result.records[0]),'utf8'),
      today_events:(result.records[0] as any).today?.events.length ?? 0, today_bytes:Buffer.byteLength(JSON.stringify((result.records[0] as any).today),'utf8'),section:input.section ?? 'all'}))
    return result
  }
}
