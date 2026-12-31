/**
 * PPW-502 presentation renderer unit tests — slice S7.
 *
 * Includes real pptxgenjs exports through FigureLoader and isolated Chromium figure geometry,
 * plus representative metrics fit/export checks using real Chromium.
 * Owner/live and native Office acceptance remain separate.
 * Also proves: adapter supports()/key wiring, HTML deck ORDER invariance, figure
 * alt-text marking ('artifact:<revision_ref>'), the PDF page-count precheck, and the pptx
 * OOXML reverse parser including the title-sequence validator that makes the deck order a
 * falsifiable claim (L05(a) evidence: a shuffled export MUST fail).
 *
 * revision refs are uuids (Main-Praezisierung: artifact_revision PK, no rev_ format).
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chromium } from 'playwright'
import { XMLParser } from 'fast-xml-parser'
import {
  measurePresentationFit,
  PRESENTATION_PDF_RENDERER_KEY,
  PRESENTATION_PPTX_RENDERER_KEY,
  PresentationRenderError,
  buildDeckHtml,
  createPresentationAdapters,
  escapeHtml,
  extractPptxSlideTitle,
  inspectPdfPageCount,
  presentationPdfRenderer,
  presentationPptxRenderer,
  readPptxEntries,
  validatePptxEntries,
} from './presentationRenderer'
import {
  PRESENTATION_THEME,
  type PresentationSpec,
  type PresentationTheme,
} from './presentationSpec'
import { repairOverflowingSlides } from '../../services/audio-presentation/audioPresentationFit'
import {
  applyPresentationTemplatePatch,
  builtinPresentationTemplate,
  presentationThemeFromTemplate,
} from '../templates/presentationTemplate'

const ARTIFACT_REF = `art_${'abcdefghjkmnpqrstuvwxyz2'.slice(0, 22)}`
const REVISION_A = '11111111-2222-4333-8444-555555555555'
const REVISION_B = '6f1d2c3b-4a59-4b68-9c77-8d9e0f1a2b3c'
// Valid 1×1 PNG; no owner artifacts or filesystem fixtures.
const FIGURE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
)

function threeSlideSpec(): PresentationSpec {
  return {
    schema: 'presentation.v1',
    slides: [
      { layout: 'title', title: 'First', body: 'subtitle' },
      { layout: 'bullets', title: 'Second', bullets: ['alpha', 'beta'] },
      {
        layout: 'figure',
        title: 'Third',
        figure: { artifact_ref: ARTIFACT_REF, revision_ref: REVISION_A, format: 'png' },
      },
    ],
  }
}

// ---------------------------------------------------------------------------
// adapter wiring (S7 contract: presentation → [pdf, pptx], nothing else)
// ---------------------------------------------------------------------------

describe('presentation adapter registration surface', () => {
  it('exposes exactly two adapters with the contract keys', () => {
    const adapters = createPresentationAdapters({ loadFigure: null })
    expect(adapters.map((adapter) => adapter.key)).toEqual([
      PRESENTATION_PDF_RENDERER_KEY,
      PRESENTATION_PPTX_RENDERER_KEY,
    ])
    expect(presentationPdfRenderer.key).toBe(PRESENTATION_PDF_RENDERER_KEY)
    expect(presentationPptxRenderer.key).toBe(PRESENTATION_PPTX_RENDERER_KEY)
  })

  it('supports presentation→pdf and presentation→pptx only', () => {
    expect(presentationPdfRenderer.supports('presentation', 'pdf')).toBe(true)
    expect(presentationPptxRenderer.supports('presentation', 'pptx')).toBe(true)
    expect(presentationPdfRenderer.supports('presentation', 'pptx')).toBe(false)
    expect(presentationPptxRenderer.supports('presentation', 'pdf')).toBe(false)
    expect(presentationPdfRenderer.supports('document', 'pdf')).toBe(false)
    expect(presentationPptxRenderer.supports('chart', 'png')).toBe(false)
    expect(presentationPdfRenderer.supports('presentation', 'docx')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// PDF projection: order invariance + figure marking
// ---------------------------------------------------------------------------

describe('buildDeckHtml', () => {
  it('keeps notes out of the normal slide and PDF HTML, including hostile notes', () => {
    const spec = threeSlideSpec()
    const htmlWithoutNotes = buildDeckHtml(spec, new Map())
    const notes = 'PRIVATE_NOTES Grüße\n<script>alert("notes")</script>& <aside>Secret</aside>'
    const withNotes = {
      ...spec,
      slides: spec.slides.map((slide) => ({ ...slide, notes })),
    }
    const before = structuredClone(withNotes)
    const html = buildDeckHtml(withNotes, new Map())
    expect(html).toBe(htmlWithoutNotes)
    expect(html).not.toContain('PRIVATE_NOTES')
    expect(html).not.toContain('Secret')
    expect(withNotes).toEqual(before)
  })

  it('renders semantic escaped table headers/cells in order and keeps notes private', () => {
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [
        {
          layout: 'table',
          title: 'Table & title',
          headers: ['<Name>', 'Value'],
          rows: [
            ['Öl & <x>', ''],
            ['Last', '42'],
          ],
          notes: 'PRIVATE_TABLE_NOTES',
        },
        { layout: 'table', title: 'Headers only', headers: ['H'], rows: [] },
      ],
    }
    const before = structuredClone(spec)
    const html = buildDeckHtml(spec, new Map())
    expect(html).toContain(
      '<table class="slide-table"><thead><tr><th scope="col"><div class="slide-table-cell">&lt;Name&gt;</div></th>'
    )
    expect(html).toContain(
      '<tbody><tr><td><div class="slide-table-cell">Öl &amp; &lt;x&gt;</div></td><td><div class="slide-table-cell"></div></td></tr>'
    )
    expect(html).toContain('</thead><tbody></tbody></table>')
    expect(html).not.toContain('PRIVATE_TABLE_NOTES')
    expect(html).not.toContain('<x>')
    expect(
      [...html.matchAll(/data-slide-index="(\d+)"/g)].map((match) => Number(match[1]))
    ).toEqual([0, 1])
    expect(spec).toEqual(before)
  })

  it('emits sections in strict array order — the shuffled expectation must NOT match', () => {
    const spec = threeSlideSpec()
    const html = buildDeckHtml(spec, new Map())
    const indexes = [...html.matchAll(/data-slide-index="(\d+)"/g)].map((match) => Number(match[1]))
    expect(indexes).toEqual([0, 1, 2])
    const titles = [...html.matchAll(/<h1 class="slide-title">([^<]*)<\/h1>/g)].map(
      (match) => match[1]
    )
    expect(titles).toEqual(['First', 'Second', 'Third'])
    expect(titles).not.toEqual(['Third', 'First', 'Second'])
    expect(titles).not.toEqual(['Second', 'First', 'Third'])
  })

  it('keeps every slide on exactly one forced 16:9 page and marks the last one', () => {
    const html = buildDeckHtml(threeSlideSpec(), new Map())
    expect((html.match(/<section /g) ?? []).length).toBe(3)
    expect(html).toContain('slide-final')
    expect(html).toContain('@page { size: 960pt 540pt; margin: 0; }')
    expect(html).toContain('data-slide-count="3"')
  })

  it('labels loaded figures with the artifact:<revision_ref> alt text', () => {
    const spec = threeSlideSpec()
    const html = buildDeckHtml(
      spec,
      new Map([[2, { marker: `artifact:${REVISION_A}`, mime: 'image/png', base64: 'QUJDRA==' }]])
    )
    expect(html).toContain(`alt="artifact:${REVISION_A}"`)
    expect(html).toContain(`data-figure-ref="artifact:${REVISION_A}"`)
    expect(html).toContain('src="data:image/png;base64,QUJDRA=="')
  })

  it('renders an explicit placeholder for unloadable figures (never a silent drop)', () => {
    const spec = threeSlideSpec()
    const html = buildDeckHtml(spec, new Map())
    expect(html).toContain('slide-figure-missing')
    expect(html).toContain(`data-missing-figure-ref="artifact:${REVISION_A}"`)
    expect(html).toContain('Figure unavailable: artifact:11111111-2222-4333-8444-555555555555')
  })

  it('escapes injected text so spec payloads cannot break out of the reviewed template', () => {
    const hostile: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [{ layout: 'title', title: '<script>alert(1)</script>"x"', bullets: undefined }],
    }
    const html = buildDeckHtml(hostile, new Map())
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&lt;script&gt;')
    expect(escapeHtml("a'b&c")).toBe('a&#39;b&amp;c')
  })
})

// ---------------------------------------------------------------------------
// PDF page-count precheck (Main decision: no pdf-lib; evidence-flagged probe)
// ---------------------------------------------------------------------------

describe('inspectPdfPageCount', () => {
  it('counts page objects and cross-reads the pages tree on uncompressed output', () => {
    const pdf = Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type /Pages /Kids [2 0 R 3 0 R 4 0 R]/Count 3>>endobj\n' +
        '2 0 obj<</Type /Page>>endobj\n3 0 obj<</Type /Page>>endobj\n4 0 obj<</Type /Page>>endobj\n%%EOF',
      'latin1'
    )
    const check = inspectPdfPageCount(pdf)
    expect(check.pageObjectCount).toBe(3)
    expect(check.pagesTreeCount).toBe(3)
    expect(check.method).toBe('page-object-regex+pages-tree-count')
    expect(check.observedPageCount).toBe(3)
  })

  it('never mistakes /Type /Pages for a page object', () => {
    const pdf = Buffer.from('%PDF-1.4\n<</Type /Pages /Count 2>>\n%%EOF', 'latin1')
    const check = inspectPdfPageCount(pdf)
    expect(check.pageObjectCount).toBeNull()
    expect(check.pagesTreeCount).toBe(2)
    expect(check.method).toBe('pages-tree-count')
  })

  it('degrades to the documented precheck_only evidence value when both signals are hidden', () => {
    const pdf = Buffer.from('%PDF-1.7\n<</Type /ObjStm /N 5>>\n%%EOF', 'latin1')
    const check = inspectPdfPageCount(pdf)
    expect(check.method).toBe('precheck_only')
    expect(check.observedPageCount).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// PPTX OOXML reverse parse (title-sequence validator = L05(a) proof)
// ---------------------------------------------------------------------------

const VALIDATOR_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
})

function slidePartXml(title: string, descr?: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<p:cSld><p:spTree>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>' +
    `<p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>` +
    (descr === undefined
      ? ''
      : `<p:pic><p:nvPicPr><p:cNvPr id="3" name="Picture 2" descr="${descr}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId3"/></p:blipFill><p:spPr/></p:pic>`) +
    '</p:spTree></p:cSld></p:sld>'
  )
}

function presentationPartXml(slideCount: number): string {
  const ids = Array.from(
    { length: slideCount },
    (_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`
  ).join('')
  return (
    '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
    `<p:sldIdLst>${ids}</p:sldIdLst>` +
    '<p:sldSz cx="12192000" cy="6858000"/></p:presentation>'
  )
}

function relsPartXml(slideCount: number): string {
  const rels = Array.from(
    { length: slideCount },
    (_, i) =>
      `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`
  ).join('')
  return `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>${rels}</Relationships>`
}

function contentTypesXml(slideCount: number): string {
  const overrides = Array.from(
    { length: slideCount },
    (_, i) =>
      `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
  ).join('')
  return (
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
    `${overrides}</Types>`
  )
}

function twoSlideEntries(
  titles: [string, string],
  secondSlideDescr?: string
): Record<string, string> {
  return {
    '[Content_Types].xml': contentTypesXml(2),
    'ppt/presentation.xml': presentationPartXml(2),
    'ppt/_rels/presentation.xml.rels': relsPartXml(2),
    'ppt/slides/slide1.xml': slidePartXml(titles[0]),
    'ppt/slides/slide2.xml': slidePartXml(titles[1], secondSlideDescr),
  }
}

function twoSlideSpec(secondIsFigure: boolean): PresentationSpec {
  return {
    schema: 'presentation.v1',
    slides: [
      { layout: 'title', title: 'Alpha' },
      secondIsFigure
        ? {
            layout: 'figure',
            title: 'Beta',
            figure: { artifact_ref: ARTIFACT_REF, revision_ref: REVISION_B, format: 'svg' },
          }
        : { layout: 'bullets', title: 'Beta', bullets: ['x'] },
    ],
  }
}

describe('validatePptxEntries (OOXML reverse parse)', () => {
  it('accepts a faithful export and returns count, ordered paths, titles and markers', () => {
    const entries = twoSlideEntries(['Alpha', 'Beta'], `artifact:${REVISION_B}`)
    const result = validatePptxEntries(
      entries,
      twoSlideSpec(true),
      new Map([[1, `artifact:${REVISION_B}`]])
    )
    expect(result.slideCount).toBe(2)
    expect(result.slidePaths).toEqual(['ppt/slides/slide1.xml', 'ppt/slides/slide2.xml'])
    expect(result.titles).toEqual(['Alpha', 'Beta'])
    expect(result.altTextMarkers).toEqual([`artifact:${REVISION_B}`])
  })

  it('fails a shuffled slide order — the title sequence is checked at the array index', () => {
    const entries = twoSlideEntries(['Beta', 'Alpha'])
    let caught: unknown
    try {
      validatePptxEntries(entries, twoSlideSpec(false), new Map())
      throw new Error('shuffled deck unexpectedly passed validation')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PresentationRenderError)
    const validationError = caught as PresentationRenderError
    expect(validationError.code).toBe('VALIDATION_FAILED')
    expect(validationError.details?.['index']).toBe(0)
    expect(validationError.details?.['expected_title']).toBe('Alpha')
    expect(validationError.details?.['observed_title']).toBe('Beta')
  })

  it('fails when the exported slide count differs from the spec', () => {
    const entries = twoSlideEntries(['Alpha', 'Beta'])
    entries['ppt/presentation.xml'] = presentationPartXml(1)
    entries['ppt/_rels/presentation.xml.rels'] = relsPartXml(1)
    entries['[Content_Types].xml'] = contentTypesXml(1)
    expect(() => validatePptxEntries(entries, twoSlideSpec(false), new Map())).toThrow(
      PresentationRenderError
    )
  })

  it('fails when a loaded figure lost its artifact:<revision_ref> alt text', () => {
    const entries = twoSlideEntries(['Alpha', 'Beta'])
    expect(() =>
      validatePptxEntries(entries, twoSlideSpec(true), new Map([[1, `artifact:${REVISION_B}`]]))
    ).toThrow(/alt-text marker/)
  })
})

describe('extractPptxSlideTitle', () => {
  it('prefers the title placeholder shape even when another text shape comes first', () => {
    const xml =
      '<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="4" name="Deco"/><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Zzz</a:t></a:r></a:p></p:txBody></p:sp>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Real Title</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sld>'
    expect(extractPptxSlideTitle(VALIDATOR_PARSER.parse(xml) as Record<string, unknown>)).toBe(
      'Real Title'
    )
  })
})

// ---------------------------------------------------------------------------
// OOXML ZIP container read (self-built reader, node:zlib — zero new deps)
// ---------------------------------------------------------------------------

function buildZip(files: Array<{ name: string; data: string }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8')
    const content = Buffer.from(file.data, 'utf8')
    const deflated = deflateRawSync(content)
    const useDeflate = deflated.length < content.length
    const payload = useDeflate ? deflated : content
    const method = useDeflate ? 8 : 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(content.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, payload)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(content.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + payload.length
  }
  const centralDirectory = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralDirectory.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDirectory, eocd])
}

describe('readPptxEntries (zip container)', () => {
  it('decodes stored and deflated XML parts and skips media', () => {
    const fixture = twoSlideEntries(['Alpha', 'Beta'], `artifact:${REVISION_B}`)
    const files = [
      ...Object.entries(fixture).map(([name, data]) => ({ name, data })),
      { name: 'ppt/media/image1.png', data: '\u0000\u0089PNG\u0000' },
    ]
    const entries = readPptxEntries(buildZip(files))
    expect(Object.keys(entries).sort()).toEqual(Object.keys(fixture).sort())
    expect(entries['ppt/slides/slide2.xml']).toContain(`artifact:${REVISION_B}`)
    expect(entries['[Content_Types].xml']).toContain('presentationml.slide+xml')
  })

  it('feeds the reverse parser end-to-end from raw container bytes', () => {
    const fixture = twoSlideEntries(['Alpha', 'Beta'], `artifact:${REVISION_B}`)
    const container = buildZip(Object.entries(fixture).map(([name, data]) => ({ name, data })))
    const result = validatePptxEntries(
      readPptxEntries(container),
      twoSlideSpec(true),
      new Map([[1, `artifact:${REVISION_B}`]])
    )
    expect(result.titles).toEqual(['Alpha', 'Beta'])
  })

  it('rejects non-zip input fail-closed', () => {
    expect(() => readPptxEntries(Buffer.from('this is not a zip archive'))).toThrow(/EOCD/)
  })
})

// Read binary media independently of the production XML-only OOXML validator.
function readPptxMedia(archive: Buffer): Buffer[] {
  const eocd = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  expect(eocd).toBeGreaterThanOrEqual(0)
  const media: Buffer[] = []
  let cursor = archive.readUInt32LE(eocd + 16)
  for (let index = 0; index < archive.readUInt16LE(eocd + 10); index++) {
    const method = archive.readUInt16LE(cursor + 10)
    const size = archive.readUInt32LE(cursor + 20)
    const nameLength = archive.readUInt16LE(cursor + 28)
    const name = archive.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    const local = archive.readUInt32LE(cursor + 42)
    cursor +=
      46 + nameLength + archive.readUInt16LE(cursor + 30) + archive.readUInt16LE(cursor + 32)
    if (!name.startsWith('ppt/media/') || !name.endsWith('.png')) continue
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28)
    const payload = archive.subarray(start, start + size)
    expect([0, 8]).toContain(method)
    media.push(method === 8 ? inflateRawSync(payload) : payload)
  }
  return media
}

describe('presentation PPTX figure export', () => {
  it('embeds the actual FigureLoader PNG bytes with revision alt text and ordered titles', async () => {
    // Valid 1×1 PNG, kept inline so this regression needs no owner artifacts or filesystem fixtures.
    const png = FIGURE_PNG
    const loadedRefs: string[] = []
    const adapters = createPresentationAdapters({
      loadFigure: async (figure) => {
        loadedRefs.push(figure.revision_ref)
        return { bytes: png, mime: 'image/png' }
      },
    })
    const rendered = await adapters[1].render({
      tenantId: 'test-tenant',
      artifactType: 'presentation',
      sourceJson: threeSlideSpec(),
      format: 'pptx',
      role: 'primary',
      revisionRef: REVISION_B,
      owner_user_id: 'test-owner',
    })
    expect(loadedRefs).toEqual([REVISION_A])
    const media = readPptxMedia(rendered.buffer)
    expect(media).toHaveLength(1)
    expect(media[0]).toEqual(png)
    const validation = validatePptxEntries(
      readPptxEntries(rendered.buffer),
      threeSlideSpec(),
      new Map([[2, `artifact:${REVISION_A}`]])
    )
    expect(validation.titles).toEqual(['First', 'Second', 'Third'])
    expect(validation.altTextMarkers).toEqual([`artifact:${REVISION_A}`])
    expect(rendered.evidence?.missing_figure_refs).toEqual([])
  })
})

describe('figure shared geometry', () => {
  it('matches real HTML and native PPTX boxes with captions, no captions and missing figures', async () => {
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [
        {
          layout: 'figure',
          title: 'Loaded caption',
          body: '  Jän: 10 · Feb: 20 · Mär: 15\nQuelle: vorhandenes, exakt gepinntes Chart  ',
          figure: { artifact_ref: ARTIFACT_REF, revision_ref: REVISION_A, format: 'png' },
        },
        {
          layout: 'figure',
          title: 'Loaded without caption',
          figure: { artifact_ref: ARTIFACT_REF, revision_ref: REVISION_A, format: 'png' },
        },
        {
          layout: 'figure',
          title: 'Missing caption',
          body: 'Missing figure caption\nKeine Bildbytes verfügbar',
          figure: { artifact_ref: ARTIFACT_REF, revision_ref: REVISION_B, format: 'png' },
        },
      ],
    }
    const before = structuredClone(spec)
    const loadedRefs: string[] = []
    const adapters = createPresentationAdapters({
      loadFigure: async (ref) => {
        loadedRefs.push(ref.revision_ref)
        return ref.revision_ref === REVISION_A ? { bytes: FIGURE_PNG, mime: 'image/png' } : null
      },
    })
    const input = {
      tenantId: 'test-tenant',
      artifactType: 'presentation' as const,
      sourceJson: spec,
      format: 'pptx' as const,
      role: 'primary',
      revisionRef: REVISION_B,
      owner_user_id: 'test-owner',
    }
    const rendered = await adapters[1].render(input)
    expect(loadedRefs).toEqual([REVISION_A, REVISION_A, REVISION_B])
    expect(readPptxMedia(rendered.buffer)).toEqual([FIGURE_PNG, FIGURE_PNG])
    expect(rendered.evidence?.missing_figure_refs).toEqual([`artifact:${REVISION_B}`])
    const entries = readPptxEntries(rendered.buffer)
    const parser = new XMLParser({
      ignoreAttributes: false,
      parseTagValue: false,
      trimValues: false,
    })
    type Transform = {
      'a:off': { '@_x': string; '@_y': string }
      'a:ext': { '@_cx': string; '@_cy': string }
    }
    const nativeBox = (transform: Transform) => ({
      x: Number(transform['a:off']['@_x']) / 12700,
      y: Number(transform['a:off']['@_y']) / 12700,
      w: Number(transform['a:ext']['@_cx']) / 12700,
      h: Number(transform['a:ext']['@_cy']) / 12700,
    })
    const assertBox = (
      actual: { x: number; y: number; w: number; h: number },
      expected: typeof actual
    ) => {
      for (const key of ['x', 'y', 'w', 'h'] as const)
        expect(actual[key]).toBeCloseTo(expected[key], 1)
    }
    const titleBox = { x: 40, y: 40, w: 880, h: 72 }
    const captionBox = { x: 40, y: 435.2, w: 880, h: 64.8 }
    const imageBoxes = [312.8, 377.6, 312.8].map((h) => ({ x: 40, y: 122.4, w: 880, h }))
    spec.slides.forEach((slide, index) => {
      const tree = parser.parse(entries[`ppt/slides/slide${index + 1}.xml`])['p:sld']['p:cSld'][
        'p:spTree'
      ]
      const shapes = (Array.isArray(tree['p:sp']) ? tree['p:sp'] : [tree['p:sp']]) as {
        'p:spPr': { 'a:xfrm': Transform }
        'p:txBody': {
          'a:p':
            | { 'a:r'?: { 'a:t': string } | { 'a:t': string }[] }
            | { 'a:r'?: { 'a:t': string } | { 'a:t': string }[] }[]
        }
      }[]
      const title = shapes.find((shape) => JSON.stringify(shape).includes(slide.title))!
      assertBox(nativeBox(title['p:spPr']['a:xfrm']), titleBox)
      const image =
        index === 2
          ? shapes.find((shape) => JSON.stringify(shape).includes('Figure unavailable:'))!
          : tree['p:pic']
      assertBox(nativeBox(image['p:spPr']['a:xfrm']), imageBoxes[index])
      if (slide.body !== undefined) {
        const caption = shapes[shapes.length - 1]
        assertBox(nativeBox(caption['p:spPr']['a:xfrm']), captionBox)
        const paragraphs = caption['p:txBody']['a:p']
        const text = (Array.isArray(paragraphs) ? paragraphs : [paragraphs])
          .map((paragraph) => {
            const runs = paragraph['a:r']
            return (Array.isArray(runs) ? runs : runs ? [runs] : [])
              .map((run) => run['a:t'])
              .join('')
          })
          .join('\n')
        expect(text).toBe(slide.body)
      }
    })
    const figures = new Map(
      [0, 1].map((index) => [
        index,
        {
          marker: `artifact:${REVISION_A}`,
          mime: 'image/png',
          base64: FIGURE_PNG.toString('base64'),
        },
      ])
    )
    const browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    })
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
      await context.route('**/*', (route) => route.abort())
      const page = await context.newPage()
      await page.emulateMedia({ media: 'print' })
      await page.setContent(buildDeckHtml(spec, figures), { waitUntil: 'load' })
      const boxes = await page.evaluate(async () => {
        type Element = {
          innerText: string
          getBoundingClientRect(): { x: number; y: number; width: number; height: number }
          querySelector(selector: string): Element | null
        }
        const doc = (
          globalThis as unknown as {
            document: {
              fonts: { ready: Promise<unknown> }
              querySelectorAll(selector: string): ArrayLike<Element>
            }
          }
        ).document
        await doc.fonts.ready
        return Array.from(doc.querySelectorAll('section[data-slide-index]')).map((slide) => {
          const origin = slide.getBoundingClientRect()
          const bounds = (selector: string) => {
            const node = slide.querySelector(selector)
            if (!node) return null
            const rect = node.getBoundingClientRect()
            return {
              x: (rect.x - origin.x) * 0.75,
              y: (rect.y - origin.y) * 0.75,
              w: rect.width * 0.75,
              h: rect.height * 0.75,
            }
          }
          return {
            title: bounds('.slide-title'),
            image: bounds('img, .slide-figure-missing'),
            caption: bounds('.slide-caption'),
            captionText: slide.querySelector('.slide-caption')?.innerText ?? null,
            captionWhitespace: slide.querySelector('.slide-caption')
              ? (
                  globalThis as unknown as {
                    getComputedStyle(element: Element): { whiteSpace: string }
                  }
                ).getComputedStyle(slide.querySelector('.slide-caption')!).whiteSpace
              : null,
          }
        })
      })
      boxes.forEach((box, index) => {
        assertBox(box.title!, titleBox)
        assertBox(box.image!, imageBoxes[index])
        if (index === 1) expect(box.caption).toBeNull()
        else {
          assertBox(box.caption!, captionBox)
          expect(box.caption!.y).toBeGreaterThanOrEqual(box.image!.y + box.image!.h - 0.1)
          expect(box.captionText).toBe(spec.slides[index].body)
          expect(box.captionWhitespace).toBe('pre-wrap')
        }
      })
    } finally {
      await browser.close()
    }
    for (const field of ['title', 'body'] as const) {
      const overflow = {
        ...spec,
        slides: [
          {
            ...spec.slides[0],
            [field]: field === 'title' ? 'W'.repeat(300) : 'Caption line\n'.repeat(100),
          },
        ],
      }
      for (const format of ['pdf', 'pptx'] as const) {
        await expect(
          adapters[format === 'pdf' ? 0 : 1].render({ ...input, format, sourceJson: overflow })
        ).rejects.toMatchObject({
          code: 'VALIDATION_FAILED',
          details: { validator: 'settled-print-dom-fit', overflowing_slide_paths: ['slides.0'] },
        })
      }
    }
    expect(spec).toEqual(before)
  }, 30_000)
})

