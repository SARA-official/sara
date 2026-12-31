import {
  PRESENTATION_MAX_SLIDES,
  PRESENTATION_MAX_TABLE_HEADERS,
  PRESENTATION_MAX_TITLE_CHARS,
  PRESENTATION_MAX_BODY_CHARS,
  PRESENTATION_MAX_BULLET_CHARS,
  type PresentationSlide,
  type PresentationSpec,
} from './presentationSpec'

/**
 * Whether a deck fits its slides — decided by the renderer's own measurement, before an artifact
 * exists — and what is done when it does not.
 *
 * Neutral on purpose: two callers use it and must not drift apart. The "Audio → Präsentation" job
 * measures and repairs before it creates its artifact, and `artifact_create` (the chat tool a
 * presentation SARA wrote from pasted text arrives through) does the same before it stores the
 * model's spec — a deck that does not fit is refused by the renderer's own
 * `settled-print-dom-fit` validator, so storing one creates an artifact that can never render.
 * `services/audio-presentation/audioPresentationFit.ts` re-exports this module unchanged.
 *
 * 1. `repairOverflowingSlides`: a slide that does not fit is continued on further slides
 *    ("… (Fortsetzung)") by moving whole rows, bullets or cards. Text is never cut and nothing is
 *    made smaller. When no WHOLE element is left to move, one oversized element that is itself
 *    divisible is still continued: a single bullet, body paragraph or table cell at sentence or
 *    clause boundaries; tables continue by rows with their headers repeated. Only a truly
 *    indivisible element with no sentence or clause boundary is reported, so the model
 *    can be asked once. An overlong title is split losslessly at a measured clause boundary, and
 *    only a single overlong word is hyphenated.
 * 2. `measureCapacity`: the numbers the outline request tells the model up front (how many
 *    bullets, table rows and characters fit THIS template) come from the same measurement, taken
 *    on probe slides — no hand-written limits.
 */

/** The measurement: for one deck, the 0-based indices of the slides that do not fit. */
export type FitMeasure = (spec: PresentationSpec) => Promise<number[]>
/** The same for several decks with one browser. */
export type FitMeasureMany = (specs: PresentationSpec[]) => Promise<number[][]>

/** Rounds of "move content to a continuation slide, measure again" per deck. */
export const PRESENTATION_FIT_SPLIT_ROUNDS = 8

export function continuationTitle(title: string, german: boolean): string {
  const suffix = german ? ' (Fortsetzung)' : ' (continued)'
  return title.endsWith(suffix) ? title : `${title}${suffix}`
}

function halves<T>(items: readonly T[]): [T[], T[]] {
  const cut = Math.ceil(items.length / 2)
  return [items.slice(0, cut), items.slice(cut)]
}

/**
 * The sentence boundaries of one text: each index directly AFTER a `.`/`!`/`?` that is followed by
 * whitespace and by more content. German and English business prose both end sentences that way.
 * A dot inside an abbreviation ("z. B.", "u. a.") is read as a boundary too; that is accepted
 * because the cut is lossless and only decides where a continuation slide starts, never what it
 * says.
 */
export function sentenceCutPoints(text: string): number[] {
  const points: number[] = []
  for (let index = 0; index + 1 < text.length; index += 1) {
    const character = text[index]
    if (character !== '.' && character !== '!' && character !== '?') continue
    if (!/\s/.test(text[index + 1]!)) continue
    if (text.slice(index + 1).trim() === '') continue
    points.push(index + 1)
  }
  return points
}

/**
 * One oversized text as two, cut at the sentence boundary nearest its middle — or `null` when the
 * text holds no boundary at all.
 *
 * `null` is the whole point of the function: a single sentence larger than a slide is indivisible,
 * and only then does content go back to the model instead of onto a continuation slide. The cut
 * loses no character of content — the two parts are the original text with only the separating
 * whitespace at the cut dropped, which is what makes a continued bullet read as two bullets and
 * not as a torn sentence.
 */
export function splitTextAtSentences(text: string): [string, string] | null {
  const points = sentenceCutPoints(text)
  if (points.length === 0) return null
  const middle = text.length / 2
  let cut = points[0]!
  for (const point of points) {
    if (Math.abs(point - middle) < Math.abs(cut - middle)) cut = point
  }
  const first = text.slice(0, cut).trimEnd()
  const second = text.slice(cut).trimStart()
  if (first === '' || second === '') return null
  return [first, second]
}

/** Continue a sentence with several clauses without losing any word or value. */
function splitTextAtClauses(text: string): [string, string] | null {
  const points = titleClauseCutPoints(text).sort((a, b) =>
    Math.abs(a - text.length / 2) - Math.abs(b - text.length / 2))
  for (const cut of points) {
    const parts = splitTitleAt(text, cut)
    if (parts) return parts
  }
  return null
}

