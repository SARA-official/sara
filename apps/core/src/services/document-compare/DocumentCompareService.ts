import { createHash } from 'node:crypto'
import { openReadCursor, readCursorBinding, sealReadCursor } from '../read-adapters/ReadAdapter'
import { compareTexts, type ClauseComparison, type ClauseQuote, type ComparisonSource, type DocumentVersionPin, type PageRange } from './textComparison'

/** Exact arithmetic on unique quantities with identical literal unit tokens, never unit conversion. */
function numericDeltas(pair: ClauseComparison) {
  const quantities = (clause: ClauseQuote) => {
    const text = clause.label && clause.quote.startsWith(clause.label) ? clause.quote.slice(clause.label.length) : clause.quote
    const found = new Map<string, Array<{ raw: string; value: bigint | null; scale: number }>>()
    const pattern = /(?<![\p{L}\p{N}_.,+−-])([+−-]?\d+(?:[.,]\d+)?)\s*([\p{L}\p{M}]+(?:[/·][\p{L}\p{M}]+)*|[\p{Sc}%‰])(?![\p{L}\p{M}\p{N}_])/gu
    for (const match of text.matchAll(pattern)) {
      const raw = match[1], unit = match[2], normalized = raw.replace('−', '-'), fraction = normalized.split(/[.,]/u)[1] ?? ''
      // A three-digit suffix can be either grouping or a decimal; source text does not establish which.
      const value = fraction.length === 3 ? null : BigInt(normalized.replace(/[.,]/gu, ''))
      found.set(unit, [...(found.get(unit) ?? []), { raw, value, scale: fraction.length }])
    }
    return found
  }
  const deltas: Array<{ left_value: string; right_value: string; delta: string; unit: string }> = []
  if (!pair.left || !pair.right) return deltas
  const left = quantities(pair.left), right = quantities(pair.right)
  for (const [unit, a] of left) {
    const b = right.get(unit)
    // Repeated quantities have no mechanical one-to-one correspondence inside a clause.
    if (a.length !== 1 || b?.length !== 1 || a[0].value === null || b[0].value === null) continue
    const scale = Math.max(a[0].scale, b[0].scale)
    const difference = b[0].value * 10n ** BigInt(scale - b[0].scale) - a[0].value * 10n ** BigInt(scale - a[0].scale)
    if (difference === 0n) continue
    let digits = (difference < 0n ? -difference : difference).toString().padStart(scale + 1, '0')
    if (scale) digits = `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/0+$/u, '').replace(/\.$/u, '')
    deltas.push({ left_value: a[0].raw, right_value: b[0].raw, delta: `${difference < 0n ? '-' : '+'}${digits}`, unit })
  }
  return deltas
}

/** The existing authorized asset-text reader supplies each exact, version/hash-bound range. */
export interface DocumentTextPage {
  text: string
  content_hash: string
  extraction_version: string
  coverage_status: string
  full_text_char_count: number
  range_start: number
  range_end: number
  has_more: boolean
  next_cursor: string | null
  page_ranges: PageRange[]
  total_pages: number | null
  covered_pages: number[] | null
}

export type DocumentTextReader = (pin: DocumentVersionPin, cursor: string | undefined, signal: AbortSignal) => Promise<DocumentTextPage>

export interface DocumentCompareInput {
  tenantId: string
  userId: string
  left: DocumentVersionPin | DocumentVersionPin[]
  right: DocumentVersionPin | DocumentVersionPin[]
  cursor?: string
  maxChars?: number
  signal: AbortSignal
}

function sourceSummary(source: ComparisonSource) {
  const metadata = (value: ComparisonSource) => ({ asset_id: value.asset_id, asset_version_id: value.asset_version_id,
    asset_pins: value.asset_pins,
    content_hash: value.content_hash, extraction_version: value.extraction_version,
    coverage_status: value.coverage_status, total_pages: value.total_pages,
    pages_read: value.pages_read, missing_pages: value.missing_pages,
    page_ranges_available: value.page_ranges.some(range => range.page_number !== null),
    complete: value.complete })
  return { ...metadata(source), ...(source.parts ? { parts: source.parts.map(part => ({
    ...metadata(part.source), char_start: part.char_start, char_end: part.char_end, page_offset: part.page_offset,
  })) } : {}) }
}

export class DocumentCompareService {
  constructor(private readonly read: DocumentTextReader) {}

  private async readFull(pin: DocumentVersionPin, signal: AbortSignal): Promise<ComparisonSource> {
    let cursor: string | undefined, start = 0, first: DocumentTextPage | undefined
    const parts: string[] = [], ranges = new Map<string, PageRange>(), pages = new Set<number>()
    const seen = new Set<string>()
    let extractionComplete = true, totalPages: number | null = null
    do {
      signal.throwIfAborted()
      const page = await this.read(pin, cursor, signal)
      signal.throwIfAborted()
      if (!first) first = page
      if (page.content_hash !== first.content_hash || page.extraction_version !== first.extraction_version ||
        page.full_text_char_count !== first.full_text_char_count || page.coverage_status !== first.coverage_status) {
        throw new Error('DOCUMENT_COMPARE_SOURCE_CHANGED')
      }
      if (!Number.isSafeInteger(page.range_start) || !Number.isSafeInteger(page.range_end) ||
        page.range_start !== start || page.range_end < start ||
        Array.from(page.text).length !== page.range_end - start || page.range_end > page.full_text_char_count) {
        throw new Error('DOCUMENT_COMPARE_TEXT_RANGE_INCOMPLETE')
      }
      parts.push(page.text); start = page.range_end
      for (const range of page.page_ranges) {
        ranges.set(JSON.stringify(range), range)
        if (range.page_number !== null) pages.add(range.page_number)
      }
      for (const number of page.covered_pages ?? []) pages.add(number)
      if (page.total_pages !== null) totalPages = page.total_pages
      extractionComplete &&= ['complete', 'complete_for_request'].includes(page.coverage_status)
      if (page.has_more) {
        if (!page.next_cursor || seen.has(page.next_cursor) || page.range_end === page.range_start) {
          throw new Error('DOCUMENT_COMPARE_CONTINUATION_STALLED')
        }
        seen.add(page.next_cursor); cursor = page.next_cursor
      } else {
        if (start !== page.full_text_char_count) throw new Error('DOCUMENT_COMPARE_TEXT_RANGE_INCOMPLETE')
        cursor = undefined
      }
    } while (cursor)
    // A complete extraction's declared page count includes blank pages without text segments.
    if (extractionComplete && totalPages !== null) for (let n = 1; n <= totalPages; n++) pages.add(n)
    const missing = totalPages === null ? null
      : Array.from({ length: totalPages }, (_, i) => i + 1).filter(page => !pages.has(page))
    // Unknown page mapping must retain the known asset identity, including within a grouped version.
    const mapped: PageRange[] = []
    let covered = 0
    for (const range of [...ranges.values()].sort((a, b) => a.char_start - b.char_start || a.char_end - b.char_end)) {
      if (range.char_start > covered) mapped.push({ page_number: null, char_start: covered, char_end: range.char_start })
      mapped.push(range); covered = Math.max(covered, range.char_end)
    }
    if (covered < start) mapped.push({ page_number: null, char_start: covered, char_end: start })
    return { ...pin, asset_pins: [pin], text: parts.join(''), content_hash: first!.content_hash,
      extraction_version: first!.extraction_version, coverage_status: first!.coverage_status,
      total_pages: totalPages, pages_read: [...pages].sort((a, b) => a - b), missing_pages: missing,
      page_ranges: mapped.map(range => ({ ...range, ...pin,
        source_page_number: range.page_number, source_char_start: range.char_start, source_char_end: range.char_end,
      })), complete: extractionComplete && (missing === null || missing.length === 0) }
  }

  private async readVersion(pins: DocumentVersionPin[], signal: AbortSignal): Promise<ComparisonSource> {
    if (!pins.length) throw new Error('DOCUMENT_COMPARE_EMPTY_VERSION')
    const sources: ComparisonSource[] = []
    for (const pin of pins) sources.push(await this.readFull(pin, signal))
    if (sources.length === 1) return sources[0]
    const parts: NonNullable<ComparisonSource['parts']> = [], ranges: PageRange[] = [], pages: number[] = [], missing: number[] = []
    const text: string[] = []
    let offset = 0, pageOffset: number | null = 0
    for (const source of sources) {
      if (text.length) { text.push('\f'); offset++ }
      const end = offset + Array.from(source.text).length
      parts.push({ source, char_start: offset, char_end: end, page_offset: pageOffset })
      for (const range of source.page_ranges) ranges.push({ ...range,
        char_start: range.char_start + offset, char_end: range.char_end + offset,
        page_number: pageOffset === null || range.page_number === null ? null : pageOffset + range.page_number,
      })
      if (pageOffset !== null) {
        pages.push(...source.pages_read.map(page => page + pageOffset!))
        missing.push(...(source.missing_pages ?? []).map(page => page + pageOffset!))
      }
      text.push(source.text); offset = end
      pageOffset = pageOffset === null || source.total_pages === null ? null : pageOffset + source.total_pages
    }
    const complete = sources.every(source => source.complete)
    return { asset_pins: pins, parts, text: text.join(''),
      content_hash: createHash('sha256').update(JSON.stringify(sources.map(source => [source.asset_pins, source.content_hash]))).digest('hex'),
      extraction_version: createHash('sha256').update(JSON.stringify(sources.map(source => source.extraction_version))).digest('hex'),
      coverage_status: complete ? 'complete' : 'partial', total_pages: pageOffset,
      pages_read: pages, missing_pages: pageOffset === null ? null : missing, page_ranges: ranges, complete }
  }

  /** Exhaustive Chat reads deliver both authorized versions once, without serializing the
   * same text again as clause quotes, location quotes and word-diff fragments. The model
   * owns the comparison; exact text and all stored page/part mappings remain available. */
  async readCompleteSources(input: DocumentCompareInput) {
    if (input.cursor !== undefined || input.maxChars !== undefined) {
      throw new Error('DOCUMENT_COMPARE_INVALID_CONTINUATION')
    }
    const leftPins = Array.isArray(input.left) ? input.left : [input.left]
    const rightPins = Array.isArray(input.right) ? input.right : [input.right]
    // Keep the permission-bearing reader and its hash/version/range/cancellation checks.
    // No retained result or alternate content access path is introduced.
    const left = await this.readVersion(leftPins, input.signal)
    const right = await this.readVersion(rightPins, input.signal)
    input.signal.throwIfAborted()
    const sources = { left, right }
    const sourceComplete = left.complete && right.complete
    const unmapped = [left, right].some(source => source.page_ranges.some(range =>
      range.page_number === null && Array.from(source.text).slice(range.char_start, range.char_end).join('').trim().length > 0))
    const limitations: string[] = []
    for (const [side, source] of Object.entries(sources)) if (!source.complete) {
      limitations.push(`${side}: extraction coverage=${source.coverage_status}; missing_pages=${source.missing_pages === null ? 'unknown' : JSON.stringify(source.missing_pages)}. Comparison covers only available text.`)
    }
    if (unmapped) limitations.push('Some exact text ranges have no stored page provenance; their page_number is null, never inferred.')
    // Full-text coverage and page-location provenance are separate facts. Missing DOCX
    // page numbers do not remove any of the fully read text; retain that limitation below.
    const complete = sourceComplete
    return { schema: 'sara.document-compare.v1' as const,
      representation: 'complete_source_texts' as const,
      alignment: { method: 'model_comparison_of_exact_source_texts', semantic_judgment: false,
        clause_pairs_included: false,
        clause_pair_access: 'To request mechanical clause pairs instead, use the same pins with explicit max_chars and follow document_cursor to has_more=false.' },
      status: complete ? 'complete' as const : 'partial' as const,
      sources: { left: sourceSummary(left), right: sourceSummary(right) },
      pages_read: { left: left.pages_read, right: right.pages_read },
      records: (['left', 'right'] as const).map(side => ({ side,
        ...sourceSummary(sources[side]), text_exact: sources[side].text,
        full_text_char_count: Array.from(sources[side].text).length,
        page_ranges: sources[side].page_ranges })),
      total_pairs: null, complete_for_request: complete,
      source_coverage_complete: sourceComplete, comparison_pages_complete: !unmapped,
      has_more: false, limitations, continuation: { supported: true, token: null } }
  }

  async compare(input: DocumentCompareInput) {
    if (!Number.isSafeInteger(input.maxChars ?? 12000) || (input.maxChars ?? 12000) < 500 || (input.maxChars ?? 12000) > 12000) {
      throw new Error('DOCUMENT_COMPARE_INVALID_PAGE_SIZE')
    }
    // Read both exact versions through the existing permission-bearing reader on every invocation,
    // including continuation. No retained result bypasses changed permissions or no_ai_usage.
    const leftPins = Array.isArray(input.left) ? input.left : [input.left]
    const rightPins = Array.isArray(input.right) ? input.right : [input.right]
    const left = await this.readVersion(leftPins, input.signal)
    const right = await this.readVersion(rightPins, input.signal)
    // New pair data changes fragment offsets; a continuation from the old representation must restart.
    const revision = createHash('sha256').update(JSON.stringify(['numeric-deltas.v1', sourceSummary(left), sourceSummary(right),
      left.page_ranges, right.page_ranges])).digest('hex')
    const binding = { scope: { tenantId: input.tenantId, actorId: input.userId }, adapter: 'document' as const,
      shape: 'document.compare.v1', binding: readCursorBinding([leftPins, rightPins]), revision }
    const position = input.cursor ? openReadCursor({ ...binding, token: input.cursor, field: 'document_cursor' }) : null
    let pairIndex = 0, character = 0
    if (position !== null) {
      const value = position as { pair?: unknown; character?: unknown }
      if (!Number.isSafeInteger(value.pair) || (value.pair as number) < 0 ||
        !Number.isSafeInteger(value.character) || (value.character as number) < 0) {
        throw new Error('DOCUMENT_COMPARE_INVALID_CONTINUATION')
      }
      pairIndex = value.pair as number; character = value.character as number
    }
    const pairs = compareTexts(left, right, input.signal).map(pair => pair.type === 'same' ? pair
      : { ...pair, numeric_deltas: numericDeltas(pair) })
    if (pairIndex > pairs.length || (pairIndex === pairs.length && character !== 0)) {
      throw new Error('DOCUMENT_COMPARE_INVALID_CONTINUATION')
    }
    const maxChars = input.maxChars ?? 12000
    const records: Array<Record<string, unknown>> = []
    let remaining = maxChars
    while (pairIndex < pairs.length && remaining > 0) {
      input.signal.throwIfAborted()
      const pair = pairs[pairIndex], serialized = Array.from(JSON.stringify(pair))
      if (character >= serialized.length) throw new Error('DOCUMENT_COMPARE_INVALID_CONTINUATION')
      if (character === 0 && serialized.length <= remaining) {
        records.push({ pair_index: pairIndex, ...pair }); remaining -= serialized.length; pairIndex++
      } else {
        // Even one enormous clause remains completely reachable. Fragment offsets are Unicode
        // code points in that pair's exact JSON; concatenate all parts before interpreting it.
        if (records.length > 0 && character === 0) break
        const end = Math.min(serialized.length, character + remaining)
        records.push({ pair_index: pairIndex, fragment: { format: 'clause_comparison_json',
          character_start: character, character_end: end, total_characters: serialized.length,
          text: serialized.slice(character, end).join('') },
          left_asset_version_id: left.asset_version_id, right_asset_version_id: right.asset_version_id,
          left_asset_pins: leftPins, right_asset_pins: rightPins })
        remaining -= end - character; character = end
        if (character === serialized.length) { pairIndex++; character = 0 }
      }
    }
    const hasMore = pairIndex < pairs.length
    const sourceComplete = left.complete && right.complete
    const unmapped = pairs.some(pair => [pair.left, pair.right].some(quote => quote?.locations.some(location => location.page_number === null && location.quote.trim().length > 0)))
    const limitations: string[] = []
    for (const [side, source] of [['left', left], ['right', right]] as const) if (!source.complete) {
      limitations.push(`${side}: extraction coverage=${source.coverage_status}; missing_pages=${source.missing_pages === null ? 'unknown' : JSON.stringify(source.missing_pages)}. Comparison covers only available text.`)
    }
    if (unmapped) limitations.push('Some exact text ranges have no stored page provenance; their page_number is null, never inferred.')
    if (hasMore) limitations.push('More comparison records remain; repeat the same exact version pins with document_cursor. Concatenate clause_comparison_json fragments by pair_index before interpreting that pair.')
    const complete = sourceComplete && !unmapped && !hasMore && !input.cursor
    return { schema: 'sara.document-compare.v1' as const, status: complete ? 'success' as const : 'partial' as const,
      sources: { left: sourceSummary(left), right: sourceSummary(right) },
      pages_read: { left: left.pages_read, right: right.pages_read },
      alignment: { method: 'normalized_token_multiset_dice', minimum_similarity: 0.5,
        matching: 'exact_body_first_then_greedy_one_to_one', movement: 'outside_longest_common_order',
        semantic_judgment: false },
      records, total_pairs: pairs.length, complete_for_request: complete,
      source_coverage_complete: sourceComplete, comparison_pages_complete: !unmapped,
      has_more: hasMore, limitations,
      continuation: { supported: true, token: hasMore ? sealReadCursor({ ...binding,
        position: { pair: pairIndex, character } }) : null } }
  }
}
