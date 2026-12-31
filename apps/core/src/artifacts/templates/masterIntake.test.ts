/**
 * Master intake: the uploaded template PDF becomes page assets, the optional .pptx becomes exact
 * geometry and theme, and the named limits are enforced before anything is written.
 *
 * The rasterisation runs the REAL host tools (`/usr/bin/pdfinfo`, `/usr/bin/pdftoppm`) against a
 * real two-page PDF built with pdfkit — that is the risky part of this seam and mocking it would
 * prove nothing. Only the DAM writes and the zone proposal are faked: no database, no storage.
 */
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import PDFDocument from 'pdfkit'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The intake reaches AssetService only through injected seams in these tests, but importing the
// module must not drag in the real service (and with it the database handle).
vi.mock('../../services/AssetService', () => ({
  assetService: {
    getById: vi.fn(),
    readPersistedVersion: vi.fn(),
    createGeneratedAssetFromBuffer: vi.fn(),
  },
}))

import {
  MASTER_PDF_MAX_BYTES,
  MASTER_PDF_MAX_PAGES,
  MASTER_PDFTOPPM_BIN,
  MASTER_PDFINFO_BIN,
  MASTER_RASTER_DPI,
  MasterIntakeError,
  masterIntake,
  parsePdfInfo,
  readPptxMasterData,
  type MasterIntakeAssetWriter,
  type MasterIntakeDeps,
} from './masterIntake'
import { presentationMasterSchema } from './presentationTemplate'
import { newTemplatePackage } from './templateZip'

const TENANT = '10000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000002'
const PDF_ASSET = '10000000-0000-4000-8000-000000000003'
const PPTX_ASSET = '10000000-0000-4000-8000-000000000004'

/** 960 × 540 pt = 13.333 × 7.5 in, the 16:9 slide the renderer lays out on. */
function buildPdf(pageCount: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [960, 540], margin: 40 })
    const chunks: Buffer[] = []
    doc.on('data', (chunk: Buffer) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
    for (let page = 0; page < pageCount; page++) {
      if (page > 0) doc.addPage({ size: [960, 540], margin: 40 })
      doc.fontSize(28).text(`Vorlagenseite ${page + 1}`, 60, 60)
    }
    doc.end()
  })
}

const EMU = (inches: number): string => String(Math.round(inches * 914_400))

function shape(phType: string | null, box: [number, number, number, number], name: string): string {
  const ph = phType === null ? '' : `<p:ph type="${phType}"/>`
  return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="${name}"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${EMU(box[0])}" y="${EMU(box[1])}"/><a:ext cx="${EMU(box[2])}" cy="${EMU(box[3])}"/></a:xfrm></p:spPr></p:sp>`
}

/**
 * A minimal but structurally real .pptx: slide size, one theme (with a `sysClr` that has to be
 * resolved through `@lastClr`) and two layouts carrying placeholders plus decoration.
 *
 * Not built with pptxgenjs, measured 2026-10-09: pptxgenjs writes exactly one
 * `ppt/slideLayouts/slideLayout1.xml` named `DEFAULT` whose `p:spTree` is EMPTY — no `p:ph` at all
 * — so a pptxgenjs deck cannot exercise placeholder prefill. jszip (through `templateZip`, the same
 * seam the intake uses) writes the package instead.
 */
