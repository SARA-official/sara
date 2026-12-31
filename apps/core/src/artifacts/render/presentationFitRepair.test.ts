import { describe, expect, it } from 'vitest'
import type { PresentationSlide, PresentationSpec } from './presentationSpec'
import {
  PRESENTATION_FIT_SPLIT_ROUNDS,
  continuationTitle,
  repairOverflowingSlides,
  sentenceCutPoints,
  splitSlide,
  splitTextAtSentences,
} from './presentationFitRepair'

/**
 * The deterministic half of the fit gate: what a slide that does not fit becomes, decided WITHOUT
 * a browser. `repairOverflowingSlides` takes its measurement as an argument, so the rule below is
 * the whole test oracle — one slide is too full when a zone passes the length the capacity probes
 * themselves top out at (bullets 160, body 200, table cell 60) or when a table carries more rows
 * than the source contract allows on one slide.
 *
 * The deck shapes are the STRUCTURE of a deck that ended a live chat run (Demo, run `5ecd11ef`,
 * 2026-10-10): element kinds, element counts and element sizes, read from the step row's
 * `input_json` and reduced to six slides. Every word in here is invented; none of it is quoted.
 */

/** The capacity probe ladders' own top values (`presentationFitRepair.capacityProbes`). */
const MAX_BULLET_CHARS = 160
const MAX_BODY_CHARS = 200
const MAX_TABLE_CELL_CHARS = 60
const MAX_TABLE_ROWS = 5

function slideOverflows(slide: PresentationSlide): boolean {
  if (slide.layout === 'table') {
    const rows = slide.rows ?? []
    return (
      rows.length > MAX_TABLE_ROWS ||
      rows.some((row) => row.some((cell) => cell.length > MAX_TABLE_CELL_CHARS))
    )
  }
  const bullets = (slide.bullets ?? []).reduce((total, bullet) => total + bullet.length, 0)
  return bullets > MAX_BULLET_CHARS || (slide.body?.length ?? 0) > MAX_BODY_CHARS
}

const measure = async (deck: PresentationSpec): Promise<number[]> =>
  deck.slides.flatMap((slide, index) => (slideOverflows(slide) ? [index] : []))

const spec = (slides: PresentationSlide[]): PresentationSpec => ({
  schema: 'presentation.v1',
  slides,
})

/** Six bullets of 41–59 characters — the shape of the deck's second slide. */
const SIX_SHORT_BULLETS = [
  'Die Öffnungszeiten wurden im Herbst einheitlich neu gefasst',
  'Besucherinnen kommen häufiger am Vormittag in das Haus',
  'Die Anmeldung dauert jetzt wenige Minuten',
  'Kinder und Jugendliche nutzen die Medien deutlich mehr',
  'Das Team beantwortet Anfragen am selben Tag',
  'Die digitale Ausleihe wächst stärker als der Bestand',
]

/** Three bullets of 168, 173 and 128 characters — the shape that ended the run. */
const THREE_LONG_BULLETS = [
  'Die Stadtbücherei öffnet montags schon um sieben Uhr. Zwei Mitarbeitende teilen sich die frühe Schicht. Die Ausleihe läuft abends bis zwanzig Uhr weiter, auch freitags.',
  'Im zweiten Quartal wurden vierzehntausend Medien ausgeliehen. Das sind zwölf Prozent mehr als im Vorjahr. Die meisten Anfragen kamen aus den Stadtteilen Nord, Ost und Mitte.',
  'Der Umbau des Lesesaals beginnt im März. Sechs Wochen lang bleibt der Saal geschlossen. Die Rückgabe läuft in dieser Zeit weiter.',
]

/** Seven bullets of 74–93 characters — the shape of the deck's last slide. */
const SEVEN_MEDIUM_BULLETS = [
  'Die Zweigstelle Nord bleibt am Samstag geschlossen, der Rückgabeautomat ist weiter in Betrieb',
  'Für Schulen gibt es feste Führungen am Vormittag, die Anmeldung läuft über das Büro',
  'Der Etat für neue Medien steigt im kommenden Jahr um einen kleinen einstelligen Betrag',
  'Die Selbstverbuchung wurde in beiden Häusern getestet und wird jetzt schrittweise eingeführt',
  'Das Team sucht zwei Personen für den Spätdienst, die Ausschreibung läuft bis Ende des Monats',
  'Die Statistik wird künftig monatlich statt quartalsweise an das Amt übermittelt',
  'Für die Barrierefreiheit werden der Eingang und die Beschilderung erneuert',
]

