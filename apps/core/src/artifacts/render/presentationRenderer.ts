import { convertNativePresentationPdf, NATIVE_PRESENTATION_GOTENBERG_DEFAULT_URL, NativePresentationPdfError } from './nativePresentationPdf'
/**
 * PPW-502 presentation renderers — slice S7 (artifacts/render).
 *
 * Two RendererAdapter implementations against the seam in ../ports (never against sibling
 * slice internals):
 *
 *  - key 'presentation-pdf': PresentationSpec → reviewed HTML template → bounded Chromium
 *    (same launch precedent as executePlan.ts:799-802 — headless, --no-sandbox,
 *    --disable-dev-shm-usage). One 16:9 section per slide, DOM order == array order, each
 *    section forced onto exactly one 960×540 pt page → page i of the PDF is spec.slides[i]
 *    (journey J5 "Folienfolge-Identitaet"). Figures arrive through the injected FigureLoader
 *    port (S6-identical signature, ports.ts:97-100); an unloadable figure is a visible
 *    placeholder plus evidence.missing_figure_refs, NEVER a silent drop (ports.ts:92-96).
 *
 *  - key 'presentation-pptx': pptxgenjs (E3 decision, ppw-501-601 §A/§B) writing real OOXML
 *    parts — native editable text frames for title/body/bullets, a native 2-column table for
 *    the 'split' layout and literal header/data tables for 'table', figure images carrying the alt-text marker 'artifact:<revision_ref>'
 *    (the "Bild-Kennzeichnung" J5 checks live).
 *
 * Validators (fail closed, both exports):
 *  - PDF: '%PDF-' header + slide-count ↔ page-count equality via the '/Type /Page' object
 *    regex cross-checked against the pages-tree '/Count'. Main decided pdf-lib is NOT added;
 *    when a compressed container hides both signals the check degrades to the documented
 *    evidence value 'precheck_only' and the sharp count comes from live acceptance J5.
 *  - PPTX: OOXML reverse parse (self-contained ZIP central-directory read via node:zlib —
 *    no zip dependency; archiver is write-only) + fast-xml-parser. Slide COUNT and the
 *    ordered TITLE SEQUENCE are re-read from ppt/presentation.xml (sldIdLst order resolved
 *    through the presentation rels) and compared element-by-element against the spec. This
 *    round trip is the L05(a)/J5 proof artifact; a shuffled or truncated deck fails it.
 *
 * Index-consistency rule: NOTHING in this file may sort, reorder or filter spec.slides —
 * every loop keeps the array index as the slide identity (spec header + S7 contract).
 */

import { inflateRawSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { XMLParser } from 'fast-xml-parser'
import { chromium, type Page } from 'playwright'
import { writeNativePptx } from './nativePptxWriter'
import { validateNativePptxDeck, type NativePresentationDeck } from '../templates/nativePptxCatalogue'
import type {
  ArtifactCtx,
  FigureLoader,
  RenderInput,
  RenderedBytes,
  RendererAdapter,
} from '../ports'
import { ArtifactError, type ArtifactType, type OutputFormat } from '../types'
// TYPE-only edge: the master record shape is owned by artifacts/templates (never redefined here),
// and `import type` is erased, so render/ gains no runtime dependency on templates/.
import type {
  PresentationMaster,
  PresentationMasterPage,
  PresentationMasterZone,
  PresentationNativeTemplate,
} from '../templates/presentationTemplate'
import {
  PRESENTATION_FIT_ROLES,
  PRESENTATION_SPEC_SCHEMA,
  PRESENTATION_TABLE_CELL_PT,
  PRESENTATION_THEME,
  parsePresentationSpec,
  presentationFigureMarker,
  presentationSlideBoxInches,
  presentationSplitPanes,
  type PresentationFitRole,
  type PresentationSlide,
  type PresentationSpec,
  type PresentationTheme,
  type ResolvedTemplateFit,
  type ResolvedTemplateFitRole,
} from './presentationSpec'

/** OOXML markers of the template logo picture and footer text frame on every slide. */
export const PRESENTATION_TEMPLATE_LOGO_ALT_TEXT = 'template-logo'
export const PRESENTATION_TEMPLATE_FOOTER_OBJECT_NAME = 'template-footer'

export const PRESENTATION_PDF_RENDERER_KEY = 'presentation-pdf'
export const PRESENTATION_PPTX_RENDERER_KEY = 'presentation-pptx'

const PDF_MIME = 'application/pdf'
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

/** Bounded-runtime limits (spec/05): wall time per export and hard output ceiling. */
export const PRESENTATION_RENDER_TIMEOUT_MS = 30_000
export const PRESENTATION_MAX_OUTPUT_BYTES = 24 * 1024 * 1024

/** CSS/print viewport at 96 px per 72 pt; the printed page box itself is the theme geometry (960×540 pt ⇒ 1280×720). */
function viewportPx(theme: PresentationTheme): { width: number; height: number } {
  return {
    width: Math.round((theme.geometry.widthPt * 96) / theme.geometry.pointsPerInch),
    height: Math.round((theme.geometry.heightPt * 96) / theme.geometry.pointsPerInch),
  }
}

/**
 * Fail-closed renderer-side codes the durable worker (S4) persists into evidence_json.
 *
 * `MASTER_PAGE_UNAVAILABLE` is the loud failure of an uploaded-master deck whose page raster could
 * not be read: a master deck is never drawn without its background and never silently falls back
 * to a data theme, so the missing page asset is named in the message and in `details`.
 */
export type PresentationRenderErrorCode =
  | 'VALIDATION_FAILED'
  | 'RENDER_FAILED'
  | 'MASTER_PAGE_UNAVAILABLE'

export class PresentationRenderError extends Error {
  readonly code: PresentationRenderErrorCode
  readonly details?: Record<string, unknown>

  constructor(
    code: PresentationRenderErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'PresentationRenderError'
    this.code = code
    this.details = details
  }
}

/**
 * Injection surface (S4 wiring): `loadFigure` is the owner-scoped reader for referenced
 * figure outputs (S1.resolve + AssetService read path behind the ports.ts FigureLoader
 * signature — identical to S6's document renderer). `contextFor` lets the worker hand the
 * trusted principal ctx to the figure loader; the default derives a tenant-only ctx from
 * RenderInput because the seam deliberately carries no ctx field.
 */
/**
 * Reads one master template page raster (the DAM asset of a page of an uploaded template PDF).
 * TWO arguments like `FigureLoader`: the render context is only known PER CALL — the shared
 * adapters of `render/index.ts` are constructed once at module load — so the loader receives the
 * same `ArtifactCtx` value this renderer already hands to `loadFigure`.
 */
export type TemplatePageLoader = (
  pageAssetId: string,
  ctx: ArtifactCtx,
  assetVersionId?: string
) => Promise<{ bytes: Uint8Array; mime: string } | null>

/**
 * Injection surface (S4 wiring): `loadFigure` is the owner-scoped reader for referenced
 * figure outputs (S1.resolve + AssetService read path behind the ports.ts FigureLoader
 * signature — identical to S6's document renderer). `contextFor` lets the worker hand the
 * trusted principal ctx to the figure loader; the default derives a tenant-only ctx from
 * RenderInput because the seam deliberately carries no ctx field.
 */
export interface PresentationRendererDeps {
  loadFigure: FigureLoader | null
  contextFor?: (input: RenderInput) => ArtifactCtx
  /**
   * Resolves the template values of one deck (artifacts/templates). Both exports call it with the
   * same request, so PDF and PPTX read one theme. Not wired = the built-in `business` theme.
   */
  resolveTheme?: PresentationThemeResolver
  /**
   * Reads the page backgrounds of a `kind: 'master'` template (option 2: page raster as background,
   * text in the template's zones). Only consulted when the render input carries a `master` block;
   * missing here, or returning null, fails the render loudly with `MASTER_PAGE_UNAVAILABLE` naming
   * the page asset — never a silent data-theme fallback.
   */
  loadTemplatePage?: TemplatePageLoader
  gotenbergUrl?: (tenantId: string) => Promise<string>
}

/**
 * `templatePin` is the revision's stored `template_pin` (`<key>@<version>`); it wins over the
 * spec fields so a deck re-renders with the version it was created with after the template was
 * edited. `template`/`templateVersion` are the spec's own optional fields.
 */
export interface PresentationThemeRequest {
  tenantId: string
  templatePin: string | null
  template: string | null
  templateVersion: number | null
}
export type PresentationThemeResolver = (
  request: PresentationThemeRequest
) => Promise<PresentationTheme>

/** `template` is always present; the two notices only when the resolver raised them. */
function templateEvidence(theme: PresentationTheme): Record<string, unknown> {
  return {
    template: `${theme.template}@${theme.templateVersion}`,
    ...(theme.notices.fallbackFrom !== null
      ? { template_fallback_from: theme.notices.fallbackFrom }
      : {}),
    ...(theme.notices.logoMissing ? { template_logo_missing: true } : {}),
  }
}

async function resolveDeckTheme(
  input: RenderInput,
  spec: PresentationSpec,
  deps: PresentationRendererDeps
): Promise<PresentationTheme> {
  if (deps.resolveTheme === undefined) return PRESENTATION_THEME
  return deps.resolveTheme({
    tenantId: input.tenantId,
    templatePin: input.templatePin ?? null,
    template: spec.template ?? null,
    templateVersion: spec.template_version ?? null,
  })
}

function defaultContextFor(input: RenderInput): ArtifactCtx {
  return { tenant_id: input.tenantId, owner_user_id: null }
}

const sharedDeps: PresentationRendererDeps = {
  loadFigure: null,
  contextFor: defaultContextFor,
}

/** Late wiring for the shared instances below; the factory route stays the preferred path. */
export function setPresentationFigureLoader(loader: FigureLoader | null): void {
  sharedDeps.loadFigure = loader
}

// ---------------------------------------------------------------------------
// figure resolution (shared by both exports)
// ---------------------------------------------------------------------------

interface ResolvedFigure {
  marker: string
  mime: string
  base64: string
}

interface FigureResolution {
  /** slide array index → loaded bytes; index is the identity, never re-keyed. */
  byIndex: Map<number, ResolvedFigure>
  /** 'artifact:<revision_ref>' markers of figures that could not be loaded (partial success). */
  missingMarkers: string[]
}

async function resolvePresentationFigures(
  spec: PresentationSpec,
  loadFigure: FigureLoader | null,
  ctx: ArtifactCtx
): Promise<FigureResolution> {
  const byIndex = new Map<number, ResolvedFigure>()
  const missingMarkers: string[] = []
  for (let index = 0; index < spec.slides.length; index++) {
    const figure = spec.slides[index].figure
    if (figure === undefined) continue
    const marker = presentationFigureMarker(figure)
    if (loadFigure === null) {
      missingMarkers.push(marker)
      continue
    }
    const loaded = await loadFigure(
      {
        artifact_ref: figure.artifact_ref,
        revision_ref: figure.revision_ref,
        format: figure.format,
      },
      ctx
    )
    if (loaded === null) {
      missingMarkers.push(marker)
      continue
    }
    byIndex.set(index, { marker, mime: loaded.mime, base64: loaded.bytes.toString('base64') })
  }
  return { byIndex, missingMarkers }
}

// ---------------------------------------------------------------------------
// uploaded master templates (kind 'master') — option 2: page raster + zone text
// ---------------------------------------------------------------------------

/**
 * `RenderInput` plus the pinned template record's `master` block. `ports.ts` (Main-owned) is not
 * part of this slice, so the field is declared here as an extension the worker passes through;
 * every master behaviour keys off it, and a deck without it renders EXACTLY as before.
 */
export interface PresentationMasterRenderInput extends RenderInput {
  /** Absent or null ⇒ a data template (`kind: 'data'`): today's code paths, byte for byte. */
  master?: PresentationMaster | null
}

/** The master block of a render request; `null` for every data-template deck. */
export function presentationMasterOf(input: RenderInput): PresentationMaster | null {
  const master = (input as PresentationMasterRenderInput).master
  return master === undefined || master === null ? null : master
}

/** One master page with its loaded raster: background bytes plus the zones text may occupy. */
export interface PresentationMasterPageRender {
  pageIndex: number
  pageAssetId: string
  mime: string
  base64: string
  zones: PresentationMasterZone[]
}

/**
 * Everything both exports need to draw one master deck. `slidePages[i]` belongs to `spec.slides[i]`
 * — the array index stays the slide identity, like everywhere else in this file.
 */
export interface PresentationMasterDeck {
  master: PresentationMaster
  slidePages: PresentationMasterPageRender[]
  /** Distinct page assets in first-use order; copied into the render evidence. */
  pageAssetIds: string[]
  /** Sanitised `master.theme` families; null ⇒ the record's fonts (the theme's) apply. */
  headingFont: string | null
  bodyFont: string | null
}

/** Inches → points at 72 pt per inch, rounded so no float noise reaches HTML, OOXML or a test. */
export function masterInchesToPt(inches: number): number {
  return Number((inches * 72).toFixed(4))
}

/** One zone's rectangle in pt — the single geometry HTML, PPTX and the validator all read. */
export function masterZoneRectPt(zone: PresentationMasterZone): {
  x: number
  y: number
  w: number
  h: number
} {
  return {
    x: masterInchesToPt(zone.x_in),
    y: masterInchesToPt(zone.y_in),
    w: masterInchesToPt(zone.w_in),
    h: masterInchesToPt(zone.h_in),
  }
}

/**
 * `master.theme` fonts come from a parsed .pptx and are NOT schema-validated the way a record's
 * `heading_font` is, so they are reduced to one quoted family name before reaching a stylesheet or
 * an OOXML run: no quote, no backslash, no control character, at most 60 characters.
 */
function masterFontFamily(name: string | null): string | null {
  if (name === null) return null
  const safe = name.replace(/["\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60)
  return safe === '' ? null : `"${safe}"`
}

/**
 * Slide layout → master page: the first page whose `roles` include the layout, else the first page
 * serving `bullets` (which `masterTemplateProblem` guarantees exists), else the record is invalid.
 * Continuation slides ("… (Fortsetzung)") keep their origin slide's layout — the outline's split
 * copies it — so they reuse the SAME page by construction, never a second page of their own.
 */
export function masterPageForLayout(
  master: PresentationMaster,
  layout: PresentationSlide['layout']
): PresentationMasterPage {
  const page =
    master.pages.find((candidate) => candidate.roles.includes(layout)) ??
    master.pages.find((candidate) => candidate.roles.includes('bullets'))
  if (page === undefined) {
    throw new PresentationRenderError(
      'VALIDATION_FAILED',
      `master template has no page for layout '${layout}' and no page serving the bullets layout`,
      {
        layout,
        page_roles: master.pages.map((candidate) => candidate.roles),
      }
    )
  }
  return page
}

async function loadMasterPage(
  page: PresentationMasterPage,
  loader: TemplatePageLoader | null,
  ctx: ArtifactCtx
): Promise<PresentationMasterPageRender> {
  const unavailable = (reason: string): never => {
    throw new PresentationRenderError(
      'MASTER_PAGE_UNAVAILABLE',
      `master template page asset ${page.page_asset_id} (page ${page.page_index}) is not available: ${reason}`,
      { page_asset_id: page.page_asset_id, page_index: page.page_index, reason }
    )
  }
  if (loader === null) unavailable('no template page loader is wired into this renderer')
  const loaded = await loader!(page.page_asset_id, ctx)
  if (loaded === null) unavailable('the page raster could not be read')
  if (!loaded.mime.startsWith('image/')) unavailable(`the page raster is ${loaded.mime}, not an image`)
  const bytes = Buffer.isBuffer(loaded.bytes) ? loaded.bytes : Buffer.from(loaded.bytes)
  if (bytes.length === 0) unavailable('the page raster is empty')
  return {
    pageIndex: page.page_index,
    pageAssetId: page.page_asset_id,
    mime: loaded.mime,
    base64: bytes.toString('base64'),
    zones: page.zones,
  }
}

/**
 * Resolves the master backgrounds of one deck: one page raster per slide, loaded once per distinct
 * page asset. A master deck without its background is never rendered — a missing loader, an
 * unreadable asset or an unconfirmed page all fail loudly and name the page.
 */
export async function resolvePresentationMaster(
  input: RenderInput,
  spec: PresentationSpec,
  deps: PresentationRendererDeps
): Promise<PresentationMasterDeck | null> {
  const master = presentationMasterOf(input)
  if (master === null) return null
  const ctx = (deps.contextFor ?? defaultContextFor)(input)
  const loader = deps.loadTemplatePage ?? null
  const pages = new Map<string, PresentationMasterPageRender>()
  const pageAssetIds: string[] = []
  const slidePages: PresentationMasterPageRender[] = []
  for (const slide of spec.slides) {
    const page = masterPageForLayout(master, slide.layout)
    if (!page.confirmed) {
      throw new PresentationRenderError(
        'VALIDATION_FAILED',
        `master template page ${page.page_index} is not confirmed; its zones were never approved for rendering`,
        { page_index: page.page_index, page_asset_id: page.page_asset_id }
      )
    }
    let rendered = pages.get(page.page_asset_id)
    if (rendered === undefined) {
      rendered = await loadMasterPage(page, loader, ctx)
      pages.set(page.page_asset_id, rendered)
      pageAssetIds.push(page.page_asset_id)
    }
    slidePages.push(rendered)
  }
  return {
    master,
    slidePages,
    pageAssetIds,
    headingFont: masterFontFamily(master.theme?.heading_font ?? null),
    bodyFont: masterFontFamily(master.theme?.body_font ?? null),
  }
}

/** Master-only render evidence: which template page rasters this deck was drawn on. */
function masterEvidence(master: PresentationMasterDeck): Record<string, unknown> {
  return {
    template_kind: 'master',
    master_render: 'page-raster-background+zones',
    master_pdf_asset_id: master.master.pdf_asset_id,
    master_page_asset_ids: master.pageAssetIds,
    master_slide_count: master.slidePages.length,
  }
}

/** The zones of one page a slide writes into; `protected` zones are never selected, never drawn. */
export interface MasterSlideZones {
  page: PresentationMasterPageRender
  title: PresentationMasterZone
  /** Where the slide's non-title content goes and which markup it carries. */
  content: { zone: PresentationMasterZone; kind: 'body' | 'table' | 'metrics' } | null
}

function masterZoneMissing(page: PresentationMasterPageRender, role: string, layout: string): never {
  throw new PresentationRenderError(
    'VALIDATION_FAILED',
    `master template page ${page.pageIndex} has no '${role}' zone for a '${layout}' slide`,
    {
      page_index: page.pageIndex,
      page_asset_id: page.pageAssetId,
      layout,
      required_zone_role: role,
      page_zone_roles: page.zones.map((zone) => zone.role),
    }
  )
}

function firstZone(
  page: PresentationMasterPageRender,
  role: PresentationMasterZone['role']
): PresentationMasterZone | null {
  return page.zones.find((zone) => zone.role === role) ?? null
}

/**
 * The zone assignment of one slide. Fails loudly instead of dropping text: a slide whose content
 * has no zone on its page would otherwise lose that content silently (product rule 1).
 */
export function masterSlideZones(
  slide: PresentationSlide,
  page: PresentationMasterPageRender
): MasterSlideZones {
  const title = firstZone(page, 'title')
  if (title === null) masterZoneMissing(page, 'title', slide.layout)
  let content: MasterSlideZones['content'] = null
  if (slide.layout === 'metrics') {
    const zone = firstZone(page, 'metrics')
    if (zone === null) masterZoneMissing(page, 'metrics', slide.layout)
    content = { zone, kind: 'metrics' }
  } else if (slide.layout === 'table' || slide.layout === 'split') {
    const zone = firstZone(page, 'table') ?? firstZone(page, 'body')
    if (zone === null) masterZoneMissing(page, 'table', slide.layout)
    content = { zone, kind: 'table' }
  } else if (slide.layout === 'title') {
    // A cover without a subtitle writes nothing below its title zone.
    if (slide.body !== undefined) {
      const zone = firstZone(page, 'body')
      if (zone === null) masterZoneMissing(page, 'body', slide.layout)
      content = { zone, kind: 'body' }
    }
  } else {
    const zone = firstZone(page, 'body')
    if (zone === null) masterZoneMissing(page, 'body', slide.layout)
    content = { zone, kind: 'body' }
  }
  return { page, title: title!, content }
}

/** Row geometry of a table/split zone: the zone rectangle, its rows evenly filling it. */
export function masterTableGeometry(zone: PresentationMasterZone, rowCount: number) {
  const rect = masterZoneRectPt(zone)
  return {
    ...rect,
    rowHeightPt: rect.h / Math.max(1, rowCount),
    cellPaddingPt: 6,
    borderPt: 0.75,
  }
}

/**
 * The metric cards of a master zone in SLIDE-absolute pt: the print HTML positions them inside the
 * zone wrapper (zone-relative), the OOXML text boxes are absolute, and the validator re-reads the
 * absolute ones. Both come from this one grid.
 */
export function masterMetricCardsPt(zone: PresentationMasterZone) {
  const rect = masterZoneRectPt(zone)
  return metricCardsIn({ x: 0, y: 0, w: rect.w, h: rect.h }).map((card) => ({
    label: { ...card.label, x: rect.x + card.label.x, y: rect.y + card.label.y },
    value: { ...card.value, x: rect.x + card.value.x, y: rect.y + card.value.y },
  }))
}

/**
 * Master-only print rules. They are emitted ONLY for a master deck (`buildDeckHtml`), so a data
 * deck's stylesheet stays byte-identical. Every selector carries `.slide.slide--master` to reach
 * the specificity of the data-theme layout rules it overrides, and source order (appended after
 * `deckCss`) settles the ties: inside a zone the text starts at the zone's own origin.
 */
const MASTER_ZONE_CSS = [
  '.slide.slide--master { position: relative; display: block; padding: 0; background-repeat: no-repeat; background-size: 100% 100%; background-position: left top; }',
  '.slide.slide--master .slide-master-zone { position: absolute; box-sizing: border-box; overflow: hidden; }',
  '.slide.slide--master .slide-title, .slide.slide--master .slide-subtitle, .slide.slide--master .slide-body, .slide.slide--master .slide-caption, .slide.slide--master .slide-bullets, .slide.slide--master .slide-content, .slide.slide--master .slide-table-box { position: static; left: auto; top: auto; width: auto; height: auto; }',
  '.slide.slide--master .slide-title { margin: 0; white-space: pre-wrap; }',
  '.slide.slide--master .slide-subtitle, .slide.slide--master .slide-body, .slide.slide--master .slide-caption { margin: 0 0 8pt; white-space: pre-wrap; }',
  '.slide.slide--master .slide-bullets { margin: 0; padding-left: 20pt; }',
  '.slide.slide--master .slide-table-box { width: 100%; height: 100%; }',
  '.slide.slide--master .slide-metrics { position: relative; margin: 0; width: 100%; height: 100%; }',
  '.slide.slide--master .slide-figure, .slide.slide--master .slide-figure-missing { position: static; width: 100%; height: 100%; margin: 0; display: flex; align-items: center; justify-content: center; }',
  '.slide.slide--master .slide-figure--with-caption, .slide.slide--master .slide-figure-missing--with-caption { height: calc(100% - 34pt); }',
  '.slide.slide--master .slide-caption { height: 34pt; margin: 0; }',
  '.slide.slide--master .slide-figure img { width: auto; height: auto; max-width: 100%; max-height: 100%; object-fit: contain; }',
].join('\n')

/** The master-only stylesheet of one deck: the static zone rules plus its theme fonts. */
function masterCss(master: PresentationMasterDeck): string {
  return [
    MASTER_ZONE_CSS,
    ...(master.bodyFont !== null ? [`.slide.slide--master { font-family: ${master.bodyFont}; }`] : []),
    ...(master.headingFont !== null
      ? [`.slide.slide--master .slide-title { font-family: ${master.headingFont}; }`]
      : []),
  ].join('\n')
}

function masterZoneStyle(zone: PresentationMasterZone): string {
  const rect = masterZoneRectPt(zone)
  return `left:${rect.x}pt;top:${rect.y}pt;width:${rect.w}pt;height:${rect.h}pt`
}

// ---------------------------------------------------------------------------
// HTML deck projection (PDF path) — reviewed template, no eval, no network fetches
// ---------------------------------------------------------------------------

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Shared numeric boxes for the additive table only; legacy layout geometry stays intact. */
function tableBoxes(theme: PresentationTheme, dataRows: number) {
  const { widthPt, heightPt, paddingPt } = theme.geometry
  const contentTopPt = 1.7 * theme.geometry.pointsPerInch
  const contentHeightPt = heightPt - contentTopPt - paddingPt
  return {
    title: { x: paddingPt, y: paddingPt, w: widthPt - 2 * paddingPt, h: 72 },
    content: { x: paddingPt, y: contentTopPt, w: widthPt - 2 * paddingPt, h: contentHeightPt },
    rowHeightPt: Math.min(72, contentHeightPt / (dataRows + 1)),
    cellPaddingPt: 6,
    borderPt: 0.75,
    fontPt: PRESENTATION_TABLE_CELL_PT,
  }
}

// ---------------------------------------------------------------------------
// fit-to-zone: opt-in dynamic text sizing (template record `fit`, mode 'fit')
// ---------------------------------------------------------------------------

/** The size one text zone of one slide was resolved to; both exports write exactly these. */
export interface PresentationZoneFit {
  fontPt: number
  lineSpacing: number
  valign: 'top' | 'middle'
}
export type PresentationSlideFit = Partial<Record<PresentationFitRole, PresentationZoneFit>>
/** Index === spec.slides index, like everything else in this file. */
export type PresentationFitPlan = Array<PresentationSlideFit | null>

/** The zones a slide layout has; the caption keeps its fixed size (it is not one of the roles). */
const FIT_ZONE_SELECTORS: Record<
  PresentationFitRole,
  { set: string[]; measure: string[]; container: string | null }
> = {
  title: { set: ['.slide-title'], measure: ['.slide-title'], container: null },
  body: {
    set: ['.slide-content .slide-body', '.slide-content .slide-bullets', '.slide-body', '.slide-subtitle', '.slide-bullets'],
    measure: ['.slide-content .slide-body', '.slide-content .slide-bullets', '.slide-body', '.slide-subtitle', '.slide-bullets'],
    container: '.slide-content',
  },
  table_cell: { set: ['.slide-table'], measure: ['.slide-table-cell', '.slide-table-box'], container: null },
  metric_value: { set: ['.slide-metric-value'], measure: ['.slide-metric-value'], container: null },
  metric_label: { set: ['.slide-metric-label'], measure: ['.slide-metric-label'], container: null },
}

/** Descending 0.5 pt ladder from max to min; binary search walks it, so a zone costs ~7 measures. */
function fitFontLadder(role: ResolvedTemplateFitRole): number[] {
  const ladder: number[] = []
  for (let pt = role.max_font_pt; pt >= role.min_font_pt - 1e-9; pt -= 0.5) {
    ladder.push(Number(pt.toFixed(1)))
  }
  if (ladder.length === 0) ladder.push(role.min_font_pt)
  return ladder
}

/**
 * Resolves every zone of every slide with ONE `page.evaluate` on the already-loaded deck: the
 * browser walks the size ladder per zone in place and reports the chosen pt and line spacing.
 * No second browser, no per-zone launch — the deck is measured in one pass like today.
 *
 * A zone that does not fit even at `min_font_pt` is reported AT `min_font_pt` and still
 * overflows, so `measureSettledDeckFit` keeps flagging that slide and the outline's existing
 * continuation path (`audioPresentationFit.repairOverflowingSlides`) stays the only answer to too
 * much text. Nothing is ever clipped and nothing goes below the minimum.
 */
async function measureDeckFitPlan(
  page: Page,
  fit: ResolvedTemplateFit,
  slideCount: number
): Promise<PresentationFitPlan> {
  const roles = fit.roles
  const ladderOf: Record<string, number[]> = {}
  for (const role of PRESENTATION_FIT_ROLES) ladderOf[role] = fitFontLadder(roles[role])
  // tsx/esbuild keepNames wraps the NAMED helpers inside the page function below (`all`,
  // `overflows`, `heightFor`, `apply`) in `__name(...)`; the helper does not exist in the page, so
  // the measurement dies with `__name is not defined` under the tsx runtimes Core and the worker
  // really run in (Demo QA D3: the template preview of a `fit` template answered 500). Vitest
  // transforms without keepNames and cannot see it — `__fixtures__/fitPlanTsxProbe.ts` runs this
  // path under tsx instead. Same guard `runVegaSvgInChromium` installs (vegaRenderer.ts:293).
  await page.evaluate('globalThis.__name = globalThis.__name || ((target) => target)')
  const measured = await page.evaluate(
    ({ selectors, ladders, roles, valign, slideCount }) => {
      const out: Array<Record<string, { fontPt: number; lineSpacing: number }>> = []
      const sections = Array.from(
        document.querySelectorAll('section[data-slide-index]')
      ) as HTMLElement[]
      const all = (root: HTMLElement, list: string[]): HTMLElement[] =>
        list.flatMap((selector) => Array.from(root.querySelectorAll(selector)) as HTMLElement[])
      const overflows = (elements: HTMLElement[]): boolean =>
        elements.some(
          (element) =>
            element.scrollHeight > element.clientHeight + 1 ||
            element.scrollWidth > element.clientWidth + 1
        )
      const heightFor = (elements: HTMLElement[]): number =>
        elements.reduce((total, element) => total + element.scrollHeight, 0)
      // On a master slide a fit role lives in one zone box; the zone role it maps to.
      const MASTER_ZONE_OF_FIT: Record<string, string> = {
        title: 'title',
        body: 'body',
        table_cell: 'table',
        metric_value: 'metrics',
        metric_label: 'metrics',
      }
      for (let index = 0; index < slideCount; index += 1) {
        const section = sections[index]
        const zones: Record<string, { fontPt: number; lineSpacing: number }> = {}
        if (section) {
          const isMaster = section.classList.contains('slide--master')
          for (const role of Object.keys(selectors) as Array<keyof typeof selectors>) {
            const spec = selectors[role]
            const targets = all(section, spec.set)
            if (targets.length === 0) continue
            const measuredElements = spec.container
              ? ((section.querySelector(spec.container) as HTMLElement | null) ?? null)
              : null
            // On a master slide the inner text boxes are auto-height inside a fixed,
            // hidden-overflow zone box, so they can never report overflow themselves: measure the
            // zone box instead, otherwise every zone would "fit" at the maximum size.
            const zoneBox = isMaster
              ? ((section.querySelector(
                  `.slide-master-zone[data-master-role="${MASTER_ZONE_OF_FIT[role]}"]`
                ) as HTMLElement | null) ?? null)
              : null
            const probes = zoneBox
              ? [zoneBox]
              : measuredElements
                ? [measuredElements]
                : all(section, spec.measure)
            const bounds = roles[role]
            const ladder = ladders[role]
            const apply = (fontPt: number, spacing: number) => {
              for (const target of targets) {
                target.style.fontSize = `${fontPt}pt`
                target.style.lineHeight = String(spacing)
              }
            }
            // Largest fitting size; the ladder is descending and overflow is monotone in it.
            let chosen = ladder[ladder.length - 1]
            let low = 0
            let high = ladder.length - 1
            apply(ladder[0], bounds.base_line_spacing)
            if (overflows(probes)) {
              while (low < high) {
                const middle = Math.ceil((low + high) / 2)
                apply(ladder[middle], bounds.base_line_spacing)
                if (overflows(probes)) low = middle
                else high = middle - 1
              }
              apply(ladder[low], bounds.base_line_spacing)
              chosen = overflows(probes) ? ladder[ladder.length - 1] : ladder[low]
            } else {
              chosen = ladder[0]
            }
            // Distribute the leftover zone height through line spacing inside [min,max].
            apply(chosen, 1)
            const tight = heightFor(probes)
            apply(chosen, bounds.base_line_spacing)
            const atBase = heightFor(probes)
            const fontPx = (chosen * 96) / 72
            const lines = Math.max(1, Math.round(tight / fontPx))
            const box = probes[0]
            const room = box ? box.clientHeight : atBase
            const wanted =
              bounds.base_line_spacing + (room - atBase) / (lines * fontPx || 1)
            const lineSpacing = Number(
              Math.min(
                bounds.max_line_spacing,
                Math.max(bounds.min_line_spacing, wanted)
              ).toFixed(2)
            )
            apply(chosen, lineSpacing)
            zones[role] = { fontPt: chosen, lineSpacing }
          }
        }
        out.push(zones)
      }
      return out
    },
    {
      selectors: FIT_ZONE_SELECTORS,
      ladders: ladderOf,
      roles: fit.roles,
      valign: fit.vertical_align,
      slideCount,
    }
  )
  return measured.map((zones) => {
    const slideFit: PresentationSlideFit = {}
    for (const role of PRESENTATION_FIT_ROLES) {
      const zone = zones[role]
      if (zone === undefined) continue
      slideFit[role] = { fontPt: zone.fontPt, lineSpacing: zone.lineSpacing, valign: fit.vertical_align }
    }
    return Object.keys(slideFit).length > 0 ? slideFit : null
  })
}

/**
 * Resolves the fit plan of one deck with ONE bounded Chromium pass: the per-slide, per-zone sizes
 * both exports then write. `null` when the theme does not opt into `fit.mode === 'fit'`, so a
 * fixed theme never opens a browser through this path.
 */
export async function resolvePresentationFitPlan(
  spec: PresentationSpec,
  theme: PresentationTheme
): Promise<PresentationFitPlan | null> {
  const resolved = theme.fit ?? null
  if (resolved === null || resolved.mode !== 'fit') return null
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  try {
    const context = await browser.newContext({ viewport: viewportPx(theme) })
    const page = await context.newPage()
    page.setDefaultTimeout(PRESENTATION_RENDER_TIMEOUT_MS)
    await page.emulateMedia({ media: 'print' })
    await page.setContent(buildDeckHtml(spec, new Map(), theme), { waitUntil: 'load' })
    return await measureDeckFitPlan(page, resolved, spec.slides.length)
  } finally {
    await browser.close()
  }
}

/** The inline style fragment of one zone; `null` when the slide has no resolved fit for it. */
function fitStyle(zone: PresentationZoneFit | undefined, valignCss: string | null): string | null {
  if (zone === undefined) return null
  return [
    `font-size:${zone.fontPt}pt`,
    `line-height:${zone.lineSpacing}`,
    ...(zone.valign === 'middle' && valignCss !== null ? [valignCss] : []),
  ].join(';')
}

/** Joins a fit fragment onto an existing inline style without changing the fixed-mode string. */
function withFit(existing: string, fragment: string | null): string {
  if (fragment === null) return existing
  return existing === '' ? fragment : `${existing};${fragment}`
}

/** ` style="…"` only when fit mode resolved something — fixed mode emits no attribute at all. */
function fitAttr(fragment: string | null): string {
  return fragment === null ? '' : ` style="${fragment}"`
}

/**
 * pptxgenjs takes line spacing in POINTS (`<a:spcPts>`), the plan carries a multiplier, so the
 * OOXML value is `fontPt × lineSpacing` — the same convention the fixed path already uses
 * (`typography.titlePt * 1.15`). Both exports therefore write one identical pair of numbers.
 *
 * No PPTX rasteriser exists on this host, so PDF/PPTX agreement cannot be proven by pixels; it is
 * proven by these numbers instead (`sz` / `spcPts` in the slide XML vs the inline `font-size` /
 * `line-height` in the print HTML), which is what the fit tests assert.
 */
function pptxZoneSpacingPt(zone: PresentationZoneFit): number {
  return Number((zone.fontPt * zone.lineSpacing).toFixed(2))
}

function splitTableRows(slide: PresentationSlide): string[][] {
  const panes = presentationSplitPanes(slide)
  return Array.from({ length: Math.max(panes.left.length, panes.right.length, 1) }, (_, row) => [
    panes.left[row] ?? '',
    panes.right[row] ?? '',
  ])
}

/** Figure-only regions match the existing native slide, including its caption below the image. */
function figureBoxes(theme: PresentationTheme, hasCaption: boolean) {
  const { widthPt, heightPt, paddingPt, pointsPerInch } = theme.geometry
  const contentTopPt = pptxRegions(theme).contentTopIn * pointsPerInch
  const width = widthPt - 2 * paddingPt
  const captionHeight = hasCaption ? 0.9 * pointsPerInch : 0
  return {
    title: { x: paddingPt, y: paddingPt, w: width, h: pointsPerInch },
    figure: {
      x: paddingPt,
      y: contentTopPt,
      w: width,
      h: heightPt - contentTopPt - paddingPt - captionHeight,
    },
    caption: { x: paddingPt, y: heightPt - paddingPt - captionHeight, w: width, h: captionHeight },
  }
}

/** Cover regions retain the existing native positions and share them with print HTML. */
function titleBoxes(theme: PresentationTheme) {
  const { widthPt, heightPt, paddingPt, pointsPerInch } = theme.geometry
  const width = widthPt - 2 * paddingPt
  const top = heightPt * 0.4
  return {
    title: { x: paddingPt, y: top, w: width, h: 1.6 * pointsPerInch },
    body: { x: paddingPt, y: top + 1.8 * pointsPerInch, w: width, h: 1.4 * pointsPerInch },
  }
}

/** Title/content regions and paragraph rhythm for the native editable bullets frame. */
function bulletsBoxes(theme: PresentationTheme) {
  const { title, content } = tableBoxes(theme, 0)
  return { title, content, bodyGapPt: 12, bulletGapPt: 8, indentPt: 24, lineHeight: 1.35 }
}

/**
 * The fixed two-by-two metric grid inside one rectangle (pt): the data theme's content box, or a
 * master's metrics zone (then zone-relative, with the zone wrapper as the containing block). Same
 * formula for both, so a data deck's numbers are unchanged.
 */
function metricCardsIn(rect: { x: number; y: number; w: number; h: number }) {
  const gap = 28
  const width = (rect.w - gap) / 2
  const height = (rect.h - gap) / 2
  return Array.from({ length: 4 }, (_, index) => {
    const x = rect.x + (index % 2) * (width + gap)
    const y = rect.y + Math.floor(index / 2) * (height + gap)
    return {
      label: { x, y, w: width, h: 50 },
      value: { x, y: y + 62, w: width, h: height - 62 },
    }
  })
}

/** Fixed two-by-two metric slots, shared by print HTML and native PPTX text. */
function metricsBoxes(theme: PresentationTheme) {
  const { title, content } = tableBoxes(theme, 0)
  return { title, cards: metricCardsIn(content) }
}

/**
 * The metric cards' markup: `<dl class="slide-metrics">` with one absolutely positioned label/value
 * pair per card. `cards` are relative to whatever containing block the caller renders them in.
 */
function metricsMarkup(
  slide: PresentationSlide,
  cards: ReturnType<typeof metricCardsIn>,
  labelFit: string | null,
  valueFit: string | null
): string {
  const style = (box: { x: number; y: number; w: number; h: number }, fit: string | null) =>
    withFit(`left:${box.x}pt;top:${box.y}pt;width:${box.w}pt;height:${box.h}pt`, fit)
  return [
    '<dl class="slide-metrics">',
    ...slide.metrics!.map(
      (metric, index) =>
        `<div><dt class="slide-metric-label" style="${style(cards[index].label, labelFit)}">${escapeHtml(metric.label)}</dt><dd class="slide-metric-value" style="${style(cards[index].value, valueFit)}">${escapeHtml(metric.value)}</dd></div>`
    ),
    '</dl>',
  ].join('')
}

/**
 * The literal table (`headers` given) and the two-pane split table (`headers` null) as one markup
 * source: `rows` are the cells, `boxes` the row geometry of the box the table fills — the data
 * theme's content box or a master's table zone.
 */
function tableMarkup(
  rows: string[][],
  headers: string[] | null,
  boxes: { rowHeightPt: number; cellPaddingPt: number; borderPt: number },
  cellFit: string | null
): string {
  const cell = (text: string, tag: 'th' | 'td') =>
    `<${tag}${tag === 'th' ? ' scope="col"' : ''}><div class="slide-table-cell">${escapeHtml(text)}</div></${tag}>`
  return [
    `<div class="slide-table-box" style="--table-row-height:${boxes.rowHeightPt}pt;--table-cell-height:${boxes.rowHeightPt - 2 * boxes.cellPaddingPt - boxes.borderPt}pt">`,
    `<table class="slide-table${headers === null ? ' slide-split' : ''}"${fitAttr(cellFit)}>`,
    headers === null ? '' : `<thead><tr>${headers.map((header) => cell(header, 'th')).join('')}</tr></thead>`,
    '<tbody>',
    rows.map((row) => `<tr>${row.map((value) => cell(value, 'td')).join('')}</tr>`).join(''),
    '</tbody></table></div>',
  ].join('')
}

/**
 * Template logo (top right, inside the top padding) and footer line (inside the bottom padding).
 * Both lie outside every layout's content regions, and both exports place them from these boxes.
 * The logo keeps its aspect ratio inside a 120×28 pt slot.
 */
function brandBoxes(theme: PresentationTheme) {
  const { widthPt, heightPt, paddingPt } = theme.geometry
  const slot = { w: 120, h: 28, top: 6 }
  let logo: { x: number; y: number; w: number; h: number } | null = null
  if (theme.logo !== null) {
    const scale = Math.min(slot.w / theme.logo.widthPx, slot.h / theme.logo.heightPx)
    const w = theme.logo.widthPx * scale
    const h = theme.logo.heightPx * scale
    logo = { x: widthPt - paddingPt - w, y: slot.top + (slot.h - h) / 2, w, h }
  }
  return {
    logo,
    footer: { x: paddingPt, y: heightPt - 28, w: widthPt - 2 * paddingPt, h: 16, fontPt: 10 },
  }
}

/**
 * One slide → one <section>. The data-slide-index attribute mirrors the spec array index so
 * the emitted document is self-evidencing for the order invariant (validator + L06 protocol).
 */
export function buildSlideHtml(
  slide: PresentationSlide,
  index: number,
  totalSlides: number,
  figure: ResolvedFigure | null,
  theme: PresentationTheme = PRESENTATION_THEME,
  slideFit?: PresentationSlideFit | null,
  masterPage?: PresentationMasterPageRender | null
): string {
  // Master deck: the page raster is the background and the template's zones are the only boxes.
  // `masterPage` null/undefined ⇒ every line below runs exactly as it did before masters existed.
  if (masterPage !== undefined && masterPage !== null) {
    return buildMasterSlideHtml(slide, index, totalSlides, figure, slideFit ?? null, masterPage)
  }
  const classes = slide.layout === 'title' ? 'slide slide--title' : 'slide'
  const finalClass = index === totalSlides - 1 ? ' slide-final' : ''
  // Fit mode only: the resolved size/spacing of each zone, written as inline styles so that the
  // print HTML and the PPTX below carry the SAME numbers. `slideFit` null ⇒ today's exact markup.
  const zone = (role: PresentationFitRole, valignCss: string | null) =>
    fitStyle(slideFit?.[role], valignCss)
  const titleFit = zone('title', 'display:flex;align-items:center')
  const bodyFit = zone('body', null)
  const cellFit = zone('table_cell', null)
  const metricValueFit = zone('metric_value', 'display:flex;align-items:center')
  const metricLabelFit = zone('metric_label', 'display:flex;align-items:center')
  const parts: string[] = [
    `<h1 class="slide-title"${fitAttr(titleFit)}>${escapeHtml(slide.title)}</h1>`,
  ]
  if (slide.layout === 'metrics') {
    parts.push(metricsMarkup(slide, metricsBoxes(theme).cards, metricLabelFit, metricValueFit))
  } else if (slide.layout === 'table') {
    parts.push(
      tableMarkup(slide.rows!, slide.headers!, tableBoxes(theme, slide.rows!.length), cellFit)
    )
  } else if (slide.layout === 'split') {
    const rows = splitTableRows(slide)
    parts.push(tableMarkup(rows, null, tableBoxes(theme, rows.length - 1), cellFit))
  } else if (slide.layout === 'figure' && slide.figure !== undefined) {
    const boxes = figureBoxes(theme, slide.body !== undefined)
    const imageStyle = `left:${boxes.figure.x}pt;top:${boxes.figure.y}pt;width:${boxes.figure.w}pt;height:${boxes.figure.h}pt`
    const marker = presentationFigureMarker(slide.figure)
    parts.push(
      figure !== null
        ? `<figure class="slide-figure" style="${imageStyle}"><img src="data:${figure.mime};base64,${figure.base64}" alt="${escapeHtml(marker)}" data-figure-ref="${escapeHtml(marker)}"/></figure>`
        : `<div class="slide-figure-missing" style="${imageStyle}" data-missing-figure-ref="${escapeHtml(marker)}">Figure unavailable: ${escapeHtml(marker)}</div>`
    )
    if (slide.body !== undefined) {
      parts.push(
        `<p class="slide-caption" style="left:${boxes.caption.x}pt;top:${boxes.caption.y}pt;width:${boxes.caption.w}pt;height:${boxes.caption.h}pt">${escapeHtml(slide.body)}</p>`
      )
    }
  } else if (slide.layout === 'bullets') {
    parts.push(
      `<div class="slide-content"${fitAttr(slideFit?.body === undefined ? null : slideFit.body.valign === 'middle' ? 'display:flex;flex-direction:column;justify-content:center' : null)}>`
    )
    if (slide.body !== undefined) {
      parts.push(`<p class="slide-body"${fitAttr(bodyFit)}>${escapeHtml(slide.body)}</p>`)
    }
    parts.push(
      `<ul class="slide-bullets"${fitAttr(bodyFit)}>${slide.bullets!.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`,
      '</div>'
    )
  } else {
    if (slide.body !== undefined) {
      const bodyClass =
        slide.layout === 'figure'
          ? 'slide-caption'
          : slide.layout === 'title'
            ? 'slide-subtitle'
            : 'slide-body'
      // The figure caption is not one of the five fit roles; it keeps its fixed size.
      parts.push(
        `<p class="${bodyClass}"${fitAttr(bodyClass === 'slide-caption' ? null : bodyFit)}>${escapeHtml(slide.body)}</p>`
      )
    }
    if (slide.bullets !== undefined) {
      parts.push(
        `<ul class="slide-bullets"${fitAttr(bodyFit)}>${slide.bullets.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`
      )
    }
  }
  if (theme.logo !== null) parts.push('<div class="slide-logo" role="img" aria-label="Logo"></div>')
  if (theme.footerText !== null) {
    parts.push(`<p class="slide-footer">${escapeHtml(theme.footerText)}</p>`)
  }
  return `<section class="${classes}${finalClass}" data-slide-index="${index}" data-layout="${slide.layout}">${parts.join('')}</section>`
}

/**
 * One slide of a master deck: the page raster as full-bleed background (data URI, ~32 KB PNG per
 * page) and one absolutely positioned box per WRITABLE zone, at the zone's inches converted with
 * 72 pt per inch, holding the same per-layout markup the data path emits (so the fit machinery
 * measures the same selectors inside the zone). `protected` zones are never selected and render
 * nothing; the template's logo and footer are part of the raster and are not drawn a second time.
 */
function buildMasterSlideHtml(
  slide: PresentationSlide,
  index: number,
  totalSlides: number,
  figure: ResolvedFigure | null,
  slideFit: PresentationSlideFit | null,
  page: PresentationMasterPageRender
): string {
  const zones = masterSlideZones(slide, page)
  const fit = (role: PresentationFitRole, valignCss: string | null) =>
    fitStyle(slideFit?.[role], valignCss)
  const titleFit = fit('title', 'display:flex;align-items:center')
  const bodyFit = fit('body', null)
  const cellFit = fit('table_cell', null)
  const metricValueFit = fit('metric_value', 'display:flex;align-items:center')
  const metricLabelFit = fit('metric_label', 'display:flex;align-items:center')
  const zone = (target: PresentationMasterZone, inner: string) =>
    `<div class="slide-master-zone" data-master-zone="${escapeHtml(target.id)}" data-master-role="${target.role}" style="${masterZoneStyle(target)}">${inner}</div>`
  const parts: string[] = [
    zone(zones.title, `<h1 class="slide-title"${fitAttr(titleFit)}>${escapeHtml(slide.title)}</h1>`),
  ]
  const content = zones.content
  if (content !== null) {
    if (content.kind === 'metrics') {
      const rect = masterZoneRectPt(content.zone)
      parts.push(
        zone(
          content.zone,
          metricsMarkup(
            slide,
            metricCardsIn({ x: 0, y: 0, w: rect.w, h: rect.h }),
            metricLabelFit,
            metricValueFit
          )
        )
      )
    } else if (content.kind === 'table') {
      const split = slide.layout === 'split'
      const rows = split ? splitTableRows(slide) : slide.rows!
      const headers = split ? null : slide.headers!
      parts.push(
        zone(
          content.zone,
          tableMarkup(
            rows,
            headers,
            masterTableGeometry(content.zone, rows.length + (headers === null ? 0 : 1)),
            cellFit
          )
        )
      )
    } else if (slide.layout === 'figure' && slide.figure !== undefined) {
      const marker = presentationFigureMarker(slide.figure)
      const caption = slide.body !== undefined
      const modifier = caption ? ' slide-figure--with-caption' : ''
      const image =
        figure !== null
          ? `<figure class="slide-figure${modifier}"><img src="data:${figure.mime};base64,${figure.base64}" alt="${escapeHtml(marker)}" data-figure-ref="${escapeHtml(marker)}"/></figure>`
          : `<div class="slide-figure-missing${caption ? ' slide-figure-missing--with-caption' : ''}" data-missing-figure-ref="${escapeHtml(marker)}">Figure unavailable: ${escapeHtml(marker)}</div>`
      parts.push(
        zone(
          content.zone,
          image +
            (caption
              ? `<p class="slide-caption">${escapeHtml(slide.body!)}</p>`
              : '')
        )
      )
    } else if (slide.layout === 'bullets') {
      const valign =
        slideFit?.body !== undefined && slideFit.body.valign === 'middle'
          ? 'display:flex;flex-direction:column;justify-content:center'
          : null
      parts.push(
        zone(
          content.zone,
          `<div class="slide-content"${fitAttr(valign)}>` +
            (slide.body !== undefined
              ? `<p class="slide-body"${fitAttr(bodyFit)}>${escapeHtml(slide.body)}</p>`
              : '') +
            `<ul class="slide-bullets"${fitAttr(bodyFit)}>${slide.bullets!.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` +
            '</div>'
        )
      )
    } else {
      const bodyClass = slide.layout === 'title' ? 'slide-subtitle' : 'slide-body'
      parts.push(
        zone(
          content.zone,
          (slide.body !== undefined
            ? `<p class="${bodyClass}"${fitAttr(bodyFit)}>${escapeHtml(slide.body)}</p>`
            : '') +
            (slide.bullets !== undefined
              ? `<ul class="slide-bullets"${fitAttr(bodyFit)}>${slide.bullets.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`
              : '')
        )
      )
    }
  }
  const finalClass = index === totalSlides - 1 ? ' slide-final' : ''
  return `<section class="slide slide--master${finalClass}" data-slide-index="${index}" data-layout="${slide.layout}" data-master-page="${page.pageIndex}" style="background-image:url(data:${page.mime};base64,${page.base64})">${parts.join('')}</section>`
}

function deckCss(theme: PresentationTheme): string {
  const geometry = theme.geometry
  const palette = theme.palette
  const typography = theme.typography
  const table = tableBoxes(theme, 0)
  const figure = figureBoxes(theme, false)
  const cover = titleBoxes(theme)
  const bullets = bulletsBoxes(theme)
  const brand = brandBoxes(theme)
  return [
    `@page { size: ${geometry.widthPt}pt ${geometry.heightPt}pt; margin: 0; }`,
    `html, body { margin: 0; padding: 0; background: ${palette.background}; }`,
    `body { font-family: ${typography.fontStack}; color: ${palette.body}; }`,
    `.slide { box-sizing: border-box; width: ${geometry.widthPt}pt; height: ${geometry.heightPt}pt; padding: ${geometry.paddingPt}pt; overflow: hidden; display: flex; flex-direction: column; page-break-after: always; break-after: page; }`,
    `.slide-final { page-break-after: auto; break-after: auto; }`,
    `.slide-title { margin: 0 0 16pt; font-size: ${typography.titlePt}pt; line-height: 1.15; color: ${palette.title}; }`,
    `.slide--title { position: relative; display: block; }`,
    `.slide--title .slide-title { position: absolute; left: ${cover.title.x}pt; top: ${cover.title.y}pt; width: ${cover.title.w}pt; height: ${cover.title.h}pt; margin: 0; font-size: ${typography.coverTitlePt}pt; display: flex; align-items: center; white-space: pre-wrap; }`,
    `.slide--title .slide-subtitle { position: absolute; left: ${cover.body.x}pt; top: ${cover.body.y}pt; width: ${cover.body.w}pt; height: ${cover.body.h}pt; font-size: ${typography.coverSubtitlePt}pt; color: ${palette.muted}; margin: 0; display: flex; align-items: center; white-space: pre-wrap; }`,
    `.slide-body { margin: 0 0 12pt; font-size: ${typography.bodyPt}pt; line-height: 1.35; white-space: pre-line; }`,
    `.slide-bullets { margin: 0; padding-left: 24pt; font-size: ${typography.bulletPt}pt; line-height: 1.35; }`,
    `.slide-bullets li { margin: 0 0 8pt; }`,
    `.slide[data-layout="bullets"] { position: relative; display: block; }`,
    `.slide[data-layout="bullets"] .slide-title { position: absolute; left: ${bullets.title.x}pt; top: ${bullets.title.y}pt; width: ${bullets.title.w}pt; height: ${bullets.title.h}pt; margin: 0; white-space: pre-wrap; }`,
    `.slide[data-layout="bullets"] .slide-content { position: absolute; left: ${bullets.content.x}pt; top: ${bullets.content.y}pt; width: ${bullets.content.w}pt; height: ${bullets.content.h}pt; }`,
    `.slide[data-layout="bullets"] .slide-body { margin-bottom: ${bullets.bodyGapPt}pt; line-height: ${bullets.lineHeight}; white-space: pre-wrap; }`,
    `.slide[data-layout="bullets"] .slide-bullets { padding-left: ${bullets.indentPt}pt; line-height: ${bullets.lineHeight}; }`,
    `.slide[data-layout="bullets"] .slide-bullets li { margin-bottom: ${bullets.bulletGapPt}pt; white-space: pre-wrap; }`,
    `.slide-figure { flex: 1 1 auto; min-height: 0; margin: 0; display: flex; align-items: center; justify-content: center; }`,
    `.slide-figure img { max-width: 100%; max-height: 100%; object-fit: contain; }`,
    `.slide-figure-missing { flex: 1 1 auto; display: flex; align-items: center; justify-content: center; border: 1.5pt dashed ${palette.figureFrameBorder}; color: ${palette.muted}; font-size: ${typography.bodyPt}pt; }`,
    `.slide-caption { margin: 0 0 10pt; font-size: ${typography.captionPt}pt; color: ${palette.muted}; white-space: pre-wrap; }`,
    `.slide[data-layout="figure"] { position: relative; display: block; }`,
    `.slide[data-layout="figure"] .slide-title { position: absolute; left: ${figure.title.x}pt; top: ${figure.title.y}pt; width: ${figure.title.w}pt; height: ${figure.title.h}pt; margin: 0; }`,
    `.slide[data-layout="figure"] .slide-figure, .slide[data-layout="figure"] .slide-figure-missing, .slide[data-layout="figure"] .slide-caption { position: absolute; box-sizing: border-box; margin: 0; }`,
    `.slide[data-layout="figure"] .slide-figure img { display: block; width: 100%; height: 100%; }`,
    `.slide[data-layout="split"] { position: relative; display: block; }`,
    `.slide[data-layout="split"] .slide-title { position: absolute; left: ${table.title.x}pt; top: ${table.title.y}pt; width: ${table.title.w}pt; height: ${table.title.h}pt; margin: 0; white-space: pre-wrap; }`,
    `.slide[data-layout="table"] { position: relative; display: block; }`,
    `.slide[data-layout="table"] .slide-title { position: absolute; left: ${table.title.x}pt; top: ${table.title.y}pt; width: ${table.title.w}pt; height: ${table.title.h}pt; margin: 0; font-weight: bold; }`,
    `.slide-table-box { position: absolute; left: ${table.content.x}pt; top: ${table.content.y}pt; width: ${table.content.w}pt; height: ${table.content.h}pt; }`,
    `.slide-table { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: ${table.fontPt}pt; line-height: 1.2; }`,
    `.slide-table th, .slide-table td { box-sizing: border-box; height: var(--table-row-height); padding: ${table.cellPaddingPt}pt; border: ${table.borderPt}pt solid ${palette.figureFrameBorder}; vertical-align: top; text-align: left; }`,
    `.slide-table th { background: ${palette.title}; color: ${palette.background}; font-weight: bold; }`,
    `.slide-table-cell { height: var(--table-cell-height); white-space: pre-wrap; }`,
    `.slide[data-layout="metrics"] { position: relative; display: block; }`,
    `.slide[data-layout="metrics"] .slide-title { position: absolute; left: ${table.title.x}pt; top: ${table.title.y}pt; width: ${table.title.w}pt; height: ${table.title.h}pt; margin: 0; font-weight: bold; }`,
    `.slide-metrics { margin: 0; }`,
    `.slide-metric-label, .slide-metric-value { position: absolute; margin: 0; white-space: pre-wrap; }`,
    `.slide-metric-label { font-size: ${typography.bodyPt}pt; line-height: 1.35; color: ${palette.body}; }`,
    `.slide-metric-value { font-size: ${typography.coverTitlePt}pt; line-height: 1.15; color: ${palette.accent}; }`,
    // Template-only rules: a theme without heading font, logo and footer emits none of them.
    ...(typography.headingFontStack !== typography.fontStack
      ? [`.slide-title { font-family: ${typography.headingFontStack}; }`]
      : []),
    ...(theme.logo !== null && brand.logo !== null
      ? [
          `.slide-logo { position: absolute; left: ${brand.logo.x}pt; top: ${brand.logo.y}pt; width: ${brand.logo.w}pt; height: ${brand.logo.h}pt; background: url("data:${theme.logo.mime};base64,${theme.logo.base64}") center / 100% 100% no-repeat; }`,
        ]
      : []),
    ...(theme.footerText !== null
      ? [
          `.slide-footer { position: absolute; left: ${brand.footer.x}pt; top: ${brand.footer.y}pt; width: ${brand.footer.w}pt; height: ${brand.footer.h}pt; margin: 0; font-size: ${brand.footer.fontPt}pt; line-height: ${brand.footer.h}pt; color: ${palette.muted}; white-space: nowrap; }`,
        ]
      : []),
  ].join('\n')
}

/** Full HTML document; sections are emitted strictly in spec.slides array order. */
export function buildDeckHtml(
  spec: PresentationSpec,
  figures: Map<number, ResolvedFigure>,
  theme: PresentationTheme = PRESENTATION_THEME,
  plan?: PresentationFitPlan | null,
  master?: PresentationMasterDeck | null
): string {
  const sections = spec.slides.map((slide, index) =>
    buildSlideHtml(
      slide,
      index,
      spec.slides.length,
      slide.figure !== undefined ? (figures.get(index) ?? null) : null,
      theme,
      plan?.[index] ?? null,
      master?.slidePages[index] ?? null
    )
  )
  // The master stylesheet is appended only for a master deck, so a data deck's <style> — and with
  // it the golden fixture captured before masters existed — stays byte-identical.
  const css = master === undefined || master === null ? deckCss(theme) : `${deckCss(theme)}\n${masterCss(master)}`
  return [
    '<!DOCTYPE html>',
    `<html lang="en"><head><meta charset="utf-8"/>`,
    `<title>${escapeHtml(spec.title ?? 'Presentation')}</title>`,
    `<style>${css}</style></head>`,
    `<body class="presentation-deck" data-schema="${PRESENTATION_SPEC_SCHEMA}" data-slide-count="${spec.slides.length}">`,
    sections.join(''),
    '</body></html>',
  ].join('')
}

// ---------------------------------------------------------------------------
// PDF page-count precheck (no pdf-lib by Main decision; evidence-flagged regex probe)
// ---------------------------------------------------------------------------

export interface PdfPageCountInspection {
  /** '/Type /Page' objects visible in the raw byte stream (null ⇒ object-stream compressed). */
  pageObjectCount: number | null
  /** max '/Count N' of the pages tree (null ⇒ not visible either). */
  pagesTreeCount: number | null
  method:
    | 'page-object-regex+pages-tree-count'
    | 'page-object-regex'
    | 'pages-tree-count'
    | 'precheck_only'
  observedPageCount: number | null
}

export function inspectPdfPageCount(pdf: Buffer): PdfPageCountInspection {
  const rawText = pdf.toString('latin1')
  const pageObjects = (rawText.match(/\/Type\s*\/Page(?!s)/g) ?? []).length
  const counts: number[] = []
  const countRe = /\/Count\s+(\d+)/g
  let match = countRe.exec(rawText)
  while (match !== null) {
    counts.push(Number.parseInt(match[1], 10))
    match = countRe.exec(rawText)
  }
  const pageObjectCount = pageObjects > 0 ? pageObjects : null
  const pagesTreeCount = counts.length > 0 ? Math.max(...counts) : null
  if (pageObjectCount !== null && pagesTreeCount !== null) {
    return {
      pageObjectCount,
      pagesTreeCount,
      method: 'page-object-regex+pages-tree-count',
      observedPageCount: pageObjectCount,
    }
  }
  if (pageObjectCount !== null) {
    return {
      pageObjectCount,
      pagesTreeCount: null,
      method: 'page-object-regex',
      observedPageCount: pageObjectCount,
    }
  }
  if (pagesTreeCount !== null) {
    return {
      pageObjectCount: null,
      pagesTreeCount,
      method: 'pages-tree-count',
      observedPageCount: pagesTreeCount,
    }
  }
  return {
    pageObjectCount: null,
    pagesTreeCount: null,
    method: 'precheck_only',
    observedPageCount: null,
  }
}

export function assertPdfSlidePageCount(pdf: Buffer, expectedSlides: number): PdfPageCountInspection {
  if (!pdf.subarray(0, 5).toString('latin1').startsWith('%PDF-')) {
    throw new PresentationRenderError(
      'VALIDATION_FAILED',
      'presentation pdf output lacks a %PDF header',
      {
        expected_slide_count: expectedSlides,
      }
    )
  }
  const inspection = inspectPdfPageCount(pdf)
  if (
    inspection.pageObjectCount !== null &&
    inspection.pagesTreeCount !== null &&
    inspection.pageObjectCount !== inspection.pagesTreeCount
  ) {
    throw new PresentationRenderError(
      'VALIDATION_FAILED',
      'pdf page inventory is internally inconsistent',
      {
        expected_slide_count: expectedSlides,
        page_object_count: inspection.pageObjectCount,
        pages_tree_count: inspection.pagesTreeCount,
      }
    )
  }
  if (inspection.observedPageCount !== null && inspection.observedPageCount !== expectedSlides) {
    throw new PresentationRenderError(
      'VALIDATION_FAILED',
      'pdf page count does not equal presentation slide count',
      {
        expected_slide_count: expectedSlides,
        observed_page_count: inspection.observedPageCount,
        page_count_check: inspection.method,
      }
    )
  }
  return inspection
}

// ---------------------------------------------------------------------------
// PPTX OOXML reverse parse (validator; L05(a)/J5 evidence)
// ---------------------------------------------------------------------------

type XmlRecord = Record<string, unknown>

const OOXML_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
})

function parseXmlDocument(xml: string, partName: string): XmlRecord {
  const parsed: unknown = OOXML_PARSER.parse(xml)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PresentationRenderError(
      'VALIDATION_FAILED',
      `pptx part ${partName} did not parse to an XML document`
    )
  }
  return parsed as XmlRecord
}