async function buildPptx(): Promise<Buffer> {
  const presentation =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:sldMasterIdLst/><p:sldIdLst/><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/>` +
    `</p:presentation>`
  const theme =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Vorlage">` +
    `<a:themeElements><a:clrScheme name="Vorlage">` +
    `<a:dk1><a:sysClr val="windowText" lastClr="1F2933"/></a:dk1>` +
    `<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
    `<a:dk2><a:srgbClr val="3E4C59"/></a:dk2>` +
    `<a:accent1><a:srgbClr val="2F6F4F"/></a:accent1>` +
    `</a:clrScheme>` +
    `<a:fontScheme name="Vorlage"><a:majorFont><a:latin typeface="Georgia"/></a:majorFont>` +
    `<a:minorFont><a:latin typeface="Segoe UI"/></a:minorFont></a:fontScheme>` +
    `<a:fmtScheme/></a:themeElements></a:theme>`
  const layout = (name: string, shapes: string): string =>
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" preserve="1">` +
    `<p:cSld name="${name}"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `${shapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`
  // Layout 2 carries a logo picture and a footer: neither has a mapped `p:ph`, so neither may
  // become a zone — being left out is what protects them.
  const zip = newTemplatePackage()
  const packaged = zip
    .file('ppt/presentation.xml', presentation)
    .file('ppt/theme/theme1.xml', theme)
    .file(
      'ppt/slideLayouts/slideLayout1.xml',
      layout(
        'Title Slide',
        shape('ctrTitle', [1, 2, 11.333, 1.5], 'Titel') + shape('subTitle', [1, 4, 11.333, 1], 'Untertitel')
      )
    )
    .file(
      'ppt/slideLayouts/slideLayout2.xml',
      layout(
        'Title and Content',
        shape('title', [0.5, 0.3, 12.333, 1], 'Kopf') +
          shape('body', [0.5, 1.6, 12.333, 5.4], 'Inhalt') +
          shape('tbl', [9, 6.5, 5, 2], 'Tabelle ausserhalb') +
          shape(null, [11.8, 0.2, 1, 0.5], 'Logo')
      )
    )
  return packaged.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

/** Collects what the intake would have written to the DAM, one entry per rasterised page. */
function fakeWriter(): { writeAsset: MasterIntakeAssetWriter; written: Array<Record<string, unknown>> } {
  const written: Array<Record<string, unknown>> = []
  const writeAsset: MasterIntakeAssetWriter = async (input) => {
    written.push(input as unknown as Record<string, unknown>)
    return { asset_id: `20000000-0000-4000-8000-00000000000${written.length}` }
  }
  return { writeAsset, written }
}

describe('masterIntake', () => {
  let rootDir: string
  let pdfBytes: Buffer
  let pptxBytes: Buffer

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'master-intake-test-'))
    pdfBytes = await buildPdf(2)
    pptxBytes = await buildPptx()
  })

  /** Real host tools, faked DAM writes, faked zone proposal. */
  function deps(writer: ReturnType<typeof fakeWriter>, extra: MasterIntakeDeps = {}): MasterIntakeDeps {
    return {
      writeAsset: writer.writeAsset,
      tmpRoot: () => rootDir,
      proposeZones: async () => [
        { role: 'protected', x_in: 0, y_in: 0, w_in: 13.333, h_in: 7.5 },
        { role: 'body', x_in: 0.5, y_in: 1.5, w_in: 12.333, h_in: 5 },
      ],
      ...extra,
    }
  }

  it('reads the page count and size out of pdfinfo output', () => {
    expect(
      parsePdfInfo(
        [
          'Title:          Vorlage',
          'Pages:          2',
          'Encrypted:      no',
          'Page size:      960 x 540 pts',
          'File size:      1234 bytes',
        ].join('\n')
      )
    ).toEqual({ pages: 2, page_size_in: { w_in: 13.333, h_in: 7.5 }, encrypted: false })
    expect(parsePdfInfo('Pages: 1\nEncrypted: yes\n')).toMatchObject({ encrypted: true })
  })

  it('rasterises every page with the host tool and stores one PNG asset per page', async () => {
    const writer = fakeWriter()
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const master = await masterIntake(
      TENANT,
      USER,
      { pdfAssetId: PDF_ASSET, pptxAssetId: null, key: 'vorlage' },
      deps(writer, {
        readAsset: async ({ assetId }) =>
          assetId === PDF_ASSET ? { bytes: pdfBytes, filename: 'vorlage.pdf', mime: 'application/pdf' } : null,
        run: async (file, args) => {
          calls.push({ file, args })
          const { execFile } = await import('node:child_process')
          return new Promise((resolve, reject) => {
            execFile(file, [...args], (error, stdout, stderr) =>
              error ? reject(Object.assign(error, { stderr })) : resolve({ stdout: String(stdout), stderr: String(stderr) })
            )
          })
        },
      })
    )

    // Both host tools were asked for, with the fixed dpi and no shell.
    expect(calls.map((call) => call.file)).toEqual([MASTER_PDFINFO_BIN, MASTER_PDFTOPPM_BIN])
    expect(calls[1].args.slice(0, 3)).toEqual(['-png', '-r', String(MASTER_RASTER_DPI)])

    expect(master.pdf_asset_id).toBe(PDF_ASSET)
    expect(master.pptx_asset_id).toBeNull()
    expect(master.raster_dpi).toBe(MASTER_RASTER_DPI)
    // No .pptx, so the slide size is the PDF page size.
    expect(master.slide_size).toEqual({ w_in: 13.333, h_in: 7.5 })
    expect(master.theme).toBeNull()
    expect(master.pages).toHaveLength(2)
    expect(master.pages.map((page) => page.page_index)).toEqual([0, 1])
    expect(master.pages.map((page) => page.page_asset_id)).toEqual([
      '20000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002',
    ])
    // Every page comes back unconfirmed: a person approves the zones in the editor.
    expect(master.pages.every((page) => page.confirmed === false)).toBe(true)
    expect(master.pages.every((page) => page.zones.length > 0)).toBe(true)

    // The page PNGs really are the rasterised pages, written through the DAM byte path.
    expect(writer.written.map((entry) => entry.mime)).toEqual(['image/png', 'image/png'])
    expect(writer.written.map((entry) => entry.filename)).toEqual([
      'vorlage-page-1.png',
      'vorlage-page-2.png',
    ])
    expect(
      (writer.written[0].bytes as Buffer).subarray(1, 4).toString('latin1')
    ).toBe('PNG')
    expect((writer.written[0].bytes as Buffer).byteLength).toBeGreaterThan(100)

    // Zones came from the injected proposal, with the fit role a protected zone cannot have.
    expect(master.pages[0].zones).toEqual([
      { id: 'p1-z1', role: 'protected', fit_role: null, x_in: 0, y_in: 0, w_in: 13.333, h_in: 7.5 },
      { id: 'p1-z2', role: 'body', fit_role: 'body', x_in: 0.5, y_in: 1.5, w_in: 12.333, h_in: 5 },
    ])

    // The record shape the contract defines, and the temp work directory is gone.
    expect(presentationMasterSchema.safeParse(master).success).toBe(true)
    expect(await readdir(rootDir)).toEqual([])
  })

  it('takes slide size, theme and zones from the .pptx and protects decoration by omission', async () => {
    const writer = fakeWriter()
    const master = await masterIntake(
      TENANT,
      USER,
      { pdfAssetId: PDF_ASSET, pptxAssetId: PPTX_ASSET },
      deps(writer, {
        readAsset: async ({ assetId }) =>
          assetId === PDF_ASSET
            ? { bytes: pdfBytes, filename: 'vorlage.pdf', mime: 'application/pdf' }
            : assetId === PPTX_ASSET
              ? { bytes: pptxBytes, filename: 'vorlage.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }
              : null,
        run: async (file, args) => {
          const { execFile } = await import('node:child_process')
          return new Promise((resolve, reject) => {
            execFile(file, [...args], (error, stdout, stderr) =>
              error ? reject(Object.assign(error, { stderr })) : resolve({ stdout: String(stdout), stderr: String(stderr) })
            )
          })
        },
      })
    )

    expect(master.pptx_asset_id).toBe(PPTX_ASSET)
    expect(master.slide_size).toEqual({ w_in: 13.333, h_in: 7.5 })
    // `a:sysClr` resolved through `@lastClr`, not through its Windows system name.
    expect(master.theme).toEqual({
      colours: { dk1: '#1F2933', lt1: '#FFFFFF', dk2: '#3E4C59', accent1: '#2F6F4F' },
      heading_font: 'Georgia',
      body_font: 'Segoe UI',
    })

    // Layout i → page i: page 0 is the title layout, page 1 the content layout.
    expect(master.pages[0].roles).toEqual(['title'])
    expect(master.pages[1].roles).toEqual(['bullets'])
    expect(master.pages[0].zones).toEqual([
      // ctrTitle and subTitle are the title slide's text bodies, not its `title` zone.
      { id: 'p1-z1', role: 'body', fit_role: 'body', x_in: 1, y_in: 2, w_in: 11.333, h_in: 1.5 },
      { id: 'p1-z2', role: 'body', fit_role: 'body', x_in: 1, y_in: 4, w_in: 11.333, h_in: 1 },
    ])
    expect(master.pages[1].zones).toEqual([
      { id: 'p2-z1', role: 'title', fit_role: 'title', x_in: 0.5, y_in: 0.3, w_in: 12.333, h_in: 1 },
      { id: 'p2-z2', role: 'body', fit_role: 'body', x_in: 0.5, y_in: 1.6, w_in: 12.333, h_in: 5.4 },
      // Clipped into the page: the box hung over the right and bottom edge.
      { id: 'p2-z3', role: 'table', fit_role: 'table_cell', x_in: 9, y_in: 6.5, w_in: 4.333, h_in: 1 },
    ])
    // The logo picture became no zone, and the proposal was never asked for.
    expect(master.pages.flatMap((page) => page.zones.map((zone) => zone.id))).not.toContain('Logo')
    expect(presentationMasterSchema.safeParse(master).success).toBe(true)
    expect(await readdir(rootDir)).toEqual([])
  })

  it('clamps the layout order when the PDF has more pages than the .pptx has layouts', async () => {
    const pdf = await buildPdf(3)
    const pptx = await readPptxMasterData(pptxBytes)
    expect(pptx.layouts).toHaveLength(2)

    const writer = fakeWriter()
    const master = await masterIntake(
      TENANT,
      USER,
      { pdfAssetId: PDF_ASSET, pptxAssetId: PPTX_ASSET },
      deps(writer, {
        readAsset: async ({ assetId }) =>
          assetId === PDF_ASSET
            ? { bytes: pdf, filename: 'vorlage.pdf', mime: 'application/pdf' }
            : { bytes: pptxBytes, filename: 'vorlage.pptx', mime: 'application/octet-stream' },
        run: async (file, args) => {
          const { execFile } = await import('node:child_process')
          return new Promise((resolve, reject) => {
            execFile(file, [...args], (error, stdout, stderr) =>
              error ? reject(Object.assign(error, { stderr })) : resolve({ stdout: String(stdout), stderr: String(stderr) })
            )
          })
        },
      })
    )
    expect(master.pages).toHaveLength(3)
    // Page 3 has no layout of its own and keeps serving the last one.
    expect(master.pages[2].roles).toEqual(['bullets'])
    expect(master.pages[2].zones.map((zone) => zone.role)).toEqual(['title', 'body', 'table'])
    // A page a layout name did not claim still serves `bullets`, which the record rule requires.
    expect(master.pages.some((page) => page.roles.includes('bullets'))).toBe(true)
  })

  it('refuses a PDF larger than the byte limit before writing anything', async () => {
    const writer = fakeWriter()
    const error = await masterIntake(
      TENANT,
      USER,
      { pdfAssetId: PDF_ASSET, pptxAssetId: null },
      deps(writer, {
        readAsset: async () => ({
          bytes: Buffer.alloc(MASTER_PDF_MAX_BYTES + 1),
          filename: 'gross.pdf',
          mime: 'application/pdf',
        }),
        run: async () => {
          throw new Error('must not run a host tool for an oversized PDF')
        },
      })
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MasterIntakeError)
    expect((error as MasterIntakeError).code).toBe('MASTER_PDF_TOO_LARGE')
    expect((error as MasterIntakeError).message).toMatch(/größer als 50 MB/)
    expect(writer.written).toEqual([])
    expect(await readdir(rootDir)).toEqual([])
  })

  it('refuses a PDF with more pages than the page limit', async () => {
    const writer = fakeWriter()
    const error = await masterIntake(
      TENANT,
      USER,
      { pdfAssetId: PDF_ASSET, pptxAssetId: null },
      deps(writer, {
        readAsset: async () => ({ bytes: pdfBytes, filename: 'viele.pdf', mime: 'application/pdf' }),
        run: async () => ({
          stdout: `Pages:          ${MASTER_PDF_MAX_PAGES + 1}\nEncrypted:      no\nPage size:      960 x 540 pts\n`,
          stderr: '',
        }),
      })
    ).catch((caught: unknown) => caught)
    expect((error as MasterIntakeError).code).toBe('MASTER_PDF_TOO_MANY_PAGES')
    expect((error as MasterIntakeError).message).toMatch(/höchstens 30/)
    expect((error as MasterIntakeError).details).toMatchObject({
      pages: MASTER_PDF_MAX_PAGES + 1,
      max_pages: MASTER_PDF_MAX_PAGES,
    })
    expect(writer.written).toEqual([])
    // The temp work directory is removed even on the refusal path.
    expect(await readdir(rootDir)).toEqual([])
  })

  it('refuses an encrypted PDF and a file that is not a PDF', async () => {
    const readAsset = async () => ({
      bytes: pdfBytes,
      filename: 'vorlage.pdf',
      mime: 'application/pdf',
    })
    const encrypted = await masterIntake(
      TENANT,
      USER,
      { pdfAssetId: PDF_ASSET, pptxAssetId: null },
      deps(fakeWriter(), {
        readAsset,
        run: async () => ({ stdout: 'Pages: 2\nEncrypted: yes\nPage size: 960 x 540 pts\n', stderr: '' }),
      })
    ).catch((caught: unknown) => caught)
    expect((encrypted as MasterIntakeError).code).toBe('MASTER_PDF_NOT_READABLE')
    expect((encrypted as MasterIntakeError).message).toMatch(/verschlüsselt/)

    const notAPdf = await masterIntake(
      TENANT,
      USER,
      { pdfAssetId: PDF_ASSET, pptxAssetId: null },
      deps(fakeWriter(), {
        readAsset,
        run: async () => {
          throw Object.assign(new Error('exit 1'), {
            stdout: '',
            stderr: "Syntax Error: Couldn't find trailer dictionary",
          })
        },
      })
    ).catch((caught: unknown) => caught)
    expect((notAPdf as MasterIntakeError).code).toBe('MASTER_PDF_NOT_READABLE')
    expect((notAPdf as MasterIntakeError).message).toMatch(/kein lesbares PDF/)
  })

  it('refuses a PDF it may not read as this user', async () => {
    const error = await masterIntake(
      TENANT,
      USER,
      { pdfAssetId: PDF_ASSET, pptxAssetId: null },
      deps(fakeWriter(), { readAsset: async () => null })
    ).catch((caught: unknown) => caught)
    expect((error as MasterIntakeError).code).toBe('MASTER_PDF_NOT_FOUND')
  })
})
