// What a program computed and what an operation answered, as text. A page of a reader has a view of its own;
// everything else comes here. The text is only for reading, the server works with the raw result.
import { COMMON_TOOL_ERRORS } from '../tools/executor/commonToolErrorDefinitions'
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { failureText, plainFailures } from './failureText'
import { DATA_ONLY, isLong, quoted, readerNote, recordFields, recordValue, type Printer } from './recordMarkdown'
import { searchContent } from './searchContent'

type Row = Record<string, unknown>
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const snake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
// Who ran it, on which run, and proofs only the server compares. They name nothing the user has.
const RUNTIME = new Set(['tenant_id', 'actor_id', 'user_id', 'principal', 'run_id', 'turn_id', 'session_id', 'agent_session_id', 'agent_session_run_id', 'broker_run_id', 'trace_id', 'tool_broker_session_id',
  'request_ref', 'dedupe_key', 'canonical_ref', 'source_version', 'source_step', 'source_fingerprint', 'graph_hash', 'manifest_hash', 'snapshot_ref', 'capability_snapshot_ref', 'artifact_ref', 'revision_ref',
  'adapter_id', 'adapter_version', 'runtime_timings', 'stage_timings', 'sdk_surface_sha256', 'schema', 'source_error_shape', 'record_change_references', 'idempotency_key'])

