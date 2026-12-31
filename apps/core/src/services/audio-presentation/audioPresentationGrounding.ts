/**
 * The language-independent half of the outline checks.
 *
 * - **Numbered transcript.** The model is shown the transcript as numbered sentences (`S12: …`)
 *   and names the sentences a slide is based on by number. A number can only be copied, so the
 *   source of a German slide about an English recording is still the English sentence, and
 *   verifying it is a lookup — no text is compared across languages.
 * - **Anchors.** Whether a slide really states a fact is decided by what survives translation:
 *   its numbers, its dates and the names of the people in it — normalised (`12,5` = `12.5`,
 *   `€18,000` = `18.000 €`, `20th of October` = `20. Oktober` = `Oct 20`, `three` = `drei` = `3`).
 * - **Tolerant reading.** A model that answers an object where the spec wants a string
 *   (`{ "id": "B0", "text": "…" }` as a bullet) is not refused for it: the text is kept, the
 *   wrapper dropped. Nothing is discarded.
 */

export interface TranscriptSentence {
  /** `S1`, `S2`, … in the order of the recording. */
  id: string
  text: string
  /** The last `[hh:mm:ss]` mark before the sentence; `null` in a transcript without marks. */
  mark: string | null
}

export interface NumberedTranscript {
  sentences: TranscriptSentence[]
  /** The transcript as the model sees it: one numbered sentence per line. */
  prompt: string
  byId(id: string): TranscriptSentence | null
  /** The sentence a verbatim passage starts in; `null` when the passage is not in the transcript. */
  findQuote(quote: string): TranscriptSentence | null
}

/** Letters and digits only, lower case, one space between words. */
export function normaliseForMatch(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

const MARK = /\[(\d{2,}:\d{2}:\d{2})\]/g
const MISSING = /^\[MISSING [^\]]*\]$/
/** Shortest passage (letters and digits) that counts as a quote; shorter matches almost anything. */
export const QUOTE_MIN_CHARS = 12

export function numberTranscript(
  text: string,
  options: { audioMarkers?: boolean } = {}
): NumberedTranscript {
  const audioMarkers = options.audioMarkers ?? true
  const sentences: TranscriptSentence[] = []
  const lines: string[] = []
  let mark: string | null = null
  const add = (piece: string) => {
    // A full stop after a digit is an ordinal or a date ("bis zum 20. Oktober"), not an end.
    for (const raw of piece.split(/(?<=[!?…]|(?<!\d)\.)\s+|\n+/)) {
      const sentence = raw.replace(/\s+/g, ' ').trim()
      if (!sentence) continue
      if (audioMarkers && MISSING.test(sentence)) {
        // A gap is shown, but it is nothing a slide can be based on.
        lines.push(`${mark ? `[${mark}] ` : ''}${sentence}`)
        continue
      }
      if (!/[\p{L}\p{N}]/u.test(sentence)) continue
      const id = `S${sentences.length + 1}`
      sentences.push({ id, text: sentence, mark })
      lines.push(`${id}${mark ? ` [${mark}]` : ''}: ${sentence}`)
    }
  }
  let last = 0
  const audioMarks: Iterable<RegExpMatchArray> = audioMarkers ? text.matchAll(MARK) : []
  for (const match of audioMarks) {
    add(text.slice(last, match.index))
    mark = match[1]!
    last = match.index! + match[0].length
  }
  add(text.slice(last))

  const byKey = new Map(sentences.map((sentence) => [sentence.id, sentence]))
  // For a quote instead of a number: where each sentence starts in the normalised transcript.
  const starts: number[] = []
  let normalised = ''
  for (const sentence of sentences) {
    const part = normaliseForMatch(sentence.text)
    starts.push(normalised.length + (normalised ? 1 : 0))
    normalised += (normalised ? ' ' : '') + part
  }
  return {
    sentences,
    prompt: lines.join('\n'),
    byId: (id) => byKey.get(id.trim().toUpperCase()) ?? null,
    findQuote(quote) {
      const needle = normaliseForMatch(audioMarkers ? quote.replace(MARK, ' ') : quote)
      if (needle.length < QUOTE_MIN_CHARS) return null
      const at = normalised.indexOf(needle)
      if (at < 0) return null
      let found = 0
      for (let index = 0; index < starts.length && starts[index]! <= at; index += 1) found = index
      return sentences[found] ?? null
    },
  }
}

