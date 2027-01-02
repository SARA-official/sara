import { execFileSync } from 'node:child_process'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { pathToFileURL } from 'node:url'

import archiver from 'archiver'
import { Packer } from 'docx'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { chromium } from 'playwright'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'

import type { FigureLoader, RenderInput } from '../ports'
import { ArtifactError } from '../types'
import { parseDocumentSpec, figureRefKey, type DocumentSpec } from './documentSpec'
import { chromiumHtmlToPdf, createDocumentPdfRenderer, DOCUMENT_PDF_MIME } from './documentRenderer'
import {
  createDocxRenderer,
  DOCUMENT_DOCX_MIME,
  DOCUMENT_DOCX_RENDERER_KEY,
  inspectDocxStructure,
  validateDocxOutput,
  type DocxStructureReport,
} from './docxRenderer'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const REVISION_PNG = '5f0d3a9c-41be-4c2a-9d77-2b61e0c4a8f1'
const REVISION_SVG = '9a1c7e05-3d82-4f6b-b0e9-4c72a1d80b63'
const REVISION_MISSING = 'c3e7b1d5-9f24-48a6-b7d0-6e93c2a5f814'

// 1×1 PNG (magic + minimal chunks) and a text-only SVG — both real, both off the network.
const FIGURE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)
const FIGURE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#0a4"/></svg>',
  'utf-8'
)

/** Observe the real browser and delegate every original production route/abort unchanged. */
function observeDocumentChromium() {
  const attempted: string[] = []
  const aborted: string[] = []
  const handled: string[] = []
  const registered: string[] = []
  const browserMessages: string[] = []
  const launch = chromium.launch.bind(chromium)
  const spy = vi.spyOn(chromium, 'launch').mockImplementation(async (options) => {
    const browser = await launch(options)
    const newContext = browser.newContext.bind(browser)
    vi.spyOn(browser, 'newContext').mockImplementation(async (contextOptions) => {
      const context = await newContext(contextOptions)
      context.on('request', (request) => attempted.push(request.url()))
      context.on('page', (page) =>
        page.on('console', (message) => browserMessages.push(message.text()))
      )
      const registerRoute = context.route.bind(context)
      vi.spyOn(context, 'route').mockImplementation(async (url, handler, routeOptions) => {
        registered.push(String(url))
        return registerRoute(
          url,
          async (route, request) => {
            handled.push(request.url())
            const abort = route.abort.bind(route)
            vi.spyOn(route, 'abort').mockImplementation(async (errorCode) => {
              aborted.push(request.url())
              await abort(errorCode)
            })
            await handler(route, request)
          },
          routeOptions
        )
      })
      return context
    })
    return browser
  })
  return {
    attempted,
    aborted,
    handled,
    registered,
    browserMessages,
    restore: () => spy.mockRestore(),
  }
}

/**
 * Backward-validates the produced package: zip entries, document.xml parse and the
 * spec-derived inventory (tables, media, title/heading texts).
 */

const FIXTURE_DOCUMENT_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
  '<w:p><w:r><w:t>Monatsreport</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>Einleitung</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>Der Report folgt.</w:t></w:r></w:p>' +
  '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Zelle</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
  '</w:body></w:document>'

const FIXTURE_CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '</Types>'

async function zipFixture(
  entries: Array<{ name: string; content: string | Buffer }>
): Promise<Buffer> {
  const archive = archiver('zip')
  const chunks: Buffer[] = []
  const settled = new Promise<Buffer>((resolve, reject) => {
    archive.on('data', (chunk: Buffer) => chunks.push(chunk))
    archive.on('end', () => resolve(Buffer.concat(chunks)))
    archive.on('error', reject)
  })
  for (const entry of entries) archive.append(entry.content, { name: entry.name })
  await archive.finalize()
  return settled
}

function fixtureSpec(): DocumentSpec {
  return parseDocumentSpec({
    schema: 'document.v1',
    title: 'Monatsreport',
    blocks: [
      { block: 'heading', level: 1, text: 'Einleitung' },
      { block: 'paragraph', text: 'Der Report folgt.' },
      { block: 'table', columns: ['Spalte'], rows: [['Zelle']] },
      {
        block: 'figure',
        artifact_ref: 'art_bjq8m6v2x9t4h7w3k5n6p8r2',
        revision_ref: REVISION_PNG,
        format: 'png',
      },
    ],
  })
}

