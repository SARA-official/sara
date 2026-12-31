import { describe, expect, it } from 'vitest'
import type { PresentationSpec } from '../../artifacts/render/presentationSpec'
import {
  capacityInstruction,
  continuationTitle,
  measureCapacity,
  probeText,
  repairOverflowingSlides,
  splitSlide,
} from './audioPresentationFit'

const spec = (slides: PresentationSpec['slides']): PresentationSpec => ({
  schema: 'presentation.v1',
  slides,
})

describe('slides that do not fit', () => {
  it('continues a table on a further slide: whole rows move, the headers stay, nothing is cut', async () => {
    const rows = Array.from({ length: 7 }, (_, index) => [`Zeile ${index + 1}`, 'x'.repeat(40)])
    const result = await repairOverflowingSlides({
      spec: spec([
        { layout: 'title', title: 'Start' },
        { layout: 'table', title: 'Aufgaben', headers: ['Was', 'Wer'], rows, notes: 'Quelle: …' },
      ]),
      // At most two rows fit.
      measure: async (deck) =>
        deck.slides.flatMap((slide, index) => ((slide.rows?.length ?? 0) > 2 ? [index] : [])),
      german: true,
    })
    expect(result.unresolved).toEqual([])
    expect(result.overflowing_at_first).toEqual([2])
    expect(result.continuation_slides).toBe(3)
    const tables = result.spec.slides.slice(1)
    expect(tables.map((slide) => slide.title)).toEqual([
      'Aufgaben',
      'Aufgaben (Fortsetzung)',
      'Aufgaben (Fortsetzung)',
      'Aufgaben (Fortsetzung)',
    ])
    expect(tables.every((slide) => slide.headers!.join() === 'Was,Wer')).toBe(true)
    expect(tables.flatMap((slide) => slide.rows!)).toEqual(rows)
    // The notes stay with the slide the content came from.
    expect(tables.map((slide) => slide.notes)).toEqual(['Quelle: …', undefined, undefined, undefined])
  })

  it('continues bullets, split panes and metric cards the same way', () => {
    const bullets = splitSlide(
      { layout: 'bullets', title: 'Punkte', body: 'Einleitung', bullets: ['a', 'b', 'c'] },
      false
    )!
    expect(bullets[0]).toMatchObject({ body: 'Einleitung', bullets: ['a', 'b'] })
    expect(bullets[1]).toEqual({ layout: 'bullets', title: 'Punkte (continued)', bullets: ['c'] })
    const split = splitSlide(
      { layout: 'split', title: 'Vergleich', body: 'links', bullets: ['r1', 'r2'] },
      true
    )!
    expect(split[1]).toEqual({ layout: 'split', title: 'Vergleich (Fortsetzung)', bullets: ['r2'] })
    const metrics = splitSlide(
      {
        layout: 'metrics',
        title: 'Zahlen',
        metrics: [
          { label: 'A', value: '1' },
          { label: 'B', value: '2' },
          { label: 'C', value: '3' },
        ],
      },
      true
    )!
    expect(metrics.map((slide) => slide.metrics!.length)).toEqual([2, 1])
    expect(continuationTitle('Zahlen (Fortsetzung)', true)).toBe('Zahlen (Fortsetzung)')
  })

  it('reports a slide that has nothing left to move instead of shortening it', async () => {
    const long = 'x'.repeat(800)
    const result = await repairOverflowingSlides({
      spec: spec([
        { layout: 'bullets', title: 'Ein Punkt', bullets: [long] },
        { layout: 'title', title: 'T'.repeat(200) },
        { layout: 'table', title: 'Eine Zeile', headers: ['A'], rows: [[long]] },
      ]),
      measure: async () => [0, 1, 2],
      german: true,
    })
    expect(result.unresolved).toEqual([1, 2, 3])
    expect(result.continuation_slides).toBe(0)
    expect(result.spec.slides[0]!.bullets).toEqual([long])
    expect(splitSlide({ layout: 'title', title: 'T', body: long }, true)).toBeNull()
  })

  it('uses a lossless word boundary when a multiword heading has no clause boundary', async () => {
    const title = 'Annual regional investment performance overview for the next planning cycle'
    const result = await repairOverflowingSlides({
      spec: spec([{ layout: 'title', title }]),
      measure: async (deck) =>
        deck.slides.flatMap((slide, index) => (slide.title.length > 36 ? [index] : [])),
      german: false,
    })
    expect(result.unresolved).toEqual([])
    const repaired = result.spec.slides[0]!
    expect(`${repaired.title} ${repaired.body}`.replace(/\s+/g, ' ')).toContain(title)
  })

  it('moves an overlong content heading remainder to the first bullet without replacing bullets', async () => {
    const title = 'A long heading for the project plan and the next reporting period'
    const originalBullets = ['Existing first item', 'Keep the second item']
    const notes = 'Source sentence S4 (00:00:30).'
    const result = await repairOverflowingSlides({
      spec: spec([{ layout: 'bullets', title, bullets: originalBullets, notes }]),
      measure: async (deck) =>
        deck.slides.flatMap((slide, index) => (slide.title.length > 30 ? [index] : [])),
      german: false,
    })
    expect(result.unresolved).toEqual([])
    const repaired = result.spec.slides[0]!
    expect(repaired.bullets?.[0]).toMatch(/Existing first item$/)
    expect(repaired.bullets?.[1]).toBe(originalBullets[1])
    expect(repaired.notes).toBe(notes)
    const titleRemainder = repaired.bullets![0]!.slice(0, -originalBullets[0]!.length).trim()
    expect(`${repaired.title} ${titleRemainder}`.replace(/\s+/g, ' ')).toContain(title)
  })

  it('uses a source-preserving title slide as the table and metrics last resort', async () => {
    const title = 'Annual investment overview and regional tax implications'
    const notes = 'Quelle: [00:01:20] „Die Daten sind belegt.“\n\nQuelle: [00:01:23] „Die Kennzahl wurde bestätigt.“'
    const originals: PresentationSpec['slides'] = [
      { layout: 'table', title, headers: ['Region', 'Count'], rows: [['North', '12']], notes },
      { layout: 'metrics', title, metrics: [{ label: 'Growth', value: '12%' }], notes },
    ]
    for (const original of originals) {
      const result = await repairOverflowingSlides({
        spec: spec([original]),
        measure: async (deck) =>
          deck.slides.flatMap((slide, index) => (slide.title.length > 25 ? [index] : [])),
        german: false,
      })
      expect(result.unresolved).toEqual([])
      expect(result.spec.slides).toHaveLength(2)
      const [intro, data] = result.spec.slides
      expect(intro).toMatchObject({ layout: 'title', notes })
      expect(data).toMatchObject({ layout: original.layout, notes })
      const wholeTitle = `${intro!.title} ${intro!.body}`.replace(/\s+/g, ' ')
      expect(wholeTitle).toContain(title)
      expect(data!.title).toBe(intro!.title)
      if (original.layout === 'table') expect(data!.rows).toEqual(original.rows)
      if (original.layout === 'metrics') expect(data!.metrics).toEqual(original.metrics)
    }
  })

  it('keeps absent source notes absent on a table or metrics title slide', async () => {
    for (const original of [
      { layout: 'table' as const, title: 'Annual investment overview and regional tax implications', headers: ['Region'], rows: [['North']] },
      { layout: 'metrics' as const, title: 'Annual investment overview and regional tax implications', metrics: [{ label: 'Growth', value: '12%' }] },
    ]) {
      const result = await repairOverflowingSlides({
        spec: spec([original]),
        measure: async (deck) =>
          deck.slides.flatMap((slide, index) => (slide.title.length > 25 ? [index] : [])),
        german: false,
      })
      expect(result.unresolved).toEqual([])
      expect(result.spec.slides).toHaveLength(2)
      expect(result.spec.slides.map((slide) => slide.notes)).toEqual([undefined, undefined])
    }
  })

  it('never grows a deck beyond the slide limit', async () => {
    const result = await repairOverflowingSlides({
      spec: spec([
        { layout: 'bullets', title: 'A', bullets: ['1', '2', '3', '4'] },
        { layout: 'bullets', title: 'B', bullets: ['1', '2', '3', '4'] },
      ]),
      measure: async (deck) =>
        deck.slides.flatMap((slide, index) => ((slide.bullets?.length ?? 0) > 1 ? [index] : [])),
      german: true,
      maxSlides: 3,
    })
    expect(result.spec.slides).toHaveLength(3)
    expect(result.unresolved.length).toBeGreaterThan(0)
    expect(result.spec.slides.flatMap((slide) => slide.bullets)).toHaveLength(8)
  })

  it('leaves a deck that fits alone and measures it once', async () => {
    let calls = 0
    const deck = spec([{ layout: 'title', title: 'Start' }])
    const result = await repairOverflowingSlides({
      spec: deck,
      measure: async () => {
        calls += 1
        return []
      },
      german: true,
    })
    expect(calls).toBe(1)
    expect(result).toEqual({
      spec: deck,
      unresolved: [],
      continuation_slides: 0,
      overflowing_at_first: [],
    })
  })
})

