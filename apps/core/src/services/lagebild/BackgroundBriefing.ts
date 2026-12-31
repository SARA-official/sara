import { type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { readBackgroundActions, backgroundCompletedSummary } from '../read-adapters/BackgroundWorkReadAdapter'
import { collapseTests, isTestMarker } from './semantics'
import type { LagebildPayload, LagebildScope } from './types'

/** Stored section builder: the same authenticated action reader, with no model or provider work. */
export async function buildBackgroundBriefing(
  db: Kysely<Database>, scope: LagebildScope, now: Date, timeZone: string
): Promise<LagebildPayload> {
  const items: Array<Record<string, unknown>> = []
  const sourceRefs = new Set<string>(), limitations = new Set<string>()
  let cursor: string | undefined, total = 0, withheld = 0
  // Exhaust the existing action cursor without an age lower bound so the count describes confirmed work, not attempted steps.
  do {
    const page = await readBackgroundActions(db, { ...scope, count: 100, completedWork: true,
      ...(cursor ? { cursor } : {}), dateRange: { to: now.toISOString() } })
    for (const ref of page.source_refs ?? []) sourceRefs.add(ref)
    for (const limitation of page.limitations) limitations.add(limitation)
    for (const action of page.records) {
      if (action.tool === 'planner_report') continue
      const summary = backgroundCompletedSummary(action)
      if (!summary) continue
      total++
      if (action.source_detail_state === 'withheld') withheld++
      items.push({ ref: action.ref, ...summary, created_at: action.at,
        background_outcome: action.outcome, tool: action.tool, origin: 'background',
        ...(action.object?.status?{object_status:action.object.status}:{}),
        source_refs: action.object ? [...new Set([action.object.ref,...(action.object.source_refs??[])])] : [], source_detail_state: action.source_detail_state,
        is_test: isTestMarker(action.object?.title) })
    }
    cursor = page.continuation.token ?? undefined
    if (page.has_more && !cursor) throw new Error('BACKGROUND_BRIEFING_CONTINUATION_MISSING')
    if (!page.has_more) break
  } while (cursor)
  const full=collapseTests(items,[...limitations]),visible=items.slice(0,8)
  const payload=collapseTests(visible,[...limitations])
  return { ...payload,inventory_scope:'no_age_limit_v1',inventory:{items:full.items,test_items:full.test_items,complete:true}, source_refs: [...new Set([...payload.source_refs, ...sourceRefs])], time_zone: timeZone,
    background: { total_count: total, withheld_count: withheld, returned_count: visible.length,
      remaining_count: Math.max(0, total - visible.length), from_at: null, through_at: now.toISOString(),
      href: '/settings/sara/proactive', continuation_token: null,
      reader: { domain: 'my_background_work', read_mode: 'actions', date_range: { to: now.toISOString() } } } }
}