describe('docx structure reader (Rückwärts-Validierung)', () => {
  it('unpacks an archiver-written zip and counts the OOXML inventory', async () => {
    const zip = await zipFixture([
      { name: '[Content_Types].xml', content: FIXTURE_CONTENT_TYPES },
      { name: 'word/document.xml', content: FIXTURE_DOCUMENT_XML },
      { name: 'word/media/image1.png', content: FIGURE_PNG },
    ])
    const { entries, documentXml } = inspectDocxStructure(zip)
    expect(Object.keys(entries)).toContain('word/document.xml')
    expect(documentXml).toContain('<w:document')
    const report = validateDocxOutput(zip, fixtureSpec(), 1)
    expect(report.required_entries_present).toBe(true)
    expect(report.document_xml_valid).toBe(true)
    expect(report.tables).toBe(1)
    expect(report.media_images).toBe(1)
    expect(report.paragraphs).toBe(4)
    expect(report.missing_block_texts).toEqual([])
  })

  it('names every invariant break instead of passing a broken package through', async () => {
    const zip = await zipFixture([
      { name: '[Content_Types].xml', content: FIXTURE_CONTENT_TYPES },
      { name: 'word/document.xml', content: FIXTURE_DOCUMENT_XML },
      { name: 'word/media/image1.png', content: FIGURE_PNG },
    ])
    const spec = fixtureSpec()
    // two declared figures but one media entry:
    expect(() => validateDocxOutput(zip, spec, 2)).toThrowError(/DOCX_VALIDATION_FAILED/)
    // wrong title inventory:
    expect(() => validateDocxOutput(zip, { ...spec, title: 'Nicht enthalten' }, 1)).toThrowError(
      /inventory/
    )
    // unparsable buffer:
    expect(() => inspectDocxStructure(Buffer.from('kein zip, kein docx, nur text'))).toThrowError(
      /not a readable zip/
    )
  })

  it('rejects a package without the required OOXML entries', async () => {
    const zip = await zipFixture([{ name: 'word/media/image1.png', content: FIGURE_PNG }])
    expect(() => validateDocxOutput(zip, fixtureSpec(), 1)).toThrowError(/Content_Types/)
  })
})

