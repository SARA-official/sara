/**
 * How many whole history rows fit into a bounded list. The list never shows a row that would be
 * clipped at the bottom: an entry the reader cannot fully see is not an entry they can use.
 */
export function fitHistoryRows(
  rowHeights: readonly number[],
  availableHeight: number,
  gap: number,
  paddingBlockEnd = 0
): number {
  const budget = Math.max(0, availableHeight - paddingBlockEnd)
  let used = 0
  let count = 0
  for (const height of rowHeights) {
    const next = used + (count > 0 ? gap : 0) + height
    if (next > budget) break
    used = next
    count += 1
  }
  return count
}