describe('title shared geometry', () => {
  it('keeps literal cover text in matching real print and editable PPTX regions', async () => {
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [
        { layout: 'title', title: 'Cover', body: 'Short subtitle' },
        { layout: 'title', title: 'Only title' },
        {
          layout: 'title',
          title: 'Umsatz und Ziele für Österreich\nNächste Schritte und Ausblick',
          body: '  Österreich & <Plan>: Umsatz, Kosten und Ziele für das Quartal.\nUmsatz 1.234,50 € und offene Aufgaben: 0.\nNächste Schritte bleiben in dieser Reihenfolge.  ',
          notes: 'PRIVATE_COVER_NOTES\nKeep this separate.',
        },
      ],
    }
    const before = structuredClone(spec)
    const input = {
      tenantId: 'test-tenant',
      artifactType: 'presentation' as const,
      sourceJson: spec,
      role: 'primary',
      revisionRef: REVISION_B,
      owner_user_id: 'test-owner',
    }
    const adapters = createPresentationAdapters({ loadFigure: null })
    const pdf = await adapters[0].render({ ...input, format: 'pdf' })
    expect(pdf.buffer.subarray(0, 5).toString()).toBe('%PDF-')
    const pptx = await adapters[1].render({ ...input, format: 'pptx' })
    const entries = readPptxEntries(pptx.buffer)
    const parser = new XMLParser({
      ignoreAttributes: false,
      parseTagValue: false,
      trimValues: false,
    })
    type Paragraph = { 'a:r'?: { 'a:t': string } | { 'a:t': string }[] }
    type Shape = {
      'p:txBody': { 'a:p': Paragraph | Paragraph[]; 'a:bodyPr': { '@_anchor': string } }
      'p:spPr': {
        'a:xfrm': {
          'a:off': { '@_x': string; '@_y': string }
          'a:ext': { '@_cx': string; '@_cy': string }
        }
      }
    }
    const titleBox = [40, 216, 880, 115.2]
    const bodyBox = [40, 345.6, 880, 100.8]
    const equalBox = (actual: number[], expected: number[]) =>
      actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 1))
    spec.slides.forEach((slide, index) => {
      const xml = entries[`ppt/slides/slide${index + 1}.xml`]
      expect(xml).not.toContain('<p:pic>')
      expect(xml).not.toContain('<a:normAutofit')
      expect(xml).not.toContain('PRIVATE_COVER_NOTES')
      const parsed = parser.parse(xml)['p:sld']['p:cSld']['p:spTree']['p:sp']
      const shapes = (Array.isArray(parsed) ? parsed : [parsed]) as Shape[]
      expect(shapes).toHaveLength(slide.body === undefined ? 1 : 2)
      shapes.forEach((shape, shapeIndex) => {
        expect(shape['p:txBody']['a:bodyPr']['@_anchor']).toBe('ctr')
        const transform = shape['p:spPr']['a:xfrm']
        equalBox(
          [
            Number(transform['a:off']['@_x']),
            Number(transform['a:off']['@_y']),
            Number(transform['a:ext']['@_cx']),
            Number(transform['a:ext']['@_cy']),
          ].map((value) => value / 12700),
          shapeIndex === 0 ? titleBox : bodyBox
        )
        const paragraphs = shape['p:txBody']['a:p']
        const text = (Array.isArray(paragraphs) ? paragraphs : [paragraphs])
          .map((paragraph) => {
            const runs = paragraph['a:r']
            return (Array.isArray(runs) ? runs : runs ? [runs] : [])
              .map((run) => run['a:t'])
              .join('')
          })
          .join('\n')
        expect(text).toBe(shapeIndex === 0 ? slide.title : slide.body)
      })
    })
    expect(entries['ppt/notesSlides/notesSlide3.xml']).toContain('PRIVATE_COVER_NOTES')
    const browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    })
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
      await context.route('**/*', (route) => route.abort())
      const page = await context.newPage()
      await page.emulateMedia({ media: 'print' })
      await page.setContent(buildDeckHtml(spec, new Map()), { waitUntil: 'load' })
      const projected = await page.evaluate(async () => {
        type Element = {
          textContent: string | null
          getBoundingClientRect(): { x: number; y: number; width: number; height: number }
          querySelectorAll(selector: string): ArrayLike<Element>
        }
        const doc = (
          globalThis as unknown as {
            document: {
              fonts: { ready: Promise<unknown> }
              querySelectorAll(selector: string): ArrayLike<Element>
            }
          }
        ).document
        await doc.fonts.ready
        return Array.from(doc.querySelectorAll('section[data-layout="title"]')).map((slide) => {
          const origin = slide.getBoundingClientRect()
          return Array.from(slide.querySelectorAll('.slide-title, .slide-subtitle')).map((node) => {
            const rect = node.getBoundingClientRect()
            const style = (
              globalThis as unknown as {
                getComputedStyle(element: Element): { alignItems: string; whiteSpace: string }
              }
            ).getComputedStyle(node)
            return {
              text: node.textContent,
              box: [
                (rect.x - origin.x) * 0.75,
                (rect.y - origin.y) * 0.75,
                rect.width * 0.75,
                rect.height * 0.75,
              ],
              align: style.alignItems,
              whitespace: style.whiteSpace,
            }
          })
        })
      })
      projected.forEach((nodes, index) => {
        expect(nodes.map((node) => node.text)).toEqual(
          spec.slides[index].body === undefined
            ? [spec.slides[index].title]
            : [spec.slides[index].title, spec.slides[index].body]
        )
        nodes.forEach((node, nodeIndex) => {
          equalBox(node.box, nodeIndex === 0 ? titleBox : bodyBox)
          expect(node.align).toBe('center')
          expect(node.whitespace).toBe('pre-wrap')
        })
      })
    } finally {
      await browser.close()
    }
    expect(spec).toEqual(before)
  }, 30_000)

  it.each(['pdf', 'pptx'] as const)(
    'refuses title and subtitle overflow before %s output',
    async (format) => {
      const adapter = createPresentationAdapters({ loadFigure: null })[format === 'pdf' ? 0 : 1]
      for (const field of ['title', 'body'] as const) {
        const spec: PresentationSpec = {
          schema: 'presentation.v1',
          slides: [
            {
              layout: 'title',
              title: 'Cover',
              body: 'Subtitle',
              [field]: field === 'title' ? 'W'.repeat(300) : 'long subtitle '.repeat(700),
            },
          ],
        }
        const before = structuredClone(spec)
        await expect(
          adapter.render({
            tenantId: 'test-tenant',
            artifactType: 'presentation',
            sourceJson: spec,
            format,
            role: 'primary',
            revisionRef: REVISION_B,
            owner_user_id: 'test-owner',
          })
        ).rejects.toMatchObject({
          code: 'VALIDATION_FAILED',
          details: { validator: 'settled-print-dom-fit', overflowing_slide_paths: ['slides.0'] },
        })
        expect(spec).toEqual(before)
      }
    },
    30_000
  )
})

