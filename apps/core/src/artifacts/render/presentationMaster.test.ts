/**
 * Uploaded master templates (kind 'master') — option 2 rendering: page raster as background, text
 * in the template's zones, in BOTH exports.
 *
 * The record shape is owned by artifacts/templates (`presentationMasterSchema`); this file only
 * builds records of that type and proves what the renderer does with them: the data-URI background
 * and one absolutely positioned box per writable zone at inches × 72 pt (HTML) / × 914400 EMU
 * (OOXML), the layout→page mapping with its bullets fallback and continuation reuse, the loud
 * failure when a page raster cannot be read, and that a `protected` zone is never written to.
 */
import { describe, expect, it } from 'vitest'
import {
  PresentationRenderError,
  buildDeckHtml,
  createPresentationAdapters,
  masterPageForLayout,
  readPptxEntries,
  resolvePresentationMaster,
} from './presentationRenderer'
import { PRESENTATION_THEME, type PresentationSpec, type PresentationTheme } from './presentationSpec'
import type { PresentationMaster } from '../templates/presentationTemplate'

/** Valid 1×1 PNG — the same byte constant the sibling renderer tests use (no fixtures on disk). */
const PAGE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
)
const PAGE_B64 = PAGE_PNG.toString('base64')

const PDF_ASSET = 'aaaaaaaa-0000-4000-8000-000000000001'
const BULLETS_PAGE_ASSET = 'aaaaaaaa-0000-4000-8000-000000000002'
const TABLE_PAGE_ASSET = 'aaaaaaaa-0000-4000-8000-000000000003'
const REVISION = '11111111-2222-4333-8444-555555555555'
const EMU_PER_INCH = 914400

/** Every `a:off`/`a:ext` pair of one slide part, in EMU — the zone geometry as PowerPoint reads it. */
const boxes = (xml: string) => ({
  off: [...xml.matchAll(/<a:off x="(-?\d+)" y="(-?\d+)"\s*\/?>/g)].map((match) => [
    Number(match[1]),
    Number(match[2]),
  ]),
  ext: [...xml.matchAll(/<a:ext cx="(-?\d+)" cy="(-?\d+)"\s*\/?>/g)].map((match) => [
    Number(match[1]),
    Number(match[2]),
  ]),
})

/** Two pages: one serves title+bullets, one serves table+metrics; each carries a protected zone. */
const MASTER: PresentationMaster = {
  pdf_asset_id: PDF_ASSET,
  pptx_asset_id: null,
  slide_size: { w_in: 13.333, h_in: 7.5 },
  raster_dpi: 150,
  theme: { colours: null, heading_font: 'Acme Sans', body_font: null },
  pages: [
    {
      page_index: 0,
      page_asset_id: BULLETS_PAGE_ASSET,
      roles: ['title', 'bullets'],
      confirmed: true,
      zones: [
        { id: 'cover-title', role: 'title', fit_role: 'title', x_in: 0.5, y_in: 0.5, w_in: 12, h_in: 1 },
        { id: 'cover-body', role: 'body', fit_role: 'body', x_in: 0.5, y_in: 1.75, w_in: 12, h_in: 5 },
        { id: 'footer-strip', role: 'protected', fit_role: null, x_in: 0.5, y_in: 6.9, w_in: 12, h_in: 0.5 },
      ],
    },
    {
      page_index: 1,
      page_asset_id: TABLE_PAGE_ASSET,
      roles: ['table', 'metrics'],
      confirmed: true,
      zones: [
        { id: 'table-title', role: 'title', fit_role: 'title', x_in: 1, y_in: 0.25, w_in: 10, h_in: 0.75 },
        { id: 'table-grid', role: 'table', fit_role: 'table_cell', x_in: 1, y_in: 1.25, w_in: 10, h_in: 3 },
        { id: 'table-metrics', role: 'metrics', fit_role: 'metric_value', x_in: 1, y_in: 4.5, w_in: 10, h_in: 2 },
        { id: 'corner-marks', role: 'protected', fit_role: null, x_in: 11.5, y_in: 0.25, w_in: 1.5, h_in: 0.5 },
      ],
    },
  ],
}

