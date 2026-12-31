/**
 * U10 proof: an uploaded template becomes a rendered deck, through the real service path.
 *
 * This is the owner's bar for stage 2, and it is deliberately NOT a unit test of one function. It
 * walks the whole chain a person walks, and the last step is a human looking at the page PNGs:
 *
 *   1. a template PDF is generated (pdfkit) and its matching PPTX (pptxgenjs) — three pages: a
 *      title page, a content page and a table page, each with a coloured header and footer band;
 *   2. the REAL `masterIntake` reads them: the real `pdfinfo`/`pdftoppm` on this host, the real
 *      PPTX parse for slide size/theme/layout names, the real `proposeMasterZones` for the zones;
 *   3. the REAL `ArtifactTemplateService.create` stores the record — which is what the stage-2 kind
 *      guard used to refuse (`TEMPLATE_KIND_NOT_SUPPORTED`);
 *   4. the REAL default-template guard (`storedReferences.templateProblem` over the real
 *      `masterTemplateProblem`) refuses it while its zones are unconfirmed and allows it after;
 *   5. the REAL outline step builds the deck spec from a REAL transcript with the REAL recorded
 *      model answers of `services/audio-presentation/__fixtures__/run2-traces.json`;
 *   6. the REAL renderer (`createPresentationAdapters` → PDF and PPTX, real Chromium, real
 *      pptxgenjs) draws it on the master's page rasters with the text in the master's zones;
 *   7. the REAL `rasteriseDeckPages` — the worker's own preview path — turns the PDF into the page
 *      PNGs, which are written to the evidence directory to be LOOKED AT.
 *
 * Faked, and only these: the DAM bytes (an in-memory map stands in for asset storage, because this
 * suite may not touch the shared database), the outline model (replaying the recorded answers above
 * instead of calling a provider), and the `artifact_template` table behind the service.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Kysely } from 'kysely'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../services/AssetService', () => ({
  assetService: { readPersistedVersion: vi.fn(async () => null) },
}))

import PDFDocument from 'pdfkit'
import PptxGenJS from 'pptxgenjs'
import type { Database } from '../../config/database'
import { ArtifactTemplateService } from './ArtifactTemplateService'
import {
  MASTER_PDF_MAX_PAGES,
  MASTER_RASTER_DPI,
  masterIntake,
  type MasterIntakeAssetReader,
  type MasterIntakeAssetWriter,
} from './masterIntake'
import {
  masterTemplateProblem,
  presentationThemeFromTemplate,
  resolveTemplateFit,
  type PresentationMaster,
  type PresentationMasterPage,
  type PresentationMasterZone,
} from './presentationTemplate'
import {
  PRESENTATION_PDF_RENDERER_KEY,
  PRESENTATION_PPTX_RENDERER_KEY,
  createPresentationAdapters,
  measurePresentationFit,
  readPptxEntries,
} from '../render/presentationRenderer'
import { rasteriseDeckPages } from '../render/deckPageRaster'
import type { RenderInput } from '../render/registry'
import {
  buildPresentationOutline,
  type OutlineFitPort,
  type OutlineModelAnswer,
  type OutlineModelPort,
  type OutlineRequestPurpose,
} from '../../services/audio-presentation/audioPresentationOutline'
import {
  capacityInstruction,
  measureCapacity,
} from '../../services/audio-presentation/audioPresentationFit'
import runTraces from '../../services/audio-presentation/__fixtures__/run2-traces.json'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-000000000002'
const EVIDENCE_DIR = '/srv/sara/evidence/qwen/2026-10-10/u10'

/** 13.333 x 7.5 in — the 16:9 slide the template and the deck are both laid out on. */
const PAGE_W_PT = 960
const PAGE_H_PT = 540

/** The template's own colours: a dark blue header band and an orange footer band on every page. */
const BAND_HEADER = '#14213D'
const BAND_FOOTER = '#E85D04'
const PAGE_BG = '#FFFFFF'

// ---------------------------------------------------------------------------
// 1. the uploaded files
// ---------------------------------------------------------------------------

/**
 * One template page: a dark header band and an orange footer band, and nothing else.
 *
 * Measured, and the reason the pages are this bare: `proposeMasterZones` offers the WHITESPACE it
 * finds as writable zones, so any text printed in the middle of a template page shrinks the zone
 * the deck may later write into — a page with a printed title left only the right half writable and
 * the recorded deck overflowed it. A bare page between the bands comes back as exactly two
 * `protected` bands plus ONE full-width writable region, which is what a real corporate template
 * looks like anyway. `lineBreak: false` and `autoFirstPage: false` keep pdfkit from adding pages of
 * its own: the uploaded template must have exactly the three pages the person sees.
 */
