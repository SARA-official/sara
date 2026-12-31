/**
 * Presentation templates as data (stage 1).
 *
 * A template record carries the VALUES the approved renderer code reads — colours, fonts, logo,
 * footer, slide size — plus what SARA needs to turn a talk into slides: per-layout hints and the
 * outline instruction. Records are versioned; a deck stores `<key>@<version>` as its revision's
 * `template_pin`.
 *
 * The built-in templates below are code-defined defaults returned for every tenant. Their THEME
 * values are append-only by version: a changed colour, font or slide size gets the next version
 * number and the old one stays, because stored pins point at it (see the note at the list).
 *
 * `kind: 'master'` (an uploaded PPTX master, stage 2) is reserved in the record so stage 1 does
 * not have to be rebuilt; it is rejected here with a clear error until it exists.
 */
import { z } from 'zod'
import { nativePresentationCatalogueSchema } from './nativePptxCatalogue'
import {
  PRESENTATION_FIT_FIXED_ROLES,
  PRESENTATION_FIT_ROLES,
  PRESENTATION_SLIDE_LAYOUTS,
  PRESENTATION_THEME,
  type PresentationSlideLayout,
  type PresentationTheme,
  type ResolvedTemplateFit,
  type ResolvedTemplateFitRole,
} from '../render/presentationSpec'

export const PRESENTATION_TEMPLATE_KINDS = ['data', 'master'] as const
export type PresentationTemplateKind = (typeof PRESENTATION_TEMPLATE_KINDS)[number]

export const PRESENTATION_TEMPLATE_SLIDE_SIZES = ['16:9', '4:3'] as const
export type PresentationTemplateSlideSize = (typeof PRESENTATION_TEMPLATE_SLIDE_SIZES)[number]

export const PRESENTATION_TEMPLATE_LAYOUT_USES = ['prefer', 'allow', 'avoid'] as const

/** Visible limits of a template record; the schema messages name them. */
export const PRESENTATION_TEMPLATE_NAME_MAX_CHARS = 120
export const PRESENTATION_TEMPLATE_DESCRIPTION_MAX_CHARS = 2_000
/** One footer line at 10 pt has to fit the narrowest slide (4:3, 640 pt content width). */
export const PRESENTATION_TEMPLATE_FOOTER_MAX_CHARS = 100
export const PRESENTATION_TEMPLATE_LAYOUT_HINT_MAX_CHARS = 500
export const PRESENTATION_TEMPLATE_OUTLINE_INSTRUCTION_MAX_CHARS = 12_000

export const PRESENTATION_TEMPLATE_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/
export const presentationTemplateKeySchema = z
  .string()
  .regex(
    PRESENTATION_TEMPLATE_KEY_PATTERN,
    'template key must be 1..63 characters of a-z, 0-9, "-" or "_" and start with a letter or digit'
  )

const colourSchema = z
  .string()
  .regex(/^#[0-9A-Fa-f]{6}$/, 'colour must be a six-digit hex value such as #1B2A41')
  .transform((value) => value.toUpperCase())

/**
 * A font family NAME, never a CSS expression: it is written into the print stylesheet and into
 * OOXML runs. Fonts are not fetched from the network; a family the render host does not have
 * falls back to the fixed list in `presentationFontStack`.
 */
const fontFamilySchema = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/,
    'font must be a plain family name (letters, digits, space, ".", "_", "-"; at most 60 characters)'
  )

/** Same keys as `PresentationTheme['palette']` — the renderer's palette IS the template's colours. */
export const presentationTemplateColoursSchema = z
  .object({
    background: colourSchema,
    title: colourSchema,
    body: colourSchema,
    accent: colourSchema,
    muted: colourSchema,
    figureFrameBorder: colourSchema,
  })
  .strict()

const layoutHintSchema = z
  .object({
    /** Whether the outline should reach for this layout first, may use it, or should avoid it. */
    use: z.enum(PRESENTATION_TEMPLATE_LAYOUT_USES),
    /** Free text for the outline step: what this layout is for in this template. */
    hint: z.string().max(PRESENTATION_TEMPLATE_LAYOUT_HINT_MAX_CHARS),
  })
  .strict()

export const presentationTemplateLayoutHintsSchema = z
  .object({
    title: layoutHintSchema,
    bullets: layoutHintSchema,
    figure: layoutHintSchema,
    split: layoutHintSchema,
    table: layoutHintSchema,
    metrics: layoutHintSchema,
  })
  .strict()
export type PresentationTemplateLayoutHints = Record<
  PresentationSlideLayout,
  z.infer<typeof layoutHintSchema>
>

// ---------------------------------------------------------------------------
// fit-to-zone (opt-in dynamic text fitting)
// ---------------------------------------------------------------------------