function localName(key: string): string {
  const colon = key.indexOf(':')
  return colon === -1 ? key : key.slice(colon + 1)
}

/** All element records with the given local name, in document order (sibling arrays preserve it). */
function findElements(node: unknown, tag: string): XmlRecord[] {
  const out: XmlRecord[] = []
  const walk = (current: unknown): void => {
    if (Array.isArray(current)) {
      for (const child of current) walk(child)
      return
    }
    if (current === null || typeof current !== 'object') return
    for (const [key, value] of Object.entries(current as XmlRecord)) {
      if (key.startsWith('@_')) continue
      if (localName(key) === tag) {
        const elements = Array.isArray(value) ? value : [value]
        for (const element of elements) {
          if (element !== null && typeof element === 'object' && !Array.isArray(element))
            out.push(element as XmlRecord)
        }
      } else {
        walk(value)
      }
    }
  }
  walk(node)
  return out
}

function elementText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(elementText).join('')
  if (node === null || typeof node !== 'object') return ''
  const parts: string[] = []
  for (const [key, value] of Object.entries(node as XmlRecord)) {
    if (key.startsWith('@_')) continue
    parts.push(elementText(value))
  }
  return parts.join('')
}

function collectTagText(node: unknown, tag: string, out: string[]): void {
  if (Array.isArray(node)) {
    for (const child of node) collectTagText(child, tag, out)
    return
  }
  if (node === null || typeof node !== 'object') return
  for (const [key, value] of Object.entries(node as XmlRecord)) {
    if (key.startsWith('@_')) continue
    if (localName(key) === tag) {
      out.push(elementText(value))
    } else {
      collectTagText(value, tag, out)
    }
  }
}

