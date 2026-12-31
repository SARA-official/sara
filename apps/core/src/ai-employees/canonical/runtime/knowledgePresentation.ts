// Display only evidence released by the state reader. The original, its links and the
// continuation remain in the broker receipt. Search questions are never citations.
import type { KnowledgeQuote } from './knowledgeQuotes'
import type { CitationHeading } from '../session/knowledgeCitations'
import type { KnowledgeOrigin } from '../../../services/read-adapters/knowledgeOrigins'
import { type ChangeOverview, overviewNotes } from './changeOverview'
import { literal } from '../start/firstInputMarkdown'
import { entryText } from './entryHeadline'
import { LINE_BREAK, searchContent } from './searchContent'

type ObjectValue = Record<string, unknown>
function object(value: unknown): ObjectValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {}
}

const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
})

export function knowledgeTime(value: string, precise = false) {
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return 'Time unverified'
  const fraction = precise && ms % 1000 ? '.' + String(new Date(ms).getUTCMilliseconds()).padStart(3, '0') : ''
  return clock.format(ms) + fraction + ' Vienna'
}

/** Text written by the server names one clock. The same instant keeps its milliseconds, never another zone. */
export const viennaInstants = (text: string) => text.replace(
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})(?![\w:])/g,
  value => Number.isFinite(Date.parse(value)) ? knowledgeTime(value) : value)

const calendar = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Vienna', weekday: 'long', timeZoneName: 'longOffset' })

/** The moment of a message on the same clock, with the weekday and the offset that a date window needs. */
export function messageMoment(instant: string, zone = 'Europe/Vienna') {
  if (zone !== 'Europe/Vienna') {
    const date = new Date(instant)
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, weekday: 'long', timeZoneName: 'longOffset',
    }).formatToParts(date).map(part => [part.type, part.value]))
    const local = new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).format(date)
    return parts.weekday + ', ' + local + ' ' + zone + ' (' + parts.timeZoneName!.replace('GMT', 'UTC') + ')'
  }
  const parts = Object.fromEntries(calendar.formatToParts(Date.parse(instant)).map(part => [part.type, part.value]))
  return parts.weekday + ', ' + knowledgeTime(instant) + ' (' + parts.timeZoneName!.replace('GMT', 'UTC') + ')'
}

// A page can hold hundreds of times. Building a formatter costs far more than using it.
const zoned = new Map<string, Intl.DateTimeFormat[]>()
/** SARA's own earlier words lead somewhere, they prove nothing. */
export const SARA_NOTE = 'earlier SARA answer, not evidence'

/** A stored instant with its weekday, to the minute, in the zone of the reader. Undefined if it is no instant. */
export function recordMoment(value: unknown, zone = 'Europe/Vienna') {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) return
  // The clock would turn the 30th of February into a day in March. Such a value stays as it was written.
  if (new Date(value.slice(0, 10) + 'T00:00:00Z').toISOString().slice(0, 10) !== value.slice(0, 10)) return
  const at = (timeZone: string) => {
    let formats = zoned.get(timeZone)
    if (!formats) zoned.set(timeZone, formats = [new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'long' }), new Intl.DateTimeFormat('sv-SE',
      { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })])
    return formats.map(format => format.format(new Date(value))).join(' ') + (timeZone === 'Europe/Vienna' ? ' Vienna' : ' (' + timeZone + ')')
  }
  try { return at(zone) } catch { return at('Europe/Vienna') }
}

