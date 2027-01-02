// Shapes that can only mean one thing are taken as that, before the fields are checked.
export type Row = Record<string, unknown>
export const isRow = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value)

/** A text where a list belongs is split at commas, semicolons and line breaks, but not inside brackets. */
export function textList(value: unknown): unknown {
  if (typeof value !== 'string') return value
  return value.split(/[;\n]|,(?![^()]*\))/u).map(part => part.trim()).filter(Boolean)
}

/** One entry where a list belongs is a list of one. A plain text is the value of the field `of`. */
export function entryList(value: unknown, of?: string, aliases: Record<string, string> = {}): unknown {
  if (value === null || value === undefined) return value
  const entries = Array.isArray(value) ? value : [value]
  return entries.map(entry => {
    if (of && typeof entry === 'string') return { [of]: entry }
    return isRow(entry) ? renamed(entry, aliases) : entry
  })
}

/** Another name for a field is taken only while the field itself is not given. */
export function renamed(row: Row, aliases: Record<string, string>): Row {
  const result: Row = { ...row }
  for (const [from, to] of Object.entries(aliases)) if (Object.hasOwn(result, from) && !Object.hasOwn(result, to)) {
    result[to] = result[from]
    delete result[from]
  }
  return result
}

/** An address from its parts, line by line, as the channel writer composes it. */
export function addressText(parts: Row): string {
  const text = (name: string) => typeof parts[name] === 'string' ? (parts[name] as string).trim() : ''
  return [text('line_1'), text('line_2'), [text('postal_code'), text('locality')].filter(Boolean).join(' '), text('region'), text('country_code')].filter(Boolean).join('\n')
}

/** field_provenance and evidence stand beside fields. Written inside them they mean the same. */
export function besideFields(args: Row): Row {
  if (!isRow(args.fields)) return args
  const fields = { ...args.fields }, result: Row = { ...args, fields }
  for (const key of ['field_provenance', 'evidence']) if (Object.hasOwn(fields, key) && !Object.hasOwn(args, key)) {
    result[key] = fields[key]
    delete fields[key]
  }
  return result
}