describe('bullets shared geometry', () => {
  it('keeps source paragraphs in matching real print and editable PPTX regions', async () => {
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [
        {
          layout: 'bullets',
          title: 'Österreich & <Plan>\nNächste Schritte',
          body: '  Umsatz 1.234,50 € und offene Aufgaben: 0.\nDieser Absatz bleibt zusammen.  ',
          bullets: ['Erste Aufgabe\nFortsetzung ohne neuen Bullet', '  Zweite: Grüße & <Ende>  '],
          notes: 'PRIVATE_BULLET_NOTES\nPreserve order.',
        },
        { layout: 'bullets', title: 'Only bullets', bullets: ['Alpha', 'Beta\nGamma', 'Delta'] },
      ],
    }
    const before = structuredClone(spec)
    const input = {
      tenantId: 'test-tenant',
      artifactType: 'presentation' as const,
      sourceJson: spec,
      role: 'primary',
      revisionRef: REVISION_B,
      owner_user_id: 'test-owner',
    }
    const adapters = createPresentationAdapters({ loadFigure: null })
    const pptx = await adapters[1].render({ ...input, format: 'pptx' })
    const entries = readPptxEntries(pptx.buffer)
    const parser = new XMLParser({
      ignoreAttributes: false,
      parseTagValue: false,
      trimValues: false,
    })
    type Shape = {
      'p:txBody': { 'a:bodyPr': { '@_anchor': string; '@_lIns': string; '@_tIns': string } }
      'p:spPr': {
        'a:xfrm': {
          'a:off': { '@_x': string; '@_y': string }
          'a:ext': { '@_cx': string; '@_cy': string }
        }
      }
    }
    const titleBox = [40, 40, 880, 72]
    const contentBox = [40, 122.4, 880, 377.6]
    const equalBox = (actual: number[], expected: number[]) =>
      actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 1))
    spec.slides.forEach((slide, index) => {
      const xml = entries[`ppt/slides/slide${index + 1}.xml`]
      expect(xml).not.toContain('<p:pic>')
      expect(xml).not.toContain('<a:normAutofit')
      expect(xml).not.toContain('PRIVATE_BULLET_NOTES')
      const shapeXml = Array.from(xml.matchAll(/<p:sp>.*?<\/p:sp>/gs), (match) => match[0])
      expect(shapeXml).toHaveLength(2)
      const paragraphXml = Array.from(
        shapeXml[1].matchAll(/<a:p>.*?<\/a:p>/gs),
        (match) => match[0]
      )
      const texts = paragraphXml.map((paragraph) =>
        Array.from(paragraph.matchAll(/<a:t>.*?<\/a:t>|<a:br\s*\/>/gs), (match) =>
          match[0].startsWith('<a:br') ? '\n' : (parser.parse(match[0])['a:t'] as string)
        ).join('')
      )
      expect(texts).toEqual(
        slide.body === undefined ? slide.bullets : [slide.body, ...slide.bullets!]
      )
      paragraphXml.forEach((paragraph, paragraphIndex) => {
        const parsed = parser.parse(paragraph)['a:p']['a:pPr']
        const properties = Array.isArray(parsed) ? parsed[0] : parsed
        const body = slide.body !== undefined && paragraphIndex === 0
        expect(properties['a:lnSpc']['a:spcPts']['@_val']).toBe('2430')
        expect(properties['a:spcAft']['a:spcPts']['@_val']).toBe(body ? '1200' : '800')
        expect(Array.from(paragraph.matchAll(/<a:buChar\s/g))).toHaveLength(body ? 0 : 1)
        if (body) expect(properties['a:buChar']).toBeUndefined()
        else {
          expect(properties['a:buChar']).toBeDefined()
          expect(Number(properties['@_marL']) / 12700).toBe(24)
        }
      })
      shapeXml.forEach((part, shapeIndex) => {
        const shape = parser.parse(part)['p:sp'] as Shape
        const bodyPr = shape['p:txBody']['a:bodyPr']
        expect(bodyPr['@_anchor']).toBe('t')
        expect(bodyPr['@_lIns']).toBe('0')
        expect(bodyPr['@_tIns']).toBe('0')
        const transform = shape['p:spPr']['a:xfrm']
        equalBox(
          [
            Number(transform['a:off']['@_x']),
            Number(transform['a:off']['@_y']),
            Number(transform['a:ext']['@_cx']),
            Number(transform['a:ext']['@_cy']),
          ].map((value) => value / 12700),
          shapeIndex === 0 ? titleBox : contentBox
        )
      })
    })
    expect(entries['ppt/notesSlides/notesSlide1.xml']).toContain('PRIVATE_BULLET_NOTES')
    const pdf = await adapters[0].render({ ...input, format: 'pdf' })
    expect(pdf.buffer.subarray(0, 5).toString()).toBe('%PDF-')
    const browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    })
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
      await context.route('**/*', (route) => route.abort())
      const page = await context.newPage()
      await page.emulateMedia({ media: 'print' })
      await page.setContent(buildDeckHtml(spec, new Map()), { waitUntil: 'load' })
      const projected = await page.evaluate(async () => {
        type Element = {
          textContent: string | null
          getBoundingClientRect(): { x: number; y: number; width: number; height: number }
          querySelectorAll(selector: string): ArrayLike<Element>
        }
        const host = globalThis as unknown as {
          document: {
            fonts: { ready: Promise<unknown> }
            querySelectorAll(selector: string): ArrayLike<Element>
          }
          getComputedStyle(element: Element): {
            lineHeight: string
            marginBottom: string
            paddingLeft: string
            whiteSpace: string
          }
        }
        await host.document.fonts.ready
        return Array.from(host.document.querySelectorAll('section[data-layout="bullets"]')).map(
          (slide) => {
            const origin = slide.getBoundingClientRect()
            const box = (node: Element) => {
              const rect = node.getBoundingClientRect()
              return [
                (rect.x - origin.x) * 0.75,
                (rect.y - origin.y) * 0.75,
                rect.width * 0.75,
                rect.height * 0.75,
              ]
            }
            const regions = Array.from(slide.querySelectorAll('.slide-title, .slide-content'))
            const text = Array.from(slide.querySelectorAll('.slide-body, .slide-bullets li')).map(
              (node) => {
                const style = host.getComputedStyle(node)
                return {
                  text: node.textContent,
                  lineHeight: parseFloat(style.lineHeight) * 0.75,
                  after: parseFloat(style.marginBottom) * 0.75,
                  whitespace: style.whiteSpace,
                  x: box(node)[0],
                }
              }
            )
            const list = Array.from(slide.querySelectorAll('.slide-bullets'))[0]
            return {
              regions: regions.map(box),
              title: regions[0].textContent,
              text,
              indent: parseFloat(host.getComputedStyle(list).paddingLeft) * 0.75,
            }
          }
        )
      })
      projected.forEach((slide, index) => {
        equalBox(slide.regions[0], titleBox)
        equalBox(slide.regions[1], contentBox)
        expect(slide.title).toBe(spec.slides[index].title)
        expect(slide.text.map((node) => node.text)).toEqual(
          spec.slides[index].body === undefined
            ? spec.slides[index].bullets
            : [spec.slides[index].body, ...spec.slides[index].bullets!]
        )
        expect(slide.indent).toBe(24)
        slide.text.forEach((node, textIndex) => {
          const body = spec.slides[index].body !== undefined && textIndex === 0
          expect(node.lineHeight).toBeCloseTo(24.3, 1)
          expect(node.after).toBeCloseTo(body ? 12 : 8, 1)
          expect(node.x).toBeCloseTo(body ? 40 : 64, 1)
          expect(node.whitespace).toBe('pre-wrap')
        })
      })
    } finally {
      await browser.close()
    }
    expect(spec).toEqual(before)
  }, 30_000)

  it.each(['pdf', 'pptx'] as const)(
    'refuses bullets regions overflow before %s output',
    async (format) => {
      const adapter = createPresentationAdapters({ loadFigure: null })[format === 'pdf' ? 0 : 1]
      for (const field of ['title', 'body', 'bullets'] as const) {
        const spec: PresentationSpec = {
          schema: 'presentation.v1',
          slides: [
            {
              layout: 'bullets',
              title: 'Items',
              body: 'Introduction',
              bullets: ['First'],
              [field]:
                field === 'title'
                  ? 'W'.repeat(300)
                  : field === 'body'
                    ? 'long body '.repeat(700)
                    : Array(20).fill('Bullet\nContinuation\nMore'),
            },
          ],
        }
        const before = structuredClone(spec)
        await expect(
          adapter.render({
            tenantId: 'test-tenant',
            artifactType: 'presentation',
            sourceJson: spec,
            format,
            role: 'primary',
            revisionRef: REVISION_B,
            owner_user_id: 'test-owner',
          })
        ).rejects.toMatchObject({
          code: 'VALIDATION_FAILED',
          details: { validator: 'settled-print-dom-fit', overflowing_slide_paths: ['slides.0'] },
        })
        expect(spec).toEqual(before)
      }
    },
    30_000
  )
})