/**
 * Candidate lossless title cuts at clause boundaries. The returned index is immediately before
 * the conjunction, or after punctuation, so the next text zone can carry the complete remainder.
 */
export function titleClauseCutPoints(text: string): number[] {
  const points = new Set<number>()
  const conjunction = /\s+(?=(?:und|oder|aber|wobei|weil|damit|sowie|and|or|but|while|because|which|that|what)\b)/giu
  for (const match of text.matchAll(conjunction)) {
    if (match.index !== undefined && match.index > 0) points.add(match.index)
  }
  const punctuation = /[,;:—–]\s+/gu
  for (const match of text.matchAll(punctuation)) {
    if (match.index !== undefined) points.add(match.index + match[0].length)
  }
  return [...points].sort((a, b) => b - a)
}

function splitTitleAt(text: string, cut: number): [string, string] | null {
  const first = text.slice(0, cut).trimEnd()
  const second = text.slice(cut).trimStart()
  return first && second ? [first, second] : null
}

function titleSplitCandidates(slide: PresentationSlide): PresentationSlide[][] {
  const candidates: PresentationSlide[][] = []
  const clauseCuts = titleClauseCutPoints(slide.title)
  const wordCuts = [...slide.title.matchAll(/\s+/gu)]
    .map((match) => match.index)
    .filter((index): index is number => index !== undefined && index > 0)
    .sort((a, b) => b - a)
  // Prefer measured clause boundaries; plain word boundaries are the lossless fallback for a
  // heading with no clause marker, so a multiword title never becomes an indivisible element.
  for (const cut of [...clauseCuts, ...wordCuts.filter((cut) => !clauseCuts.includes(cut))]) {
    const parts = splitTitleAt(slide.title, cut)
    if (!parts) continue
    const [title, remainder] = parts
    if (slide.layout === 'title') {
      candidates.push([
        { ...slide, title, body: [remainder, slide.body].filter(Boolean).join(' ') },
      ])
    } else if (slide.layout === 'table' || slide.layout === 'metrics') {
      // After the existing table/metric heading zone is measured at its configured font sizes,
      // this is the last resort: the data slide keeps a fitting heading prefix and a title slide
      // carries the complete original heading across its title and subtitle zones. Its citations
      // are copied verbatim when present; an absent note remains absent and no provenance is invented.
      const { headers: _headers, rows: _rows, metrics: _metrics, ...provenance } = slide
      candidates.push([
        { ...provenance, layout: 'title', title, body: remainder },
        { ...slide, title },
      ])
    } else if (slide.body !== undefined || slide.layout === 'figure' || slide.layout === 'split') {
      candidates.push([
        { ...slide, title, body: [remainder, slide.body].filter(Boolean).join(' ') },
      ])
    } else if (slide.bullets?.length) {
      candidates.push([
        { ...slide, title, bullets: [`${remainder} ${slide.bullets[0]}`, ...slide.bullets.slice(1)] },
      ])
    }
  }
  return candidates
}

function hyphenatedTitleCandidates(slide: PresentationSlide): PresentationSlide[][] {
  if (/\s/.test(slide.title)) return []
  const candidates: PresentationSlide[][] = []
  // A soft hyphen is invisible unless the renderer needs a line break; the letters remain in
  // order and the displayed hyphen makes the word break explicit.
  const middle = slide.title.length / 2
  const breakPoints = Array.from({ length: Math.max(0, slide.title.length - 3) }, (_, index) => index + 2)
    .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle))
  for (const at of breakPoints) {
    const title = `${slide.title.slice(0, at)}\u00ad${slide.title.slice(at)}`
    candidates.push([{ ...slide, title }])
  }
  return candidates
}

/**
 * Keep the slide's real layout/title but reduce its rendered content to the smallest valid
 * payload. This distinguishes a title that cannot fit in its own zone from a slide that only
 * overflows because its body/data is too large. Without this check, a shorter heading can
 * accidentally make body overflow disappear and bypass the established content continuation.
 */
function titleFitProbe(slide: PresentationSlide): PresentationSlide {
  switch (slide.layout) {
    case 'title':
      return { layout: 'title', title: slide.title }
    case 'bullets':
      return { layout: 'bullets', title: slide.title, bullets: ['x'] }
    case 'figure':
      return {
        layout: 'figure',
        title: slide.title,
        figure: {
          artifact_ref: 'art_aaaaaaaaaaaaaaaaaaaaaa',
          revision_ref: '00000000-0000-4000-8000-000000000000',
          format: 'png',
        },
      }
    case 'split':
      return { layout: 'split', title: slide.title, body: 'x' }
    case 'table':
      return {
        layout: 'table',
        title: slide.title,
        headers: slide.headers!.map(() => 'x'),
        rows: [slide.headers!.map(() => 'x')],
      }
    case 'metrics':
      return {
        layout: 'metrics',
        title: slide.title,
        metrics: [{ label: 'x', value: 'x' }],
      }
  }
}

