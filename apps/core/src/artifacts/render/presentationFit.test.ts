/**
 * Fit-to-zone (opt-in dynamic text fitting) — the five cases of the track-1 brief.
 *
 * The byte-identity guard compares against the fixtures captured on 2026-10-09 from the
 * UNMODIFIED renderer (`__fixtures__/golden-deck.html`, `golden-slide2.xml`,
 * `golden-pptx.sha256.txt`, `golden-pdf.sha256.txt`), rendered through
 * `buildDeckHtml` / `createPresentationAdapters()[0|1].render` with the built-in `business@1`
 * theme. No PPTX rasteriser exists on this host, so PDF/PPTX agreement is asserted on the NUMBERS
 * each output carries (inline `font-size` in pt vs OOXML `sz` in hundredths of a pt), never on
 * pixels.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  buildDeckHtml,
  createPresentationAdapters,
  measurePresentationFit,
  readPptxEntries,
  resolvePresentationFitPlan,
} from './presentationRenderer'
import {
  PRESENTATION_FIT_FIXED_ROLES,
  PRESENTATION_THEME,
  type PresentationSpec,
  type PresentationTheme,
} from './presentationSpec'
import {
  builtinPresentationTemplate,
  parsePresentationTemplateRecord,
  presentationThemeFromTemplate,
  resolveTemplateFit,
} from '../templates/presentationTemplate'
import { repairOverflowingSlides } from '../../services/audio-presentation/audioPresentationFit'
import {
  GOLDEN_FIGURE_PNG,
  GOLDEN_REVISION_REF,
  goldenDeckSpec,
} from './__fixtures__/goldenDeck'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__')
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const goldenFigures = () =>
  new Map([
    [
      2,
      {
        marker: `artifact:${GOLDEN_REVISION_REF}`,
        mime: 'image/png',
        base64: GOLDEN_FIGURE_PNG.toString('base64'),
      },
    ],
  ])

function renderInput(spec: PresentationSpec, format: 'pdf' | 'pptx') {
  return {
    tenantId: 'fit-tenant',
    artifactType: 'presentation' as const,
    sourceJson: spec,
    format,
    role: 'primary' as const,
    revisionRef: GOLDEN_REVISION_REF,
    owner_user_id: 'fit-owner',
  }
}

/** One role bound; `base` is ignored by the record schema and filled in by the resolver. */
const role = (min_font_pt: number, max_font_pt: number, spacing = 1) => ({
  min_font_pt,
  max_font_pt,
  min_line_spacing: spacing,
  max_line_spacing: spacing === 1 ? 1.6 : spacing + 0.6,
})

function fitRecord(fit: unknown) {
  return parsePresentationTemplateRecord({ ...builtinPresentationTemplate('business').record, fit })
}

function fitTheme(fit: unknown, pin = { key: 'acme', version: 7 }): PresentationTheme {
  return presentationThemeFromTemplate(fitRecord(fit), pin, null)
}

/** Today's bounds spelled out as an explicit `mode: 'fixed'` block. */
const FIXED_BLOCK = {
  mode: 'fixed' as const,
  vertical_align: 'top' as const,
  roles: Object.fromEntries(
    Object.entries(PRESENTATION_FIT_FIXED_ROLES).map(([key, value]) => [
      key,
      {
        min_font_pt: value.min_font_pt,
        max_font_pt: value.max_font_pt,
        min_line_spacing: value.min_line_spacing,
        max_line_spacing: value.max_line_spacing,
      },
    ])
  ),
}

function adaptersFor(theme: PresentationTheme) {
  return createPresentationAdapters({
    loadFigure: async () => ({ bytes: GOLDEN_FIGURE_PNG, mime: 'image/png' }),
    resolveTheme: async () => theme,
  })
}

const inlineSizes = (html: string, slideIndex: number): number[] => {
  const section = html.split(`data-slide-index="${slideIndex}"`)[1]?.split('</section>')[0] ?? ''
  return [...section.matchAll(/font-size:([\d.]+)pt/g)].map((match) => Number(match[1]))
}

const ooxmlSizes = (xml: string): number[] =>
  [...xml.matchAll(/sz="(\d+)"/g)].map((match) => Number(match[1]) / 100)

