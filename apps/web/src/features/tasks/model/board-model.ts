/** The canonical workflow lanes, in owner-approved display order (B-53 10.33).
 * Backlog, done and cancelled start collapsed; every task remains reachable on the board.
 * Counts are published only when the loaded page covers the whole result.
 */

import { TASK_WORKFLOW_STATUS_KEYS, type TaskWorkflowStatusKey } from '@sara/contracts/src/task-keys'

import type { TaskCardView, TaskPageInfoView } from './read-model'

/** The workflow lanes the board draws, in the order it draws them. */
export const BOARD_COLUMN_KEYS = [
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'cancelled',
] as const

export type BoardColumnKey = (typeof BOARD_COLUMN_KEYS)[number]

/** The statuses that exist but are not lanes. Derived, so a seventh status cannot be forgotten. */
export const BOARD_EXCLUDED_STATUS_KEYS: readonly TaskWorkflowStatusKey[] =
  TASK_WORKFLOW_STATUS_KEYS.filter((status) => !isBoardColumnKey(status))

export function isBoardColumnKey(value: unknown): value is BoardColumnKey {
  return typeof value === 'string' && BOARD_COLUMN_KEYS.indexOf(value as BoardColumnKey) >= 0
}

export interface BoardColumnView {
  status: BoardColumnKey
  /** The loaded tasks in this lane, in the order the server returned them. */
  items: TaskCardView[]
  /**
   * The real number of tasks in this lane, or null when the loaded page is not the whole set.
   * A pane renders the number when it is a number and renders nothing when it is null. It never
   * substitutes `items.length`.
   */
  count: number | null
}

export interface BoardView {
  columns: BoardColumnView[]
  /**
   * How many loaded tasks the board is not showing because their status is not a lane. Zero is a
   * fact worth having: it is what lets the surface stay silent when there is nothing to disclose.
   */
  excludedCount: number
  /** True when the loaded page is the whole result, and therefore when the counts are counts. */
  countsAreComplete: boolean
}

/**
 * Groups one loaded page into the workflow lanes.
 *
 * Single pass, insertion order preserved per lane — the server's sort survives the grouping, which
 * is what makes "server sort order rendered verbatim" true on the board and not only in the table.
 */
export function toBoardView(
  items: readonly TaskCardView[],
  pageInfo: TaskPageInfoView | null
): BoardView {
  const buckets = new Map<BoardColumnKey, TaskCardView[]>(
    BOARD_COLUMN_KEYS.map((status) => [status, [] as TaskCardView[]])
  )
  let excludedCount = 0

  for (const item of items) {
    const bucket = isBoardColumnKey(item.status) ? buckets.get(item.status) : undefined
    if (!bucket) {
      excludedCount += 1
      continue
    }
    bucket.push(item)
  }

  const countsAreComplete = pageInfo ? pageInfo.total === items.length : false

  return {
    columns: BOARD_COLUMN_KEYS.map((status) => ({
      status,
      items: buckets.get(status) ?? [],
      count: countsAreComplete ? (buckets.get(status) ?? []).length : null,
    })),
    excludedCount,
    countsAreComplete,
  }
}

/**
 * Where a card lands when it is dropped, given the target lane's current contents.
 *
 * Clamped rather than trusted: a drop index from a pointer or a keyboard menu is a gesture, and a
 * gesture can name a position that no longer exists by the time it is applied.
 *
 * **The position is optimistic only.** Neither the read model nor the move command carries a rank,
 * so the server has no place to store "third in the lane" and the next read returns the server's
 * own order. The board may show the card where it was dropped until then; it may not claim that is
 * where it stays. Blocker against 1B: no rank field.
 */
export function clampBoardPosition(position: number | undefined, columnLength: number): number {
  if (typeof position !== 'number' || !Number.isFinite(position)) return columnLength
  if (position < 0) return 0
  const rounded = Math.floor(position)
  return rounded > columnLength ? columnLength : rounded
}