async function titleOverflowsByItself(input: {
  spec: PresentationSpec
  slides: PresentationSlide[]
  index: number
  measure: FitMeasure
}): Promise<boolean> {
  const probeSlides = [...input.slides]
  probeSlides[input.index] = titleFitProbe(probeSlides[input.index]!)
  const overflowing = await input.measure({ ...input.spec, slides: probeSlides })
  return overflowing.includes(input.index)
}

async function repairOversizedTitle(input: {
  spec: PresentationSpec
  slides: PresentationSlide[]
  index: number
  measure: FitMeasure
  maxSlides: number
}): Promise<{ slides: PresentationSlide[]; added: number } | null> {
  const slide = input.slides[input.index]!
  const alternatives = [
    ...titleSplitCandidates(slide),
    ...hyphenatedTitleCandidates(slide),
  ]
  for (const replacement of alternatives) {
    const candidateSlides = [
      ...input.slides.slice(0, input.index),
      ...replacement,
      ...input.slides.slice(input.index + 1),
    ]
    if (candidateSlides.length > input.maxSlides) continue
    const candidateTitleProbe = [...candidateSlides]
    candidateTitleProbe[input.index] = titleFitProbe(candidateTitleProbe[input.index]!)
    const overflow = await input.measure({ ...input.spec, slides: candidateTitleProbe })
    if (!overflow.includes(input.index)) {
      return { slides: candidateSlides, added: replacement.length - 1 }
    }
  }
  return null
}

/** Two slides for one that does not fit, or `null` when it has nothing that can be moved. */
export function splitSlide(
  slide: PresentationSlide,
  german: boolean
): [PresentationSlide, PresentationSlide] | null {
  const title = continuationTitle(slide.title, german)
  if (title.length > PRESENTATION_MAX_TITLE_CHARS) return null
  // The continuation carries no notes: they belong to the slide the content came from.
  const { notes: _notes, ...rest } = slide
  if (slide.layout === 'table' && slide.headers && slide.rows &&
    slide.headers.length > PRESENTATION_MAX_TABLE_HEADERS) {
    const cut = Math.ceil(slide.headers.length / 2)
    return [
      { ...slide, headers: slide.headers.slice(0, cut), rows: slide.rows.map((row) => row.slice(0, cut)) },
      { ...rest, title, headers: slide.headers.slice(cut), rows: slide.rows.map((row) => row.slice(cut)) },
    ]
  }
  if (slide.layout === 'table' && slide.rows && slide.rows.length >= 2) {
    const [first, second] = halves(slide.rows)
    return [
      { ...slide, rows: first },
      { ...rest, title, rows: second },
    ]
  }
  if ((slide.layout === 'bullets' || slide.layout === 'split') && slide.bullets) {
    if (slide.bullets.length >= 2) {
      const [first, second] = halves(slide.bullets)
      const { body: _body, ...continued } = rest
      return [
        { ...slide, bullets: first },
        { ...continued, title, bullets: second },
      ]
    }
  }
  if (slide.layout === 'metrics' && slide.metrics && slide.metrics.length >= 2) {
    const [first, second] = halves(slide.metrics)
    return [
      { ...slide, metrics: first },
      { ...rest, title, metrics: second },
    ]
  }
  /*
   * No WHOLE element is left to move, but the slide may still hold ONE oversized element that is
   * itself divisible. Continuing it at sentence or clause boundaries keeps every word, so
   * "nothing is left to move" stays true only for a genuinely indivisible element. Those — and
   * only those — go back to the model.
   */
  if (slide.layout === 'table' && slide.rows?.length === 1) {
    // Continue the oversized cell losslessly, repeating the original other-column context.
    // The continuation heading identifies the repetition; no value is invented or blanked.
    // Prefer the longest divisible cell, then existing sentence/clause cuts before word cuts.
    const row = slide.rows[0]!
    const columns = row.map((text, column) => ({ text, column }))
      .sort((a, b) => b.text.length - a.text.length)
    for (const { text, column } of columns) {
      const wordCuts = [...text.matchAll(/\s+/gu)].map((match) => match.index!)
        .sort((a, b) => Math.abs(a - text.length / 2) - Math.abs(b - text.length / 2))
      const parts = splitTextAtSentences(text) ?? splitTextAtClauses(text)
        ?? (wordCuts[0] === undefined ? null : splitTitleAt(text, wordCuts[0]))
      if (!parts) continue
      return [
        { ...slide, rows: [row.map((cell, index) => index === column ? parts[0] : cell)] },
        { ...rest, title, rows: [row.map((cell, index) => index === column ? parts[1] : cell)] },
      ]
    }
  }
  if (slide.layout === 'metrics' && slide.metrics?.length === 1) {
    const metric = slide.metrics[0]!
    const parts = splitTextAtSentences(metric.value) ?? splitTextAtClauses(metric.value)
    if (parts) return [
      { ...slide, metrics: [{ ...metric, value: parts[0] }] },
      { ...rest, title, metrics: [{ ...metric, value: parts[1] }] },
    ]
  }
  if ((slide.layout === 'bullets' || slide.layout === 'split') && slide.bullets?.length === 1) {
    const parts = splitTextAtSentences(slide.bullets[0]!) ?? splitTextAtClauses(slide.bullets[0]!)
    if (parts) {
      // As in the whole-bullet move above: the body belongs to the slide the content came from.
      const { body: _body, ...continued } = rest
      return [
        { ...slide, bullets: [parts[0]] },
        { ...continued, title, bullets: [parts[1]] },
      ]
    }
  }
  if ((slide.layout === 'title' || slide.layout === 'split') && slide.body) {
    const parts = splitTextAtSentences(slide.body) ?? splitTextAtClauses(slide.body)
    if (parts) {
      /*
       * Only these two layouts: a `bullets` continuation must carry at least one bullet
       * (presentationSlideSchema), and a `figure` continuation would draw the same picture twice.
       * The bullets stay with the first part, whose pane they already filled.
       */
      const { bullets: _bullets, ...continued } = rest
      return [
        { ...slide, body: parts[0] },
        { ...continued, title, body: parts[1] },
      ]
    }
  }
  return null
}

