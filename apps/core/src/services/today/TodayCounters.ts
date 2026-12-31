import type {TodayBriefPage} from '@sara/contracts'

/** Counts of this saved page's actual inventory, never aliases for differently scoped bell badges. */
export function todayPageCounts(page: TodayBriefPage) {
  return {
    call:page.items.filter(item=>item.section==='call').length,
    fix:page.items.filter(item=>item.section==='fix').length,
    prep:page.items.filter(item=>item.section==='prep').length,
    know:page.items.filter(item=>item.section==='know').length,
    done:page.items.filter(item=>item.section==='done').length,
    work:page.work.length,
    tasks_open:page.atHand.tasks.total,
  }
}

/** N9: a missing/invalid visit or event time cannot prove work happened after the visit. */
export function todayWorkSinceVisit(updatedAt: unknown, lastVisitAt: unknown): boolean {
  const instant = (value: unknown) => value instanceof Date ? value.getTime()
    : typeof value === 'string' && value.trim() ? Date.parse(value) : NaN
  const visit = instant(lastVisitAt), event = instant(updatedAt)
  return Number.isFinite(visit) && Number.isFinite(event) && event > visit
}
