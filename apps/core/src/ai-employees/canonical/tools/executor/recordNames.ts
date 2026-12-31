// The names by which SARA may name a record she has read, created or changed in this turn.
type Row = Record<string, unknown>

/** What a read or a receipt prints as the name of its record. */
export function recordNames(row: Row | null | undefined): string[] {
  if (!row) return []
  const person = typeof row.first_name === 'string'
    ? [row.first_name, row.last_name].filter(part => typeof part === 'string' && part).join(' ') : undefined
  return [...new Set([row.name, row.title, row.display_name, person]
    .filter((value): value is string => typeof value === 'string' && !!value.trim()))]
}

/** Many receipts carry only the identity of the record. It is then called what this change wrote, else what it was
 * called before. Without this a record lost its name with every change of another field. */
export function namesAfterWrite(receipt: Row | undefined, written: Row | null | undefined, before: readonly string[]): string[] {
  for (const names of [recordNames(receipt), recordNames(written)]) if (names.length) return names
  return [...before]
}