/**
 * One text zone's shrinking range. The block is OPTIONAL on the record: absent, or `mode:
 * 'fixed'`, renders exactly as every deck does today (see `resolveTemplateFit`). Only a `fit`
 * record changes output, and it changes it by choosing a size INSIDE these bounds — never below
 * `min_font_pt`, so too much text still reaches the outline's continuation-slide path instead of
 * being silently made unreadable or clipped.
 */
const fitRoleSchema = z
  .strictObject({
    min_font_pt: z.number().min(6).max(72),
    max_font_pt: z.number().min(6).max(72),
    min_line_spacing: z.number().min(1).max(3),
    max_line_spacing: z.number().min(1).max(3),
  })
export type PresentationTemplateFitRole = z.infer<typeof fitRoleSchema>

export const presentationTemplateFitSchema = z
  .strictObject({
    mode: z.enum(['fixed', 'fit']),
    vertical_align: z.enum(['top', 'middle']),
    roles: z.strictObject({
      title: fitRoleSchema,
      body: fitRoleSchema,
      table_cell: fitRoleSchema,
      metric_value: fitRoleSchema,
      metric_label: fitRoleSchema,
    }),
  })
  .superRefine((fit, ctx) => {
    for (const role of PRESENTATION_FIT_ROLES) {
      const bounds = fit.roles[role]
      if (bounds.min_font_pt > bounds.max_font_pt) {
        ctx.addIssue({
          code: 'custom',
          path: ['roles', role, 'min_font_pt'],
          message: `${role}: min_font_pt must not be larger than max_font_pt`,
        })
      }
      if (bounds.min_line_spacing > bounds.max_line_spacing) {
        ctx.addIssue({
          code: 'custom',
          path: ['roles', role, 'min_line_spacing'],
          message: `${role}: min_line_spacing must not be larger than max_line_spacing`,
        })
      }
    }
  })
export type PresentationTemplateFit = z.input<typeof presentationTemplateFitSchema>

// ---------------------------------------------------------------------------
// uploaded masters (kind 'master'): PDF pages as backgrounds, zones as bounds
// ---------------------------------------------------------------------------

/**
 * One rectangle on a master page, in inches from the page's top-left corner. `protected` zones are
 * never written to; the others carry the text of the role they name. `fit_role` says which of the
 * track-1 fit bounds sizes the zone's text (a protected zone has none).
 */
export const presentationMasterZoneSchema = z.strictObject({
  id: z.string().trim().min(1).max(40),
  role: z.enum(['title', 'body', 'table', 'metrics', 'protected']),
  fit_role: z.enum(PRESENTATION_FIT_ROLES).nullable(),
  x_in: z.number().min(0).max(100),
  y_in: z.number().min(0).max(100),
  w_in: z.number().min(0.1).max(100),
  h_in: z.number().min(0.1).max(100),
})
export type PresentationMasterZone = z.infer<typeof presentationMasterZoneSchema>

/** One page of the template PDF: its rasterised background, the layouts it serves, its zones. */
export const presentationMasterPageSchema = z.strictObject({
  page_index: z.number().int().min(0),
  /** DAM asset of this page rasterised to PNG at `raster_dpi`. */
  page_asset_id: z.string().uuid(),
  /** Which of the six slide layouts this page serves; one page may serve several. */
  roles: z.array(z.enum(PRESENTATION_SLIDE_LAYOUTS)).min(1),
  /** All zones of a page are confirmed together in the editor; unconfirmed pages never render. */
  confirmed: z.boolean(),
  zones: z.array(presentationMasterZoneSchema).min(1),
})
export type PresentationMasterPage = z.infer<typeof presentationMasterPageSchema>

export const presentationMasterSchema = z.strictObject({
  /** The template's visuals: one PDF page per layout. Required for kind 'master'. */
  pdf_asset_id: z.string().uuid(),
  /** Optional exact-data source: slide size, theme colours/fonts, placeholder boxes per layout. */
  pptx_asset_id: z.string().uuid().nullable(),
  slide_size: z.strictObject({ w_in: z.number().positive(), h_in: z.number().positive() }),
  raster_dpi: z.number().int().min(72).max(300),
  theme: z
    .strictObject({
      colours: z.record(z.string(), z.string()).nullable(),
      heading_font: z.string().nullable(),
      body_font: z.string().nullable(),
    })
    .nullable(),
  pages: z.array(presentationMasterPageSchema).min(1),
})
export type PresentationMaster = z.infer<typeof presentationMasterSchema>

/** Native mode uses the original package and its real layout placeholders. */
export const presentationNativeTemplateSchema = z.strictObject({
  pptx_asset_id: z.string().uuid(),
  pptx_asset_version_id: z.string().uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  catalogue: nativePresentationCatalogueSchema,
})
export type PresentationNativeTemplate = z.infer<typeof presentationNativeTemplateSchema>
export const NATIVE_PRESENTATION_OUTPUT_CAPABILITY = {
  formats: ['pptx'] as ['pptx'],
  reason: 'NATIVE_TEMPLATE_PPTX_ONLY' as const,
}