function deckSpec(): PresentationSpec {
  return {
    schema: 'presentation.v1',
    slides: [
      { layout: 'bullets', title: 'Auftakt', bullets: ['Erster Punkt', 'Zweiter Punkt'] },
      {
        layout: 'table',
        title: 'Zahlenwerk',
        headers: ['Quartal', 'Umsatz'],
        rows: [
          ['Q1', '120'],
          ['Q2', '148'],
        ],
      },
      // A continuation of slide 0: same layout, so the same page — never a page of its own.
      { layout: 'bullets', title: 'Auftakt (Fortsetzung)', bullets: ['Dritter Punkt'] },
    ],
  }
}

function renderInput(spec: PresentationSpec, format: 'pdf' | 'pptx', master: PresentationMaster | null) {
  return {
    tenantId: 'master-tenant',
    artifactType: 'presentation' as const,
    sourceJson: spec,
    format,
    role: 'primary' as const,
    revisionRef: REVISION,
    owner_user_id: 'master-owner',
    ...(master === null ? {} : { master }),
  }
}

const pageLoader = async (pageAssetId: string) =>
  pageAssetId === BULLETS_PAGE_ASSET || pageAssetId === TABLE_PAGE_ASSET
    ? { bytes: new Uint8Array(PAGE_PNG), mime: 'image/png' }
    : null

function adapters(loadTemplatePage?: typeof pageLoader, theme: PresentationTheme = PRESENTATION_THEME) {
  return createPresentationAdapters({
    loadFigure: null,
    resolveTheme: async () => theme,
    ...(loadTemplatePage === undefined ? {} : { loadTemplatePage }),
  })
}

async function resolvedMaster(spec: PresentationSpec) {
  const master = await resolvePresentationMaster(
    renderInput(spec, 'pdf', MASTER),
    spec,
    { loadFigure: null, loadTemplatePage: pageLoader }
  )
  expect(master).not.toBeNull()
  return master!
}

describe('master deck: HTML/PDF path — raster background + zone boxes', () => {
  it('embeds the page raster as a data URI and one absolute box per writable zone at inches × 72 pt', async () => {
    const spec = deckSpec()
    const html = buildDeckHtml(spec, new Map(), PRESENTATION_THEME, null, await resolvedMaster(spec))

    // The raster is the section's own background, sized to the full slide.
    expect(html).toContain(`style="background-image:url(data:image/png;base64,${PAGE_B64})"`)
    expect(html).toContain(
      '.slide.slide--master { position: relative; display: block; padding: 0; background-repeat: no-repeat; background-size: 100% 100%;'
    )

    // 0.5 in → 36 pt, 1.75 in → 126 pt, 12 in → 864 pt, 5 in → 360 pt: exact, no float noise.
    expect(html).toContain(
      '<div class="slide-master-zone" data-master-zone="cover-title" data-master-role="title" style="left:36pt;top:36pt;width:864pt;height:72pt">'
    )
    expect(html).toContain(
      '<div class="slide-master-zone" data-master-zone="cover-body" data-master-role="body" style="left:36pt;top:126pt;width:864pt;height:360pt">'
    )
    // The table page's own zones, on the slide that uses it (1 in → 72 pt, 1.25 in → 90 pt).
    expect(html).toContain(
      '<div class="slide-master-zone" data-master-zone="table-grid" data-master-role="table" style="left:72pt;top:90pt;width:720pt;height:216pt">'
    )
    // The existing per-layout markup lives INSIDE the zone box.
    expect(html).toContain('<h1 class="slide-title">Auftakt</h1>')
    expect(html).toContain('<ul class="slide-bullets"><li>Erster Punkt</li><li>Zweiter Punkt</li></ul>')
    expect(html).toContain('<table class="slide-table"><thead><tr><th scope="col">')
    // Master fonts from `master.theme`, sanitised into one quoted family.
    expect(html).toContain('.slide.slide--master .slide-title { font-family: "Acme Sans"; }')
  })

  it('renders nothing into a protected zone', async () => {
    const spec = deckSpec()
    const html = buildDeckHtml(spec, new Map(), PRESENTATION_THEME, null, await resolvedMaster(spec))
    expect(html).not.toContain('data-master-role="protected"')
    expect(html).not.toContain('footer-strip')
    expect(html).not.toContain('corner-marks')
  })

  it('refuses a master slide whose content does not fit its zone instead of writing over the protected area', async () => {
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [
        {
          layout: 'bullets',
          title: 'Voll',
          bullets: Array.from(
            { length: 24 },
            (_, index) => `Punkt ${index + 1} mit ausreichend Text, um die Zone zu füllen`
          ),
        },
      ],
    }
    const input = renderInput(spec, 'pdf', MASTER)
    await expect(adapters(pageLoader)[0].render(input)).rejects.toMatchObject({
      name: 'PresentationRenderError',
      code: 'VALIDATION_FAILED',
    })
  }, 240_000)
})

