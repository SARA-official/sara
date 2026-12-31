import type { Kysely } from 'kysely'
import type { Database } from '../config/database'

/** Read authoritative segments only after the caller authorizes the asset/version. */
export async function readAssetTextSegments(db: Kysely<Database>, input: {
  tenantId: string
  assetVersionId: string
  /** Zero-based, end-exclusive offsets in the stored text stream. */
  rangeStart: number
  rangeEnd: number
}) {
  if (input.rangeEnd <= input.rangeStart) return []
  return db
    .selectFrom('asset_text_segment')
    .select([
      'segment_index',
      'segment_kind',
      'char_start',
      'char_end',
      'page_number',
      'sheet_name',
      'row_start',
      'row_end',
      'extraction_version',
      'content_hash',
      'text_exact',
      'metadata_json',
    ])
    .where('tenant_id', '=', input.tenantId)
    .where('asset_version_id', '=', input.assetVersionId)
    .where('char_end', '>', input.rangeStart)
    .where('char_start', '<', input.rangeEnd)
    .orderBy('segment_index', 'asc')
    .execute()
}

type AssetTextSegment = Awaited<ReturnType<typeof readAssetTextSegments>>[number]

/** Shared sara.asset.text.read provenance contract; never duplicate the text body. */
export function assetTextSourceSegments(segments: readonly AssetTextSegment[]) {
  return segments.map((segment) => ({
    index: segment.segment_index,
    kind: segment.segment_kind,
    char_start: Number(segment.char_start),
    char_end: Number(segment.char_end),
    page_number: segment.page_number,
    sheet_name: segment.sheet_name,
    row_start: segment.row_start,
    row_end: segment.row_end,
    extraction_version: segment.extraction_version,
    content_hash: segment.content_hash,
    metadata: segment.metadata_json,
  }))
}

const PAGE_FACT_LIMIT = 96
const PAGE_FACT_BYTES = 8 * 1024
const HORIZONTAL_SPACE = '[ \\t\\u00a0\\u202f]'
const MONEY_NUMBER = '(?:\\d{1,3}(?:[., \\u00a0\\u202f]\\d{3})+|\\d+)(?:[.,]\\d{2})?'
const CURRENCY = '(?:EUR|Euro|€)'
const MONEY_LITERAL = new RegExp(`(?<![\\p{L}\\p{N}.,+-])(?:${CURRENCY}${HORIZONTAL_SPACE}*[+-]?${MONEY_NUMBER}|[+-]?${MONEY_NUMBER}${HORIZONTAL_SPACE}*${CURRENCY})(?![\\p{L}\\p{N}]|[.,]\\d)`, 'giu')
// A short form counts only with its full stop or a year: "4. Jan Müller" is an entry of a list.
const MONTH = `(?:(?:Januar|January|Jänner|Februar|February|Feber|März|March|April|Mai|May|Juni|June|Juli|July|August|September|Oktober|October|November|Dezember|December)(?!\\p{L})|(?:Jan|Jän|Feb|Mär|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Okt|Oct|Nov|Dez|Dec)(?:\\.|(?=${HORIZONTAL_SPACE}\\d{4})))`
const WRITTEN_DATE = new RegExp(`(?<![\\p{L}\\p{N}])\\d{1,2}\\.?${HORIZONTAL_SPACE}*${MONTH}(?:${HORIZONTAL_SPACE}*\\d{4})?(?![\\p{L}\\p{N}])`, 'gu')
// "18. April" at the start of a line is a date, not the eighteenth position.
const LISTED_POSITION = new RegExp(`^[ \\t]*(\\d+(?:\\.\\d+)*)[.)][ \\t]+(?!${MONTH})(?=\\S)`, 'gmu')
const DATE_LITERAL = /(?<![\p{L}\p{N}])(?:\d{1,2}\.\d{1,2}\.\d{4}|\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})(?![\p{L}\p{N}])/gu

type FactKind = 'amounts' | 'dates' | 'positions'
type PageFact = { kind: FactKind; literal: string; start: number; end: number; page: number | null }
type PageFactSegment = Pick<AssetTextSegment, 'page_number' | 'text_exact'> & {
  char_start: number | string
  char_end: number | string
}