export interface FitRepairResult {
  spec: PresentationSpec
  /** Slides (1-based, in the returned deck) that still do not fit and cannot be continued. */
  unresolved: number[]
  /** How many continuation slides were added. */
  continuation_slides: number
  /** Slides (1-based, in the deck that came in) that did not fit at first. */
  overflowing_at_first: number[]
}

export async function repairOverflowingSlides(input: {
  spec: PresentationSpec
  measure: FitMeasure
  german: boolean
  /** Upper bound for the deck after continuation slides were added. */
  maxSlides?: number
}): Promise<FitRepairResult> {
  const maxSlides = input.maxSlides ?? PRESENTATION_MAX_SLIDES
  let slides = [...input.spec.slides]
  let added = 0
  let overflowing = await input.measure({ ...input.spec, slides })
  const first = overflowing.map((index) => index + 1)
  /** Slides that could not be split; identity survives the index shifts of later rounds. */
  const stuck = new Set<PresentationSlide>()
  for (let round = 0; round < PRESENTATION_FIT_SPLIT_ROUNDS; round += 1) {
    const open = overflowing.filter((index) => !stuck.has(slides[index]!))
    if (open.length === 0) break
    const next: PresentationSlide[] = []
    let titleRepaired = false
    for (let index = 0; index < slides.length; index += 1) {
      const slide = slides[index]!
      if (!open.includes(index)) {
        next.push(slide)
        continue
      }
      const repairSlides = [...next, ...slides.slice(index)]
      const titleRepair = (await titleOverflowsByItself({
        spec: input.spec,
        slides: repairSlides,
        index: next.length,
        measure: input.measure,
      }))
        ? await repairOversizedTitle({
            spec: input.spec,
            slides: repairSlides,
            index: next.length,
            measure: input.measure,
            maxSlides,
          })
        : null
      if (titleRepair) {
        slides = titleRepair.slides
        added += titleRepair.added
        titleRepaired = true
        break
      }
      // The deck after this split: what is already placed, both parts, and the slides behind.
      const room = next.length + 2 + (slides.length - index - 1) <= maxSlides
      const parts = room ? splitSlide(slide, input.german) : null
      if (!parts) {
        stuck.add(slide)
        next.push(slide)
        continue
      }
      added += 1
      next.push(...parts)
    }
    if (titleRepaired) {
      overflowing = await input.measure({ ...input.spec, slides })
      continue
    }
    slides = next
    overflowing = await input.measure({ ...input.spec, slides })
  }
  return {
    spec: { ...input.spec, slides },
    unresolved: overflowing.map((index) => index + 1),
    continuation_slides: added,
    overflowing_at_first: first,
  }
}

/** Complete sentence/clause first; mark any remaining word/character excerpt explicitly. */
export function presentationTextExcerpt(text: string, limit: number): string {
  if (text.length <= limit) return text
  const room = Math.max(0, limit - 1)
  const clauses = [...text.matchAll(/[.!?;,:](?:\s+|$)|\n/gu)]
    .map((match) => match.index! + match[0].trimEnd().length).filter((cut) => cut <= room)
  const words = [...text.matchAll(/\s+/gu)].map((match) => match.index!).filter((cut) => cut <= room)
  return text.slice(0, clauses.at(-1) ?? words.at(-1) ?? 0).trimEnd() + '…'
}

