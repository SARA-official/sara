/**
 * Master intake: turn an uploaded template PDF (and optionally its matching .pptx) into the
 * `master` block of a presentation template record.
 *
 * The PDF is the VISUAL truth: every page is rasterised to PNG at a fixed dpi and stored as an
 * ordinary DAM asset of this tenant and user, and one page becomes the background of the slides
 * that use it. The .pptx is the optional EXACT data: slide size, theme colours/fonts and the
 * placeholder boxes per layout, which pre-fill the zones a slide may write into. Without a .pptx
 * the zones are proposed from the rasterised page instead (`./masterZones`, a sibling lane).
 *
 * Two boundaries hold here and are the reason this file exists rather than a shortcut:
 *  - bytes are read and written through AssetService only (`getById` + `readPersistedVersion` for
 *    the read, `createGeneratedAssetFromBuffer` for the write). No service-role storage client and
 *    no second asset write path — AGENTS rule 8.
 *  - page count, file size and raster resolution stay inside named limits, refused with a plain
 *    German sentence and a stable code, because an unbounded PDF turns into unbounded storage and
 *    unbounded render work later.
 *
 * Zones come back `confirmed: false`: a person approves them in the editor, and until then the
 * template must not render or become the process default (`masterTemplateProblem`).
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { XMLParser } from 'fast-xml-parser'

import { assetService } from '../../services/AssetService'
import type { PreparedObjectMailboxAccess } from '../../services/prepared-metadata/PreparedObjectReadService'
import type { PresentationSlideLayout } from '../render/presentationSpec'
import type {
  PresentationMaster,
  PresentationMasterPage,
  PresentationMasterZone,
} from './presentationTemplate'
import { proposeMasterZones } from './masterZones'
import { openTemplatePackage } from './templateZip'

// ---------------------------------------------------------------------------
// limits — each one names the damage it prevents
// ---------------------------------------------------------------------------

/**
 * 50 MB of PDF. A master is a handful of slide-sized pages; past this the rasterisation and the
 * DAM writes stop being a settings action and start being a storage incident.
 */
export const MASTER_PDF_MAX_BYTES = 50 * 1024 * 1024

/**
 * 30 pages. One page is the background of the layouts it serves and a deck uses six layouts, so 30
 * pages is already far more than a template can present — and every page is a stored PNG asset.
 */
export const MASTER_PDF_MAX_PAGES = 30

/**
 * 150 dpi. Enough that a full-screen slide stays sharp at 1080p (a 13.33 in page is 2000 px wide)
 * without the quadrupled PNG size and render memory a 300 dpi raster would cost.
 */
export const MASTER_RASTER_DPI = 150

/** The host's poppler tools. Absolute paths: no shell, no PATH search, no argument injection. */
export const MASTER_PDFINFO_BIN = '/usr/bin/pdfinfo'
export const MASTER_PDFTOPPM_BIN = '/usr/bin/pdftoppm'

export type MasterIntakeErrorCode =
  | 'MASTER_PDF_NOT_FOUND'
  | 'MASTER_PDF_TOO_LARGE'
  | 'MASTER_PDF_TOO_MANY_PAGES'
  | 'MASTER_PDF_NOT_READABLE'
  | 'MASTER_PDF_RASTER_FAILED'
  | 'MASTER_PPTX_NOT_FOUND'
  | 'MASTER_PPTX_NOT_READABLE'

/** Every message is one plain German sentence: it is shown to the person who uploaded the file. */
export class MasterIntakeError extends Error {
  readonly code: MasterIntakeErrorCode
  readonly details?: Record<string, unknown>

  constructor(code: MasterIntakeErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'MasterIntakeError'
    this.code = code
    this.details = details
  }
}

// ---------------------------------------------------------------------------
// injected seams (the defaults are the real AssetService and the real host tools)
// ---------------------------------------------------------------------------

export interface MasterIntakeAssetReader {
  (input: {
    tenantId: string
    userId: string
    assetId: string
    assetVersionId?: string
    mailboxAccess?: PreparedObjectMailboxAccess
  }): Promise<{
    bytes: Buffer
    filename: string | null
    mime: string | null
    asset_version_id?: string
  } | null>
}