export const presentationTemplateRecordSchema = z
  .object({
    kind: z.enum(PRESENTATION_TEMPLATE_KINDS),
    name: z.string().trim().min(1).max(PRESENTATION_TEMPLATE_NAME_MAX_CHARS),
    description: z.string().max(PRESENTATION_TEMPLATE_DESCRIPTION_MAX_CHARS),
    /** Versioned phrases used only to resolve a model-provided template argument. */
    keywords: z.array(z.string().trim().min(1)).optional(),
    colours: presentationTemplateColoursSchema,
    heading_font: fontFamilySchema,
    body_font: fontFamilySchema,
    logo_asset_id: z.string().uuid().nullable(),
    footer_text: z
      .string()
      .trim()
      .min(1)
      .max(PRESENTATION_TEMPLATE_FOOTER_MAX_CHARS)
      .regex(/^[^\r\n]*$/, 'footer_text is one line')
      .nullable(),
    slide_size: z.enum(PRESENTATION_TEMPLATE_SLIDE_SIZES),
    layout_hints: presentationTemplateLayoutHintsSchema,
    /** How a talk is structured into slides with this template; read by the outline step. */
    outline_instruction: z
      .string()
      .trim()
      .min(1)
      .max(PRESENTATION_TEMPLATE_OUTLINE_INSTRUCTION_MAX_CHARS),
    /**
     * OPTIONAL opt-in dynamic text fitting. Absent = today's fixed sizes, byte-for-byte; the
     * built-in records deliberately carry no `fit` block so no built-in version has to be bumped.
     */
    fit: presentationTemplateFitSchema.optional(),
    /**
     * An uploaded template (kind 'master'): its visuals as PDF pages, optionally the exact data of
     * the matching .pptx, and the zones text may occupy. Absent for kind 'data'.
     */
    master: presentationMasterSchema.optional(),
    native: presentationNativeTemplateSchema.optional(),
  })
  .strict()
  .superRefine((record, ctx) => {
    if (record.kind === 'master' && record.master === undefined && record.native === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['master'],
        message: "kind 'master' needs the master block (pdf_asset_id, pages, zones)",
      })
    }
    if (record.native !== undefined && (record.kind !== 'master' || record.master !== undefined)) {
      ctx.addIssue({ code: 'custom', path: ['native'], message: 'Native mode requires kind master and no raster master block.' })
    }
    if (record.native !== undefined && !record.native.catalogue.layouts.some((layout) => layout.enabled && layout.kind !== 'cover')) {
      ctx.addIssue({ code: 'custom', path: ['native', 'catalogue', 'layouts'], message: 'Enable at least one content layout.' })
    }
    if (record.kind === 'data' && record.master !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['master'],
        message: "kind 'data' must not carry a master block",
      })
    }
    if (
      record.kind === 'master' &&
      record.master !== undefined &&
      !record.master.pages.some((page) => page.roles.includes('bullets'))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['master', 'pages'],
        message: 'a master template needs one page assigned to the bullets layout',
      })
    }
  })
export type PresentationTemplateRecord = z.infer<typeof presentationTemplateRecordSchema>

/**
 * Why a master template cannot render or become the default, as a stable code the UI translates:
 * zones of at least one page are unconfirmed, no page serves the bullets layout, or a confirmed
 * title page cannot place its subtitle because it has no body zone. `null` = usable.
 * A master with unconfirmed pages must never silently fall back to a data template: the deck would
 * then look like a template the owner never approved.
 */
export function masterTemplateProblem(
  record: Pick<PresentationTemplateRecord, 'kind' | 'master'>
): 'MASTER_UNCONFIRMED_PAGES' | 'MASTER_NO_BULLETS_PAGE' | 'MASTER_TITLE_NO_BODY_ZONE' | null {
  if (record.kind !== 'master' || record.master === undefined) return null
  if (!record.master.pages.some((page) => page.roles.includes('bullets')))
    return 'MASTER_NO_BULLETS_PAGE'
  if (record.master.pages.some((page) => !page.confirmed)) return 'MASTER_UNCONFIRMED_PAGES'
  if (
    record.master.pages.some(
      (page) => page.roles.includes('title') && !page.zones.some((zone) => zone.role === 'body')
    )
  )
    return 'MASTER_TITLE_NO_BODY_ZONE'
  return null
}

/**
 * The one plain sentence a refused deck answers with, whichever path refused it: the
 * "Audio → Präsentation" job and `artifact_create` both name the template and the one thing the
 * owner has to do. Shared so a refusal cannot be worded two ways.
 */
