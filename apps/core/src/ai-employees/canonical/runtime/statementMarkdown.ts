// Stored statements about a subject, the user or the development, one entry each: the wording, who said it,
// when, whether it still applies, and the source by number. The reader's own bookkeeping stays behind.
import { workspaceRecordSourceTitle } from '@sara/contracts'
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { recordMoment, SARA_NOTE, TEST_WORDS } from './knowledgePresentation'
import { BY_NUMBER, carrierFields, DATA_ONLY, isLong, originals, printer, quoted, READER, readNotes, readScope, recordFields, sourceName, unpacked, type Printer } from './recordMarkdown'
import { text as short } from './agendaMarkdown'
import { searchContent } from './searchContent'

type Row = Record<string, unknown>
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const rows = (value: unknown): Row[] => list(value).filter(object)
const flat = (value: string) => value.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase()

const WHO: Record<string, string> = { 'said by you': 'said by the user', 'from source': 'from the source', 'SARA concluded': 'concluded by SARA', 'origin unknown': 'speaker unknown' }
// The kind of a plain statement needs no word. A rule, a decision or a question does.
const PLAIN = new Set(['observation', 'fact', 'statement'])
const STATEMENT = new Set(['ref', 'assertion_json', 'value', 'statement', 'title', 'section', 'unit_type', 'label_key', 'subject_ref', 'qualifiers', 'object_links', 'subject_resolved', 'observed_at',
  'authority_class', 'support_state', 'confirmation_state', 'assessment_available', 'lifecycle_state', 'lifecycle_at', 'lifecycle_recorded_at', 'lifecycle_transition_type', 'lifecycle_reason',
  'lifecycle_notice', 'status', 'superseding_unit_ref', 'current_validity', 'source_state', 'sources_available', 'sources_total', 'sources', 'source_refs', 'source_index', 'unit_index', 'predecessor_refs',
  'knowledge_scope', 'origin_label', 'source_quotes', 'valid_from', 'valid_until', 'origin', 'origin_note', 'text_match', 'kind', 'author', 'instruction_authority', 'evidence_label', 'notebook_thread_ref',
  'applicability', 'retired_at', 'evidence_changed_unit_refs', 'recorded_at', 'history', 'history_stage_count', 'withheld_stage_count', 'current', 'current_state', 'contested', 'work_state', 'limitations',
  'label_schema_version', 'value_type', 'qualifier_schema_version'])
const QUALIFIERS = new Set(['kind', 'author', 'speaker', 'is_test', 'event_id', 'author_kind', 'author_form', 'occurred_at', 'source_ref', 'supersedes_unit_ids', 'subject_unresolved', 'subject_resolution_error', 'cards'])

