// Raw changes of several stores as one line per change. Without this view one such read turned
// its whole group into JSON, also the knowledge and mail pages beside it.
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { viennaInstants } from './knowledgePresentation'
import { searchContent, visibleTitle } from './searchContent'
import { outOf } from './recordMarkdown'

type Row = Record<string, unknown>
const known = new Set(['store', 'changed_at', 'title', 'read', 'ref', 'value'])
const words = (key: string) => key.replaceAll('_', ' ')
const plain = (value: unknown): string => typeof value === 'string' ? searchContent(viennaInstants(value)).replace(/\s*\r?\n\s*/g, ' ')
  : Array.isArray(value) ? value.map(plain).filter(Boolean).join(', ')
    : object(value) ? Object.entries(value).filter(([, item]) => item != null && item !== '').map(([key, item]) => words(key) + ' ' + plain(item)).join(', ')
      : value == null ? '' : String(value)

const count = (value: unknown): value is number => typeof value === 'number' && value >= 0
const entries = (amount: number) => amount + (amount === 1 ? ' entry' : ' entries')

/** What the window holds beside the lines shown: per store how far it was read, and every entry
 * left out, with its number and the way to it. The reader's field names mean nothing to the model. */
function windowLines(stores: Row, coverage: Row): string[] {
  const parts = Object.entries(stores).filter((entry): entry is [string, Row] => object(entry[1]))
  const lines = [parts.map(([store, part]) => {
    const total = part.total_count ?? part.candidate_count
    const excluded = count(part.excluded_development_count) ? part.excluded_development_count : 0
    if (part.status !== 'available') return words(store) + ' not read (' + plain(part.reason_code ?? part.status ?? 'unknown') + ')'
    return words(store) + ' ' + (count(part.returned_so_far ?? 0) ? outOf(Number(part.returned_so_far ?? 0), count(total) ? total - excluded : undefined) : plain(part.returned_so_far)) + (part.done === true ? '' : ', unfinished')
  }).join(' · ')]
  if (lines[0]) lines[0] = 'Read so far in the whole window: ' + lines[0] + '.'
  for (const [store, part] of parts) {
    if (count(part.excluded_development_count) && part.excluded_development_count) lines.push('Not in these ' + words(store) + ' numbers: ' +
      entries(part.excluded_development_count) + ' about development. ' + (object(stores.development)
      ? 'They belong to the store development of this read.' : 'Read them with stores ["development"] and the same date_range.'))
    if (count(part.not_admitted_count) && part.not_admitted_count) lines.push(entries(part.not_admitted_count) + ' of ' + words(store) +
      ' left out so far, because the source check did not release them. No read shows them. Say that they exist if the answer depends on completeness.')
  }
  if (count(coverage.omitted_count) && coverage.omitted_count) lines.push('On this page ' + entries(coverage.omitted_count) +
    (count(coverage.examined_count) && coverage.examined_count >= coverage.omitted_count ? ' of ' + coverage.examined_count + ' examined' : '') + ' are left out of the list below.')
  return lines.filter(Boolean)
}
// The numbers above replace the sentences that explain the reader's counters by name.
const withoutCounters = (note: string) => note.split(/(?<=\.)\s+/).filter(line => !/\b(?:candidate|not_admitted|excluded_development)_count\b/.test(line)).join(' ')

export function changesMarkdown(page: Row, cite?: CitationHeading): string | undefined {
  const { read_adapter_meta: meta, records, coverage } = page
  if (!object(meta) || meta.query_shape !== 'current_state.changes' || !object(coverage) || !Array.isArray(records) || !records.length ||
      !records.every(row => object(row) && typeof row.store === 'string' && (object(row.read) || typeof row.note === 'string') && row.content_fragment === undefined)) return
  const handle = cite?.handle ?? ((ref: string) => ref)
  const lines = (records as Row[]).map(row => {
    const read = object(row.read) ? row.read : {}
    const ref = typeof read.record_ref === 'string' ? read.record_ref : ''
    const title = typeof row.title === 'string' ? row.title : ''
    const issued = ref && (cite?.(title, ref).trim() || handle(ref))
    const inner = object(row.value) && 'value' in row.value ? row.value.value : row.value
    // The stored words are a quotation. Their own times stay as they were written.
    const quoted = typeof inner === 'string' ? searchContent(inner) : plain(inner)
    // A subject is an address of another record. Its handle opens it like any other.
    const fields = Object.entries(row).filter(([key, value]) => !known.has(key) && value != null && value !== '')
      .map(([key, value]) => words(key) + ' ' + (typeof value === 'string' && /^[a-z_]+:[0-9a-f-]{36}$/i.test(value) ? handle(value) : plain(value)))
    return '- ' + [issued, title && literal(visibleTitle(title)), plain(row.store), 'changed ' + plain(row.changed_at), ...fields, quoted && literal(quoted),
      read.domain && 'open with ' + [read.domain, read.read_mode].map(plain).filter(Boolean).join(' ')].filter(Boolean).join(' · ')
  })
  const tally = (key: (row: Row) => string) => [...(records as Row[]).reduce((counts, row) =>
    counts.set(key(row), (counts.get(key(row)) ?? 0) + 1), new Map<string, number>())].map(([name, count]) => name + ' ' + count).join(', ')
  const total = coverage.total_count ?? (object(meta.coverage) ? meta.coverage.total_count : undefined)
  const more = coverage.has_more === true
  const notes = [...new Set([meta.limitations, page.limitations].flat().filter((note): note is string => typeof note === 'string').map(withoutCounters).map(plain))]
    .filter(note => note && !cite?.stated?.has(note))
  notes.forEach(note => cite?.stated?.add(note))
  return ['## Changes in the workspace',
    outOf(records.length, total) + ' shown · ' + (more ? 'more available, repeat the same read with page next' : 'no further page') + (coverage.negative_claims_allowed === true ? '' : ' · absence unverified') + ' · a change is not proof that an entry is new',
    'On this page: ' + tally(row => plain(row.store)) + '. By day: ' + tally(row => plain(row.changed_at).split(' ')[0]!) + '.',
    ...windowLines(object(meta.stores) ? meta.stores : {}, coverage), ...notes, 'To open an entry, pass its number or handle as record_ref.', lines.join('\n')].join('\n\n')
}