describe('split shared geometry', () => {
  it('keeps both literal panes in matching real print and editable PPTX table regions', async () => {
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [
        {
          layout: 'split',
          title: 'Österreich & <Plan>\nZwei Spalten',
          body: '  Öl & <Links>  \n\nZweite linke Zeile',
          bullets: [
            'Umsatz 1.234,50 €\nOffene Aufgaben: 0',
            '  Grüße & <Rechts>  ',
            'Dritte rechts',
          ],
          notes: 'PRIVATE_SPLIT_NOTES\nKeep separate.',
        },
        { layout: 'split', title: 'Left only', body: 'Nur links' },
        {
          layout: 'split',
          title: 'Right only',
          bullets: Array.from({ length: 8 }, (_, index) => `Rechts ${index}`),
        },
      ],
    }
    const expected = [
      [
        ['  Öl & <Links>  ', 'Umsatz 1.234,50 €\nOffene Aufgaben: 0'],
        ['Zweite linke Zeile', '  Grüße & <Rechts>  '],
        ['', 'Dritte rechts'],
      ],
      [['Nur links', '']],
      Array.from({ length: 8 }, (_, index) => ['', `Rechts ${index}`]),
    ]
    const before = structuredClone(spec)
    const input = {
      tenantId: 'test-tenant',
      artifactType: 'presentation' as const,
      sourceJson: spec,
      role: 'primary',
      revisionRef: REVISION_B,
      owner_user_id: 'test-owner',
    }
    const adapters = createPresentationAdapters({ loadFigure: null })
    const pptx = await adapters[1].render({ ...input, format: 'pptx' })
    const entries = readPptxEntries(pptx.buffer)
    expect(validatePptxEntries(entries, spec, new Map()).titles).toEqual(
      spec.slides.map((slide) => slide.title)
    )
    const parser = new XMLParser({
      ignoreAttributes: false,
      parseTagValue: false,
      trimValues: false,
    })
    const titleBox = [40, 40, 880, 72]
    const equalBox = (actual: number[], expected: number[]) =>
      actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 1))
    const nativeHeights: number[] = []
    spec.slides.forEach((slide, index) => {
      const xml = entries[`ppt/slides/slide${index + 1}.xml`]
      expect(xml).not.toContain('<p:pic>')
      expect(xml).not.toContain('<a:normAutofit')
      expect(xml).not.toContain('PRIVATE_SPLIT_NOTES')
      expect(xml).toContain('<a:lnSpc><a:spcPts val="2160"/></a:lnSpc>')
      expect(xml).toContain('sz="1800"')
      const tree = parser.parse(xml)['p:sld']['p:cSld']['p:spTree']
      const title = tree['p:sp']
      const titleTransform = title['p:spPr']['a:xfrm']
      equalBox(
        [
          Number(titleTransform['a:off']['@_x']),
          Number(titleTransform['a:off']['@_y']),
          Number(titleTransform['a:ext']['@_cx']),
          Number(titleTransform['a:ext']['@_cy']),
        ].map((value) => value / 12700),
        titleBox
      )
      const frame = tree['p:graphicFrame']
      expect(Array.isArray(frame)).toBe(false)
      const table = frame['a:graphic']['a:graphicData']['a:tbl']
      const rows = Array.isArray(table['a:tr']) ? table['a:tr'] : [table['a:tr']]
      const values = rows.map(
        (row: {
          'a:tc': Array<{ 'a:txBody': { 'a:p': unknown }; 'a:tcPr': Record<string, string> }>
        }) =>
          row['a:tc'].map((cell) => {
            const paragraphs = cell['a:txBody']['a:p']
            const list = Array.isArray(paragraphs) ? paragraphs : [paragraphs]
            expect(cell['a:tcPr']['@_marL']).toBe('76200')
            expect(cell['a:tcPr']['@_marT']).toBe('76200')
            return list
              .map((paragraph: { 'a:r'?: { 'a:t': string } | Array<{ 'a:t': string }> }) => {
                const runs = paragraph['a:r']
                return (Array.isArray(runs) ? runs : runs ? [runs] : [])
                  .map((run) => run['a:t'])
                  .join('')
              })
              .join('\n')
          })
      )
      expect(values).toEqual(expected[index])
      expect(
        table['a:tblGrid']['a:gridCol'].map(
          (column: { '@_w': string }) => Number(column['@_w']) / 12700
        )
      ).toEqual([440, 440])
      const rowHeight = Math.min(72, 377.6 / expected[index].length)
      rows.forEach((row: { '@_h': string }) =>
        expect(Number(row['@_h']) / 12700).toBeCloseTo(rowHeight, 1)
      )
      const transform = frame['p:xfrm']
      const height = Number(transform['a:ext']['@_cy']) / 12700
      nativeHeights.push(height)
      equalBox(
        [
          Number(transform['a:off']['@_x']) / 12700,
          Number(transform['a:off']['@_y']) / 12700,
          Number(transform['a:ext']['@_cx']) / 12700,
          height,
        ],
        [40, 122.4, 880, rowHeight * expected[index].length]
      )
    })
    expect(entries['ppt/notesSlides/notesSlide1.xml']).toContain('PRIVATE_SPLIT_NOTES')
    const first = entries['ppt/slides/slide1.xml']
    expect(() =>
      validatePptxEntries(
        {
          ...entries,
          'ppt/slides/slide1.xml': first.replace(/<a:tr h="\d+"/, '<a:tr h="99999999"'),
        },
        spec,
        new Map()
      )
    ).toThrow(/slides.0.*native table bounds/)
    expect(() =>
      validatePptxEntries(
        {
          ...entries,
          'ppt/slides/slide1.xml': first.replace('<a:t>Dritte rechts</a:t>', '<a:t>LOST</a:t>'),
        },
        spec,
        new Map()
      )
    ).toThrow(/slides.0.bullets.2.*changed native table cell data/)
    const pdf = await adapters[0].render({ ...input, format: 'pdf' })
    expect(pdf.buffer.subarray(0, 5).toString()).toBe('%PDF-')
    const browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    })
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
      await context.route('**/*', (route) => route.abort())
      const page = await context.newPage()
      await page.emulateMedia({ media: 'print' })
      await page.setContent(buildDeckHtml(spec, new Map()), { waitUntil: 'load' })
      const projected = await page.evaluate(async () => {
        type Element = {
          textContent: string | null
          getBoundingClientRect(): { x: number; y: number; width: number; height: number }
          querySelectorAll(selector: string): ArrayLike<Element>
        }
        const host = globalThis as unknown as {
          document: {
            fonts: { ready: Promise<unknown> }
            querySelectorAll(selector: string): ArrayLike<Element>
          }
          getComputedStyle(element: Element): {
            paddingLeft: string
            paddingTop: string
            fontSize: string
            lineHeight: string
            whiteSpace: string
          }
        }
        await host.document.fonts.ready
        return Array.from(host.document.querySelectorAll('section[data-layout="split"]')).map(
          (slide) => {
            const origin = slide.getBoundingClientRect()
            const box = (node: Element) => {
              const rect = node.getBoundingClientRect()
              return [
                (rect.x - origin.x) * 0.75,
                (rect.y - origin.y) * 0.75,
                rect.width * 0.75,
                rect.height * 0.75,
              ]
            }
            const title = Array.from(slide.querySelectorAll('.slide-title'))[0]
            const table = Array.from(slide.querySelectorAll('table'))[0]
            const region = Array.from(slide.querySelectorAll('.slide-table-box'))[0]
            return {
              title: title.textContent,
              titleBox: box(title),
              region: box(region),
              table: box(table),
              rows: Array.from(table.querySelectorAll('tr')).map((row) => ({
                height: box(row)[3],
                cells: Array.from(row.querySelectorAll('td')).map((cell) => {
                  const text = Array.from(cell.querySelectorAll('.slide-table-cell'))[0]
                  const style = host.getComputedStyle(cell),
                    textStyle = host.getComputedStyle(text)
                  return {
                    text: text.textContent,
                    width: box(cell)[2],
                    padding: [
                      parseFloat(style.paddingLeft) * 0.75,
                      parseFloat(style.paddingTop) * 0.75,
                    ],
                    font: parseFloat(style.fontSize) * 0.75,
                    line: parseFloat(style.lineHeight) * 0.75,
                    whitespace: textStyle.whiteSpace,
                  }
                }),
              })),
            }
          }
        )
      })
      projected.forEach((slide, index) => {
        expect(slide.title).toBe(spec.slides[index].title)
        equalBox(slide.titleBox, titleBox)
        equalBox(slide.region, [40, 122.4, 880, 377.6])
        expect(slide.rows.map((row) => row.cells.map((cell) => cell.text))).toEqual(expected[index])
        equalBox(slide.table.slice(0, 3), [40, 122.4, 880])
        // Collapsed HTML borders add the .75pt outer stroke around the native table grid.
        expect(Math.abs(slide.table[3] - 0.75 - nativeHeights[index])).toBeLessThanOrEqual(0.1)
        slide.rows.forEach((row) => {
          expect(row.height).toBeCloseTo(Math.min(72, 377.6 / expected[index].length), 1)
          row.cells.forEach((cell) => {
            expect(cell.width).toBeCloseTo(440, 0)
            cell.padding.forEach((value) => expect(value).toBeCloseTo(6, 1))
            expect(cell.font).toBeCloseTo(18, 1)
            expect(cell.line).toBeCloseTo(21.6, 1)
            expect(cell.whitespace).toBe('pre-wrap')
          })
        })
      })
    } finally {
      await browser.close()
    }
    expect(spec).toEqual(before)
  }, 30_000)

  it.each(['pdf', 'pptx'] as const)(
    'refuses either split pane or title overflow before %s output',
    async (format) => {
      const adapter = createPresentationAdapters({ loadFigure: null })[format === 'pdf' ? 0 : 1]
      for (const field of ['title', 'body', 'bullets'] as const) {
        const spec: PresentationSpec = {
          schema: 'presentation.v1',
          slides: [
            {
              layout: 'split',
              title: 'Compare',
              body: 'Left',
              bullets: ['Right'],
              [field]:
                field === 'title'
                  ? 'W'.repeat(300)
                  : field === 'body'
                    ? 'long left '.repeat(700)
                    : ['long right '.repeat(150)],
            },
          ],
        }
        const before = structuredClone(spec)
        await expect(
          adapter.render({
            tenantId: 'test-tenant',
            artifactType: 'presentation',
            sourceJson: spec,
            format,
            role: 'primary',
            revisionRef: REVISION_B,
            owner_user_id: 'test-owner',
          })
        ).rejects.toMatchObject({
          code: 'VALIDATION_FAILED',
          details: { validator: 'settled-print-dom-fit', overflowing_slide_paths: ['slides.0'] },
        })
        expect(spec).toEqual(before)
      }
    },
    30_000
  )
})