// What the search says about itself, one sentence per cause. SARA needs what it means for this result, once.
const SEARCH_LIMITS: Record<string, string> = {
  'Some candidates could not be verified against current sources.': 'candidates whose sources could not be verified are left out',
  'Word matching was unavailable.': 'words were not matched', 'Semantic matching was unavailable.': 'meaning was not matched',
  'Some entries have no prepared search questions.': 'some entries are only partly indexed and can be missing',
  'Some original passages have no semantic match data.': 'some entries are only partly indexed and can be missing',
  'Conversation matching was incomplete.': 'the conversation so far was only partly considered',
  'Some entries could not be assessed in both relevance passes.': 'the relevance of some entries was not fully judged',
}
/** The notes of a search as one line. A sentence without a place here stays as it is. */
export function searchNotes(notes: readonly string[]): string[] {
  const left = notes.map(note => /^Ranked candidates left for source verification: (\d+)\./.exec(note)?.[1])
    .filter((value): value is string => value !== undefined).at(-1)
  const progress = notes.map(note => /^Ranked candidates confirmed: (\d+) examined; (\d+) of (\d+); (\d+) positions remain\.$/.exec(note))
    .filter((value): value is RegExpExecArray => value !== null).at(-1)
  if (left === undefined) return [...notes]
  const stand = notes.map(note => /^Newest search material: (.+? Vienna)\. (.*?) Returned originals were checked at read time\.$/.exec(note)).find(Boolean)
  const limits = [...new Set(notes.flatMap(note => SEARCH_LIMITS[note] ?? []))]
  const line = ['The best matches, not the whole collection, total unknown.',
    progress && `${progress[1]} candidates examined; ${progress[2]} of ${progress[3]} ranked candidates verified; ${progress[4]} positions remain.`,
    !progress && left !== '0' && left + ' more ranked entries follow.',
    stand && 'Searchable are entries stored up to ' + stand[1] + '.', stand && !stand[2]!.startsWith('No newer stored') && stand[2],
    limits.length && 'Limits: ' + limits.join(', ') + '.'].filter(Boolean).join(' ')
  return [line, ...notes.filter(note => !SEARCH_LIMITS[note] && !/^Ranked candidates (?:left for source|confirmed:)/.test(note) &&
    !/^(?:Newest search material: .* Returned originals were checked at read time\.$|Partial evidence\. The total)/.test(note))]
}

/** What an entry is, when it is not simply knowledge of the user. A search hit and an opened entry say it in the same words. */
export const TEST_WORDS = 'TEST MATERIAL, not the user’s'
export const originWords = ({ saraNote, test, guest }: Partial<KnowledgeOrigin>) =>
  [saraNote && SARA_NOTE, test && TEST_WORDS, guest && 'said by the guest ' + guest + ', not by the user'].filter(Boolean).join(' · ')

export function knowledgeView(envelope: ObjectValue) {
  const meta = object(envelope.read_adapter_meta)
  const view = object(meta.knowledge_view)
  if ((view.area !== 'knowledge' && view.area !== 'development') || !Array.isArray(envelope.records)) return
  const coverage = object(meta.coverage)
  const overview = meta.change_overview as ChangeOverview | undefined
  const partial = !!(overview && (!overview.timing?.cut || overview.timing.pending || overview.changed || overview.incomplete)) ||
    view.coverage !== 'complete' || envelope.complete === false || !!meta.read_outcome ||
    coverage.has_more === true || object(envelope.coverage).has_more === true || envelope.status === 'partial'
  const limitations = new Set<string>()
  for (const list of [meta.limitations, envelope.limitations]) {
    if (Array.isArray(list)) for (const line of list) if (typeof line === 'string') limitations.add(viennaInstants(searchContent(line)))
  }
  if (overview) for (const note of overviewNotes(overview)) limitations.add(note)
  const items = envelope.records.map(value => {
    const row = object(value)
    if (typeof row.title !== 'string' || typeof row.value !== 'string' || typeof row.observed_at !== 'string' ||
        typeof row.recorded_at !== 'string') throw new Error('KNOWLEDGE_ORIGINAL_UNAVAILABLE')
    return {
      title: searchContent(row.title), value: searchContent(view.area === 'development' ? entryText(row.value) : row.value),
      observed_at: row.observed_at, recorded_at: row.recorded_at,
      ...(row.line === 'whole' || row.line === 'beginning' ? { line: row.line } : {}),
      ...(typeof row.origin_note === 'string' ? { origin: searchContent(row.origin_note) } : {}),
      ...(row.qualification === 'disputed' ? { qualification: 'Disputed' } : {}),
      ...(row.qualification === 'delivery_gap' ? { qualification: 'Delivery unconfirmed' } : {}),
    }
  })
  const more = coverage.has_more === true || object(envelope.coverage).has_more === true || !!envelope.nextCursor
  const complete = !partial && !more
  return { items, complete, coverage: { shown: items.length, has_more: more, absence_proven: false,
    ...(overview ? { requested: overview.window, ...overview.timing } : {}) },
    source: { titles: items.map(item => item.title), limitations: searchNotes([...limitations]) } }
}