describe('fit-to-zone: byte identity of every deck that does not opt in', () => {
  it('renders the golden deck exactly as captured — fit absent AND mode fixed', async () => {
    const expectedHtml = readFileSync(join(FIXTURES, 'golden-deck.html'), 'utf8')
    const expectedSlide2 = readFileSync(join(FIXTURES, 'golden-slide2.xml'), 'utf8')

    // (a) no `fit` block at all — the built-in business@1 theme.
    expect(buildDeckHtml(goldenDeckSpec(), goldenFigures(), PRESENTATION_THEME)).toBe(expectedHtml)

    // (b) an explicit `mode: 'fixed'` block carrying today's bounds resolves to today's roles …
    const fixed = resolveTemplateFit(fitRecord(FIXED_BLOCK))
    expect(fixed.mode).toBe('fixed')
    expect(fixed.roles).toEqual(PRESENTATION_FIT_FIXED_ROLES)

    // … and renders byte-identically, in HTML and in the real OOXML export. Same pin as the
    // capture (business@1), so the ONLY difference to (a) is the `fit` block itself.
    const fixedTheme = fitTheme(FIXED_BLOCK, { key: 'business', version: 1 })
    expect(buildDeckHtml(goldenDeckSpec(), goldenFigures(), fixedTheme)).toBe(expectedHtml)

    const pptx = await adaptersFor(fixedTheme)[1].render(renderInput(goldenDeckSpec(), 'pptx'))
    // Slide 2 of the real export equals the XML captured BEFORE the fit option existed.
    expect(readPptxEntries(pptx.buffer)['ppt/slides/slide2.xml']).toBe(expectedSlide2)

    // The whole-archive hash of the capture run (`golden-pptx.sha256.txt`) is deliberately NOT
    // asserted: pptxgenjs stamps `docProps/core.xml` with the creation time, so two renders only
    // match inside the same second (measured 2026-10-09 — 19:34 vs 19:57 differ). The stable
    // identity is every part outside `docProps/`, compared with a deck rendered with no `fit`
    // block at all: that is the "fixed == absent" half of the guard.
    const withoutFit = await createPresentationAdapters({
      loadFigure: async () => ({ bytes: GOLDEN_FIGURE_PNG, mime: 'image/png' }),
    })[1].render(renderInput(goldenDeckSpec(), 'pptx'))
    const stableParts = (buffer: Buffer) =>
      Object.entries(readPptxEntries(buffer))
        .filter(([name]) => !name.startsWith('docProps/'))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, xml]) => `${name}\u0000${xml}`)
        .join('')
    expect(sha256(Buffer.from(stableParts(pptx.buffer)))).toBe(
      sha256(Buffer.from(stableParts(withoutFit.buffer)))
    )
    expect(readPptxEntries(pptx.buffer)['ppt/slides/slide1.xml']).toBe(
      readPptxEntries(withoutFit.buffer)['ppt/slides/slide1.xml']
    )
    // A fixed theme carries no inline fit attribute at all.
    expect(buildDeckHtml(goldenDeckSpec(), goldenFigures(), fixedTheme)).not.toContain('line-height:1')
  }, 240_000)
})

