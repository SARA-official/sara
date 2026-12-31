// Display only broker-confirmed outcomes. Original addresses and links remain
// available to the source resolver and are not usable as model-made selectors.
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { failureText, isWithheldPage, withheldPageText } from './failureText'
import { viennaInstants } from './knowledgePresentation'
import { searchContent, visibleTitle } from './searchContent'

type Row = Record<string, unknown>
/** The one thing to do after a read that ran out of time and has no page to go on with. */
export const AFTER_TIME_LIMIT = 'send this read once more, narrower: one exact name or term, or a shorter period. If that fails too, answer from the other results and name this gap.'
const quote = (s: string) => literal(searchContent(s))

export function directReadFailure(value: Row) {
  if (value.result != null || value.records != null || value.status === 'success') return
  const code = value.error_code
  if (isWithheldPage(code)) return ['## Page withheld', 'No evidence delivered. ' + withheldPageText(code)].join('\n')
  if (code === 'SDK_SOURCE_NOT_AUTHORIZED') return [
    '## Read denied · ' + failureText(code),
    'No evidence delivered. Coverage unknown. Use other authorized results, state the gap and do not retry this request or repeat writes.',
  ].join('\n')
}

export function directReadMarkdown(page: Row) {
  const { read_adapter_meta: meta, coverage, records } = page
  if (!object(meta) || !object(coverage) || !Array.isArray(records)) return
  const continuation = object(meta.continuation) && meta.continuation.supported === true && coverage.has_more === true
  const shape = String(meta.query_shape), outcome = object(meta.read_outcome) ? meta.read_outcome : {}
  if (!records.length && ['deadline', 'timed_out'].includes(String(outcome.status))) {
    const canResume = continuation && outcome.retryable !== false
    const area = shape.split('.')[0]!.replaceAll('_', ' ')
    return ['## ' + (shape === 'current_state.deadline_unserved' ? 'Change digest' : area[0]!.toUpperCase() + area.slice(1) + ' read') + ' · deadline',
      'The read stopped at its time limit before the first result. No new records delivered. Coverage unknown, also the number of matches. Do not infer absence.',
      canResume ? 'Next: continue the identical read with page next' + (area === 'current state' ? ', with the same time window and stores' : '') + '. It goes on where it stopped.'
        : 'Next: ' + AFTER_TIME_LIMIT,
      canResume && 'If answering now, name what remains unchecked and offer to continue.'].filter(Boolean).join('\n')
  }
  if (coverage.returned_count !== records.length || meta.query_shape !== 'activity.recents' || !object(page.provenance) ||
      !Array.isArray(page.provenance.source_refs) || !Array.isArray(meta.source_refs)) return
  const lines = ['## Recently opened objects · metadata only',
    [records.length + ' shown', typeof coverage.examined_count === 'number' && coverage.examined_count >= records.length && coverage.examined_count + ' examined',
      typeof coverage.omitted_count === 'number' && coverage.omitted_count + ' omitted',
      object(page.freshness) && typeof page.freshness.fetched_at === 'string' && 'read ' + quote(viennaInstants(page.freshness.fetched_at)),
      'Absence unverified'].filter(Boolean).join(' · '),
    continuation ? 'For more, repeat the same read with page next.' : 'No further page is available through this read.']
  const notes = new Set([meta.limitations, page.limitations].flatMap(items => Array.isArray(items) ? items : []))
  for (const note of notes) {
    if (typeof note !== 'string') return
    // A generic partial-page notice must not promise a non-existent continuation.
    if (!continuation && note.startsWith('Some source pages or full bodies remain available through the broker.')) continue
    lines.push(quote(note))
  }
  for (const row of records) {
    if (!object(row) || typeof row.ref !== 'string' || typeof row.object_type !== 'string' ||
        !row.ref.startsWith(row.object_type + ':') || !page.provenance.source_refs.includes(row.ref) ||
        !meta.source_refs.includes(row.ref) || typeof row.title !== 'string' || typeof row.last_opened_at !== 'string' ||
        Object.keys(row).some(k => !['ref','object_type','title','last_opened_at','href'].includes(k))) return
    lines.push('- ' + literal(visibleTitle(row.title)) + ' · ' + quote(row.object_type) + ' · last opened ' + quote(viennaInstants(row.last_opened_at)))
  }
  return lines.join('\n')
}