// These positions follow the original records, not the order of provenance refs.
// Retain them only on the host when the SDK removes record addresses.
export function knowledgeSourceRefs(envelope: ObjectValue) {
  const view = object(object(envelope.read_adapter_meta).knowledge_view)
  const refs = object(envelope.provenance).source_refs
  if ((view.area !== 'knowledge' && view.area !== 'development') ||
      !Array.isArray(refs) || !Array.isArray(envelope.records)) return
  const allowed = new Set(refs)
  return envelope.records.map(value => {
    const { ref } = object(value)
    return typeof ref === 'string' && ref.startsWith('atomic_unit:') && allowed.has(ref) ? ref : null
  })
}

/** Stands above the entries a search shows as one line. */
export const FURTHER = '### Further matches, one line each\nCite the number for what the line states. … marks an excerpt. For missing facts or original checks use knowledge detail with its number as record_ref, several in one call.'

export function knowledgeMarkdown(envelope: ObjectValue, cite?: CitationHeading, quote?: KnowledgeQuote) {
  const view = knowledgeView(envelope)
  if (!view) return
  const { items, complete, coverage, source } = view
  const refs = cite && knowledgeSourceRefs(envelope)
  // A filled page can outlive the first wait window. Its duration belongs to this page,
  // never to the shared search limitations. Keep the adapter's actual deadline notice intact.
  const meta = object(envelope.read_adapter_meta)
  const elapsed = items.length && !meta.read_outcome && envelope.reason !== 'time_limit' &&
    object(meta.answerability).reason_code !== 'read_deadline_exceeded'
    ? source.limitations.find(note => /^This read took \d+ s\.$/.test(note)) : undefined
  const notes = source.limitations.filter(note => note !== elapsed)
  const fresh = notes.filter(note => !cite?.stated?.has(note))
  fresh.forEach(note => cite?.stated?.add(note))
  const full: string[] = [], lines: string[] = []
  // Numbers are issued in the order of display, so both kinds are written in one pass.
  for (const [index, item] of items.entries()) {
    const number = cite?.(item.title, refs?.[index]) ?? ''
    const observed = knowledgeTime(item.observed_at)
    const recorded = knowledgeTime(item.recorded_at)
    if (item.line) lines.push('- ' + number + [item.title.replace(/^Knowledge entry · /, ''), item.origin, item.qualification].filter(Boolean).join(' · ') + ': ' + literal(item.value))
    else {
      const heading = ['### ' + number + item.title, item.origin, item.qualification, recorded === observed ? '' : 'Recorded ' + recorded]
        .filter(Boolean).join('\n')
      const body = item.value.split(LINE_BREAK).map(line => '> ' + line).join('\n')
      quote?.((envelope.records as ObjectValue[])[index]!, number, heading, body)
      full.push(heading + '\n' + body)
    }
  }
  return [
    '## Knowledge evidence',
    [items.length + ' shown.', complete ? 'Requested window read.' : 'Partial coverage.',
      coverage.has_more ? 'More available with page next.' : '', 'Absence is unverified.',
      elapsed && elapsed.replace('This read took ', 'Page returned in ') + ' No timeout reported.'].filter(Boolean).join(' '),
    ...fresh,
    fresh.length < notes.length && 'The notes stated once above apply to this read as well.',
    ...full,
    lines.length && FURTHER + '\n' + lines.join('\n'),
    cite?.knowledgeTally?.(),
  ].filter(Boolean).join('\n\n')
}

export function titleFor(area: string, state: string, observed: string,
  record?: { author?: 'owner' | 'agent'; expired?: boolean }) {
  const title = state === 'superseded' ? 'Replaced entry, no longer valid' : state === 'resolution_reported' ? 'Reported fix' : state === 'issue_reported' ? 'Reported issue'
    // The import marked reports as the owner's words, too. Name the attribution, not a proven speaker.
    : state === 'historical_record' ? 'Historical record ' + (record?.author === 'owner' ? 'attributed to the owner' : 'by an agent') +
      (record?.expired ? ', outside its stated validity' : ', current validity unconfirmed')
    : state === 'agent_report' ? 'Agent report' : state === 'observation' ? 'Observation' + (record?.expired ? ', outside its stated validity' : '') : area === 'knowledge' ? 'Knowledge entry' : 'Development record'
  // Observations arrive in bursts, often on separate pages of one result.
  // Keep the measured fraction stable across reads and later revalidation.
  return title + ' · ' + knowledgeTime(observed, state === 'observation' || state === 'historical_record')
}
