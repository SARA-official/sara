/** Mechanical text alignment only. No inference about a clause's meaning or legal effect. */
export interface DocumentVersionPin {
  asset_id: string
  asset_version_id: string
}

export interface PageRange {
  page_number: number | null
  char_start: number
  char_end: number
  asset_id?: string
  asset_version_id?: string
  source_page_number?: number | null
  source_char_start?: number
  source_char_end?: number
}

export interface ComparisonSource {
  asset_id?: string
  asset_version_id?: string
  asset_pins?: DocumentVersionPin[]
  parts?: Array<{ source: ComparisonSource; char_start: number; char_end: number; page_offset: number | null }>
  text: string
  content_hash: string
  extraction_version: string
  coverage_status: string
  total_pages: number | null
  pages_read: number[]
  missing_pages: number[] | null
  page_ranges: PageRange[]
  complete: boolean
}

export interface ClauseQuote {
  asset_id?: string
  asset_version_id?: string
  asset_pins?: DocumentVersionPin[]
  clause_index: number
  label: string | null
  quote: string
  char_start: number
  char_end: number
  locations: Array<PageRange & { quote: string }>
}

export interface WordChange {
  type: 'same' | 'added' | 'removed'
  text: string
}

export interface ClauseComparison {
  type: 'same' | 'added' | 'removed' | 'replaced' | 'moved'
  replaced: boolean
  editorial: boolean
  similarity: number | null
  left: ClauseQuote | null
  right: ClauseQuote | null
  pages: { left: Array<number | null> | null; right: Array<number | null> | null }
  word_diff: WordChange[]
}

// These are document numbering syntax, not business vocabulary or semantic routing.
const NUMBERING = /^[ \t\f]*(?:§+[ \t]*\d+[\p{L}\d.()]*|(?:Ziffer|Section)[ \t]+\d+[\p{L}\d.()]*|\d+(?:\.\d+)*[.)])(?:[ \t]+|$)/iu
const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
const body = (clause: ClauseQuote) => clause.quote.replace(NUMBERING, '')
const normalized = (text: string) => text.toLowerCase().replace(/\s+/gu, ' ').trim()

export function segmentClauses(source: ComparisonSource): ClauseQuote[] {
  const lines = [...source.text.matchAll(/[^\n\f]*(?:[\n\f]|$)/gu)].filter(line => line[0].length > 0)
  const headings = lines.filter(line => NUMBERING.test(line[0])).map(line => line.index!)
  const boundaries = headings.length
    ? [0, ...headings.filter(index => index > 0), source.text.length]
    : [0, ...[...source.text.matchAll(/\n[ \t]*\n|\f/gu)].map(match => match.index! + match[0].length), source.text.length]
  const points = [...new Set(boundaries)].sort((a, b) => a - b)
  const result: ClauseQuote[] = []
  let previousUtf16 = 0, previousCodePoint = 0
  for (let index = 0; index < points.length - 1; index++) {
    const raw = source.text.slice(points[index], points[index + 1])
    const leading = raw.length - raw.trimStart().length
    const quote = raw.trim()
    if (!quote) continue
    const startUtf16 = points[index] + leading
    const start = previousCodePoint + Array.from(source.text.slice(previousUtf16, startUtf16)).length
    const end = start + Array.from(quote).length
    previousUtf16 = startUtf16; previousCodePoint = start
    const chars = Array.from(quote)
    // Fill gaps explicitly: a missing page mapping must never acquire an invented page number.
    const overlapping = source.page_ranges.filter(range => range.char_end > start && range.char_start < end)
      .sort((a, b) => a.char_start - b.char_start || a.char_end - b.char_end)
    const locations: ClauseQuote['locations'] = []
    let at = start
    for (const range of overlapping) {
      const from = Math.max(at, start, range.char_start), to = Math.min(end, range.char_end)
      if (to <= from) continue
      if (from > at) locations.push({ page_number: null, char_start: at, char_end: from,
        quote: chars.slice(at - start, from - start).join('') })
      locations.push({ ...range, char_start: from, char_end: to,
        ...(range.source_char_start !== undefined ? {
          source_char_start: range.source_char_start + from - range.char_start,
          source_char_end: range.source_char_start + to - range.char_start,
        } : {}),
        quote: chars.slice(from - start, to - start).join('') })
      at = to
    }
    if (at < end) locations.push({ page_number: null, char_start: at, char_end: end,
      quote: chars.slice(at - start).join('') })
    const pins = [...new Map(locations.filter(location => location.quote.trim() && location.asset_id && location.asset_version_id)
      .map(location => [location.asset_version_id!, { asset_id: location.asset_id!, asset_version_id: location.asset_version_id! }])).values()]
    const pin = pins.length === 1 ? pins[0]
      : pins.length === 0 && source.asset_id && source.asset_version_id
        ? { asset_id: source.asset_id, asset_version_id: source.asset_version_id } : null
    result.push({ ...(pin ?? {}), ...(pins.length > 1 ? { asset_pins: pins } : {}),
      clause_index: result.length, label: quote.match(NUMBERING)?.[0].trim() ?? null,
      quote, char_start: start, char_end: end, locations })
  }
  return result
}

