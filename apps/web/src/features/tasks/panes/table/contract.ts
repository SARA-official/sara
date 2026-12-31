/**
 * The table view's prop contract.
 *
 * **Where the canon and the primitive disagree, the primitive wins.** The Tasks Calm example draws
 * the list with no header row; 3C's `Table` requires a caption and sortable headers. A table
 * without headers has no sort affordance and no column names for a screen reader, so this view uses
 * the design-system `Table` with a visually-hidden caption and real headers. That is a recorded
 * deviation from the canon, not an oversight.
 *
 * Sorting and paging are server work. `onSortChange` writes a machine key into the URL and the
 * read model re-queries; nothing re-orders a loaded page, because sorting a page of a paginated set
 * produces a result that is wrong and looks right (6B.2).
 */

import type { TaskSortDirection, TaskSortKey } from '@sara/contracts'

import type { TaskCardView, TaskPageInfoView } from '../../model/read-model'

/** The columns the table offers, and the sort key each one writes. Machine keys only. */
export const TASK_TABLE_SORTABLE_KEYS: readonly TaskSortKey[] = [
  'title',
  'status',
  'priority',
  'due_date',
  'updated_at',
]

export interface TasksTableProps {
  /** Board-wide Test mode: items flagged `isTest` stay in the list. Off when absent. */
  showTestData?: boolean
  items: readonly TaskCardView[]
  /** Rendered verbatim in the server's order. This pane never sorts. */
  sort: TaskSortKey
  direction: TaskSortDirection
  onSortChange: (sort: TaskSortKey) => void
  /**
   * Reverses the current sort (W2-B extension, optional).
   *
   * `onSortChange` alone cannot express the second click on an already-sorted header, and a header
   * that reports `aria-sort="ascending"` while offering no way to descend is an affordance that
   * lies about itself. Optional: without it the header still re-sorts by its own key and the
   * direction stays where the query put it.
   */
  onDirectionChange?: (direction: TaskSortDirection) => void

  activeTaskId: string | null
  onOpenTask: (taskId: string) => void

  selectedIds: readonly string[]
  onToggleSelected: (taskId: string) => void
  /** Selects or clears the loaded page. Never "all" — selection does not span pages (6B.3). */
  onToggleLoadedPage: () => void
  wholePageSelected: boolean
  pageSelectionPartial: boolean

  /** `page_info`, unmodified. The total is the real total, not `items.length` (UI-007). */
  pageInfo: TaskPageInfoView
  onPageChange: (page: number) => void

  /** True while the shown rows still answer the previous query. Suppresses totals until settled. */
  stale?: boolean
}
