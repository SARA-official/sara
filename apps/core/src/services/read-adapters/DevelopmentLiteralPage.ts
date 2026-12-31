import { stableHash } from '../atomic-units/AtomicUnitStoreDomain'
import { classifyDevelopmentQuestion, developmentIdentifierMatches } from './developmentQueryRoute'
import {
  openReadCursor, readCursorBinding, readCursorStaleError, sealReadCursor,
  type ReadCursorBindingClaims, type ReadCursorRefusalMessages, type ReadCursorScope,
} from './ReadAdapter'


/** Cheap, DB-free route gate for the Development literal/KW page-first path.
 * The sentence/meaning route must keep its unchanged old reader. */
export function isDevelopmentLiteralSearchQuestion(question: string) {
  if (!question.trim()) return false
  const developmentQuestion = classifyDevelopmentQuestion(question)
  return developmentQuestion.route === 'identifier'
    && !developmentIdentifierMatches(developmentQuestion.tokens).eventOrder.size
}

/**
 * Lead/Chat side of the page-first Development literal search (DB-PERF Plan B).
 *
 * The DBperf seed/heads read owns the complete candidate set. Whoever supplies
 * this basis must have applied the existing head, lifecycle, source-admission,
 * contested/correction and ordering rules for one snapshot, so that the order,
 * total and examined/omitted accounting below are the same values the current
 * full projection would have produced. Admission, lineage, object links,
 * references and payload reads then run only for the page window requested.
 *
 * Do not build this basis from the candidate rows alone: the current output
 * depends on admission (e.g. inactive sources, blocked sources, incomplete
 * assertions, contested membership), so skipping admission for the basis would
 * change total/omitted/cursor bookkeeping. DBperf must hand over the admitted
 * order basis or the page-first call must stay disabled.
 */
export type DevelopmentLiteralOrderBasis = {
  /** Every admitted match of the snapshot in final delivered order, once each. */
  orderedRefs: readonly string[]
  /** Complete admitted total; must equal `orderedRefs.length`. */
  total: number
  /** Population accounting carried unchanged from the candidate read. */
  examined: number
  omitted: number
  /** Snapshot identity bound into every continuation token. */
  revision: string
}

/**
 * Revision over the complete order basis instead of the projected records.
 * The old text-search revision hashed every projected record (including
 * lineage/object-link/payload fields); that requires the full projection for
 * all matches and defeats page-first. This recipe hashes the same order,
 * heads and admission accounting that determine the ordered view, so a new
 * page cannot silently mix two snapshots. Existing cursors from the full
 * projection revision become stale and restart explicitly.
 */
export const DEVELOPMENT_LITERAL_REVISION_PREFIX = 'atomic-development-literal-page-v1:'

export function developmentLiteralBasisRevision(input: {
  query: string
  sourceState: unknown
  orderedRefs: readonly string[]
  heads: readonly (readonly [unknown, unknown, unknown?, unknown?])[]
  admissionFailures: Readonly<Record<string, number>>
  /** Delivered detail metadata (text_match/replacements/textFilter/ranking/notices/alsoRecordedAs). */
  detail?: unknown
}) {
  return DEVELOPMENT_LITERAL_REVISION_PREFIX
    + stableHash('atomic-development-literal-page-v1', input)
}

/** The page window over the complete admitted order, before any per-row detail read. */
export function developmentLiteralPageWindow(
  basis: Pick<DevelopmentLiteralOrderBasis, 'orderedRefs'>, offset: number, size: number,
) {
  if (!Number.isSafeInteger(size) || size <= 0) throw new RangeError('DEVELOPMENT_LITERAL_PAGE_SIZE_INVALID')
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > basis.orderedRefs.length)
    throw new RangeError('DEVELOPMENT_LITERAL_PAGE_OFFSET_INVALID')
  return basis.orderedRefs.slice(offset, offset + size)
}

export type DevelopmentLiteralAdmission<T> = {
  /** Admitted and fully projected records for the refs in the requested window. */
  records: readonly T[]
  /** Candidate refs the existing admission rejected. They stay explicitly accounted as omitted. */
  rejected: readonly string[]
}

export type DevelopmentLiteralPage<T> = {
  records: T[]
  total: number
  /** Next candidate position, or null when every candidate was scanned. */
  next: { offset: number } | null
  /** Candidate positions not scanned yet; each next page continues at `next.offset`. */
  remaining: number
  /** Explicit admission rejections discovered while filling this page (never silently dropped). */
  rejected: string[]
}

