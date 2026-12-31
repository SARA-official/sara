/** Preserve the calendar day of a PostgreSQL DATE, independent of the UTC offset. */
export function readBoardDateOnly(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10)
  if (Number.isNaN(value.valueOf())) throw new RangeError('Invalid Board DATE value')
  // node-postgres parses DATE as local midnight. UTC ISO conversion can shift the day.
  const year = String(value.getFullYear()).padStart(4, '0')
  const month = String(value.getMonth() + 1).padStart(2, '0')
  const day = String(value.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}
