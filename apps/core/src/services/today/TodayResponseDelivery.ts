import type { TodayDeferredPart, TodayResponse, TodayBriefSectionKey } from '@sara/contracts'
import type { LagebildScope } from '../lagebild/types'
import { OperationError } from '../../utils/errors'

const paths: Record<TodayDeferredPart, string> = {
  absence: 'page.absence', recent: 'page.atHand.recent', items: 'page.items',
  prepared: 'page.prepared', test_items: 'test_items', learned: 'page.learned',
  work: 'page.work', background_history: 'page.background_history', done: 'page.done',
}
const valueAt = (response: TodayResponse, part: TodayDeferredPart): unknown =>
  paths[part].split('.').reduce<any>((value, key) => value?.[key], response)
const FIRST_ITEMS = 5
const FIRST_RECENT = 6
const PAGE_SIZE = 20

/** The unshown stored fields remain reachable through the existing full read. */
export function initialTodayResponse(_scope: LagebildScope, full: TodayResponse): TodayResponse {
  const counts: Record<string, number> = {}
  const items = full.page.items.filter(item => {
    counts[item.section] = (counts[item.section] ?? 0) + 1
    return counts[item.section] <= FIRST_ITEMS
  })
  const work = full.page.work.filter(row => row.status === 'running' || row.is_since_last_visit === true)
  const omitted = [
    ...(['absence', 'done', 'background_history'] as const).filter(key => full.page[key] !== undefined).map(key => `page.${key}`),
    ...((full.page.prepared?.length ?? 0) > FIRST_ITEMS ? ['page.prepared'] : []),
    ...(items.length < full.page.items.length ? ['page.items'] : []),
    ...(full.page.atHand.recent.length > FIRST_RECENT ? ['page.atHand.recent'] : []),
    ...(full.page.learned.length > FIRST_ITEMS ? ['page.learned'] : []),
    ...(full.page.work.length > Math.min(work.length, FIRST_ITEMS) ? ['page.work'] : []),
  ]
  const { absence, done, background_history, prepared, ...page } = full.page
  // Old tabs understand these descriptors and can complete their existing read. New clients
  // use pagination and never fetch them automatically. The marker is a protocol constant,
  // not a content fingerprint; the compatibility endpoint does not reject changed editions.
  const snapshot = '0000000000000000'
  const parts: NonNullable<TodayResponse['deferred']>['parts'] = {}
  for (const part of ['absence', 'done', 'background_history', 'prepared', 'items', 'recent', 'work', 'learned'] as const) {
    const value = valueAt(full, part)
    const initialCount = part === 'items' ? items.length : part === 'recent' ? Math.min(FIRST_RECENT, full.page.atHand.recent.length) : part === 'prepared' ? Math.min(FIRST_ITEMS, prepared?.length ?? 0) : part === 'work' || part === 'learned' ? FIRST_ITEMS : 0
    if (value === undefined || Array.isArray(value) && value.length <= initialCount) continue
    parts[part] = { path: paths[part], href: `/api/today/parts?part=${part}&snapshot=${snapshot}${full.test_items !== undefined ? '&include_tests=true' : ''}`,
      item_count: Array.isArray(value) ? value.length : null, initial_count: initialCount }
  }
  return { ...full, ...(Object.keys(parts).length ? { deferred: { snapshot, parts } } : {}), page: { ...page, items, work: work.slice(0, FIRST_ITEMS), learned: page.learned.slice(0, FIRST_ITEMS), atHand: { ...page.atHand, recent: page.atHand.recent.slice(0, FIRST_RECENT) },
      ...(prepared?.length ? { prepared: prepared.slice(0, FIRST_ITEMS) } : {}) },
    pagination: { edition: full.as_of, totals: { ...counts, recent: full.page.atHand.recent.length, work: work.length, work_running: work.filter(row => row.status === 'running').length, work_since_last_visit: work.filter(row => row.status !== 'running').length, learned: full.page.learned.length },
      omitted, item_ids: full.page.items.map(item => item.id), full_href: `/api/today?view=full${full.test_items !== undefined ? '&include_tests=true' : ''}` } }
}

/** A changed edition returns a fresh first page alongside the requested continuation. */
export function todayPage(scope: LagebildScope, full: TodayResponse, part: 'items' | 'recent' | 'work' | 'learned', section: TodayBriefSectionKey | undefined, offset: number, edition: string | null, after: string | undefined) {
  const source = part === 'items' ? full.page.items.filter(item => item.section === section) : part === 'recent' ? full.page.atHand.recent : part === 'work' ? full.page.work.filter(row => row.status === 'running' || row.is_since_last_visit === true) : full.page.learned
  const edition_changed = edition !== full.as_of || (offset > 0 && source[offset - 1]?.id !== after)
  const first = part === 'items' ? FIRST_ITEMS : FIRST_RECENT
  const start = edition_changed ? Math.min(first, source.length) : offset
  return { part, section, offset: start, total: source.length, value: source.slice(start, start + PAGE_SIZE),
    edition_changed, edition: full.as_of, ...(edition_changed ? { initial: initialTodayResponse(scope, full) } : {}) }
}

/** Compatibility for open old tabs: a changed edition never returns a conflict. */
export function deferredTodayPart(_scope: LagebildScope, full: TodayResponse, part: TodayDeferredPart, snapshot: string) {
  const value = valueAt(full, part)
  if (value === undefined) throw new OperationError('This saved Today part is not available.', 'TODAY_PART_UNAVAILABLE', 404)
  return { part, path: paths[part], snapshot, value, as_of: full.as_of, state: full.state, source_reads: 0 as const, edition_changed: true }
}