describe('presentation PPTX speaker notes', () => {
  it('exports exact logical text in associated notes parts, never on the slide surface', async () => {
    const notes = [
      '  COVER_NOTES Grüße & <start> "ja" \'gut\'\n\nEnde\n  ',
      '',
      'FIGURE_NOTES Öl',
      'SPLIT_NOTES\n  links\n\nrechts  ',
      undefined,
    ]
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [
        { layout: 'title', title: 'Cover', notes: notes[0] },
        { layout: 'bullets', title: 'Findings', bullets: ['Ready'], notes: notes[1] },
        {
          layout: 'figure',
          title: 'Chart',
          figure: threeSlideSpec().slides[2]!.figure,
          notes: notes[2],
        },
        { layout: 'split', title: 'Compare', body: 'left', bullets: ['right'], notes: notes[3] },
        { layout: 'title', title: 'Without notes' },
      ],
    }
    const before = structuredClone(spec)
    const rendered = await createPresentationAdapters({ loadFigure: null })[1].render({
      tenantId: 'test-tenant',
      artifactType: 'presentation',
      sourceJson: spec,
      format: 'pptx',
      role: 'primary',
      revisionRef: REVISION_B,
      owner_user_id: 'test-owner',
    })
    const entries = readPptxEntries(rendered.buffer)
    // XML normalizes PptxGenJS's CRLF serialization to LF; never trim meaningful whitespace.
    const parser = new XMLParser({
      ignoreAttributes: false,
      parseTagValue: false,
      trimValues: false,
    })
    spec.slides.forEach((slide, index) => {
      const number = index + 1
      const notesXml = entries[`ppt/notesSlides/notesSlide${number}.xml`]!
      const shapes = parser.parse(notesXml)['p:notes']['p:cSld']['p:spTree']['p:sp']
      const body = shapes.find(
        (shape: { 'p:nvSpPr': { 'p:nvPr': { 'p:ph': { '@_type': string } } } }) =>
          shape['p:nvSpPr']['p:nvPr']['p:ph']['@_type'] === 'body'
      )
      expect(body['p:txBody']['a:p']['a:r']['a:t']).toBe(notes[index] ?? '')
      expect(entries[`ppt/slides/_rels/slide${number}.xml.rels`]).toContain(
        `Target="../notesSlides/notesSlide${number}.xml"`
      )
      expect(entries[`ppt/notesSlides/_rels/notesSlide${number}.xml.rels`]).toContain(
        `Target="../slides/slide${number}.xml"`
      )
      const slideXml = entries[`ppt/slides/slide${number}.xml`]!
      expect(extractPptxSlideTitle(VALIDATOR_PARSER.parse(slideXml))).toBe(slide.title)
      for (const marker of ['COVER_NOTES', 'FIGURE_NOTES', 'SPLIT_NOTES']) {
        expect(slideXml).not.toContain(marker)
      }
    })
    expect(spec).toEqual(before)
    expect(spec.slides[4]).not.toHaveProperty('notes')
  })
})