describe('capacity told to the model', () => {
  it('is read from the measurement of probe slides, not from fixed numbers', async () => {
    const decks: PresentationSpec[] = []
    // A renderer that fits: titles to 60 characters, 6 bullets of 50 / 4 of 100 characters,
    // table cells to 30 characters with up to 5 rows and 4 columns.
    const capacity = await measureCapacity(async (specs) => {
      decks.push(...specs)
      return specs.map((deck) =>
        deck.slides.flatMap((slide, index) => {
          const tooLong =
            (slide.layout === 'title' && slide.title.length > 40) ||
            (slide.layout !== 'title' && slide.title.length > 60) ||
            (slide.layout === 'table' && slide.title.length > 50) ||
            (slide.layout === 'metrics' && slide.title.length > 40) ||
            (slide.layout === 'bullets' &&
              slide.bullets!.length > (slide.bullets![0]!.length <= 50 ? 6 : slide.bullets![0]!.length <= 100 ? 4 : 0)) ||
            (slide.layout === 'table' &&
              (slide.headers!.length > 4 || slide.rows!.length > 5 || slide.rows![0]![0]!.length > 30)) ||
            (slide.layout === 'metrics' && slide.metrics![0]!.value.length > 14) ||
            (slide.layout === 'title' && (slide.body?.length ?? 0) > 200) ||
            (slide.layout === 'split' && slide.bullets!.length > 8)
          return tooLong ? [index] : []
        })
      )
    })
    // Every probe deck is a valid deck of at most 60 slides.
    expect(decks.length).toBeGreaterThan(1)
    expect(decks.every((deck) => deck.slides.length <= 60)).toBe(true)
    expect(capacity.title_chars).toBe(60)
    expect(capacity.cover_title_chars).toBe(40)
    expect(capacity.table_title_chars).toBe(50)
    expect(capacity.metrics_title_chars).toBe(40)
    expect(capacity.bullets).toEqual([
      { chars: 50, max_bullets: 6 },
      { chars: 100, max_bullets: 4 },
      { chars: 160, max_bullets: null },
    ])
    expect(capacity.table.find((entry) => entry.columns === 3 && entry.rows === 5)).toEqual({
      columns: 3,
      rows: 5,
      cell_chars: 30,
    })
    expect(capacity.table.find((entry) => entry.columns === 3 && entry.rows === 8)!.cell_chars).toBeNull()
    expect(capacity.table.find((entry) => entry.columns === 5 && entry.rows === 3)!.cell_chars).toBeNull()
    expect(capacity).toMatchObject({ metric_value_chars: 14, cover_body_chars: 200, split_lines: 8 })

    const text = capacityInstruction(capacity)
    expect(text).toContain('Slide title: at most 60 characters.')
    expect(text).toContain('Title-slide heading: at most 40 characters.')
    expect(text).toContain('Table heading: at most 50 characters in its existing measured title zone.')
    expect(text).toContain('Metrics heading: at most 40 characters in its existing measured title zone.')
    expect(text).toContain('up to 6 bullets of at most 50 characters, or up to 4 bullets of at most 100 characters')
    expect(text).toContain('table with 3 columns: 3 rows with cells of at most 30 characters; 5 rows with cells of at most 30 characters.')
    expect(text).toContain('table with 5 columns: does not fit with 3 or more rows; use fewer columns.')
    expect(text).toContain('(Fortsetzung)')
    expect(text).toContain('Never shorten what was said')
  })

  it('tells a fitting template to write shorter instead of continuing, and leaves the fixed wording as today', () => {
    const capacity = {
      title_chars: 60,
      cover_title_chars: 40,
      table_title_chars: 50,
      metrics_title_chars: 40,
      bullets: [{ chars: 50, max_bullets: 6 }],
      table: [],
      metric_value_chars: 14,
      cover_body_chars: 200,
      split_lines: 8,
    } as Parameters<typeof capacityInstruction>[0]

    const fixed = capacityInstruction(capacity)
    const fit = capacityInstruction(capacity, 'fit')

    // 'fixed' is today's paragraph, unchanged: every stored version and built-in @1 reads this.
    expect(fixed).toContain('text is set at a fixed size and never shrunk')
    expect(fixed).toContain('Never shorten what was said to make it fit.')
    // 'fit' adapts: shorter wording first, a continuation slide only as the last resort, and the
    // grounding rule (nothing dropped, nothing invented) survives in both.
    expect(fit).toContain('its text size adapts between the template')
    expect(fit).toContain('say the same content in shorter words')
    expect(fit).toContain('no dropped facts, no invented ones')
    expect(fit).toContain('only when shorter wording still does not fit')
    expect(fit).not.toContain('Never shorten what was said')
  })

  it('probes with ordinary prose of the stated length', () => {
    expect(probeText(60)).toHaveLength(60)
    expect(probeText(60)).toContain(' ')
    expect(probeText(15, 3)).toHaveLength(15)
  })
})