function pdfPage(doc: PDFKit.PDFDocument, label: string): void {
  doc.addPage({ size: [PAGE_W_PT, PAGE_H_PT], margin: 0 })
  doc.rect(0, 0, PAGE_W_PT, PAGE_H_PT).fill(PAGE_BG)
  // The two bands are the template's decoration: the intake must hand them back `protected`, and
  // the renderer must never write into them.
  doc.rect(0, 0, PAGE_W_PT, 64).fill(BAND_HEADER)
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(20)
  doc.text(label, 40, 22, { lineBreak: false })
  doc.rect(0, 500, PAGE_W_PT, 40).fill(BAND_FOOTER)
  doc.fillColor('#FFFFFF').font('Helvetica').fontSize(12)
  doc.text('ACME GmbH - vertraulich', 40, 514, { lineBreak: false })
}

/** The template PDF a person uploads: exactly three pages, banded, one per slide layout. */
async function buildTemplatePdf(): Promise<Buffer> {
  const doc = new PDFDocument({ autoFirstPage: false, margin: 0 })
  const chunks: Buffer[] = []
  doc.on('data', (chunk: Buffer) => chunks.push(chunk))
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))))
  pdfPage(doc, 'ACME Vorlage - Titel')
  pdfPage(doc, 'ACME Vorlage - Inhalt')
  pdfPage(doc, 'ACME Vorlage - Tabelle')
  doc.end()
  return done
}

/**
 * The matching PPTX, written by pptxgenjs — the same library the renderer's PPTX export uses.
 *
 * Measured, and worth knowing: `defineSlideMaster` lands as a slideLayout whose `cSld@name` carries
 * the title, pptxgenjs puts its OWN `DEFAULT` layout first, and none of them carries a `<p:ph>`
 * placeholder. So the intake reads the slide size, the theme and the layout NAMES from this file
 * and takes the zones from the rasterised pages — and the page→layout mapping is shifted by one
 * against the names a person gave them, which is why the editor's role assignment matters.
 */
async function buildTemplatePptx(): Promise<Buffer> {
  const pres = new PptxGenJS()
  pres.defineLayout({ name: 'ACME_16_9', width: 13.333, height: 7.5 })
  pres.layout = 'ACME_16_9'
  const band = [
    { rect: { x: 0, y: 0, w: 13.333, h: 0.89, fill: { color: '14213D' } } },
    { rect: { x: 0, y: 6.94, w: 13.333, h: 0.56, fill: { color: 'E85D04' } } },
  ]
  pres.defineSlideMaster({ title: 'Title Slide', background: { color: 'FFFFFF' }, objects: band })
  pres.defineSlideMaster({ title: 'Content', background: { color: 'FFFFFF' }, objects: band })
  pres.defineSlideMaster({ title: 'Table', background: { color: 'FFFFFF' }, objects: band })
  return (await pres.write({ outputType: 'nodebuffer' })) as Buffer
}

// ---------------------------------------------------------------------------
// fakes: the DAM bytes, and the artifact_template table
// ---------------------------------------------------------------------------

interface StoredAsset {
  bytes: Buffer
  filename: string | null
  mime: string | null
  title: string
}

/** The DAM, in memory: the intake's own two boundaries (scoped read, generated write) are honoured. */
class FakeDam {
  readonly assets = new Map<string, StoredAsset>()

  put(bytes: Buffer, filename: string, mime: string, title = filename): string {
    const id = randomUUID()
    this.assets.set(id, { bytes, filename, mime, title })
    return id
  }

  reader(): MasterIntakeAssetReader {
    return async ({ tenantId, userId, assetId }) => {
      // The scoped read answers "not found" for anything this tenant/user does not own.
      if (tenantId !== TENANT || userId !== USER) return null
      const asset = this.assets.get(assetId)
      return asset === undefined
        ? null
        : { bytes: asset.bytes, filename: asset.filename, mime: asset.mime }
    }
  }

  writer(): MasterIntakeAssetWriter {
    return async (input) => {
      if (input.tenantId !== TENANT || input.userId !== USER) {
        throw new Error('the intake wrote an asset outside its tenant and user')
      }
      return { asset_id: this.put(input.bytes, input.filename, input.mime, input.title) }
    }
  }