/**
 * Last physical-fit pass for a deck, after model wording repair. No source
 * content is discarded: the original visible payload is returned verbatim for result disclosure
 * and also placed in speaker notes when their existing bound allows it. Visible excerpts are
 * marked with an ellipsis. The caller must disclose condensation and recheck factual coverage.
 */
export async function condenseOverflowingSlides(input: {
  spec: PresentationSpec
  measure: FitMeasure
  german: boolean
}): Promise<{ spec: PresentationSpec; unresolved: number[]; condensed_slides: number[]; condensed_content: string[] }> {
  const slides = [...input.spec.slides]
  const condensedSlides: number[] = []
  const condensedContent: string[] = []
  const overflowing = await input.measure({ ...input.spec, slides })
  for (const index of overflowing) {
    const original = slides[index]!
    // Try one field before the existing whole-slide measured excerpt. Other fields stay
    // intact; the complete original is retained only in result disclosure.
    const fields: Array<{ path: string; value: string; set: (slide: PresentationSlide, text: string) => PresentationSlide }> = [
      { path: 'title', value: original.title, set: (slide, title) => ({ ...slide, title }) },
      ...(original.body ? [{ path: 'body', value: original.body, set: (slide: PresentationSlide, body: string) => ({ ...slide, body }) }] : []),
      ...(original.bullets ?? []).map((value, i) => ({ path: `bullets.${i}`, value,
        set: (slide: PresentationSlide, text: string) => ({ ...slide, bullets: slide.bullets!.map((part, j) => j === i ? text : part) }) })),
      ...(original.headers ?? []).map((value, i) => ({ path: `headers.${i}`, value,
        set: (slide: PresentationSlide, text: string) => ({ ...slide, headers: slide.headers!.map((part, j) => j === i ? text : part) }) })),
      ...(original.rows ?? []).flatMap((row, r) => row.map((value, c) => ({ path: `rows.${r}.${c}`, value,
        set: (slide: PresentationSlide, text: string) => ({ ...slide, rows: slide.rows!.map((cells, i) => i === r ? cells.map((part, j) => j === c ? text : part) : cells) }) }))),
      ...(original.metrics ?? []).flatMap((metric, i) => (['label', 'value'] as const).map((key) => ({ path: `metrics.${i}.${key}`, value: metric[key],
        set: (slide: PresentationSlide, text: string) => ({ ...slide, metrics: slide.metrics!.map((item, j) => j === i ? { ...item, [key]: text } : item) }) }))),
    ]
    let fieldRepair: PresentationSlide | null = null
    for (const field of fields) {
      if (!field.value) continue
      const minimalText = presentationTextExcerpt(field.value, 1)
      const minimal = field.set(original, minimalText)
      const minimalTrial = [...slides]; minimalTrial[index] = minimal
      if ((await input.measure({ ...input.spec, slides: minimalTrial })).includes(index)) continue
      let low = 2, high = field.value.length - 1
      let best: PresentationSlide | null = minimal
      let bestText: string | null = minimalText
      while (low <= high) {
        const limit = Math.floor((low + high) / 2)
        const text = presentationTextExcerpt(field.value, limit)
        const proposal = field.set(original, text)
        const trial = [...slides]; trial[index] = proposal
        if (!(await input.measure({ ...input.spec, slides: trial })).includes(index)) {
          best = proposal; bestText = text; low = limit + 1
        } else high = limit - 1
      }
      if (best && bestText) {
        fieldRepair = best
        condensedContent.push(input.german
          ? `Folie ${index + 1}, Feld ${field.path}: von ${field.value.length} auf ${bestText.length} Zeichen als gemessener Auszug gekürzt. Vollständiger ursprünglicher Inhalt: ${JSON.stringify(field.value)}`
          : `Slide ${index + 1}, field ${field.path}: shortened from ${field.value.length} to ${bestText.length} characters as a measured excerpt. Complete original content: ${JSON.stringify(field.value)}`)
        break
      }
    }
    if (fieldRepair) {
      slides[index] = fieldRepair; condensedSlides.push(index + 1)
      continue
    }
    const { body, bullets, headers, rows, metrics, figure, ...base } = original
    const detail = JSON.stringify({ layout: original.layout, title: original.title,
      body, bullets, headers, rows, metrics, figure })
    const content = body ?? bullets?.[0] ?? rows?.[0]?.join(' | ')
      ?? metrics?.map((item) => `${item.label}: ${item.value}`).join('; ') ?? original.title
    const originalNote = original.notes ?? ''
    const completeNote = [originalNote, detail].filter(Boolean).join('\n\n')
    const notes = completeNote.length <= PRESENTATION_MAX_BODY_CHARS ? completeNote : original.notes
    const candidate = (title: string, text: string): PresentationSlide => figure
      ? { ...base, layout: 'figure', title, figure, body: text, notes }
      : original.layout === 'title' && index === 0
        ? { ...base, layout: 'title', title, body: text, notes }
        : { ...base, layout: 'bullets', title, bullets: [text], notes }
    const fits = async (slide: PresentationSlide) => {
      const proposal = [...slides]
      proposal[index] = slide
      return !(await input.measure({ ...input.spec, slides: proposal })).includes(index)
    }
    const longest = async (text: string, maxChars: number, make: (part: string) => PresentationSlide) => {
      const cuts = [...text.matchAll(/\s+/gu)].map((match) => match.index!)
        .filter((cut) => cut > 0 && cut + 1 <= maxChars)
      if (text.length <= maxChars) cuts.push(text.length)
      // If an indivisible word itself cannot fit, mark its measured excerpt explicitly too.
      const characterCuts: number[] = []
      if (!/\s/u.test(text)) {
        let at = 0
        for (const char of text) { at += char.length; if (at + 1 <= maxChars) characterCuts.push(at) }
      }
      for (const boundaries of [cuts, characterCuts]) {
        let low = 0, high = boundaries.length - 1
        let best: string | null = null
        while (low <= high) {
          const middle = Math.floor((low + high) / 2)
          const cut = boundaries[middle]!
          const part = cut < text.length ? presentationTextExcerpt(text, cut + 1) : text
          if (await fits(make(part))) { best = part; low = middle + 1 } else high = middle - 1
        }
        if (best !== null) return best
      }
      return null
    }
    const minimum = '…'
    const title = await longest(original.title, PRESENTATION_MAX_TITLE_CHARS,
      (part) => candidate(part, minimum))
    if (title === null) continue
    const text = await longest(content, figure || index === 0 && original.layout === 'title'
      ? PRESENTATION_MAX_BODY_CHARS : PRESENTATION_MAX_BULLET_CHARS,
      (part) => candidate(title, part))
    if (text === null) continue
    const condensed = candidate(title, text)
    if (!(await fits(condensed))) continue
    slides[index] = condensed
    condensedSlides.push(index + 1)
    condensedContent.push(input.german
      ? `Folie ${index + 1} „${original.title}“: Die sichtbare Darstellung wurde auf einen gemessenen Auszug verdichtet. Vollständiger ausgelagerter Inhalt: ${detail}${completeNote.length <= PRESENTATION_MAX_BODY_CHARS ? ' (auch in den Sprechernotizen)' : ' (vollständig in diesem Ergebnis, nicht zusätzlich in den begrenzten Sprechernotizen)'}.`
      : `Slide ${index + 1} “${original.title}”: visible content was condensed to a measured excerpt. Complete relocated content: ${detail}${completeNote.length <= PRESENTATION_MAX_BODY_CHARS ? ' (also in speaker notes)' : ' (complete in this result, not additionally in the bounded speaker notes)'}.`)
  }
  return { spec: { ...input.spec, slides },
    unresolved: (await input.measure({ ...input.spec, slides })).map((index) => index + 1),
    condensed_slides: condensedSlides, condensed_content: condensedContent }
}

