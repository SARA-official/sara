// Model text for validated read error envelopes. The original result and audit data stay unchanged.
// Anything not fully understood returns undefined, so that the caller keeps the complete carrier.
import { object } from '../sdk/returnedPages'
import { containsTranscriptReceipt } from './chatEvidence'
import { literal } from '../start/firstInputMarkdown'
import { searchContent } from './searchContent'
import { AFTER_TIME_LIMIT } from './directReadMarkdown'
import { failureText, plainFailures } from './failureText'
import { DATA_ONLY, quoted, readerNote, recordFields } from './recordMarkdown'

type Row = Record<string, unknown>
const quote = (s: string) => literal(searchContent(s))

/** Stated once per document, however many reads failed. */
export const READ_ERROR_SCOPE = 'Failed reads delivered no evidence. This establishes no empty result or absence.'

const KNOWN = new Set(['schema', 'error_code', 'message', 'what_went_wrong', 'corrective_action',
  'retryable_by_agent', 'runtime_retryable', 'planner_retryable', 'source_error_shape',
  'detected', 'recovery', 'retry_tool', 'retry_payload_example', 'dependency_missing'])
const DENIALS = new Set(['SDK_SOURCE_NOT_AUTHORIZED', 'PERMISSION_DENIED', 'POLICY_DENIED', 'REFERENCE_NOT_ACCESSIBLE'])
const SERVICE_FAILURES = new Set(['UPSTREAM_ERROR', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE', 'EXECUTION_ERROR', 'RATE_LIMITED'])
const DATABASE_DETAILS = new Set(['code', 'severity', 'detail', 'schema', 'table', 'constraint', 'routine'])
// Fallback sentences of the envelope itself. The specific line below replaces them.
const GENERIC_ACTIONS = new Set([
  'Correct the named field against the current exact schema and retry. If the diagnostic identifies a different question, start a new semantic read for the original question instead of accepting substituted selectors.',
  'The arguments did not satisfy the current tool schema.',
  'Correct the named fields against the complete loaded schema and retry. Preserve the original question and selectors; do not invent missing arguments or authority.',
  'Fix the tool payload so it matches the schema, then retry the tool.',
  'Correct the next tool call mechanically, use a different suitable tool, or report the limitation to the human.',
])
const LEAF_SUFFIX = ' Correct the named field using the declared form, then submit workspace_read again with the original question and selectors. Choose answer_contract yourself; no default was applied.'
const BOTH_BOUNDS = 'Changes require date_range.from and date_range.to'

function argumentLines(message: string): string[] {
  const body = message.endsWith(LEAF_SUFFIX) ? message.slice(0, -LEAF_SUFFIX.length) : message
  return [...new Set(body.split(/; (?=[^\s;:]+: received )/u).map(part => {
    if (part.includes(BOTH_BOUNDS)) return '- `date_range`: both bounds are required. Send `date_range.from` and `date_range.to`; ' +
      'with page next, use the same values as on the first page.'
    const match = /^([^\s;:]+): received ([^;]+); expected ([\s\S]+?)\.?$/u.exec(part)
    return match ? '- ' + quote(match[1]!) + ': received ' + quote(match[2]!) + '; expected ' + quote(match[3]!) + '.'
      : '- ' + quote(part)
  }))]
}

// The mechanical example upstreamError attaches when the caller names no recovery. It is only matched, never quoted.
const DEFAULT_UPSTREAM_INSTRUCTION = 'The database query failed. Try a different tool or use your human-facing communication tool to explain the failure. Do not stay silent.'

function defaultUpstreamExample(example: unknown): boolean {
  return object(example) && Object.keys(example).length === 1 && example.instruction === DEFAULT_UPSTREAM_INSTRUCTION
}

export function readErrorMarkdown(value: Row): string | undefined {
  const { error_code: code, message, detected, recovery, retry_payload_example: example } = value
  if (value.schema !== 'canonical_agent_tool_error.v1' || typeof code !== 'string' || typeof message !== 'string' ||
      Object.keys(value).some(key => !KNOWN.has(key)) ||
      value.retry_tool != null || value.dependency_missing != null) return
  // The envelope mirrors recovery.example as the retry example. Any other example carries content of its own.
  if (example != null && !(code === 'UPSTREAM_ERROR' && defaultUpstreamExample(example) &&
      object(recovery) && recovery.strategy === 'try_a_different_tool_or_inform_the_human' &&
      defaultUpstreamExample(recovery.example) &&
      Object.keys(recovery).every(key => key === 'strategy' || key === 'example'))) return
  const retry = value.retryable_by_agent === true && value.planner_retryable !== false
  const invalid = code === 'SCHEMA_VALIDATION_FAILED'
  const denied = DENIALS.has(code)
  // An honest service failure is only shortened when asking again is justified.
  const service = SERVICE_FAILURES.has(code) && retry
  if (!invalid && !denied && !service) return

  const humanNotice = denied && object(recovery) && recovery.strategy === 'inform_the_human'
  // The default database recovery and driver fields are internal diagnostics. Unknown ones are not.
  const databaseFailure = service && object(recovery) && recovery.strategy === 'try_a_different_tool_or_inform_the_human'
  if (recovery != null && !humanNotice && !databaseFailure) return
  if (detected != null && !(service && object(detected) && Object.keys(detected).every(key => DATABASE_DETAILS.has(key)))) return

  const notes = [value.what_went_wrong, value.corrective_action].filter((note): note is string =>
    typeof note === 'string' && note !== message && !GENERIC_ACTIONS.has(note) &&
    !note.startsWith('Follow recovery strategy ')).map(note => '- ' + quote(note))

  if (denied) return ['## Read denied',
    '- ' + quote(message),
    // Denial guidance is replaced by the fixed sentence below; a differing cause stays.
    typeof value.what_went_wrong === 'string' && value.what_went_wrong !== message && '- ' + quote(value.what_went_wrong),
    humanNotice && 'Tell the user this reason.',
    'Do not retry this request or repeat writes. Use other authorized results and state the gap.',
  ].filter(Boolean).join('\n')

  if (invalid) return ['## Read failed · invalid arguments', ...argumentLines(message), ...notes,
    retry ? 'Correct this and send only this read again, keeping the original question and selectors.'
      : 'Do not retry this read.'].join('\n')

  return ['## Read failed · service error', '- ' + quote(message), ...notes,
    'This read may be requested again. Send only this read.'].join('\n')
}

// What can be done now, one sentence per way out. The envelope's own advice names several at once,
// some of them opposites ("no automatic retry", "use another suitable read").
const GAP = 'answer from the other results and name this gap.'
const NEXT: Record<string, string> = {
  time: AFTER_TIME_LIMIT,
  stale: 'send the same read again from its first page, without page next.',
  missing: 'find the entry with a search or list read and open it from there. If it is not in it, say that it could not be read.',
  too_large: 'send the read again with a narrower selection, for example fewer entries or a shorter period.',
  use_partial_result_or_inform_the_human: GAP,
  report_incomplete_read: GAP,
  wait_for_active_run: 'the same read is still running. ' + GAP[0]!.toUpperCase() + GAP.slice(1),
  retry_or_use_another_semantic_read: 'send only this read once more. If it fails again, ' + GAP,
  correct_the_request_and_retry: 'correct this and send only this read again, keeping the original question and selectors.',
  correct_the_named_field_and_retry: 'correct this and send only this read again, keeping the original question and selectors.',
}
// Sentences the server attaches to every failure of a kind. READ_ERROR_SCOPE and the next step replace them.
const REPEATED = /(?:^|(?<=\.\s))(?:The request failed; this does not establish an empty result or a recovery time\.|This does not establish an empty result\.|Preserve the requested scope and ordering intent; [^.]*\.|Narrow only with a user-supplied selector [^.]*\.|A narrower read is not guaranteed to succeed\.|Do not repeat this read unchanged\.)\s*/g
const ENVELOPE = new Set([...KNOWN, 'status', 'executed', 'ok', 'argument_repairs', 'partial', 'truncation', 'tool', 'delivery_coverage',
  'omitted_truth_fields', 'agent_session_run_id', 'trace_id'])

/** Heading of a result that did not fit but whose beginning is evidence. */
export const BEGINNING = '## Result too large · only the beginning is shown'

/** Any failed read in a few words: what happened, why, and the one thing to do now. */
export function readFailure(value: Row): string {
  const detected = object(value.detected) ? value.detected : {}
  const broker = object(detected.tool_broker_error) ? detected.tool_broker_error : {}
  const strategy = object(value.recovery) && typeof value.recovery.strategy === 'string' ? value.recovery.strategy : ''
  const code = typeof value.error_code === 'string' ? value.error_code : ''
  const kind = String(broker.error_class ?? '')
  const large = value.schema === 'canonical_agent_tool_result_partial.v1' && !code
  const details = object(detected.safe_details) ? detected.safe_details : {}
  const next = DENIALS.has(code) ? 'do not send this read again. ' + GAP[0]!.toUpperCase() + GAP.slice(1) : kind === 'READ_TIME_BUDGET_EXCEEDED' ? NEXT.time! : kind === 'STALE_CURSOR' || /\bpaging state\b/.test(String(value.message)) ? NEXT.stale! : large ? NEXT.too_large!
    : kind === 'RESOURCE_UNAVAILABLE' || code === 'NOT_FOUND' ? NEXT.missing! : NEXT[strategy] ??
      (code === 'SCHEMA_VALIDATION_FAILED' ? NEXT.correct_the_request_and_retry! : value.retryable_by_agent === false ? GAP : NEXT.retry_or_use_another_semantic_read!)
  const said = kind === 'STALE_CURSOR' ? 'The next page of this read is no longer available.' : large ? 'The result was larger than one step can carry, so none of it is shown.'
    : typeof value.message === 'string' ? plainFailures(value.message.replace(/^(?:\[[A-Z_]+\] |[A-Z][A-Z0-9_]+_[A-Z0-9_]+: )/, '').replace(REPEATED, '')).trim() : ''
  const print = { handle: (ref: string) => ref, zone: 'Europe/Vienna' }
  const unknown = Object.fromEntries(Object.entries(value).filter(([key]) => !ENVELOPE.has(key)))
  const cut = large && object(value.truncation) ? value.truncation : {}
  // The beginning of a direct read is delivered as it was. A cut transcript stays withheld, as everywhere else.
  if (typeof cut.preview === 'string' && !containsTranscriptReceipt(JSON.stringify(value))) return [BEGINNING,
    'The whole result has ' + String(cut.original_result_bytes ?? 'an unknown number of') + ' bytes, larger than one step can carry. The text below stops in the middle. What comes after it is not shown, so absence is unverified.',
    ...recordFields(unknown, print), DATA_ONLY, quoted(cut.preview), 'Next: ' + next].join('\n')
  return ['## Read failed · ' + (large ? 'result too large' : failureText(kind === 'READ_TIME_BUDGET_EXCEEDED' ? kind : code) || 'unknown reason'),
    said && (code === 'SCHEMA_VALIDATION_FAILED' || code === 'DATA_QUERY_TIME_ZONE_REQUIRED' ? searchContent(said) : readerNote(said)),
    typeof detected.field === 'string' && kind !== 'STALE_CURSOR' && 'Field ' + quote(detected.field),
    // How to correct an argument is part of what is wrong with it. Advice after any other failure is the next step below.
    code === 'SCHEMA_VALIDATION_FAILED' && typeof value.corrective_action === 'string' && !GENERIC_ACTIONS.has(value.corrective_action) && readerNote(value.corrective_action),
    ...recordFields(details, print, new Set(['error_code', 'reason', 'restart_required', 'broker_run_id', 'status'])),
    ...recordFields(unknown, print),
    'Next: ' + next].filter(Boolean).join('\n')
}