describe('presentation metrics actual exports', () => {
  it('fits literal cards in actual Chromium and exports every metric as native editable OOXML with tamper detection', async () => {
    const metrics = [
      { label: 'Österreich\nGrüße', value: '1.234,50 €' },
      { label: 'Offene Fälle', value: '0' },
      { label: '<Plan> & Ziel', value: '+12 %' },
      { label: '日本語', value: '東京' },
    ]
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [
        { layout: 'title', title: 'Cover' },
        { layout: 'metrics', title: 'Kennzahlen', metrics, notes: 'PRIVATE_METRIC_NOTES\nGrüße' },
      ],
    }
    const before = structuredClone(spec)
    const html = buildDeckHtml(spec, new Map())
    expect(html).toContain('&lt;Plan&gt; &amp; Ziel')
    expect(html).not.toContain('PRIVATE_METRIC_NOTES')
    const adapters = createPresentationAdapters({ loadFigure: null })
    for (const format of ['pdf', 'pptx'] as const) {
      const result = await adapters[format === 'pdf' ? 0 : 1].render({
        tenantId: 'test-tenant',
        artifactType: 'presentation',
        sourceJson: spec,
        format,
        role: 'primary',
        revisionRef: REVISION_B,
        owner_user_id: 'test-owner',
      })
      expect(result.evidence?.slide_count).toBe(2)
      if (format === 'pdf') {
        expect(result.buffer.subarray(0, 5).toString()).toBe('%PDF-')
        continue
      }
      const entries = readPptxEntries(result.buffer)
      const validation = validatePptxEntries(entries, spec, new Map())
      expect(validation.slideCount).toBe(2)
      expect(validation.titles).toEqual(['Cover', 'Kennzahlen'])
      expect(
        Object.keys(entries).filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path))
      ).toHaveLength(2)
      const xml = entries['ppt/slides/slide2.xml']!
      expect(xml).not.toContain('<p:pic>')
      expect(xml).not.toContain('<a:normAutofit')
      expect(xml).not.toContain('PRIVATE_METRIC_NOTES')
      expect(entries['ppt/notesSlides/notesSlide2.xml']).toContain('PRIVATE_METRIC_NOTES')
      const parser = new XMLParser({
        ignoreAttributes: false,
        parseTagValue: false,
        trimValues: false,
      })
      type Shape = {
        'p:nvSpPr': { 'p:cNvPr': { '@_name': string } }
        'p:txBody': {
          'a:p':
            | { 'a:r'?: { 'a:t': string } | Array<{ 'a:t': string }> }
            | Array<{ 'a:r'?: { 'a:t': string } | Array<{ 'a:t': string }> }>
        }
        'p:spPr': {
          'a:xfrm': {
            'a:off': { '@_x': string; '@_y': string }
            'a:ext': { '@_cx': string; '@_cy': string }
          }
        }
      }
      const shapes: Shape[] = parser.parse(xml)['p:sld']['p:cSld']['p:spTree']['p:sp']
      const cards = shapes.filter((shape) =>
        shape['p:nvSpPr']['p:cNvPr']['@_name'].startsWith('metric-')
      )
      expect(cards).toHaveLength(8)
      expect(cards.map((shape) => shape['p:nvSpPr']['p:cNvPr']['@_name'])).toEqual(
        metrics.flatMap((_, index) => [`metric-${index}-label`, `metric-${index}-value`])
      )
      expect(
        cards.map((shape) => {
          const paragraphs = shape['p:txBody']['a:p']
          return (Array.isArray(paragraphs) ? paragraphs : [paragraphs])
            .map((paragraph) => {
              const runs = paragraph['a:r']
              return (Array.isArray(runs) ? runs : runs ? [runs] : [])
                .map((run) => run['a:t'])
                .join('')
            })
            .join('\n')
        })
      ).toEqual(metrics.flatMap((metric) => [metric.label, metric.value]))
      cards.forEach((shape, index) => {
        const transform = shape['p:spPr']['a:xfrm']
        const x = Number(transform['a:off']['@_x']) / 12700
        const y = Number(transform['a:off']['@_y']) / 12700
        const w = Number(transform['a:ext']['@_cx']) / 12700
        const h = Number(transform['a:ext']['@_cy']) / 12700
        expect(x).toBeCloseTo(40 + (Math.floor(index / 2) % 2) * 454)
        expect(y).toBeCloseTo(122.4 + Math.floor(index / 4) * 202.8 + (index % 2 ? 62 : 0))
        expect(w).toBeCloseTo(426)
        expect(h).toBeCloseTo(index % 2 ? 112.8 : 50)
        expect(x + w).toBeLessThanOrEqual(920.001)
        expect(y + h).toBeLessThanOrEqual(500.001)
      })
      const nativeShapes = [...xml.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g)].map((match) => match[0])
      const label = nativeShapes.find((shape) => shape.includes('name="metric-0-label"'))!
      const value = nativeShapes.find((shape) => shape.includes('name="metric-0-value"'))!
      for (const [changed, expected] of [
        [xml.replace('<a:t>0</a:t>', '<a:t>LOST</a:t>'), /changed native metric text or order/],
        [xml.replace(label, ''), /lost native metric text shapes/],
        [
          xml.replace(label, 'METRIC_SWAP').replace(value, label).replace('METRIC_SWAP', value),
          /changed native metric text or order/,
        ],
        [xml.replace(value, value.replace(/cx="\d+"/, 'cx="99999999"')), /native metric bounds/],
      ] as const) {
        expect(() =>
          validatePptxEntries({ ...entries, 'ppt/slides/slide2.xml': changed }, spec, new Map())
        ).toThrow(expected)
      }
    }
    expect(spec).toEqual(before)
  })

  it.each(['pdf', 'pptx'] as const)(
    'refuses overflowing metric values in actual Chromium before %s export',
    async (format) => {
      const spec: PresentationSpec = {
        schema: 'presentation.v1',
        slides: [
          {
            layout: 'metrics',
            title: 'Too much',
            metrics: [{ label: 'Value', value: 'W'.repeat(300) }],
          },
        ],
      }
      const before = structuredClone(spec)
      await expect(
        createPresentationAdapters({ loadFigure: null })[format === 'pdf' ? 0 : 1].render({
          tenantId: 'test-tenant',
          artifactType: 'presentation',
          sourceJson: spec,
          format,
          role: 'primary',
          revisionRef: REVISION_B,
          owner_user_id: 'test-owner',
        })
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        details: {
          validator: 'settled-print-dom-fit',
          overflowing_slide_paths: ['slides.0'],
        },
        message: expect.stringMatching(/split.*more slides|shorten/i),
      })
      expect(spec).toEqual(before)
    }
  )
})