// -----------------------------------------------------------------------------
// Capacity: measured on probe slides
// -----------------------------------------------------------------------------

const PROBE_WORDS = [
  'Projektstatus',
  'Lieferung',
  'Budget',
  'Entscheidung',
  'bis',
  'Verantwortung',
  'Kunde',
  'Termin',
  'offen',
  'Qualität',
  'und',
  'Maßnahme',
  'Umsatz',
  'Risiko',
  'im',
  'Lenkungskreis',
  'geprüft',
  'Woche',
  '2026',
  'Abstimmung',
]

/** Ordinary German business prose of exactly `length` characters (it wraps the way real text does). */
export function probeText(length: number, seed = 0): string {
  let text = ''
  for (let index = seed; text.length < length; index += 1) {
    text += (text ? ' ' : '') + PROBE_WORDS[index % PROBE_WORDS.length]
  }
  return text.slice(0, length).trimEnd().padEnd(length, 'n')
}

const TITLE_LENGTHS = [40, 60, 80, 100, 120] as const
const COVER_TITLE_LENGTHS = [20, 30, 40, 50, 60, 70, 80, 100, 120] as const
const LAYOUT_TITLE_LENGTHS = [20, 30, 40, 50, 60, 70, 80, 100, 120] as const
const BULLET_LENGTHS = [50, 100, 160] as const
const BULLET_COUNTS = [3, 4, 5, 6, 7, 8, 9, 10, 12] as const
const TABLE_COLUMNS = [2, 3, 4, 5, 6] as const
const TABLE_ROWS = [3, 5, 8] as const
const TABLE_CELL_LENGTHS = [15, 30, 60, 100] as const
const METRIC_VALUE_LENGTHS = [8, 14, 20, 30] as const
const BODY_LENGTHS = [100, 200, 400] as const

