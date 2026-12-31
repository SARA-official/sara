/**
 * Which picture goes into which row. Pure: the shapes in, the rows out.
 *
 * Every picture keeps its own shape and a row fills the width, so a row's height follows from the shapes in it. The
 * grouping is chosen once, for the width of a phone's text column, and is the same at every width: nothing is
 * measured, so nothing regroups after the first paint.
 */
export const IMAGE_ROW_LIMIT = 6
export const IMAGE_ROW_GAP = 6
export const IMAGE_ROW_MAX_HEIGHT = 260
export const IMAGE_SINGLE_MAX_HEIGHT = 400

const REFERENCE_WIDTH = 338
const MAX_PER_ROW = 4
/** Two rows together should stay below this at the reference width when another grouping allows it. */
const COMFORTABLE_HEIGHT = 330

export interface ImageRow {
  /** Index of the row's first picture. */
  start: number
  count: number
  /** The sum of its pictures' shapes: a picture's share of the row is its own shape over this. */
  ratio: number
  /** The width at which the row reaches its height cap; wider columns do not enlarge it further. */
  maxWidth: number
}

const sum = (ratios: readonly number[]) => ratios.reduce((total, ratio) => total + ratio, 0)
const gaps = (count: number) => IMAGE_ROW_GAP * (count - 1)
const heightOf = (ratios: readonly number[]) =>
  Math.min(IMAGE_ROW_MAX_HEIGHT, (REFERENCE_WIDTH - gaps(ratios.length)) / sum(ratios))

/** Lower is better: full rows first, then a moderate height, then the largest smallest picture. */
function cost(rows: readonly (readonly number[])[]): number {
  const heights = rows.map(heightOf)
  const capped = heights.filter((height) => height === IMAGE_ROW_MAX_HEIGHT).length
  const smallest = Math.min(...rows.flatMap((row, i) => row.map((ratio) => heights[i]! ** 2 * ratio)))
  return capped * 1e6 + (sum(heights) > COMFORTABLE_HEIGHT ? 1e5 : 0) - smallest
}

/** The rows of the visible pictures (at most six, in at most two rows) and how many pictures stay behind "+N". */
export function layoutImageRows(allRatios: readonly number[]): { rows: ImageRow[]; hidden: number } {
  const ratios = allRatios.slice(0, IMAGE_ROW_LIMIT)
  const count = ratios.length
  if (count === 0) return { rows: [], hidden: 0 }
  const groupings = [1, 2, 3, 4]
    .filter((first) => first <= count && count - first <= MAX_PER_ROW)
    .map((first) => [ratios.slice(0, first), ratios.slice(first)].filter((row) => row.length > 0))
  const best = groupings.reduce((a, b) => (cost(b) < cost(a) ? b : a))
  let start = 0
  const rows = best.map((row) => {
    const placed = {
      start,
      count: row.length,
      ratio: sum(row),
      maxWidth: IMAGE_ROW_MAX_HEIGHT * sum(row) + gaps(row.length),
    }
    start += row.length
    return placed
  })
  // The sixth place carries the number: it hides its own picture and every one after it.
  return { rows, hidden: allRatios.length > IMAGE_ROW_LIMIT ? allRatios.length - IMAGE_ROW_LIMIT + 1 : 0 }
}