export function masterTemplateProblemSentence(
  templateKey: string,
  problem: 'MASTER_UNCONFIRMED_PAGES' | 'MASTER_NO_BULLETS_PAGE' | 'MASTER_TITLE_NO_BODY_ZONE'
): string {
  if (problem === 'MASTER_UNCONFIRMED_PAGES')
    return `Template '${templateKey}': the zones of at least one page are not confirmed yet. Confirm them under Settings → Prozesse → "Audio → Präsentation" before starting a presentation.`
  if (problem === 'MASTER_NO_BULLETS_PAGE')
    return `Template '${templateKey}': no page is assigned to the bullets layout, so it cannot render a deck.`
  return `Template '${templateKey}': a page assigned to the title layout has no body zone for its subtitle.`
}

/** A partial edit; merged over the current version and validated as a whole record. */
export const presentationTemplatePatchSchema = z
  .object({
    kind: z.enum(PRESENTATION_TEMPLATE_KINDS).optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    keywords: z.array(z.string().trim().min(1)).optional(),
    colours: z.record(z.string(), z.string()).optional(),
    heading_font: z.string().optional(),
    body_font: z.string().optional(),
    logo_asset_id: z.string().nullable().optional(),
    footer_text: z.string().nullable().optional(),
    slide_size: z.string().optional(),
    layout_hints: z.record(z.string(), z.unknown()).optional(),
    outline_instruction: z.string().optional(),
    fit: z.record(z.string(), z.unknown()).nullable().optional(),
    master: z.record(z.string(), z.unknown()).nullable().optional(),
    native: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict()
export type PresentationTemplatePatch = z.infer<typeof presentationTemplatePatchSchema>

export type ArtifactTemplateErrorCode =
  | 'TEMPLATE_INVALID'
  | 'TEMPLATE_KIND_NOT_SUPPORTED'
  | 'TEMPLATE_NOT_FOUND'
  | 'TEMPLATE_AMBIGUOUS'
  | 'TEMPLATE_KEY_EXISTS'
  | 'TEMPLATE_VERSION_CONFLICT'
  | 'TEMPLATE_BUILTIN_NOT_DELETABLE'
  | 'TEMPLATE_NOT_DELETED'
  | 'TEMPLATE_LOGO_NOT_USABLE'

export class ArtifactTemplateError extends Error {
  readonly code: ArtifactTemplateErrorCode
  readonly details?: Record<string, unknown>

  constructor(code: ArtifactTemplateErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'ArtifactTemplateError'
    this.code = code
    this.details = details
  }
}

/** The one validation entry point for a template record (create, edit, duplicate, stored rows). */
export function parsePresentationTemplateRecord(input: unknown): PresentationTemplateRecord {
  const parsed = presentationTemplateRecordSchema.safeParse(input)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.map((segment) => String(segment)).join('.'),
      message: issue.message,
    }))
    // A kind 'master' record is storable, but only through the intake flow: what makes it a master
    // IS its `master` block (the rasterised pages and their zones), produced by `masterIntake` from
    // the uploaded PDF and PPTX. A record that carries no block at all keeps the dedicated refusal
    // — the generic sentence below would not name the one thing that is missing. A block that is
    // present but malformed falls through to TEMPLATE_INVALID, which names the failing field.
    const blockMissing =
      input !== null &&
      typeof input === 'object' &&
      (input as { kind?: unknown }).kind === 'master' &&
      issues.some((issue) => issue.path === 'master')
    if (blockMissing) {
      throw new ArtifactTemplateError(
        'TEMPLATE_KIND_NOT_SUPPORTED',
        'Die Vorlage aus Datei (Art „master“) braucht ihren Master-Block: die gelesenen Seiten der hochgeladenen PDF und ihre Zonen. Ohne ihn ist sie nicht verfügbar. Lesen Sie die Dateien zuerst unter Einstellungen → Prozesse → „Audio → Präsentation“ → Vorlagen, oder verwenden Sie eine Datenvorlage.',
        { issues }
      )
    }
    throw new ArtifactTemplateError('TEMPLATE_INVALID', 'The presentation template is not valid.', {
      issues,
    })
  }
  return { ...parsed.data, keywords: parsed.data.keywords ?? [] }
}