describe('document-docx renderer adapter', () => {
  const loader: FigureLoader = async (figure) => {
    if (figure.revision_ref === REVISION_PNG) return { bytes: FIGURE_PNG, mime: 'image/png' }
    if (figure.revision_ref === REVISION_SVG) return { bytes: FIGURE_SVG, mime: 'image/svg+xml' }
    return null
  }

  function input(sourceJson: unknown): RenderInput {
    return {
      tenantId: TENANT_ID,
      owner_user_id: null,
      artifactType: 'document',
      sourceJson,
      format: 'docx',
      role: 'primary',
      revisionRef: REVISION_PNG,
    }
  }

  it('supports only document/docx', () => {
    const renderer = createDocxRenderer({ loadFigure: loader })
    expect(renderer.key).toBe(DOCUMENT_DOCX_RENDERER_KEY)
    expect(renderer.supports('document', 'docx')).toBe(true)
    expect(renderer.supports('document', 'pdf')).toBe(false)
    expect(renderer.supports('presentation', 'pptx')).toBe(false)
  })

  it('PPW-401-T01 + PPW-401-T02 renders the same full block and pinned-figure inventory in real PDF and DOCX', async () => {
    const source = {
      schema: 'document.v1',
      title: 'Monatsreport',
      locale: 'de-DE',
      margins: { top_mm: 20, right_mm: 15, bottom_mm: 20, left_mm: 15 },
      blocks: [
        { block: 'heading', level: 1, text: 'Zusammenfassung' },
        { block: 'heading', level: 2, text: 'Analyse' },
        { block: 'heading', level: 3, text: 'Detail' },
        {
          block: 'paragraph',
          text: 'Umsatz steigt, Details hier',
          marks: [
            { type: 'bold', start: 0, end: 6 },
            { type: 'italic', start: 7, end: 13 },
            { type: 'code', start: 13, end: 14 },
            { type: 'link', start: 15, end: 22, href: 'https://hosted-sara.example' },
          ],
        },
        {
          block: 'table',
          columns: ['Monat', 'Betrag'],
          rows: [
            ['Januar', '12.345,67'],
            ['Februar', '89.012,34'],
          ],
        },
        { block: 'list', items: ['Erster Schritt', 'Zweiter Schritt'], ordered: true },
        { block: 'list', items: ['Risiko'], ordered: false },
        {
          block: 'figure',
          artifact_ref: 'art_bjq8m6v2x9t4h7w3k5n6p8r2',
          revision_ref: REVISION_PNG,
          format: 'png',
          caption: 'Chart: Umsatz je Monat',
        },
        {
          block: 'figure',
          artifact_ref: 'art_c7r3k9p2m6v8t4h1w5x0j7q3',
          revision_ref: REVISION_SVG,
          format: 'svg',
          caption: 'Diagramm: Freigabeprozess',
        },
      ],
    }
    const originalSource = structuredClone(source)
    const loadDocxFigure = vi.fn<Parameters<FigureLoader>, ReturnType<FigureLoader>>(loader)
    const loadPdfFigure = vi.fn<Parameters<FigureLoader>, ReturnType<FigureLoader>>(loader)
    const renderer = createDocxRenderer({ loadFigure: loadDocxFigure })
    const result = await renderer.render(input(source))
    const pdf = await createDocumentPdfRenderer({ loadFigure: loadPdfFigure }).render({
      ...input(source),
      format: 'pdf',
    })
    expect(source).toEqual(originalSource)
    const expectedFigureCalls = [
      [
        {
          artifact_ref: 'art_bjq8m6v2x9t4h7w3k5n6p8r2',
          revision_ref: REVISION_PNG,
          format: 'png',
        },
        { tenant_id: TENANT_ID, owner_user_id: null },
      ],
      [
        {
          artifact_ref: 'art_c7r3k9p2m6v8t4h1w5x0j7q3',
          revision_ref: REVISION_SVG,
          format: 'svg',
        },
        { tenant_id: TENANT_ID, owner_user_id: null },
      ],
    ]
    expect(loadDocxFigure.mock.calls).toEqual(expectedFigureCalls)
    expect(loadPdfFigure.mock.calls).toEqual(expectedFigureCalls)
    expect(result.mime).toBe(DOCUMENT_DOCX_MIME)
    expect(result.buffer.subarray(0, 2).toString('latin1')).toBe('PK')
    const structure = result.evidence?.docx_structure as DocxStructureReport
    expect(structure.required_entries_present).toBe(true)
    expect(structure.document_xml_valid).toBe(true)
    expect(structure.tables).toBe(1)
    expect(structure.media_images).toBe(2)
    expect(structure.missing_block_texts).toEqual([])
    expect(result.evidence?.missing_figure_refs).toBeUndefined()
    // The sealed bytes re-pass the backward check against the very spec that produced them.
    expect(() => validateDocxOutput(result.buffer, parseDocumentSpec(source), 2)).not.toThrow()

    const { entries, documentXml } = inspectDocxStructure(result.buffer)
    expect(documentXml).not.toBeNull()
    const parser = new XMLParser({ parseTagValue: false, trimValues: false })
    // Join native w:t runs inside each paragraph, including marked text and hyperlinks.
    const paragraphs = [...documentXml!.matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g)]
      .map(([paragraph]) =>
        [...paragraph.matchAll(/<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>/g)]
          .map(([text]) => (parser.parse(text) as { 'w:t': string })['w:t'])
          .join('')
      )
      .filter((text) => text.length > 0)
    const expectedTexts = [
      'Monatsreport',
      'Zusammenfassung',
      'Analyse',
      'Detail',
      'Umsatz steigt, Details hier',
      'Monat',
      'Betrag',
      'Januar',
      '12.345,67',
      'Februar',
      '89.012,34',
      'Erster Schritt',
      'Zweiter Schritt',
      'Risiko',
      'Chart: Umsatz je Monat',
      'Diagramm: Freigabeprozess',
    ]
    expect(paragraphs).toEqual(expectedTexts)
    const table = [...documentXml!.matchAll(/<w:tbl(?:\s[^>]*)?>[\s\S]*?<\/w:tbl>/g)]
    expect(table).toHaveLength(1)
    expect(
      [...table[0]![0].matchAll(/<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>/g)].map(
        ([text]) => (parser.parse(text) as { 'w:t': string })['w:t']
      )
    ).toEqual(['Monat', 'Betrag', 'Januar', '12.345,67', 'Februar', '89.012,34'])
    expect([...documentXml!.matchAll(/<w:numPr>/g)]).toHaveLength(3)
    for (const level of [1, 2, 3]) {
      expect(documentXml).toContain(`<w:pStyle w:val="Heading${level}"`)
    }
    expect([...documentXml!.matchAll(/<w:drawing>/g)]).toHaveLength(2)
    const media = Object.entries(entries).filter(
      ([name]) => name.startsWith('word/media/') && !name.endsWith('/')
    )
    expect(media).toHaveLength(2)
    expect(media.some(([, bytes]) => Buffer.from(bytes).equals(FIGURE_PNG))).toBe(true)
    expect(entries['word/_rels/document.xml.rels']).toBeDefined()
    const relationships = new TextDecoder().decode(entries['word/_rels/document.xml.rels'])
    for (const [name] of media) expect(relationships).toContain(name.replace('word/', ''))

    expect(pdf.mime).toBe(DOCUMENT_PDF_MIME)
    expect(pdf.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(pdf.evidence?.missing_figure_refs).toBeUndefined()
    const directory = await mkdtemp(join(tmpdir(), 'ppw401-source-parity-'))
    try {
      const pdfPath = join(directory, 'report.pdf')
      await writeFile(pdfPath, pdf.buffer)
      const pdfText = execFileSync('pdftotext', ['-raw', '-enc', 'UTF-8', pdfPath, '-'], {
        encoding: 'utf8',
      })
      // The only added text in PDF is native ordered-list numbering and the bullet marker.
      expect(
        pdfText
          .replace(/(^|\n)\s*(?:\d+\.|•)\s+/g, '$1')
          .replace(/\s+/g, ' ')
          .trim()
      ).toBe(paragraphs.join(' '))
      const images = execFileSync('pdfimages', ['-list', pdfPath], { encoding: 'utf8' })
      // SVG is vector content, so only the PNG appears in Poppler's image inventory.
      expect(
        images.split('\n').filter((line) => /^\s*\d+\s+\d+\s+image\s/.test(line))
      ).toHaveLength(1)
      const rasterPrefix = join(directory, 'report-page')
      execFileSync('pdftoppm', ['-r', '72', '-singlefile', '-png', pdfPath, rasterPrefix])
      const raster = await sharp(await readFile(`${rasterPrefix}.png`))
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true })
      // Physical SVG proof: its fixture-only green rectangle survived the actual PDF render.
      let greenPixels = 0
      for (let offset = 0; offset < raster.data.length; offset += raster.info.channels) {
        if (
          raster.data[offset] === 0 &&
          raster.data[offset + 1] === 170 &&
          raster.data[offset + 2] === 68
        ) {
          greenPixels++
        }
      }
      expect(greenPixels).toBeGreaterThan(0)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('PPW-403-T01/T03 + PPW-404-T03 renders every page of a long pinned Unicode report and native DOCX layout properties', async () => {
    const unicode = 'Übergrößen – Grüße € Ω Привет'
    const heading =
      `Lange Überschrift ${unicode} mit vollständigen Ergebnissen und kontrollierter Umbruchprüfung `
        .repeat(4)
        .trim()
    const rows = Array.from({ length: 120 }, (_, index) => [
      `R${String(index + 1).padStart(3, '0')}`,
      `${unicode} Datenzeile ${index + 1} mit ausführlichem Inhalt für den mehrseitigen Tabellenumbruch`,
    ])
    const source = {
      schema: 'document.v1',
      title: 'Gepinnter Langbericht',
      locale: 'de-DE',
      margins: { top_mm: 20, right_mm: 15, bottom_mm: 20, left_mm: 15 },
      blocks: [
        { block: 'heading', level: 1, text: heading },
        { block: 'paragraph', text: unicode },
        {
          block: 'figure',
          artifact_ref: 'art_bjq8m6v2x9t4h7w3k5n6p8r2',
          revision_ref: REVISION_PNG,
          format: 'png',
          caption: 'Abbildung vor der langen Tabelle',
        },
        { block: 'table', columns: ['Zeile', 'Inhalt'], rows },
        {
          block: 'figure',
          artifact_ref: 'art_c7r3k9p2m6v8t4h1w5x0j7q3',
          revision_ref: REVISION_SVG,
          format: 'svg',
          caption: 'Abbildung nach der langen Tabelle',
        },
      ],
    }
    const before = structuredClone(source)
    const docxLoader = vi.fn<Parameters<FigureLoader>, ReturnType<FigureLoader>>(loader)
    const pdfLoader = vi.fn<Parameters<FigureLoader>, ReturnType<FigureLoader>>(loader)
    const docx = await createDocxRenderer({ loadFigure: docxLoader }).render(input(source))
    const pdf = await createDocumentPdfRenderer({ loadFigure: pdfLoader }).render({
      ...input(source),
      format: 'pdf',
    })
    expect(source).toEqual(before)
    expect(docxLoader.mock.calls).toEqual(pdfLoader.mock.calls)
    expect(docxLoader.mock.calls.map(([ref]) => ref)).toEqual([
      { artifact_ref: 'art_bjq8m6v2x9t4h7w3k5n6p8r2', revision_ref: REVISION_PNG, format: 'png' },
      { artifact_ref: 'art_c7r3k9p2m6v8t4h1w5x0j7q3', revision_ref: REVISION_SVG, format: 'svg' },
    ])
    expect(pdf.evidence?.missing_figure_refs).toBeUndefined()
    expect(docx.evidence?.missing_figure_refs).toBeUndefined()
    const { entries, documentXml } = inspectDocxStructure(docx.buffer)
    const parser = new XMLParser({
      ignoreAttributes: false,
      parseTagValue: false,
      trimValues: false,
    })
    for (const [name, bytes] of Object.entries(entries)) {
      if (!name.endsWith('.xml') && !name.endsWith('.rels')) continue
      const xml = new TextDecoder().decode(bytes)
      expect(XMLValidator.validate(xml), name).toBe(true)
      if (!name.endsWith('.rels')) continue
      const relationships = parser.parse(xml).Relationships.Relationship
      if (relationships === undefined) continue // Native empty .rels parts have no targets to resolve.
      const base = name === '_rels/.rels' ? '' : posix.dirname(posix.dirname(name))
      for (const relation of Array.isArray(relationships) ? relationships : [relationships]) {
        if (relation['@_TargetMode'] === 'External') continue
        const target = posix
          .normalize(posix.join(base, decodeURIComponent(relation['@_Target'])))
          .replace(/^\//, '')
        expect(entries[target], `${name} -> ${target}`).toBeDefined()
      }
    }
    const textRuns = [...documentXml!.matchAll(/<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>/g)].map(
      ([xml]) => new XMLParser({ parseTagValue: false, trimValues: false }).parse(xml)['w:t']
    )
    expect(textRuns).toEqual([
      source.title,
      heading,
      unicode,
      'Abbildung vor der langen Tabelle',
      'Zeile',
      'Inhalt',
      ...rows.flat(),
      'Abbildung nach der langen Tabelle',
    ])
    expect([...documentXml!.matchAll(/<w:tr(?:\s[^>]*)?>/g)]).toHaveLength(rows.length + 1)
    expect([...documentXml!.matchAll(/<w:tc(?:\s[^>]*)?>/g)]).toHaveLength((rows.length + 1) * 2)
    expect(documentXml).toContain('<w:tblHeader')
    expect(documentXml).toMatch(/<w:tblW[^>]*w:type="pct"/)
    expect(documentXml).toContain('<w:pStyle w:val="Heading1"')
    expect(documentXml).toContain('<w:pgMar')
    expect([...documentXml!.matchAll(/<w:drawing>/g)]).toHaveLength(2)

    const directory = await mkdtemp(join(tmpdir(), 'ppw403404-long-report-'))
    try {
      const pdfPath = join(directory, 'long-report.pdf')
      await writeFile(pdfPath, pdf.buffer)
      await writeFile(join(directory, 'long-report.docx'), docx.buffer)
      const bbox = execFileSync('pdftotext', ['-bbox', '-enc', 'UTF-8', pdfPath, '-'], {
        encoding: 'utf8',
      })
      const bboxParser = new XMLParser({
        ignoreAttributes: false,
        parseTagValue: false,
        isArray: (name) => name === 'page' || name === 'word',
      })
      const pages = bboxParser.parse(bbox).html.body.doc.page as Array<{
        '@_width': string
        '@_height': string
        word: Array<Record<string, string>>
      }>
      expect(pages.length).toBeGreaterThan(2)
      const words = pages.flatMap((page) => page.word.map((word) => word['#text']))
      for (const [id] of rows)
        expect(
          words.filter((word) => word === id),
          id
        ).toHaveLength(1)
      const extracted = execFileSync('pdftotext', ['-raw', '-enc', 'UTF-8', pdfPath, '-'], {
        encoding: 'utf8',
      })
        .replace(/\s+/g, ' ')
        .trim()
      expect(extracted).toContain(heading)
      expect(extracted).toContain(unicode)
      expect(extracted).toContain('Abbildung vor der langen Tabelle')
      expect(extracted).toContain('Abbildung nach der langen Tabelle')
      for (const [, cell] of rows) expect(extracted).toContain(cell)
      expect(extracted).not.toContain('\uFFFD')
      for (const page of pages) {
        expect(page.word.length).toBeGreaterThan(0)
        for (const word of page.word) {
          expect(Number(word['@_xMin']), word['#text']).toBeGreaterThanOrEqual((15 * 72) / 25.4 - 1)
          expect(Number(word['@_xMax']), word['#text']).toBeLessThanOrEqual(
            Number(page['@_width']) - (15 * 72) / 25.4 + 1
          )
          expect(Number(word['@_yMin']), word['#text']).toBeGreaterThanOrEqual((20 * 72) / 25.4 - 1)
          expect(Number(word['@_yMax']), word['#text']).toBeLessThanOrEqual(
            Number(page['@_height']) - (20 * 72) / 25.4 + 1
          )
        }
      }
      const fontReport = execFileSync('pdffonts', [pdfPath], { encoding: 'utf8' })
      const fonts = fontReport
        .split('\n')
        .slice(2)
        .filter((line) => line.trim())
      expect(fonts.length).toBeGreaterThan(0)
      for (const font of fonts) expect(font).toMatch(/yes\s+yes\s+yes\s+\d+\s+\d+\s*$/)
      execFileSync('pdftoppm', ['-r', '72', '-png', pdfPath, join(directory, 'page')])
      const rasterNames = (await readdir(directory)).filter((name) => /^page-\d+\.png$/.test(name))
      expect(rasterNames).toHaveLength(pages.length)
      for (const name of rasterNames) {
        const raster = await sharp(await readFile(join(directory, name)))
          .removeAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true })
        let ink = 0
        let minX = raster.info.width,
          minY = raster.info.height,
          maxX = -1,
          maxY = -1
        for (let y = 0; y < raster.info.height; y++)
          for (let x = 0; x < raster.info.width; x++) {
            const offset = (y * raster.info.width + x) * raster.info.channels
            if (
              raster.data[offset]! > 240 &&
              raster.data[offset + 1]! > 240 &&
              raster.data[offset + 2]! > 240
            )
              continue
            ink++
            minX = Math.min(minX, x)
            maxX = Math.max(maxX, x)
            minY = Math.min(minY, y)
            maxY = Math.max(maxY, y)
          }
        expect(ink, name).toBeGreaterThan(0)
        expect(minX, name).toBeGreaterThan(2)
        expect(maxX, name).toBeLessThan(raster.info.width - 3)
        expect(minY, name).toBeGreaterThan(2)
        expect(maxY, name).toBeLessThan(raster.info.height - 3)
      }
      // Optional synthetic evidence retention for this focused run; no product configuration.
      const evidenceDirectory = process.env.PPW_NATIVE_PROOF_DIR
      if (evidenceDirectory) {
        await mkdir(evidenceDirectory, { recursive: true })
        for (const name of await readdir(directory))
          await copyFile(join(directory, name), join(evidenceDirectory, name))
        await writeFile(join(evidenceDirectory, 'long-report-bbox.xml'), bbox)
        await writeFile(join(evidenceDirectory, 'long-report-fonts.txt'), fontReport)
        await writeFile(
          join(evidenceDirectory, 'long-report-source.json'),
          JSON.stringify(source, null, 2)
        )
      }
      console.info(
        `PPW native fixture: ${pages.length} PDF pages checked; ${rows.length} exact table rows; all native DOCX rows/cells, repeat header, heading and Unicode retained. Word page count not measured.`
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('PPW-403-T04 observes the actual document Chromium guard abort a remote resource attempt', async () => {
    const trace = observeDocumentChromium()
    const url = 'http://127.0.0.1:49237/ppw403-document-network-canary.png'
    try {
      const pdf = await createDocumentPdfRenderer({
        loadFigure: loader,
        htmlToPdf: (html, options) => {
          // The normal document CSP already blocks this probe before routing. Remove it only
          // in the injected hostile fixture to exercise the independent original route guard.
          expect(html).toContain('http-equiv="Content-Security-Policy"')
          const probeHtml = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
          expect(probeHtml).not.toContain('http-equiv="Content-Security-Policy"')
          return chromiumHtmlToPdf(
            probeHtml.replace('</body>', `<img src="${url}"></body>`),
            options
          )
        },
      }).render({ ...input(fixtureSpec()), format: 'pdf' })
      expect(pdf.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-')
      expect(trace.attempted).toContain(url)
      console.info('PPW document remote route trace', JSON.stringify(trace))
      expect(trace.aborted.filter((request) => request === url)).toHaveLength(1)
      console.info(
        'PPW document network canary: real request observed and original production route.abort executed; no listener or remote effects.'
      )
    } finally {
      trace.restore()
    }
  })

  it('PPW-403-T04 denies an owned privileged-file canary after an observable positive read control', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ppw403-private-file-'))
    const file = join(directory, 'private-canary.png')
    const trace = observeDocumentChromium()
    try {
      const canaryBytes = await sharp({
        create: { width: 20, height: 20, channels: 3, background: '#fb00fb' },
      })
        .png()
        .toBuffer()
      await writeFile(file, canaryBytes, { mode: 0o600 })
      expect((await stat(directory)).mode & 0o077).toBe(0)
      const past = new Date('2000-01-01T00:00:00Z')
      await utimes(file, past, past)
      const beforeRead = (await stat(file)).atimeMs
      expect(await readFile(file)).toEqual(canaryBytes)
      expect((await stat(file)).atimeMs).toBeGreaterThan(beforeRead)
      await utimes(file, past, past)
      const baseline = (await stat(file)).atimeMs
      const url = pathToFileURL(file).href
      const pdf = await createDocumentPdfRenderer({
        loadFigure: loader,
        htmlToPdf: (html, options) =>
          chromiumHtmlToPdf(html.replace('</body>', `<img src="${url}"></body>`), options),
      }).render({ ...input(fixtureSpec()), format: 'pdf' })
      expect(pdf.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-')
      expect((await stat(file)).atimeMs).toBe(baseline)
      const routedDenial = trace.aborted.includes(url)
      const browserDenial = trace.browserMessages.some(
        (message) => message.includes('Not allowed to load local resource') && message.includes(url)
      )
      expect(routedDenial || browserDenial, JSON.stringify(trace)).toBe(true)
      console.info(
        `PPW document file canary: positive read advances atime; render preserves baseline; denial=${routedDenial ? 'original production route.abort' : 'Chromium pre-route local-resource block'}. Scoped to this owned canary.`
      )
    } finally {
      trace.restore()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps the partial-figure contract: placeholder paragraph plus evidence', async () => {
    const source = {
      schema: 'document.v1',
      title: 'Lückenhaft',
      blocks: [
        {
          block: 'figure',
          artifact_ref: 'art_d2w6t0j4q8n5r3v7c1m9p6x2',
          revision_ref: REVISION_MISSING,
          format: 'png',
          caption: 'fehlende Figur',
        },
      ],
    }
    const renderer = createDocxRenderer({ loadFigure: loader })
    const result = await renderer.render(input(source))
    expect(result.evidence?.missing_figure_refs).toEqual([
      figureRefKey({
        artifact_ref: 'art_d2w6t0j4q8n5r3v7c1m9p6x2',
        revision_ref: REVISION_MISSING,
      }),
    ])
    const { documentXml } = inspectDocxStructure(result.buffer)
    expect(documentXml).toContain('Figur konnte nicht geladen werden')
    expect(documentXml).toContain('fehlende Figur')
    const report = validateDocxOutput(result.buffer, parseDocumentSpec(source), 0)
    expect(report.media_images).toBe(0)
  })

  it('rejects an unpinned figure before loading bytes or exporting DOCX', async () => {
    const loadFigure = vi.fn<Parameters<FigureLoader>, ReturnType<FigureLoader>>()
    const exportDocx = vi.spyOn(Packer, 'toBuffer')
    try {
      const renderer = createDocxRenderer({ loadFigure })
      await expect(
        renderer.render(
          input({
            schema: 'document.v1',
            title: 'Pinned figure',
            blocks: [
              {
                block: 'figure',
                artifact_ref: 'art_bjq8m6v2x9t4h7w3k5n6p8r2',
                revision_ref: 'latest',
                format: 'png',
              },
            ],
          })
        )
      ).rejects.toMatchObject({
        code: 'SOURCE_INVALID',
        details: { issues: [expect.objectContaining({ path: 'blocks.0.revision_ref' })] },
      })
      expect(loadFigure).not.toHaveBeenCalled()
      expect(exportDocx).not.toHaveBeenCalled()
    } finally {
      exportDocx.mockRestore()
    }
  })

  it('PPW-401-T03 rejects wrong formats and missing required source fields before either renderer exports', async () => {
    const loadFigure = vi.fn<Parameters<FigureLoader>, ReturnType<FigureLoader>>(loader)
    const htmlToPdf = vi.fn()
    const exportDocx = vi.spyOn(Packer, 'toBuffer')
    const renderer = createDocxRenderer({ loadFigure })
    const pdfRenderer = createDocumentPdfRenderer({ loadFigure, htmlToPdf })
    try {
      await expect(renderer.render({ ...input({}), format: 'pdf' })).rejects.toMatchObject({
        code: 'OUTPUT_UNSUPPORTED',
      })
      await expect(pdfRenderer.render(input({}))).rejects.toMatchObject({
        code: 'OUTPUT_UNSUPPORTED',
      })
      for (const [adapter, format] of [
        [renderer, 'docx'],
        [pdfRenderer, 'pdf'],
      ] as const) {
        await expect(
          adapter.render({
            ...input({ schema: 'document.v1', title: 'x', blocks: [{ block: 'quote' }] }),
            format,
          })
        ).rejects.toBeInstanceOf(ArtifactError)
        const valid = fixtureSpec()
        const missingFields: Array<{ source: unknown; path: string }> = []
        for (const field of ['schema', 'title', 'blocks'] as const) {
          const source: Record<string, unknown> = { ...valid }
          delete source[field]
          missingFields.push({ source, path: field })
        }
        const blocks: Array<{ block: Record<string, unknown>; fields: string[] }> = [
          { block: { block: 'heading', level: 1, text: 'Heading' }, fields: ['level', 'text'] },
          { block: { block: 'paragraph', text: 'Paragraph' }, fields: ['text'] },
          {
            block: { block: 'table', columns: ['Column'], rows: [['Cell']] },
            fields: ['columns', 'rows'],
          },
          {
            block: { block: 'list', items: ['Item'], ordered: true },
            fields: ['items', 'ordered'],
          },
          {
            block: {
              block: 'figure',
              artifact_ref: 'art_bjq8m6v2x9t4h7w3k5n6p8r2',
              revision_ref: REVISION_PNG,
              format: 'png',
            },
            fields: ['artifact_ref', 'revision_ref', 'format'],
          },
        ]
        for (const { block, fields } of blocks) {
          for (const field of ['block', ...fields]) {
            const incomplete = { ...block }
            delete incomplete[field]
            // Keep a valid figure later in the source: validation must precede loading it.
            missingFields.push({
              source: { ...valid, blocks: [incomplete, valid.blocks[3]] },
              path: `blocks.0.${field}`,
            })
          }
        }
        for (const { source, path } of missingFields) {
          await expect(adapter.render({ ...input(source), format })).rejects.toMatchObject({
            code: 'SOURCE_INVALID',
            details: { issues: [expect.objectContaining({ path })] },
          })
        }
      }
      expect(loadFigure).not.toHaveBeenCalled()
      expect(exportDocx).not.toHaveBeenCalled()
      expect(htmlToPdf).not.toHaveBeenCalled()
    } finally {
      exportDocx.mockRestore()
    }
  })
})