function collectAttributeValues(node: unknown, attributeName: string, out: string[]): void {
  if (Array.isArray(node)) {
    for (const child of node) collectAttributeValues(child, attributeName, out)
    return
  }
  if (node === null || typeof node !== 'object') return
  for (const [key, value] of Object.entries(node as XmlRecord)) {
    if (key.startsWith('@_') && localName(key.slice(2)) === attributeName) {
      if (typeof value === 'string' || typeof value === 'number') out.push(String(value))
    } else if (!key.startsWith('@_')) {
      collectAttributeValues(value, attributeName, out)
    }
  }
}

function isTitlePlaceholderShape(shape: XmlRecord): boolean {
  return findElements(shape, 'ph').some(
    (ph) => ph['@_type'] === 'title' || ph['@_type'] === 'ctrTitle'
  )
}

/**
 * Title text of one slide part: prefer the shape bound to the title placeholder, fall back
 * to the first non-empty text shape. Comparison happens with trim() because XML serialization
 * may add surrounding whitespace.
 */
export function extractPptxSlideTitle(slideXml: XmlRecord): string {
  const shapes = findElements(slideXml, 'sp')
  const titled = shapes.filter(isTitlePlaceholderShape)
  const candidates = titled.length > 0 ? titled : shapes
  for (const shape of candidates) {
    const text = findElements(shape, 'p')
      .map((paragraph) => {
        const runs: string[] = []
        collectTagText(paragraph, 't', runs)
        return runs.join('')
      })
      .join('\n')
      .trim()
    if (text !== '') return text
  }
  return ''
}