/** Merges a partial edit over a record (colours and layout hints merge per key) and validates it. */
export function applyPresentationTemplatePatch(
  current: PresentationTemplateRecord,
  patch: PresentationTemplatePatch
): PresentationTemplateRecord {
  const layoutHints: Record<string, unknown> = { ...current.layout_hints }
  for (const [layout, hint] of Object.entries(patch.layout_hints ?? {})) {
    const previous = layoutHints[layout]
    layoutHints[layout] =
      hint !== null && typeof hint === 'object' && previous !== undefined
        ? { ...(previous as Record<string, unknown>), ...(hint as Record<string, unknown>) }
        : hint
  }
  const merged: Record<string, unknown> = {
    ...current,
    ...patch,
    colours: { ...current.colours, ...(patch.colours ?? {}) },
    layout_hints: layoutHints,
  }
  // `fit: null` clears the block, which puts the record back on today's fixed sizes.
  if (patch.fit === null) delete merged.fit
  if (patch.master === null) delete merged.master
  if (patch.native === null) delete merged.native
  // Editable catalogue values are purpose and enabled. Package geometry and capacity remain
  // the upload's extracted values; re-intake is required to replace the source package.
  if (current.native && patch.native && typeof patch.native.catalogue === 'object' && patch.native.catalogue !== null) {
    const proposed = patch.native.catalogue as { layouts?: Array<{ id?: string; purpose?: string; enabled?: boolean }> }
    const layouts = Array.isArray(proposed.layouts) ? proposed.layouts : []
    merged.native = { ...current.native, catalogue: { ...current.native.catalogue,
      layouts: current.native.catalogue.layouts.map((layout) => {
        const edit = layouts.find((entry) => entry.id === layout.id)
        return edit ? { ...layout, purpose: edit.purpose ?? layout.purpose, enabled: edit.enabled ?? layout.enabled } : layout
      }),
    } }
  }
  return parsePresentationTemplateRecord(merged)
}

// ---------------------------------------------------------------------------
// pin
// ---------------------------------------------------------------------------

export interface PresentationTemplatePin {
  key: string
  version: number
}

/** `artifact_revision.template_pin` of a presentation: `<key>@<version>`. */
export function formatPresentationTemplatePin(pin: PresentationTemplatePin): string {
  return `${pin.key}@${pin.version}`
}

export function parsePresentationTemplatePin(
  value: string | null | undefined
): PresentationTemplatePin | null {
  if (typeof value !== 'string') return null
  const match = /^([a-z0-9][a-z0-9_-]{0,62})@([1-9][0-9]{0,8})$/.exec(value)
  if (!match) return null
  return { key: match[1], version: Number(match[2]) }
}

// ---------------------------------------------------------------------------
// record → theme (the single source both exports render from)
// ---------------------------------------------------------------------------

/**
 * `Liberation Sans` is the family the render host really draws a deck with when the named one is
 * not installed there (measured 2026-10-09: the PDF of `business` embeds LiberationSans; it was
 * reached through fontconfig's alias for `Arial`). Naming it makes that visible in the stack and
 * leaves the output byte-identical. The PPTX keeps the template's own family name.
 */
const FALLBACK_FONT_FAMILIES = [
  'Segoe UI',
  'Liberation Sans',
  'Inter',
  'Roboto',
  'Helvetica Neue',
  'Arial',
]

function cssFontFamily(family: string): string {
  return /^[A-Za-z][A-Za-z0-9-]*$/.test(family) ? family : `"${family}"`
}

/** The chosen family first, then the fixed fallback list (no network font fetches). */
export function presentationFontStack(family: string): string {
  return [family, ...FALLBACK_FONT_FAMILIES.filter((fallback) => fallback !== family)]
    .map(cssFontFamily)
    .concat('sans-serif')
    .join(', ')
}

const SLIDE_SIZE_WIDTH_PT: Record<PresentationTemplateSlideSize, number> = {
  '16:9': 960,
  '4:3': 720,
}

export type PresentationThemeLogo = NonNullable<PresentationTheme['logo']>

/**
 * The effective per-role fit bounds of a template record. PURE — no browser, no I/O — so the
 * outline's capacity probes and the renderers resolve from one function.
 *
 * A record WITHOUT a `fit` block, or with `mode: 'fixed'`, resolves to today's hard-coded sizes
 * and line-heights with min == max (nothing to move in), which is why an absent block is provably
 * today's rendering. A `fit` record keeps its own bounds and adds today's values as the neutral
 * `base_*` the renderer starts measuring from.
 */
export function resolveTemplateFit(
  record: Pick<PresentationTemplateRecord, 'fit'>
): ResolvedTemplateFit {
  const fit = record.fit
  if (fit === undefined || fit.mode === 'fixed') {
    return {
      mode: 'fixed',
      vertical_align: fit?.vertical_align ?? 'top',
      roles: PRESENTATION_FIT_FIXED_ROLES,
    }
  }
  const roles = {} as Record<(typeof PRESENTATION_FIT_ROLES)[number], ResolvedTemplateFitRole>
  for (const role of PRESENTATION_FIT_ROLES) {
    const bounds = fit.roles[role]
    const base = PRESENTATION_FIT_FIXED_ROLES[role]
    roles[role] = {
      min_font_pt: bounds.min_font_pt,
      max_font_pt: bounds.max_font_pt,
      min_line_spacing: bounds.min_line_spacing,
      max_line_spacing: bounds.max_line_spacing,
      base_font_pt: base.base_font_pt,
      base_line_spacing: base.base_line_spacing,
    }
  }
  return { mode: 'fit', vertical_align: fit.vertical_align, roles }
}