/**
 * What a model wrote as the sources of a slide, as sentence ids. Understood: `"S12"`, `"s12"`,
 * `"[S12]"`, `"S12-S14"`, `"S3, S4"`, `{ "id": "S12" }`, and — because models do it — a verbatim
 * passage, with or without a time mark in front, as a string or as `{ "quote" | "text": … }`.
 * `unresolved` are the entries that name no sentence of this transcript.
 */
export function readSourceRefs(
  value: unknown,
  transcript: NumberedTranscript
): { ids: string[]; unresolved: string[] } {
  const ids: string[] = []
  const unresolved: string[] = []
  const take = (id: string) => {
    if (!ids.includes(id)) ids.push(id)
  }
  const readText = (text: string): boolean => {
    const refs = [...text.matchAll(/\bS\s?(\d{1,5})(?:\s*(?:-|–|to|bis)\s*S?\s?(\d{1,5}))?\b/gi)]
    const onlyRefs =
      text.replace(/\bS\s?\d{1,5}\b/gi, '').replace(/[\s,;[\]()\-–]|to|bis/gi, '') === ''
    if (refs.length > 0 && onlyRefs) {
      let any = false
      for (const ref of refs) {
        const from = Number(ref[1])
        const to = ref[2] ? Number(ref[2]) : from
        for (let number = from; number <= Math.min(to, from + 50); number += 1) {
          if (transcript.byId(`S${number}`)) {
            take(`S${number}`)
            any = true
          }
        }
      }
      return any
    }
    const sentence = transcript.findQuote(text)
    if (sentence) take(sentence.id)
    return sentence !== null
  }
  // Nested lists (`[["S3"],["S4"]]`) are one list.
  const entries = (
    Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]
  ).flat(3)
  for (const entry of entries) {
    if (typeof entry === 'string' || typeof entry === 'number') {
      const text = String(entry).trim()
      if (text && !readText(text)) unresolved.push(text)
      continue
    }
    if (entry && typeof entry === 'object') {
      const record = entry as Record<string, unknown>
      // A passage the model wrote out says more than a number it may have made up beside it.
      const candidates = ['quote', 'text', 'sentence', 'id', 'ref', 'source']
        .map((key) => record[key])
        .filter(
          (item): item is string | number => typeof item === 'string' || typeof item === 'number'
        )
        .map(String)
      if (!candidates.some((candidate) => candidate.trim() !== '' && readText(candidate.trim()))) {
        unresolved.push(JSON.stringify(entry).slice(0, 160))
      }
    }
  }
  return { ids, unresolved }
}

// -----------------------------------------------------------------------------
// Anchors
// -----------------------------------------------------------------------------

const MONTHS: Array<[RegExp, number]> = [
  [/^(jan|january|januar|jänner|jaenner)$/, 1],
  [/^(feb|february|februar)$/, 2],
  [/^(mar|march|mär|maer|märz|maerz|mrz)$/, 3],
  [/^(apr|april)$/, 4],
  [/^(may|mai)$/, 5],
  [/^(jun|june|juni)$/, 6],
  [/^(jul|july|juli)$/, 7],
  [/^(aug|august)$/, 8],
  [/^(sep|sept|september)$/, 9],
  [/^(oct|okt|october|oktober)$/, 10],
  [/^(nov|november)$/, 11],
  [/^(dec|dez|december|dezember)$/, 12],
]

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  eins: 1,
  ein: 1,
  eine: 1,
  einen: 1,
  einer: 1,
  zwei: 2,
  drei: 3,
  vier: 4,
  fünf: 5,
  fuenf: 5,
  sechs: 6,
  sieben: 7,
  acht: 8,
  neun: 9,
  zehn: 10,
  elf: 11,
  zwölf: 12,
  zwoelf: 12,
}
/** Number words that are also articles or pronouns: they anchor nothing by themselves. */
const WEAK_NUMBER_WORDS = new Set(['one', 'ein', 'eine', 'einen', 'einer', 'eins'])