describe('presentation settled content fit', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function node(
    bounds: { left: number; top: number; right: number; bottom: number },
    metrics: {
      clientWidth?: number
      scrollWidth?: number
      clientHeight?: number
      scrollHeight?: number
    } = {}
  ) {
    return {
      getBoundingClientRect: () => bounds,
      clientWidth: 1200,
      scrollWidth: 1200,
      clientHeight: 100,
      scrollHeight: 100,
      ...metrics,
    }
  }

  function harness(
    spec: PresentationSpec,
    nodes: ReturnType<typeof node>[],
    fontsReady = Promise.resolve()
  ) {
    const slides = spec.slides.map((_, index) => ({
      ...node(
        { left: 0, top: index * 720, right: 1280, bottom: (index + 1) * 720 },
        {
          clientWidth: 1280,
          scrollWidth: 1280,
          clientHeight: 720,
          scrollHeight: 720,
        }
      ),
      getAttribute: (name: string) =>
        name === 'data-layout' ? spec.slides[index]!.layout : String(index),
      querySelectorAll: () => (index === 1 ? nodes : []),
    }))
    vi.stubGlobal('document', { fonts: { ready: fontsReady }, querySelectorAll: () => slides })
    const page = {
      setDefaultTimeout: vi.fn(),
      emulateMedia: vi.fn(async () => undefined),
      setContent: vi.fn(async () => undefined),
      waitForFunction: vi.fn(async (callback: () => unknown) => callback()),
      evaluate: vi.fn(async (callback: (argument: unknown) => unknown, argument: unknown) =>
        callback(argument)
      ),
      pdf: vi.fn(async () => Buffer.from('%PDF-1.4\n<</Type /Pages /Count 2>>\n%%EOF')),
    }
    const browser = {
      newContext: vi.fn(async () => ({ newPage: async () => page })),
      close: vi.fn(async () => undefined),
    }
    vi.spyOn(chromium, 'launch').mockResolvedValue(
      browser as unknown as Awaited<ReturnType<typeof chromium.launch>>
    )
    return {
      page,
      browser,
      render: (format: 'pdf' | 'pptx' = 'pdf') =>
        createPresentationAdapters({ loadFigure: null })[format === 'pdf' ? 0 : 1].render({
          tenantId: 'test-tenant',
          artifactType: 'presentation',
          sourceJson: spec,
          format,
          role: 'primary',
          revisionRef: REVISION_B,
          owner_user_id: 'test-owner',
        }),
    }
  }

  const fittingSpec = (): PresentationSpec => ({
    schema: 'presentation.v1',
    slides: [
      { layout: 'title', title: 'First' },
      { layout: 'title', title: 'Second', body: 'Fits' },
    ],
  })

  it.each([
    {
      name: 'unbreakable title',
      slide: { layout: 'title', title: 'A'.repeat(300) },
      bounds: { left: 40, top: 760, right: 1240, bottom: 810 },
      metrics: { scrollWidth: 16662 },
    },
    {
      name: 'centered tall body above the slide',
      slide: { layout: 'title', title: 'Cover', body: 'line\n'.repeat(1000) },
      bounds: { left: 40, top: 500, right: 1240, bottom: 700 },
      metrics: {},
    },
    {
      name: 'tall bullet list',
      slide: { layout: 'bullets', title: 'Items', bullets: Array(40).fill('A'.repeat(200)) },
      bounds: { left: 40, top: 800, right: 1240, bottom: 7900 },
      metrics: {},
    },
    {
      name: 'nested split text',
      slide: { layout: 'split', title: 'Split', body: 'line\n'.repeat(1000) },
      bounds: { left: 40, top: 820, right: 600, bottom: 1400 },
      metrics: { clientHeight: 580, scrollHeight: 5951 },
    },
  ])(
    'refuses $name before print even when the section scroll metrics fit',
    async ({ slide, bounds, metrics }) => {
      const spec = fittingSpec()
      spec.slides[1] = slide as PresentationSpec['slides'][number]
      const before = structuredClone(spec)
      const { page, browser, render } = harness(spec, [node(bounds, metrics)])
      await expect(render()).rejects.toMatchObject({
        name: 'PresentationRenderError',
        code: 'VALIDATION_FAILED',
        details: { overflowing_slide_indices: [1], overflowing_slide_numbers: [2] },
        message: expect.stringMatching(/split|shorten/i),
      })
      expect(page.pdf).not.toHaveBeenCalled()
      expect(browser.close).toHaveBeenCalledOnce()
      expect(spec).toEqual(before)
    }
  )

  it.each(['pdf', 'pptx'] as const)(
    'rejects long table cells at readable size before %s output',
    async (format) => {
      const spec: PresentationSpec = {
        schema: 'presentation.v1',
        slides: [
          { layout: 'title', title: 'Cover' },
          {
            layout: 'table',
            title: 'Data',
            headers: Array(6).fill('H'),
            rows: Array.from({ length: 8 }, () => Array(6).fill('W'.repeat(300))),
          },
        ],
      }
      const before = structuredClone(spec)
      const { render, page, browser } = harness(spec, [
        node(
          { left: 61, top: 891, right: 252, bottom: 931 },
          { clientWidth: 191, scrollWidth: 9000, clientHeight: 40, scrollHeight: 40 }
        ),
      ])
      await expect(render(format)).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        details: { overflowing_slide_numbers: [2], overflowing_slide_paths: ['slides.1'] },
        message: expect.stringMatching(/split.*more slides|shorten/i),
      })
      expect(page.pdf).not.toHaveBeenCalled()
      expect(browser.close).toHaveBeenCalledOnce()
      expect(spec).toEqual(before)
    }
  )

  it.each(['pdf', 'pptx'] as const)(
    'rejects overflowing table titles before %s output',
    async (format) => {
      const spec: PresentationSpec = {
        schema: 'presentation.v1',
        slides: [
          { layout: 'title', title: 'Cover' },
          { layout: 'table', title: 'W'.repeat(300), headers: ['H'], rows: [] },
        ],
      }
      const { render } = harness(spec, [
        node(
          { left: 53, top: 773, right: 1227, bottom: 869 },
          { clientWidth: 1174, scrollWidth: 12000 }
        ),
      ])
      await expect(render(format)).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        details: { overflowing_slide_paths: ['slides.1'] },
      })
    }
  )

  it('exports every table cell natively and validates actual OOXML boxes without added slides', async () => {
    const spec: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [
        { layout: 'title', title: 'Cover' },
        {
          layout: 'table',
          title: 'Table',
          headers: [' Name & <x> ', 'Value'],
          rows: [
            [' Öl ', ''],
            ['line1\nline2', '42'],
          ],
          notes: 'PRIVATE_TABLE_NOTES\nGrüße',
        },
        { layout: 'table', title: 'Headers only', headers: ['H'], rows: [] },
        {
          layout: 'table',
          title: 'Maximum',
          headers: Array.from({ length: 6 }, (_, column) => `H${column}`),
          rows: Array.from({ length: 8 }, (_, row) =>
            Array.from({ length: 6 }, (_, column) => `${row}:${column}`)
          ),
        },
      ],
    }
    const before = structuredClone(spec)
    const { render, page, browser } = harness(spec, [])
    const result = await render('pptx')
    const entries = readPptxEntries(result.buffer)
    const validation = validatePptxEntries(entries, spec, new Map())
    expect(validation.slideCount).toBe(spec.slides.length)
    expect(validation.titles).toEqual(spec.slides.map((slide) => slide.title))
    expect(
      Object.keys(entries).filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path))
    ).toHaveLength(4)
    const parser = new XMLParser({
      ignoreAttributes: false,
      parseTagValue: false,
      trimValues: false,
    })
    spec.slides.forEach((slide, index) => {
      if (slide.layout !== 'table') return
      const xml = entries[`ppt/slides/slide${index + 1}.xml`]!
      expect(xml).toContain('<a:tbl>')
      expect(xml).not.toContain('PRIVATE_TABLE_NOTES')
      expect(xml).not.toContain('<a:normAutofit')
      const frame = parser.parse(xml)['p:sld']['p:cSld']['p:spTree']['p:graphicFrame']
      const table = frame['a:graphic']['a:graphicData']['a:tbl']
      const rows = Array.isArray(table['a:tr']) ? table['a:tr'] : [table['a:tr']]
      const values = rows.map((row: Record<string, unknown>) => {
        const cells = Array.isArray(row['a:tc']) ? row['a:tc'] : [row['a:tc']]
        return cells.map((cell: { 'a:txBody': { 'a:p': unknown } }) => {
          const paragraphs = cell['a:txBody']['a:p']
          const paragraphList = Array.isArray(paragraphs) ? paragraphs : [paragraphs]
          return paragraphList
            .map((paragraph: { 'a:r'?: { 'a:t': string } | Array<{ 'a:t': string }> }) => {
              const runs = paragraph['a:r']
              return (Array.isArray(runs) ? runs : runs ? [runs] : [])
                .map((run) => run['a:t'])
                .join('')
            })
            .join('\n')
        })
      })
      expect(values).toEqual([slide.headers, ...slide.rows!])
      const transform = frame['p:xfrm']
      expect(Number(transform['a:off']['@_x']) / 12700).toBeCloseTo(40)
      expect(Number(transform['a:off']['@_y']) / 12700).toBeCloseTo(122.4)
      expect(Number(transform['a:ext']['@_cx']) / 12700).toBeCloseTo(880)
      expect(Number(transform['a:ext']['@_cy']) / 12700).toBeLessThanOrEqual(377.601)
      expect(
        rows.reduce((sum: number, row: { '@_h': string }) => sum + Number(row['@_h']) / 12700, 0)
      ).toBeLessThanOrEqual(377.601)
    })
    const notesXml = entries['ppt/notesSlides/notesSlide2.xml']!
    expect(notesXml).toContain('PRIVATE_TABLE_NOTES')
    expect(page.pdf).not.toHaveBeenCalled()
    expect(browser.close).toHaveBeenCalledOnce()
    expect(spec).toEqual(before)
    const tableXml = entries['ppt/slides/slide2.xml']!
    const overflow = {
      ...entries,
      'ppt/slides/slide2.xml': tableXml.replace(/<a:tr h="\d+"/, '<a:tr h="99999999"'),
    }
    expect(() => validatePptxEntries(overflow, spec, new Map())).toThrow(
      /Slide 2 \(slides.1.rows\).*native table bounds/
    )
    const missingCell = {
      ...entries,
      'ppt/slides/slide2.xml': tableXml.replace('<a:t>42</a:t>', '<a:t>LOST_CELL</a:t>'),
    }
    expect(() => validatePptxEntries(missingCell, spec, new Map())).toThrow(
      /changed native table cell data/
    )
  })

  it('prints a fitting deck after print media and settled fonts without changing the source', async () => {
    const spec = fittingSpec()
    const before = structuredClone(spec)
    let settleFonts!: () => void
    const fontsReady = new Promise<void>((resolve) => {
      settleFonts = resolve
    })
    const { page, browser, render } = harness(
      spec,
      [node({ left: 40, top: 760, right: 1240, bottom: 810 })],
      fontsReady
    )
    const rendering = render()
    await vi.waitFor(() => expect(page.waitForFunction).toHaveBeenCalled())
    expect(page.pdf).not.toHaveBeenCalled()
    expect(page.evaluate).not.toHaveBeenCalled()
    settleFonts()
    const result = await rendering
    expect(result.mime).toBe('application/pdf')
    expect(result.evidence?.page_count).toBe(2)
    expect(page.emulateMedia).toHaveBeenCalledWith({ media: 'print' })
    expect(page.waitForFunction).toHaveBeenCalledWith(expect.any(Function), undefined, {
      timeout: 30_000,
    })
    expect(page.pdf).toHaveBeenCalledOnce()
    expect(browser.close).toHaveBeenCalledOnce()
    expect(spec).toEqual(before)
  })

  it('closes the browser without printing when fonts do not settle within the existing timeout', async () => {
    const { page, browser, render } = harness(fittingSpec(), [])
    page.waitForFunction.mockRejectedValueOnce(new Error('font wait timed out'))
    await expect(render()).rejects.toThrow('font wait timed out')
    expect(page.pdf).not.toHaveBeenCalled()
    expect(browser.close).toHaveBeenCalledOnce()
  })
})

// ---------------------------------------------------------------------------
// templates: one resolved theme feeds both exports
// ---------------------------------------------------------------------------

function sixLayoutSpec(): PresentationSpec {
  return {
    schema: 'presentation.v1',
    slides: [
      { layout: 'title', title: 'Cover', body: 'Subtitle' },
      { layout: 'bullets', title: 'Bullets', bullets: ['alpha', 'beta'] },
      {
        layout: 'figure',
        title: 'Figure',
        figure: { artifact_ref: ARTIFACT_REF, revision_ref: REVISION_A, format: 'png' },
      },
      { layout: 'split', title: 'Split', body: 'left', bullets: ['right'] },
      { layout: 'table', title: 'Table', headers: ['A', 'B'], rows: [['1', '2']] },
      { layout: 'metrics', title: 'Metrics', metrics: [{ label: 'Revenue', value: '12' }] },
    ],
  }
}

function templateTheme(): PresentationTheme {
  const record = applyPresentationTemplatePatch(builtinPresentationTemplate('business').record, {
    colours: {
      background: '#FFFDF5',
      title: '#7A1F5C',
      body: '#2F4858',
      accent: '#D7263D',
      muted: '#5C6B73',
      figureFrameBorder: '#A9B4C2',
    },
    heading_font: 'Georgia',
    body_font: 'Verdana',
    footer_text: 'ACME GmbH · vertraulich',
  })
  return presentationThemeFromTemplate(
    record,
    { key: 'acme', version: 3 },
    { mime: 'image/png', base64: FIGURE_PNG.toString('base64'), widthPx: 1, heightPx: 1 }
  )
}

function renderInput(format: 'pdf' | 'pptx', sourceJson: PresentationSpec) {
  return {
    tenantId: 'test-tenant',
    artifactType: 'presentation' as const,
    sourceJson,
    format,
    role: 'primary',
    revisionRef: REVISION_B,
    owner_user_id: 'test-owner',
  }
}

