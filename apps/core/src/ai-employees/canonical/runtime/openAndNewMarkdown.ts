// What is open and what is new, one section per store: how much of it is shown, the way to the rest, the entries.
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { recordMoment } from './knowledgePresentation'
import { BY_NUMBER, carrierFields, DATA_ONLY, outOf, printer, READER, readNotes, recordFields, recordNumber } from './recordMarkdown'
import { searchContent, visibleTitle } from './searchContent'

type Row = Record<string, unknown>
const names: Record<string, string> = { topics: 'Own thoughts', waiting_on_you: 'Waiting for the user', background_texts: 'Texts written in the background', knowledge_changes: 'Changed knowledge', tool_attempts: 'Tool attempts' }
const PART = new Set(['records', 'status', 'total_count', 'returned_count', 'delivered_count', 'complete', 'continue', 'state_counts', 'separate_origin', 'limitations', 'as_of', 'from', 'examined_count',
  'question_count', 'info_count', 'test_count', 'excluded_development_count', 'not_admitted_count', 'candidate_count', 'reason_code'])
const ENTRY = new Set(['ref', 'id', 'title', 'topic', 'href', 'read'])

export function openAndNewMarkdown(page: Row, cite?: CitationHeading): string | undefined {
  const meta = page.read_adapter_meta
  const record = Array.isArray(page.records) && page.records.length === 1 ? page.records[0] : undefined
  if (!object(meta) || meta.query_shape !== 'current_state.open_and_new' || !object(record) || record.content_fragment !== undefined) return
  const print = printer(page, cite)
  const parts = Object.entries(record).filter((entry): entry is [string, Row] => object(entry[1]) && ('records' in entry[1] || 'status' in entry[1]))
  const beside = Object.fromEntries(Object.entries(record).filter(([key]) => !['since', 'as_of'].includes(key) && !parts.some(([name]) => name === key)))
  const section = ([name, part]: [string, Row]) => {
    const records = Array.isArray(part.records) ? part.records.filter(object) : []
    const states = object(part.state_counts) ? Object.entries(part.state_counts).filter(([state]) => state !== 'open').map(([state, amount]) => amount + ' ' + state.replaceAll('_', ' ')) : []
    const more = part.complete === false ? object(part.continue) && part.continue.read_mode !== 'open_and_new'
      ? 'the rest with domain ' + part.continue.domain + ' read_mode ' + part.continue.read_mode : 'the rest with page next of this read' : ''
    const count = (key: string, word: string) => typeof part[key] === 'number' && part[key] ? part[key] + ' ' + word : ''
    const scope = part.status !== 'available' ? 'not read' + (part.reason_code || part.status ? ', ' + String(part.reason_code ?? part.status).replaceAll('_', ' ').toLowerCase() : '')
      : [outOf(records.length, part.total_count) + ' shown' + (typeof part.total_count === 'number' ? '' : ', total unknown') + (states.length ? ', open. Besides: ' + states.join(', ') : ''), count('question_count', 'questions'), count('info_count', 'notices'),
        count('test_count', 'test entries'), count('separate_origin', 'of separate origin'), count('excluded_development_count', 'about development, read with stores ["development"]'),
        count('not_admitted_count', 'withheld by the source check'), more].filter(Boolean).join(' · ')
    return ['### ' + (names[name] ?? name.replaceAll('_', ' ')) + ' · ' + scope, ...records.map(row => {
      const title = typeof row.title === 'string' ? row.title : typeof row.topic === 'string' ? row.topic : ''
      return '- ' + [[recordNumber(row, print, cite), title && literal(visibleTitle(title.trim()))].filter(Boolean).join(' '), ...recordFields(row, print, ENTRY)].filter(Boolean).join(' · ').replace(/ · ([^·\n]+\n>)/g, '\n$1').replace(/\n(?=.)/g, '\n  ')
    }), ...recordFields(part, print, PART)].join('\n')
  }
  const at = (value: unknown) => recordMoment(value, print.zone) ?? (typeof value === 'string' ? searchContent(value) : '')
  return ['## Open and new' + (at(record.since) ? ' · since ' + at(record.since) : '') + (at(record.as_of) ? ' · as of ' + at(record.as_of) : ''),
    readNotes(page, cite, cite ? [BY_NUMBER] : [], note => note.startsWith('Each part names how many entries exist') ? '' : note).join('\n'), DATA_ONLY,
    ...parts.map(section), ...recordFields(beside, print), ...carrierFields(page, cite), ...carrierFields(meta, cite, READER)].filter(Boolean).join('\n\n')
}
