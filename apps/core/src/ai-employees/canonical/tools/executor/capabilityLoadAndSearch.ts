// tool_names loads, query searches. Asked for together, both are answered in one result: the contracts stand where a
// load alone puts them, so everything that reads a load works on, and the matches stand beside them.
type Row = Record<string, unknown>
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}

export async function loadAndSearch<T extends { query?: string; tool_names?: string[]; include_schemas?: boolean; page?: 'next' }>(
  payload: T, load: (part: T) => Promise<string>, search: (part: T) => Promise<string>): Promise<string> {
  const [named, found] = askedParts(payload as Row) as unknown as [T, T]
  const [loaded, matches] = (await Promise.all([load(named), search(found)])).map(result => row(JSON.parse(result)))
  // The contract just loaded is not described a second time.
  const names = new Set([...payload.tool_names ?? [], ...loaded!.operation === 'data.change' || loaded!.beside_operation === 'data.change' ? ['data.change'] : []])
  const isLoaded = (entry: unknown) => { const call = row(row(entry).invocation); return names.has(String(call.operation ?? call.tool)) }
  if (!loaded!.error_code && Array.isArray(matches!.entries)) matches!.entries = matches!.entries.map(entry =>
    isLoaded(entry) ? { ...row(entry), state: 'callable', description: 'Loaded above.' } : entry)
  return JSON.stringify({ ...loaded, beside_search: matches })
}

/** What one request asks for: a load, a search, or both as if each had been asked alone. */
export function askedParts(payload: Row): Row[] {
  const { query, ...load } = payload
  return query !== undefined && Array.isArray(payload.tool_names) && payload.tool_names.length
    ? [{ ...load, include_schemas: true }, { query, ...(payload.include_unavailable === true ? { include_unavailable: true } : {}), ...(payload.page ? { page: payload.page } : {}) }] : [payload]
}

export const searchPart = (output: Row): Row => 'beside_search' in output ? row(output.beside_search) : output