/** Multiset Dice overlap. All tokens participate; no domain word list or relevance judgment. */
function tokenOverlap(left: string[], right: string[]): number {
  if (!left.length || !right.length) return left.length === right.length ? 1 : 0
  const counts = new Map<string, number>()
  for (const token of left) counts.set(token, (counts.get(token) ?? 0) + 1)
  let overlap = 0
  for (const token of right) {
    const count = counts.get(token) ?? 0
    if (count > 0) { overlap++; counts.set(token, count - 1) }
  }
  return 2 * overlap / (left.length + right.length)
}

/** Linear-space LCS, also used for order anchors; no document-length cutoff. */
function commonIndices<T>(a: T[], b: T[], signal?: AbortSignal): Array<[number, number]> {
  function lengths(a0: number, a1: number, b0: number, b1: number, reverse: boolean): Uint32Array {
    const size = b1 - b0, row = new Uint32Array(size + 1)
    for (let i = 0; i < a1 - a0; i++) {
      signal?.throwIfAborted()
      let diagonal = 0
      for (let j = 1; j <= size; j++) {
        const prior = row[j]
        row[j] = a[reverse ? a1 - i - 1 : a0 + i] === b[reverse ? b1 - j : b0 + j - 1]
          ? diagonal + 1 : Math.max(row[j], row[j - 1])
        diagonal = prior
      }
    }
    return row
  }
  const output: Array<[number, number]> = []
  function visit(a0: number, a1: number, b0: number, b1: number): void {
    signal?.throwIfAborted()
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) output.push([a0++, b0++])
    if (a0 === a1 || b0 === b1) return
    if (a1 - a0 === 1) {
      for (let j = b0; j < b1; j++) if (a[a0] === b[j]) { output.push([a0, j]); break }
      return
    }
    const mid = Math.floor((a0 + a1) / 2)
    const forward = lengths(a0, mid, b0, b1, false), backward = lengths(mid, a1, b0, b1, true)
    let split = 0, best = -1
    for (let j = 0; j <= b1 - b0; j++) {
      const score = forward[j] + backward[b1 - b0 - j]
      if (score > best) { best = score; split = j }
    }
    visit(a0, mid, b0, b0 + split); visit(mid, a1, b0 + split, b1)
  }
  visit(0, a.length, 0, b.length)
  return output
}

