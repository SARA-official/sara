import { isRawSourceTitle } from '@sara/contracts'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const count = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null

export interface ChatWebReadObservation {
  history: 'recorded' | 'access_withheld'
  mode: 'search' | 'page_read' | 'unknown'
  status: string | null
  url: string | null
  title: string | null
  returned_count: number | null
  ranges: Array<{ start: number; end: number; total: number }>
}

/** Only the saved reader envelope, never model narration, requested anchors, or page prose. */
export function chatWebReadHistory(brokers: Array<{
  capability_id?: string | null; adapter_key?: string | null; requested_by?: string | null;
  status?: string | null; result_json?: unknown
}>, userId: string): { reads: ChatWebReadObservation[] } | undefined {
  const web = brokers.filter(row => row.capability_id === 'sara.web.research' || row.adapter_key === 'sara.public-web')
  if (!web.length) return undefined
  return { reads: web.flatMap(row => {
    const base: ChatWebReadObservation = { history: 'recorded', mode: 'unknown', status: row.status ?? null,
      url: null, title: null, returned_count: null, ranges: [] }
    if (row.requested_by !== userId) return [{ ...base, history: 'access_withheld' as const }]
    const envelope = object(row.result_json)
    const result = Object.keys(object(envelope.result)).length ? object(envelope.result) : envelope
    const mode = object(result.intent).mode
    const records = Array.isArray(result.records) ? result.records : []
    if (mode === 'search') return [{ ...base, mode: 'search' as const,
      returned_count: Array.isArray(result.records) ? records.length : count(object(result.coverage).returned_count) }]
    if (mode !== 'page_read') return [base]
    if (!records.length) return [{ ...base, mode: 'page_read' as const }]
    return records.map(value => {
      const record = object(value)
      const ranges = (Array.isArray(record.warnings) ? record.warnings : []).flatMap(warning => {
        // The canonical Web reader emits this measured range; source text cannot issue it.
        const match = typeof warning === 'string' ? /^text_range:(\d+)-(\d+)-of-(\d+)$/.exec(warning) : null
        if (!match) return []
        const [start, end, total] = match.slice(1).map(Number)
        return [start, end, total].every(Number.isSafeInteger) && start! >= 1 && end! >= start! && total! >= end!
          ? [{ start: start!, end: end!, total: total! }] : []
      })
      let url: string | null = null
      if (typeof record.url === 'string') {
        try { const parsed = new URL(record.url); if (['http:', 'https:'].includes(parsed.protocol)) {
          parsed.hash = ''; url = parsed.href
        } } catch { /* Missing actual source URL stays unknown. */ }
      }
      const title = typeof record.title === 'string' && record.title.trim() && !isRawSourceTitle(record.title)
        ? record.title : null
      return { ...base, mode: 'page_read' as const, url, title, ranges }
    })
  }) }
}