export interface PptxOoxmlValidation {
  slideCount: number
  /** resolved slide part paths in true presentation order (sldIdLst → rels). */
  slidePaths: string[]
  titles: string[]
  /** every 'artifact:<revision_ref>' descr marker found across slide parts. */
  altTextMarkers: string[]
  contentTypesSlideOverrides: number
}

/**
 * Pure reverse-parse validator: takes decoded OOXML entries (name → xml text) and proves
 * slide count, slide ORDER (title sequence element-by-element) and figure alt-text marking.
 * `altMarkers` carries only the figures that were actually loaded — unloaded ones surface as
 * evidence.missing_figure_refs instead of failing the OOXML check (partial success, ports.ts).
 */
export function validatePptxEntries(
  entries: Record<string, string>,
  spec: PresentationSpec,
  altMarkers: Map<number, string>,
  theme: PresentationTheme = PRESENTATION_THEME,
  master?: PresentationMasterDeck | null
): PptxOoxmlValidation {
  const fail = (message: string, details: Record<string, unknown>): never => {
    throw new PresentationRenderError('VALIDATION_FAILED', message, {
      validator: 'pptx-ooxml-reverse-parse',
      ...details,
    })
  }

  const contentTypes = entries['[Content_Types].xml']
  const presentationPart = entries['ppt/presentation.xml']
  if (contentTypes === undefined) fail('pptx container lacks [Content_Types].xml', {})
  if (presentationPart === undefined) fail('pptx container lacks ppt/presentation.xml', {})

  const presentationXml = parseXmlDocument(presentationPart, 'ppt/presentation.xml')
  const slideIds = findElements(presentationXml, 'sldId')
  if (slideIds.length !== spec.slides.length) {
    fail('pptx slide count does not equal presentation slide count', {
      expected_slide_count: spec.slides.length,
      observed_slide_count: slideIds.length,
    })
  }
  const slideOverrides = contentTypes.split('presentationml.slide+xml').length - 1
  if (slideOverrides !== slideIds.length) {
    fail('pptx [Content_Types].xml slide overrides do not match the slide list', {
      slide_overrides: slideOverrides,
      observed_slide_count: slideIds.length,
    })
  }

  const relsPart = entries['ppt/_rels/presentation.xml.rels']
  if (relsPart === undefined) fail('pptx container lacks ppt/_rels/presentation.xml.rels', {})
  const relsXml = parseXmlDocument(relsPart, 'ppt/_rels/presentation.xml.rels')
  const relTargets: Record<string, string> = {}
  for (const rel of findElements(relsXml, 'Relationship')) {
    const id = rel['@_Id']
    const target = rel['@_Target']
    if (typeof id === 'string' && typeof target === 'string') relTargets[id] = target
  }

  const slidePaths: string[] = []
  for (let index = 0; index < slideIds.length; index++) {
    const relationshipId = slideIds[index]['@_r:id']
    if (typeof relationshipId !== 'string') {
      fail('pptx slide reference lacks r:id', { index })
    }
    const target = relTargets[String(relationshipId)]
    if (target === undefined) {
      fail('pptx slide reference id is not declared in presentation.xml.rels', {
        index,
        relationship_id: relationshipId,
      })
    }
    slidePaths.push(target.startsWith('/') ? target.slice(1) : `ppt/${target.replace(/^\.\//, '')}`)
  }

  const titles: string[] = []
  const altTextMarkers: string[] = []
  const slideDocuments: XmlRecord[] = []
  for (let index = 0; index < slidePaths.length; index++) {
    const slidePart = entries[slidePaths[index]]
    if (slidePart === undefined) {
      fail('pptx slide part listed in the presentation order is missing from the container', {
        index,
        path: slidePaths[index],
      })
    }
    const slideXml = parseXmlDocument(slidePart, slidePaths[index])
    slideDocuments.push(slideXml)
    titles.push(extractPptxSlideTitle(slideXml))
    const descrs: string[] = []
    collectAttributeValues(slideXml, 'descr', descrs)
    for (const descr of descrs) {
      if (descr.startsWith('artifact:')) altTextMarkers.push(descr)
    }
  }

  for (let index = 0; index < spec.slides.length; index++) {
    if (titles[index].trim() !== spec.slides[index].title.trim()) {
      fail('presentation title sequence does not match the spec at this slide index', {
        index,
        expected_title: spec.slides[index].title,
        observed_title: titles[index],
        slide_path: slidePaths[index],
      })
    }
  }

  // Literal tables and split panes must survive export as one editable native table, with every
  // source cell in order and the actual OOXML geometry inside its shared content box.
  const tableParser = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    trimValues: false,
  })
  for (let index = 0; index < spec.slides.length; index++) {
    const slide = spec.slides[index]
    if (slide.layout !== 'table' && slide.layout !== 'split') continue
    const split = slide.layout === 'split'
    const path = `slides.${index}`
    const rowsPath = split ? path : `${path}.rows`
    const tableXml: unknown = tableParser.parse(entries[slidePaths[index]])
    const frames = findElements(tableXml, 'graphicFrame').filter(
      (frame) => findElements(frame, 'tbl').length > 0
    )
    if (frames.length !== 1)
      fail(`Slide ${index + 1} (${path}) requires exactly one native table.`, { index, path })
    const frame = frames[0]
    const rows = findElements(frame, 'tr')
    const expectedRows = split ? splitTableRows(slide) : [slide.headers!, ...slide.rows!]
    if (rows.length !== expectedRows.length)
      fail(`Slide ${index + 1} (${rowsPath}) lost table rows.`, { index, path: rowsPath })
    rows.forEach((row, rowIndex) => {
      const cells = findElements(row, 'tc')
      const values = cells.map((cell) =>
        findElements(cell, 'p')
          .map((paragraph) => {
            const runs: string[] = []
            collectTagText(paragraph, 't', runs)
            return runs.join('')
          })
          .join('\n')
      )
      const expected = expectedRows[rowIndex]
      if (
        values.length !== expected.length ||
        values.some((value, cellIndex) => value !== expected[cellIndex].replace(/\r\n/g, '\n'))
      ) {
        const changedColumn = values.findIndex(
          (value, cellIndex) => value !== expected[cellIndex]?.replace(/\r\n/g, '\n')
        )
        const rowPath = split
          ? changedColumn === 0
            ? `${path}.body`
            : `${path}.bullets.${rowIndex}`
          : rowIndex === 0
            ? `${path}.headers`
            : `${path}.rows.${rowIndex - 1}`
        fail(`Slide ${index + 1} (${rowPath}) changed native table cell data.`, {
          index,
          path: rowPath,
        })
      }
    })
    // A master deck's table fills its ZONE (inches × 72), a data deck's the theme's content box.
    const masterTableZone =
      master === undefined || master === null
        ? null
        : masterSlideZones(slide, master.slidePages[index]).content
    const masterGeometry =
      masterTableZone !== null && masterTableZone.kind === 'table'
        ? masterTableGeometry(masterTableZone.zone, expectedRows.length)
        : null
    const boxes =
      masterGeometry !== null
        ? {
            content: {
              x: masterGeometry.x,
              y: masterGeometry.y,
              w: masterGeometry.w,
              h: masterGeometry.h,
            },
            rowHeightPt: masterGeometry.rowHeightPt,
          }
        : tableBoxes(theme, expectedRows.length - 1)
    const emuPerPt = 12700
    const transform = findElements(frame, 'xfrm')[0]
    const offset = findElements(transform, 'off')[0]
    const extent = findElements(transform, 'ext')[0]
    const x = Number(offset?.['@_x']) / emuPerPt
    const y = Number(offset?.['@_y']) / emuPerPt
    const w = Number(extent?.['@_cx']) / emuPerPt
    const h = Number(extent?.['@_cy']) / emuPerPt
    const rowHeights = rows.map((row) => Number(row['@_h']) / emuPerPt)
    const actualRowHeight = rowHeights.reduce((sum, height) => sum + height, 0)
    const columnWidths = findElements(frame, 'gridCol').map(
      (column) => Number(column['@_w']) / emuPerPt
    )
    const columnWidth = columnWidths.reduce((sum, width) => sum + width, 0)
    if (
      ![x, y, w, h, columnWidth, ...rowHeights].every(Number.isFinite) ||
      Math.abs(x - boxes.content.x) > 0.1 ||
      Math.abs(y - boxes.content.y) > 0.1 ||
      Math.abs(w - boxes.content.w) > 0.1 ||
      Math.abs(columnWidth - boxes.content.w) > 0.1 ||
      (split &&
        (columnWidths.length !== 2 ||
          columnWidths.some((width) => Math.abs(width - boxes.content.w / 2) > 0.1))) ||
      h > boxes.content.h + 0.1 ||
      Math.abs(h - actualRowHeight) > 0.1 ||
      actualRowHeight > boxes.content.h + 0.1 ||
      rowHeights.some((height) => Math.abs(height - boxes.rowHeightPt) > 0.1)
    ) {
      fail(
        `Slide ${index + 1} (${rowsPath}) exceeds its native table bounds. Split data across explicit further source slides or shorten cell text.`,
        {
          index,
          path: rowsPath,
          table_bounds_pt: { x, y, w, h },
          row_height_pt: actualRowHeight,
        }
      )
    }
  }

  for (let index = 0; index < spec.slides.length; index++) {
    const slide = spec.slides[index]
    if (slide.layout !== 'metrics') continue
    const path = `slides.${index}.metrics`
    const xml: unknown = tableParser.parse(entries[slidePaths[index]])
    const shapes = findElements(xml, 'sp').filter((shape) =>
      String(findElements(shape, 'cNvPr')[0]?.['@_name'] ?? '').startsWith('metric-')
    )
    if (shapes.length !== slide.metrics!.length * 2) {
      fail(`Slide ${index + 1} (${path}) lost native metric text shapes.`, { index, path })
    }
    // A master deck's metric cards sit inside the metrics ZONE, a data deck's in the theme's slots.
    const masterMetricZone =
      master === undefined || master === null
        ? null
        : masterSlideZones(slide, master.slidePages[index]).content
    const boxes =
      masterMetricZone !== null && masterMetricZone.kind === 'metrics'
        ? { cards: masterMetricCardsPt(masterMetricZone.zone) }
        : metricsBoxes(theme)
    slide.metrics!.forEach((metric, metricIndex) => {
      for (const [fieldIndex, field] of (['label', 'value'] as const).entries()) {
        const fieldPath = `${path}.${metricIndex}.${field}`
        const shape = shapes[metricIndex * 2 + fieldIndex]
        const name = findElements(shape, 'cNvPr')[0]?.['@_name']
        const text = findElements(shape, 'p')
          .map((paragraph) => {
            const runs: string[] = []
            collectTagText(paragraph, 't', runs)
            return runs.join('')
          })
          .join('\n')
        if (
          name !== `metric-${metricIndex}-${field}` ||
          text !== metric[field].replace(/\r\n/g, '\n')
        ) {
          fail(`Slide ${index + 1} (${fieldPath}) changed native metric text or order.`, {
            index,
            path: fieldPath,
          })
        }
        const expected = boxes.cards[metricIndex][field]
        const transform = findElements(shape, 'xfrm')[0]
        const offset = findElements(transform, 'off')[0]
        const extent = findElements(transform, 'ext')[0]
        const actual = {
          x: Number(offset?.['@_x']) / 12700,
          y: Number(offset?.['@_y']) / 12700,
          w: Number(extent?.['@_cx']) / 12700,
          h: Number(extent?.['@_cy']) / 12700,
        }
        if (
          (['x', 'y', 'w', 'h'] as const).some(
            (key) => !Number.isFinite(actual[key]) || Math.abs(actual[key] - expected[key]) > 0.1
          )
        ) {
          fail(
            `Slide ${index + 1} (${fieldPath}) exceeds its native metric bounds. Split data across explicit further source slides or shorten source text.`,
            { index, path: fieldPath, metric_bounds_pt: actual }
          )
        }
      }
    })
  }

  for (const [index, marker] of altMarkers) {
    const descrs: string[] = []
    collectAttributeValues(slideDocuments[index], 'descr', descrs)
    if (!descrs.some((descr) => descr === marker || descr.includes(marker))) {
      fail('loaded figure lacks the required artifact:<revision_ref> alt-text marker', {
        index,
        expected_marker: marker,
        observed_descr: descrs,
      })
    }
  }

  return {
    slideCount: slideIds.length,
    slidePaths,
    titles,
    altTextMarkers,
    contentTypesSlideOverrides: slideOverrides,
  }
}

