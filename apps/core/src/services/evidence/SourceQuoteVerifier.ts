export type SourceQuoteVerification =
  | { status: 'found'; start: number; end: number }
  | { status: 'no_quote' | 'source_unavailable' | 'not_found' }

/** L1 only: character occurrence, never semantic support or permission to read/write.
 * Keep the legacy predicates' exact characters and UTF-16 offsets. Source authorization,
 * focus windows, owner intent and reserved server-envelope checks remain with their callers.
 * No normalization can silently broaden what an authority wrapper admits.
 */
export function verify(source: string | null | undefined, quote: string | null | undefined,
  span?: { start?: number; end?: number }): SourceQuoteVerification {
  if (!quote) return { status: 'no_quote' }
  if (typeof source !== 'string') return { status: 'source_unavailable' }
  const start = span?.start ?? source.indexOf(quote)
  const end = span?.end ?? start + quote.length
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end !== start + quote.length ||
      source.slice(start, end) !== quote) return { status: 'not_found' }
  return { status: 'found', start, end }
}
