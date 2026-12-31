import type { UiLocale } from '@sara/contracts/src/locale'

import type { TodayBriefItem, TodayBriefSource } from './contract/brief'
import { formatStamp } from './format'

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

export interface SourceRow {
  key: string
  kind: TodayBriefSource['kind']
  name: string
  meta: string
  href?: string
}

/**
 * The source rows of one entry for its detail: the entry's own `sources` plus those of the entries merged
 * into it (`source_entries[].sources`), once each. Separate admitted originals can share the same subject.
 * `meta` is the server's display text, else the stored sender text and recorded time. Identifiers remain
 * in the source target and are never shown as labels.
 */
export function sourceRows(item: TodayBriefItem, locale: UiLocale): SourceRow[] {
  const all = [...(item.sources ?? []), ...(item.source_entries ?? []).flatMap((entry) => entry.sources ?? [])]
  const mailLinks = new Map((item.source_entries ?? []).flatMap(entry =>
    entry.ref && entry.href?.startsWith('/emails?message=') ? [[entry.ref, entry.href] as const] : []
  ))
  const seen = new Set<string>()
  const rows: SourceRow[] = []
  for (const source of all) {
    const meta = source.meta || [source.meta_text, source.meta_at ? formatStamp(source.meta_at, locale) : ''].filter(Boolean).join(' · ')
    if (!source.name || UUID.test(source.name) || UUID.test(meta)) continue
    const href = source.ref && source.kind === 'email' ? mailLinks.get(source.ref) : undefined
    const key = `${source.kind}|${source.name}|${meta}|${href ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    rows.push({ key, kind: source.kind, name: source.name, meta, ...(href ? { href } : {}) })
  }
  return rows
}

/** Sum of the server's `source_resolution` over entries (and their merged entries) of one section. */
export function sourceResolutionTotals(items: TodayBriefItem[]): { unresolved: number; unsupported: number } {
  let unresolved = 0
  let unsupported = 0
  for (const item of items) {
    for (const entry of [item, ...(item.source_entries ?? [])]) {
      unresolved += entry.source_resolution?.unresolved_count ?? 0
      unsupported += entry.source_resolution?.unsupported_count ?? 0
    }
  }
  return { unresolved, unsupported }
}