export interface MasterIntakeAssetWriter {
  (input: {
    tenantId: string
    userId: string
    filename: string
    mime: string
    bytes: Buffer
    title: string
    description: string
    readOnly?: boolean
  }): Promise<{ asset_id: string; asset_version_id?: string }>
}

export interface MasterIntakeDeps {
  readAsset?: MasterIntakeAssetReader
  /** Resolved for the authenticated actor by the route; absent scope must never become tenant-wide. */
  mailboxAccess?: PreparedObjectMailboxAccess
  writeAsset?: MasterIntakeAssetWriter
  /** Runs a host tool without a shell; the default is `child_process.execFile`. */
  run?: (file: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
  /** Test seam for the temp root; the default is `os.tmpdir()`. */
  tmpRoot?: () => string
  /** Test seam for the zone proposal used when no .pptx was uploaded. */
  proposeZones?: typeof proposeMasterZones
}

export interface MasterIntakeInput {
  pdfAssetId: string
  pptxAssetId: string | null
  /** Filename stem for the page PNGs; falls back to `master`. */
  key?: string | null
}

/** Reads a stored asset's current bytes as the acting user (no service-role bypass). */
export const defaultReadAsset: MasterIntakeAssetReader = async ({ tenantId, assetId, assetVersionId, mailboxAccess }) => {
  type ScopedAsset = {
    mime?: string | null
    filename?: string | null
    original_filename?: string | null
    current_version?: number | null
    versions?: Array<{ id?: string; version_number?: number; filename?: string | null; mime?: string | null }>
  }
  if (!mailboxAccess) {
    console.warn('[MasterIntake] Scoped asset read refused', {
      assetId,
      branch: 'mailbox_access_missing',
    })
    return null
  }
  let asset: ScopedAsset
  try {
    // `getById` is the scoped read: the tenant filter, the deletion filter and the mailbox and
    // work-capture privacy rules all live there, so a file this user may not see is not found.
    asset = (await assetService.getById(tenantId, assetId, {
      mailbox_access: mailboxAccess,
      allow_human_attachment_read: true,
    })) as ScopedAsset
  } catch (error) {
    console.warn('[MasterIntake] Scoped asset lookup did not resolve', {
      assetId,
      branch: 'get_by_id_threw',
      reason: error instanceof Error ? error.name : 'unknown',
    })
    return null
  }
  const selectedVersion = asset?.versions?.find(
    (candidate) => assetVersionId ? candidate.id === assetVersionId : candidate.version_number === asset.current_version
  )
  const version = selectedVersion?.id
  if (!version) {
    console.warn('[MasterIntake] Scoped asset lookup did not resolve', {
      assetId,
      branch: 'current_version_missing',
    })
    return null
  }
  const persisted = await assetService.readPersistedVersion({
    tenantId,
    assetVersionId: version,
  })
  if (!persisted) return null
  return {
    bytes: persisted.bytes,
    filename: selectedVersion?.filename ?? asset.original_filename ?? asset.filename ?? null,
    mime: selectedVersion?.mime ?? asset.mime ?? null,
    asset_version_id: version,
  }
}

/** Writes a generated byte buffer as a DAM asset of this tenant and user. */
export const defaultWriteAsset: MasterIntakeAssetWriter = async (input) => {
  const created = await assetService.createGeneratedAssetFromBuffer({
    tenant_id: input.tenantId,
    owner_id: input.userId,
    actor_id: input.userId,
    filename: input.filename,
    mime: input.mime,
    bytes: input.bytes,
    title: input.title,
    description: input.description,
    ...(input.readOnly ? { read_only: true } : {}),
    audit_source: 'presentation_template_master_intake',
  })
  return { asset_id: created.asset_id, asset_version_id: created.asset_version_id }
}

const defaultRun: NonNullable<MasterIntakeDeps['run']> = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { shell: false, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            Object.assign(error, {
              stdout: String(stdout ?? ''),
              stderr: String(stderr ?? ''),
            })
          )
          return
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      }
    )
  })

// ---------------------------------------------------------------------------
// geometry helpers
// ---------------------------------------------------------------------------

/** One inch in EMU (English Metric Units), the OOXML length unit. */
const EMU_PER_INCH = 914_400
const PT_PER_INCH = 72