export function presentationThemeFromTemplate(
  record: PresentationTemplateRecord,
  pin: PresentationTemplatePin,
  logo: PresentationThemeLogo | null
): PresentationTheme {
  return {
    template: pin.key,
    templateVersion: pin.version,
    aspectRatio: record.slide_size,
    geometry: {
      ...PRESENTATION_THEME.geometry,
      widthPt: SLIDE_SIZE_WIDTH_PT[record.slide_size],
    },
    palette: { ...record.colours },
    typography: {
      ...PRESENTATION_THEME.typography,
      fontStack: presentationFontStack(record.body_font),
      headingFontStack: presentationFontStack(record.heading_font),
      pptxFontFace: record.body_font,
      pptxHeadingFontFace: record.heading_font,
    },
    logo,
    footerText: record.footer_text,
    notices: { fallbackFrom: null, logoMissing: false },
    // Only a record that opts in carries the key at all: an absent `fit` must leave the theme
    // deep-equal to the built-in one, which is what keeps every stored pin rendering unchanged.
    ...(record.fit === undefined ? {} : { fit: resolveTemplateFit(record) }),
  }
}

// ---------------------------------------------------------------------------
// built-in templates
// ---------------------------------------------------------------------------

export const DEFAULT_PRESENTATION_TEMPLATE_KEY = 'business'

export interface BuiltinPresentationTemplate {
  key: string
  version: number
  record: PresentationTemplateRecord
}

const allow = (hint: string) => ({ use: 'allow' as const, hint })
const prefer = (hint: string) => ({ use: 'prefer' as const, hint })
const avoid = (hint: string) => ({ use: 'avoid' as const, hint })

/**
 * The built-in templates. Their texts — name, description, layout hints and outline instruction —
 * are German: they are what a person reads and edits on Settings → Prozesse, and they are sent to
 * the outline model exactly as shown (the language of the slides is governed separately, by the
 * process instruction and the request).
 *
 * Why the texts of version 1 were replaced in place (2026-10-09) instead of adding a version 2:
 * a pin exists so that a deck RE-RENDERS as it was created, and rendering reads only the theme
 * values (colours, fonts, slide size, logo, footer) — those are unchanged, which
 * `presentationTemplate.test.ts` pins down. The texts are read only when a NEW outline is made.
 * A built-in version 2, on the other hand, would collide with workspaces that already edited a
 * built-in: version numbers of a key are one sequence across both origins
 * (`ArtifactTemplateService`), a workspace's own `pitch@2` wins over a built-in `pitch@2`, and a
 * new deck pinned to the built-in would silently render with the workspace's old edit.
 * A change to a THEME value still needs a new version.
 */