const TABLE_ROWS: string[][] = [
  ['Erstes Quartal', '12.400 Medien', '24 Prozent'],
  ['Zweites Quartal', '14.010 Medien', '27 Prozent'],
  ['Drittes Quartal', '11.880 Medien', '23 Prozent'],
  ['Viertes Quartal', '13.240 Medien', '26 Prozent'],
  ['Gesamtjahr', '51.530 Medien', '100 Prozent'],
  ['Vorjahr gesamt', '45.900 Medien', 'Vergleich'],
]

/** The reduced deck: same element kinds, same element counts, same size band as the live one. */
function slideTwelveShapedDeck(): PresentationSpec {
  return spec([
    {
      layout: 'title',
      title: 'Jahresbericht der Stadtbücherei',
      body: 'Zahlen und Vorhaben aus dem laufenden Jahr, zusammengefasst für den Ausschuss.',
      notes:
        'Begrüßung, dann die Zahlen des zweiten Quartals, danach die Vorhaben und der Ausblick auf das kommende Jahr.',
    },
    { layout: 'bullets', title: 'Was sich im Betrieb geändert hat', bullets: SIX_SHORT_BULLETS },
    {
      layout: 'table',
      title: 'Ausleihe nach Quartal und Haus',
      headers: ['Zeitraum', 'Menge', 'Anteil'],
      rows: TABLE_ROWS,
    },
    {
      layout: 'split',
      title: 'Rückblick und Ausblick im Vergleich',
      body: [
        'Im laufenden Jahr lag der Schwerpunkt auf den Öffnungszeiten.',
        'Im kommenden Jahr liegt er auf dem Umbau und der Barrierefreiheit.',
        'Beide Vorhaben sind im Etat abgebildet.',
      ].join('\n'),
      bullets: [
        'Montag früher offen',
        'kurz',
        'Dienstag wie bisher',
        'kurz',
        'Mittwoch länger',
        'neu',
        'Donnerstag früher',
        'kurz',
        'kurz',
        'Freitag neu',
      ],
    },
    // The slide that ended the run: three bullets, two of them longer than a whole slide.
    { layout: 'bullets', title: 'Auffälligkeiten im zweiten Quartal', bullets: THREE_LONG_BULLETS },
    { layout: 'bullets', title: 'Vorhaben für das nächste Jahr', bullets: SEVEN_MEDIUM_BULLETS },
  ])
}

function allBullets(deck: PresentationSpec): string[] {
  return deck.slides.flatMap((slide) => slide.bullets ?? [])
}

/** Every sentence of every text, in order — the losslessness and order oracle. */
function sentencesOf(texts: readonly string[]): string[] {
  return texts.flatMap((text) =>
    text
      .split(/(?<=[.!?])\s+/)
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence !== '')
  )
}

describe('splitTextAtSentences', () => {
  it('cuts at the sentence boundary nearest the middle and loses no word', () => {
    const text =
      'Der erste Satz steht hier. Der zweite Satz folgt danach. Der dritte Satz schließt ab.'
    const parts = splitTextAtSentences(text)!

    expect(parts).not.toBeNull()
    // The cut is lossless: only the separating whitespace at the cut is dropped.
    expect(parts.join(' ')).toBe(text)
    expect(parts.every((part) => part.endsWith('.') || part.endsWith('!'))).toBe(true)
  })

  it('answers null for a text with no sentence boundary — the indivisible element', () => {
    expect(splitTextAtSentences('x'.repeat(800))).toBeNull()
    expect(splitTextAtSentences('Ein einziger Satz ohne Punkt am Ende')).toBeNull()
    expect(sentenceCutPoints('Ein Satz. Noch ein Satz.')).toEqual([9])
  })

  it('answers null when a boundary would leave one side empty', () => {
    expect(splitTextAtSentences('Kurzer Satz. ')).toBeNull()
  })

  it('reads an abbreviation dot as a boundary, which the lossless cut makes harmless', () => {
    const text = 'Die Regel gilt z. B. für Ausnahmen. Der zweite Satz folgt.'
    const parts = splitTextAtSentences(text)!

    expect(parts.join(' ')).toBe(text)
  })
})