// ---------------------------------------------------------------------------
// pptx generation (pptxgenjs via CJS-interop resolve; ppw-501-601 §B NodeNext note)
// ---------------------------------------------------------------------------

interface PptxTextOptions {
  objectName?: string
  placeholder?: string
  x?: number
  y?: number
  w?: number
  h?: number
  fontFace?: string
  fontSize?: number
  color?: string
  bold?: boolean
  italic?: boolean
  align?: 'left' | 'center' | 'right'
  valign?: 'top' | 'middle' | 'bottom'
  bullet?: boolean | { indent: number }
  breakLine?: boolean
  softBreakBefore?: boolean
  paraSpaceAfter?: number
  lineSpacing?: number
  margin?: number
  fit?: 'none'
}

interface PptxTextSegment {
  text: string
  options?: PptxTextOptions
}

interface PptxTableCell {
  text: string
  options?: { bold?: boolean; color?: string; fill?: string; lineSpacing?: number }
}

interface PptxTableOptions {
  h?: number
  rowH?: number
  autoPage?: boolean
  margin?: number
  x?: number
  y?: number
  w?: number
  colW?: number[]
  border?: { type: string; pt: number; color: string }
  fontFace?: string
  fontSize?: number
  color?: string
  valign?: 'top' | 'middle' | 'bottom'
}

interface PptxImageOptions {
  data?: string
  x?: number
  y?: number
  w?: number
  h?: number
  sizing?: { type: 'contain' | 'cover'; w: number; h: number }
  altText?: string
}

interface PptxSlideHandle {
  addNotes: (notes: string) => PptxSlideHandle
  addText: (text: string | PptxTextSegment[], options?: PptxTextOptions) => void
  addTable: (rows: PptxTableCell[][], options?: PptxTableOptions) => void
  addImage: (options: PptxImageOptions) => void
  /** Master decks only: the page raster behind every text box (`image/png;base64,…`). */
  background?: { data?: string; color?: string }
}

interface PptxDeckHandle {
  layout: string
  theme?: Record<string, unknown>
  defineLayout: (config: { name: string; width: number; height: number }) => void
  addSlide: () => PptxSlideHandle
  write: (config: { outputType: 'nodebuffer' }) => Promise<unknown>
}

type PptxDeckConstructor = new () => PptxDeckHandle

/**
 * pptxgenjs ships a CJS build; the default import can surface as the class itself or as a
 * wrapper with `.default` (ppw-501-601 §B "NodeNext-Default-Export-Interop beachten").
 * Resolve both shapes before constructing.
 */
async function loadPptxConstructor(): Promise<PptxDeckConstructor> {
  let imported: unknown
  try {
    // Rule exception (ts-no-dynamic-import): a static import cannot work tonight —
    // pptxgenjs is not yet installed (a top-level edge would break registry wiring and test
    // collection until Main's install window), and its CJS default-export shape differs from
    // the .d.ts under NodeNext (§B interop note), so the constructor resolves via unknown.
    imported = await import('pptxgenjs')
  } catch (error) {
    throw new PresentationRenderError(
      'RENDER_FAILED',
      "dependency 'pptxgenjs' is not installed (required by 'presentation-pptx')",
      {
        cause: error instanceof Error ? error.message : String(error),
      }
    )
  }
  let candidate: unknown = typeof imported === 'function' ? imported : undefined
  if (
    candidate === undefined &&
    imported !== null &&
    typeof imported === 'object' &&
    'default' in imported
  ) {
    candidate = (imported as { default: unknown }).default
  }
  if (typeof candidate !== 'function') {
    throw new PresentationRenderError(
      'RENDER_FAILED',
      'pptxgenjs resolved to no constructible export (NodeNext CJS default interop)'
    )
  }
  return candidate as PptxDeckConstructor
}

function pptxThemeColor(hexColor: string): string {
  return hexColor.replace('#', '').toUpperCase()
}

function pptxRegions(theme: PresentationTheme): {
  widthIn: number
  heightIn: number
  paddingIn: number
  contentWidthIn: number
  contentTopIn: number
  contentHeightIn: number
} {
  const box = presentationSlideBoxInches(theme)
  const contentTopIn = 1.7
  return {
    widthIn: box.widthIn,
    heightIn: box.heightIn,
    paddingIn: box.paddingIn,
    contentWidthIn: box.widthIn - 2 * box.paddingIn,
    contentTopIn,
    contentHeightIn: box.heightIn - contentTopIn - box.paddingIn,
  }
}

function pptxLayoutName(theme: PresentationTheme): string {
  return theme.aspectRatio === '4:3' ? 'PRESENTATION_4X3' : 'PRESENTATION_16X9'
}

/**
 * One slide of a master deck as native OOXML: the page raster as the slide background plus editable
 * text boxes at the zone coordinates IN INCHES (pptxgenjs takes inches; the spike measured 0 EMU
 * error for exactly this, and `validatePptxEntries` re-reads the EMU against the same inches).
 * Fonts come from `master.theme` when present, else from the record's heading/body fonts; colours
 * are the record's palette, as for every deck. A table zone keeps the native editable table (the
 * same structure the HTML shows) at the zone's exact inches; metric cards stay native text boxes.
 */