interface Probe {
  kind:
    | 'title'
    | 'cover_title'
    | 'table_title'
    | 'metrics_title'
    | 'bullets'
    | 'table'
    | 'metric_value'
    | 'cover_body'
    | 'split'
  a: number
  b: number
  c: number
  slide: PresentationSlide
}

function capacityProbes(): Probe[] {
  const probes: Probe[] = []
  for (const length of TITLE_LENGTHS) {
    probes.push({
      kind: 'title',
      a: length,
      b: 0,
      c: 0,
      slide: { layout: 'bullets', title: probeText(length), bullets: ['Punkt'] },
    })
  }
  for (const length of COVER_TITLE_LENGTHS) {
    probes.push({
      kind: 'cover_title',
      a: length,
      b: 0,
      c: 0,
      slide: { layout: 'title', title: probeText(length) },
    })
  }
  for (const length of LAYOUT_TITLE_LENGTHS) {
    probes.push({
      kind: 'table_title',
      a: length,
      b: 0,
      c: 0,
      slide: {
        layout: 'table',
        title: probeText(length),
        headers: ['Spalte'],
        rows: [['Wert']],
      },
    })
    probes.push({
      kind: 'metrics_title',
      a: length,
      b: 0,
      c: 0,
      slide: {
        layout: 'metrics',
        title: probeText(length),
        metrics: [{ label: 'Kennzahl', value: '12' }],
      },
    })
  }
  for (const length of BULLET_LENGTHS) {
    for (const count of BULLET_COUNTS) {
      probes.push({
        kind: 'bullets',
        a: length,
        b: count,
        c: 0,
        slide: {
          layout: 'bullets',
          title: 'Thema',
          bullets: Array.from({ length: count }, (_, index) => probeText(length, index)),
        },
      })
    }
  }
  for (const columns of TABLE_COLUMNS) {
    for (const rows of TABLE_ROWS) {
      for (const length of TABLE_CELL_LENGTHS) {
        probes.push({
          kind: 'table',
          a: columns,
          b: rows,
          c: length,
          slide: {
            layout: 'table',
            title: 'Thema',
            headers: Array.from({ length: columns }, (_, index) => `Spalte ${index + 1}`),
            rows: Array.from({ length: rows }, (_, row) =>
              Array.from({ length: columns }, (_, column) => probeText(length, row + column))
            ),
          },
        })
      }
    }
  }
  for (const length of METRIC_VALUE_LENGTHS) {
    probes.push({
      kind: 'metric_value',
      a: length,
      b: 0,
      c: 0,
      slide: {
        layout: 'metrics',
        title: 'Thema',
        metrics: [{ label: 'Kennzahl', value: probeText(length) }],
      },
    })
  }
  for (const length of BODY_LENGTHS) {
    probes.push({
      kind: 'cover_body',
      a: length,
      b: 0,
      c: 0,
      slide: { layout: 'title', title: 'Thema', body: probeText(length) },
    })
  }
  for (const count of [4, 6, 8, 10] as const) {
    probes.push({
      kind: 'split',
      a: count,
      b: 0,
      c: 0,
      slide: {
        layout: 'split',
        title: 'Thema',
        body: Array.from({ length: count }, (_, index) => probeText(30, index)).join('\n'),
        bullets: Array.from({ length: count }, (_, index) => probeText(30, index + 3)),
      },
    })
  }
  return probes
}

export interface MeasuredCapacity {
  /** Longest probed slide title that fits. */
  title_chars: number | null
  /** Longest probed heading that fits in the larger cover/title layout. */
  cover_title_chars: number | null
  /** Longest measured heading in the existing table title zone. */
  table_title_chars: number | null
  /** Longest measured heading in the existing metrics title zone. */
  metrics_title_chars: number | null
  /** For each bullet length: how many bullets of that length fit on one slide. */
  bullets: Array<{ chars: number; max_bullets: number | null }>
  /** For each column count and row count: the longest probed cell text that fits. */
  table: Array<{ columns: number; rows: number; cell_chars: number | null }>
  metric_value_chars: number | null
  cover_body_chars: number | null
  /** Lines per side of a `split` slide (about 30 characters each). */
  split_lines: number | null
}

function largest(values: number[]): number | null {
  return values.length > 0 ? Math.max(...values) : null
}