/** Literal navigation aid for this returned range, never a replacement for its complete text. */
export function assetTextPageFactIndex(input: {
  text: string
  rangeStart: number
  rangeEnd: number
  hasMore: boolean
  segments: readonly PageFactSegment[]
}) {
  const { text, rangeStart, rangeEnd } = input
  const aligned = Number.isSafeInteger(rangeStart) && rangeStart >= 0 &&
    Number.isSafeInteger(rangeEnd) && rangeEnd - rangeStart === text.length
  // PostgreSQL bigint boundaries arrive as strings, as in the existing source-segment projection.
  const segments = input.segments.map(segment => ({ ...segment,
    char_start: Number(segment.char_start), char_end: Number(segment.char_end) }))
  const validSegments = segments.filter(segment => Number.isSafeInteger(segment.char_start) &&
    Number.isSafeInteger(segment.char_end) && segment.char_start >= 0 && segment.char_end > segment.char_start &&
    segment.text_exact.length === segment.char_end - segment.char_start)
  const sourceChar = (offset: number): string | undefined => {
    if (!aligned) return undefined
    const characters = new Set(validSegments.filter(s => s.char_start <= offset && offset < s.char_end)
      .map(s => s.text_exact[offset - s.char_start]))
    return characters.size === 1 ? [...characters][0] : undefined
  }
  const pageFor = (start: number, end: number, literal: string): number | null => {
    if (!aligned) return null
    const overlaps = segments.filter(s => s.char_end > start && s.char_start < end)
    const covering = validSegments.filter(s => s.char_start <= start && s.char_end >= end &&
      s.text_exact.slice(start - s.char_start, end - s.char_start) === literal)
    const page = covering[0]?.page_number
    return Number.isSafeInteger(page) && page! > 0 && covering.length > 0 &&
      overlaps.every(s => validSegments.includes(s) && s.page_number === page) ? page! : null
  }
  const facts: PageFact[] = []
  const add = (kind: FactKind, literal: string, localStart: number) => {
    const localEnd = localStart + literal.length
    const before = localStart > 0 ? text[localStart - 1] : rangeStart === 0 ? '' : sourceChar(rangeStart - 1)
    const after = localEnd < text.length ? text[localEnd] : !input.hasMore ? '' : sourceChar(rangeEnd)
    // A range boundary must not turn the suffix of 69.600 EUR into a new 600 EUR fact.
    const following = localEnd + 1 < text.length ? text[localEnd + 1] : sourceChar(rangeStart + localEnd + 1)
    if (before === undefined || after === undefined || (kind !== 'positions' &&
        (/[\p{L}\p{N}.,+-]/u.test(before) || /[\p{L}\p{N}]/u.test(after) ||
          (/[.,]/u.test(after) && following !== undefined && /\d/u.test(following))))) return
    const start = rangeStart + localStart, end = start + literal.length
    facts.push({ kind, literal, start, end, page: pageFor(start, end, literal) })
  }
  for (const match of text.matchAll(MONEY_LITERAL)) add('amounts', match[0], match.index!)
  for (const match of text.matchAll(DATE_LITERAL)) add('dates', match[0], match.index!)
  for (const match of text.matchAll(WRITTEN_DATE)) add('dates', match[0], match.index!)
  for (const match of text.matchAll(/\b(?:Pos(?:ition)?\.?|Item(?:[ \t]+No\.?)?)[ \t]*[:#]?[ \t]*(\d+(?:\.\d+)*)(?![\p{L}\p{N}])/giu)) {
    add('positions', match[1]!, match.index! + match[0].indexOf(match[1]!))
  }
  for (const match of text.matchAll(LISTED_POSITION)) {
    // At a clipped first line, require its stored left context to contain indentation only.
    if (match.index === 0 && rangeStart > 0 && !validSegments.some(s => {
      if (!aligned || s.char_start > rangeStart || s.char_end <= rangeStart) return false
      const left = s.text_exact.slice(0, rangeStart - s.char_start)
      return /^[ \t]*$/u.test(left.slice(Math.max(left.lastIndexOf('\n'), left.lastIndexOf('\f')) + 1))
    })) continue
    add('positions', match[1]!, match.index! + match[0].indexOf(match[1]!))
  }
  // Pipe tables need an explicit position header; a numeric first column alone may be a date.
  let positionTable = false, lineStart = 0
  for (const line of text.split('\n')) {
    if (/^[ \t]*\|[ \t]*(?:Pos(?:ition)?\.?|Item(?:[ \t]+No\.?)?)[ \t]*\|/iu.test(line)) positionTable = true
    else if (line.trim() && !/^[ \t]*\|/u.test(line)) positionTable = false
    const match = positionTable ? line.match(/^[ \t]*\|[ \t]*(\d+(?:\.\d+)*)(?:\.)?[ \t]*\|/u) : null
    if (match) add('positions', match[1]!, lineStart + match[0].indexOf(match[1]!))
    lineStart += line.length + 1
  }
  facts.sort((a, b) => a.start - b.start || a.end - b.end || a.kind.localeCompare(b.kind))
  const seen = new Set<string>()
  const unique = facts.filter(fact => {
    const key = JSON.stringify([fact.page, fact.kind, fact.literal])
    if (seen.has(key)) return false
    seen.add(key); return true
  })
  const render = (shown: readonly PageFact[]) => {
    const groups = new Map<number | null, { page_number: number | null; amounts: string[]; dates: string[]; positions: string[] }>()
    for (const fact of shown) {
      const page = groups.get(fact.page) ?? { page_number: fact.page, amounts: [], dates: [], positions: [] }
      page[fact.kind].push(fact.literal); groups.set(fact.page, page)
    }
    return {
      scope: 'returned_text_range', range_start: rangeStart, range_end: rangeEnd,
      formats: 'Currency-marked EUR/Euro/€ amounts, dates in digits or with a month name, explicitly numbered positions; other text is not indexed.',
      shown: shown.length, of: unique.length, truncated: shown.length < unique.length,
      notice: `shown ${shown.length} of ${unique.length} unique literal/type/page facts; full literals remain in the returned text. Follow the existing read continuation for other ranges. A null page is unknown.`,
      pages: [...groups.values()],
    }
  }
  const shown: PageFact[] = []
  let index = render(shown)
  for (const fact of unique) {
    if (shown.length === PAGE_FACT_LIMIT) break
    const candidate = render([...shown, fact])
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > PAGE_FACT_BYTES) break
    shown.push(fact); index = candidate
  }
  return index
}