describe('fit-to-zone: sizing', () => {
  const SHORT_DECK: PresentationSpec = {
    schema: 'presentation.v1',
    slides: [
      { layout: 'bullets', title: 'Kurz', bullets: ['Ein Punkt'] },
      { layout: 'metrics', title: 'Zahlen', metrics: [{ label: 'Umsatz', value: '148 T€' }] },
    ],
  }
  const WIDE = {
    mode: 'fit' as const,
    vertical_align: 'top' as const,
    roles: {
      title: role(12, 40),
      body: role(10, 30),
      table_cell: role(9, 26),
      metric_value: role(14, 48),
      metric_label: role(9, 24),
    },
  }

  it('picks max_font_pt when the text is short — in the HTML style AND in the PPTX XML', async () => {
    const theme = fitTheme(WIDE)
    const html = buildDeckHtml(
      SHORT_DECK,
      new Map(),
      theme,
      await resolvePresentationFitPlan(SHORT_DECK, theme)
    )
    expect(inlineSizes(html, 0)).toContain(40) // title zone at its maximum
    expect(inlineSizes(html, 0)).toContain(30) // body zone at its maximum
    expect(inlineSizes(html, 1)).toContain(48) // metric value at its maximum

    const pptx = await adaptersFor(theme)[1].render(renderInput(SHORT_DECK, 'pptx'))
    const slide1 = ooxmlSizes(readPptxEntries(pptx.buffer)['ppt/slides/slide1.xml'])
    expect(slide1).toContain(40)
    expect(slide1).toContain(30)
    const slide2 = ooxmlSizes(readPptxEntries(pptx.buffer)['ppt/slides/slide2.xml'])
    expect(slide2).toContain(48)
  }, 240_000)

  it('shrinks towards min as the text grows and never below min_font_pt', async () => {
    const theme = fitTheme(WIDE)
    const long = (length: number) => 'Wort '.repeat(Math.ceil(length / 5)).slice(0, length)
    const deck = (bullets: string[]): PresentationSpec => ({
      schema: 'presentation.v1',
      slides: [{ layout: 'bullets', title: 'Thema', bullets }],
    })
    const sizeOf = async (spec: PresentationSpec) => {
      const plan = await resolvePresentationFitPlan(spec, theme)
      return Number(buildDeckHtml(spec, new Map(), theme, plan).match(/class="slide-bullets" style="[^"]*font-size:([\d.]+)pt/)![1])
    }
    const shortSize = await sizeOf(deck([long(40)]))
    const longSize = await sizeOf(deck(Array.from({ length: 12 }, (_, index) => long(160 + index))))
    expect(shortSize).toBe(30) // maximum
    expect(longSize).toBeLessThan(shortSize)
    expect(longSize).toBeGreaterThanOrEqual(10) // the floor is never undercut
  }, 240_000)

  it('hands a slide that does not fit even at min to the EXISTING continuation path', async () => {
    // min 24 pt on a dense slide: the zone cannot shrink far enough, so the slide keeps
    // overflowing and the outline's continuation repair — not the renderer — answers it.
    const theme = fitTheme({
      ...WIDE,
      roles: { ...WIDE.roles, body: role(24, 26), title: role(24, 26) },
    })
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [
        {
          layout: 'bullets',
          title: 'Viele Punkte auf einer Folie',
          bullets: Array.from({ length: 14 }, (_, index) => `Punkt ${index + 1} mit etwas Text dazu`),
        },
      ],
    }
    const measure = async (candidate: PresentationSpec) =>
      (await measurePresentationFit([candidate], theme))[0]
    expect(await measure(spec)).toEqual([0]) // still overflowing at min_font_pt

    const repaired = await repairOverflowingSlides({ spec, measure, german: true })
    expect(repaired.continuation_slides).toBeGreaterThan(0)
    expect(repaired.spec.slides.length).toBeGreaterThan(spec.slides.length)
    // Nothing was clipped: every bullet survives somewhere in the continued deck, in order.
    expect(repaired.spec.slides.flatMap((slide) => slide.bullets ?? [])).toEqual(spec.slides[0].bullets)
    expect(repaired.spec.slides.map((slide) => slide.title)).toEqual([
      'Viele Punkte auf einer Folie',
      'Viele Punkte auf einer Folie (Fortsetzung)',
    ])
  }, 240_000)

  it('writes the SAME computed sizes into PDF HTML and PPTX XML', async () => {
    const theme = fitTheme({ ...WIDE, vertical_align: 'middle' as const })
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [
        { layout: 'bullets', title: 'Aussage', body: 'Ein Absatz', bullets: ['Beleg eins', 'Beleg zwei'] },
        { layout: 'table', title: 'Tabelle', headers: ['A', 'B'], rows: [['1', '2']] },
        { layout: 'metrics', title: 'Zahlen', metrics: [{ label: 'Umsatz', value: '148 T€' }] },
      ],
    }
    const plan = await resolvePresentationFitPlan(spec, theme)
    const html = buildDeckHtml(spec, new Map(), theme, plan)
    const pptx = await adaptersFor(theme)[1].render(renderInput(spec, 'pptx'))
    const entries = readPptxEntries(pptx.buffer)
    spec.slides.forEach((_slide, index) => {
      const written = ooxmlSizes(entries[`ppt/slides/slide${index + 1}.xml`] ?? '')
      for (const size of inlineSizes(html, index)) expect(written).toContain(size)
    })
  }, 240_000)

  it('applies vertical_align middle to the zones it supports', async () => {
    const theme = fitTheme({ ...WIDE, vertical_align: 'middle' as const })
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [{ layout: 'metrics', title: 'Zahlen', metrics: [{ label: 'Umsatz', value: '148 T€' }] }],
    }
    const html = buildDeckHtml(spec, new Map(), theme, await resolvePresentationFitPlan(spec, theme))
    expect(html).toContain('class="slide-metric-value" style="left:')
    expect(html).toContain('align-items:center')
    const pptx = await adaptersFor(theme)[1].render(renderInput(spec, 'pptx'))
    expect(readPptxEntries(pptx.buffer)['ppt/slides/slide1.xml']).toContain('anchor="ctr"')
  }, 240_000)
})