const BUILTIN_PRESENTATION_TEMPLATES: readonly BuiltinPresentationTemplate[] = [
  {
    key: DEFAULT_PRESENTATION_TEMPLATE_KEY,
    version: 1,
    record: {
      kind: 'data',
      keywords: [],
      name: 'Business',
      description:
        'Neutrale Management-Präsentation: zuerst die Zusammenfassung, dann die Punkte, die sie tragen.',
      colours: { ...PRESENTATION_THEME.palette },
      heading_font: PRESENTATION_THEME.typography.pptxHeadingFontFace,
      body_font: PRESENTATION_THEME.typography.pptxFontFace,
      logo_asset_id: null,
      footer_text: null,
      slide_size: '16:9',
      layout_hints: {
        title: allow('Eröffnungsfolie mit dem Thema; als Text Anlass und Datum.'),
        bullets: prefer('Eine Aussage je Folie als Titel, darunter drei bis fünf Belege.'),
        figure: allow('Nur für ein vorhandenes Diagramm oder Schaubild.'),
        split: allow('Zwei Seiten einer Frage: vorher und nachher, Variante A und Variante B.'),
        table: allow(
          'Vergleiche mit wenigen Spalten; lange Listen laufen auf weiteren Folien weiter.'
        ),
        metrics: allow('Bis zu vier Kennzahlen, die wirklich genannt wurden, mit ihrer Einheit.'),
      },
      outline_instruction: [
        'Gliedere den Vortrag als Management-Zusammenfassung.',
        'Folie 1 ist eine Titelfolie. Folie 2 nennt die Kernaussage und die drei wichtigsten Punkte.',
        'Danach eine Folie je Hauptthema in der Reihenfolge des Vortrags: Der Titel ist die Aussage, die Aufzählung ihre Belege.',
        'Ein Gedanke je Folie: fasse nie zwei Hauptthemen in einem Titel zusammen („Thema 4 & 5“), lieber zwei Folien.',
        'Trägt eine Folie drei oder mehr genannte Zahlen mit ihrer Einheit, nutze das Layout metrics oder table statt bullets.',
        'Der Titel der Titelfolie ist eine konkrete Aussage zur Aufnahme, nie „<Thema> – Präsentation“ und nie ein Dateiname.',
        'Jeder genannte Termin, Name und jede Zahl steht auf genau einer Folie in der Sprache der Präsentation; was auf keine Folie passt, wird in derselben Sprache auf der Anhangsfolie genannt, nie in der Sprache der Aufnahme.',
        'Kennzahlen tragen als Beschriftung einen kurzen Satz in der Sprache der Präsentation („Beispiel: Kaufpreis des Autos“), kein Aneinanderreihen einzelner Wörter.',
        'Richte dich nach etwa einer Folie je 60 bis 75 Sekunden Aufnahme; lieber eine Folie weniger als eine Folie voll.',
        'Schließe mit Entscheidungen, offenen Punkten und nächsten Schritten (wer, was, bis wann), soweit sie gesagt wurden.',
        'Namen von Menschen und Organisationen werden genau wie im Transkript geschrieben; zeigt das Transkript selbst Unsicherheit oder zwei Schreibweisen, steht der Name einmal auf der Folie und die Notiz trägt den Zusatz „(laut Aufnahme)“ — nie eine korrigierte oder geratene Schreibweise.',
        'Verwende nur, was gesagt wurde; ergänze nie Zahlen, Namen oder Termine.',
      ].join(' '),
    },
  },
  {
    key: 'minutes',
    version: 1,
    record: {
      kind: 'data',
      keywords: [],
      name: 'Besprechungsprotokoll',
      description:
        'Protokoll einer Besprechung: Tagesordnung, Ergebnis je Thema, Entscheidungen und Aufgaben.',
      colours: {
        background: '#FFFFFF',
        title: '#1F2933',
        body: '#3E4C59',
        accent: '#2F6F4F',
        muted: '#7B8794',
        figureFrameBorder: '#CBD2D9',
      },
      heading_font: 'Segoe UI',
      body_font: 'Segoe UI',
      logo_asset_id: null,
      footer_text: null,
      slide_size: '16:9',
      layout_hints: {
        title: allow(
          'Eröffnungsfolie: Name der Besprechung; als Text Datum und Teilnehmende, falls genannt.'
        ),
        bullets: prefer(
          'Ein Thema der Tagesordnung je Folie: was besprochen wurde und was dabei herauskam.'
        ),
        figure: avoid('Protokolle haben selten Abbildungen; nur für ein vorhandenes Diagramm.'),
        split: allow('Positionen, die offen geblieben sind: eine Seite je Spalte.'),
        table: prefer('Entscheidungen und Aufgaben: Spalten wie Aufgabe, zuständig, fällig bis.'),
        metrics: avoid('Nur wenn es in der Besprechung um wenige Kennzahlen ging.'),
      },
      outline_instruction: [
        'Gliedere die Aufnahme als Besprechungsprotokoll.',
        'Folie 1 ist eine Titelfolie mit dem Namen der Besprechung; Datum und Teilnehmende nur, wenn sie gesagt wurden.',
        'Folie 2 nennt die Tagesordnung in der Reihenfolge, in der die Themen tatsächlich besprochen wurden.',
        'Danach eine Folie je Thema mit dem Ergebnis, nicht mit dem Verlauf der Diskussion.',
        'Ein Gedanke je Folie: fasse nie zwei Themen in einem Titel zusammen, lieber zwei Folien.',
        'Trägt eine Folie drei oder mehr genannte Zahlen mit ihrer Einheit, nutze das Layout metrics oder table statt bullets.',
        'Der Titel der Titelfolie ist der Name der Besprechung als konkrete Aussage, nie „<Thema> – Präsentation“ und nie ein Dateiname.',
        'Jeder genannte Termin, Name und jede Zahl steht auf genau einer Folie in der Sprache der Präsentation; was auf keine Folie passt, wird in derselben Sprache auf der Anhangsfolie genannt, nie in der Sprache der Aufnahme.',
        'Kennzahlen tragen als Beschriftung einen kurzen Satz in der Sprache der Präsentation („Beispiel: Kaufpreis des Autos“), kein Aneinanderreihen einzelner Wörter.',
        'Richte dich nach etwa einer Folie je 60 bis 75 Sekunden Aufnahme; lieber eine Folie weniger als eine Folie voll.',
        'Danach eine Tabelle der Entscheidungen und eine Tabelle der Aufgaben (Aufgabe, zuständig, fällig bis); lass eine Zelle leer, wenn es nicht gesagt wurde.',
        'Namen von Menschen und Organisationen werden genau wie im Transkript geschrieben; zeigt das Transkript selbst Unsicherheit oder zwei Schreibweisen, steht der Name einmal auf der Folie und die Notiz trägt den Zusatz „(laut Aufnahme)“ — nie eine korrigierte oder geratene Schreibweise.',
        'Schließe mit den offenen Punkten. Bleib beim Wortlaut von Entscheidungen so nah wie möglich an der Aufnahme.',
      ].join(' '),
    },
  },
  {
    key: 'pitch',
    version: 1,
    record: {
      kind: 'data',
      keywords: [],
      name: 'Vertriebspräsentation',
      description: 'Überzeugende Präsentation: Problem, Lösung, Belege, Angebot, nächster Schritt.',
      colours: {
        background: '#FFFFFF',
        title: '#14213D',
        body: '#2B2D42',
        accent: '#E85D04',
        muted: '#6C757D',
        figureFrameBorder: '#DEE2E6',
      },
      heading_font: 'Segoe UI',
      body_font: 'Segoe UI',
      logo_asset_id: null,
      footer_text: null,
      slide_size: '16:9',
      layout_hints: {
        title: prefer(
          'Eröffnungsfolie mit dem Versprechen in einer Zeile; auch als Trenner zwischen Abschnitten.'
        ),
        bullets: allow('Höchstens vier kurze Punkte je Folie.'),
        figure: allow('Nur für ein vorhandenes Diagramm oder Schaubild.'),
        split: prefer('Problem gegen Lösung, heute gegen morgen.'),
        table: avoid('Nur für einen Preis- oder Paketvergleich, der wirklich genannt wurde.'),
        metrics: prefer('Belege: bis zu vier Zahlen, die genannt wurden, mit ihrer Einheit.'),
      },
      outline_instruction: [
        'Gliedere den Vortrag als Vertriebspräsentation.',
        'Folie 1 ist eine Titelfolie mit dem Versprechen in einer Zeile.',
        'Danach: das Problem des Kunden, die Lösung, wie sie funktioniert, Belege (Zahlen und Referenzen, die genannt wurden), das Angebot, der nächste Schritt.',
        'Ein Gedanke je Folie, kurze Formulierungen, höchstens vier Aufzählungspunkte; fasse nie zwei Themen in einem Titel zusammen.',
        'Trägt eine Folie drei oder mehr genannte Zahlen mit ihrer Einheit, nutze das Layout metrics oder table statt bullets.',
        'Der Titel der Titelfolie ist das Versprechen als konkrete Aussage, nie „<Thema> – Präsentation“ und nie ein Dateiname.',
        'Jeder genannte Termin, Name und jede Zahl steht auf genau einer Folie in der Sprache der Präsentation; was auf keine Folie passt, wird in derselben Sprache auf der Anhangsfolie genannt, nie in der Sprache der Aufnahme.',
        'Kennzahlen tragen als Beschriftung einen kurzen Satz in der Sprache der Präsentation („Beispiel: Kaufpreis des Autos“), kein Aneinanderreihen einzelner Wörter.',
        'Richte dich nach etwa einer Folie je 60 bis 75 Sekunden Aufnahme; lieber eine Folie weniger als eine Folie voll.',
        'Namen von Menschen und Organisationen werden genau wie im Transkript geschrieben; zeigt das Transkript selbst Unsicherheit oder zwei Schreibweisen, steht der Name einmal auf der Folie und die Notiz trägt den Zusatz „(laut Aufnahme)“ — nie eine korrigierte oder geratene Schreibweise.',
        'Verwende nur Aussagen und Zahlen aus der Aufnahme; erfinde nie Belege.',
      ].join(' '),
    },
  },
]

for (const template of BUILTIN_PRESENTATION_TEMPLATES) {
  parsePresentationTemplateRecord(template.record)
}

export function listBuiltinPresentationTemplates(): readonly BuiltinPresentationTemplate[] {
  return BUILTIN_PRESENTATION_TEMPLATES
}

/** Without `version`: the newest built-in definition of that key. */
export function findBuiltinPresentationTemplate(
  key: string,
  version?: number
): BuiltinPresentationTemplate | null {
  const candidates = BUILTIN_PRESENTATION_TEMPLATES.filter((template) => template.key === key)
  if (version !== undefined) {
    return candidates.find((template) => template.version === version) ?? null
  }
  return candidates.reduce<BuiltinPresentationTemplate | null>(
    (newest, template) =>
      newest === null || template.version > newest.version ? template : newest,
    null
  )
}

export function builtinPresentationTemplate(key: string): BuiltinPresentationTemplate {
  const found = findBuiltinPresentationTemplate(key)
  if (!found) throw new Error(`built-in presentation template '${key}' is not defined`)
  return found
}

/** Layout keys in renderer order, for callers that list the hints. */
export const PRESENTATION_TEMPLATE_LAYOUTS = PRESENTATION_SLIDE_LAYOUTS