/** Rounds to 1/1000 in — below the zone schema's resolution and far below a pixel at 150 dpi. */
function inches(value: number): number {
  return Math.round(value * 1000) / 1000
}

function emuToInches(value: unknown): number | null {
  const parsed =
    typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? inches(parsed / EMU_PER_INCH) : null
}

interface Rectangle {
  x_in: number
  y_in: number
  w_in: number
  h_in: number
}

/**
 * Clips a rectangle into the page and up to the zone schema's 0.1 in floor. The schema rejects a
 * zone outside the page, and an uploaded .pptx routinely carries placeholders that hang over the
 * slide edge — clipping keeps the intake honest about what is writable instead of refusing the
 * whole template over one decorative box.
 */
function clipToPage(zone: Rectangle, page: { w_in: number; h_in: number }): Rectangle {
  const x_in = inches(Math.max(0, Math.min(zone.x_in, page.w_in - 0.1)))
  const y_in = inches(Math.max(0, Math.min(zone.y_in, page.h_in - 0.1)))
  const w_in = inches(Math.max(0.1, Math.min(zone.w_in, page.w_in - x_in)))
  const h_in = inches(Math.max(0.1, Math.min(zone.h_in, page.h_in - y_in)))
  return { x_in, y_in, w_in, h_in }
}

// ---------------------------------------------------------------------------
// pdfinfo / pdftoppm
// ---------------------------------------------------------------------------

export interface PdfInfo {
  pages: number
  /** Page size in inches; null when pdfinfo did not report one. */
  page_size_in: { w_in: number; h_in: number } | null
  encrypted: boolean
}

/**
 * Reads the page count, the page size and the encryption flag out of `pdfinfo`'s plain `Key: Value`
 * output. Asking the same toolchain that rasterises is deliberate: a non-PDF or an encrypted PDF
 * then fails here, before a single page asset is written.
 */
export function parsePdfInfo(stdout: string): PdfInfo {
  const field = (pattern: string): string | null => {
    const match = new RegExp(`^${pattern}:\\s*(.+)$`, 'm').exec(stdout)
    return match ? match[1].trim() : null
  }
  const pages = Number(field('Pages') ?? '0')
  // `Page size:  960 x 540 pts` on a uniform document, `Page    1 size: …` when pages differ.
  const size = field('Page size') ?? field('Page\\s+\\d+\\s+size')
  let page_size_in: PdfInfo['page_size_in'] = null
  if (size !== null) {
    const match = /([0-9]*\.?[0-9]+)\s*x\s*([0-9]*\.?[0-9]+)/.exec(size)
    if (match) {
      page_size_in = {
        w_in: inches(Number(match[1]) / PT_PER_INCH),
        h_in: inches(Number(match[2]) / PT_PER_INCH),
      }
    }
  }
  return {
    pages: Number.isFinite(pages) ? pages : 0,
    page_size_in,
    encrypted: /^yes$/i.test(field('Encrypted') ?? ''),
  }
}

/** `master-01.png` and `master-2.png` both sort by page number, not lexicographically. */
function pageNumber(filename: string): number {
  const match = /-([0-9]+)\.png$/i.exec(filename)
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
}

async function rasterise(
  run: NonNullable<MasterIntakeDeps['run']>,
  pdfPath: string,
  prefix: string,
  outputDir: string
): Promise<Array<{ page_index: number; path: string }>> {
  try {
    // `-png -r <dpi>`: every argument is fixed here, none comes from the uploaded file.
    await run(MASTER_PDFTOPPM_BIN, ['-png', '-r', String(MASTER_RASTER_DPI), pdfPath, prefix])
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? '')
    throw new MasterIntakeError(
      'MASTER_PDF_RASTER_FAILED',
      /encrypt|password/i.test(stderr)
        ? 'Das PDF ist verschlüsselt und kann nicht als Vorlage verwendet werden.'
        : 'Das PDF konnte nicht in Seitenbilder umgewandelt werden.',
      { stderr: stderr.slice(0, 500) }
    )
  }
  // `prefix` is an absolute path; the directory listing holds bare names, so filter on the stem.
  const stem = prefix.slice(prefix.lastIndexOf('/') + 1)
  const written = (await readdir(outputDir)).filter(
    (name) => name.startsWith(`${stem}-`) && name.toLowerCase().endsWith('.png')
  )
  return written
    .sort((left, right) => pageNumber(left) - pageNumber(right))
    .map((name, index) => ({ page_index: index, path: join(outputDir, name) }))
}

