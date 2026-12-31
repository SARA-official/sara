// The stored overview as text: today first and in full, then each section. The record keeps
// every source reference for the evidence check. The model gets the content and the numbers.
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { readerNote } from './recordMarkdown'
import { searchContent, visibleTitle } from './searchContent'

type Row = Record<string, unknown>
const text = (value: unknown) => typeof value === 'string' ? searchContent(value.trim().replace(/\s*\r?\n\s*/g, ' ')) : String(value)
const list = (value: unknown) => Array.isArray(value) ? value : []
const present = (value: unknown) => value !== null && value !== undefined && value !== '' && !(Array.isArray(value) && !value.length)
const names: Row = { calendar: 'Next days', tasks: 'Tasks', important_mail: 'Important mail, probably open, reply status not checked',
  weekly_priorities: 'Weekly priorities', completed: 'Completed tasks', background: 'Background work' }
const kinds: Record<string, string> = { calendar: 'calendar_event:', tasks: 'task:', completed: 'task:', important_mail: 'email_message:' }
const labels: Record<string, string> = { due_date_local: 'due', due_dates_local: 'all due dates', calendar_names: 'calendar', board_name: 'board',
  project_name: 'project', sender_name: 'from', received_at_local: 'received', participants: 'with', time_range_local: '', type: '', hint_meaning: 'kind' }
const words = (key: string) => labels[key] ?? key.replace(/_local$/, '').replaceAll('_', ' ')
// The stored due date is a day. Midnight is how the reader writes it.
const dayOnly = (data: unknown): unknown => Array.isArray(data) ? data.map(dayOnly)
  : typeof data === 'string' ? data.replace(/^(\d{4}-\d{2}-\d{2}) 00:00$/, '$1') : data
const note = (line: string) => text(line.replace(/with continuation_token copied exactly/g, 'with page next'))

function value(data: unknown): string {
  if (Array.isArray(data)) return data.filter(present).map(value).join(', ')
  if (object(data)) return Object.entries(data).filter(([key, item]) => present(item) && !/^(preview_.*|source_refs|source_detail|reply_status)$/.test(key)).map(([key, item]) => words(key) + ' ' + value(item)).join(', ')
  return typeof data === 'boolean' ? data ? 'yes' : 'no' : text(data)
}

/** Sources of the entries the overview names, so that they get numbers and cards like any other entry. */
export function lagebildEntries(snapshot: Row): { ref: string; title: string }[] {
  const index = list(snapshot.source_ref_index)
  const entries: { ref: string; title: string }[] = []
  const add = (section: string, row: Row) => {
    const ref = list(row.source_refs).map(position => typeof position === 'number' ? index[position] : undefined)
      .find((item): item is string => typeof item === 'string' && item.startsWith(kinds[section] ?? '\0'))
    const title = typeof row.title === 'string' ? row.title : row.subject
    if (ref && typeof title === 'string' && title.trim()) entries.push({ ref, title: title.trim() })
  }
  if (object(snapshot.today)) for (const row of list(snapshot.today.events).filter(object)) {
    add('calendar', row)
    if (object(row.mail)) add('important_mail', row.mail)
  }
  for (const section of list(snapshot.sections).filter(object))
    for (const row of rows(section.data)) add(String(section.section), row)
  return entries
}

function rows(data: unknown): Row[] {
  const table = object(data) ? data.items : undefined
  if (!object(table)) return []
  const columns = list(table.columns)
  return list(table.rows).map(row => Object.fromEntries(columns.map((key, at) => [String(key), list(row)[at]])))
}

/** The stored hints name every pair. Four entries with one title at one time came as six lines "X und X: zwei Termine
 * gleichzeitig", which read as two appointments. They are one line with the number of the entries. */
function sameTitleHints(hints: Row[], index: unknown[]): Row[] {
  const pairs = new Map<string, Row[]>()
  for (const hint of hints) if (hint.type === 'overlap') pairs.set(String(hint.text), [...pairs.get(String(hint.text)) ?? [], hint])
  return hints.flatMap(hint => {
    const same = pairs.get(String(hint.text)) ?? [], text = /^(.*?: )(.+) und \2: zwei Termine gleichzeitig/.exec(String(hint.text))
    const entries = new Set(same.flatMap(row => list(row.source_refs)).map(position => index[Number(position)]).filter(ref => String(ref).startsWith('calendar_event:')))
    if (!text || same.length !== entries.size * (entries.size - 1) / 2) return [hint]
    return hint === same[0] ? [{ ...hint, text: text[1]! + text[2] + ': ' + entries.size + ' Einträge mit diesem Titel zur selben Zeit.' }] : []
  })
}