describe('presentation templates', () => {
  it('renders the built-in business theme exactly like a deck without any template', () => {
    const business = builtinPresentationTemplate('business')
    const resolved = presentationThemeFromTemplate(business.record, business, null)
    const figures = new Map([[2, { marker: 'm', mime: 'image/png', base64: 'AAAA' }]])
    const html = buildDeckHtml(sixLayoutSpec(), figures)
    expect(buildDeckHtml(sixLayoutSpec(), figures, resolved)).toBe(html)
    expect(buildDeckHtml(sixLayoutSpec(), figures, PRESENTATION_THEME)).toBe(html)
    // No template-only markup or rules leak into a deck that has neither logo nor footer.
    expect(html).not.toContain('slide-logo')
    expect(html).not.toContain('slide-footer')
    expect(html).not.toContain('.slide-title { font-family')
  })

  it('takes colours, fonts, logo and footer of the print HTML from the template', () => {
    const theme = templateTheme()
    const html = buildDeckHtml(sixLayoutSpec(), new Map(), theme)
    expect(html).toContain('html, body { margin: 0; padding: 0; background: #FFFDF5; }')
    expect(html).toContain(
      'body { font-family: Verdana, "Segoe UI", "Liberation Sans", Inter, Roboto, "Helvetica Neue", Arial, sans-serif; color: #2F4858; }'
    )
    expect(html).toContain('line-height: 1.15; color: #7A1F5C; }')
    expect(html).toContain(
      '.slide-title { font-family: Georgia, "Segoe UI", "Liberation Sans", Inter, Roboto, "Helvetica Neue", Arial, sans-serif; }'
    )
    expect(html).toContain('color: #D7263D; }')
    expect(html).toContain('solid #A9B4C2;')
    expect(html).toContain('.slide-table th { background: #7A1F5C; color: #FFFDF5;')
    for (const colour of Object.values(PRESENTATION_THEME.palette)) {
      if (colour !== '#FFFFFF') expect(html).not.toContain(colour)
    }
    expect(html).toContain(
      `background: url("data:image/png;base64,${FIGURE_PNG.toString('base64')}") center / 100% 100% no-repeat;`
    )
    // A square logo keeps its aspect ratio inside the 120×28 pt slot, right-aligned.
    expect(html).toContain(
      '.slide-logo { position: absolute; left: 892pt; top: 6pt; width: 28pt; height: 28pt;'
    )
    expect(html.split('<div class="slide-logo" role="img" aria-label="Logo"></div>')).toHaveLength(
      7
    )
    expect(html.split('<p class="slide-footer">ACME GmbH · vertraulich</p>')).toHaveLength(7)
    expect(html).toContain(
      '.slide-footer { position: absolute; left: 40pt; top: 512pt; width: 880pt; height: 16pt;'
    )
  })

  it('escapes the footer text', () => {
    const html = buildDeckHtml(sixLayoutSpec(), new Map(), {
      ...PRESENTATION_THEME,
      footerText: '<b>&"x"</b>',
    })
    expect(html).toContain('<p class="slide-footer">&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;</p>')
  })

  it('writes the same template into the native PPTX: colours, fonts, logo and footer on every slide', async () => {
    const theme = templateTheme()
    const requests: unknown[] = []
    const adapters = createPresentationAdapters({
      loadFigure: async () => null,
      resolveTheme: async (request) => {
        requests.push(request)
        return theme
      },
    })
    const spec = { ...sixLayoutSpec(), template: 'acme' }
    const rendered = await adapters[1].render({
      ...renderInput('pptx', spec),
      templatePin: 'acme@3',
    })
    expect(requests).toEqual([
      { tenantId: 'test-tenant', templatePin: 'acme@3', template: 'acme', templateVersion: null },
    ])
    expect(rendered.evidence?.template).toBe('acme@3')
    expect(rendered.evidence).not.toHaveProperty('template_fallback_from')
    const entries = readPptxEntries(rendered.buffer)
    const slides = Object.keys(entries)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort()
    expect(slides).toHaveLength(6)
    for (const name of slides) {
      const xml = entries[name]
      expect(xml).toContain('descr="template-logo"')
      expect(xml).toContain('name="template-footer"')
      expect(xml).toContain('ACME GmbH · vertraulich')
      expect(xml).toContain('<a:srgbClr val="7A1F5C"')
      expect(xml).toContain('typeface="Georgia"')
      expect(xml).toContain('typeface="Verdana"')
      expect(xml).not.toContain('typeface="Segoe UI"')
      expect(xml).not.toContain('1B2A41')
    }
    expect(entries['ppt/slides/slide6.xml']).toContain('<a:srgbClr val="D7263D"')
    expect(entries['ppt/slides/slide5.xml']).toContain('A9B4C2')
    expect(readPptxMedia(rendered.buffer).some((media) => media.equals(FIGURE_PNG))).toBe(true)
    // The export still passes its own reverse-parse validator with the template theme.
    expect(validatePptxEntries(entries, spec, new Map(), theme).titles).toEqual([
      'Cover',
      'Bullets',
      'Figure',
      'Split',
      'Table',
      'Metrics',
    ])
  })

  it('prints the PDF from the same resolved theme and records pin and notices as evidence', async () => {
    const theme: PresentationTheme = {
      ...templateTheme(),
      notices: { fallbackFrom: 'gone@4', logoMissing: true },
    }
    const adapters = createPresentationAdapters({
      loadFigure: async () => null,
      resolveTheme: async () => theme,
    })
    const rendered = await adapters[0].render(renderInput('pdf', sixLayoutSpec()))
    expect(rendered.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(rendered.evidence).toMatchObject({
      slide_count: 6,
      page_size_pt: '960x540',
      viewport_px: '1280x720',
      template: 'acme@3',
      template_fallback_from: 'gone@4',
      template_logo_missing: true,
    })
  })

  it('without a wired resolver both exports use the built-in business theme', async () => {
    const adapters = createPresentationAdapters({ loadFigure: async () => null })
    const spec = { ...sixLayoutSpec(), template: 'acme', template_version: 2 }
    const rendered = await adapters[1].render(renderInput('pptx', spec))
    expect(rendered.evidence?.template).toBe('business@1')
    expect(rendered.evidence?.layout).toBe('16:9 (960x540 pt)')
    const slide = readPptxEntries(rendered.buffer)['ppt/slides/slide1.xml']
    expect(slide).toContain('1B2A41')
    expect(slide).not.toContain('template-footer')
    expect(slide).not.toContain('template-logo')
  })

  it('renders a 4:3 template on a 720×540 pt page in both exports', async () => {
    const record = applyPresentationTemplatePatch(builtinPresentationTemplate('business').record, {
      slide_size: '4:3',
    })
    const theme = presentationThemeFromTemplate(record, { key: 'classic', version: 1 }, null)
    const adapters = createPresentationAdapters({
      loadFigure: async () => null,
      resolveTheme: async () => theme,
    })
    const pdf = await adapters[0].render(renderInput('pdf', sixLayoutSpec()))
    expect(pdf.evidence).toMatchObject({ page_size_pt: '720x540', viewport_px: '960x720' })
    const pptx = await adapters[1].render(renderInput('pptx', sixLayoutSpec()))
    expect(pptx.evidence?.layout).toBe('4:3 (720x540 pt)')
    expect(readPptxEntries(pptx.buffer)['ppt/presentation.xml']).toContain(
      '<p:sldSz cx="9144000" cy="6858000"'
    )
  })
})

describe('measurePresentationFit (the fit check without producing a file)', () => {
  // The two slides the first Demo run failed on: schema-valid, but they do not fit.
  const longCells: PresentationSpec = {
    schema: 'presentation.v1',
    slides: [
      { layout: 'title', title: 'Steering meeting' },
      {
        layout: 'table',
        title: 'Risks',
        headers: ['Risk', 'Detail'],
        rows: Array.from({ length: 3 }, (_, index) => [
          `Risk ${index + 1}`,
          'The delivery of the sixty scanners is delayed by five weeks because the supplier changed the customs process again.',
        ]),
      },
      { layout: 'bullets', title: 'Next steps', bullets: ['Anna sends the plan by 20 October'] },
    ],
  }
  const manyColumns: PresentationSpec = {
    schema: 'presentation.v1',
    slides: [
      {
        layout: 'table',
        title: 'Work packages',
        headers: ['Package', 'Owner', 'Status', 'Due date', 'Open issue'],
        rows: Array.from({ length: 6 }, (_, index) => [
          `Arbeitspaket ${index + 1} Wareneingangskontrolle`,
          'Logistikabteilung Nord',
          'In Abstimmung mit dem Lieferanten',
          '20. Oktober 2026',
          'Rahmenvertrag noch offen',
        ]),
      },
    ],
  }

  it('names exactly the slides the exports would refuse, for several decks with one browser', async () => {
    const launch = vi.spyOn(chromium, 'launch')
    const fits: PresentationSpec = { schema: 'presentation.v1', slides: [longCells.slides[0]!, longCells.slides[2]!] }
    const measured = await measurePresentationFit([longCells, manyColumns, fits], PRESENTATION_THEME)
    expect(measured).toEqual([[1], [0], []])
    expect(launch).toHaveBeenCalledTimes(1)
    launch.mockRestore()

    // The same deck, the same verdict from the real PDF export.
    await expect(
      createPresentationAdapters({ loadFigure: null })[0].render({
        tenantId: 'test-tenant',
        artifactType: 'presentation',
        sourceJson: longCells,
        format: 'pdf',
        role: 'primary',
        revisionRef: REVISION_B,
        owner_user_id: 'test-owner',
      })
    ).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { validator: 'settled-print-dom-fit', overflowing_slide_numbers: [2] },
    })
  }, 60_000)

  it('repairs the measured 81-character cover title without losing any of its wording', async () => {
    const title = 'Warum Immobilien mein Lieblingsinvestment sind und was das mit Steuern zu tun hat'
    const fittingTitle = 'Warum Immobilien mein Lieblingsinvestment sind'
    expect(title).toHaveLength(81)
    expect(fittingTitle).toHaveLength(46)
    const source: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [{
        layout: 'title',
        title,
        body: 'Erklärung der steuerlichen Gestaltungsmöglichkeiten in Deutschland und Österreich.',
        notes: 'Source sentence S12 (00:01:20).',
      }],
    }
    const measure = async (spec: PresentationSpec) =>
      (await measurePresentationFit([spec], PRESENTATION_THEME))[0] ?? []
    const initial = await measure(source)
    expect(initial).toEqual([0])
    expect(
      await measure({ schema: 'presentation.v1', slides: [{ layout: 'title', title: fittingTitle }] })
    ).toEqual([])

    const repaired = await repairOverflowingSlides({ spec: source, measure, german: true })
    expect(repaired.unresolved).toEqual([])
    expect(repaired.spec.slides).toHaveLength(1)
    expect(repaired.spec.slides[0]!.body).toMatch(/^und was das mit Steuern zu tun hat/)
    expect(repaired.spec.slides[0]!.notes).toBe('Source sentence S12 (00:01:20).')
    const preserved = `${repaired.spec.slides[0]!.title} ${repaired.spec.slides[0]!.body}`
      .replace(/\s+/g, ' ')
    expect(preserved).toContain(title)
    expect(await measure(repaired.spec)).toEqual([])
  }, 60_000)

  it('repairs an overlong heading before continuing its overflowing body', async () => {
    const title = 'Warum Immobilien mein Lieblingsinvestment sind und was das mit Steuern zu tun hat'
    const bodySentences = [
      'Der erste Satz beschreibt die geplante steuerliche Gestaltung in Deutschland.',
      'Der zweite Satz nennt die dafür nötigen Unterlagen und ihre Zuständigkeit.',
      'Der dritte Satz erklärt die zeitliche Reihenfolge der nächsten Schritte.',
      'Der vierte Satz hält die offenen Fragen für die Beratung ausdrücklich fest.',
      'Der fünfte Satz ordnet die Zuständigkeit für die noch offenen Prüfungen zu.',
      'Der sechste Satz nennt die Frist für die abschließende Entscheidung.',
      'Der siebte Satz dokumentiert die Voraussetzungen für das weitere Vorgehen.',
      'Der achte Satz hält fest, welche Punkte die Steuerberatung noch klärt.',
    ]
    const source: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [{ layout: 'title', title, body: bodySentences.join(' ') }],
    }
    const measure = async (spec: PresentationSpec) =>
      (await measurePresentationFit([spec], PRESENTATION_THEME))[0] ?? []
    expect(await measure(source)).toEqual([0])

    const repaired = await repairOverflowingSlides({ spec: source, measure, german: true })
    expect(repaired.unresolved).toEqual([])
    expect(repaired.spec.slides.length).toBeGreaterThan(1)
    const firstSlide = repaired.spec.slides[0]!
    expect(`${firstSlide.title} ${firstSlide.body ?? ''}`.replace(/\s+/g, ' ')).toContain(title)
    const allText = repaired.spec.slides
      .map((slide) => `${slide.title} ${slide.body ?? ''} ${(slide.bullets ?? []).join(' ')}`)
      .join(' ')
      .replace(/\s+/g, ' ')
    for (const sentence of bodySentences) expect(allText).toContain(sentence)
    expect(await measure(repaired.spec)).toEqual([])
  }, 60_000)

  it('hyphenates a single word only where the real cover-title renderer measures it as fitting', async () => {
    const title = 'Donaudampfschifffahrtgesellschaftskapitaen'
    const source: PresentationSpec = {
      schema: 'presentation.v1',
      slides: [{ layout: 'title', title }],
    }
    const measure = async (spec: PresentationSpec) =>
      (await measurePresentationFit([spec], PRESENTATION_THEME))[0] ?? []
    expect(await measure(source)).toEqual([0])

    const repaired = await repairOverflowingSlides({ spec: source, measure, german: true })
    expect(repaired.unresolved).toEqual([])
    expect(repaired.spec.slides[0]!.title).toContain('\u00ad')
    expect(repaired.spec.slides[0]!.title.replaceAll('\u00ad', '')).toBe(title)
    expect(await measure(repaired.spec)).toEqual([])
  }, 60_000)

  it('launches nothing for no deck', async () => {
    const launch = vi.spyOn(chromium, 'launch')
    expect(await measurePresentationFit([], PRESENTATION_THEME)).toEqual([])
    expect(launch).not.toHaveBeenCalled()
    launch.mockRestore()
  })
})