/**
 * Read one page from the complete admitted order. A candidate rejected by the
 * existing admission never consumes a delivered slot and never disappears:
 * the reader keeps scanning from the same candidate cursor until the page has
 * `size` admitted records or the order is exhausted. `next.offset` is always
 * the candidate position after the last scanned candidate, so repeated pages
 * neither repeat nor skip a candidate.
 */
export async function readDevelopmentLiteralPage<T extends { ref: string }>(input: {
  basis: DevelopmentLiteralOrderBasis
  offset: number
  size: number
  admit: (refs: readonly string[]) => Promise<DevelopmentLiteralAdmission<T>>
}): Promise<DevelopmentLiteralPage<T>> {
  const { basis, size } = input
  if (basis.total !== basis.orderedRefs.length) throw new Error('DEVELOPMENT_LITERAL_TOTAL_MISMATCH')
  if (!Number.isSafeInteger(size) || size <= 0) throw new RangeError('DEVELOPMENT_LITERAL_PAGE_SIZE_INVALID')
  if (!Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset > basis.orderedRefs.length)
    throw new RangeError('DEVELOPMENT_LITERAL_PAGE_OFFSET_INVALID')
  let cursor = input.offset
  const records: T[] = []
  const rejected: string[] = []
  while (records.length < size && cursor < basis.orderedRefs.length) {
    const wanted = basis.orderedRefs.slice(cursor, cursor + (size - records.length))
    const wantedSet = new Set(wanted)
    const admitted = await input.admit(wanted)
    const byRef = new Map<string, T>()
    for (const record of admitted.records) {
      if (!wantedSet.has(record.ref)) throw new Error('DEVELOPMENT_LITERAL_PAGE_OUTSIDE_WINDOW')
      if (byRef.has(record.ref)) throw new Error('DEVELOPMENT_LITERAL_PAGE_DUPLICATE_REF')
      byRef.set(record.ref, record)
    }
    const rejectedSet = new Set(admitted.rejected)
    for (const ref of rejectedSet) {
      if (!wantedSet.has(ref)) throw new Error('DEVELOPMENT_LITERAL_PAGE_OUTSIDE_WINDOW')
      if (byRef.has(ref)) throw new Error('DEVELOPMENT_LITERAL_REJECTED_REF_ADMITTED')
    }
    for (const ref of wanted) {
      const record = byRef.get(ref)
      if (record) records.push(record)
      else if (rejectedSet.has(ref)) {
        if (!rejected.includes(ref)) rejected.push(ref)
      } else throw new Error('DEVELOPMENT_LITERAL_ADMISSION_INCOMPLETE')
    }
    cursor += wanted.length
  }
  return {
    records, total: basis.total, rejected,
    next: cursor < basis.orderedRefs.length ? { offset: cursor } : null,
    remaining: basis.orderedRefs.length - cursor,
  }
}

/** Claims shared by every page of one Development literal read. */
export function developmentLiteralPageClaims(input: {
  scope: ReadCursorScope
  /** Repeated unchanged on every page (question, category, source state, role, ...). */
  binding: readonly unknown[]
  shape?: string
}): ReadCursorBindingClaims {
  return {
    scope: input.scope, adapter: 'knowledge',
    shape: input.shape ?? 'knowledge.atomic_search',
    binding: readCursorBinding(input.binding),
  }
}

export function sealDevelopmentLiteralPageCursor(claims: ReadCursorBindingClaims, input: {
  revision: string
  offset: number
  now?: number
}) {
  if (!Number.isSafeInteger(input.offset) || input.offset < 0) throw new RangeError('DEVELOPMENT_LITERAL_CURSOR_OFFSET_INVALID')
  return sealReadCursor({ ...claims, revision: input.revision, position: { offset: input.offset },
    ...(input.now === undefined ? {} : { now: input.now }) })
}

export function openDevelopmentLiteralPageCursor(claims: ReadCursorBindingClaims, input: {
  token: string
  revision: string | null
  now?: number
  field?: string
  messages?: ReadCursorRefusalMessages
}): { offset: number } {
  const position = openReadCursor({
    ...claims, revision: input.revision, token: input.token, field: input.field ?? 'knowledge_cursor',
    ...(input.now === undefined ? {} : { now: input.now }), ...(input.messages ? { messages: input.messages } : {}),
  })
  const offset = (position as { offset?: unknown } | null)?.offset
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
    throw readCursorStaleError(input.field ?? 'knowledge_cursor', 'malformed', input.messages)
  return { offset }
}