describe('splitSlide on one oversized element', () => {
  it('continues a single long bullet at sentence boundaries', () => {
    const parts = splitSlide(
      { layout: 'bullets', title: 'Auffälligkeiten', bullets: [THREE_LONG_BULLETS[0]!] },
      true
    )!

    expect(parts).not.toBeNull()
    expect(parts.map((slide) => slide.title)).toEqual([
      'Auffälligkeiten',
      'Auffälligkeiten (Fortsetzung)',
    ])
    // Both halves fit the budget the whole bullet did not, and together they are the whole bullet.
    expect(
      parts.flatMap((slide) => slide.bullets!).every((bullet) => bullet.length <= MAX_BULLET_CHARS)
    ).toBe(true)
    expect(parts.flatMap((slide) => slide.bullets!).join(' ')).toBe(THREE_LONG_BULLETS[0])
  })

  it('continues a body paragraph at sentence boundaries, on the layouts where a body alone is a slide', () => {
    const body = [
      'Der Schwerpunkt lag auf den Öffnungszeiten.',
      'Der Umbau folgt im kommenden Jahr.',
      'Beide Vorhaben sind im Etat abgebildet.',
    ].join(' ')
    const parts = splitSlide({ layout: 'title', title: 'Bericht', body }, true)!

    expect(parts.map((slide) => slide.body).join(' ')).toBe(body)
    expect(parts[1]!.title).toBe(continuationTitle('Bericht', true))
    // A `split` slide's bullets stay with the pane they already filled.
    const split = splitSlide(
      { layout: 'split', title: 'Vergleich', body, bullets: ['Links'] },
      true
    )!
    expect(split[0]!.bullets).toEqual(['Links'])
    expect(split[1]!.bullets).toBeUndefined()
    expect(split.map((slide) => slide.body).join(' ')).toBe(body)
  })

  it('never continues a layout that a body alone cannot fill', () => {
    const body = 'Der erste Satz steht hier. Der zweite Satz folgt danach.'
    // A `bullets` slide must carry at least one bullet on every slide, and a `figure`
    // continuation would draw the same picture twice.
    expect(
      splitSlide({ layout: 'bullets', title: 'Punkte', body, bullets: ['Ein Punkt'] }, true)
    ).toBeNull()
    expect(
      splitSlide(
        {
          layout: 'figure',
          title: 'Bild',
          body,
          figure: {
            artifact_ref: 'art_aaaaaaaaaaaaaaaaaaaaaa',
            revision_ref: '11111111-1111-4111-8111-111111111111',
            format: 'png',
          },
        },
        true
      )
    ).toBeNull()
  })

  it('leaves a single oversized table cell to the model — a row is not divisible', () => {
    expect(
      splitSlide(
        { layout: 'table', title: 'Eine Zeile', headers: ['A'], rows: [['x'.repeat(400)]] },
        true
      )
    ).toBeNull()
  })
})

describe('the slide-12 shape of the live run', () => {
  it('(a) is repaired deterministically: the deck fits, the order and every word survive', async () => {
    const authored = slideTwelveShapedDeck()

    // The shape that used to be terminal: slide 5 (1-based) holds three bullets, two of them
    // longer than a whole slide, so halving ends on a single bullet with "nothing left to move".
    expect(await measure(authored)).toEqual([1, 2, 4, 5])

    const result = await repairOverflowingSlides({ spec: authored, measure, german: true })

    expect(result.unresolved).toEqual([])
    expect(result.overflowing_at_first).toEqual([2, 3, 5, 6])
    expect(result.continuation_slides).toBeGreaterThan(0)
    // The repair terminated inside its own round bound rather than running it out.
    expect(result.spec.slides.every((slide) => !slideOverflows(slide))).toBe(true)

    // ORDER IS THE ARRAY INDEX (presentationSpec header): every authored sentence survives, in the
    // order it was authored, spread over the continuation slides.
    expect(sentencesOf(allBullets(result.spec))).toEqual(sentencesOf(allBullets(authored)))
    expect(
      result.spec.slides.filter((slide) => slide.layout === 'table').flatMap((slide) => slide.rows!)
    ).toEqual(TABLE_ROWS)

    // Whole-row and whole-bullet moves keep their German continuation titles, and a continued
    // table repeats its headers so the continuation is readable on its own.
    const continuations = result.spec.slides.filter((slide) =>
      slide.title.endsWith(' (Fortsetzung)')
    )
    expect(continuations).toHaveLength(result.continuation_slides)
    const tables = result.spec.slides.filter((slide) => slide.layout === 'table')
    expect(tables.length).toBeGreaterThan(1)
    expect(tables.every((slide) => slide.headers!.join() === 'Zeitraum,Menge,Anteil')).toBe(true)
    // Notes stay with the slide the content came from.
    expect(result.spec.slides[0]!.notes).toBeDefined()
    expect(continuations.every((slide) => slide.notes === undefined)).toBe(true)
  })

  it('(a) would have been terminal without the sentence split', () => {
    // The exact state the live run reached: one bullet of 168 characters alone on a slide. Before
    // the sentence split, `splitSlide` answered null here and the tool refused the whole deck.
    const isolated: PresentationSlide = {
      layout: 'bullets',
      title: 'Auffälligkeiten',
      bullets: [THREE_LONG_BULLETS[0]!],
    }

    expect(slideOverflows(isolated)).toBe(true)
    expect(splitSlide(isolated, true)).not.toBeNull()
    expect(
      splitSlide({ layout: 'bullets', title: 'Auffälligkeiten', bullets: ['x'.repeat(400)] }, true)
    ).toBeNull()
  })

  it('(b) reports an indivisible element with its slide number instead of cutting it', async () => {
    const oneSentence =
      'Ein einziger Satz ohne weitere Satzgrenze mit ' +
      'x'.repeat(300) +
      ' viel zu lang für eine Folie ist'
    const oneCell = 'y'.repeat(400)
    const result = await repairOverflowingSlides({
      spec: spec([
        { layout: 'title', title: 'Bericht' },
        { layout: 'bullets', title: 'Ein Satz', bullets: [oneSentence] },
        { layout: 'table', title: 'Eine Zelle', headers: ['Spalte'], rows: [[oneCell]] },
      ]),
      measure,
      german: true,
    })

    // 1-based slide numbers, nothing moved, nothing cut.
    expect(result.unresolved).toEqual([2, 3])
    expect(result.continuation_slides).toBe(0)
    expect(result.spec.slides[1]!.bullets).toEqual([oneSentence])
    expect(result.spec.slides[2]!.rows).toEqual([[oneCell]])
  })

  it('stays inside its round bound and never grows a deck past the slide limit', async () => {
    const result = await repairOverflowingSlides({
      spec: slideTwelveShapedDeck(),
      measure,
      german: true,
      maxSlides: 7,
    })

    expect(result.spec.slides).toHaveLength(7)
    expect(result.unresolved.length).toBeGreaterThan(0)
    // Bounded work: one measurement per round plus the first one.
    expect(PRESENTATION_FIT_SPLIT_ROUNDS).toBe(8)
    // No word was dropped to make the deck fit the limit.
    expect(sentencesOf(allBullets(result.spec))).toEqual(
      sentencesOf(allBullets(slideTwelveShapedDeck()))
    )
  })
})

