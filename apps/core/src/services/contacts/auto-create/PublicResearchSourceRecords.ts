export interface PublicResearchSourceRecord { url: string; text: string }
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {}

/** Only known public-reader result envelopes, never arbitrary prose or model-declared identities. */
export function publicResearchSourceRecords(value: unknown): PublicResearchSourceRecord[] {
  const queue: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }]
  const records: PublicResearchSourceRecord[] = []
  for (let i = 0; i < queue.length && i < 32; i++) {
    let { value: current, depth } = queue[i]!
    if (typeof current === 'string') { try { current = JSON.parse(current) } catch { continue } }
    const row = object(current)
    for (const key of ['records', 'results']) if (Array.isArray(row[key])) {
      for (const raw of row[key] as unknown[]) {
        const record = object(raw)
        if (typeof record.url !== 'string' || (record.entity !== undefined && record.entity !== 'web')) continue
        let url: URL
        try { url = new URL(record.url) } catch { continue }
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue
        const text = [record.text, record.snippet, record.content].find(item => typeof item === 'string' && item.length)
        if (typeof text === 'string') records.push({ url: record.url, text })
      }
    }
    if (depth < 5) for (const key of ['tool_result', 'result', 'data', 'payload'])
      if (row[key] !== undefined) queue.push({ value: row[key], depth: depth + 1 })
  }
  return records
}
