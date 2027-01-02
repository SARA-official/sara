import { describe, expect, it, vi } from 'vitest'

import type { ArtifactCtx, FigureLoader, RenderInput } from '../ports'
import { ArtifactError } from '../types'
import { figureRefKey } from './documentSpec'
import {
  createDocumentPdfRenderer,
  DOCUMENT_PDF_MIME,
  DOCUMENT_PDF_RENDERER_KEY,
  DOCUMENT_PDF_TIMEOUT_MS_DEFAULT,
  type DocumentPdfOptions,
} from './documentRenderer'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const OWNER_ID = '10000000-0000-4000-8000-000000000002'
// revision_ref is the revision uuid PK (Main DDL-Befund); artifact_ref carries art_+22.
const ARTIFACT_OK = 'art_bjq8m6v2x9t4h7w3k5n6p8r2'
const REVISION_OK = '5f0d3a9c-41be-4c2a-9d77-2b61e0c4a8f1'
const ARTIFACT_NULL = 'art_c7r3k9p2m6v8t4h1w5x0j7q3'
const REVISION_NULL = '9a1c7e05-3d82-4f6b-b0e9-4c72a1d80b63'
const ARTIFACT_THROWS = 'art_d2w6t0j4q8n5r3v7c1m9p6x2'
const REVISION_THROWS = 'c3e7b1d5-9f24-48a6-b7d0-6e93c2a5f814'

// A real 1×1 PNG so the base64 seam carries embeddable bytes without external fixtures.
const FIGURE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)
const PDF_BYTES = Buffer.from('%PDF-1.7\n%S6 renderer test payload\n%%EOF\n', 'latin1')

function specWith(overrides: Record<string, unknown> = {}) {
  return {
    schema: 'document.v1',
    title: 'Monatsreport',
    blocks: [
      { block: 'heading', level: 1, text: 'Einleitung' },
      { block: 'paragraph', text: 'Der Report folgt.' },
      {
        block: 'figure',
        artifact_ref: ARTIFACT_OK,
        revision_ref: REVISION_OK,
        format: 'png',
        caption: 'Umsatz',
      },
      {
        block: 'figure',
        artifact_ref: ARTIFACT_NULL,
        revision_ref: REVISION_NULL,
        format: 'png',
      },
      {
        block: 'figure',
        artifact_ref: ARTIFACT_THROWS,
        revision_ref: REVISION_THROWS,
        format: 'svg',
      },
    ],
    ...overrides,
  }
}

function makeInput(sourceJson: unknown, format: RenderInput['format'] = 'pdf'): RenderInput {
  return {
    tenantId: TENANT_ID,
    artifactType: 'document',
    sourceJson,
    format,
    role: 'primary',
    revisionRef: REVISION_OK,
  }
}

const figureLoader: FigureLoader = async (figure) => {
  if (figure.revision_ref === REVISION_OK) return { bytes: FIGURE_PNG, mime: 'image/png' }
  if (figure.revision_ref === REVISION_THROWS) {
    throw new ArtifactError('REFERENCE_NOT_ACCESSIBLE', 'figure revision sealed elsewhere')
  }
  return null
}