  /** The renderer's page loader: the same bytes the intake stored, read as the deck's owner. */
  pageLoader() {
    return async (pageAssetId: string) => {
      const asset = this.assets.get(pageAssetId)
      return asset === undefined
        ? null
        : { bytes: new Uint8Array(asset.bytes), mime: asset.mime ?? 'image/png' }
    }
  }
}

/** The `artifact_template` table: exactly the calls `create` makes, nothing more. */
function fakeTemplateDb() {
  const rows: Array<Record<string, unknown>> = []
  const builder = (kind: 'select' | 'insert' | 'update') => {
    const conditions: Array<(row: Record<string, unknown>) => boolean> = []
    let values: Record<string, unknown> = {}
    const matching = () => rows.filter((row) => conditions.every((test) => test(row)))
    const api: Record<string, unknown> = {
      select: () => api,
      selectAll: () => api,
      distinct: () => api,
      returningAll: () => api,
      values: (next: Record<string, unknown>) => {
        values = next
        return api
      },
      set: (next: Record<string, unknown>) => {
        values = next
        return api
      },
      where: (column: string, operator: string, value: unknown) => {
        conditions.push((row) =>
          operator === 'is not' ? row[column] !== value : row[column] === value
        )
        return api
      },
      execute: async () => {
        if (kind === 'select') return matching().map((row) => ({ ...row }))
        for (const row of matching()) Object.assign(row, values)
        return []
      },
      executeTakeFirstOrThrow: async () => {
        if (kind !== 'insert') throw new Error('not an insert')
        const row = {
          id: `row-${rows.length + 1}`,
          is_active: true,
          created_at: new Date('2026-10-10T09:00:00.000Z'),
          created_by_user_id: null,
          deleted_at: null,
          deleted_by: null,
          purge_at: null,
          description: '',
          ...values,
        }
        rows.push(row)
        return { ...row }
      },
    }
    return api
  }
  const db = {
    rows,
    selectFrom: () => builder('select'),
    updateTable: () => builder('update'),
    insertInto: () => builder('insert'),
    transaction: () => ({ execute: (run: (trx: unknown) => unknown) => run(db) }),
  }
  return db
}

// ---------------------------------------------------------------------------
// the walk
// ---------------------------------------------------------------------------

interface Walk {
  dam: FakeDam
  intake: PresentationMaster
  created: Awaited<ReturnType<ArtifactTemplateService['create']>>
  /** The resolved theme of the stored record — what both exports and the fit measurement read. */
  theme: ReturnType<typeof presentationThemeFromTemplate>
  pdfAssetId: string
  pptxAssetId: string
}

