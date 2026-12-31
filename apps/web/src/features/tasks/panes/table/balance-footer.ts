/**
 * The balance line under the table — and the one decision in this pane that is entirely about
 * truthfulness rather than composition.
 *
 * The canon prints three segments: `N tasks · N need you · N with an agent`
 * (`SARA Tasks Calm.dc.html`, `listBalance`). In the canon's mock all three are counted over an
 * array that holds every task there is. Here they are not the same kind of number, so they are not
 * treated the same way:
 *
 * - **`N tasks` is published.** It is `page_info.total`, the real total across every page, and it
 *   is rendered always. It is never `items.length` (UI-007).
 *
 * - **`N need you` is not derivable at all, and is never rendered.** "Needs you" means assigned to
 *   the reader, and this route has no viewer identity: the session carries an auth id, the read
 *   model filters on a `user_profile_id`, and the mapping lives behind `GET /api/user/profile`,
 *   which the table does not read. The "Needs me" lens is reported unsupported for exactly this
 *   reason, and a footer that printed the number the lens cannot filter by would contradict the
 *   toolbar standing above it. Blocker against 1B: no per-lens total is published.
 *
 * - **`N with an agent` is derivable — but only sometimes, and only then is it printed.** It counts
 *   tasks whose assignee is an AI employee, which is a published machine field (`assignee.kind`),
 *   not an inference. Over a loaded page it is a sample: on page 1 of 9 it would answer "how many
 *   of these fifty" while sitting beside a total that answers "of four hundred". So it is rendered
 *   only when the loaded page provably **is** the whole result — one page, and as many rows as the
 *   total. Then counting the rows and counting the result are the same act, and the number is the
 *   real one.
 *
 * The rule that produced all three: a number is shown when the data in hand answers the question
 * the label asks. Otherwise the segment is absent — not zero, not "—", not a plausible sample.
 */

import type { TaskCardView, TaskPageInfoView } from '../../model/read-model'

export interface TaskBalanceView {
  /** `page_info.total`. The real total, always available, always rendered. */
  total: number
  /**
   * Tasks assigned to an AI employee, or null when the loaded page is not the whole result.
   * Null means "not answerable from here", and renders as no segment rather than as a zero.
   */
  withAgent: number | null
  /**
   * Always null, and typed so it cannot become anything else without this comment being read: no
   * viewer identity exists on this route, so "needs you" has no truthful value. See the header.
   */
  needsYou: null
}

/**
 * True when the rows in hand are the entire result set.
 *
 * Both halves are required. `total_pages <= 1` alone would trust a page count without checking it
 * against the rows actually delivered; `items.length === total` alone would be satisfied by a page
 * that coincidentally holds as many rows as the total claims.
 */
export function isWholeResultLoaded(
  items: readonly TaskCardView[],
  pageInfo: TaskPageInfoView
): boolean {
  return pageInfo.totalPages <= 1 && items.length === pageInfo.total
}

/** How many of the loaded rows are an AI employee's. Reads `assignee.kind`; infers nothing. */
export function countTasksWithAgent(items: readonly TaskCardView[]): number {
  return items.filter((item) => item.assignee.present && item.assignee.kind === 'agent').length
}

/** The balance line's numbers, each one either real or absent. */
export function taskBalanceView(
  items: readonly TaskCardView[],
  pageInfo: TaskPageInfoView
): TaskBalanceView {
  return {
    total: pageInfo.total,
    withAgent: isWholeResultLoaded(items, pageInfo) ? countTasksWithAgent(items) : null,
    needsYou: null,
  }
}