function rendererWith(
  captures: Array<{ html: string; options: DocumentPdfOptions }>,
  deps: {
    maxPdfBytes?: number
    timeoutMs?: number
    contextFor?: (input: RenderInput) => ArtifactCtx
  } = {},
  loader: FigureLoader = figureLoader,
  pdf: Buffer = PDF_BYTES
) {
  return createDocumentPdfRenderer({
    loadFigure: loader,
    contextFor: deps.contextFor,
    htmlToPdf: async (html, options) => {
      captures.push({ html, options })
      return pdf
    },
    ...(deps.maxPdfBytes !== undefined ? { maxPdfBytes: deps.maxPdfBytes } : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
  })
}

describe('document-pdf renderer adapter', () => {
  it('supports only document/pdf among the artifact gate combinations', () => {
    const renderer = rendererWith([])
    expect(renderer.key).toBe(DOCUMENT_PDF_RENDERER_KEY)
    expect(renderer.supports('document', 'pdf')).toBe(true)
    expect(renderer.supports('document', 'docx')).toBe(false)
    expect(renderer.supports('presentation', 'pdf')).toBe(false)
    expect(renderer.supports('chart', 'svg')).toBe(false)
  })

  it('renders partial evidence for null and failing figures while the PDF still exists', async () => {
    const captures: Array<{ html: string; options: DocumentPdfOptions }> = []
    const renderer = rendererWith(captures)
    const result = await renderer.render(makeInput(specWith()))
    expect(result.mime).toBe(DOCUMENT_PDF_MIME)
    expect(result.buffer).toBe(PDF_BYTES)
    expect(result.evidence).toEqual({
      missing_figure_refs: [
        figureRefKey({ artifact_ref: ARTIFACT_NULL, revision_ref: REVISION_NULL }),
        figureRefKey({ artifact_ref: ARTIFACT_THROWS, revision_ref: REVISION_THROWS }),
      ],
    })
    const { html } = captures[0] as (typeof captures)[number]
    expect(html).toContain('figure-placeholder')
    expect(html).toContain(REVISION_NULL)
    expect(html).toContain(REVISION_THROWS)
    // The loaded figure is a base64 data URI — never an external URL.
    expect(html).toContain(`data:image/png;base64,${FIGURE_PNG.toString('base64')}`)
  })

  it('omits evidence when every figure resolved', async () => {
    const captures: Array<{ html: string; options: DocumentPdfOptions }> = []
    const renderer = rendererWith(captures, {}, async (figure) =>
      figure.revision_ref === REVISION_OK ? { bytes: FIGURE_PNG, mime: 'image/png' } : null
    )
    const result = await renderer.render(
      makeInput({
        schema: 'document.v1',
        title: 'Nur eine Figur',
        blocks: [
          { block: 'figure', artifact_ref: ARTIFACT_OK, revision_ref: REVISION_OK, format: 'png' },
        ],
      })
    )
    expect(result.evidence).toBeUndefined()
  })

  it('escapes every spec text field (XSS regression for model-authored content)', async () => {
    const captures: Array<{ html: string; options: DocumentPdfOptions }> = []
    const renderer = rendererWith(captures)
    await renderer.render(
      makeInput({
        schema: 'document.v1',
        title: '<script>alert(1)</script>',
        blocks: [
          { block: 'heading', level: 2, text: '</h2><img src=x onerror=alert(1)>' },
          { block: 'paragraph', text: "quoted ' & <b>bold</b>" },
          {
            block: 'paragraph',
            text: 'visit https://example.org now',
            marks: [{ type: 'link', start: 6, end: 25, href: 'https://example.org' }],
          },
          { block: 'table', columns: ['<th x>'], rows: [['<td onmouseover=1>']] },
          { block: 'list', items: ['"><svg onload=alert(1)>'], ordered: false },
        ],
      })
    )
    const { html } = captures[0] as (typeof captures)[number]
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).not.toContain('</h2><img')
    expect(html).not.toContain('<svg onload')
    expect(html).not.toContain('<b>bold</b>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('&#39;')
    // A legitimate link survives — escaping must not neuter the inline-mark feature.
    expect(html).toContain('<a href="https://example.org">https://example.org</a>')
  })

  it('renders a Markdown section as headings, emphasis, lists and a complete three-row table', async () => {
    const captures: Array<{ html: string; options: DocumentPdfOptions }> = []
    await rendererWith(captures).render(makeInput({
      schema: 'document.v1',
      title: 'A4-Testseite',
      blocks: [{
        block: 'paragraph',
        text: [
          '# A4-Testseite',
          '',
          'Ein **fetter** Text mit *Betonung* und `Code`.',
          '',
          '## Ausbildung',
          '',
          '- **Erster** Punkt',
          '- Zweiter Punkt',
          '',
          '7. Siebter Punkt',
          '8. Achter Punkt',
          '',
          '| **Feld** | Wert |',
          '| --- | --- |',
          '| Name | Muster Mustermann |',
          '| Ort | Wien, Österreich |',
          '| Zeitraum | 2020 bis heute |',
          '',
          'Letzter Absatz bleibt vollständig.',
        ].join('\n'),
      }],
    }))
    const html = captures[0]!.html
    expect(html).toContain('<h1>A4-Testseite</h1>')
    expect(html).toContain('<h2>Ausbildung</h2>')
    expect(html).toContain('<strong>fetter</strong>')
    expect(html).toContain('<em>Betonung</em>')
    expect(html).toContain('<code>Code</code>')
    expect(html).toContain('<ul>\n<li><strong>Erster</strong> Punkt</li>')
    expect(html).toContain('<ol start="7">')
    expect(html).toContain('<th><strong>Feld</strong></th>')
    expect(html).toContain('<td>Muster Mustermann</td>')
    expect(html).toContain('<td>Wien, Österreich</td>')
    expect(html).toContain('<td>2020 bis heute</td>')
    expect(html.match(/<tr>/g)).toHaveLength(4)
    expect(html).toContain('<p>Letzter Absatz bleibt vollständig.</p>')
    expect(html).not.toContain('**fetter**')
    expect(html).not.toContain('| --- |')
    expect(captures[0]!.options.marginsMm).toEqual({
      top_mm: 16, right_mm: 16, bottom_mm: 16, left_mm: 16,
    })
  })

  it('uses the Chat presenter on PDF text without changing sealed source, inline offsets or URLs', async () => {
    const captures: Array<{ html: string; options: DocumentPdfOptions }> = []
    const source = specWith({
      title: 'Europe/Vienna', blocks: [
        { block: 'heading', level: 2, text: 'Termin: tentative' },
        { block: 'paragraph', text: 'Zeit: Europe/Vienna. [Quelle](https://example.test/Europe/Vienna)' },
        { block: 'paragraph', text: 'Europe/Vienna danach', marks: [{ type: 'bold', start: 0, end: 13 }] },
        { block: 'paragraph', text: 'Europe/Vienna', marks: [{ type: 'code', start: 0, end: 13 }] },
        { block: 'table', columns: ['Europe/Vienna'], rows: [['tentative']] },
        { block: 'list', ordered: false, items: ['Europe/Vienna'] },
        { block: 'figure', artifact_ref: ARTIFACT_OK, revision_ref: REVISION_OK,
          format: 'png', caption: 'Europe/Vienna' },
      ],
    })
    const sealed = JSON.stringify(source)
    await rendererWith(captures).render(makeInput(source))
    const html = captures[0]!.html
    expect(html).toContain('<title>Wiener Zeit</title>')
    expect(html).toContain('<h2>Termin: vorläufig</h2>')
    expect(html).toContain('Zeit: Wiener Zeit.')
    expect(html).toContain('href="https://example.test/Europe/Vienna"')
    expect(html).toContain('<strong>Wiener Zeit</strong> danach')
    expect(html).toContain('<code>Europe/Vienna</code>')
    expect(html).toContain('<th>Wiener Zeit</th>')
    expect(html).toContain('<td>vorläufig</td>')
    expect(html).toContain('<li>Wiener Zeit</li>')
    expect(html).toContain('<figcaption>Wiener Zeit</figcaption>')
    expect(JSON.stringify(source)).toBe(sealed)
  })

  it('keeps Markdown HTML, unsafe URLs and images inert while explicit marks stay literal', async () => {
    const captures: Array<{ html: string; options: DocumentPdfOptions }> = []
    await rendererWith(captures).render(makeInput({
      schema: 'document.v1',
      title: 'Safe Markdown',
      blocks: [
        { block: 'paragraph', text: [
          '<script>alert(1)</script>',
          '',
          '<img src="https://example.test/track" onerror="alert(1)">',
          '',
          '[Unsicher](javascript:alert%281%29)',
          '',
          '[Mail](mailto:person@example.test) und [Web](https://example.test)',
          '',
          '![Bildtext](https://example.test/remote.png)',
        ].join('\n') },
        { block: 'paragraph', text: '**literal**', marks: [{ type: 'bold', start: 0, end: 11 }] },
      ],
    }))
    const html = captures[0]!.html
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;img src=&quot;https://example.test/track&quot;')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img ')
    expect(html).not.toContain('href="javascript:')
    expect(html).toContain('Unsicher (javascript:alert%281%29)')
    expect(html).toContain('<a href="mailto:person@example.test">Mail</a>')
    expect(html).toContain('<a href="https://example.test">Web</a>')
    expect(html).toContain('Bildtext (https://example.test/remote.png)')
    expect(html).toContain('<p><strong>**literal**</strong></p>')
  })

  it('rejects javascript: link marks before Chromium ever sees them', async () => {
    const captures: Array<{ html: string; options: DocumentPdfOptions }> = []
    const renderer = rendererWith(captures)
    await expect(
      renderer.render(
        makeInput({
          schema: 'document.v1',
          title: 't',
          blocks: [
            {
              block: 'paragraph',
              text: 'click here',
              marks: [{ type: 'link', start: 0, end: 5, href: 'javascript:alert(1)' }],
            },
          ],
        })
      )
    ).rejects.toBeInstanceOf(ArtifactError)
    expect(captures).toHaveLength(0)
  })

  it('hands the spec margin configuration and the timeout to the PDF step', async () => {
    const captures: Array<{ html: string; options: DocumentPdfOptions }> = []
    const renderer = rendererWith(captures)
    await renderer.render(makeInput(specWith(), 'pdf'))
    const first = captures[0] as (typeof captures)[number]
    expect(first.options.marginsMm).toEqual({
      top_mm: 16,
      right_mm: 16,
      bottom_mm: 16,
      left_mm: 16,
    })
    expect(first.options.timeoutMs).toBe(DOCUMENT_PDF_TIMEOUT_MS_DEFAULT)

    const custom = rendererWith(captures, { timeoutMs: 1234 })
    await custom.render(
      makeInput(
        specWith({
          margins: { top_mm: 20, right_mm: 15, bottom_mm: 20, left_mm: 15 },
        })
      )
    )
    const second = captures[1] as (typeof captures)[number]
    expect(second.options.marginsMm).toEqual({
      top_mm: 20,
      right_mm: 15,
      bottom_mm: 20,
      left_mm: 15,
    })
    expect(second.options.timeoutMs).toBe(1234)
  })

  it('enforces the max-bytes bound with PAYLOAD_LIMIT', async () => {
    const renderer = rendererWith([], { maxPdfBytes: 8 }, figureLoader, Buffer.alloc(9, 0x25))
    await expect(renderer.render(makeInput(specWith()))).rejects.toMatchObject({
      code: 'PAYLOAD_LIMIT',
    })
  })

  it('rejects an unpinned figure before loading bytes or creating a PDF', async () => {
    const loadFigure = vi.fn<Parameters<FigureLoader>, ReturnType<FigureLoader>>()
    const captures: Array<{ html: string; options: DocumentPdfOptions }> = []
    const renderer = rendererWith(captures, {}, loadFigure)
    await expect(
      renderer.render(
        makeInput(
          specWith({
            blocks: [
              { block: 'figure', artifact_ref: ARTIFACT_OK, revision_ref: 'latest', format: 'png' },
            ],
          })
        )
      )
    ).rejects.toMatchObject({
      code: 'SOURCE_INVALID',
      details: { issues: [expect.objectContaining({ path: 'blocks.0.revision_ref' })] },
    })
    expect(loadFigure).not.toHaveBeenCalled()
    expect(captures).toHaveLength(0)
  })

  it('fails closed on invalid sources and unsupported formats without touching Chromium', async () => {
    const captures: Array<{ html: string; options: DocumentPdfOptions }> = []
    const renderer = rendererWith(captures)
    await expect(
      renderer.render(makeInput({ schema: 'document.v1', title: 'x', unknown_root: 1, blocks: [] }))
    ).rejects.toMatchObject({ code: 'SOURCE_INVALID' })
    await expect(renderer.render(makeInput(specWith(), 'docx'))).rejects.toMatchObject({
      code: 'OUTPUT_UNSUPPORTED',
    })
    expect(captures).toHaveLength(0)
  })

  it('defaults the figure ctx to tenant-only with a null owner (loader must fail closed)', async () => {
    let seenCtx: ArtifactCtx | null = null
    const renderer = rendererWith([], {}, async (_figure, ctx) => {
      seenCtx = ctx
      return { bytes: FIGURE_PNG, mime: 'image/png' }
    })
    await renderer.render(makeInput(specWith()))
    expect(seenCtx).toEqual({ tenant_id: TENANT_ID, owner_user_id: null })
    const wired = rendererWith(
      [],
      { contextFor: () => ({ tenant_id: TENANT_ID, owner_user_id: OWNER_ID }) },
      async (_figure, ctx) => {
        seenCtx = ctx
        return null
      }
    )
    await wired.render(makeInput(specWith()))
    expect(seenCtx).toEqual({ tenant_id: TENANT_ID, owner_user_id: OWNER_ID })
  })
})