export function lagebildMarkdown(page: Row, cite?: CitationHeading): string | undefined {
  const meta = page.read_adapter_meta
  const snapshot = list(page.records)[0]
  if (!object(meta) || meta.query_shape !== 'lagebild.overview' || !object(snapshot) ||
      snapshot.format !== 'sara.lagebild.model-view.v1' || list(page.records).length !== 1) return
  const byTitle = new Map<string, string>()
  for (const entry of lagebildEntries(snapshot)) byTitle.set(JSON.stringify([entry.title, entry.ref]), entry.ref)
  const index = list(snapshot.source_ref_index)
  // The number comes first, so a claim is cited and opened with the same sign.
  const number = (section: string, row: Row) => {
    const title = String(row.title ?? row.subject ?? '').trim()
    const ref = list(row.source_refs).map(position => typeof position === 'number' ? index[position] : undefined)
      .find(item => byTitle.has(JSON.stringify([title, item])))
    if (typeof ref !== 'string') return ''
    return cite?.(title, ref) || (cite?.handle ? cite.handle(ref) + ' ' : '')
  }
  const lines = (data: Row[], section: string) => {
    // Identical lines without a source of their own carry one fact. Say how often it is stored.
    const counted = new Map<string, number>()
    for (const row of data) {
      const { title, subject, source_refs: _refs, source_detail: _detail, ...rest } = row
      if (section === 'important_mail') {
        // Counters of the preview describe its making. The reader needs to know that it is a beginning.
        for (const key of Object.keys(rest)) if (/^preview_/.test(key)) delete rest[key]
        if (present(rest.preview)) rest.preview = value(rest.preview) + ' (beginning only)'
      }
      const line = '- ' + number(section, row) + literal(visibleTitle(String(title ?? subject ?? row.text ?? ''))) +
        Object.entries(rest).filter(([key, item]) => present(item) && key !== 'text' && !(key === 'is_all_day' && item === false) &&
          !(key === 'days' && row.time_range_local) && !(key === 'hint_meaning' && item === 'appointment') && !(key === 'reply_status' && section === 'important_mail'))
          .map(([key, item]) => ' · ' + [words(key), value(/^due_dates?_/.test(key) ? dayOnly(item) : item)].filter(Boolean).join(' ')).join('')
      counted.set(line, (counted.get(line) ?? 0) + 1)
    }
    return [...counted].map(([line, count]) => count > 1 ? line + ' · ' + count + ' identical entries' : line)
  }
  const sections = list(snapshot.sections).filter(object)
  const today = snapshot.today
  const count = (section: string) => object(snapshot.counts) && object(snapshot.counts[section]) ? snapshot.counts[section] : {}
  const blocks = ['## Stored overview · ' + value([snapshot.from_day]) + ' to ' + value([snapshot.through_day]),
    'Times are ' + value([snapshot.local_time_zone]) + '. Each part names the time it was stored.' +
      (cite ? ' To open an entry, pass its number as record_ref.' : ''),
    ...list(snapshot.calendar_gaps).filter((line): line is string => typeof line === 'string').map(readerNote)]
  if (object(today)) {
    blocks.push('### Today · ' + value([today.day]))
    const events = list(today.events).filter(object)
    if (!events.length) blocks.push('No appointment today.')
    for (const event of events) blocks.push(['- ' + number('calendar', event) + literal(visibleTitle(String(event.title))) + ' · ' + value([event.time_line]),
      present(event.participants) && 'with ' + value(event.participants),
      object(event.mail) && 'mail ' + number('important_mail', event.mail) + literal(visibleTitle(String(event.mail.subject))) + ' from ' + value([event.mail.sender_name]) +
        ', received ' + value([event.mail.received_at_local]) + (present(event.mail.reply_state) ? ', reply state ' + value([event.mail.reply_state]) : ''),
      present(event.open_points) && 'open points: ' + value(event.open_points) + (event.open_points_more ? ' and ' + event.open_points_more + ' more' : ''),
    ].filter(Boolean).join(' · '))
    if (today.omitted_events) blocks.push(today.omitted_events + ' more appointments today are not listed here. Read them with domain=calendar.')
  }
  const perDay = list(snapshot.calendar_counts_by_day).filter(object)
  if (perDay.length) blocks.push('Calendar entries per day: ' + perDay.map(entry => value([entry.day]) + ' ' + value([entry.listed_entries]) +
    ' (' + value([entry.by_meaning]) + ')').join(', '))
  const hints = object(snapshot.hints) ? snapshot.hints : undefined
  const hintLines = hints ? lines(sameTitleHints(rows(hints), index).map(row => ({ title: row.text, type: row.type, day: row.day })), 'hints') : []
  if (hintLines.length) blocks.push('### Hints · stored ' + value([hints!.as_of]) + (hints!.stale ? ', out of date' : ''), hintLines.join('\n'))
  const stated = new Set<string>()
  for (const section of sections) {
    const name = String(section.section), data = object(section.data) ? section.data : undefined, items = rows(data)
    const tests = Number(data?.collapsed_test_count ?? 0)
    blocks.push('### ' + (names[name] ?? words(name)) + ' · ' + (section.state === 'ready' || section.state === 'stale' ? (count(name).visible_entries ?? items.length) + ' entries' +
        (name === 'calendar' && object(today) ? ' including today' : '') : 'not available, state ' + value([section.state])) +
      (present(section.as_of) ? ' · stored ' + value([section.as_of]) : '') + (section.stale ? ', out of date' : '') + (section.enabled === false ? ' · switched off' : '') +
      (tests ? ' · ' + tests + ' test entries not listed, open /briefing for them' : ''))
    if (items.length) blocks.push(lines(items, name).join('\n'))
    const notes = [...new Set(list(data?.limitations).filter((line): line is string => typeof line === 'string' && !!line).map(note))]
    const fresh = notes.filter(line => !stated.has(line))
    fresh.forEach(line => stated.add(line))
    if (notes.length) blocks.push([...fresh, fresh.length < notes.length && 'The limits stated once above apply here as well.'].filter(Boolean).join('\n'))
  }
  const notes = [...new Set([...list(snapshot.limitations), ...list(hints?.limitations), ...list(meta.limitations),
    ...list(page.warnings).map(item => object(item) ? item.message : item)]
    .filter((line): line is string => typeof line === 'string' && !!line).map(note))].filter(line => !stated.has(line))
  const setup = object(snapshot.configuration) ? snapshot.configuration : {}
  if (present(setup.disabled_sections)) notes.push('Switched off by the user: ' + value(setup.disabled_sections) + '.')
  if (object(setup.sources) && Object.values(setup.sources).some(present)) notes.push('Limited by the user to: ' + value(setup.sources) + '.')
  if (notes.length) blocks.push('### Limits', notes.join('\n'))
  return blocks.join('\n\n')
}