/** Renders a page of a reader the program passed on. Its text stands below the values, so that the tree stays short. */
type Pages = { render: (page: Row) => string | undefined; shown: string[] }
/** The same value without the server's own fields. An identity becomes a reference, so that it can be named and given back. */
export function readable(value: unknown, pages?: Pages): unknown {
  if (typeof value === 'string') {
    // A program often serializes what it found.
    if (/^\s*[[{]/.test(value)) try { const inner: unknown = JSON.parse(value); if (object(inner) || Array.isArray(inner)) return readable(inner, pages) } catch { /* It is text. */ }
    return value
  }
  // Nothing is a finding, too.
  if (value === null) return 'none'
  if (Array.isArray(value)) return value.length ? value.map(entry => readable(entry, pages)) : 'empty list'
  if (!object(value)) return value
  if (typeof value.error_code === 'string' && typeof value.message === 'string')
    return { failed: failureText(value.error_code).replaceAll('_', ' '), message: plainFailures(value.message.replace(/^\[[A-Z_]+\] /, '')) }
  if (pages && object(value.read_adapter_meta) && (Array.isArray(value.items) || Array.isArray(value.records))) {
    // The page as its reader made it, without the summary the program surface puts beside it.
    const { items, source: _source, total: _total, complete, ...rest } = value
    const page = String(value.read_adapter_meta.query_shape).startsWith('chat.') ? { ...rest, complete } : rest
    const text = pages.render(items === undefined ? page : { ...page, records: items })
    if (text) return 'page ' + pages.shown.push(text.replace(/^## /, '')) + ' below'
  }
  const entries = Object.entries(value).filter(([key, entry]) => !RUNTIME.has(snake(key)) && entry !== undefined)
  const out: Row = {}
  for (const [key, entry] of entries) {
    const name = snake(key)
    if (name === 'id' && typeof entry === 'string' && uuid.test(entry)) {
      if (typeof value.ref !== 'string') out.ref = (typeof value.entity === 'string' && /^[a-z_]+$/.test(value.entity) ? value.entity : 'record') + ':' + entry
    // An entry of the knowledge keeps the kind under which the reads print it, so that its sign is the same.
    } else if (/(?:^|_)unit_id$/.test(name) && typeof entry === 'string' && uuid.test(entry)) out[name.replace(/unit_id$/, 'entry')] = 'atomic_unit:' + entry
    else if (/_id$/.test(name) && typeof entry === 'string' && uuid.test(entry)) out[name.slice(0, -3) in value ? name.slice(0, -2) + 'ref' : name.slice(0, -3)] = name.slice(0, -3) + ':' + entry
    else if (/^next_?cursor$/i.test(key) && typeof entry === 'string') out.continuation = 'more exists, continue with nextCursor="previous"'
    else out[key] = readable(entry, pages)
  }
  return Object.keys(out).length ? out : 'empty'
}

function shown(value: unknown, print: Printer, pages?: Pages): string {
  return written(readable(value, pages), print)
}
function written(clean: unknown, print: Printer): string {
  if (typeof clean === 'string') return isLong(clean) ? quoted(clean) : recordValue('value', clean, print) || 'empty text'
  if (Array.isArray(clean) || !object(clean)) return Array.isArray(clean)
    ? clean.map(entry => '- ' + written(entry, print).replaceAll('\n', '\n  ')).join('\n') : String(clean)
  const ref = typeof clean.ref === 'string' ? print.handle(clean.ref) : ''
  return [ref, ...recordFields(clean, print)].filter(Boolean).join('\n')
}
const printer = (cite?: CitationHeading): Printer => ({ handle: cite?.handle ?? (ref => ref), zone: 'Europe/Vienna' })

/** A program whose output is no page of a reader. The reads it made are listed from the host, not from its output. */
export function programMarkdown(receipt: Row, cite?: CitationHeading, render: Pages['render'] = () => undefined): string | undefined {
  const { operation, reads, result, delivery_coverage: _delivery, error_code: code, message, corrective_action: action, ...rest } = receipt
  if (operation !== 'code.run' || !Array.isArray(reads) || !reads.every(object)) return
  const pages: Pages = { render, shown: [] }
  const print = printer(cite), output = object(result) ? result : { result }
  const host = (reads as Row[]).map(read => {
    const scope = object(read.workspaceScope) ? read.workspaceScope : {}, selectors = object(scope.selectors) ? scope.selectors : {}
    return '- ' + ['Read ' + read.call, String(read.operation), typeof scope.entity === 'string' && scope.entity.replaceAll('_', ' '), typeof selectors.read_mode === 'string' && selectors.read_mode.replaceAll('_', ' '),
      typeof selectors.question === 'string' && literal(searchContent(selectors.question)), typeof read.rows === 'number' ? read.rows + (read.rows === 1 ? ' entry' : ' entries') : 'no verified page',
      typeof read.reason === 'string' && (/\s/.test(read.reason) ? readerNote(read.reason) : failureText(read.reason).replaceAll('_', ' ')), read.nextCursor != null && 'more exists, repeat identical arguments with outer nextCursor="previous"',
      read.complete === true ? 'complete' : 'absence unverified'].filter(Boolean).join(' · ')
  })
  const failed = typeof code === 'string'
  const returned = output.result === undefined ? failed ? '' : 'The program returned nothing.' : 'Returned\n' + shown(output.result, print, pages)
  return ['## Program ' + (failed ? 'failed · ' + failureText(code).replaceAll('_', ' ') : 'output'),
    [typeof message === 'string' && readerNote(plainFailures(message)), typeof action === 'string' && 'Next: ' + readerNote(action)].filter(Boolean).join('\n'),
    host.length ? 'Reads the program made\n' + host.join('\n') : 'The program made no read.',
    'What follows was computed by the program. Its values are no originals and have no source number. To cite one, read it directly or return the page unchanged.', DATA_ONLY,
    returned, ...pages.shown.map((text, at) => '## Page ' + (at + 1) + ' the program passed on · ' + text),
    ...recordFields(object(readable(rest)) ? readable(rest) as Row : {}, print)].filter(Boolean).join('\n\n')
}

const DONE: Record<string, string> = { stored: 'Saved', confirmed: 'Already known, confirmed', updated: 'Corrected', withdrawn: 'Withdrawn', rejected: 'Not saved', unconfirmed: 'Not confirmed whether it was saved' }
const SPEAKER: Record<string, string> = { owner: 'said by the user', sara: 'a conclusion of SARA', source: 'from a source' }
const SETTLED = new Set(['ok', 'activated', 'confirmed', 'stored', 'rejected', 'abstained', 'unconfirmed'])

/** What a change of the knowledge did. The receipt repeats one sentence in up to six fields, and the user sees a receipt of the server. */
export function knowledgeReceipt(value: unknown, cite?: CitationHeading): string | undefined {
  if (!object(value) || !Array.isArray(value.entries) || !value.entries.length || !value.entries.every(entry => object(entry) && typeof entry.action === 'string' && entry.action in DONE)) return
  const { entries, status, activated: _active, statement, remembered_sentence: _sentence, canonical_receipt: receipt, receipt_locale: _locale, receipt_rule: rule, unitId, stored_unit_id: stored, operationId: _operation, operation_id: _operationId,
    governed_action: governed, reply_contract: contract, error_code: code, message, reason, reason_code: cause, source_fence_note: _fence, what: _what, where: _where, id: _id, state_after: _after, transition: _transition, ...stored_values } = value
  const rest = Object.fromEntries(Object.entries(stored_values).filter(([, entry]) => entry != null))
  // An entry a read already numbered keeps its number.
  const plain = printer(cite), print = { ...plain, handle: (ref: string) => cite?.sign?.(ref) ?? plain.handle(ref) }, said = new Set<string>()
  const note = (text: unknown) => { const words = typeof text === 'string' ? readerNote(plainFailures(text)) : ''; return words && !said.has(words) ? (said.add(words), words) : '' }
  const blocks = (entries as Row[]).map(entry => {
    const { action, unit_id: id, activated, kind, value: typed, wording, source, provenance, saved_at: saved, valid_from: from, valid_until: until, said_by: by, error_code: failed, message: why, ...more } = entry
    const origin = object(source) ? source : {}, made = object(provenance) ? provenance : {}, sentence = typeof wording === 'string' ? wording : object(typed) && typeof typed.value === 'string' ? typed.value : undefined
    const date = (instant: unknown) => typeof instant === 'string' ? recordValue('at', instant, print) : ''
    const who = by === 'source' && typeof made.source === 'string' ? 'from ' + made.source : SPEAKER[String(by)]
    return ['## ' + [DONE[String(action)], typeof failed === 'string' && failureText(failed).replaceAll('_', ' ').toLowerCase()].filter(Boolean).join(' · '),
      [typeof id === 'string' && print.handle('atomic_unit:' + id), typeof kind === 'string' && kind.replaceAll('_', ' '), who, date(from) && 'valid from ' + date(from) + (date(until) ? ' until ' + date(until) : ' until withdrawn'),
        date(saved) && saved !== from && 'saved ' + date(saved), activated === false && typeof id === 'string' && 'not active'].filter(Boolean).join(' · '),
      sentence ? quoted(sentence) : typed != null && recordFields({ value: readable(typed) }, print).join('\n'),
      typeof origin.source_quote === 'string' && origin.source_quote !== sentence && 'Words it comes from\n' + quoted(origin.source_quote), note(why),
      ...recordFields(object(readable(more)) ? readable(more) as Row : {}, print)].filter(Boolean).join('\n')
  })
  const id = unitId ?? stored, known = (entries as Row[]).map(entry => entry.unit_id), sentences = (entries as Row[]).map(entry => entry.wording)
  // The codes of a completed change say nothing the entries do not say. An open one keeps its state.
  const left = readable({ ...(SETTLED.has(String(status)) ? {} : { status }), ...(typeof id === 'string' && !known.includes(id) ? { unit_id: id } : {}),
    ...(object(governed) && governed.state !== 'completed' ? { change: governed } : {}), ...(typeof reason === 'string' ? {} : { reason_code: cause }), ...rest })
  return [...blocks, typeof statement === 'string' && !sentences.includes(statement) && 'Sentence that was given\n' + quoted(statement), [note(message), typeof reason === 'string' && note(reason)].filter(Boolean).join('\n'),
    typeof code === 'string' && !(entries as Row[]).some(entry => entry.error_code === code) && failureText(code).replaceAll('_', ' ').toLowerCase(),
    ...recordFields(object(left) ? left : {}, print),
    typeof receipt === 'string' ? 'The server adds a receipt line to the answer itself, so do not write one. To correct or withdraw the entry later, give its sign as unit_id.' : note(rule),
    object(contract) && 'In the answer: only what stands here was withdrawn. Say it in the language of the user, claim no new save and do not restate preferences that stay.'].filter(Boolean).join('\n\n')
}

const genericCorrection = COMMON_TOOL_ERRORS.find(error => error.code === 'SCHEMA_VALIDATION_FAILED')?.corrective_action

// Why an operation did not run, in the words of what to do about it.
export const REFUSED: Record<string, string> = {
  CAPABILITY_NOT_LOADED_OR_AUTHORIZED: 'operation or reference unavailable', TOOL_NOT_OFFERED: 'tool unavailable here' }

/** One operation that failed or was refused. Undefined for any other answer. */
export function operationFailure(name: string, value: unknown, cite?: CitationHeading): string | undefined {
  if (!object(value) || typeof value.error_code !== 'string') return
  const { error_code: code, status, executed, message, recovery: _recovery, corrective_action: action, what_went_wrong: _wrong, runtime_retryable: _again, planner_retryable: _planner,
    retryable_by_agent: retry, ok: _ok, handle: _handle, state: _state, detected: _detected, ...rest } = value
  // A refusal can carry a second one inside its message.
  let said = typeof message === 'string' ? message : ''
  try { const inner: unknown = JSON.parse(said); if (object(inner) && typeof inner.message === 'string') said = inner.message } catch { /* It is a sentence. */ }
  const reason = REFUSED[code] && said ? '' : REFUSED[code] ?? failureText(code)
  // An empty field of a refusal says nothing, and these three repeat its heading.
  const repeated = (key: string, entry: unknown) => key === 'outcome' && entry === 'rejected' || key === 'code' && entry === code || key === 'what' && entry === name
  const more = Object.fromEntries(Object.entries(rest).filter(([key, entry]) => entry != null && !repeated(key, entry)))
  return ['## ' + literal(name) + (executed === false || status === 'rejected' ? ' did not run' : ' failed') + (reason ? ' · ' + failureText(reason).replaceAll('_', ' ') : ''),
    (code === 'SCHEMA_VALIDATION_FAILED' || code === 'DATA_QUERY_TIME_ZONE_REQUIRED' || code.startsWith('DATA_CHANGE_')
      ? (text: string) => text.split(/\bunit_id\b/).map(part => searchContent(part)).join('unit_id') : readerNote)(plainFailures(said.replace(/^\[[A-Z_]+\] /, '').replace('The request failed; this does not establish an empty result or a recovery time. ', ''))),
    typeof action === 'string' && retry !== false && !(said && code === 'SCHEMA_VALIDATION_FAILED' && action === genericCorrection)
      ? 'Next: ' + readerNote(action) : '',
    ...recordFields(object(readable(more)) ? readable(more) as Row : {}, printer(cite))].filter(Boolean).join('\n')
}