function canonicalNumber(raw: string): string | null {
  let digits = raw.replace(/[\s'’]/g, '')
  // Thousands separators (1.234.567 / 1,234,567 / 18,000 / 480.000) go; a decimal mark stays.
  if (/^\d{1,3}([.,]\d{3})+$/.test(digits)) digits = digits.replace(/[.,]/g, '')
  else if (/^\d{1,3}([.,]\d{3})+[.,]\d{1,2}$/.test(digits)) {
    const cut = Math.max(digits.lastIndexOf('.'), digits.lastIndexOf(','))
    digits = `${digits.slice(0, cut).replace(/[.,]/g, '')}.${digits.slice(cut + 1)}`
  } else digits = digits.replace(',', '.')
  if (!/^\d+(\.\d+)?$/.test(digits)) return null
  const [whole, fraction] = digits.split('.')
  const trimmed = (fraction ?? '').replace(/0+$/, '')
  return `${String(Number(whole))}${trimmed ? `.${trimmed}` : ''}`
}

/**
 * Numbers and months of a text, normalised: `n:<number>` and `m:<month>`. Number words up to
 * twelve count as numbers; a time `10:00` is `n:10`; an ordinal `20th` / `20.` is `n:20`.
 */
export function numericAnchors(text: string, options: { weakWords?: boolean } = {}): Set<string> {
  const anchors = new Set<string>()
  const source = text.normalize('NFKC').toLowerCase()
  for (const match of source.matchAll(/\d[\d.,'’]*\d|\d/g)) {
    const raw = match[0]
    const after = source.slice(match.index! + raw.length)
    // hh:mm — the hour (and minutes other than :00) are the anchors.
    if (/^:\d{2}\b/.test(after)) {
      const hour = canonicalNumber(raw)
      if (hour) anchors.add(`n:${hour}`)
      continue
    }
    const before = source.slice(0, match.index!)
    if (/\d:$/.test(before) && /^\d{2}$/.test(raw)) {
      if (raw !== '00') anchors.add(`n:${Number(raw)}`)
      continue
    }
    const number = canonicalNumber(raw.replace(/[.,]$/, ''))
    if (number) anchors.add(`n:${number}`)
  }
  for (const word of source.split(/[^\p{L}]+/u)) {
    if (!word) continue
    const month = MONTHS.find(([pattern]) => pattern.test(word))
    if (month) anchors.add(`m:${month[1]}`)
    const number = NUMBER_WORDS[word]
    if (number !== undefined && (options.weakWords || !WEAK_NUMBER_WORDS.has(word))) {
      anchors.add(`n:${number}`)
    }
  }
  return anchors
}

const NAME_STOP = new Set([
  'the',
  'and',
  'der',
  'die',
  'das',
  'und',
  'von',
  'vom',
  'chair',
  'speaker',
  'team',
  'all',
  'alle',
  'everyone',
  'management',
  'board',
  'vorstand',
  'sprecher',
  'vorsitz',
  'herr',
  'frau',
  'mr',
  'mrs',
  'ms',
  'dr',
])

/** The words of a person's name, lower case; role words and titles are not names. */
export function nameAnchors(owner: string | null | undefined): string[] {
  if (!owner) return []
  // An unnamed speaker description is a role, not the surname "Person".
  // Keep Person as an anchor everywhere else, including a real named owner.
  if (/^die sprechende Person$/iu.test(owner.trim())) return []
  return owner
    .split(/[^\p{L}]+/u)
    .filter((word) => word.length >= 3 && /^\p{Lu}/u.test(word))
    .map((word) => word.toLowerCase())
    .filter((word) => !NAME_STOP.has(word) && !MONTHS.some(([pattern]) => pattern.test(word)))
}

export interface FactAnchors {
  numeric: string[]
  names: string[]
}

export function factAnchors(fact: {
  text: string
  owner: string | null
  due: string | null
}): FactAnchors {
  return {
    numeric: [...numericAnchors(`${fact.text} ${fact.due ?? ''}`)],
    names: nameAnchors(fact.owner),
  }
}

/**
 * Which anchors of a fact are missing from a slide. Numbers and months must all be there; of a
 * person's name one word is enough (a slide may say "Berger" for "Thomas Berger").
 */
export function missingAnchors(anchors: FactAnchors, slideText: string): string[] {
  const present = numericAnchors(slideText, { weakWords: true })
  const missing = anchors.numeric.filter((anchor) => !present.has(anchor))
  if (anchors.names.length > 0) {
    const words = new Set(slideText.toLowerCase().split(/[^\p{L}]+/u))
    if (!anchors.names.some((name) => words.has(name)))
      missing.push(`name:${anchors.names.join(' ')}`)
  }
  return missing
}

export function describeAnchor(anchor: string): string {
  if (anchor.startsWith('n:')) return anchor.slice(2)
  if (anchor.startsWith('m:')) return `month ${anchor.slice(2)}`
  return anchor.slice(5)
}

// -----------------------------------------------------------------------------
// Tolerant reading of a slide
// -----------------------------------------------------------------------------

const TEXT_KEYS = [
  'text',
  'point',
  'bullet',
  'content',
  'title',
  'label',
  'statement',
  'item',
  'task',
  'description',
  'value',
  'name',
]
const OWNER_KEYS = [
  'owner',
  'responsible',
  'who',
  'assignee',
  'verantwortlich',
  'zuständig',
  'zustaendig',
  'wer',
]
const DUE_KEYS = [
  'due',
  'due_date',
  'deadline',
  'date',
  'by',
  'when',
  'bis',
  'fällig',
  'faellig',
  'termin',
  'datum',
]
/** Wrapper fields a model adds around a text; they are not content. */
const IGNORED_KEYS = new Set(['id', 'index', 'type', 'kind', 'covers', 'sources', 'level'])

function scalar(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

/**
 * One line of text for a value that should have been a string. An object keeps everything it
 * says: its text, then owner and date, then any further field as `key: value`.
 */
export function flattenToText(value: unknown, german: boolean): string | null {
  const direct = scalar(value)
  if (direct !== null) return direct
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => flattenToText(entry, german))
      .filter((part): part is string => !!part)
    return parts.length > 0 ? parts.join('; ') : null
  }
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const used = new Set<string>()
  const pick = (keys: string[]): string | null => {
    for (const key of Object.keys(record)) {
      if (!keys.includes(key.toLowerCase()) || used.has(key)) continue
      const text = flattenToText(record[key], german)
      if (text) {
        used.add(key)
        return text
      }
    }
    return null
  }
  const parts: string[] = []
  const main = pick(TEXT_KEYS)
  if (main) parts.push(main)
  const owner = pick(OWNER_KEYS)
  if (owner) parts.push(`${german ? 'Verantwortlich' : 'Owner'}: ${owner}`)
  const due = pick(DUE_KEYS)
  if (due) parts.push(`${german ? 'bis' : 'due'}: ${due}`)
  for (const [key, entry] of Object.entries(record)) {
    if (used.has(key) || IGNORED_KEYS.has(key.toLowerCase())) continue
    const text = flattenToText(entry, german)
    if (text) parts.push(`${key}: ${text}`)
  }
  return parts.length > 0 ? parts.join(' — ') : null
}

const stringArray = (value: unknown, german: boolean): string[] =>
  (Array.isArray(value) ? value : [value])
    .map((entry) => flattenToText(entry, german))
    .filter((entry): entry is string => !!entry)

/**
 * A slide as the model wrote it, with every field brought to the type the spec wants where the
 * meaning is plain. `changed` says whether anything had to be brought into shape.
 */
export function normaliseSlideShape(
  raw: Record<string, unknown>,
  german: boolean
): { slide: Record<string, unknown>; changed: boolean } {
  const slide: Record<string, unknown> = { ...raw }
  let changed = false
  const set = (key: string, value: unknown) => {
    if (JSON.stringify(slide[key]) !== JSON.stringify(value)) changed = true
    if (value === undefined) delete slide[key]
    else slide[key] = value
  }
  for (const key of ['title', 'body', 'notes']) {
    if (slide[key] === undefined || typeof slide[key] === 'string') continue
    const text = Array.isArray(slide[key])
      ? stringArray(slide[key], german).join('\n')
      : flattenToText(slide[key], german)
    set(key, text || undefined)
  }
  if (slide.bullets !== undefined && Array.isArray(slide.bullets)) {
    if (slide.bullets.some((bullet) => typeof bullet !== 'string')) {
      set('bullets', stringArray(slide.bullets, german))
    }
  }
  if (Array.isArray(slide.headers) && slide.headers.some((header) => typeof header !== 'string')) {
    set('headers', stringArray(slide.headers, german))
  }
  if (Array.isArray(slide.rows)) {
    const headers = Array.isArray(slide.headers) ? (slide.headers as unknown[]) : []
    const cellsOf = (row: unknown[]) =>
      row.map((cell) => (typeof cell === 'string' ? cell : (flattenToText(cell, german) ?? '')))
    const width = Array.isArray(slide.headers) ? slide.headers.length : 0
    const rows = slide.rows
      .map((row) => {
        if (Array.isArray(row)) return cellsOf(row)
        if (row && typeof row === 'object') {
          const record = row as Record<string, unknown>
          // A row wrapped in an object: {"id":"R2","cells":[…]}.
          const wrapped = ['cells', 'values', 'columns', 'row']
            .map((key) => record[key])
            .find(Array.isArray)
          if (wrapped) return cellsOf(wrapped as unknown[])
          // A row written as an object: its values in the order of the headers when they match.
          const keys = Object.keys(record)
          const byHeader = headers.map((header) =>
            keys.find((key) => normaliseForMatch(key) === normaliseForMatch(String(header)))
          )
          const ordered =
            byHeader.every((key) => key !== undefined) && headers.length > 0
              ? (byHeader as string[])
              : keys
          return ordered.map((key) => flattenToText(record[key], german) ?? '')
        }
        return [flattenToText(row, german) ?? '']
      })
      // A row without any text says nothing and is not a row; a short row gets empty cells
      // (the spec allows an empty cell), a long one is left for the validator to name.
      .filter((row) => row.some((cell) => cell.trim() !== ''))
      .map((row) => (row.length < width ? [...row, ...Array(width - row.length).fill('')] : row))
    if (JSON.stringify(rows) !== JSON.stringify(slide.rows)) set('rows', rows)
  }
  if (Array.isArray(slide.metrics)) {
    const metrics = slide.metrics.map((metric) => {
      if (!metric || typeof metric !== 'object') return metric
      const record = metric as Record<string, unknown>
      return {
        label: flattenToText(record.label ?? record.name ?? record.title, german) ?? '',
        value: flattenToText(record.value ?? record.figure ?? record.amount, german) ?? '',
      }
    })
    if (JSON.stringify(metrics) !== JSON.stringify(slide.metrics)) set('metrics', metrics)
  }
  return { slide, changed }
}