async function walkTheWholePath(): Promise<Walk> {
  const dam = new FakeDam()
  const pdfBytes = await buildTemplatePdf()
  const pptxBytes = await buildTemplatePptx()
  const pdfAssetId = dam.put(pdfBytes, 'acme-vorlage.pdf', 'application/pdf')
  const pptxAssetId = dam.put(
    pptxBytes,
    'acme-vorlage.pptx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  )

  // 2. the REAL intake: real pdfinfo, real pdftoppm, real PPTX parse, real zone proposal.
  const intake = await masterIntake(
    TENANT,
    USER,
    { pdfAssetId, pptxAssetId },
    { readAsset: dam.reader(), writeAsset: dam.writer() }
  )

  // 3. What a person does in the editor, page by page: assign the layout the page serves, split the
  //    one detected writable region into a title zone and a content zone, and confirm.
  //
  //    The split is not a shortcut around a bug — it is the only way a title zone can exist on a
  //    template read from a PDF: `proposeMasterZones` may only answer `body` and `protected`
  //    (`masterZones.ts`, `MasterZoneRole`), while the renderer requires a `title` zone on every
  //    page it draws (`masterSlideZones`). A pptxgenjs-written PPTX carries no `<p:ph>` either, so
  //    the placeholder path that would name a title cannot fire on it. The editor offers exactly
  //    these two edits (role select, zone measures), so this is the human step, not a workaround.
  const assignedRoles: Array<PresentationMasterPage['roles']> = [['title'], ['bullets'], ['table']]
  const confirmed: PresentationMaster = {
    ...intake,
    pages: intake.pages.map((page, index) => {
      const roles = assignedRoles[index] ?? ['bullets']
      const writable = page.zones.filter((zone) => zone.role === 'body')
      expect(writable).toHaveLength(1)
      const region = writable[0]
      // Title strip on top, content below it, both inside the detected region and clear of the bands.
      const titleHeight = 1
      const gap = 0.2
      const titleZone: PresentationMasterZone = {
        ...region,
        id: `${region.id}-title`,
        role: 'title',
        fit_role: 'title',
        h_in: titleHeight,
      }
      const contentZone: PresentationMasterZone = {
        ...region,
        id: `${region.id}-content`,
        // The table page's content zone is a table zone; every other page writes bullets into it.
        role: roles.includes('table') ? 'table' : 'body',
        fit_role: roles.includes('table') ? 'table_cell' : 'body',
        y_in: Number((region.y_in + titleHeight + gap).toFixed(3)),
        h_in: Number((region.h_in - titleHeight - gap).toFixed(3)),
      }
      const zones = page.zones
        .map((zone) => (zone === region ? titleZone : zone))
        .concat(contentZone)
      expect(zones.some((zone) => zone.role === 'title')).toBe(true)
      expect(zones.filter((zone) => zone.role === 'protected')).toHaveLength(2)
      return { ...page, roles, zones, confirmed: true }
    }),
  }
  expect(masterTemplateProblem({ kind: 'master', master: intake })).toBe('MASTER_UNCONFIRMED_PAGES')
  expect(masterTemplateProblem({ kind: 'master', master: confirmed })).toBeNull()
  const titleWithoutBody = {
    ...confirmed,
    pages: confirmed.pages.map((page) =>
      page.roles.includes('title')
        ? { ...page, zones: page.zones.filter((zone) => zone.role !== 'body') }
        : page
    ),
  }
  expect(masterTemplateProblem({ kind: 'master', master: titleWithoutBody })).toBe(
      'MASTER_TITLE_NO_BODY_ZONE'
  )

  // The REAL create: this is the call the stage-2 kind guard used to refuse outright.
  const service = new ArtifactTemplateService(
    fakeTemplateDb() as unknown as Kysely<Database>,
    async () => null,
    () => new Date('2026-10-10T09:00:00.000Z')
  )
  const created = await service.create({
    tenantId: TENANT,
    userId: USER,
    record: {
      kind: 'master',
      name: 'ACME Vorlage',
      description: 'Aus Datei gelesen (U10 proof).',
      colours: {
        background: '#FFFFFF',
        title: '#14213D',
        body: '#2B2D42',
        accent: '#E85D04',
        muted: '#6C757D',
        figureFrameBorder: '#DEE2E6',
      },
      heading_font: 'Arial',
      body_font: 'Arial',
      logo_asset_id: null,
      footer_text: null,
      slide_size: '16:9',
      layout_hints: {
        title: { use: 'allow', hint: '' },
        bullets: { use: 'prefer', hint: '' },
        figure: { use: 'allow', hint: '' },
        split: { use: 'allow', hint: '' },
        table: { use: 'allow', hint: '' },
        metrics: { use: 'avoid', hint: '' },
      },
      outline_instruction:
        'Gliedere die Besprechung in höchstens acht Folien: Titel, Ziele, Entscheidungen, Risiken, Zahlen, nächste Schritte.',
      master: confirmed,
    },
  })
  const record = created as unknown as Parameters<typeof presentationThemeFromTemplate>[0]
  const theme = presentationThemeFromTemplate(record, created, null)
  return { dam, intake, created, theme, pdfAssetId, pptxAssetId }
}

/**
 * The real outline step over the real transcript: the recorded model answers replayed by purpose,
 * and the same fit port the job builds (`audioPresentationRuntime.ts`), so the deck is measured
 * against THIS template's zones and corrected until it fits them — not waved through with `fit: null`,
 * which is what makes the renderer's own bounds check refuse it later.
 */
async function buildSpecFromTranscript(walk: Walk) {
  const created = walk.created
  const fixture = (runTraces as Record<string, Record<string, string>>).minutes
  const answers: Partial<Record<OutlineRequestPurpose, string>> = {
    facts: fixture.facts_answer,
    outline: fixture.outline_answer,
    repair: fixture.repair_answer,
    fit_repair: fixture.repair_answer,
    summary: fixture.outline_answer,
  }
  const asked: OutlineRequestPurpose[] = []
  const model: OutlineModelPort = {
    describe: async () => ({
      provider: 'recorded',
      model: 'run2-traces',
      context_window: null,
      profile_source: 'fixture',
    }),
    complete: async (input) => {
      asked.push(input.purpose)
      const text = answers[input.purpose]
      if (text === undefined)
        throw new Error(`the fixture carries no answer for '${input.purpose}'`)
      const answer: OutlineModelAnswer = { text, stop_reason: 'final' }
      return answer
    },
  }
  const fitRecord = created as unknown as Parameters<typeof resolveTemplateFit>[0]
  const fit = resolveTemplateFit(fitRecord)
  const fitMode: 'fixed' | 'fit' = fit.mode
  const fitPort: OutlineFitPort = {
    capacity: async () =>
      capacityInstruction(
        await measureCapacity((specs) => measurePresentationFit(specs, walk.theme, fit)),
        fitMode
      ),
    measure: async (spec) => (await measurePresentationFit([spec], walk.theme, fit))[0] ?? [],
  }
  const record = created as unknown as {
    outline_instruction: string
    layout_hints: Record<string, { use: string; hint: string }>
  }
  const result = await buildPresentationOutline({
    transcript: {
      text: fixture.transcript,
      status: 'complete',
      language: 'en',
      duration_seconds: null,
      missing_ranges: [],
    },
    recording_name: 'Steering Meeting Projekt Aurora',
    template: {
      key: created.key,
      version: created.version,
      name: created.name,
      outline_instruction: record.outline_instruction,
      layout_hints: record.layout_hints,
    },
    instruction: '',
    title: null,
    language: null,
    focus: null,
    model,
    estimateTokens: (text) => Math.ceil(text.length / 4),
    fit: fitPort,
  })
  return { result, asked }
}

describe('U10 proof: an uploaded template renders a deck', () => {
  let walk: Walk
  let deckPdf: Buffer
  let deckPptx: Buffer
  let pagePngs: Buffer[]

  beforeAll(async () => {
    walk = await walkTheWholePath()
    const { result } = await buildSpecFromTranscript(walk)
    const master = (walk.created as unknown as { master: PresentationMaster }).master
    const adapters = createPresentationAdapters({
      loadFigure: async () => null,
      resolveTheme: async () => walk.theme,
      // The renderer reads the page backgrounds through this loader: the same PNG bytes the intake
      // wrote into the DAM, never a second copy and never a silent fallback to a data theme.
      loadTemplatePage: walk.dam.pageLoader(),
    })
    const input = {
      tenantId: TENANT,
      artifactType: 'presentation',
      sourceJson: result.spec,
      format: 'pdf',
      role: 'primary',
      revisionRef: '11111111-2222-4333-8444-555555555555',
      owner_user_id: USER,
      master,
    } as unknown as RenderInput
    const pdfAdapter = adapters.find((a) => a.key === PRESENTATION_PDF_RENDERER_KEY)!
    const pptxAdapter = adapters.find((a) => a.key === PRESENTATION_PPTX_RENDERER_KEY)!
    deckPdf = (await pdfAdapter.render(input)).buffer
    deckPptx = (await pptxAdapter.render({ ...input, format: 'pptx' } as unknown as RenderInput))
      .buffer

    // 7. the worker's own preview path: the finished PDF becomes one PNG per page.
    const raster = await rasteriseDeckPages(deckPdf)
    expect(raster.failure).toBeNull()
    pagePngs = raster.pages

    await mkdir(EVIDENCE_DIR, { recursive: true })
    await writeFile(join(EVIDENCE_DIR, 'template-upload.pdf'), await buildTemplatePdf())
    await writeFile(join(EVIDENCE_DIR, 'template-upload.pptx'), await buildTemplatePptx())
    await writeFile(join(EVIDENCE_DIR, 'deck.pdf'), deckPdf)
    await writeFile(join(EVIDENCE_DIR, 'deck.pptx'), deckPptx)
    for (const [index, png] of pagePngs.entries()) {
      await writeFile(join(EVIDENCE_DIR, `deck-page-${index + 1}.png`), png)
    }
    for (const page of walk.intake.pages) {
      const asset = walk.dam.assets.get(page.page_asset_id)
      if (asset) {
        await writeFile(join(EVIDENCE_DIR, `intake-page-${page.page_index + 1}.png`), asset.bytes)
      }
    }
  }, 480_000)

  it('reads the uploaded PDF into three pages, banded, with zones and layout roles', () => {
    const { intake } = walk
    expect(intake.pages).toHaveLength(3)
    expect(intake.pages.length).toBeLessThanOrEqual(MASTER_PDF_MAX_PAGES)
    expect(intake.slide_size).toEqual({ w_in: 13.333, h_in: 7.5 })
    expect(intake.raster_dpi).toBe(MASTER_RASTER_DPI)
    // Measured, not assumed: pptxgenjs writes its own `DEFAULT` slideLayout FIRST, and the intake
    // maps page i → layout i. So the names the person gave ('Title Slide', 'Content', 'Table')
    // arrive shifted by one and the last one is never reached — the editor's role assignment is
    // what makes each page serve the layout it was drawn for.
    expect(intake.pages.map((page) => page.roles)).toEqual([['bullets'], ['title'], ['bullets']])
    // Intake never confirms: a person does that in the editor.
    expect(intake.pages.every((page) => page.confirmed === false)).toBe(true)
    // The template's two bands come back `protected` on every page, so no deck can write into them.
    for (const page of intake.pages) {
      const protectedZones = page.zones.filter((zone) => zone.role === 'protected')
      expect(protectedZones).toHaveLength(2)
      expect(protectedZones.map((zone) => zone.y_in < 1)).toEqual([true, false])
      expect(protectedZones.every((zone) => zone.fit_role === null)).toBe(true)
    }
    // Every page has at least one writable zone, inside the page.
    for (const page of intake.pages) {
      expect(page.zones.some((zone) => zone.role === 'body')).toBe(true)
      for (const zone of page.zones) {
        expect(zone.x_in).toBeGreaterThanOrEqual(0)
        expect(zone.y_in).toBeGreaterThanOrEqual(0)
        expect(zone.x_in + zone.w_in).toBeLessThanOrEqual(intake.slide_size.w_in + 0.001)
        expect(zone.y_in + zone.h_in).toBeLessThanOrEqual(intake.slide_size.h_in + 0.001)
      }
    }
    // Each page raster is a real PNG in the DAM, at the intake's resolution.
    for (const page of intake.pages) {
      const asset = walk.dam.assets.get(page.page_asset_id)
      expect(asset?.mime).toBe('image/png')
      expect(asset?.bytes.subarray(1, 4).toString('latin1')).toBe('PNG')
    }
  })

  it('stores the master record — the call the stage-2 kind guard refused — and guards the default', async () => {
    expect(walk.created).toMatchObject({ version: 1, origin: 'tenant', is_active: true })
    expect(walk.created.kind).toBe('master')
    const master = (walk.created as unknown as { master: PresentationMaster }).master
    expect(master.pages).toHaveLength(3)

    // The rule the default-template guard and the render path both read, on the REAL stored record:
    // confirmed zones plus a page serving bullets ⇒ usable, so it may become the process default.
    // (`AudioPresentationSettingsService.masterDefault.test.ts` proves the settings service refuses
    // the save on this very function; here the record itself is the real one.)
    expect(masterTemplateProblem(walk.created)).toBeNull()

    // The same record as intake produced it — before anybody confirmed the zones — is refused.
    expect(
      masterTemplateProblem({
        kind: 'master',
        master: { ...master, pages: master.pages.map((page) => ({ ...page, confirmed: false })) },
      })
    ).toBe('MASTER_UNCONFIRMED_PAGES')
    // And so is one whose pages nobody assigned to the bullets layout.
    expect(
      masterTemplateProblem({
        kind: 'master',
        master: {
          ...master,
          pages: master.pages.map((page) => ({ ...page, roles: ['title'] as never })),
        },
      })
    ).toBe('MASTER_NO_BULLETS_PAGE')
  })

  it('builds the deck from the real transcript with the real recorded model answers', async () => {
    const { result, asked } = await buildSpecFromTranscript(walk)
    expect(result.spec.slides.length).toBeGreaterThan(0)
    // The model was never invented: the recorded answers of the fixture were replayed.
    expect(asked.length).toBeGreaterThan(0)
    expect(result.spec.slides.every((slide) => typeof slide.layout === 'string')).toBe(true)
  })

  it('renders the deck on the master pages, in both exports, and rasterises the pages', () => {
    expect(deckPdf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(deckPdf.byteLength).toBeGreaterThan(20_000)
    const entries = readPptxEntries(deckPptx)
    const slides = Object.keys(entries).filter((name) =>
      /^ppt\/slides\/slide[0-9]+\.xml$/.test(name)
    )
    expect(slides.length).toBe(pagePngs.length)
    expect(pagePngs.length).toBeGreaterThan(0)
    for (const png of pagePngs) {
      expect(png.subarray(1, 4).toString('latin1')).toBe('PNG')
      expect(png.byteLength).toBeGreaterThan(10_000)
    }
  })
})