export function wordDiff(left: string, right: string, signal?: AbortSignal): WordChange[] {
  const tokenize = (text: string) => text.match(/\s+|[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) ?? []
  const a = tokenize(left), b = tokenize(right), result: WordChange[] = []
  function append(type: WordChange['type'], text: string) {
    if (!text) return
    const last = result[result.length - 1]
    if (last?.type === type) last.text += text
    else result.push({ type, text })
  }
  let ai = 0, bi = 0
  for (const [i, j] of commonIndices(a, b, signal)) {
    append('removed', a.slice(ai, i).join('')); append('added', b.slice(bi, j).join(''))
    append('same', a[i]); ai = i + 1; bi = j + 1
  }
  append('removed', a.slice(ai).join('')); append('added', b.slice(bi).join(''))
  return result
}

export function compareTexts(leftSource: ComparisonSource, rightSource: ComparisonSource, signal?: AbortSignal): ClauseComparison[] {
  const left = segmentClauses(leftSource), right = segmentClauses(rightSource)
  const a = left.map(clause => body(clause)), b = right.map(clause => body(clause))
  const aw = a.map(words), bw = b.map(words)
  const candidates: Array<{ l: number; r: number; score: number; exact: boolean }> = []
  for (let l = 0; l < left.length; l++) {
    signal?.throwIfAborted()
    for (let r = 0; r < right.length; r++) {
      const exact = normalized(a[l]) === normalized(b[r]), score = exact ? 1 : tokenOverlap(aw[l], bw[r])
      if (score >= 0.5) candidates.push({ l, r, score, exact })
    }
  }
  candidates.sort((x, y) => Number(y.exact) - Number(x.exact) || y.score - x.score ||
    Math.abs(x.l - x.r) - Math.abs(y.l - y.r) || x.l - y.l || x.r - y.r)
  const matched = new Map<number, typeof candidates[number]>(), usedRight = new Set<number>()
  for (const pair of candidates) if (!matched.has(pair.l) && !usedRight.has(pair.r)) {
    matched.set(pair.l, pair); usedRight.add(pair.r)
  }
  const leftOrder = [...matched.keys()].sort((x, y) => x - y)
  // Longest preserved order. On equal-length alternatives, prefer unchanged numbering as an
  // anchor: moving/renumbering clause 9 to 3 must not instead label its unchanged neighbour moved.
  const scores: number[] = [], previous: number[] = []
  let best = -1
  for (let i = 0; i < leftOrder.length; i++) {
    const l = leftOrder[i], r = matched.get(l)!.r
    const weight = leftOrder.length + 1 + Number(left[l].label === right[r].label)
    scores[i] = weight; previous[i] = -1
    for (let j = 0; j < i; j++) if (matched.get(leftOrder[j])!.r < r && scores[j] + weight > scores[i]) {
      scores[i] = scores[j] + weight; previous[i] = j
    }
    if (best < 0 || scores[i] > scores[best]) best = i
  }
  const stationary = new Set<number>()
  for (let i = best; i >= 0; i = previous[i]) stationary.add(leftOrder[i])
  const result: Array<Omit<ClauseComparison, 'pages'>> = []
  for (let l = 0; l < left.length; l++) {
    const pair = matched.get(l)
    if (!pair) { result.push({ type: 'removed', replaced: false, editorial: false, similarity: null,
      left: left[l], right: null, word_diff: [] }); continue }
    const r = pair.r, identical = left[l].quote === right[r].quote
    const moved = !stationary.has(l)
    const contentChanged = a[l] !== b[r]
    const editorialKey = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
    const editorial = !identical && editorialKey(left[l].quote) === editorialKey(right[r].quote)
    result.push({ type: moved ? 'moved' : identical ? 'same' : 'replaced', replaced: contentChanged,
      editorial, similarity: pair.score, left: left[l], right: right[r],
      word_diff: identical ? [] : wordDiff(left[l].quote, right[r].quote, signal) })
  }
  for (let r = 0; r < right.length; r++) if (!usedRight.has(r)) result.push({ type: 'added', replaced: false,
    editorial: false, similarity: null, left: null, right: right[r], word_diff: [] })
  const pages = (quote: ClauseQuote | null): Array<number | null> | null => quote === null ? null
    : [...new Set(quote.locations.filter(location => location.quote.trim().length > 0).map(location => location.page_number))]
  return result.map(pair => ({ ...pair, pages: { left: pages(pair.left), right: pages(pair.right) } }))
}