/** A structured value has one field that is the statement. The others qualify it. */
function structured(row: Row): { said: string; rest: Row } | undefined {
  const fields = object(row.value) && !('value' in row.value) && object(row.value.fields) ? row.value.fields : undefined
  const texts = Object.entries(fields ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string').sort((a, b) => b[1].length - a[1].length)
  if (!fields || !texts.length) return
  return { said: texts[0]![1].trim(), rest: Object.fromEntries(Object.entries(fields).filter(([key]) => key !== texts[0]![0])) }
}
function wording(row: Row, print: Printer): string {
  if (typeof row.statement === 'string') return row.statement.trim()
  const main = structured(row)
  if (main) return main.said
  const value = object(row.value) && 'value' in row.value ? row.value.value : object(row.value) && object(row.value.fields) ? row.value.fields : row.value
  return typeof value === 'string' ? value.trim() : object(value) ? recordFields(value, print).join('\n') : value == null ? '' : String(value)
}

/** Whether the statement still applies. Silence means that it does, as the first lines of the page say. */
function validity(row: Row, print: Printer): string[] {
  const at = (value: unknown) => recordMoment(value, print.zone)
  const status = String(row.status ?? row.lifecycle_state ?? 'active'), ended = at(row.retired_at) ?? at(row.lifecycle_at)
  const over = row.lifecycle_notice === true || !['active', 'undefined'].includes(status) || object(row.current) || !!row.superseding_unit_ref
  const now = object(row.current) ? wording(row.current, print) : ''
  return [over && 'NO LONGER VALID' + (ended ? ' since ' + ended : '') + (status === 'contradicted' ? ', contradicted' : status === 'retracted' ? ', withdrawn' : ''),
    now ? 'replaced by ' + literal(searchContent(now)) : typeof row.superseding_unit_ref === 'string' && print.handle(row.superseding_unit_ref) && 'replaced by ' + print.handle(row.superseding_unit_ref),
    over && !now && typeof row.current_state === 'string' && row.current_state !== 'current' && 'today’s value: ' + row.current_state,
    row.contested === true && 'DISPUTED', row.current_validity === 'unconfirmed' && 'old record, validity today unconfirmed',
    at(row.valid_from) && 'valid from ' + at(row.valid_from), at(row.valid_until) && 'valid until ' + at(row.valid_until),
    typeof row.source_state === 'string' && !['active', 'available'].includes(row.source_state) && 'its source is no longer available'].filter((part): part is string => typeof part === 'string')
}

function statement(stored: Row, meta: Row, print: Printer, cite?: CitationHeading): string {
  const inner = unpacked(stored.assertion_json)
  const row: Row = { ...stored, ...object(inner) ? inner : {} }
  const fields = object(row.qualifiers) && object(row.qualifiers.fields) ? row.qualifiers.fields : {}
  const said = wording(row, print), speaker = fields.speaker ?? fields.author ?? row.author
  const number = typeof stored.ref === 'string' ? (cite?.(workspaceRecordSourceTitle({ ...stored, entity_type: 'knowledge_record' }), stored.ref) ||
    cite?.(workspaceRecordSourceTitle(stored), stored.ref) || print.handle(stored.ref)).trim() : ''
  const observed = recordMoment(row.observed_at, print.zone), recorded = recordMoment(row.recorded_at, print.zone)
  const note = typeof row.evidence_label === 'string' || row.kind === 'chat_note'
  const facts = [typeof row.unit_type === 'string' && !PLAIN.has(row.unit_type) && row.unit_type.replaceAll('_', ' '),
    note ? SARA_NOTE : typeof row.origin_label === 'string' && (WHO[row.origin_label] ?? row.origin_label),
    typeof speaker === 'string' && !note && 'speaker ' + short(searchContent(speaker)), observed, recorded && recorded !== observed && 'recorded ' + recorded, ...validity(row, print),
    row.confirmation_state === 'user_confirmed' && row.origin_label !== 'said by you' && 'confirmed by the user', row.confirmation_state === 'user_rejected' && 'REJECTED by the user',
    row.confirmation_state === 'review_required' && 'has to be checked', typeof row.work_state === 'string' && row.work_state !== 'unknown' && 'work ' + row.work_state.replaceAll('_', ' '),
    (row.origin === 'test' || fields.is_test === true) && TEST_WORDS,
    typeof row.sources_available === 'number' && typeof row.sources_total === 'number' && row.sources_available < row.sources_total && row.sources_available + ' of ' + row.sources_total + ' sources readable',
    object(fields.subject_unresolved) && typeof fields.subject_unresolved.name === 'string' && 'about ' + literal(searchContent(fields.subject_unresolved.name)) + ', not linked to an entry',
    typeof row.subject_ref === 'string' && /^(?:person|company|initiative):/.test(row.subject_ref) && print.handle(row.subject_ref) && 'about ' + print.handle(row.subject_ref),
    list(row.predecessor_refs).length > 0 && 'replaces ' + (list(row.predecessor_refs).map(ref => print.handle(String(ref))).filter(Boolean).join(', ') || 'an earlier entry'),
    ...recordFields({ ...structured(row)?.rest, ...fields }, print, QUALIFIERS)].filter(Boolean)
  const table = originals(stored, meta, print, cite)
  const own = rows(row.sources).filter(source => typeof source.source_ref === 'string').map(source => {
    const title = workspaceRecordSourceTitle({ ...source, ref: source.source_ref, timestamp: source.sent_at ?? source.occurred_at }, 'de', print.zone)
    return sourceName(cite?.(title, source.source_ref).trim() || print.handle(source.source_ref as string), title)
  })
  const sources = table || [...new Set(own)].join(', ')
  // The passage is worth its place only where it says more than the statement.
  const passages = [...new Set([...rows(row.source_quotes), ...rows(row.sources)].map(source => typeof source.quote === 'string' ? source.quote.trim() : '').filter(quote => quote && !flat(said).includes(flat(quote))))]
  const stages = rows(row.history).filter(stage => stage.ref !== stored.ref)
  const long = isLong(said)
  return ['- ' + [number, !long && (said ? literal(searchContent(said)) : 'wording withheld')].filter(Boolean).join(' ') + (facts.length ? (long ? ' ' : ' · ') + facts.join(' · ') : '') + (sources ? ' · source ' + sources : ''),
    long && quoted(said), ...passages.map(quote => 'Source passage\n' + quoted(quote)),
    ...list(row.limitations).filter((limit): limit is string => typeof limit === 'string' && !/^[A-Z_]+$/.test(limit)).map(limit => 'Note: ' + searchContent(limit)),
    ...recordFields(row, print, STATEMENT),
    stages.length && 'Earlier versions, oldest first\n' + stages.map(stage => statement({ ...stage, history: undefined }, meta, print)).join('\n'),
    typeof row.withheld_stage_count === 'number' && row.withheld_stage_count > 0 && row.withheld_stage_count + ' earlier versions are not visible.'].filter(Boolean).join('\n').replace(/\n(?=.)/g, '\n  ')
}

// Rules about fields the text no longer has, and numbers its first line already says.
const BOOKKEEPING = ['assertion_json is one complete', 'atomic_window.sources maps', 'Use each assertion’s origin_label', 'A supported declarative stored assertion', 'This window stopped at the',
  'CURRENT admitted assertions', 'OWN stored assertions', 'Records with origin=test', 'Within comparable relevance', 'A stored-token match can be', 'The executed filter requires', 'Within eligible list positions',
  'The requested query sort was applied', 'Use the selected stored-memory list', 'The subject is the authenticated acting user', 'Disclose these coverage limits', 'For a superseded assertion', 'Current stored atomic assertions were read',
  'history lists the replacement stages', 'Present supported declarative stored facts', 'Page rendered in', 'One full stored assertion is returned', 'Use source pointers and qualifiers', 'Card entries are ordered',
  'Literal selection and semantic ordering are separate', 'Projection generated on']
const SHAPES: [RegExp, string][] = [
  [/^\d+ readable matching assertions; .*$/s, ''], [/^All \d+ items of this page are in this result\.$/, ''], [/^\d+ additional successor units were examined.*$/s, ''], [/^\d+ admitted current units for the exact subject.*$/s, ''],
  [/^Own-memory list accounting: .*?\. (\d+) units were withheld by source, privacy or lineage checks\..*$/s, '$1 more statements are withheld by the source, privacy and lineage checks. No read shows them. Name the number if completeness matters.'],
  [/^(\d+) matching assertions could not be admitted through their current complete lineage\..*$/s, '$1 more matching statements are withheld by the source, privacy and lineage checks. No read shows them. Name the number if completeness matters.'],
  [/^Source admission failed before the final text filter for (\d+) candidates.*?(?:Repeat the same read with source_state="inactive"[^.]*\.)?$/s, '$1 candidates are withheld by the source check, so it is unknown whether they match. Statements whose source is gone can be read with source_state="inactive".'],
  [/^0 (?:more|candidates) .*$/s, ''], [/^Text was not assessed for 0 .*$/s, ''], [/^Text was not assessed for (\d+) .*$/s, '$1 withdrawn encrypted entries could not be searched.'],
  [/^This search covers stored knowledge admitted .*$/s, 'Only stored knowledge was searched, no mails, files or chats.'],
  [/^Applied literal text filter "([^"]*)" requiring (each|at least one) .*$/s, 'Searched for entries with $2 of these words: $1.'],
  [/^No admitted all-word match among current assertions in this scope\. The search continued with individual terms\. (Each word alone: [^.]*\.).*$/s, 'No entry has all words. $1'],
  [/^No current assertion in this source scope matched all words\..*$/s, 'No entry has all words, these have at least one.'],
  [/^Development ledger records describe .*$/s, 'Development entries say what was decided or observed at their time, not how it is today.'],
  [/^The read includes the resolved subject and participating mail threads\..*$/s, 'Statements from shared mail threads are included. They need not be about the subject asked for.'],
  [/^Card state, step states, lanes and waiting reasons are plan records.*$/s, 'The state of a card and its steps comes from the plan, not from these entries. The board read named below shows it.'],
  [/^(\d+) statements currently apply; (\d+) are superseded.*?(?:(\d+) are dated historical records.*)?$/s, '$1 statements apply today, $2 are replaced by newer ones. $3 old records'],
  [/^(Every statement below is about [^(]*?) \(.*$/s, '$1.'], [/^The summary does not speak for (\d+) units .*$/s, 'The summary leaves out $1 statements of this page.'],
  [/^(Reader coverage is incomplete\. \d+ omissions were reported\.).*$/s, '$1'],
]
export function statementNote(note: string): string {
  if (BOOKKEEPING.some(start => note.startsWith(start))) return ''
  if (/^[A-Z]+(?:_[A-Z]+)+$/.test(note)) return /STALE|RETRY|OPEN|MISSING|FAILED/.test(note) ? 'The stored page is not up to date. Work on it is still open.' : ''
  // Only the reasons become words; the way to read the rest keeps its parameter names.
  if (note.startsWith('The page does not cover ')) return note.replace(/^[^.]*/, reasons => reasons.replaceAll('_', ' '))
  return SHAPES.reduce((text, [shape, words]) => text.replace(shape, words), note).replace(/ (\d+) old records$/, ' $1 old records have no confirmed validity.').replace(/  old records$/, '')
}

const machine = new Set([...READER, 'text_filter', 'retracted_sibling_notices', 'historical_search', 'source_state', 'about_me_coverage', 'total', 'current_count', 'superseded_count', 'other_status_count',
  'historical_unconfirmed_count', 'composition', 'stored_profile', 'work_order', 'atomic_detail', 'semantic_ranking'])

export function statementMarkdown(page: Row, cite?: CitationHeading): string | undefined {
  const meta = page.read_adapter_meta
  if (!object(meta) || !String(meta.query_shape).startsWith('knowledge.') || !Array.isArray(page.records) || !page.records.length) return
  const records = rows(page.records)
  if (records.length !== page.records.length || records.some(row => row.content_fragment !== undefined || !(object(unpacked(row.assertion_json)) || object(row.value) && 'unit_type' in row || typeof row.statement === 'string'))) return
  const print = printer(page, cite)
  // The list position is measured by the reader. A page can carry more rows than it advances the list.
  const place = list(meta.limitations).map(note => /list positions (\d+)-(\d+) of (\d+); cumulative list cursor position (\d+)/.exec(String(note))).find(Boolean)
  const left = place ? Number(place[3]) - Number(place[4]) : 0
  const scope = place ? 'Statements ' + place[1] + ' to ' + place[2] + ' of ' + place[3] + (left > 0 ? ' · gekürzt: ' + left + ' weitere, repeat the same read with page next' : ' · no further page') + ' · absence unverified'
    : readScope(page, records.length, '', undefined)
  const summary = object(meta.stored_profile) && object(meta.stored_profile.summary) ? meta.stored_profile.summary.statement : undefined
  const siblings = object(meta.retracted_sibling_notices) ? Number(meta.retracted_sibling_notices.count ?? 0) + Number(meta.retracted_sibling_notices.superseded_count ?? 0) : 0
  const development = object(meta.plan_records) ? recordFields({ plan_records: meta.plan_records }, print) : []
  return ['## Stored statements', scope,
    readNotes(page, cite, ['A statement applies today unless its line says otherwise. What the user said counts more than what was derived.', ...cite ? [BY_NUMBER] : [],
      ...siblings ? [siblings + ' withdrawn or replaced entries on the same subject exist.'] : [], ...Number(meta.other_status_count) > 0 ? [meta.other_status_count + ' more have another status.'] : [], ...object(meta.historical_search) ? ['Older stored summaries follow on the next pages. They are not current statements.'] : []], statementNote).join('\n'),
    DATA_ONLY, typeof summary === 'string' && 'Stored summary. Its sentences name no source of their own.\n' + quoted(summary),
    records.map(row => statement(row, meta, print, cite)).join('\n'), ...development, ...carrierFields(page, cite), ...carrierFields(meta, cite, new Set([...machine, 'plan_records']))].filter(Boolean).join('\n\n')
}