// BOX5 excerpts never turn an indivisible number, identifier or code word into another value.
describe('deterministic bounded field excerpts', () => {
  it('prefers a clause and preserves a complete value; an oversized token becomes only an explicit omission marker', async () => {
    const { presentationTextExcerpt, condenseOverflowingSlides } = await import('./presentationFitRepair')
    expect(presentationTextExcerpt('Budget 1000000 EUR. Details follow here.', 24)).toBe('Budget 1000000 EUR.…')
    expect(presentationTextExcerpt('100000000000000000000000000000', 10)).toBe('…')
    const original = { layout: 'table' as const, title: 'Budget', headers: ['Value'], rows: [['100000000000000000000000000000']], notes: 'Original source citation' }
    const result = await condenseOverflowingSlides({ spec: spec([original]), german: false,
      measure: async (deck) => deck.slides.flatMap((slide, index) => slide.rows?.some((row) => row.some((cell) => cell.length > 10)) ? [index] : []),
    })
    expect(result.spec.slides[0]!.rows).toEqual([['…']])
    expect(result.spec.slides[0]!.notes).toBe(original.notes)
    expect(result.condensed_content.join()).toContain(JSON.stringify(original.rows[0]![0]))
    expect(result.condensed_content.join()).toContain('field rows.0.0')
  })
})

describe('BOX7 lossless continuation before excerpts', () => {
  it('continues a long single table cell at clauses and repeats the original nonempty context', async () => {
    const text = 'Approved budget 1000000 EUR; Anna sends the report; the deadline is 20 October'
    const result = await repairOverflowingSlides({ spec: spec([
      { layout: 'table', title: 'Decision', headers: ['Detail', 'Owner'], rows: [[text, 'Anna']] },
    ]), german: false, measure: async (deck) => deck.slides.flatMap((slide, index) =>
      slide.rows?.some((row) => row.some((cell) => cell.length > 32)) ? [index] : []) })
    expect(result.unresolved).toEqual([])
    expect(result.spec.slides.flatMap((slide) => slide.rows!.map((row) => row[0]!)).join(' ')).toBe(text)
    expect(result.spec.slides.flatMap((slide) => slide.rows!.map((row) => row[1]!))).toEqual(Array(result.spec.slides.length).fill('Anna'))
    expect(result.spec.slides.every((slide) => slide.headers!.join('|') === 'Detail|Owner')).toBe(true)
  })

  it('continues over-bound column counts without dropping a header or row cell', () => {
    const headers = Array.from({ length: 8 }, (_, index) => `Column ${index + 1}`)
    const rows = [headers.map((_, index) => `Value ${index + 1}`)]
    const continued = splitSlide({ layout: 'table', title: 'Data', headers, rows }, false)!
    expect(continued.flatMap((slide) => slide.headers!)).toEqual(headers)
    expect(continued.flatMap((slide) => slide.rows![0]!)).toEqual(rows[0])
    expect(continued.every((slide) => slide.rows![0]!.length === slide.headers!.length)).toBe(true)
  })
})
