import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { ReadAdapterResult } from '../../../services/read-adapters/ReadAdapter'
import { leftOutNote } from '../sdk/readEvidence'
import { readKnowledgePage, type StateRequest } from './knowledgePage'

type Page = ReadAdapterResult<Record<string, unknown>>
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** The stored entry a development row of a change list stands for, unless the row already says how it is to be read. */
function entryOf(row: Record<string, unknown>) {
  const ref = row.ref ?? object(row.read).record_ref
  return row.store === 'development' && row.development_state === undefined && typeof ref === 'string' && ref.startsWith('atomic_unit:') ? ref : undefined
}

/**
 * A list of changes over several stores names a development entry only by its address. Most of them never own a current
 * head, so the check before the answer refused the whole list for one dated finding. The gate that releases the entries
 * of a pure development list releases these too, all in one read, and says in the same words what each of them is.
 */
export async function withDevelopmentStates(db: Kysely<Database>, request: StateRequest, page: Page,
  fits?: (page: Page) => boolean, signal?: AbortSignal): Promise<Page> {
  const paths = [...new Set(page.records.flatMap(row => entryOf(row) ?? []))]
  if (!paths.length) return page
  const read = await readKnowledgePage(db, request, async bound => ({ entries: paths.map(readPath => ({ readPath })), next: null, bound,
    revision: bound.revision, through: paths.length, examined: paths.length, limitations: [], sliceComplete: true }), undefined, signal)
  if (read.status !== 'read') return page
  const states = new Map(read.entries.map(entry => [entry.readPath, { development_state: entry.state,
    ...(entry.qualification ? { qualification: entry.qualification } : {}) }] as const))
  // The list shows a replaced entry on a line of its own. It is read as exactly that, not as the one that holds now.
  for (const entry of read.replaced) states.set(entry.readPath, { development_state: 'superseded',
    ...(entry.qualification ? { qualification: entry.qualification } : {}) })
  const refused = new Set(paths.filter(path => !states.has(path)))
  const records = page.records.flatMap(row => {
    const path = entryOf(row), state = path && states.get(path)
    return !path ? [row] : state ? [{ ...row, ...state }] : []
  })
  const missing = page.records.length - records.length
  const { coverage, digest, ...meta } = page.meta as Page['meta'] & { digest?: { totals?: { signal?: number } } }
  const result = { ...page, records, meta: { ...meta,
    source_refs: page.meta.source_refs.filter(ref => !refused.has(ref)),
    coverage: { ...coverage, returned_count: coverage.returned_count - missing,
      ...(missing ? { status: 'partial', complete_for_request: false, predicate_exhausted: false } : {}) },
    ...(missing && meta.answerability?.answerability === 'AUTHORITATIVE'
      ? { answerability: { ...meta.answerability, answerability: 'USEFUL_PARTIAL', reason_code: 'source_withheld' } } : {}),
    ...(digest ? { digest: { ...digest, ...(typeof digest.totals?.signal === 'number'
      ? { totals: { ...digest.totals, signal: digest.totals.signal - missing } } : {}) } } : {}),
    limitations: missing ? [...page.meta.limitations, leftOutNote(0, missing)] : page.meta.limitations } } as Page
  // The added words count against the response too. Without them each entry stays under the stricter check of its own.
  return !fits || fits(result) ? result : page
}