// ---------------------------------------------------------------------------
// .pptx reading (slide size, theme, layout placeholders)
// ---------------------------------------------------------------------------

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  // Layout XML is machine-written and carries no text runs; entities stay unexpanded.
  processEntities: false,
  isArray: (name) => name === 'p:sp',
})

function firstNode(node: unknown, path: readonly string[]): unknown {
  let current: unknown = node
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function attribute(node: unknown, name: string): unknown {
  return node !== null && typeof node === 'object'
    ? (node as Record<string, unknown>)[name]
    : undefined
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  return value === undefined || value === null ? [] : [value]
}

interface PptxLayoutPlaceholder extends Rectangle {
  type: string
}

interface PptxLayout {
  name: string | null
  placeholders: PptxLayoutPlaceholder[]
}

export interface PptxMasterData {
  slide_size: { w_in: number; h_in: number } | null
  theme: PresentationMaster['theme']
  layouts: PptxLayout[]
}

/** `p:ph@type` → the zone its text occupies. Everything unmapped is protected by omission. */
const PLACEHOLDER_ZONE_ROLE: Record<
  string,
  { role: PresentationMasterZone['role']; fit_role: PresentationMasterZone['fit_role'] }
> = {
  title: { role: 'title', fit_role: 'title' },
  body: { role: 'body', fit_role: 'body' },
  ctrTitle: { role: 'body', fit_role: 'body' },
  subTitle: { role: 'body', fit_role: 'body' },
  tbl: { role: 'table', fit_role: 'table_cell' },
}

/**
 * Layout name → the slide layouts this page serves. An unmatched name still has to serve
 * something, so it falls back to `bullets`: the layout nearly every deck uses and the one a master
 * record is required to have a page for.
 */
const LAYOUT_NAME_ROLES: Array<{ match: RegExp; roles: readonly PresentationSlideLayout[] }> = [
  { match: /title slide|titelfolie|title only|nur titel|^title$/i, roles: ['title'] },
  { match: /metric|kennzahl|kpi/i, roles: ['metrics'] },
  { match: /table|tabelle/i, roles: ['table'] },
  { match: /comparison|vergleich|two content|zwei inhalte|split/i, roles: ['split'] },
  { match: /picture|bild|chart|diagramm|figure/i, roles: ['figure'] },
  { match: /content|inhalt|bullet|aufzählung|aufzahlung|list|liste|text/i, roles: ['bullets'] },
]

function layoutRolesFromName(name: string | null): PresentationSlideLayout[] {
  if (name === null) return ['bullets']
  for (const entry of LAYOUT_NAME_ROLES) if (entry.match.test(name)) return [...entry.roles]
  return ['bullets']
}

function readTheme(themeXml: unknown): PresentationMaster['theme'] {
  const scheme = firstNode(themeXml, ['a:theme', 'a:themeElements', 'a:clrScheme'])
  const fontScheme = firstNode(themeXml, ['a:theme', 'a:themeElements', 'a:fontScheme'])
  if (scheme === undefined && fontScheme === undefined) return null
  const colours: Record<string, string> = {}
  if (scheme !== null && typeof scheme === 'object') {
    for (const [slot, node] of Object.entries(scheme as Record<string, unknown>)) {
      // `a:srgbClr@val` is the literal colour. `a:sysClr` names a Windows system colour in `@val`
      // (`windowText`) and carries the real value in `@lastClr`, which is what PowerPoint writes
      // back on save — so `sysClr` resolves through `lastClr`.
      const srgb = firstNode(node, ['a:srgbClr', '@_val'])
      const system = firstNode(node, ['a:sysClr', '@_lastClr'])
      const hex = typeof srgb === 'string' ? srgb : typeof system === 'string' ? system : null
      if (hex !== null && /^#?[0-9A-Fa-f]{6}$/.test(hex)) {
        // The key is the colour-scheme SLOT name (`dk1`, `accent1`), not the qualified tag name:
        // a later mapping onto the template palette matches slot names, and `a:` is only the
        // document's namespace prefix.
        colours[slot.replace(/^[A-Za-z0-9_]+:/, '')] = `#${hex.replace(/^#/, '').toUpperCase()}`
      }
    }
  }
  const latin = (kind: 'a:majorFont' | 'a:minorFont'): string | null => {
    const typeface = firstNode(fontScheme, [kind, 'a:latin', '@_typeface'])
    return typeof typeface === 'string' && typeface.trim().length > 0 ? typeface.trim() : null
  }
  return {
    colours: Object.keys(colours).length > 0 ? colours : null,
    heading_font: latin('a:majorFont'),
    body_font: latin('a:minorFont'),
  }
}

function readLayout(xml: unknown): PptxLayout {
  const name = firstNode(xml, ['p:sldLayout', 'p:cSld', '@_name'])
  const shapes = asArray(firstNode(xml, ['p:sldLayout', 'p:cSld', 'p:spTree', 'p:sp']))
  const placeholders: PptxLayoutPlaceholder[] = []
  for (const shape of shapes) {
    const type = firstNode(shape, ['p:nvSpPr', 'p:nvPr', 'p:ph', '@_type'])
    // A shape without a mapped `p:ph` is decoration — a logo picture, a footer bar, a rule — and is
    // NOT turned into a zone. Being left out is what protects it from ever being written over.
    if (typeof type !== 'string' || PLACEHOLDER_ZONE_ROLE[type] === undefined) continue
    const off = firstNode(shape, ['p:spPr', 'a:xfrm', 'a:off'])
    const ext = firstNode(shape, ['p:spPr', 'a:xfrm', 'a:ext'])
    const x_in = emuToInches(attribute(off, '@_x'))
    const y_in = emuToInches(attribute(off, '@_y'))
    const w_in = emuToInches(attribute(ext, '@_cx'))
    const h_in = emuToInches(attribute(ext, '@_cy'))
    if (x_in === null || y_in === null || w_in === null || h_in === null) continue
    placeholders.push({ type, x_in, y_in, w_in, h_in })
  }
  return {
    name: typeof name === 'string' && name.trim().length > 0 ? name.trim() : null,
    placeholders,
  }
}

/** Reads exactly the four things a master needs out of an uploaded .pptx package. */
export async function readPptxMasterData(bytes: Buffer): Promise<PptxMasterData> {
  const zip = await openTemplatePackage(bytes)
  const entryText = async (path: string): Promise<string | null> => {
    const entry = zip.files[path]
    return entry === undefined || entry.dir ? null : entry.async('string')
  }
  const presentationXml = await entryText('ppt/presentation.xml')
  if (presentationXml === null) {
    throw new MasterIntakeError(
      'MASTER_PPTX_NOT_READABLE',
      'Die PPTX-Datei enthält keine Präsentation und kann nicht als Vorlage gelesen werden.'
    )
  }
  const presentation = xmlParser.parse(presentationXml) as unknown
  const slideSize = firstNode(presentation, ['p:presentation', 'p:sldSz'])
  const w_in = emuToInches(attribute(slideSize, '@_cx'))
  const h_in = emuToInches(attribute(slideSize, '@_cy'))
  const themeXml = await entryText('ppt/theme/theme1.xml')
  const layoutPaths = Object.keys(zip.files)
    .filter((name) => /^ppt\/slideLayouts\/slideLayout[0-9]+\.xml$/.test(name))
    // Numeric, not lexicographic: slideLayout10 belongs after slideLayout2, and the page order
    // follows the layout order.
    .sort(
      (left, right) =>
        Number(/slideLayout([0-9]+)\.xml$/.exec(left)?.[1] ?? 0) -
        Number(/slideLayout([0-9]+)\.xml$/.exec(right)?.[1] ?? 0)
    )
  const layouts: PptxLayout[] = []
  for (const path of layoutPaths) {
    const xml = await entryText(path)
    if (xml !== null) layouts.push(readLayout(xmlParser.parse(xml) as unknown))
  }
  return {
    slide_size: w_in !== null && h_in !== null ? { w_in, h_in } : null,
    theme: themeXml === null ? null : readTheme(xmlParser.parse(themeXml) as unknown),
    layouts,
  }
}

// ---------------------------------------------------------------------------
// intake
// ---------------------------------------------------------------------------

/** Adds `bullets` to the first page when no page serves it, so the stored record validates. */
export function ensureBulletsPage(pages: PresentationMasterPage[]): PresentationMasterPage[] {
  if (pages.length === 0 || pages.some((page) => page.roles.includes('bullets'))) return pages
  const [first, ...rest] = pages
  return [{ ...first, roles: [...first.roles, 'bullets'] }, ...rest]
}

/**
 * Reads the uploaded template files and returns the record's `master` block. Every page comes back
 * `confirmed: false`; the editor is what turns them into a usable template.
 */
export async function masterIntake(
  tenantId: string,
  userId: string,
  input: MasterIntakeInput,
  deps: MasterIntakeDeps = {}
): Promise<PresentationMaster> {
  const readAsset = deps.readAsset ?? defaultReadAsset
  const writeAsset = deps.writeAsset ?? defaultWriteAsset
  const run = deps.run ?? defaultRun
  const proposeZones = deps.proposeZones ?? proposeMasterZones
  const tmpRoot = deps.tmpRoot ?? tmpdir

  const pdf = await readAsset({
    tenantId,
    userId,
    assetId: input.pdfAssetId,
    mailboxAccess: deps.mailboxAccess,
  })
  if (pdf === null) {
    throw new MasterIntakeError(
      'MASTER_PDF_NOT_FOUND',
      'Die PDF-Vorlage wurde nicht gefunden oder darf von Ihnen nicht gelesen werden.',
      { pdf_asset_id: input.pdfAssetId }
    )
  }
  if (pdf.bytes.byteLength > MASTER_PDF_MAX_BYTES) {
    throw new MasterIntakeError(
      'MASTER_PDF_TOO_LARGE',
      `Die PDF-Vorlage ist größer als ${MASTER_PDF_MAX_BYTES / (1024 * 1024)} MB und wurde nicht übernommen.`,
      { bytes: pdf.bytes.byteLength, max_bytes: MASTER_PDF_MAX_BYTES }
    )
  }

  const pptx =
    input.pptxAssetId === null
      ? null
      : await readAsset({
          tenantId,
          userId,
          assetId: input.pptxAssetId,
          mailboxAccess: deps.mailboxAccess,
        })
  if (input.pptxAssetId !== null && pptx === null) {
    throw new MasterIntakeError(
      'MASTER_PPTX_NOT_FOUND',
      'Die PPTX-Datei wurde nicht gefunden oder darf von Ihnen nicht gelesen werden.',
      { pptx_asset_id: input.pptxAssetId }
    )
  }

  const stem = (input.key ?? 'master').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) || 'master'
  const workDir = await mkdtemp(join(tmpRoot(), 'sara-master-intake-'))
  try {
    const pdfPath = join(workDir, 'template.pdf')
    await writeFile(pdfPath, pdf.bytes)

    let info: PdfInfo
    try {
      info = parsePdfInfo((await run(MASTER_PDFINFO_BIN, [pdfPath])).stdout)
    } catch (error) {
      const stderr = String((error as { stderr?: unknown }).stderr ?? '')
      throw new MasterIntakeError(
        'MASTER_PDF_NOT_READABLE',
        /encrypt|password/i.test(stderr)
          ? 'Das PDF ist verschlüsselt und kann nicht als Vorlage verwendet werden.'
          : 'Die Datei ist kein lesbares PDF (beschädigt, verschlüsselt oder kein PDF).',
        { stderr: stderr.slice(0, 500) }
      )
    }
    if (info.encrypted) {
      throw new MasterIntakeError(
        'MASTER_PDF_NOT_READABLE',
        'Das PDF ist verschlüsselt und kann nicht als Vorlage verwendet werden.'
      )
    }
    if (info.pages < 1) {
      throw new MasterIntakeError(
        'MASTER_PDF_NOT_READABLE',
        'Die Datei ist kein lesbares PDF (beschädigt, verschlüsselt oder kein PDF).'
      )
    }
    if (info.pages > MASTER_PDF_MAX_PAGES) {
      throw new MasterIntakeError(
        'MASTER_PDF_TOO_MANY_PAGES',
        `Die PDF-Vorlage hat ${info.pages} Seiten; erlaubt sind höchstens ${MASTER_PDF_MAX_PAGES}.`,
        { pages: info.pages, max_pages: MASTER_PDF_MAX_PAGES }
      )
    }

    // The prefix is an absolute path inside the work dir: pdftoppm writes next to it, so a bare
    // stem would scatter the rasters into the process cwd instead of the dir we clean up.
    const rasters = await rasterise(run, pdfPath, join(workDir, stem), workDir)
    if (rasters.length === 0) {
      throw new MasterIntakeError(
        'MASTER_PDF_RASTER_FAILED',
        'Das PDF konnte nicht in Seitenbilder umgewandelt werden.'
      )
    }

    const pptxData: PptxMasterData | null =
      pptx === null
        ? null
        : await readPptxMasterData(pptx.bytes).catch((error: unknown) => {
            if (error instanceof MasterIntakeError) throw error
            throw new MasterIntakeError(
              'MASTER_PPTX_NOT_READABLE',
              'Die PPTX-Datei konnte nicht gelesen werden; laden Sie sie erneut hoch, oder lassen Sie die Zonen aus dem PDF bestimmen.',
              { reason: error instanceof Error ? error.message : String(error) }
            )
          })

    // The size the deck is laid out on: the .pptx states it exactly, otherwise the PDF page size
    // is what the rasterised background actually has.
    const slide_size = pptxData?.slide_size ?? info.page_size_in
    if (slide_size === null) {
      throw new MasterIntakeError(
        'MASTER_PDF_NOT_READABLE',
        'Die Seitengröße der PDF-Vorlage konnte nicht bestimmt werden.'
      )
    }

    const pages: PresentationMasterPage[] = []
    for (const raster of rasters) {
      const bytes = await readFile(raster.path)
      const created = await writeAsset({
        tenantId,
        userId,
        filename: `${stem}-page-${raster.page_index + 1}.png`,
        mime: 'image/png',
        bytes,
        title: `Vorlagenseite ${raster.page_index + 1}`,
        description: `Seite ${raster.page_index + 1} der Präsentationsvorlage, gerastert mit ${MASTER_RASTER_DPI} dpi`,
      })
      // Layout i → page i, clamped: a deck rarely has as many layouts as the PDF has pages, and a
      // page past the last layout keeps serving that last layout instead of losing its zones.
      const layout =
        pptxData === null || pptxData.layouts.length === 0
          ? null
          : pptxData.layouts[Math.min(raster.page_index, pptxData.layouts.length - 1)]
      const zones: PresentationMasterZone[] =
        layout !== null && layout.placeholders.length > 0
          ? layout.placeholders.map((placeholder, position) => ({
              id: `p${raster.page_index + 1}-z${position + 1}`.slice(0, 40),
              role: PLACEHOLDER_ZONE_ROLE[placeholder.type].role,
              fit_role: PLACEHOLDER_ZONE_ROLE[placeholder.type].fit_role,
              ...clipToPage(placeholder, slide_size),
            }))
          : (
              await proposeZones(bytes, {
                dpi: MASTER_RASTER_DPI,
                page_w_in: slide_size.w_in,
                page_h_in: slide_size.h_in,
              })
            ).map((proposed, position) => ({
              id: `p${raster.page_index + 1}-z${position + 1}`.slice(0, 40),
              role: proposed.role,
              fit_role: proposed.role === 'body' ? 'body' : null,
              ...clipToPage(proposed, slide_size),
            }))
      pages.push({
        page_index: raster.page_index,
        page_asset_id: created.asset_id,
        roles: layoutRolesFromName(layout?.name ?? null),
        // A person confirms the zones in the editor; nothing renders before that.
        confirmed: false,
        zones,
      })
    }

    return {
      pdf_asset_id: input.pdfAssetId,
      pptx_asset_id: input.pptxAssetId,
      slide_size,
      raster_dpi: MASTER_RASTER_DPI,
      theme: pptxData?.theme ?? null,
      // A master record must name a page for the `bullets` layout (record-level rule) and intake
      // has nobody to ask yet, so the first page takes it when no layout name produced one. The
      // editor reassigns roles freely; this only keeps the stored record valid.
      pages: ensureBulletsPage(pages),
    }
  } finally {
    // Every raster is a temp file, never a kept copy: the stored truth is the DAM asset.
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