function buildMasterPptxSlide(
  deckSlide: PptxSlideHandle,
  slide: PresentationSlide,
  index: number,
  master: PresentationMasterDeck,
  theme: PresentationTheme,
  slideFit: PresentationSlideFit | null,
  figure: ResolvedFigure | undefined,
  altMarkers: Map<number, string>
): void {
  const page = master.slidePages[index]
  const zones = masterSlideZones(slide, page)
  const palette = theme.palette
  const typography = theme.typography
  const headingFace =
    master.headingFont !== null
      ? master.headingFont.replace(/"/g, '')
      : typography.pptxHeadingFontFace
  const bodyFace =
    master.bodyFont !== null ? master.bodyFont.replace(/"/g, '') : typography.pptxFontFace
  const rectOf = (zone: PresentationMasterZone) => ({
    x: zone.x_in,
    y: zone.y_in,
    w: zone.w_in,
    h: zone.h_in,
  })
  deckSlide.background = { data: `${page.mime};base64,${page.base64}` }

  const titleZone = slideFit?.title
  const bodyZone = slideFit?.body
  const cellZone = slideFit?.table_cell
  deckSlide.addText(slide.title, {
    placeholder: 'title',
    ...rectOf(zones.title),
    margin: 0,
    fit: 'none',
    fontFace: headingFace,
    fontSize: titleZone ? titleZone.fontPt : typography.titlePt,
    color: pptxThemeColor(palette.title),
    bold: true,
    valign: titleZone && titleZone.valign === 'middle' ? 'middle' : 'top',
    ...(titleZone ? { lineSpacing: pptxZoneSpacingPt(titleZone) } : {}),
  })

  const content = zones.content
  if (content === null) return
  const rect = rectOf(content.zone)
  if (content.kind === 'metrics') {
    const cards = masterMetricCardsPt(content.zone)
    slide.metrics!.forEach((metric, metricIndex) => {
      for (const field of ['label', 'value'] as const) {
        const box = cards[metricIndex][field]
        const zoneFit = field === 'label' ? slideFit?.metric_label : slideFit?.metric_value
        deckSlide.addText(metric[field], {
          objectName: `metric-${metricIndex}-${field}`,
          x: box.x / 72,
          y: box.y / 72,
          w: box.w / 72,
          h: box.h / 72,
          margin: 0,
          fit: 'none',
          fontFace: bodyFace,
          fontSize: zoneFit
            ? zoneFit.fontPt
            : field === 'label'
              ? typography.bodyPt
              : typography.coverTitlePt,
          color: pptxThemeColor(field === 'label' ? palette.body : palette.accent),
          valign: zoneFit && zoneFit.valign === 'middle' ? 'middle' : 'top',
          ...(zoneFit ? { lineSpacing: pptxZoneSpacingPt(zoneFit) } : {}),
        })
      }
    })
    return
  }
  if (content.kind === 'table') {
    const split = slide.layout === 'split'
    const rows = split ? splitTableRows(slide) : slide.rows!
    const headers = split ? null : slide.headers!
    const geometry = masterTableGeometry(content.zone, rows.length + (headers === null ? 0 : 1))
    const cellSpacing = cellZone ? { lineSpacing: pptxZoneSpacingPt(cellZone) } : {}
    const columns = headers === null ? 2 : headers.length
    deckSlide.addTable(
      [
        ...(headers === null
          ? []
          : [
              headers.map((text) => ({
                text,
                options: {
                  bold: true,
                  color: pptxThemeColor(palette.background),
                  fill: pptxThemeColor(palette.title),
                  ...cellSpacing,
                },
              })),
            ]),
        ...rows.map((row) => row.map((text) => ({ text, options: { ...cellSpacing } }))),
      ],
      {
        x: rect.x,
        y: rect.y,
        w: rect.w,
        h: rect.h,
        colW: Array.from({ length: columns }, () => rect.w / columns),
        rowH: geometry.rowHeightPt / 72,
        autoPage: false,
        margin: geometry.cellPaddingPt,
        border: {
          type: 'solid',
          pt: geometry.borderPt,
          color: pptxThemeColor(palette.figureFrameBorder),
        },
        fontFace: bodyFace,
        fontSize: cellZone ? cellZone.fontPt : PRESENTATION_TABLE_CELL_PT,
        color: pptxThemeColor(palette.body),
        valign: cellZone && cellZone.valign === 'middle' ? 'middle' : 'top',
      }
    )
    return
  }
  if (slide.layout === 'figure' && slide.figure !== undefined) {
    const marker = presentationFigureMarker(slide.figure)
    const captionIn = slide.body !== undefined ? 34 / 72 : 0
    if (figure !== undefined) {
      deckSlide.addImage({
        data: `${figure.mime};base64,${figure.base64}`,
        x: rect.x,
        y: rect.y,
        w: rect.w,
        h: rect.h - captionIn,
        sizing: { type: 'contain', w: rect.w, h: rect.h - captionIn },
        altText: marker,
      })
      altMarkers.set(index, marker)
    } else {
      deckSlide.addText(`Figure unavailable: ${marker}`, {
        x: rect.x,
        y: rect.y,
        w: rect.w,
        h: rect.h - captionIn,
        margin: 0,
        fit: 'none',
        fontFace: bodyFace,
        fontSize: typography.bodyPt,
        color: pptxThemeColor(palette.muted),
        italic: true,
        align: 'center',
        valign: 'middle',
      })
    }
    if (slide.body !== undefined) {
      deckSlide.addText(slide.body, {
        x: rect.x,
        y: rect.y + rect.h - captionIn,
        w: rect.w,
        h: captionIn,
        margin: 0,
        fit: 'none',
        fontFace: bodyFace,
        fontSize: typography.captionPt,
        color: pptxThemeColor(palette.muted),
        valign: 'bottom',
      })
    }
    return
  }
  const segments: PptxTextSegment[] = []
  if (slide.body !== undefined) {
    segments.push({
      text: slide.body,
      options: {
        fontSize: bodyZone
          ? bodyZone.fontPt
          : slide.layout === 'title'
            ? typography.coverSubtitlePt
            : typography.bodyPt,
        color: pptxThemeColor(slide.layout === 'title' ? palette.muted : palette.body),
        breakLine: true,
      },
    })
  }
  for (const bullet of slide.bullets ?? []) {
    segments.push({
      text: bullet,
      options: {
        bullet: { indent: 24 },
        fontSize: bodyZone ? bodyZone.fontPt : typography.bulletPt,
        color: pptxThemeColor(palette.body),
        paraSpaceAfter: 8,
        breakLine: true,
      },
    })
  }
  if (segments.length === 0) return
  deckSlide.addText(segments, {
    placeholder: 'body',
    ...rect,
    margin: 0,
    fit: 'none',
    fontFace: bodyFace,
    valign: bodyZone && bodyZone.valign === 'middle' ? 'middle' : 'top',
    ...(bodyZone ? { lineSpacing: pptxZoneSpacingPt(bodyZone) } : {}),
  })
}

/**
 * Slide i of the deck is built from spec.slides[i] in a plain forEach — the array index is
 * the OOXML slide identity and is never reordered (index-consistency rule, S7 contract).
 * SVG figures require PowerPoint 2016+; S4 wiring can pin the loader to 'png' format for
 * older-viewer tenants without touching this file.
 */
function buildPptxDeck(
  spec: PresentationSpec,
  figures: Map<number, ResolvedFigure>,
  PptxGen: PptxDeckConstructor,
  theme: PresentationTheme,
  plan?: PresentationFitPlan | null,
  master?: PresentationMasterDeck | null
): { pptx: PptxDeckHandle; altMarkers: Map<number, string> } {
  const pptx = new PptxGen()
  const regions = pptxRegions(theme)
  const layoutName = pptxLayoutName(theme)
  pptx.defineLayout({ name: layoutName, width: regions.widthIn, height: regions.heightIn })
  pptx.layout = layoutName
  const brand = brandBoxes(theme)
  const palette = theme.palette
  const typography = theme.typography
  const altMarkers = new Map<number, string>()

  spec.slides.forEach((slide, index) => {
    const deckSlide = pptx.addSlide()
    if (slide.notes !== undefined) deckSlide.addNotes(slide.notes)
    // Master deck: background raster + zone boxes. `master` null ⇒ every line below is unchanged.
    if (master !== undefined && master !== null) {
      buildMasterPptxSlide(
        deckSlide,
        slide,
        index,
        master,
        theme,
        plan?.[index] ?? null,
        figures.get(index),
        altMarkers
      )
      return
    }
    const cover = slide.layout === 'title'
    const coverBoxes = cover ? titleBoxes(theme) : null
    const table = slide.layout === 'table' ? tableBoxes(theme, slide.rows!.length) : null
    const figureBox =
      slide.layout === 'figure' ? figureBoxes(theme, slide.body !== undefined) : null
    const metrics = slide.layout === 'metrics' ? metricsBoxes(theme) : null
    const bullets = slide.layout === 'bullets' ? bulletsBoxes(theme) : null
    const splitRows = slide.layout === 'split' ? splitTableRows(slide) : null
    const split = splitRows ? tableBoxes(theme, splitRows.length - 1) : null
    const fixedTitle =
      table?.title ??
      metrics?.title ??
      figureBox?.title ??
      coverBoxes?.title ??
      bullets?.title ??
      split?.title
    const pointsPerInch = theme.geometry.pointsPerInch
    // Fit mode: the SAME resolved numbers the print HTML carries for this slide index. A null plan
    // (no `fit` block, or `mode: 'fixed'`) leaves every value below at today's typography.
    const slideFit = plan?.[index] ?? null
    const titleZone = slideFit?.title
    const bodyZone = slideFit?.body
    const cellZone = slideFit?.table_cell
    deckSlide.addText(slide.title, {
      placeholder: 'title',
      x: fixedTitle ? fixedTitle.x / pointsPerInch : regions.paddingIn,
      y: fixedTitle
        ? fixedTitle.y / pointsPerInch
        : cover
          ? regions.heightIn * 0.4
          : regions.paddingIn,
      w: fixedTitle ? fixedTitle.w / pointsPerInch : regions.contentWidthIn,
      h: fixedTitle ? fixedTitle.h / pointsPerInch : cover ? 1.6 : 1.0,
      ...(fixedTitle ? { margin: 0, fit: 'none' as const } : {}),
      fontFace: typography.pptxHeadingFontFace,
      fontSize: titleZone ? titleZone.fontPt : cover ? typography.coverTitlePt : typography.titlePt,
      color: pptxThemeColor(palette.title),
      bold: true,
      valign: titleZone
        ? titleZone.valign === 'middle'
          ? 'middle'
          : cover
            ? 'middle'
            : 'top'
        : cover
          ? 'middle'
          : 'top',
      ...(titleZone
        ? { lineSpacing: pptxZoneSpacingPt(titleZone) }
        : bullets || split
          ? { lineSpacing: typography.titlePt * 1.15 }
          : {}),
    })

    if (metrics !== null) {
      slide.metrics!.forEach((metric, metricIndex) => {
        for (const field of ['label', 'value'] as const) {
          const box = metrics.cards[metricIndex][field]
          const zone = field === 'label' ? slideFit?.metric_label : slideFit?.metric_value
          deckSlide.addText(metric[field], {
            objectName: `metric-${metricIndex}-${field}`,
            x: box.x / pointsPerInch,
            y: box.y / pointsPerInch,
            w: box.w / pointsPerInch,
            h: box.h / pointsPerInch,
            margin: 0,
            fit: 'none',
            fontFace: typography.pptxFontFace,
            fontSize: zone
              ? zone.fontPt
              : field === 'label'
                ? typography.bodyPt
                : typography.coverTitlePt,
            color: pptxThemeColor(field === 'label' ? palette.body : palette.accent),
            valign: zone && zone.valign === 'middle' ? 'middle' : 'top',
            ...(zone ? { lineSpacing: pptxZoneSpacingPt(zone) } : {}),
          })
        }
      })
    } else if (table !== null) {
      const cellSpacing = cellZone ? { lineSpacing: pptxZoneSpacingPt(cellZone) } : {}
      const header: PptxTableCell[] = slide.headers!.map((text) => ({
        text,
        options: {
          bold: true,
          color: pptxThemeColor(palette.background),
          fill: pptxThemeColor(palette.title),
          ...cellSpacing,
        },
      }))
      deckSlide.addTable(
        [
          header,
          ...slide.rows!.map((row) => row.map((text) => ({ text, options: { ...cellSpacing } }))),
        ],
        {
          x: table.content.x / pointsPerInch,
          y: table.content.y / pointsPerInch,
          w: table.content.w / pointsPerInch,
          h: ((slide.rows!.length + 1) * table.rowHeightPt) / pointsPerInch,
          colW: slide.headers!.map(() => table.content.w / slide.headers!.length / pointsPerInch),
          rowH: table.rowHeightPt / pointsPerInch,
          autoPage: false,
          margin: table.cellPaddingPt,
          border: {
            type: 'solid',
            pt: table.borderPt,
            color: pptxThemeColor(palette.figureFrameBorder),
          },
          fontFace: typography.pptxFontFace,
          fontSize: cellZone ? cellZone.fontPt : table.fontPt,
          color: pptxThemeColor(palette.body),
          valign: cellZone && cellZone.valign === 'middle' ? 'middle' : 'top',
        }
      )
    } else if (split !== null && splitRows !== null) {
      // Native OOXML table (editable per ppw-501 §A editability boundary): left pane = body
      // lines, right pane = bullets, rectangular rows of max(|left|,|right|) — the same two
      // panes the PDF column projection renders, one layout source across exports.
      const halfColumn = split.content.w / 2 / pointsPerInch
      deckSlide.addTable(
        splitRows.map((row) =>
          row.map((text) => ({
            text,
            options: {
              lineSpacing: cellZone ? pptxZoneSpacingPt(cellZone) : split.fontPt * 1.2,
            },
          }))
        ),
        {
          x: split.content.x / pointsPerInch,
          y: split.content.y / pointsPerInch,
          w: split.content.w / pointsPerInch,
          h: (splitRows.length * split.rowHeightPt) / pointsPerInch,
          rowH: split.rowHeightPt / pointsPerInch,
          autoPage: false,
          margin: split.cellPaddingPt,
          colW: [halfColumn, halfColumn],
          border: {
            type: 'solid',
            pt: split.borderPt,
            color: pptxThemeColor(palette.figureFrameBorder),
          },
          fontFace: typography.pptxFontFace,
          fontSize: cellZone ? cellZone.fontPt : split.fontPt,
          color: pptxThemeColor(palette.body),
          valign: cellZone && cellZone.valign === 'middle' ? 'middle' : 'top',
        }
      )
    } else if (slide.layout === 'figure' && slide.figure !== undefined) {
      const figure = figures.get(index)
      const marker = presentationFigureMarker(slide.figure)
      const boxes = figureBoxes(theme, slide.body !== undefined)
      if (figure !== undefined) {
        deckSlide.addImage({
          data: `${figure.mime};base64,${figure.base64}`,
          x: boxes.figure.x / pointsPerInch,
          y: boxes.figure.y / pointsPerInch,
          w: boxes.figure.w / pointsPerInch,
          h: boxes.figure.h / pointsPerInch,
          sizing: {
            type: 'contain',
            w: boxes.figure.w / pointsPerInch,
            h: boxes.figure.h / pointsPerInch,
          },
          altText: marker,
        })
        altMarkers.set(index, marker)
      } else {
        deckSlide.addText(`Figure unavailable: ${marker}`, {
          x: boxes.figure.x / pointsPerInch,
          y: boxes.figure.y / pointsPerInch,
          w: boxes.figure.w / pointsPerInch,
          h: boxes.figure.h / pointsPerInch,
          margin: 0,
          fit: 'none',
          fontFace: typography.pptxFontFace,
          fontSize: typography.bodyPt,
          color: pptxThemeColor(palette.muted),
          italic: true,
          align: 'center',
          valign: 'middle',
        })
      }
      if (slide.body !== undefined) {
        deckSlide.addText(slide.body, {
          x: boxes.caption.x / pointsPerInch,
          y: boxes.caption.y / pointsPerInch,
          w: boxes.caption.w / pointsPerInch,
          h: boxes.caption.h / pointsPerInch,
          margin: 0,
          fit: 'none',
          fontFace: typography.pptxFontFace,
          fontSize: typography.captionPt,
          color: pptxThemeColor(palette.muted),
          valign: 'bottom',
        })
      }
    } else if (bullets !== null) {
      const segments: PptxTextSegment[] = []
      const paragraphs = [
        ...(slide.body === undefined ? [] : [{ text: slide.body, bullet: false }]),
        ...slide.bullets!.map((text) => ({ text, bullet: true })),
      ]
      paragraphs.forEach((paragraph) => {
        const lines = paragraph.text.split('\n')
        lines.forEach((text, lineIndex) => {
          segments.push({
            text,
            options: {
              ...(paragraph.bullet && lineIndex === 0
                ? { bullet: { indent: bullets.indentPt } }
                : {}),
              softBreakBefore: lineIndex > 0,
              breakLine: lineIndex === lines.length - 1,
              fontSize: bodyZone
                ? bodyZone.fontPt
                : paragraph.bullet
                  ? typography.bulletPt
                  : typography.bodyPt,
              color: pptxThemeColor(palette.body),
              paraSpaceAfter: paragraph.bullet ? bullets.bulletGapPt : bullets.bodyGapPt,
            },
          })
        })
      })
      deckSlide.addText(segments, {
        placeholder: 'body',
        x: bullets.content.x / pointsPerInch,
        y: bullets.content.y / pointsPerInch,
        w: bullets.content.w / pointsPerInch,
        h: bullets.content.h / pointsPerInch,
        margin: 0,
        fit: 'none',
        fontFace: typography.pptxFontFace,
        lineSpacing: bodyZone
          ? pptxZoneSpacingPt(bodyZone)
          : typography.bodyPt * bullets.lineHeight,
        valign: bodyZone && bodyZone.valign === 'middle' ? 'middle' : 'top',
      })
    } else {
      const segments: PptxTextSegment[] = []
      if (slide.body !== undefined) {
        segments.push({
          text: slide.body,
          options: {
            fontSize: bodyZone
              ? bodyZone.fontPt
              : cover
                ? typography.coverSubtitlePt
                : typography.bodyPt,
            color: pptxThemeColor(cover ? palette.muted : palette.body),
          },
        })
      }
      if (slide.bullets !== undefined) {
        for (const bullet of slide.bullets) {
          segments.push({
            text: bullet,
            options: {
              bullet: true,
              fontSize: bodyZone ? bodyZone.fontPt : typography.bulletPt,
              color: pptxThemeColor(palette.body),
              paraSpaceAfter: 6,
            },
          })
        }
      }
      if (segments.length > 0) {
        deckSlide.addText(segments, {
          placeholder: 'body',
          x: coverBoxes ? coverBoxes.body.x / pointsPerInch : regions.paddingIn,
          y: coverBoxes ? coverBoxes.body.y / pointsPerInch : regions.contentTopIn,
          w: coverBoxes ? coverBoxes.body.w / pointsPerInch : regions.contentWidthIn,
          h: coverBoxes ? coverBoxes.body.h / pointsPerInch : regions.contentHeightIn,
          ...(coverBoxes ? { margin: 0, fit: 'none' as const } : {}),
          fontFace: typography.pptxFontFace,
          valign: bodyZone && bodyZone.valign === 'middle' ? 'middle' : cover ? 'middle' : 'top',
          ...(bodyZone ? { lineSpacing: pptxZoneSpacingPt(bodyZone) } : {}),
        })
      }
    }

    // Template logo and footer: the same boxes the print HTML uses.
    if (theme.logo !== null && brand.logo !== null) {
      deckSlide.addImage({
        data: `${theme.logo.mime};base64,${theme.logo.base64}`,
        x: brand.logo.x / pointsPerInch,
        y: brand.logo.y / pointsPerInch,
        w: brand.logo.w / pointsPerInch,
        h: brand.logo.h / pointsPerInch,
        altText: PRESENTATION_TEMPLATE_LOGO_ALT_TEXT,
      })
    }
    if (theme.footerText !== null) {
      deckSlide.addText(theme.footerText, {
        objectName: PRESENTATION_TEMPLATE_FOOTER_OBJECT_NAME,
        x: brand.footer.x / pointsPerInch,
        y: brand.footer.y / pointsPerInch,
        w: brand.footer.w / pointsPerInch,
        h: brand.footer.h / pointsPerInch,
        margin: 0,
        fit: 'none',
        fontFace: typography.pptxFontFace,
        fontSize: brand.footer.fontPt,
        color: pptxThemeColor(palette.muted),
        valign: 'middle',
      })
    }
  })

  return { pptx, altMarkers }
}

// ---------------------------------------------------------------------------
// OOXML ZIP container read (self-contained; no zip dependency in the repo)
// ---------------------------------------------------------------------------

const ZIP_EOCD_SIGNATURE = 0x06054b50
const ZIP_CENTRAL_SIGNATURE = 0x02014b50
const ZIP_LOCAL_SIGNATURE = 0x04034b50
const ZIP64_SENTINEL_32 = 0xffffffff

/**
 * OOXML containers are ZIPs. The repo carries no ZIP reader (archiver ^7.0.1 writes only —
 * scouted), so the central directory is parsed directly and DEFLATE entries go through
 * node:zlib.inflateRawSync: zero new dependencies, aligned with the S6 docx decision. Zip64
 * never occurs in pptxgenjs output and is rejected explicitly. Only .xml/.rels entries are
 * decoded; media stays untouched.
 */
export function readPptxEntries(archive: Buffer): Record<string, string> {
  const fail = (message: string, details: Record<string, unknown> = {}): never => {
    throw new PresentationRenderError('VALIDATION_FAILED', message, {
      validator: 'pptx-zip-container',
      ...details,
    })
  }
  if (archive.length < 22) fail('pptx container is shorter than an EOCD record')
  let eocd = -1
  const scanFloor = Math.max(0, archive.length - 22 - 0xffff)
  for (let probe = archive.length - 22; probe >= scanFloor; probe--) {
    if (archive.readUInt32LE(probe) === ZIP_EOCD_SIGNATURE) {
      eocd = probe
      break
    }
  }
  if (eocd === -1) fail('pptx container has no EOCD record (not a ZIP)')
  const entryCount = archive.readUInt16LE(eocd + 10)
  const centralOffset = archive.readUInt32LE(eocd + 16)
  if (centralOffset === ZIP64_SENTINEL_32 || entryCount === 0xffff) {
    fail('zip64 containers are not supported by the pptx OOXML validator')
  }

  const entries: Record<string, string> = {}
  let cursor = centralOffset
  for (let i = 0; i < entryCount; i++) {
    if (archive.readUInt32LE(cursor) !== ZIP_CENTRAL_SIGNATURE) {
      fail('pptx central directory record has a bad signature', { entry: i })
    }
    const method = archive.readUInt16LE(cursor + 10)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const nameLength = archive.readUInt16LE(cursor + 28)
    const extraLength = archive.readUInt16LE(cursor + 30)
    const commentLength = archive.readUInt16LE(cursor + 32)
    const localOffset = archive.readUInt32LE(cursor + 42)
    const name = archive.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength

    if (!name.endsWith('.xml') && !name.endsWith('.rels')) continue
    if (archive.readUInt32LE(localOffset) !== ZIP_LOCAL_SIGNATURE) {
      fail('pptx local file header has a bad signature', { entry: name })
    }
    const localNameLength = archive.readUInt16LE(localOffset + 26)
    const localExtraLength = archive.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const raw = archive.subarray(dataStart, dataStart + compressedSize)
    if (method === 0) {
      entries[name] = raw.toString('utf8')
    } else if (method === 8) {
      entries[name] = inflateRawSync(raw).toString('utf8')
    } else {
      fail('pptx entry uses an unsupported compression method', { entry: name, method })
    }
  }
  return entries
}

// ---------------------------------------------------------------------------
// renderer adapters
// ---------------------------------------------------------------------------

function assertPresentationOutputSize(buffer: Buffer, format: OutputFormat): void {
  if (buffer.length > PRESENTATION_MAX_OUTPUT_BYTES) {
    throw new ArtifactError(
      'PAYLOAD_LIMIT',
      `presentation ${format} exceeded the render output ceiling`,
      {
        size_bytes: buffer.length,
        limit_bytes: PRESENTATION_MAX_OUTPUT_BYTES,
      }
    )
  }
}

/** The slides whose settled print layout leaves its fixed boxes or the slide (0-based). */
async function measureSettledDeckFit(page: Page, onlyIndices: number[] | null): Promise<number[]> {
  await page.waitForFunction(
    async () => {
      const document = (
        globalThis as unknown as {
          document: { fonts: { ready: Promise<unknown> } }
        }
      ).document
      await document.fonts.ready
      return true
    },
    undefined,
    { timeout: PRESENTATION_RENDER_TIMEOUT_MS }
  )
  // Fixed-size slides must refuse clipping, including nested text and negative overflow
  // from centered cover content. Inline callbacks also survive browser serialization.
  const overflowingSlideIndices = await page.evaluate((onlyIndices: number[] | null) => {
    type Bounds = { left: number; top: number; right: number; bottom: number }
    type Element = {
      clientWidth: number
      scrollWidth: number
      clientHeight: number
      scrollHeight: number
      getBoundingClientRect(): Bounds
      getAttribute(name: string): string | null
      querySelectorAll(selector: string): ArrayLike<Element>
    }
    const document = (
      globalThis as unknown as {
        document: { querySelectorAll(selector: string): ArrayLike<Element> }
      }
    ).document
    return Array.from(document.querySelectorAll('section[data-slide-index]'))
      .filter((slide) => {
        if (onlyIndices && !onlyIndices.includes(Number(slide.getAttribute('data-slide-index'))))
          return false
        const bounds = slide.getBoundingClientRect()
        return (
          slide.scrollWidth > slide.clientWidth + 1 ||
          slide.scrollHeight > slide.clientHeight + 1 ||
          Array.from(slide.querySelectorAll('*')).some((element) => {
            const content = element.getBoundingClientRect()
            return (
              element.scrollWidth > element.clientWidth + 1 ||
              element.scrollHeight > element.clientHeight + 1 ||
              content.left < bounds.left - 1 ||
              content.top < bounds.top - 1 ||
              content.right > bounds.right + 1 ||
              content.bottom > bounds.bottom + 1
            )
          })
        )
      })
      .map((slide) => Number(slide.getAttribute('data-slide-index')))
  }, onlyIndices)
  return overflowingSlideIndices
}

async function assertSettledDeckFit(page: Page, onlyIndices: number[] | null): Promise<void> {
  const overflowingSlideIndices = await measureSettledDeckFit(page, onlyIndices)
  if (overflowingSlideIndices.length > 0) {
    const slideNumbers = overflowingSlideIndices.map((index) => index + 1)
    throw new PresentationRenderError(
      'VALIDATION_FAILED',
      `Slides ${slideNumbers.join(', ')} exceed the slide bounds. Split content across more slides or shorten the source text.`,
      {
        validator: 'settled-print-dom-fit',
        overflowing_slide_indices: overflowingSlideIndices,
        overflowing_slide_numbers: slideNumbers,
        overflowing_slide_paths: overflowingSlideIndices.map((index) => `slides.${index}`),
      }
    )
  }
}

/**
 * The fit check of both exports, without producing a file: for each deck the 0-based indices of
 * the slides that do not fit this theme. It is the same settled print measurement `renderPresentationPdf`
 * and the PPTX export refuse on, so a deck that passes here is not refused there for its layout.
 * One browser for all decks; figures are not loaded (a figure sits in a fixed box either way).
 *
 * `fit` (optional third parameter) carries the template's resolved fit bounds — the value
 * `resolveTemplateFit(record)` returns. Null/undefined or `mode: 'fixed'` measures EXACTLY as
 * before (byte-identity guard: no plan is computed, no markup changes). With `mode: 'fit'` the
 * deck is first resolved to its per-zone sizes in the same browser pass and re-measured at those
 * sizes, so a capacity probe measured with wider bounds reports the capacity the deck will really
 * render with — including the shrink towards `min_font_pt`, and never below it.
 */
export async function measurePresentationFit(
  specs: readonly PresentationSpec[],
  theme: PresentationTheme,
  fit?: ResolvedTemplateFit | null
): Promise<number[][]> {
  if (specs.length === 0) return []
  const effectiveFit = (fit ?? theme.fit ?? null) as ResolvedTemplateFit | null
  const fitting = effectiveFit !== null && effectiveFit.mode === 'fit' ? effectiveFit : null
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  try {
    const context = await browser.newContext({ viewport: viewportPx(theme) })
    const page = await context.newPage()
    page.setDefaultTimeout(PRESENTATION_RENDER_TIMEOUT_MS)
    await page.emulateMedia({ media: 'print' })
    const results: number[][] = []
    for (const spec of specs) {
      await page.setContent(buildDeckHtml(spec, new Map(), theme), { waitUntil: 'load' })
      if (fitting !== null) {
        const plan = await measureDeckFitPlan(page, fitting, spec.slides.length)
        await page.setContent(buildDeckHtml(spec, new Map(), theme, plan), { waitUntil: 'load' })
      }
      results.push(await measureSettledDeckFit(page, null))
    }
    return results
  } finally {
    await browser.close()
  }
}

/**
 * Fixed title/content, split, table, metric and figure regions need measured fit before PPTX
 * export. Returns the resolved fit plan — `null` unless the theme's template opted into
 * `fit.mode === 'fit'` — so the OOXML below is written with exactly the sizes this measurement
 * used, and one browser pass resolves the whole deck (never one launch per zone or per slide).
 */
async function measurePptxFixedTextFit(
  spec: PresentationSpec,
  theme: PresentationTheme,
  master?: PresentationMasterDeck | null
): Promise<PresentationFitPlan | null> {
  const indices = spec.slides.flatMap((slide, index) =>
    slide.layout === 'title' ||
    slide.layout === 'bullets' ||
    slide.layout === 'split' ||
    slide.layout === 'table' ||
    slide.layout === 'metrics' ||
    slide.layout === 'figure'
      ? [index]
      : []
  )
  if (indices.length === 0) return null
  const resolved = theme.fit ?? null
  const fitting = resolved !== null && resolved.mode === 'fit' ? resolved : null
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  try {
    const context = await browser.newContext({
      viewport: viewportPx(theme),
    })
    const page = await context.newPage()
    page.setDefaultTimeout(PRESENTATION_RENDER_TIMEOUT_MS)
    await page.emulateMedia({ media: 'print' })
    await page.setContent(buildDeckHtml(spec, new Map(), theme, null, master), {
      waitUntil: 'load',
    })
    let plan: PresentationFitPlan | null = null
    if (fitting !== null) {
      plan = await measureDeckFitPlan(page, fitting, spec.slides.length)
      await page.setContent(buildDeckHtml(spec, new Map(), theme, plan, master), {
        waitUntil: 'load',
      })
    }
    await assertSettledDeckFit(page, indices)
    return plan
  } finally {
    await browser.close()
  }
}

async function renderPresentationPdf(
  input: RenderInput,
  deps: PresentationRendererDeps
): Promise<RenderedBytes> {
  const spec = parsePresentationSpec(input.sourceJson)
  if (spec.output_capability || spec.slides.some((slide) => slide.native) || (input as RenderInput & { native?: PresentationNativeTemplate }).native) {
    const pptx = await renderPresentationPptx({ ...input, format: 'pptx' }, deps)
    const url = await deps.gotenbergUrl?.(input.tenantId) ?? NATIVE_PRESENTATION_GOTENBERG_DEFAULT_URL
    const buffer = await convertNativePresentationPdf(pptx.buffer, url)
    const pageCheck = assertPdfSlidePageCount(buffer, spec.slides.length)
    if (pageCheck.observedPageCount !== spec.slides.length) throw new NativePresentationPdfError()
    return { buffer, mime: PDF_MIME, evidence: {
      renderer: PRESENTATION_PDF_RENDERER_KEY, engine: 'native-pptx-gotenberg-libreoffice',
      slide_count: spec.slides.length, page_count: pageCheck.observedPageCount,
      page_count_check: pageCheck.method, native_template_asset_id: pptx.evidence?.native_template_asset_id,
      native_title_overflow: pptx.evidence?.native_title_overflow,
      output_bytes: buffer.length,
    } }
  }
  const ctx = (deps.contextFor ?? defaultContextFor)(input)
  const theme = await resolveDeckTheme(input, spec, deps)
  const figures = await resolvePresentationFigures(spec, deps.loadFigure, ctx)
  // Master template (kind 'master'): resolve the page rasters FIRST, so a deck that cannot load
  // its background fails loudly here and is never drawn as a data-theme deck instead.
  const master = await resolvePresentationMaster(input, spec, deps)
  let html = buildDeckHtml(spec, figures.byIndex, theme, null, master)
  // Fit mode only: resolve the per-zone sizes in the SAME browser pass, then re-emit the deck with
  // them as inline styles. No `fit` block or `mode: 'fixed'` ⇒ this branch never runs and the HTML
  // string stays byte-identical to the fixture captured before the option existed.
  const resolved = theme.fit ?? null
  const fitting = resolved !== null && resolved.mode === 'fit' ? resolved : null

  // Bounded Chromium — exact launch precedent executePlan.ts:799-802 / WebPageReadService.ts:723-729.
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  try {
    const context = await browser.newContext({
      viewport: viewportPx(theme),
    })
    const page = await context.newPage()
    page.setDefaultTimeout(PRESENTATION_RENDER_TIMEOUT_MS)
    await page.emulateMedia({ media: 'print' })
    await page.setContent(html, { waitUntil: 'load' })
    if (fitting !== null) {
      const plan = await measureDeckFitPlan(page, fitting, spec.slides.length)
      html = buildDeckHtml(spec, figures.byIndex, theme, plan, master)
      await page.setContent(html, { waitUntil: 'load' })
    }
    await assertSettledDeckFit(page, null)
    const printed = await page.pdf({ printBackground: true, preferCSSPageSize: true })
    const buffer = Buffer.from(printed)
    assertPresentationOutputSize(buffer, 'pdf')
    const pageCheck = assertPdfSlidePageCount(buffer, spec.slides.length)
    return {
      buffer,
      mime: PDF_MIME,
      evidence: {
        spec_schema: PRESENTATION_SPEC_SCHEMA,
        renderer: PRESENTATION_PDF_RENDERER_KEY,
        engine: 'bounded-chromium-html',
        slide_count: spec.slides.length,
        slide_order_invariant: 'section[data-slide-index] == array index',
        page_count: pageCheck.observedPageCount,
        page_count_check: pageCheck.method,
        page_count_precheck: true,
        page_size_pt: `${theme.geometry.widthPt}x${theme.geometry.heightPt}`,
        viewport_px: `${viewportPx(theme).width}x${viewportPx(theme).height}`,
        ...templateEvidence(theme),
        ...(fitting !== null ? { text_fit: 'fit-to-zone' as const } : {}),
        ...(master !== null ? masterEvidence(master) : {}),
        missing_figure_refs: figures.missingMarkers,
        output_bytes: buffer.length,
      },
    }
  } finally {
    await browser.close()
  }
}

async function renderPresentationPptx(
  input: RenderInput,
  deps: PresentationRendererDeps
): Promise<RenderedBytes> {
  const spec = parsePresentationSpec(input.sourceJson)
  const ctx = (deps.contextFor ?? defaultContextFor)(input)
  const native = (input as RenderInput & { native?: PresentationNativeTemplate | null }).native
  if (native || spec.slides.some((slide) => slide.native)) {
    if (!native || spec.slides.some((slide) => !slide.native)) throw new PresentationRenderError('VALIDATION_FAILED', 'The native template or native slide fields are missing; rendering cannot substitute another template.')
    const source = await deps.loadTemplatePage?.(native.pptx_asset_id, ctx, native.pptx_asset_version_id)
    if (!source) throw new PresentationRenderError('MASTER_PAGE_UNAVAILABLE', 'The native PowerPoint template package is unavailable.')
    if (createHash('sha256').update(source.bytes).digest('hex') !== native.sha256) throw new PresentationRenderError('VALIDATION_FAILED', 'The native PowerPoint template package does not match its pinned checksum.')
    const deck: NativePresentationDeck = {
      title: spec.title ?? spec.slides[0]!.title,
      slides: spec.slides.map((slide) => ({ layout: slide.native!.layout, fields: slide.native!.fields,
        ...(slide.native!.continuation_title_overflow ? { continuation_title_overflow: true as const } : {}),
        notes: slide.notes?.trim() || slide.title })),
    }
    const bytes = await writeNativePptx(Buffer.from(source.bytes), native.catalogue, deck)
    const titleOverflow = validateNativePptxDeck(native.catalogue, deck).violations
      .filter((entry) => entry.code === 'continuation_title_overflow')
    assertPresentationOutputSize(bytes, 'pptx')
    return { buffer: bytes, mime: PPTX_MIME, evidence: {
      spec_schema: PRESENTATION_SPEC_SCHEMA, renderer: PRESENTATION_PPTX_RENDERER_KEY,
      engine: 'native-template-real-placeholders', slide_count: spec.slides.length,
      native_template_asset_id: native.pptx_asset_id, template_pin: input.templatePin,
      native_title_overflow: titleOverflow,
      output_capability: spec.output_capability, output_bytes: bytes.length,
    } }
  }
  const theme = await resolveDeckTheme(input, spec, deps)
  const figures = await resolvePresentationFigures(spec, deps.loadFigure, ctx)
  // Master template (kind 'master'): the same resolution the PDF export performs, so both outputs
  // draw one deck on one set of page rasters — and both fail loudly if a raster cannot be read.
  const master = await resolvePresentationMaster(input, spec, deps)
  // The measurement resolves the fit plan; the OOXML below is written with those same numbers, so
  // PDF and PPTX of one deck agree by construction (no PPTX rasteriser exists on this host — the
  // agreement is asserted on the numbers, not on pixels).
  const plan = await measurePptxFixedTextFit(spec, theme, master)
  const deck = buildPptxDeck(
    spec,
    figures.byIndex,
    await loadPptxConstructor(),
    theme,
    plan,
    master
  )
  const written = await deck.pptx.write({ outputType: 'nodebuffer' })
  if (!Buffer.isBuffer(written)) {
    throw new PresentationRenderError(
      'RENDER_FAILED',
      'pptxgenjs returned a non-buffer nodebuffer export'
    )
  }
  assertPresentationOutputSize(written, 'pptx')

  const validation = validatePptxEntries(
    readPptxEntries(written),
    spec,
    deck.altMarkers,
    theme,
    master
  )
  return {
    buffer: written,
    mime: PPTX_MIME,
    evidence: {
      spec_schema: PRESENTATION_SPEC_SCHEMA,
      renderer: PRESENTATION_PPTX_RENDERER_KEY,
      engine: 'pptxgenjs-native-ooxml',
      layout: `${theme.aspectRatio} (${theme.geometry.widthPt}x${theme.geometry.heightPt} pt)`,
      ...templateEvidence(theme),
      ...(master !== null ? masterEvidence(master) : {}),
      slide_count: spec.slides.length,
      ooxml_slide_count: validation.slideCount,
      ooxml_slide_order: validation.slidePaths,
      slide_order_invariant: 'sldIdLst order resolved through presentation rels == array index',
      title_sequence_verified: true,
      title_sequence: validation.titles,
      alt_text_markers: validation.altTextMarkers,
      validator: 'ooxml-reverse-parse (node:zlib zip container + fast-xml-parser)',
      missing_figure_refs: figures.missingMarkers,
      output_bytes: written.length,
    },
  }
}

export function createPresentationAdapters(deps: PresentationRendererDeps): RendererAdapter[] {
  return [
    {
      key: PRESENTATION_PDF_RENDERER_KEY,
      supports(type: ArtifactType, format: OutputFormat): boolean {
        return type === 'presentation' && format === 'pdf'
      },
      render(input: RenderInput): Promise<RenderedBytes> {
        return renderPresentationPdf(input, deps)
      },
    },
    {
      key: PRESENTATION_PPTX_RENDERER_KEY,
      supports(type: ArtifactType, format: OutputFormat): boolean {
        return type === 'presentation' && format === 'pptx'
      },
      render(input: RenderInput): Promise<RenderedBytes> {
        return renderPresentationPptx(input, deps)
      },
    },
  ]
}

const sharedAdapters = createPresentationAdapters(sharedDeps)

/** Named singletons for the S4 renderer registry (import + registerRenderer; no cycle to registry.ts). */
export const presentationPdfRenderer: RendererAdapter = sharedAdapters[0]
export const presentationPptxRenderer: RendererAdapter = sharedAdapters[1]