/** Measures the probe slides with the template's theme. About 100 slides, two decks, one browser. */
export async function measureCapacity(measure: FitMeasureMany): Promise<MeasuredCapacity> {
  const probes = capacityProbes()
  const decks: Probe[][] = []
  for (let at = 0; at < probes.length; at += PRESENTATION_MAX_SLIDES) {
    decks.push(probes.slice(at, at + PRESENTATION_MAX_SLIDES))
  }
  const results = await measure(
    decks.map((deck) => ({
      schema: 'presentation.v1' as const,
      slides: deck.map((probe) => probe.slide),
    }))
  )
  const fits = new Set<Probe>()
  decks.forEach((deck, deckIndex) => {
    const overflowing = new Set(results[deckIndex] ?? [])
    deck.forEach((probe, index) => {
      if (!overflowing.has(index)) fits.add(probe)
    })
  })
  const fitting = (kind: Probe['kind']) => probes.filter((probe) => probe.kind === kind && fits.has(probe))
  return {
    title_chars: largest(fitting('title').map((probe) => probe.a)),
    cover_title_chars: largest(fitting('cover_title').map((probe) => probe.a)),
    table_title_chars: largest(fitting('table_title').map((probe) => probe.a)),
    metrics_title_chars: largest(fitting('metrics_title').map((probe) => probe.a)),
    bullets: BULLET_LENGTHS.map((chars) => ({
      chars,
      max_bullets: largest(
        fitting('bullets')
          .filter((probe) => probe.a === chars)
          .map((probe) => probe.b)
      ),
    })),
    table: TABLE_COLUMNS.flatMap((columns) =>
      TABLE_ROWS.map((rows) => ({
        columns,
        rows,
        cell_chars: largest(
          fitting('table')
            .filter((probe) => probe.a === columns && probe.b === rows)
            .map((probe) => probe.c)
        ),
      }))
    ),
    metric_value_chars: largest(fitting('metric_value').map((probe) => probe.a)),
    cover_body_chars: largest(fitting('cover_body').map((probe) => probe.a)),
    split_lines: largest(fitting('split').map((probe) => probe.a)),
  }
}

/** The measured numbers as the paragraph the outline request carries. */
export function capacityInstruction(
  capacity: MeasuredCapacity,
  mode: 'fixed' | 'fit' = 'fixed'
): string {
  const lines: string[] = [
    mode === 'fit'
      ? "Measured capacity of this template (its text size adapts between the template's minimum and maximum; the numbers below are measured at the size this template resolves, and content beyond them does not fit a slide):"
      : 'Measured capacity of this template (text is set at a fixed size and never shrunk; content beyond these numbers does not fit a slide):',
  ]
  if (capacity.title_chars !== null)
    lines.push(`- Slide title: at most ${capacity.title_chars} characters.`)
  if (capacity.cover_title_chars !== null)
    lines.push(`- Title-slide heading: at most ${capacity.cover_title_chars} characters.`)
  if (capacity.table_title_chars !== null)
    lines.push(`- Table heading: at most ${capacity.table_title_chars} characters in its existing measured title zone.`)
  if (capacity.metrics_title_chars !== null)
    lines.push(`- Metrics heading: at most ${capacity.metrics_title_chars} characters in its existing measured title zone.`)
  const bullets = capacity.bullets.filter((entry) => entry.max_bullets !== null)
  if (bullets.length > 0) {
    lines.push(
      `- bullets: ${bullets
        .map((entry) => `up to ${entry.max_bullets} bullets of at most ${entry.chars} characters`)
        .join(', or ')}.`
    )
  }
  for (const columns of TABLE_COLUMNS) {
    const rows = capacity.table.filter((entry) => entry.columns === columns)
    const fitting = rows.filter((entry) => entry.cell_chars !== null)
    lines.push(
      fitting.length > 0
        ? `- table with ${columns} columns: ${fitting
            .map((entry) => `${entry.rows} rows with cells of at most ${entry.cell_chars} characters`)
            .join('; ')}.`
        : `- table with ${columns} columns: does not fit with ${TABLE_ROWS[0]} or more rows; use fewer columns.`
    )
  }
  if (capacity.split_lines !== null)
    lines.push(
      `- split: at most ${capacity.split_lines} short lines (about 30 characters) per side.`
    )
  if (capacity.metric_value_chars !== null)
    lines.push(`- metrics: a value of at most ${capacity.metric_value_chars} characters.`)
  if (capacity.cover_body_chars !== null)
    lines.push(`- title layout: a body of at most ${capacity.cover_body_chars} characters.`)
  lines.push(
    mode === 'fit'
      ? 'If a slide would use more than about four fifths of these numbers, say the same content in shorter words: tighter phrases, no dropped facts, no invented ones. If a heading still exceeds its layout limit, split it at a clause boundary: keep the first part as the heading and put the complete remainder at the start of the body or first bullet. For a table or metrics heading with no such text zone, keep its data unchanged and use a preceding title slide carrying the full heading. Continue other overflowing content on a further slide with the same title followed by " (Fortsetzung)" (German) or " (continued)" only when shorter wording still does not fit.'
      : 'If a heading exceeds its layout limit, split it at a clause boundary: keep the first part as the heading and put the complete remainder at the start of the body or first bullet. For a table or metrics heading with no such text zone, keep its data unchanged and use a preceding title slide carrying the full heading. When other content needs more than fits, continue it on a further slide with the same title followed by " (Fortsetzung)" (German) or " (continued)". Never shorten what was said to make it fit.'
  )
  return lines.join('\n')
}