describe('master deck: layout → page mapping', () => {
  it('maps a layout to the first page serving it, falls back to the bullets page, and reuses the origin page for a continuation', async () => {
    expect(masterPageForLayout(MASTER, 'table').page_asset_id).toBe(TABLE_PAGE_ASSET)
    expect(masterPageForLayout(MASTER, 'metrics').page_asset_id).toBe(TABLE_PAGE_ASSET)
    expect(masterPageForLayout(MASTER, 'title').page_asset_id).toBe(BULLETS_PAGE_ASSET)
    // No page serves 'figure' or 'split' ⇒ the bullets page, never a data-theme fallback.
    expect(masterPageForLayout(MASTER, 'figure').page_asset_id).toBe(BULLETS_PAGE_ASSET)
    expect(masterPageForLayout(MASTER, 'split').page_asset_id).toBe(BULLETS_PAGE_ASSET)

    const spec = deckSpec()
    const master = await resolvedMaster(spec)
    expect(master.slidePages.map((page) => page.pageAssetId)).toEqual([
      BULLETS_PAGE_ASSET,
      TABLE_PAGE_ASSET,
      BULLETS_PAGE_ASSET,
    ])
    expect(master.pageAssetIds).toEqual([BULLETS_PAGE_ASSET, TABLE_PAGE_ASSET])

    const html = buildDeckHtml(spec, new Map(), PRESENTATION_THEME, null, master)
    const pageOf = (index: number) =>
      Number(
        html
          .split(`data-slide-index="${index}"`)[1]!
          .split('>')[0]!
          .match(/data-master-page="(\d+)"/)![1]
      )
    expect([pageOf(0), pageOf(1), pageOf(2)]).toEqual([0, 1, 0]) // continuation == origin page
  })

  it('fails loudly when no page serves the layout and none serves bullets', () => {
    const broken: PresentationMaster = {
      ...MASTER,
      pages: [{ ...MASTER.pages[1], roles: ['table'] }],
    }
    expect(() => masterPageForLayout(broken, 'bullets')).toThrowError(
      PresentationRenderError
    )
  })

  it('refuses an unconfirmed page instead of rendering unapproved zones', async () => {
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [{ layout: 'bullets', title: 'Auftakt', bullets: ['Punkt'] }],
    }
    const unconfirmed: PresentationMaster = {
      ...MASTER,
      pages: [{ ...MASTER.pages[0], confirmed: false }, MASTER.pages[1]],
    }
    await expect(
      resolvePresentationMaster(renderInput(spec, 'pdf', unconfirmed), spec, {
        loadFigure: null,
        loadTemplatePage: pageLoader,
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  })
})

describe('master deck: the page raster is never optional', () => {
  const spec: PresentationSpec = {
    schema: 'presentation.v1',
    slides: [{ layout: 'bullets', title: 'Auftakt', bullets: ['Punkt'] }],
  }

  it('names the page asset when no template page loader is wired — for both exports', async () => {
    for (const format of ['pdf', 'pptx'] as const) {
      const input = renderInput(spec, format, MASTER)
      await expect(adapters()[format === 'pdf' ? 0 : 1].render(input)).rejects.toMatchObject({
        name: 'PresentationRenderError',
        code: 'MASTER_PAGE_UNAVAILABLE',
        details: { page_asset_id: BULLETS_PAGE_ASSET, page_index: 0 },
      })
      await expect(adapters()[format === 'pdf' ? 0 : 1].render(input)).rejects.toThrowError(
        new RegExp(BULLETS_PAGE_ASSET)
      )
    }
  }, 240_000)

  it('names the page asset when the loader returns null, and never falls back to a data theme', async () => {
    const input = renderInput(spec, 'pdf', MASTER)
    await expect(adapters(async () => null)[0].render(input)).rejects.toMatchObject({
      code: 'MASTER_PAGE_UNAVAILABLE',
      details: { page_asset_id: BULLETS_PAGE_ASSET },
    })
  }, 240_000)

  it('refuses a page raster that is not an image', async () => {
    const input = renderInput(spec, 'pdf', MASTER)
    await expect(
      adapters(async () => ({ bytes: new Uint8Array([1, 2, 3]), mime: 'text/html' }))[0].render(
        input
      )
    ).rejects.toMatchObject({ code: 'MASTER_PAGE_UNAVAILABLE' })
  }, 240_000)
})

describe('master deck: PPTX path — background part + zone boxes in EMU', () => {
  it('writes the background image part and text boxes at zone inches × 914400 EMU', async () => {
    const spec = deckSpec()
    const rendered = await adapters(pageLoader)[1].render(renderInput(spec, 'pptx', MASTER))
    const entries = readPptxEntries(rendered.buffer)
    const slide1 = entries['ppt/slides/slide1.xml']!
    const slide2 = entries['ppt/slides/slide2.xml']!

    // The raster is a real image part of the package that the slide's background references
    // (`readPptxEntries` decodes XML parts only, so the media part is proven through its
    // content-type default, the slide relationship and the `p:bg` blip that points at it).
    expect(entries['[Content_Types].xml']!).toContain('Extension="png"')
    expect(entries['ppt/slides/_rels/slide1.xml.rels']!).toMatch(
      /Type="[^"]*\/image" Target="\.\.\/media\/[^"]+\.png"/
    )
    expect(slide1).toContain('<p:bg>')
    expect(slide1).toMatch(/<p:bg>[\s\S]*?<a:blip r:embed="rId\d+"/)

    // Title zone of page 0: 0.5 in / 0.5 in / 12 in / 1 in → exact EMU, editable text.
    expect(boxes(slide1).off).toContainEqual([0.5 * EMU_PER_INCH, 0.5 * EMU_PER_INCH])
    expect(boxes(slide1).ext).toContainEqual([12 * EMU_PER_INCH, 1 * EMU_PER_INCH])
    expect(slide1).toContain('Auftakt')
    // Body zone of page 0: 0.5 in / 1.75 in / 12 in / 5 in.
    expect(boxes(slide1).off).toContainEqual([0.5 * EMU_PER_INCH, 1.75 * EMU_PER_INCH])
    expect(boxes(slide1).ext).toContainEqual([12 * EMU_PER_INCH, 5 * EMU_PER_INCH])
    // Table zone of page 1: 1 in / 1.25 in / 10 in / 3 in — the native editable table.
    expect(boxes(slide2).off).toContainEqual([1 * EMU_PER_INCH, 1.25 * EMU_PER_INCH])
    expect(boxes(slide2).ext).toContainEqual([10 * EMU_PER_INCH, 3 * EMU_PER_INCH])
    expect(slide2).toContain('Quartal')
    // The master's heading font reaches the OOXML runs.
    expect(slide1).toContain('Acme Sans')
    expect(rendered.evidence).toMatchObject({
      template_kind: 'master',
      master_page_asset_ids: [BULLETS_PAGE_ASSET, TABLE_PAGE_ASSET],
    })
  }, 240_000)

  it('writes nothing into a protected zone', async () => {
    const spec = deckSpec()
    const rendered = await adapters(pageLoader)[1].render(renderInput(spec, 'pptx', MASTER))
    const entries = readPptxEntries(rendered.buffer)
    // Page 0's protected strip (0.5 in, 6.9 in) and page 1's corner marks (11.5 in, 0.25 in).
    expect(boxes(entries['ppt/slides/slide1.xml']!).off).not.toContainEqual([
      0.5 * EMU_PER_INCH,
      6.9 * EMU_PER_INCH,
    ])
    expect(boxes(entries['ppt/slides/slide2.xml']!).off).not.toContainEqual([
      11.5 * EMU_PER_INCH,
      0.25 * EMU_PER_INCH,
    ])
    expect(entries['ppt/slides/slide1.xml']!).not.toContain('footer-strip')
    expect(entries['ppt/slides/slide2.xml']!).not.toContain('corner-marks')
  }, 240_000)
})
