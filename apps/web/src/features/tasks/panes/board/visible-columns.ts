import type { TaskBoardColumnView } from './contract'

function populationOf(count: number | string | null): number | null {
  if (typeof count === 'number') return count
  if (typeof count === 'string' && /^\d+$/.test(count)) return Number(count)
  return null
}

/**
 * The lanes exactly as the board body shows them for the current Test mode, with ONE count per lane:
 * the number of cards in the lane when the whole population is loaded (or when the server number
 * is below what is visibly there, which is stale), else the server number when nothing is hidden,
 * else no number. The header, picker and board settings all derive their number from this.
 */
export function visibleColumns<Status extends string>(
  columns: readonly TaskBoardColumnView<Status>[],
  showTestData: boolean
): TaskBoardColumnView<Status>[] {
  return columns.map((column) => {
    const items = showTestData ? column.items : column.items.filter((item) => !item.isTest)
    const hidden = column.items.length - items.length
    const population = populationOf(column.count)
    if (hidden === 0) {
      return population !== null && items.length > population ? { ...column, count: items.length } : column
    }
    return {
      ...column,
      items,
      count: population !== null && column.items.length >= population ? items.length : null,
    }
  })
}

/** The board's total for the current Test mode, or null when any lane has no known number. */
export function visibleBoardTotal<Status extends string>(
  columns: readonly TaskBoardColumnView<Status>[],
  showTestData: boolean
): number | null {
  let total = 0
  for (const column of visibleColumns(columns, showTestData)) {
    const count = populationOf(column.count)
    if (count === null) return null
    total += count
  }
  return total
}
